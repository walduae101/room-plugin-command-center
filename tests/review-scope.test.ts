// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CRITERIA_RULE, lockCriteria, MOST_CRITERIA, proposeCriteria } from "../src/server/acceptance";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import { recordChangeRequest } from "../src/server/review-rounds";
import { formatCheckScope, readGap, refusedAddition, weighGaps } from "../src/server/review-scope";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const IMPLEMENT = 1;

function handedIn() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_a", name: "Alpha", gitRemoteUrl: null }]);
  const task = db.createTask({ projectId: "proj_a", title: "Make the buttons 48px high" });
  db.addEvidence({ taskId: task.id, kind: "report", summary: "They are 48px high." });
  return { db, task };
}

/** A review in which the model names these gaps. */
async function review(s: ReturnType<typeof handedIn>, gaps: unknown[], more: Record<string, unknown> = {}) {
  const prompts: string[] = [];
  const room = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    sdk: { threads: { events: { list: async () => [] } } },
    experimental_aiServices: {
      complete: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return { verdict: "revise", confidence: 90, summary: "Not yet.", gaps, missingRuns: [], ...more };
      },
    },
  };
  return { decision: await evaluateTaskWithCritic(room as never, s.db, s.db.getTask(s.task.id)!), prompt: prompts[0]! };
}
const late = { text: "A late reply brings back the old board", kind: "new" };
const small = { text: "The lobby button is still 45px high", kind: "asked" };

describe("work goes back again only for what belongs to it", () => {
  it("sends the first hand-in back for everything that was found", async () => {
    const { decision } = await review(handedIn(), [late, small]);
    expect(decision).toMatchObject({ verdict: "revise", gaps: [late.text, small.text] });
  });

  it("asks later only for what counts, and keeps the rest as suggestions", async () => {
    const s = handedIn();
    recordChangeRequest(s.db, s.task.id, "critic", { summary: small.text, details: small.text });
    s.db.addEvidence({ taskId: s.task.id, kind: "report", summary: "Second try." });
    const { decision, prompt } = await review(s, [late, small]);
    expect(prompt).toContain("two questions decide");
    expect(decision).toMatchObject({ verdict: "revise", gaps: [small.text] });
    expect(decision.summary).toContain(`Suggestions: ${late.text}`);
  });

  it("lets the manager decide when only cases are left that nobody had asked for", async () => {
    const s = handedIn();
    recordChangeRequest(s.db, s.task.id, "critic", { summary: small.text, details: small.text });
    s.db.addEvidence({ taskId: s.task.id, kind: "report", summary: "Second try." });
    const { decision } = await review(s, [late]);
    expect(decision).toMatchObject({ verdict: "pass", gaps: [] });
    // Without this the work would be approved with nobody looking at what is left over.
    expect(decision.unproven).toContain("nobody had asked for");
    // Where the reviewer passes it by itself, it is approved as before.
    expect((await review(s, [late], { verdict: "pass" })).decision.unproven).toBeUndefined();
    // Not against the agent that checked it.
    s.db.addEvidence({ taskId: s.task.id, kind: "report", summary: "HOLD: a late reply brings back the old board." });
    expect((await review(s, [late], { verdict: "pass" })).decision).toMatchObject({ verdict: "pass", unproven: expect.any(String) });
    // A result that is missing is fetched first.
    expect((await review(s, [late], { missingRuns: ["npm test"] })).decision.verdict).toBe("revise");
  });

  it("sends back whatever loses, opens or stops something, in every round", () => {
    const kinds = ["missing", "broken", "check", "asked", "always"].map((kind) => readGap({ text: kind, kind }));
    expect(weighGaps(kinds, false)).toEqual({ counts: kinds.map(({ text }) => text), suggestions: [] });
    // An answer without a kind, or with one that nobody knows, counts too.
    expect(weighGaps([readGap("Plain"), readGap({ text: "Odd", kind: "?" })], false).counts).toEqual(["Plain", "Odd"]);
  });

  it("tells the agent that checks the same, and what was asked for", () => {
    expect(formatCheckScope([])).toContain("in this one pass");
    expect(formatCheckScope([])).not.toContain("already sent back");
    const later = formatCheckScope([small.text]);
    expect(later).toContain(small.text);
    expect(later).toContain("two questions decide");
  });

  it("asks for few criteria, and for none that no check can settle", () => {
    expect(CRITERIA_RULE).toContain("2 to 4");
    expect(MOST_CRITERIA).toBeLessThanOrEqual(5);
  });
});

describe("the agents hear it before they start", () => {
  it("only in the step that checks, together with what was asked for", async () => {
    const b = await startDesignBoard(cleanups);
    const id = await b.newTask("Make the lobby quicker");
    recordChangeRequest(b.db, id, "critic", { summary: small.text, details: small.text });
    await b.rpc("dispatchTask", { taskId: id });
    await b.endStep(id);
    await b.endStep(id);
    const [plan, implement, verify] = b.startsOf(id);
    expect(verify).toContain("## What to check");
    expect(verify).toContain(small.text);
    for (const step of [plan, implement]) expect(step).not.toContain("## What to check");
  });
});

describe("a manager does not add to work that is under way", () => {
  it("until all repairs are used up", () => {
    const { db, task } = handedIn();
    const steps = db.getPipeline("pipe_standard")!.steps;
    const now = () => refusedAddition(db, db.getTask(task.id)!);
    proposeCriteria(db, task.id, ["They are 48px high"], "planner");
    expect(now()).toBeNull();
    lockCriteria(db, task.id, steps, IMPLEMENT);
    db.updateTask(task.id, { stage: "doing" }, "gm");
    expect(now()).toContain("a task of its own");
    db.updateTask(task.id, { stage: "blocked" }, "gm");
    expect(now()).toBeNull();
    db.updateTask(task.id, { stage: "backlog", autoRevisionCount: 4 }, "gm");
    expect(now()).toBeNull();
  });

  it("with either tool, and the rest of a new plan still counts", async () => {
    const b = await startDesignBoard(cleanups);
    const made = await b.managerTool("hq_create_task", { title: "Make the buttons 48px high", acceptanceCriteria: ["They are 48px high"] });
    const { id } = made.task as { id: string };
    const add = () => b.managerTool("hq_manage_subtasks", { projectId: undefined, action: "add", taskId: id, title: "Late replies" });
    expect((await add()).ok).toBe(true);
    lockCriteria(b.db, id, b.db.getPipeline("pipe_standard")!.steps, IMPLEMENT);
    expect(JSON.stringify(await add())).toContain("Nothing added");
    const planned = await b.managerTool("hq_replan_project_scope", { reason: "More", updateTasks: [{ taskId: id, priority: 1, addSubtasks: ["Older replies"] }] });
    expect(JSON.stringify(planned.rejectedIds)).toContain("Nothing added");
    expect(planned.updatedTaskIds).toEqual([id]);
    expect(b.db.listSubtasksForTask(id)).toHaveLength(1);
  });
});
