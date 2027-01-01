// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeCriteria, cleanCriteria, formatCriteriaForWorker, lockCriteria, proposeCriteria } from "../src/server/acceptance";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.useRealTimers();
});

function makeTask() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_a", name: "Alpha", gitRemoteUrl: null }]);
  const task = db.createTask({ projectId: "proj_a", title: "Count the words" });
  return { db, task, steps: db.getPipeline("pipe_standard")!.steps };
}
const IMPLEMENT = 1;

describe("what a task has to fulfil is written down before the work", () => {
  it("keeps a short list, without list marks, empty lines and the same line twice", () => {
    expect(cleanCriteria(["- It counts words", "1. It counts words", " ", "2) It says 0 for an empty text"])).toEqual(["It counts words", "It says 0 for an empty text"]);
    expect(cleanCriteria(Array.from({ length: 12 }, (_, i) => `Point ${i}`))).toHaveLength(10);
  });

  it("does not fix a list that would lose something by it", () => {
    const { db, task } = makeTask();
    expect(proposeCriteria(db, task.id, Array.from({ length: 11 }, (_, i) => `Point ${i}`), "worker")).toBe(false);
    expect(proposeCriteria(db, task.id, ["It counts", "word ".repeat(120)], "worker")).toBe(false);
    expect(db.getTaskAcceptance(task.id).criteria).toEqual([]);
  });

  it("asks the first step for them, and shows them to every later one", () => {
    const { db, task, steps } = makeTask();
    const shown = (stepIndex: number) => formatCriteriaForWorker(db.getTaskAcceptance(task.id), { stepIndex, steps });
    expect(steps[IMPLEMENT]!.name).toMatch(/implement/i);
    expect(shown(0)).toContain("handoffPacket.acceptanceCriteria");
    expect(shown(IMPLEMENT)).toContain("before you change a file");
    expect(shown(IMPLEMENT + 1)).toBe("");

    proposeCriteria(db, task.id, ["It counts words"], "worker");
    expect(shown(IMPLEMENT)).toContain("1. It counts words");
    expect(shown(IMPLEMENT)).toContain("only a manager can change it");
  });

  it("stand from the work on: a later hand-in cannot replace them, a manager can and says why", () => {
    const { db, task, steps } = makeTask();
    proposeCriteria(db, task.id, ["It counts words"], "manager");
    lockCriteria(db, task.id, steps, 0);
    expect(db.getTaskAcceptance(task.id).lockedAt).toBeNull();
    lockCriteria(db, task.id, steps, IMPLEMENT);
    const { lockedAt } = db.getTaskAcceptance(task.id);
    expect(lockedAt).toBeTypeOf("number");

    expect(proposeCriteria(db, task.id, ["It is done"], "worker")).toBe(false);
    expect(changeCriteria(db, task, ["It counts words", "It counts signs"], "The owner wants both")).toBe(true);
    expect(db.getTaskAcceptance(task.id)).toMatchObject({
      criteria: ["It counts words", "It counts signs"],
      by: "manager",
      lockedAt,
      changes: [{ reason: "The owner wants both", before: ["It counts words"] }],
    });
    expect(db.getSnapshot().activity.some((a) => a.kind === "criteria_changed")).toBe(true);
    expect(changeCriteria(db, task, ["It counts words", "It counts signs"], "Again")).toBe(false);
  });

  it("are what the reviewer judges by, whatever the last hand-in named", async () => {
    const { db, task } = makeTask();
    db.addEvidence({ taskId: task.id, kind: "report", summary: "Counted." });
    const packet = { stepName: "Implement", stepIndex: 1, targetFiles: [], changedFiles: [], verifyCommands: [], commandsRun: [], criteriaResults: [], risks: [], summary: "", createdAt: 1 };
    db.appendTaskHandoffPacket(task.id, { ...packet, acceptanceCriteria: ["Named afterwards"] });
    const prompts: string[] = [];
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sdk: { threads: { events: { list: async () => [] } } },
      experimental_aiServices: {
        complete: async ({ prompt }: { prompt: string }) => {
          prompts.push(prompt);
          return { verdict: "pass", confidence: 90, summary: "Fine.", gaps: [], missingRuns: [] };
        },
      },
    };
    await evaluateTaskWithCritic(room as never, db, db.getTask(task.id)!);
    proposeCriteria(db, task.id, ["It counts words"], "planner");
    await evaluateTaskWithCritic(room as never, db, db.getTask(task.id)!);

    expect(prompts[0]).toContain("- Named afterwards");
    const [fixed, said] = ["<untrusted_acceptance_criteria", "<untrusted_criteria_report"].map((tag) => prompts[1]!.split(tag)[1]!.split("</")[0]!);
    expect(fixed).toContain("- It counts words");
    expect(fixed).not.toContain("Named afterwards");
    // What the last step says about them is told as its own words: it may say that something is not met.
    expect(said).toContain("- Named afterwards");
  });

  it("reach the task through the tools of managers and agents", async () => {
    const b = await startDesignBoard(cleanups);
    const made = await b.managerTool("hq_create_task", { title: "Add a word counter", acceptanceCriteria: ["It counts words"] });
    const id = (made.task as { id: string }).id;
    expect(b.db.getTaskAcceptance(id)).toMatchObject({ criteria: ["It counts words"], by: "manager" });

    await b.managerTool("hq_replan_project_scope", { reason: "Signs matter too", updateTasks: [{ taskId: id, acceptanceCriteria: ["It counts signs"] }] });
    expect(b.db.getTaskAcceptance(id)).toMatchObject({ criteria: ["It counts signs"], changes: [{ reason: "Signs matter too" }] });

    const added = await b.managerTool("hq_replan_project_scope", { reason: "More", addTasks: [{ title: "Show the count on the page", acceptanceCriteria: ["The page shows it"] }] });
    expect(b.db.getTaskAcceptance((added.addedTaskIds as string[])[0]!).criteria).toEqual(["The page shows it"]);

    const other = b.db.createTask({ projectId: "proj_alpha", title: "Without any" });
    await b.workerTool("hq_worker_submit_evidence", other.id, { summary: "Planned.", handoffPacket: { acceptanceCriteria: ["It opens"] } });
    expect(b.db.getTaskAcceptance(other.id)).toMatchObject({ criteria: ["It opens"], by: "worker" });
  });
});
