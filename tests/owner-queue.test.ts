import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { classifyPendingInteraction } from "../src/server/interaction-bridge";
import { buildLiveSnapshot } from "../src/server/live-board";
import { ownerHoldReason } from "../src/server/orchestrator";
import { waitReason } from "../src/server/task-start";
import { plainTitle } from "../src/shared/ui-model";
import type { BoardSnapshot, DesignOption, TaskItem } from "../src/shared/ui-model";
import { classifyOwnerBusinessGate, ownerGateReason } from "../src/shared/governance-policy";
import { findOwnerGate } from "../src/shared/owner-gates";
import { isDesignQuestion, ownerGateOf, ownerQueue } from "../src/shared/owner-queue";

const MIN = 60_000;
afterEach(() => vi.useRealTimers());

function newBoard(...names: string[]) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects(names.map((name) => ({ id: `proj_${name.toLowerCase()}`, name })));
  return db;
}

const picture = (id: string, previewPath: string | null): DesignOption =>
  ({ id, title: id, description: "", previewPath, palette: [], tradeoffs: "" }) as unknown as DesignOption;

const keys = (items: readonly { key: string }[]) => items.map((i) => i.key);

/** One matter of every kind in one project. */
function everyKind() {
  const db = newBoard("Nova");
  const projectId = "proj_nova";
  const agentTask = (title: string) => db.createTask({ projectId, title, ownerKind: "agent" });
  const signIn = agentTask("Sign in to the store");
  db.updateTask(signIn.id, { stage: "doing", activeThreadId: "thr_sign" }, "owner");
  const session = db.createTakeoverSession({
    projectId,
    taskId: signIn.id,
    threadId: "thr_sign",
    kind: "manual_override",
    summary: "",
    instructionsAr: "سجّل دخولك",
    instructionsEn: "Sign in",
  });
  const stuck = agentTask("Build the Windows package");
  const esc = db.createEscalation({ projectId, taskId: stuck.id, level: "human", obstacleSummary: "No certificate" });
  const ready = agentTask("Finish the menu");
  db.updateTask(ready.id, { stage: "review", reviewLane: "owner" }, "owner");
  const own = db.createTask({ projectId, title: "Sign the contract", ownerKind: "human" });
  const mixed = agentTask("Publish the page");
  const step = db.createSubtask({ taskId: mixed.id, title: "Pay for the domain", ownerKind: "human" });
  const later = agentTask("Load test");
  db.setTaskStartWait(later.id, waitReason("held", "أجّلها المدير حتى يقرر المالك", "Put off until the owner decides"));
  const question = db.askDecision({ projectId, taskId: null, prompt: "Which colour?", choices: ["Blue", "Red"], blocking: true });
  return { db, ids: { session, esc, ready, own, mixed, step, later, question, signIn, stuck } };
}

describe("everything that waits for the owner stands in one list", () => {
  it("holds every kind of matter once", () => {
    const { db, ids } = everyKind();
    const { waiting, decided } = ownerQueue(db.getSnapshot());
    expect(new Set(keys(waiting))).toEqual(
      new Set([
        `takeover_${ids.session.id}`,
        `escalation_${ids.esc.id}`,
        `review_${ids.ready.id}`,
        `own_step_${ids.own.id}`,
        `own_step_${ids.mixed.id}`,
        `put_off_${ids.later.id}`,
        `decision_${ids.question.id}`,
      ]),
    );
    expect(decided).toEqual([]);
    const stepsOf = (taskId: string) => waiting.flatMap((i) => (i.kind === "own_step" && i.id === taskId ? i.steps.map((s) => s.id) : []));
    expect(stepsOf(ids.mixed.id)).toEqual([ids.step.id]);
    expect(stepsOf(ids.own.id)).toEqual([]);
  });

  it("names the single steps of his own work too, and leaves out what is done", () => {
    const { db, ids } = everyKind();
    const [read, sign] = ["Read it", "Sign it"].map((title) => db.createSubtask({ taskId: ids.own.id, title, ownerKind: "human" }));
    db.updateSubtask(read!.id, { status: "done" });
    const card = ownerQueue(db.getSnapshot()).waiting.find((i) => i.id === ids.own.id);
    expect(card?.kind === "own_step" && card.steps.map((s) => s.title)).toEqual([sign!.title]);
  });

  it("shows a task once, with the most direct way to let it go on", () => {
    const { db, ids } = everyKind();
    // The task that asked for his hands also has a step of his and is his own.
    db.createSubtask({ taskId: ids.signIn.id, title: "Type the code", ownerKind: "human" });
    db.createEscalation({ projectId: "proj_nova", taskId: ids.signIn.id, level: "human", obstacleSummary: "Needs a sign-in" });
    const about = ownerQueue(db.getSnapshot()).waiting.filter((i) => i.taskId === ids.signIn.id);
    expect(keys(about)).toEqual([`takeover_${ids.session.id}`]);
  });

  it("does not ask again for a step that was handed back or called off", () => {
    const { db, ids } = everyKind();
    const board = db.getSnapshot();
    for (const status of ["resumed", "cancelled"] as const) {
      const settled = { ...board, takeoverSessions: board.takeoverSessions!.map((s) => ({ ...s, status })) };
      expect(ownerQueue(settled).waiting.some((i) => i.taskId === ids.signIn.id), status).toBe(false);
    }
  });

  it("leaves to the managers what the managers still work on", () => {
    const { db, ids } = everyKind();
    db.updateTask(ids.stuck.id, { stage: "blocked" }, "owner");
    const withManager: BoardSnapshot = {
      ...db.getSnapshot(),
      escalations: db.getSnapshot().escalations.map((e) => ({ ...e, level: "project_gm" as const })),
    };
    expect(ownerQueue(withManager).waiting.some((i) => i.taskId === ids.stuck.id)).toBe(false);
  });

  it("asks about stopped work once, and only when the obstacle is his", () => {
    const db = newBoard("Atlas");
    const task = (title: string, patch: Parameters<typeof db.updateTask>[1]) =>
      db.updateTask(db.createTask({ projectId: "proj_atlas", title, ownerKind: "agent" }).id, patch, "owner");
    const check = task("Physical check", { stage: "blocked", criticVerdict: "escalate_owner" });
    const esc = db.createEscalation({ projectId: "proj_atlas", taskId: check.id, level: "human", obstacleSummary: "Need device" });
    task("Waiting dep", { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waiting on prerequisite" });
    task("Under repair", { stage: "blocked", blockedKind: "gm_recovering", blockedReason: "The manager repairs it" });
    task("With the manager", { stage: "review", reviewLane: "executive_review", criticVerdict: "revise" });
    for (const autonomyMode of ["full_autonomous", "autopilot_gated"] as const) {
      db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode });
      expect(keys(ownerQueue(db.getSnapshot()).waiting), autonomyMode).toEqual([`escalation_${esc.id}`]);
    }
  });

  it("asks nothing about a hidden project, but shows its matters on its own page", () => {
    const { db } = everyKind();
    db.updateProjectProfile({ projectId: "proj_nova", hidden: true });
    expect(ownerQueue(db.getSnapshot()).waiting).toEqual([]);
    expect(ownerQueue(db.getSnapshot(), "proj_nova").waiting).toHaveLength(7);
  });

  it("a page of one project leaves out the others and what belongs to no project", () => {
    const db = newBoard("Nova", "Atlas");
    const ask = (projectId: string | null) => db.askDecision({ projectId, taskId: null, prompt: `For ${projectId}`, choices: ["A", "B"], blocking: true });
    const [nova, , whole] = [ask("proj_nova"), ask("proj_atlas"), ask(null)];
    const handOver = (projectId: string) => {
      const task = db.createTask({ projectId, title: "Test on the device", ownerKind: "agent" });
      return db.createTakeoverSession({ projectId, taskId: task.id, threadId: `thr_${projectId}`, kind: "computer_use_grant", summary: "Unlock the phone" });
    };
    const [phone] = [handOver("proj_nova"), handOver("proj_atlas")];
    expect(ownerQueue(db.getSnapshot()).waiting).toHaveLength(5);
    expect(keys(ownerQueue(db.getSnapshot(), "proj_nova").waiting).sort()).toEqual([`decision_${nova!.id}`, `takeover_${phone!.id}`]);
    expect(whole!.projectId).toBeNull();
  });
});

describe("the order of the list", () => {
  it("begins with what holds up most work, then with what waits longest", () => {
    const db = newBoard("Nova");
    const task = (title: string) => db.createTask({ projectId: "proj_nova", title, ownerKind: "human" });
    const [small, big] = [task("Small"), task("Big")];
    for (let i = 0; i < 3; i++) {
      const behind = db.createTask({ projectId: "proj_nova", title: `Behind ${i}`, ownerKind: "agent" });
      db.setTaskStartWait(behind.id, waitReason("waiting_tasks", "ينتظر", "waits", { taskIds: [big!.id] }));
    }
    const { waiting } = ownerQueue(db.getSnapshot());
    expect(waiting.map((i) => [i.id, i.holds])).toEqual([
      [big!.id, 4],
      [small!.id, 1],
    ]);
  });

  it("puts an agent that stands still right now before everything else", () => {
    const { db } = everyKind();
    const board: BoardSnapshot = {
      ...db.getSnapshot(),
      pendingInteractions: [
        {
          id: "int_1",
          threadId: "thr_1",
          projectId: "proj_nova",
          taskId: null,
          category: "provider_approval",
          title: "Run a command",
          detail: "npm test",
          questions: [],
          availableDecisions: [],
          createdAt: Date.now(),
        } as unknown as NonNullable<BoardSnapshot["pendingInteractions"]>[number],
      ],
    };
    expect(ownerQueue(board).waiting[0]!.key).toBe("interaction_int_1");
  });

  it("names a wish to use his computer once: the request that stands, and the card only without one", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Try the game", ownerKind: "agent" });
    const card = db.createTakeoverSession({ projectId: "proj_nova", taskId: task.id, threadId: "thr_1", kind: "computer_use_grant", summary: "Grant it" });
    const request = {
      id: "int_1", threadId: "thr_1", projectId: "proj_nova", taskId: task.id, category: "computer_use_approval",
      title: "Allow this thread to use Computer Use?", detail: "App: Nova", questions: [], availableDecisions: [], createdAt: Date.now(),
    } as unknown as NonNullable<BoardSnapshot["pendingInteractions"]>[number];
    const asked = (pendingInteractions: BoardSnapshot["pendingInteractions"]) => keys(ownerQueue({ ...db.getSnapshot(), pendingInteractions }).waiting);
    expect(asked([request])).toEqual(["interaction_int_1"]);
    expect(asked([])).toEqual([`takeover_${card.id}`]);
    // Another request of the same agent does not settle this one.
    expect(asked([{ ...request, category: "provider_approval" }])).toEqual(["interaction_int_1", `takeover_${card.id}`]);
  });
});

describe("questions", () => {
  it("a question the team went on with can still be changed, and waits for nobody", () => {
    const db = newBoard("Nova");
    const open = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Round or square?", choices: ["Round", "Square"], blocking: false });
    const { waiting, decided } = ownerQueue(db.getSnapshot());
    expect(waiting).toEqual([]);
    expect(decided.map((i) => [i.id, i.holds])).toEqual([[open.id, 0]]);
  });

  it("his own answers of the last days stand with them, newest first, each once", () => {
    const db = newBoard("Nova");
    const ask = (prompt: string, extra: object = {}) =>
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt, choices: ["Yes", "No"], blocking: true, ...extra });
    const his = ask("Open on Fridays?");
    ask("Round or square?", { blocking: false, appliedChoice: "Yes" });
    const bought = ask("Buy the plan?", { ownerGate: "financial_spend", category: "approval" });
    db.answerDecision(his.id, "Yes", { selectedChoices: ["Yes"] });
    db.answerDecision(bought.id, "Yes", { selectedChoices: ["Yes"] });
    const board = db.getSnapshot();
    const at = Date.now();
    const answered = board.decisions.map((d) => (d.id === his.id ? { ...d, answeredAt: at + 1_000 } : d));
    const prompts = (now: number) => ownerQueue({ ...board, decisions: answered }, null, now).decided.map((i) => i.card.prompt);
    // What he has bought is not taken back by another answer.
    expect(prompts(at + 2_000)).toEqual(["Open on Fridays?", "Round or square?"]);
    expect(prompts(at + 4 * 24 * 3_600_000)).toEqual(["Round or square?"]);
  });

  it("keeps only the latest 10 of them, and one he is just changing stands above the writing box", () => {
    const db = newBoard("Nova");
    const cards = Array.from({ length: 14 }, (_, i) =>
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt: `Detail ${i}?`, choices: ["A", "B"], blocking: false, appliedChoice: "A" }),
    );
    expect(ownerQueue(db.getSnapshot()).decided).toHaveLength(10);
    const changing = ownerQueue(db.getSnapshot()).decided[0]!;
    db.holdAction({ key: changing.key, kind: "answer", projectId: "proj_nova", label: "B", act: { kind: "answer" } as never, dueAt: Date.now() + 9_000, createdAt: Date.now() });
    expect(ownerQueue(db.getSnapshot()).decided.map((i) => i.key)).not.toContain(changing.key);
    expect(cards).toHaveLength(14);
  });

  it("what he decided about money, publishing, law or a permission stands apart: it is told, and nothing offers to change it", () => {
    const db = newBoard("Nova", "Atlas");
    const ask = (prompt: string, extra: object = {}) =>
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt, choices: ["Yes", "No"], blocking: true, ...extra });
    const say = (id: string, answer: string) => db.answerDecision(id, answer, { selectedChoices: [answer] });
    const his = ask("Open on Fridays?");
    const bought = ask("Buy the plan?", { ownerGate: "financial_spend" });
    const allowed = ask("May we call the printer?", { category: "approval" });
    const elsewhere = db.askDecision({ projectId: "proj_atlas", taskId: null, prompt: "Sign it?", choices: ["Yes"], blocking: true, ownerGate: "legal_or_policy" });
    for (const { id } of [his, bought, allowed, elsewhere]) say(id, "Yes");
    // An obstacle that only he could settle, and one that was no such matter.
    const stuck = db.createTask({ projectId: "proj_nova", title: "Put the app in the store", ownerKind: "agent" });
    const settle = (summary: string, whyHumanNeeded: string) => {
      const esc = db.createEscalation({ projectId: "proj_nova", taskId: stuck.id, level: "human", obstacleSummary: summary });
      db.updateEscalation(esc.id, { plainSummary: summary, whyHumanNeeded, level: "resolved", resolvedBy: "owner", resolutionSummary: "Publish it" });
      return esc.id;
    };
    const store = settle("The store waits for your yes", ownerGateReason("live_public_release", false));
    settle("The build machine is full", "");
    // What an agent asked in the middle of its work. Its question is no permission.
    const told = (summary: string) => db.logActivity({ projectId: "proj_nova", taskId: stuck.id, actorSeatId: null, kind: "interaction_resolved", summary });
    told("Allowed once through a local call: npm publish");
    told("رُفض بطلب محلي من هذا الجهاز: App: Notepad");
    told("Answered through a local call: Which port?");

    const board = db.getSnapshot();
    const lines = (projectId: string | null = null, now = Date.now()) =>
      ownerQueue(board, projectId, now).past.map((past) =>
        past.kind === "question" ? [past.card.prompt, past.card.answer] : past.kind === "obstacle" ? [past.esc.plainSummary, past.esc.resolutionSummary] : [past.taskId, past.allowed],
      );
    const nova = [
      ["Buy the plan?", "Yes"],
      ["May we call the printer?", "Yes"],
      ["The store waits for your yes", "Publish it"],
      [stuck.id, "once"],
      [stuck.id, "no"],
    ];
    expect(lines("proj_nova")).toHaveLength(nova.length);
    expect(lines("proj_nova")).toEqual(expect.arrayContaining(nova));
    expect(lines()).toHaveLength(nova.length + 1);
    // The one he can still change stands with its button, and only there.
    expect(ownerQueue(board, "proj_nova").decided.map((i) => i.card.prompt)).toEqual(["Open on Fridays?"]);
    // They are no matters that a press can still reach, and after three days they are gone.
    expect(keys(ownerQueue(board).waiting)).not.toContain(`escalation_${store}`);
    expect(lines(null, Date.now() + 4 * 24 * 3_600_000)).toEqual([]);
  });

  it.each([
    ["Not now", "changed"],
    ["لا", "changed"],
    ["أجّلوا النشر حتى أراجع", "changed"],
    ["انتظر تجدد الحصة المجانية", "changed"],
    ["Wait for the free quota", "changed"],
    ["We keep what we have", "changed"],
    ["Subscribe for 22 USD a month", "told"],
    ["انتظر ساعة ثم اشترك بـ 22 دولارًا في الشهر", "told"],
    ["Yes", "told"],
  ])("of his 5 matters he can still change an answer that set nothing off: %s is %s", (answer, stands) => {
    const db = newBoard("Nova");
    const card = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Subscribe for 22 USD a month?", choices: [answer, "Something else"], blocking: true, category: "approval", ownerGate: "financial_spend" });
    db.answerDecision(card.id, answer, { selectedChoices: [answer] });
    const board = db.getSnapshot();
    // Whoever has read the card found that the work rests after this one, which its words do not say.
    const decisions = board.decisions.map((d) => ({ ...d, stopsWork: ["We keep what we have"] }));
    const { decided, past } = ownerQueue({ ...board, decisions });
    expect([decided.length, past.length]).toEqual(stands === "changed" ? [1, 0] : [0, 1]);
  });

  it("a no with an order of his own beside it, or an answer in his own words, is read as a whole", () => {
    const db = newBoard("Nova");
    const said = (choices: string[], manualAnswer: string | null) => {
      const card = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Publish it?", choices: ["Yes", "Not now"], blocking: true, ownerGate: "live_public_release" });
      db.answerDecision(card.id, [...choices, manualAnswer].filter(Boolean).join("\n"), { selectedChoices: choices, manualAnswer });
      return ownerQueue(db.getSnapshot()).decided.some((i) => i.id === card.id);
    };
    expect(said(["Not now"], "I am away this week")).toBe(true);
    expect(said([], "I have no time, defer it")).toBe(true);
    expect(said(["Not now"], "publish the other one")).toBe(false);
    expect(said(["Yes"], "but not now")).toBe(false);
  });

  it("a decision after which its work rests stands where he starts it again, and he can still change it", () => {
    const db = newBoard("Nova");
    const work = db.createTask({ projectId: "proj_nova", title: "Buy the server", ownerKind: "agent" });
    const card = db.askDecision({ projectId: "proj_nova", taskId: work.id, prompt: "Buy it now?", choices: ["Not now"], blocking: true, ownerGate: "financial_spend" });
    db.setTaskStartWait(work.id, { ...waitReason("held", "أجّلها المالك", "The owner put it off"), questionId: card.id });
    db.answerDecision(card.id, "Not now", { selectedChoices: ["Not now"] });
    const { decided, later, past } = ownerQueue(db.getSnapshot());
    expect(keys(later)).toEqual([`put_off_${work.id}`]);
    expect(keys(decided)).toEqual([`decision_${card.id}`]);
    expect(past).toEqual([]);
  });

  it("as long as work rests on his answer he can change that answer, however old it is and however much was decided since", () => {
    const db = newBoard("Nova");
    const work = db.createTask({ projectId: "proj_nova", title: "Buy the server", ownerKind: "agent" });
    const card = db.askDecision({ projectId: "proj_nova", taskId: work.id, prompt: "Buy it now?", choices: ["Yes", "Not now"], blocking: true });
    db.setTaskStartWait(work.id, { ...waitReason("held", "أجّلها المالك", "The owner put it off"), questionId: card.id });
    db.answerDecision(card.id, "Not now", { selectedChoices: ["Not now"] });
    const later = Date.now() + 30 * 24 * 3_600_000;
    for (let i = 0; i < 12; i += 1) db.askDecision({ projectId: "proj_nova", taskId: null, prompt: `Detail ${i}?`, choices: ["A", "B"], blocking: false, appliedChoice: "A" });
    const board = db.getSnapshot();
    const decisions = board.decisions.map((d) => (d.id === card.id ? { ...d, createdAt: 1, answeredAt: 2 } : d));
    const queue = ownerQueue({ ...board, decisions }, null, later);
    expect(queue.decided.map((i) => i.id)).toContain(card.id);
    expect(queue.later).toMatchObject([{ taskId: work.id, why: "his_answer", answer: `decision_${card.id}` }]);

    // The work goes on, so the old answer is history like every other.
    db.setTaskStartWait(work.id, null);
    expect(ownerQueue({ ...db.getSnapshot(), decisions }, null, later).decided.map((i) => i.id)).not.toContain(card.id);
    // He has bought it. Whatever rests since then, that is not taken back.
    const bought = decisions.map((d) => (d.id === card.id ? { ...d, ownerGate: "financial_spend" as const, answer: "Yes", selectedChoices: ["Yes"] } : d));
    expect(ownerQueue({ ...board, decisions: bought }, null, later).later).toMatchObject([{ taskId: work.id }]);
    expect(ownerQueue({ ...board, decisions: bought }, null, later).later[0]).not.toHaveProperty("answer");
  });

  it("what he has wait stands with what he put off also where no work stands behind the question, until he answers otherwise", () => {
    const db = newBoard("Nova");
    const month = Date.now() + 30 * 24 * 3_600_000;
    const ask = (prompt: string, projectId: string | null = "proj_nova") =>
      db.askDecision({ projectId, taskId: null, prompt, choices: ["Yes"], blocking: true, ownerGate: "live_public_release" });
    const card = ask("Publish it now?");
    const ofTheBoard = ask("Shall we show the news to everybody?", null);
    const wait = { selectedChoices: [], manualAnswer: "after the holidays", pressed: { meant: "wait", matter: "live_public_release" } } as const;
    for (const { id } of [card, ofTheBoard]) db.answerDecision(id, "Manual: after the holidays", { ...wait, selectedChoices: [] });
    const queue = ownerQueue(db.getSnapshot(), null, month);
    for (const { id } of [card, ofTheBoard]) {
      const key = `decision_${id}`;
      expect(queue.later.filter((item) => item.id === id)).toMatchObject([{ kind: "decision", key, taskId: null, why: "his_answer", until: null, answer: key }]);
      expect(keys(queue.decided)).toContain(key);
    }
    expect(queue.waiting).toEqual([]);
    expect(ownerQueue(db.getSnapshot(), "proj_nova", month).later.map((item) => item.id)).toEqual([card.id]);

    // The board asks its own question again by itself, and in a finished project nothing waits.
    const board = db.getSnapshot();
    const own = board.decisions.map((d) => ({ ...d, askedByBoard: true }));
    expect(ownerQueue({ ...board, decisions: own }, null, month).later).toEqual([]);
    const finished = board.projects.map((p) => ({ ...p, status: "completed" as const }));
    expect(ownerQueue({ ...board, projects: finished }, "proj_nova", month).later).toEqual([]);

    // While his new answer is on its way, and after it, nothing waits any more. The same when they ask him anew.
    db.answerDecision(card.id, "Manual: after the holidays", { ...wait, selectedChoices: [], pressed: { meant: "instead", matter: "live_public_release" } });
    expect(ownerQueue(db.getSnapshot(), "proj_nova").later).toEqual([]);
    const again = db.getSnapshot().decisions.map((d) => (d.id === ofTheBoard.id ? { ...d, id: "dec_new", status: "open" as const, pressed: undefined, createdAt: d.answeredAt! + 1 } : d));
    expect(ownerQueue({ ...db.getSnapshot(), decisions: [...db.getSnapshot().decisions, ...again] }).later).toEqual([]);
  });

  it("the way back to an answer on which something rests stays on the board that he sees, however many he gives afterwards", () => {
    const db = newBoard("Nova");
    const ask = (prompt: string, taskId: string | null, category = "approval") =>
      db.askDecision({ projectId: "proj_nova", taskId, prompt, choices: ["Yes", "No"], blocking: true, category: category as "approval" }).id;
    const wait = (id: string, matter: "none" | "financial_spend") =>
      db.answerDecision(id, "Manual: later", { selectedChoices: [], manualAnswer: "later", pressed: { meant: "wait", matter } });
    const newTask = (title: string) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" }).id;
    const alone = ask("Pay for the voices?", null);
    wait(alone, "financial_spend");
    const screen = newTask("Build the page");
    const look = ask("Which look?", screen, "design");
    wait(look, "none");
    db.setTaskStartWait(screen, { ...waitReason("held", "أجّلها المالك", "The owner put it off"), questionId: look });
    // Without a press, as he answered before there were such buttons.
    const store = newTask("Open the store");
    const pay = ask("Pay the store?", store);
    db.answerDecision(pay, "No", { selectedChoices: ["No"] });
    db.updateTask(store, { stage: "blocked", blockedReason: ownerHoldReason("No", false), blockedKind: "owner_hold" }, "owner");
    const shown = () => ownerQueue(buildLiveSnapshot(db)).later.map((item) => item.answer).sort();
    const all = [alone, look, pay].map((id) => `decision_${id}`).sort();
    expect(shown()).toEqual(all);
    for (let i = 0; i < 210; i += 1) db.answerDecision(ask(`Detail ${i}?`, null), "Yes", { selectedChoices: ["Yes"] });
    expect(shown()).toEqual(all);
    expect(buildLiveSnapshot(db).decisions).toHaveLength(13);
  });

  it("a stopped task takes no place from what he has just answered, and questions of one moment stand in their turn", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = newBoard("Nova");
    const task = (title: string) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" }).id;
    const ask = (prompt: string, taskId: string | null, blocking = true) =>
      db.askDecision({ projectId: "proj_nova", taskId, prompt, choices: ["Yes", "No"], blocking, category: "requirements" }).id;
    const old = task("Build the page");
    for (let i = 0; i < 230; i += 1) db.answerDecision(ask(`Detail ${i}?`, old), "Yes", { selectedChoices: ["Yes"] });
    db.updateTask(task("Open the store"), { stage: "blocked", blockedReason: "Stopped by the owner.", blockedKind: "owner_hold" }, "owner");
    vi.setSystemTime(Date.now() + MIN);
    const open = ask("Which day?", null, false);
    const answered = ask("Which colour?", null);
    vi.setSystemTime(Date.now() + MIN);
    db.answerDecision(answered, "Yes", { selectedChoices: ["Yes"] });
    const shown = buildLiveSnapshot(db);
    expect(shown.decisions.map((d) => d.id)).toEqual(expect.arrayContaining([open, answered]));
    expect(ownerQueue(shown).decided.map((d) => d.id)).toContain(answered);
    vi.setSystemTime(Date.now() + MIN);
    const together = Array.from({ length: 8 }, (_, i) => ask(`Together ${i}?`, null));
    expect(db.getSnapshot().decisions.slice(0, 8).map((d) => d.id)).toEqual(together);
  });

  it("a look put off is over once he has chosen on other pictures of the same screen", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = newBoard("Nova");
    const [first, screen] = ["Choose the voices", "Build the page"].map((title) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" }));
    const look = (prompt: string, lookOf?: string) =>
      db.askDecision({ projectId: "proj_nova", taskId: screen!.id, prompt, choices: ["Calm", "Bold"], blocking: true, category: "design", designOptions: [picture("Calm", null), picture("Bold", null)], ...(lookOf ? { lookOf } : {}) } as never).id;
    const one = look("Which look?");
    const two = look("Which of the new ones?", one);
    db.answerDecision(two, "Manual: later", { selectedChoices: [], manualAnswer: "later", pressed: { meant: "wait", matter: "none" } });
    db.setTaskStartWait(screen!.id, { ...waitReason("waiting_tasks", "ينتظر غيره", "Waits for others", { taskIds: [first!.id] }) });
    const shown = () => ownerQueue(buildLiveSnapshot(db)).later.map((item) => item.answer);
    expect(shown()).toEqual([`decision_${two}`]);
    vi.setSystemTime(Date.now() + MIN);
    db.answerDecision(one, "Calm", { selectedChoices: ["Calm"] });
    expect(shown()).toEqual([]);
    vi.setSystemTime(Date.now() + MIN);
    for (let i = 0; i < 12; i += 1) {
      const { id } = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: `Detail ${i}?`, choices: ["Yes"], blocking: true, category: "approval" });
      db.answerDecision(id, "Yes", { selectedChoices: ["Yes"] });
    }
    expect(shown()).toEqual([]);
  });

  it("a look that he chooses later stands there also while its work waits for other work first", () => {
    const db = newBoard("Nova");
    const first = db.createTask({ projectId: "proj_nova", title: "Build the server", ownerKind: "agent" });
    const screen = db.createTask({ projectId: "proj_nova", title: "Build the page", ownerKind: "agent", dependsOn: [first.id] });
    const card = db.askDecision({ projectId: "proj_nova", taskId: screen.id, prompt: "Which look?", choices: ["Calm"], blocking: true, category: "design" });
    db.answerDecision(card.id, "Manual: Wait for me", { selectedChoices: [], manualAnswer: "Wait for me", pressed: { meant: "wait", matter: "none" } });
    const shown = db.getSnapshot();
    const board = { ...shown, decisions: shown.decisions.map((d) => ({ ...d, designOptions: [picture("Calm", null)] })) };
    const withWait = (startWait: TaskItem["startWait"], patch: Partial<TaskItem> = {}) =>
      ownerQueue({ ...board, tasks: board.tasks.map((t) => (t.id === screen.id ? { ...t, startWait, ...patch } : t)) }).later;
    const others = { code: "waiting_tasks", ar: "", en: "", taskIds: [first.id], retryAt: null, asked: false } as const;
    const key = `decision_${card.id}`;
    expect(withWait({ ...others, taskIds: [first.id] })).toMatchObject([{ kind: "decision", key, answer: key, why: "his_answer" }]);
    // Also where he has refused something beside it.
    const refused = { ...board.decisions[0]!, pressed: { meant: "wait", matter: "financial_spend" } as const, askedByBoard: true };
    const tasks = board.tasks.map((t) => (t.id === screen.id ? { ...t, startWait: { ...others, taskIds: [first.id] } } : t));
    expect(ownerQueue({ ...board, tasks, decisions: [refused] }).later).toMatchObject([{ kind: "decision", key, answer: key }]);
    // Once it waits only for him, or he has started it himself, the work speaks for itself.
    expect(withWait({ ...others, code: "held", taskIds: [], questionId: card.id })).toMatchObject([{ kind: "put_off", taskId: screen.id, answer: key }]);
    expect(withWait(undefined, { stage: "doing" })).toEqual([]);
  });

  it("a question that waits for him is never cut off, however many decisions the team takes", () => {
    const db = newBoard("Nova");
    const his = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Buy the plan?", choices: ["Yes", "No"], blocking: true });
    for (let i = 0; i < 205; i += 1) {
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt: `Detail ${i}?`, choices: ["A", "B"], blocking: false, appliedChoice: "A" });
    }
    expect(ownerQueue(db.getSnapshot()).waiting.map((i) => i.id)).toEqual([his.id]);
  });

  it("a look the team went on with is still asked for a day, after everything that waits; not where he leaves looks to the team", () => {
    const db = newBoard("Nova");
    const look = db.askDecision({
      projectId: "proj_nova", taskId: null, prompt: "Which look?", choices: ["Calm", "Bright"], category: "design", blocking: false, appliedChoice: "Calm",
      designOptions: [picture("Calm", "C:/p/calm.png"), picture("Bright", "C:/p/bright.png")] as never,
    });
    db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Buy the plan?", choices: ["Yes", "No"], blocking: true });
    const board = db.getSnapshot();
    const ids = (b: typeof board, now = Date.now()) => ownerQueue(b, null, now).waiting.map((i) => (i.kind === "decision" ? i.card.prompt : i.kind));
    expect(ids(board)).toEqual(["Buy the plan?", "Which look?"]);
    expect(ids(board, look.createdAt + 25 * 3_600_000)).toEqual(["Buy the plan?"]);
    expect(ids({ ...board, projects: board.projects.map((p) => ({ ...p, designAutopilot: true })) })).toEqual(["Buy the plan?"]);
  });

  it("a choice between designs is asked when he can see at least two of them", () => {
    expect(isDesignQuestion({ designOptions: [picture("a", "a.png"), picture("b", "b.png")] })).toBe(true);
    expect(isDesignQuestion({ designOptions: [picture("a", "a.png"), picture("b", null)] })).toBe(false);
    expect(isDesignQuestion({ designOptions: [] })).toBe(false);
  });

  it("a put-off task whose question stands in the list is not listed a second time", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Load test", ownerKind: "agent" });
    const ask = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "When may we measure?", choices: ["Later", "Now"], blocking: true });
    db.setTaskStartWait(task.id, waitReason("held", "أجّلها المدير", "Put off", { questionId: ask.id }));
    const { waiting } = ownerQueue(db.getSnapshot());
    expect(waiting.map((i) => [i.key, i.holds])).toEqual([[`decision_${ask.id}`, 1]]);
    // Answered, but the work still waits for his word: now the work itself is listed.
    db.answerDecision(ask.id, "Later");
    db.setTaskStartWait(task.id, waitReason("held", "أجّلها المدير حتى يأذن المالك", "Put off until the owner allows it"));
    expect(keys(ownerQueue(db.getSnapshot()).waiting)).toEqual([`put_off_${task.id}`]);
  });
});

describe("work that only he starts", () => {
  it("is offered one at a time, the next one when he puts the first off, and not while the project rests", () => {
    const db = newBoard("Nova");
    const wait = waitReason("owner_start", "لا يبدأ إلا بإذنك", "It starts only when the owner presses start");
    const [third, first, second] = [3, 1, 2].map((priority) => {
      const { id } = db.createTask({ projectId: "proj_nova", title: `Work ${priority}`, ownerKind: "agent", priority });
      db.setTaskStartWait(id, wait);
      return `put_off_${id}`;
    });
    const listed = () => {
      const { waiting, later } = ownerQueue(db.getSnapshot());
      return [keys(waiting), keys(later)];
    };
    expect(listed()).toEqual([[first], []]);
    db.postponeMatter(first!, Date.now() + 60 * MIN);
    expect(listed()).toEqual([[second], [first]]);
    db.updateProjectProfile({ projectId: "proj_nova", pausedByOwner: true });
    expect(listed()[0]).toEqual([]);
    db.updateProjectProfile({ projectId: "proj_nova", pausedByOwner: false });
    db.updateTask(second!.slice("put_off_".length), { stage: "done" }, "owner");
    expect(listed()).toEqual([[third], [first]]);
  });
});

describe("work he could start again", () => {
  /** One task that stopped, one the managers would repair, and one that was put off until he says something. */
  const board = (autonomyMode: "supervised" | "full_autonomous") => {
    const db = newBoard("Nova");
    db.updateProjectProfile({ projectId: "proj_nova", autonomyMode });
    const make = (title: string) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" });
    const [stopped, later] = [make("Print the menu"), make("Load test")];
    db.updateTask(stopped.id, { stage: "blocked", lastError: "The printer did not answer" }, "owner");
    db.setTaskStartWait(later.id, waitReason("held", "أجّلها المدير حتى يأذن المالك", "Put off until the owner allows it"));
    return { db, stopped, later, listed: () => keys(ownerQueue(db.getSnapshot()).waiting).sort() };
  };

  it("is left to the managers where they repair it themselves", () => {
    const { later, listed } = board("full_autonomous");
    expect(listed()).toEqual([`put_off_${later.id}`]);
  });

  it.each([
    [{ pausedByOwner: true, pauseReason: "owner" }, { pausedByOwner: false }],
    [{ pausedByOwner: true, pauseReason: "all" }, { pausedByOwner: false }],
    [{ pausedByOwner: true, pauseReason: "budget" }, { pausedByOwner: false }],
    [{ status: "paused" }, { status: "active" }],
  ] as const)("does not become his because the project is paused (%j), as nothing can start then", (paused, goesOn) => {
    for (const mode of ["supervised", "full_autonomous"] as const) {
      const { db, listed } = board(mode);
      const before = listed();
      db.updateProjectProfile({ projectId: "proj_nova", ...paused });
      expect(listed()).toEqual([]);
      // What he can do during a pause still waits for him.
      const own = db.createTask({ projectId: "proj_nova", title: "Sign the contract", ownerKind: "human" });
      expect(listed()).toEqual([`own_step_${own.id}`]);
      db.updateTask(own.id, { stage: "done" }, "owner");
      db.updateProjectProfile({ projectId: "proj_nova", ...goesOn });
      expect(listed()).toEqual(before);
    }
  });

  it("stays under what is put off while everything is stopped, when he has put it off himself", () => {
    const { db, stopped, later } = board("supervised");
    const mine = db.createTask({ projectId: "proj_nova", title: "Buy the server", ownerKind: "agent" });
    db.updateTask(mine.id, { stage: "blocked", blockedKind: "owner_hold", blockedReason: "x" }, "owner");
    db.postponeMatter(`put_off_${later.id}`, Date.now() + 60 * MIN);
    const folds = () => {
      const { waiting, later: rest } = ownerQueue(db.getSnapshot());
      return [keys(waiting), keys(rest).sort()];
    };
    const his = [`blocked_${mine.id}`, `put_off_${later.id}`].sort();
    expect(folds()).toEqual([[`blocked_${stopped.id}`], his]);
    db.updateProjectProfile({ projectId: "proj_nova", pausedByOwner: true, pauseReason: "all" });
    expect(folds()).toEqual([[], his]);
  });

  it("is not offered while its question is being written again", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Load test", ownerKind: "agent" });
    const ask = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "When may we measure?", choices: ["Later", "Now"], blocking: true });
    db.setTaskStartWait(task.id, waitReason("held", "أجّلها المدير", "Put off", { questionId: ask.id }));
    const at = (sentBackAt: number) => {
      const now = db.getSnapshot();
      return keys(ownerQueue({ ...now, decisions: now.decisions.map((d) => ({ ...d, sentBackAt })) }).waiting);
    };
    expect(at(Date.now() - MIN)).toEqual([]);
    // The manager did not write it, so he gets the old one back.
    expect(at(Date.now() - 31 * MIN)).toEqual([`decision_${ask.id}`]);
  });
});

it("an obstacle he did not understand stands under what is put off while its manager writes it again", () => {
  const { db, ids } = everyKind();
  const at = (sentBackAt: number) => {
    const now = db.getSnapshot();
    const { waiting, later } = ownerQueue({ ...now, escalations: now.escalations.map((e) => ({ ...e, sentBackAt })) });
    return [waiting, later.filter((item) => item.why === "rewriting")].map((list) => keys(list).includes(`escalation_${ids.esc.id}`));
  };
  expect(at(Date.now() - MIN)).toEqual([false, true]);
  expect(at(Date.now() - 31 * MIN)).toEqual([true, false]);
});

describe("a question the team went on with, while other work rests for its answer", () => {
  const board = () => {
    const db = newBoard("Nova");
    const make = (title: string) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" });
    const [asking, resting] = [make("Draw the menu"), make("Print the menu")];
    const ask = db.askDecision({ projectId: "proj_nova", taskId: asking.id, prompt: "Paper or cloth?", choices: ["Paper", "Cloth"], blocking: false });
    const putOff = (retryAt: number | null) =>
      db.setTaskStartWait(resting.id, waitReason("held", "أجّلها المدير حتى يجيب المالك", "Put off until the owner answers", { questionId: ask.id, retryAt }));
    return { db, make, ask, resting, putOff };
  };

  it("needs him, because only his answer starts that work", () => {
    const { db, make, ask, resting, putOff } = board();
    putOff(null);
    const after = make("Hang the menu");
    db.setTaskDependencies(after.id, [resting.id]);
    const { waiting, decided } = ownerQueue(db.getSnapshot());
    // The resting task and the one behind it; the task that asked goes on without him.
    expect(waiting.map((i) => [i.key, i.holds])).toEqual([[`decision_${ask.id}`, 2]]);
    expect(decided).toEqual([]);
  });

  it("waits for nobody when that work goes on by itself at a set time", () => {
    const { db, ask, putOff } = board();
    putOff(Date.now() + 60 * MIN);
    const { waiting, decided } = ownerQueue(db.getSnapshot());
    expect(waiting).toEqual([]);
    expect(decided.map((i) => [i.key, i.holds])).toEqual([[`decision_${ask.id}`, 0]]);
  });
});

describe("the number of tasks that wait", () => {
  const permission = (taskId: string | null, createdAt = 1) =>
    ({
      id: `int_${taskId}`,
      threadId: "thr_1",
      projectId: "proj_nova",
      taskId,
      category: "provider_approval",
      title: "Command approval",
      detail: "npm test",
      questions: [],
      availableDecisions: [],
      createdAt,
    }) as unknown as NonNullable<BoardSnapshot["pendingInteractions"]>[number];

  it("is never made up for a matter that names no task", () => {
    const db = newBoard("Nova");
    db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Which name?", choices: ["Nova", "Nora"], blocking: true });
    const board: BoardSnapshot = { ...db.getSnapshot(), pendingInteractions: [permission(null)] };
    expect(ownerQueue(board).waiting.map((i) => [i.kind, i.holds])).toEqual([
      ["interaction", 0],
      ["decision", 0],
    ]);
  });

  it("counts the task that asks and the ones behind it", () => {
    const db = newBoard("Nova");
    const [asking, behind] = ["Pack", "Send"].map((title) => db.createTask({ projectId: "proj_nova", title, ownerKind: "agent" }));
    db.setTaskDependencies(behind!.id, [asking!.id]);
    const board: BoardSnapshot = { ...db.getSnapshot(), pendingInteractions: [permission(asking!.id)] };
    expect(ownerQueue(board).waiting.map((i) => i.holds)).toEqual([2]);
  });

  it("lets a question that stops somebody still stand before work that is only to be looked at", () => {
    const db = newBoard("Nova");
    const ready = db.createTask({ projectId: "proj_nova", title: "The menu", ownerKind: "agent" });
    db.updateTask(ready.id, { stage: "review", reviewLane: "owner" }, "owner");
    db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "Which name?", choices: ["Nova", "Nora"], blocking: true });
    expect(ownerQueue(db.getSnapshot()).waiting.map((i) => i.kind)).toEqual(["decision", "review"]);
  });
});

describe("finished work", () => {
  const inReview = (patch: object = {}) => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "The menu", ownerKind: "agent" });
    db.updateTask(task.id, { stage: "review", reviewLane: "owner", ...patch }, "owner");
    return { db, task, first: () => ownerQueue(db.getSnapshot()).waiting[0]! };
  };

  it("is ready unless its check or its own proof says that something is missing", () => {
    expect(inReview().first()).toMatchObject({ kind: "review", held: false });
    expect(inReview({ criticVerdict: "revise", criticSummary: "HOLD: the page does not open" }).first()).toMatchObject({ kind: "review", held: true });
    // Work without automatic repairs comes to him with what its check found, in whatever words.
    expect(inReview({ criticVerdict: "revise", criticSummary: "The button does nothing" }).first()).toMatchObject({ kind: "review", held: true });
    expect(inReview({ criticVerdict: "escalate_owner", criticSummary: "He decides about the price" }).first()).toMatchObject({ kind: "review", held: false });
    const { db, task, first } = inReview();
    db.addEvidence({ taskId: task.id, summary: "The menu", caveats: ["2 failing tests"] });
    expect(first()).toMatchObject({ kind: "review", held: true });
    // A check that passed knows about the notes of the agents.
    db.updateTask(task.id, { criticVerdict: "pass", criticSummary: "Everything is there" }, "owner");
    expect(first()).toMatchObject({ kind: "review", held: false });
  });

  it("waits behind his own steps in it, and stands in the list once", () => {
    const { db, task } = inReview();
    const steps = ["Sign the contract", "Send the contract"].map((title) => db.createSubtask({ taskId: task.id, title, ownerKind: "human" }));
    const kinds = () => ownerQueue(db.getSnapshot()).waiting.map((i) => i.kind);
    expect(kinds()).toEqual(["own_step"]);
    db.updateSubtask(steps[0]!.id, { status: "done" });
    expect(kinds()).toEqual(["own_step"]);
    db.updateSubtask(steps[1]!.id, { status: "done" });
    expect(kinds()).toEqual(["review"]);
  });
});

describe("money, publishing, devices, law and the launch", () => {
  const ask = (prompt: string) => {
    const db = newBoard("Nova");
    db.askDecision({ projectId: "proj_nova", taskId: null, prompt, choices: ["A", "B"], blocking: true });
    return ownerQueue(db.getSnapshot()).waiting[0]!;
  };

  it("are found in the question or in the answer he presses", () => {
    expect(ownerGateOf(ask("Which colour do the buttons get?"))).toBe("none");
    expect(ownerGateOf(ask("Shall we publish the app on Google Play now?"))).toBe("live_public_release");
    expect(ownerGateOf(ask("What comes next?"), "Publish the app on Google Play now")).toBe("live_public_release");
  });

  it("are found in what a working agent asks him, not in the command it wants to run", () => {
    const asked = (payload: object) => {
      const db = newBoard("Nova");
      const request = classifyPendingInteraction(
        { id: "int_1", status: "pending", createdAt: 1, payload },
        { threadId: "thr_1", taskId: null, projectId: "proj_nova", taskTitle: null },
      )!;
      return ownerQueue({ ...db.getSnapshot(), pendingInteractions: [request] }).waiting[0]!;
    };
    const question = (prompt: string) => asked({ kind: "user_question", questions: [{ id: "q1", prompt, options: ["Yes", "No"] }] });
    expect(ownerGateOf(question("Which font do you like?"))).toBe("none");
    expect(ownerGateOf(question("Shall I buy the domain for 12 USD a year?"))).toBe("financial_spend");
    expect(ownerGateOf(question("What comes next?"), "Publish the app on Google Play now")).toBe("live_public_release");
    // Its buttons are already "allow once" and "refuse", with the whole command beside them.
    const command = asked({ kind: "approval", subject: { kind: "command", command: "npm publish" } });
    expect(ownerGateOf(command)).toBe("none");
  });

  it("what was found when the question was asked counts more than its words", () => {
    const read = (prompt: string, ownerGate: "none" | "financial_spend") => {
      const db = newBoard("Nova");
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt, choices: ["A", "B"], blocking: true, ownerGate });
      return ownerQueue(db.getSnapshot()).waiting[0]!;
    };
    expect(ownerGateOf(read("More visitors than the free plan carries: what now?", "financial_spend"))).toBe("financial_spend");
    const preview = read("Shall we publish the preview for the team now?", "none");
    expect(ownerGateOf(preview)).toBe("none");
    expect(ownerGateOf(preview, "Publish the app on Google Play now")).toBe("live_public_release");
    for (const order of ["Buy it", "ادفعوا الفاتورة"]) expect(ownerGateOf(preview, order), order).toBe("financial_spend");
  });

  it("an approval that nobody has read yet is asked twice, whatever its words say", () => {
    const approval = (more: object) => {
      const db = newBoard("Nova");
      db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "May we switch on the feature with the second computer?", choices: ["Yes", "No"], category: "approval", blocking: true, ...more });
      return ownerQueue(db.getSnapshot()).waiting[0]!;
    };
    expect(ownerGateOf(approval({}), "Yes")).toBe("approval");
    expect(ownerGateOf(approval({}), "Yes, for 12 USD a month: buy the Pro plan")).toBe("financial_spend");
    expect(ownerGateOf(approval({}), "No")).toBe("none");
    // Somebody has read it and found that it is none of his 5 decisions.
    expect(ownerGateOf(approval({ ownerGate: "none" }), "Yes")).toBe("none");
    for (const ar of [true, false]) expect(ownerGateReason("approval", ar)).toMatch(ar ? /\p{Script=Arabic}/u : /^[A-Z]/);
  });

  it("a need for money or a key counts as it does on the server", () => {
    for (const [prompt, gate] of [
      ["The app needs a paid plan to send messages. Which one?", "financial_spend"],
      ["يحتاج التطبيق إلى اشتراك لإرسال الرسائل. أي خطة نأخذ؟", "financial_spend"],
      ["The payment is overdue. Pay it now?", "financial_spend"],
      ["The signing key is missing. How do we go on?", "physical_hardware_or_keys"],
      ["Shall we publish the app on Google Play now?", "live_public_release"],
    ] as const) {
      expect(findOwnerGate(prompt, "report"), prompt).toBe(gate);
      expect(ownerGateOf(ask(prompt), "A"), prompt).toBe(gate);
    }
  });

  it("only a bare refusal lets nothing happen: an order behind the no counts", () => {
    const paid = ask("Do we renew the monthly plan for 10 USD?");
    for (const no of ["No", "no.", "1) No", "No, thanks", "No, not now", "Not yet", "Never", "لا", "لا، ليس الآن", "كلا", "لا شكراً", "لا أوافق", "No\nNo\n"]) {
      expect(ownerGateOf(paid, no), no).toBe("none");
    }
    for (const order of ["No, buy the other one", "No, the yearly plan", "لا، اشترِ الأخرى", "Don't wait", "No objection", "لا مانع", "Not now, on Friday", "", "Please"]) {
      expect(ownerGateOf(paid, order), order).toBe("financial_spend");
    }
    const open = ask("Which colour do the buttons get?");
    expect(ownerGateOf(open, "No, buy the other one")).toBe("financial_spend");
    expect(ownerGateOf(open, "لا، نشتري الخطة السنوية بـ 99 دولاراً")).toBe("financial_spend");
  });

  it("what an answer only puts off is not agreed to, what it orders beside that is", () => {
    const open = ask("Which part comes first?");
    for (const waits of ["Defer the public release and go on with the private trial", "أجّلوا الطرح العام واستمروا بالتجربة الخاصة بالأصوات نفسها"]) {
      expect(ownerGateOf(open, waits), waits).toBe("none");
    }
    for (const order of ["Defer the review and publish the app on Google Play", "أجّلوا المراجعة وانشروا التطبيق في المتجر للجميع"]) {
      expect(ownerGateOf(open, order), order).toBe("live_public_release");
    }
  });

  it("a choice that stops the work is not asked again, unless it names one of them itself", () => {
    const stop = "A request to stop has come, wait";
    const pay = "Pay the invoice and wait until I am back";
    const [yes, later] = ["It was allowed", "Leave my computer as it is and try it later"];
    const card = (more: object) => {
      const db = newBoard("Nova");
      const { id } = db.askDecision({ projectId: "proj_nova", taskId: null, prompt: "May we switch on the feature?", choices: [stop, yes, pay, later], category: "approval", blocking: true, ...more });
      return { item: ownerQueue(db.getSnapshot()).waiting[0]!, db, id };
    };
    const marked = card({ ownerGate: "physical_hardware_or_keys", choiceIntents: ["hold", "continue", "hold", "hold"] }).item;
    for (const none of [stop, later, `${stop}\n${stop}\nThe team leaves it`, `${stop}\n${later}`]) expect(ownerGateOf(marked, none), none).toBe("none");
    expect(ownerGateOf(marked, yes)).toBe("physical_hardware_or_keys");
    expect(ownerGateOf(marked, `${stop}\n${yes}`)).toBe("physical_hardware_or_keys");
    expect(ownerGateOf(marked, pay)).toBe("financial_spend");
    // His own words are no choice of the card, whatever they begin with.
    expect(ownerGateOf(marked, "Wait, use mine")).toBe("physical_hardware_or_keys");
    // Nobody has marked them: only clear words stop it.
    const plain = card({ choices: ["Keep it on hold until I ask", "No, the yearly plan", "Yes"] }).item;
    expect(ownerGateOf(plain, "Keep it on hold until I ask")).toBe("none");
    for (const asks of ["No, the yearly plan", "Yes"]) expect(ownerGateOf(plain, asks), asks).toBe("approval");
  });

  it("the same for the answers to an obstacle", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Finish the iPhone version", ownerKind: "agent" });
    const [connect, leave] = ["I will connect a Mac", "Leave the iPhone version for later and go on with the web first"];
    const { id } = db.createEscalation({ projectId: "proj_nova", taskId: task.id, level: "human", obstacleSummary: "A Mac is missing" });
    db.updateEscalation(id, { whyHumanNeeded: ownerGateReason("physical_hardware_or_keys", false), choices: [connect, leave] });
    db.setChoiceIntents("escalations", id, [connect, leave], ["recheck", "hold"]);
    const obstacle = ownerQueue(db.getSnapshot()).waiting[0]!;
    expect(ownerGateOf(obstacle, connect)).toBe("physical_hardware_or_keys");
    expect(ownerGateOf(obstacle, leave)).toBe("none");
  });

  it("what a reader has stored about an obstacle counts, like with a question", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Send the reminder", ownerKind: "agent" });
    const { id } = db.createEscalation({ projectId: "proj_nova", taskId: task.id, level: "human", obstacleSummary: "The reminder does not arrive" });
    const gate = (stored: "none" | "legal_or_policy", answer: string) => {
      db.updateEscalation(id, { whyHumanNeeded: stored === "none" ? ownerGateReason("legal_or_policy", false) : "", ownerGate: stored });
      return ownerGateOf(ownerQueue(db.getSnapshot()).waiting[0]!, answer);
    };
    expect(gate("legal_or_policy", "Repair it")).toBe("legal_or_policy");
    expect(gate("none", "Repair it")).toBe("none");
    expect(gate("none", "Buy the Pro plan for 49 USD a month")).toBe("financial_spend");
  });

  it("a permission he gave is still told on a busy day", () => {
    const db = newBoard("Nova");
    const note = (kind: string, summary: string) => db.logActivity({ projectId: "proj_nova", taskId: null, actorSeatId: null, kind, summary });
    note("interaction_resolved", "Allowed once through a local call: npm publish");
    for (let i = 0; i < 700; i += 1) note("worker_progress", `Step ${i}`);
    const { activity } = db.getSnapshot();
    expect(activity).toHaveLength(81);
    expect(ownerQueue(db.getSnapshot()).past.map((p) => p.kind === "permission" && p.allowed)).toEqual(["once"]);
    db.pruneOldOperationalRecords();
    expect(ownerQueue(db.getSnapshot()).past).toHaveLength(1);
  });

  it("the order behind an answer counts, not only its title", () => {
    const db = newBoard("Nova");
    const task = db.createTask({ projectId: "proj_nova", title: "Send the reminder", ownerKind: "agent" });
    const { id } = db.createEscalation({ projectId: "proj_nova", taskId: task.id, level: "human", obstacleSummary: "The reminder does not arrive" });
    const solution = { pros: "", cons: "", effort: "", risk: "low" as const, confidence: 80, recommended: false };
    db.updateEscalation(id, {
      researchStatus: "ready",
      researchSolutions: [
        { ...solution, rank: 1, title: "Use the other service", plainSummary: "It is quick", executionPlan: "Buy the Pro plan of the other service for 49 USD a month and connect it" },
        { ...solution, rank: 2, title: "Repair it", plainSummary: "It takes a day", executionPlan: "Find the broken address and correct it" },
      ],
    });
    const obstacle = () => ownerQueue(db.getSnapshot()).waiting[0]!;
    expect(ownerGateOf(obstacle(), "Use the other service")).toBe("financial_spend");
    expect(ownerGateOf(obstacle(), "Repair it\nRepair it\nIt takes a day")).toBe("none");
    // The board brought it to him for a reason of its own, in either language.
    for (const ar of [true, false]) {
      db.updateEscalation(id, { whyHumanNeeded: ownerGateReason("legal_or_policy", ar) });
      expect(ownerGateOf(obstacle(), "Repair it")).toBe("legal_or_policy");
    }
  });

  it("what the option of a working agent costs stands under its name", () => {
    const db = newBoard("Nova");
    const options = [{ value: "a", label: "Small", description: "It is free" }, { value: "b", label: "Pro", description: "We pay 20 USD a month" }];
    const request = classifyPendingInteraction(
      { id: "int_1", status: "pending", createdAt: 1, payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Which size?", options }] } },
      { threadId: "thr_1", taskId: null, projectId: "proj_nova", taskTitle: null },
    )!;
    const item = ownerQueue({ ...db.getSnapshot(), pendingInteractions: [request] }).waiting[0]!;
    expect(ownerGateOf(item, "Pro")).toBe("financial_spend");
    expect(ownerGateOf(item, "Proceed, and then Pro")).toBe("financial_spend");
    for (const other of ["Small", "Proceed with the small one"]) expect(ownerGateOf(item, other)).toBe("none");
  });

  it("finished or stopped work is read as the server reads it, with its description", () => {
    const db = newBoard("Nova");
    const about = (title: string, description: string) => {
      const task = db.createTask({ projectId: "proj_nova", title, description, ownerKind: "agent" });
      db.updateTask(task.id, { stage: "review", reviewLane: "owner" }, "owner");
      const item = ownerQueue(db.getSnapshot()).waiting.find((i) => i.taskId === task.id)!;
      expect(ownerGateOf(item)).toBe(classifyOwnerBusinessGate(db.getTask(task.id)!).category);
      return item;
    };
    expect(ownerGateOf(about("Version 2", "Run the tests.\n- Then deploy to production."))).toBe("live_public_release");
    const menu = about("The menu", "It opens on a phone.");
    expect(ownerGateOf(menu)).toBe("none");
    expect(ownerGateOf(menu, "Good. Buy the Pro plan for 20 USD a month as well")).toBe("financial_spend");
  });
});

describe("titles for the owner", () => {
  it("lose the team's own number and the word that they are his, and nothing else", () => {
    for (const [title, plain] of [
      ["S4.14b · تثبيت حشوة الحوار", "تثبيت حشوة الحوار"],
      ["T3.1-LIVE: ترقية الخادم", "ترقية الخادم"],
      ["T1.1: Close the checks", "Close the checks"],
      ["QA-12 – Check the menu", "Check the menu"],
      ["Android 16: new permissions", "Android 16: new permissions"],
      ["10 games on one phone", "10 games on one phone"],
      ["المالك: اعتماد السياسة", "اعتماد السياسة"],
      ["S4.5 · المالك: اعتماد السياسة", "اعتماد السياسة"],
      ["T4.5: Owner: sign the policy", "sign the policy"],
      ["Owner profile: new picture", "Owner profile: new picture"],
      ["المالك:", "المالك:"],
      ["A3.1", "A3.1"],
    ]) {
      expect(plainTitle(title!)).toBe(plain);
    }
  });
});

it("counts the minutes a matter waits from the moment it came to him", () => {
  const { db, ids } = everyKind();
  const since = ownerQueue(db.getSnapshot()).waiting.find((i) => i.id === ids.esc.id)!.since;
  expect(Math.abs(Date.now() - since)).toBeLessThan(MIN);
});
