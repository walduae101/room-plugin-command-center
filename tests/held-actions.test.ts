// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { OwnerError } from "../src/server/board-language";
import { ExecutiveCenterDb } from "../src/server/db";
import { createHeldActions, type OwnerAct } from "../src/server/held-actions";
import { delegateTaskToExecutiveGm, publishSnapshot, startOrQueueTask, stopTaskAgent } from "../src/server/orchestrator";
import { askFinalApproval, proposeCompletion } from "../src/server/final-approval";
import { decisionAnswerIntent } from "../src/server/owner-answers";
import { proposeOrders } from "../src/server/owner-orders";
import { HELD_ACTION_KINDS, UNDO_MS, type HeldActionKind } from "../src/shared/held-action";
import { boardSnapshotSchema } from "../src/shared/model";
import { OWNER_GATE_CATEGORIES, type OwnerGateCategory } from "../src/shared/governance-policy";
import { OWNER_MEANINGS, type OwnerMeaning } from "../src/shared/owner-meaning";
import { ownerQueue } from "../src/shared/owner-queue";

const projectId = "proj_nova";
type OwnerGate = Exclude<OwnerGateCategory, "none">;
const OWNER_GATES = OWNER_GATE_CATEGORIES.filter((gate): gate is OwnerGate => gate !== "none");
/** The hold and the way to the page. */
const HOLD_MS = UNDO_MS + 1_000;

type Board = ReturnType<typeof newBoard>;
const running: Array<{ dispose(): void }> = [];

const realTimeout = setTimeout;
/** Time goes by, and what then starts gets the time to finish: it reads files and folders. */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise((done) => realTimeout(done, 25));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-28T20:00:00Z") });
});
afterEach(() => {
  for (const held of running.splice(0)) held.dispose();
  vi.useRealTimers();
});

function newBoard() {
  const sent = vi.fn(async (_: unknown) => ({ ok: true }));
  const stop = vi.fn(async (_: { threadId: string }) => ({ ok: true }));
  const spawned = vi.fn(async (_: unknown) => makeThreadResponse({ id: "thr_new", projectId }));
  const { bb: room } = createFakePluginHost({
    pluginId: "executive-center",
    sdk: {
      threads: {
        spawn: spawned,
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId, projectId, ...(threadId === "thr_at_work" ? { status: "active" as const } : {}) }),
        list: async () => [],
        send: sent,
        stop,
        update: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
      },
    } as never,
  });
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  db.setLocale("en");
  db.syncProjects([{ id: projectId, name: "Nova" }]);
  db.updateProjectProfile({ projectId, gmThreadId: "thr_gm" });
  const handBack = vi.fn(async (_id: string, _note?: string): Promise<unknown> => undefined);
  const create = vi.fn(async (_: unknown): Promise<unknown> => undefined);
  const toManager = vi.fn(async (_scope: string, _text: string): Promise<unknown> => undefined);
  const describeProject = vi.fn(async ({ text }: { text: string }) => ({ key: `project_${text}`, projectId: null, label: text }));
  /** The plugin with this database; the second one is the same board after a restart. */
  const start = () => {
    let disposed = false;
    const held = createHeldActions(room, db, {
      isDisposed: () => disposed,
      handBack,
      sendToManager: toManager,
      newProject: { describe: describeProject, create },
    });
    const plugin = {
      ...held,
      dispose() {
        disposed = true;
        held.dispose();
      },
    };
    running.push(plugin);
    return plugin;
  };
  return { room, db, sqlite, sent, stop, spawned, handBack, toManager, create, describeProject, held: start(), start };
}

type Case = {
  act: OwnerAct;
  key: string;
  /** What the board looks like as long as he can take it back. */
  before: () => void;
  after: () => void | Promise<void>;
};

const ask = (db: ExecutiveCenterDb, prompt = "Which colour?") =>
  db.askDecision({ projectId, taskId: null, prompt, choices: ["Blue", "Red"], blocking: true });
const agentTask = (db: ExecutiveCenterDb, title: string) => db.createTask({ projectId, title, ownerKind: "agent" });
const saidToTeam = ({ sent }: Board) => JSON.stringify(sent.mock.calls);

/** Every press that waits: what it does, and the board before and after. */
const presses: Record<HeldActionKind, (b: Board) => Case> = {
  answer(b) {
    const { id } = ask(b.db);
    return {
      act: { kind: "answer", id, selectedChoices: ["Red"] },
      key: `decision_${id}`,
      before: () => expect(b.db.getDecision(id)?.status).toBe("open"),
      after: () => {
        expect(b.db.getDecision(id)).toMatchObject({ status: "answered", selectedChoices: ["Red"] });
        expect(saidToTeam(b)).toContain("Answer: Red");
      },
    };
  },
  solution(b) {
    const task = agentTask(b.db, "Build the Windows package");
    const { id } = b.db.createEscalation({ projectId, taskId: task.id, level: "human", obstacleSummary: "No certificate" });
    return {
      act: { kind: "solution", id, choice: "Ship it without a certificate" },
      key: `escalation_${id}`,
      before: () => expect(b.db.getEscalation(id)?.level).toBe("human"),
      after: () =>
        expect(b.db.getEscalation(id)).toMatchObject({
          level: "resolved",
          resolvedBy: "owner",
          resolutionSummary: "Ship it without a certificate",
        }),
    };
  },
  approve(b) {
    const { id } = agentTask(b.db, "Finish the menu");
    b.db.addEvidence({ taskId: id, summary: "All items open their page" });
    b.db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
    return {
      act: { kind: "approve", id },
      key: `review_${id}`,
      before: () => expect(b.db.getTask(id)?.stage).toBe("review"),
      after: () => expect(b.db.getTask(id)?.stage).toBe("done"),
    };
  },
  changes(b) {
    const { id } = agentTask(b.db, "Finish the menu");
    b.db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
    const words = () => b.db.listOwnerDirectives({ taskId: id }).map((d) => d.summary);
    return {
      act: { kind: "changes", id, feedback: "Make the letters larger" },
      key: `review_${id}`,
      before: () => expect(words()).toEqual([]),
      after: () => expect(words()).toEqual(["Make the letters larger"]),
    };
  },
  done(b) {
    const { id } = b.db.createTask({ projectId, title: "Sign the contract", ownerKind: "human" });
    return {
      act: { kind: "done", id },
      key: `own_step_${id}`,
      before: () => expect(b.db.getTask(id)?.stage).not.toBe("done"),
      after: () => expect(b.db.getTask(id)?.stage).toBe("done"),
    };
  },
  step_done(b) {
    const { id } = b.db.createSubtask({ taskId: agentTask(b.db, "Publish the page").id, title: "Pay for the domain", ownerKind: "human" });
    return {
      act: { kind: "step_done", id },
      key: `step_${id}`,
      before: () => expect(b.db.getSubtask(id)?.status).not.toBe("done"),
      after: () => expect(b.db.getSubtask(id)?.status).toBe("done"),
    };
  },
  hand_over(b) {
    const { id } = b.db.createTask({ projectId, title: "Write the release notes", ownerKind: "human" });
    return {
      act: { kind: "hand_over", id },
      key: `own_step_${id}`,
      before: () => expect(b.db.getTask(id)?.ownerKind).toBe("human"),
      after: () => expect(b.db.getTask(id)?.ownerKind).toBe("agent"),
    };
  },
  to_manager(b) {
    const { id } = agentTask(b.db, "Choose the store pictures");
    b.db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
    return {
      act: { kind: "to_manager", id },
      key: `review_${id}`,
      before: () => expect(b.db.getTask(id)?.reviewLane).toBe("owner"),
      after: () => {
        expect(b.db.getTask(id)).toMatchObject({ stage: "review", reviewLane: "executive_review" });
        expect(b.db.listOwnerDirectives({ taskId: id }).map((d) => d.actionKind)).toEqual(["delegate_to_gm"]);
      },
    };
  },
  hand_back(b) {
    const task = agentTask(b.db, "Sign in to the store");
    const { id } = b.db.createTakeoverSession({
      projectId,
      taskId: task.id,
      threadId: "thr_sign",
      kind: "manual_override",
      summary: "",
      instructionsAr: "سجّل دخولك",
      instructionsEn: "Sign in",
    });
    return {
      act: { kind: "hand_back", id, note: "I am signed in" },
      key: `takeover_${id}`,
      before: () => expect(b.handBack).not.toHaveBeenCalled(),
      after: () => expect(b.handBack.mock.calls).toEqual([[id, "I am signed in"]]),
    };
  },
  delete_task(b) {
    const { id } = agentTask(b.db, "An old idea");
    return {
      act: { kind: "delete_task", id },
      key: `task_${id}`,
      before: () => expect(b.db.getTask(id)).not.toBeNull(),
      after: () => expect(b.db.getTask(id)).toBeNull(),
    };
  },
  give_order(b) {
    const { refusal } = proposeOrders(b.db, projectId, [
      { title: "Build the shop", outcome: "People can order honey", work: [{ title: "The page of the shop", targetOutcome: "It opens" }] },
    ]);
    expect(refusal).toBeNull();
    const { id } = b.db.listOwnerOrders()[0]!;
    const titles = () => b.db.listProjectTasks(projectId).map((t) => t.title);
    return {
      act: { kind: "give_order", id },
      key: `order_${id}`,
      before: () => {
        expect(titles()).toEqual([]);
        expect(b.db.listOwnerOrders()).toMatchObject([{ id, state: "proposed" }]);
      },
      after: () => {
        expect(titles()).toEqual(["The page of the shop"]);
        expect(b.db.listOwnerOrders()).toMatchObject([{ id, state: "given" }]);
        expect(saidToTeam(b)).toContain("Build the shop");
      },
    };
  },
  new_project(b) {
    const act = { kind: "new_project", text: "A shop for honey" } as const;
    return {
      act,
      key: "project_A shop for honey",
      before: () => expect(b.create).not.toHaveBeenCalled(),
      after: () => expect(b.create.mock.calls.map(([made]) => made)).toEqual([act]),
    };
  },
};

describe.each(HELD_ACTION_KINDS)("a press can be taken back: %s", (kind) => {
  it("reaches the team only when the time to take it back is over", async () => {
    const b = newBoard();
    const { act, key, before, after } = presses[kind](b);
    const { outcome, snapshot } = await b.held.hold(act);
    expect(outcome).toBe("held");
    expect(snapshot.heldActions).toMatchObject([{ key, kind, state: "held", error: null }]);
    expect(boardSnapshotSchema.safeParse(snapshot).error?.issues ?? []).toEqual([]);

    await pass(UNDO_MS - 100);
    before();
    expect(b.sent).not.toHaveBeenCalled();

    await pass(1_200);
    await vi.waitFor(after);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
  });

  it("leaves nothing behind when he takes it back", async () => {
    const b = newBoard();
    const { act, key, before } = presses[kind](b);
    await b.held.hold(act);
    await pass(UNDO_MS - 100);
    const { undone, snapshot } = b.held.undo(key);
    expect(undone).toBe(true);
    expect(snapshot.heldActions).toEqual([]);
    await pass(60_000);
    before();
    expect(b.sent).not.toHaveBeenCalled();
    // The same press works again.
    expect((await b.held.hold(act)).outcome).toBe("held");
  });

  it("is carried out once after a restart in the meantime", async () => {
    const b = newBoard();
    const { act, before, after } = presses[kind](b);
    await b.held.hold(act);
    await pass(3_000);
    b.held.dispose();
    await pass(60_000);
    before();

    b.start();
    before();
    await pass(HOLD_MS);
    await vi.waitFor(after);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
  });
});

describe("two presses on the same matter", () => {
  it("the first one counts, from whichever window the second comes", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    const answer = (choice: string): OwnerAct => ({ kind: "answer", id, selectedChoices: [choice] });
    expect((await b.held.hold(answer("Red"))).outcome).toBe("held");
    const second = await b.held.hold(answer("Blue"));
    expect(second.outcome).toBe("taken");
    expect(second.snapshot.heldActions?.map((a) => a.label)).toEqual(["Red"]);
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getDecision(id)?.selectedChoices).toEqual(["Red"]));
  });

  it("an approval and a change request about the same work exclude each other", async () => {
    const b = newBoard();
    const { act } = presses.approve(b);
    await b.held.hold(act);
    expect((await b.held.hold({ kind: "changes", id: (act as { id: string }).id, feedback: "Larger letters" })).outcome).toBe("taken");
  });

  it("comes too late when it has begun, and says so", async () => {
    const b = newBoard();
    const { act, key } = presses.hand_back(b);
    let finish = () => {};
    b.handBack.mockImplementation(() => new Promise((done) => (finish = () => done(undefined))));
    await b.held.hold(act);
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "running" }]);
    expect(b.held.undo(key).undone).toBe(false);
    expect((await b.held.hold(act)).outcome).toBe("taken");
    finish();
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.handBack).toHaveBeenCalledTimes(1);
  });
});

describe("a matter that is settled before his press is carried out", () => {
  it("drops the press without a word to anyone", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    await b.held.hold({ kind: "answer", id, selectedChoices: ["Red"] });
    await pass(2_000);
    b.db.answerDecision(id, "Blue");
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.db.getDecision(id)?.answer).toBe("Blue");
    expect(b.sent).not.toHaveBeenCalled();
  });

  it("holds nothing when there is nothing left to settle", async () => {
    const b = newBoard();
    const { act } = presses.approve(b);
    b.db.updateTask((act as { id: string }).id, { stage: "done" }, "owner");
    const { outcome, snapshot } = await b.held.hold(act);
    expect(outcome).toBe("settled");
    expect(snapshot.heldActions).toEqual([]);
    expect((await b.held.hold({ kind: "delete_task", id: "task_gone" })).outcome).toBe("settled");
  });

  it("takes a newer answer to a question that he has answered before", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    b.db.answerDecision(id, "Blue", { selectedChoices: ["Blue"] });
    await pass(60_000);
    expect((await b.held.hold({ kind: "answer", id, selectedChoices: ["Red"] })).outcome).toBe("held");
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getDecision(id)?.selectedChoices).toEqual(["Red"]));
  });
});

describe("what he typed on one of the 5 matters, after he was asked once more what he means", () => {
  /** A question that only he can answer, or an obstacle that only he can clear, while the plugin starts again before it is carried out. */
  const kinds = ["a question", "an obstacle"] as const;
  type Kind = (typeof kinds)[number];
  const YES = "Yes, buy it for 25 USD";
  const onCard = (b: Board, kind: Kind, ownerGate: OwnerGate = "financial_spend", title = "Publish the shop on Google Play") => {
    const task = agentTask(b.db, title);
    const act = (marked: string | null, words: string, meant?: OwnerMeaning) => {
      const pressed = meant && { meant, matter: ownerGate };
      return kind === "an obstacle"
        ? { kind: "solution" as const, id, ...(marked ? { choice: marked } : {}), manualGuidance: words, pressed }
        : { kind: "answer" as const, id, selectedChoices: marked ? [marked] : [], manualAnswer: words, pressed };
    };
    const id = kind === "an obstacle" ? stuck().id : asked().id;
    function stuck() {
      b.db.updateTask(task.id, { stage: "blocked", blockedReason: "The store wants a fee" }, "owner");
      const esc = b.db.createEscalation({ projectId, taskId: task.id, level: "human", obstacleSummary: "The store wants a fee of 25 USD", choices: [YES, "No"] });
      return b.db.updateEscalation(esc.id, { ownerGate });
    }
    function asked() {
      return b.db.askDecision({ projectId, taskId: task.id, prompt: "Shall we pay the store 25 USD?", choices: [YES, "No"], category: "approval", ownerGate });
    }
    return {
      task,
      id,
      press: (words: string, meant?: OwnerMeaning): OwnerAct => act(null, words, meant),
      pressWith: (marked: string, words: string, meant: OwnerMeaning): OwnerAct => act(marked, words, meant),
      kept: () => (kind === "an obstacle" ? b.db.getEscalation(id) : b.db.getDecision(id))?.pressed,
    };
  };
  const rests = (b: Board, id: string) => b.db.getTask(id)?.blockedKind === "owner_hold";
  const carriedOut = async (b: Board, act: OwnerAct) => {
    expect((await b.held.hold(act)).outcome).toBe("held");
    const [held] = b.db.listHeldActions();
    await pass(2_000);
    b.held.dispose();
    b.held = b.start();
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    return held!;
  };
  /** What the next agent of the task reads when it is started, by him or by the team. */
  const nextAgentReads = async (b: Board, taskId: string): Promise<string> => {
    await stopTaskAgent(b.room, b.db, taskId);
    b.spawned.mockClear();
    await startOrQueueTask(b.room, b.db, taskId, { force: true, ownerExplicit: true });
    const prompt = b.spawned.mock.calls.map(([made]) => JSON.stringify(made)).find((said) => said.includes(b.db.getTask(taskId)!.title));
    expect(prompt).toBeDefined();
    return prompt!.replaceAll('\\"', '"');
  };

  describe.each(kinds)("%s: nothing goes through by the middle or the last choice", (kind) => {
    it.each(OWNER_GATES)("%s", async (gate) => {
      // Also in a task that names none of these matters itself.
      for (const [meant, title] of [["instead", "Publish the shop on Google Play"], ["wait", "Publish the shop on Google Play"], ["instead", "Open the shop"]] as const) {
        const b = newBoard();
        const { task, id, pressWith, kept } = onCard(b, kind, gate, title);
        // What he had marked before he wrote is the very thing he then refuses.
        await carriedOut(b, pressWith(YES, "yes, but look for a cheaper one first", meant));
        expect(kept(), meant).toEqual({ meant, matter: gate });
        expect(rests(b, task.id), meant).toBe(meant === "wait");
        const card = b.db.getDecision(id);
        if (card) {
          expect(card.selectedChoices, meant).toEqual([]);
          expect(decisionAnswerIntent(b.db, card), meant).toBe(meant === "wait" ? "hold" : "continue");
        } else expect(b.db.getEscalation(id)?.resolutionSummary, meant).toBe("yes, but look for a cheaper one first");

        const [said] = b.db.listOwnerDirectives({ taskId: task.id });
        expect(said!.summary, meant).toMatch(/^He REFUSED what he was asked/);
        expect(said!.details, meant).toMatch(/He pressed what he means by it: NO to /);
        expect(`${saidToTeam(b)}${said!.details}`, meant).not.toMatch(/YES to exactly/);

        const prompt = await nextAgentReads(b, task.id);
        expect(prompt, meant).toMatch(/He REFUSED what he was asked.*yes, but look for a cheaper one first/);
        expect(prompt, meant).toMatch(/That is a NO\. He pressed what he means by it: NO to /);
        expect(prompt, meant).not.toContain("If it clearly allows exactly this step");
        expect(b.db.readBoardFacts(projectId).ownerAnswers.map((a) => a.pressed?.meant), meant).toEqual(card ? [meant] : []);
      }
    });
  });

  it.each(kinds)("does what his words say instead, and tells it to manager and agent: %s", async (kind) => {
    const b = newBoard();
    const { task, press } = onCard(b, kind);
    const held = await carriedOut(b, press("Not now, too expensive. Look for a cheaper service", "instead"));
    expect(held.label).toBe("Don't pay, go by my words: Not now, too expensive. Look for a cheaper service");
    expect(rests(b, task.id)).toBe(false);
    const heard = saidToTeam(b);
    expect(heard).toContain("Look for a cheaper service");
    expect(heard).toContain("NO to paying. It must not happen, not in another way either. Do what his words say instead, and go on with the work that way");
    expect(heard).not.toContain("ON HOLD");
    expect(boardSnapshotSchema.safeParse(publishSnapshot(b.room, b.db)).error?.issues ?? []).toEqual([]);
  });

  it("tells the team of what he had marked, as far as his words ask for it", async () => {
    const b = newBoard();
    const { id } = b.db.askDecision({ projectId, taskId: null, prompt: "Which shop shall we pay?", choices: ["Shopify", "Salla"], category: "approval", ownerGate: "financial_spend" });
    await carriedOut(b, { kind: "answer", id, selectedChoices: ["Salla"], manualAnswer: "this one, but the free plan", pressed: { meant: "instead", matter: "financial_spend" } });
    expect(b.db.getDecision(id)?.selectedChoices).toEqual([]);
    expect(saidToTeam(b)).toContain('Before he said no he had marked on the card: \\"Salla\\"');
  });

  it("keeps a choice that is a no itself", async () => {
    const b = newBoard();
    const { id, pressWith } = onCard(b, "a question");
    await carriedOut(b, pressWith("No", "too expensive", "wait"));
    expect(b.db.getDecision(id)?.selectedChoices).toEqual(["No"]);
  });

  it.each(kinds)("goes on when he has pressed yes, whatever word it begins with: %s", async (kind) => {
    for (const words of ["لا مانع", "لا مشكلة", "no problem"]) {
      const b = newBoard();
      const { task, press, kept } = onCard(b, kind);
      await carriedOut(b, press(words, "yes"));
      expect(rests(b, task.id), words).toBe(false);
      expect(saidToTeam(b), words).not.toContain("ON HOLD");
      expect(kept()?.meant, words).toBe("yes");
      expect(await nextAgentReads(b, task.id), words).toContain("If it clearly allows exactly this step");
      expect(boardSnapshotSchema.safeParse(publishSnapshot(b.room, b.db)).error?.issues ?? []).toEqual([]);
    }
  });

  it.each(kinds)("waits when he has said that it has to wait: %s", async (kind) => {
    for (const words of ["كنسل", "غالي", "yes, but it is too expensive"]) {
      const b = newBoard();
      const { task, press, kept } = onCard(b, kind);
      await carriedOut(b, press(words, "wait"));
      expect(rests(b, task.id), words).toBe(true);
      expect(kept()?.meant, words).toBe("wait");
    }
  });

  it.each(kinds)("is read as before when he was not asked: %s", async (kind) => {
    for (const [words, waits] of [["No, wait", true], ["Yes, pay it", false], ["كنسل", false]] as const) {
      const b = newBoard();
      const { task, press, kept } = onCard(b, kind);
      await carriedOut(b, press(words));
      expect(rests(b, task.id), words).toBe(waits);
      expect(kept(), words).toBeUndefined();
    }
  });

  it("can be changed in every direction, and the newest one counts", async () => {
    const words: Record<OwnerMeaning, string> = { yes: "لا مانع", instead: "ابحثوا عن خدمة أرخص", wait: "غالي" };
    for (const [first, second] of OWNER_MEANINGS.flatMap((a) => OWNER_MEANINGS.filter((z) => z !== a).map((z) => [a, z] as const))) {
      const way = `${first} > ${second}`;
      const b = newBoard();
      const { task, id, press, kept } = onCard(b, "a question");
      await carriedOut(b, press(words[first], first));
      await pass(60_000);
      await carriedOut(b, press(words[second], second));
      expect(kept()?.meant, way).toBe(second);
      expect(decisionAnswerIntent(b.db, b.db.getDecision(id)!), way).toBe(second === "wait" ? "hold" : "continue");
      expect(rests(b, task.id), way).toBe(second === "wait");
      const prompt = await nextAgentReads(b, task.id);
      if (second === "yes") expect(prompt, way).toMatch(/He agreed: .*لا مانع.*If it clearly allows/);
      else expect(prompt, way).toMatch(/He REFUSED.*That is a NO/);
      expect(prompt, way).not.toContain(words[first]);
    }
  });

  describe("a no that he changes into a yes", () => {
    const start = async (b: Board, title = "Publish the shop on Google Play") => {
      const made = onCard(b, "a question", "financial_spend", title);
      await carriedOut(b, made.press("غالي", "wait"));
      expect(rests(b, made.task.id)).toBe(true);
      await pass(60_000);
      b.spawned.mockClear();
      return made;
    };
    const goesOn = async (b: Board, taskId: string) => {
      await vi.waitFor(() => expect(b.spawned).toHaveBeenCalledTimes(1));
      expect(b.db.getTask(taskId)).toMatchObject({ stage: "doing", activeThreadId: "thr_new" });
      return JSON.stringify(b.spawned.mock.calls);
    };

    it.each(["yes", "instead"] as const)("lets the work go on, and its agent has the new answer: %s", async (meant) => {
      const b = newBoard();
      const { task, press } = await start(b);
      await carriedOut(b, press("لا مانع، ادفعوا الآن", meant));
      expect(await goesOn(b, task.id)).toContain("لا مانع، ادفعوا الآن");
    });

    it("also with a button alone", async () => {
      const b = newBoard();
      const { task, id } = onCard(b, "a question");
      await carriedOut(b, { kind: "answer", id, selectedChoices: ["No"] });
      expect(rests(b, task.id)).toBe(true);
      await pass(60_000);
      b.spawned.mockClear();
      await carriedOut(b, { kind: "answer", id, selectedChoices: [YES] });
      expect(await goesOn(b, task.id)).toContain(YES);
    });

    it("does not start work that he has stopped himself since", async () => {
      const b = newBoard();
      const { task, press } = await start(b);
      const stopped = { projectId, taskId: task.id, sourceKind: "manual_stop", sourceId: task.id, actionKind: "stop_agent" as const, summary: "Owner manually stopped task agent" };
      b.db.recordOwnerDirective(stopped);
      b.db.updateTask(task.id, { activeThreadId: "thr_at_rest" }, "owner");
      await carriedOut(b, press("لا مانع", "yes"));
      expect(rests(b, task.id)).toBe(true);
      expect(b.spawned).not.toHaveBeenCalled();
      expect(b.db.getTask(task.id)!.blockedReason).toContain("Stopped by the owner.");
      // A message would wake its agent, so the answer waits for it.
      expect(b.sent.mock.calls.map(([m]) => (m as { threadId: string }).threadId)).not.toContain("thr_at_rest");
      expect(await nextAgentReads(b, task.id)).toMatch(/OWNER ANSWER[^]*لا مانع/);
    });

    it.each(["wait", "instead"] as const)("tells the next agent nothing of a yes that he has taken back before it began: %s", async (meant) => {
      const b = newBoard();
      const { task, press } = await start(b);
      b.db.recordOwnerDirective({ projectId, taskId: task.id, sourceKind: "manual_stop", sourceId: task.id, actionKind: "stop_agent", summary: "Owner manually stopped task agent" });
      await carriedOut(b, press("لا مانع، ادفعوا", "yes"));
      await pass(60_000);
      await carriedOut(b, press("غيّرت رأيي", meant));
      expect(rests(b, task.id)).toBe(true);
      const read = await nextAgentReads(b, task.id);
      expect(read).toContain("غيّرت رأيي");
      expect(read).not.toContain("لا مانع، ادفعوا");
    });

    it("waits for his other answer that lets the same work rest, and then says that one", async () => {
      const b = newBoard();
      const { task, id, press } = await start(b);
      const shown = () => ownerQueue(publishSnapshot(b.room, b.db)).later;
      expect(shown()).toMatchObject([{ taskId: task.id, answer: `decision_${id}` }]);
      const other = b.db.askDecision({ projectId, taskId: task.id, prompt: "Shall we publish it?", choices: ["Yes", "No"], category: "approval", ownerGate: "live_public_release" });
      await carriedOut(b, { kind: "answer", id: other.id, selectedChoices: ["No"] });
      expect(shown()).toMatchObject([{ taskId: task.id, answer: `decision_${other.id}` }]);
      await pass(60_000);
      await carriedOut(b, { kind: "answer", id: other.id, selectedChoices: ["Yes"] });
      expect(rests(b, task.id)).toBe(true);
      expect(b.spawned).not.toHaveBeenCalled();
      expect(b.db.getTask(task.id)!.blockedReason).toContain("No, wait: غالي");
      expect(shown()).toMatchObject([{ taskId: task.id, answer: `decision_${id}` }]);
      await pass(60_000);
      await carriedOut(b, press("لا مانع", "yes"));
      await goesOn(b, task.id);
    });
  });

  it("counts for that answer only: the next one is read for itself", async () => {
    const b = newBoard();
    const { task, id, press } = onCard(b, "a question");
    const intent = () => decisionAnswerIntent(b.db, b.db.getDecision(id)!);
    await carriedOut(b, press("غالي", "wait"));
    expect(intent()).toBe("hold");
    await pass(60_000);
    await carriedOut(b, { kind: "answer", id, selectedChoices: [YES] });
    expect(intent()).toBe("continue");
    await pass(60_000);
    await carriedOut(b, press("لا مانع", "yes"));
    expect(intent()).toBe("continue");
    await pass(60_000);
    await carriedOut(b, { kind: "answer", id, selectedChoices: ["No"] });
    expect(intent()).toBe("hold");
    expect(rests(b, task.id)).toBe(true);
  });

  it("does not outlive an answer that an older version of the plugin has taken", async () => {
    const b = newBoard();
    const { id, press, kept } = onCard(b, "a question");
    await carriedOut(b, press("لا مانع", "yes"));
    await pass(60_000);
    // That version writes the columns it knows.
    b.sqlite.prepare("UPDATE decisions SET answer = ?, selected_choices_json = ?, manual_answer = NULL, answered_at = ? WHERE id = ?").run("No", '["No"]', Date.now(), id);
    expect(kept()).toBeUndefined();
    expect(decisionAnswerIntent(b.db, b.db.getDecision(id)!)).toBe("hold");

    const other = newBoard();
    const obstacle = onCard(other, "an obstacle");
    await carriedOut(other, obstacle.press("لا مانع", "yes"));
    await pass(60_000);
    other.sqlite.prepare("UPDATE escalations SET level = 'human', level_entered_at = ? WHERE id = ?").run(Date.now(), obstacle.id);
    expect(obstacle.kept()).toBeUndefined();
  });

  it.each(kinds)("stands among what the team has gone on with, unless it waits: %s", async (kind) => {
    for (const meant of OWNER_MEANINGS) {
      const b = newBoard();
      const { task, id, press } = onCard(b, kind);
      await carriedOut(b, press(meant === "yes" ? "لا مانع" : "غالي", meant));
      const { later, past, decided } = ownerQueue(publishSnapshot(b.room, b.db));
      // A question that he has not agreed to can still be answered anew. An obstacle is gone.
      const isOver = meant === "yes" || (meant === "instead" && kind === "an obstacle");
      expect(past.map((p) => p.taskId), meant).toEqual(isOver ? [task.id] : []);
      expect(decided.map((d) => (d.kind === "decision" ? d.card.id : d.kind)), meant).toEqual(meant !== "yes" && kind === "a question" ? [id] : []);
      expect(later.map((item) => [item.taskId, item.why]), meant).toEqual(meant === "wait" ? [[task.id, "his_answer"]] : []);
      if (meant !== "wait" || kind !== "a question") continue;
      // The way back to his answer stands beside the work as long as it waits for him, in either language of the board.
      const month = Date.now() + 30 * 24 * 3_600_000;
      for (const locale of ["ar", "en"] as const) {
        b.db.setLocale(locale);
        const queue = ownerQueue(publishSnapshot(b.room, b.db), null, month);
        expect(queue.later).toMatchObject([{ taskId: task.id, answer: `decision_${id}` }]);
        expect(queue.decided.map((d) => d.id)).toEqual([id]);
      }
      b.db.updateTask(task.id, { stage: "blocked", blockedReason: "Stopped by the owner. It goes on only when the owner starts it again.", blockedKind: "owner_hold" }, "owner");
      expect(ownerQueue(publishSnapshot(b.room, b.db), null, month).later[0]).not.toHaveProperty("answer");
    }
  });

  it("accepts the finished project, or does not, as he has pressed", async () => {
    for (const meant of OWNER_MEANINGS) {
      const b = newBoard();
      b.db.updateTask(agentTask(b.db, "Open the shop").id, { stage: "done" }, "owner");
      const { id } = askFinalApproval(b.room, b.db, projectId, "All is done");
      await carriedOut(b, { kind: "answer", id, selectedChoices: [], manualAnswer: "yes, once the logo is bigger", pressed: { meant, matter: "final_launch_signoff" } });
      expect(b.db.getProject(projectId)?.status === "completed", meant).toBe(meant === "yes");
      const more = b.db.listProjectTasks(projectId).filter((t) => t.stage !== "done").map((t) => t.title);
      expect(more, meant).toEqual(meant === "instead" ? ["yes, once the logo is bigger"] : []);
      expect(Boolean(b.db.getFinalRound(projectId)?.askAgainAt), meant).toBe(meant === "wait");
      // He is asked again by itself, so nothing of it is put off, and his answer says what it does to the project.
      const board = publishSnapshot(b.room, b.db);
      expect(board.decisions.find((d) => d.id === id)?.askedByBoard, meant).toBe(true);
      expect(ownerQueue(board).later, meant).toEqual([]);
      if (meant === "wait") {
        expect(proposeCompletion(b.room, b.db, projectId, "All is done")).toContain("ALREADY_ANSWERED: The owner was asked about exactly this result and answered: He REFUSED");
      }
    }
  });
});

describe("a question that is gone before his answer is carried out", () => {
  const waiting = ({ room, db }: Board) => ownerQueue(publishSnapshot(room, db)).waiting.map((i) => i.key);

  it("was written again: he reads that it has changed, until he has answered the new one", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    await b.held.hold({ kind: "answer", id, selectedChoices: ["Red"] });
    await pass(2_000);
    const again = ask(b.db, "Which colour has the door?");
    b.db.deleteDecision(id);
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toMatchObject([{ key: `decision_${id}`, state: "failed", error: "QUESTION_CHANGED" }]);
    expect(waiting(b)).toEqual([`decision_${again.id}`]);
    await b.held.sweep();
    expect(b.db.listHeldActions()).toHaveLength(1);

    await b.held.hold({ kind: "answer", id: again.id, selectedChoices: ["Red"] });
    await pass(HOLD_MS);
    await b.held.sweep();
    expect(b.db.getDecision(again.id)?.selectedChoices).toEqual(["Red"]);
    expect(b.db.listHeldActions()).toEqual([]);
  });

  it.each([
    ["en", "This question was taken back before your answer arrived, so your answer was not sent."],
    ["ar", "سُحب هذا السؤال قبل وصول إجابتك، فلم تُرسل."],
  ] as const)("was taken back: he reads that his answer went nowhere, as long as he leaves it there (%s)", async (locale, sentence) => {
    const b = newBoard();
    b.db.setLocale(locale);
    const { id } = ask(b.db);
    ask(b.db, "How large?");
    await b.held.hold({ kind: "answer", id, selectedChoices: ["Red"] });
    await pass(2_000);
    b.db.deleteDecision(id);
    await pass(HOLD_MS);
    await b.held.sweep();
    expect(b.db.listHeldActions()).toMatchObject([{ state: "failed", error: sentence }]);
    expect(b.sent).not.toHaveBeenCalled();
    b.held.undo(`decision_${id}`);
    expect(b.db.listHeldActions()).toEqual([]);
  });
});

describe("a solution that research numbers anew before his choice is carried out", () => {
  const list = (...titles: string[]) =>
    titles.map((title, i) => ({
      rank: i + 1, title, plainSummary: `${title}.`, pros: "", cons: "", effort: "", executionPlan: `Do it: ${title}`,
      risk: "low" as const, confidence: 80, recommended: i === 0, intent: "continue" as const,
    }));
  /** He is shown three solutions, and the work he is asked about. */
  function askWithSolutions(b: Board) {
    const task = agentTask(b.db, "Build the Windows package");
    const { id } = b.db.createEscalation({ projectId, taskId: task.id, level: "human", obstacleSummary: "No certificate" });
    const suggest = (...titles: string[]) =>
      b.db.updateEscalation(id, { researchStatus: "ready", researchSolutions: list(...titles), recommendedAction: titles[0] });
    suggest("Buy a certificate", "Ship it without one", "Wait a month");
    return { id, key: `escalation_${id}`, suggest };
  }

  it("is the one that he saw, wherever it stands by then", async () => {
    const b = newBoard();
    const { id, suggest } = askWithSolutions(b);
    const { snapshot } = await b.held.hold({ kind: "solution", id, solutionRank: 2 });
    expect(snapshot.heldActions).toMatchObject([{ label: "Ship it without one", state: "held" }]);
    await pass(2_000);
    suggest("Ask a friend for one", "Buy a certificate", "Ship it  without one");
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.db.getEscalation(id)).toMatchObject({ level: "resolved", resolvedBy: "owner", resolutionSummary: "Ship it  without one" });
    expect(saidToTeam(b)).not.toContain("Buy a certificate");
  });

  it("stays the second one when two have the same name", async () => {
    const b = newBoard();
    const { id, suggest } = askWithSolutions(b);
    suggest("Ship it without one", "Ship it without one", "Wait a month");
    await b.held.hold({ kind: "solution", id, solutionRank: 2 });
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getEscalation(id)?.level).toBe("resolved"));
    expect(b.db.getEscalation(id)?.attempts.at(-1)?.action).toBe("solution_#2");
  });

  it.each([
    ["en", "This solution is no longer among the suggested ones, so nothing was done. See the new ones and choose again."],
    ["ar", "لم يعد هذا الحل بين الحلول المقترحة، فلم يُنفَّذ. انظر الحلول الجديدة واختر منها."],
  ] as const)("is gone: he reads it, and no other one is carried out in its place (%s)", async (locale, sentence) => {
    const b = newBoard();
    b.db.setLocale(locale);
    const { id, key, suggest } = askWithSolutions(b);
    await b.held.hold({ kind: "solution", id, solutionRank: 2 });
    await pass(2_000);
    suggest("Ask a friend for one", "Buy a certificate", "Wait a month");
    await pass(HOLD_MS);
    await b.held.sweep();
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "failed", error: sentence }]);
    expect(b.db.getEscalation(id)?.level).toBe("human");
    expect(b.sent).not.toHaveBeenCalled();
    // The card is there again with the new ones, and his next choice counts.
    await b.held.hold({ kind: "solution", id, solutionRank: 1 });
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getEscalation(id)?.resolutionSummary).toBe("Ask a friend for one"));
  });

  it("is not on the list when he presses: he reads it at once, and nothing waits", async () => {
    const b = newBoard();
    const { id } = presses.solution(b).act as { id: string };
    await expect(b.held.hold({ kind: "solution", id, solutionRank: 3 })).rejects.toThrow(/^This solution is no longer/);
    expect(b.db.listHeldActions()).toEqual([]);
  });

  it("was pressed before this version: its number is all there is, and it is carried out", async () => {
    const b = newBoard();
    const { id, key } = askWithSolutions(b);
    const act = { kind: "solution", id, solutionRank: 2 } as const;
    b.db.holdAction({ key, kind: act.kind, projectId, label: "Ship it without one", act, dueAt: Date.now(), createdAt: Date.now() });
    await b.held.sweep();
    await vi.waitFor(() => expect(b.db.getEscalation(id)?.resolutionSummary).toBe("Ship it without one"));
  });
});

describe("a clock that is set back", () => {
  const HOURS = 4 * 60 * 60_000;

  it.each(["at work", "started again"])("does not keep from the team what he has pressed (%s)", async (plugin) => {
    const b = newBoard();
    const { act, before, after } = presses.answer(b);
    await b.held.hold(act);
    await pass(2_000);
    vi.setSystemTime(Date.now() - HOURS);
    if (plugin === "started again") {
      b.held.dispose();
      b.start();
    }
    await pass(5_000);
    before();
    await pass(HOLD_MS);
    await vi.waitFor(after);
    expect(b.db.listHeldActions()).toEqual([]);
  });

  it("does not keep him from changing an answer that he gave before", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    b.db.answerDecision(id, "Blue", { selectedChoices: ["Blue"] });
    vi.setSystemTime(Date.now() - HOURS);
    expect((await b.held.hold({ kind: "answer", id, selectedChoices: ["Red"] })).outcome).toBe("held");
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getDecision(id)?.selectedChoices).toEqual(["Red"]));
  });
});

describe("work that he deletes while an agent is at it", () => {
  it("ends that agent before anybody else starts in its place", async () => {
    const b = newBoard();
    const { id } = agentTask(b.db, "An old idea");
    b.db.updateTask(id, { stage: "doing", activeThreadId: "thr_at_work" }, "owner");
    await b.held.hold({ kind: "delete_task", id });
    await pass(UNDO_MS - 100);
    expect(b.stop).not.toHaveBeenCalled();
    await pass(1_200);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.stop.mock.calls).toEqual([[{ threadId: "thr_at_work" }]]);
  });

  it("disturbs no chat that is at rest", async () => {
    const b = newBoard();
    const { id } = agentTask(b.db, "An old idea");
    b.db.updateTask(id, { stage: "blocked", activeThreadId: "thr_at_rest" }, "owner");
    await b.held.hold({ kind: "delete_task", id });
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.stop).not.toHaveBeenCalled();
  });
});

describe("what he wrote for a new project", () => {
  const act = {
    kind: "new_project",
    text: "A shop for honey.\nThe test login: password: hunter2-xyz",
    name: "Honey",
    parentFolder: "E:\\new",
  } as const;

  it("comes back word for word in every window, and stands in no diary", async () => {
    const b = newBoard();
    b.create.mockRejectedValueOnce(new Error("no"));
    const words = { text: act.text, name: act.name, parentFolder: act.parentFolder };
    const { snapshot } = await b.held.hold(act);
    expect(boardSnapshotSchema.parse(snapshot).heldActions).toMatchObject([{ state: "held", ...words }]);
    await pass(HOLD_MS);
    const { heldActions, activity } = boardSnapshotSchema.parse(publishSnapshot(b.room, b.db));
    expect(heldActions).toMatchObject([{ state: "failed", ...words }]);
    expect(b.create).toHaveBeenCalledWith(act, expect.any(Number));
    expect(JSON.stringify(activity)).not.toMatch(/honey|hunter2/i);
  });

  it("is only there for what he wrote", async () => {
    const b = newBoard();
    await b.held.hold({ kind: "new_project", text: "A shop for honey" });
    await b.held.hold(presses.answer(b).act);
    const [project, answer] = b.db.listHeldActions();
    expect(project).toMatchObject({ text: "A shop for honey" });
    // The server refuses an answer with an `undefined` in it.
    for (const field of ["name", "parentFolder"]) expect(project).not.toHaveProperty(field);
    for (const field of ["text", "name", "parentFolder"]) expect(answer).not.toHaveProperty(field);
  });
});

describe("a press that does not work", () => {
  it("comes back with its reason, and works when he tries again", async () => {
    const b = newBoard();
    const { act, key } = presses.hand_back(b);
    b.handBack.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:39886"));
    await b.held.hold(act);
    await pass(HOLD_MS);
    // What the owner may read is a code that the page knows. The rest stands in the log.
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "failed", error: "NOT_DONE" }]);
    await pass(60_000);
    expect(b.handBack).toHaveBeenCalledTimes(1);

    b.held.repeat(key);
    await pass(10);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]));
    expect(b.handBack).toHaveBeenCalledTimes(2);
  });

  it("keeps a sentence that was written for him, and a known code", async () => {
    const b = newBoard();
    b.create.mockRejectedValueOnce(new OwnerError("Git is not installed on this computer."));
    await b.held.hold({ kind: "new_project", text: "One" });
    b.create.mockRejectedValueOnce(new Error("QUESTION_CHANGED"));
    await b.held.hold({ kind: "new_project", text: "Two" });
    await pass(HOLD_MS);
    expect(b.db.listHeldActions().map((a) => a.error)).toEqual(["Git is not installed on this computer.", "QUESTION_CHANGED"]);
  });

  it("can be pressed anew instead, also with another choice", async () => {
    const b = newBoard();
    const { act, key } = presses.hand_back(b);
    b.handBack.mockRejectedValueOnce(new Error("no"));
    await b.held.hold(act);
    await pass(HOLD_MS);
    expect((await b.held.hold({ ...act, note: "Signed in now" } as OwnerAct)).outcome).toBe("held");
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "held", error: null }]);
    await pass(HOLD_MS);
    expect(b.handBack.mock.lastCall?.[1]).toBe("Signed in now");
  });

  it("disappears once somebody else has settled the matter, or after a day", async () => {
    const b = newBoard();
    const { act } = presses.hand_back(b);
    b.handBack.mockRejectedValue(new Error("no"));
    await b.held.hold(act);
    await b.held.hold({ kind: "new_project", text: "One" });
    b.create.mockRejectedValue(new Error("no"));
    await pass(HOLD_MS);
    await b.held.sweep();
    expect(b.db.listHeldActions()).toHaveLength(2);
    b.db.updateTakeoverSession((act as { id: string }).id, { status: "resumed", resolvedAt: Date.now() });
    await b.held.sweep();
    expect(b.db.listHeldActions().map((a) => a.kind)).toEqual(["new_project"]);
    await pass(24 * 60 * 60_000);
    await b.held.sweep();
    expect(b.db.listHeldActions()).toEqual([]);
  });

  it("does not hide its card for ever when something breaks before the work begins", async () => {
    const b = newBoard();
    const { act, key } = presses.approve(b);
    await b.held.hold(act);
    vi.spyOn(b.db, "readPostponed").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "failed", error: "NOT_DONE" }]);
  });

  it("does not hide its card for ever when the work never comes back", async () => {
    const b = newBoard();
    const { act, key } = presses.hand_back(b);
    b.handBack.mockImplementation(() => new Promise(() => {}));
    await b.held.hold(act);
    await pass(HOLD_MS + 10 * 60_000);
    expect(b.db.listHeldActions()).toMatchObject([{ key, state: "failed" }]);
  });

  it("makes one project out of one press, also when its answer got lost and he pressed again much later", async () => {
    const b = newBoard();
    const act = { kind: "new_project", text: "A shop for honey", press: "mpress000001" } as const;
    expect((await b.held.hold(act)).outcome).toBe("held");
    expect((await b.held.hold(act)).outcome).toBe("taken");
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toEqual([]);
    b.held.dispose();
    const next = b.start();
    expect((await next.hold(act)).outcome).toBe("taken");
    await pass(HOLD_MS);
    expect(b.create).toHaveBeenCalledTimes(1);
    // The same words with a press of their own are a second project that he wants.
    expect((await next.hold({ ...act, press: "mpress000002" })).outcome).toBe("held");
    await pass(HOLD_MS);
    expect(b.create).toHaveBeenCalledTimes(2);
  });

  it("lets him press again for a project that did not work, or that he took back", async () => {
    const b = newBoard();
    const act = { kind: "new_project", text: "A shop for honey", press: "mpress000001" } as const;
    b.create.mockRejectedValueOnce(new OwnerError("Git is not installed on this computer."));
    await b.held.hold(act);
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toMatchObject([{ state: "failed" }]);
    expect((await b.held.hold(act)).outcome).toBe("held");
    b.held.undo(b.db.listHeldActions()[0]!.key);
    expect((await b.held.hold(act)).outcome).toBe("held");
    await pass(HOLD_MS);
    expect(b.create).toHaveBeenCalledTimes(2);
    expect((await b.held.hold(act)).outcome).toBe("taken");
  });

  it("is not called failed while a large project is still being copied from GitHub", async () => {
    const b = newBoard();
    b.create.mockImplementation(() => new Promise((done) => setTimeout(done, 29 * 60_000)));
    await b.held.hold({ kind: "new_project", text: "https://github.com/acme/honey" });
    await pass(HOLD_MS + 28 * 60_000);
    expect(b.db.listHeldActions()).toMatchObject([{ state: "running", error: null }]);
    await pass(2 * 60_000);
    expect(b.db.listHeldActions()).toEqual([]);

    b.create.mockImplementation(() => new Promise(() => {}));
    await b.held.hold({ kind: "new_project", text: "https://github.com/acme/bread" });
    await pass(HOLD_MS + 60 * 60_000);
    expect(b.db.listHeldActions()).toMatchObject([{ state: "failed" }]);
  });

  it("leaves a half-made project to him instead of making a second one after a restart", async () => {
    const b = newBoard();
    b.create.mockImplementation(() => new Promise(() => {}));
    await b.held.hold({ kind: "new_project", text: "A shop for honey" });
    await pass(HOLD_MS);
    b.held.dispose();
    b.start();
    await pass(HOLD_MS);
    expect(b.create).toHaveBeenCalledTimes(1);
    expect(b.db.listHeldActions()).toMatchObject([{ kind: "new_project", state: "failed", error: "CUT_OFF" }]);
  });
});

const terms = {
  title: "Accept the terms of service in the Google Play Console",
  ownerKind: "human",
  humanOnlyReason: "payment_legal_or_owner_signoff",
} as const;
const pay = { ...terms, title: "Pay the yearly fee with your credit card" } as const;
const upload = { title: "Upload the pictures to the storage", ownerKind: "human" } as const;
const named = (title: string) => `\u2068${title}\u2069`;

/** A task, or work of his own, with these steps. */
function work(b: Board, ownerKind: "agent" | "human", steps: readonly Omit<Parameters<ExecutiveCenterDb["createSubtask"]>[0], "taskId">[]) {
  const task = b.db.createTask({ projectId, title: "Bring the app into the store", ownerKind });
  const ids = steps.map((step) => b.db.createSubtask({ taskId: task.id, ...step }).id);
  const handOver = async () => {
    await b.held.hold({ kind: "hand_over", id: task.id });
    expect(ownerQueue(publishSnapshot(b.room, b.db)).waiting).toEqual([]);
    await pass(HOLD_MS);
  };
  /** The card that waits for him now, with its open steps. */
  const card = () =>
    ownerQueue(publishSnapshot(b.room, b.db)).waiting.map((item) => (item.kind === "own_step" ? item.steps.map((s) => s.id) : item.kind));
  return { task, ids, handOver, card };
}

describe("what he hands over", () => {
  it.each([
    ["en", [terms], `Only you can do this step: ${named(terms.title)}`],
    ["ar", [terms], `هذه الخطوة لا يستطيعها غيرك: ${named(terms.title)}`],
    ["en", [terms, pay], `Only you can do these steps: ${named(terms.title)}, ${named(pay.title)}`],
    ["ar", [terms, pay], `هاتان الخطوتان لا يستطيعهما غيرك: ${named(terms.title)}، ${named(pay.title)}`],
  ] as const)("stays with him when nobody else can do any of it, and he reads why (%s, %#)", async (locale, steps, sentence) => {
    for (const ownerKind of ["agent", "human"] as const) {
      const b = newBoard();
      b.db.setLocale(locale);
      const { task, ids, handOver, card } = work(b, ownerKind, steps);
      await handOver();
      expect(b.db.listHeldActions()).toMatchObject([{ kind: "hand_over", state: "failed", error: sentence }]);
      expect(card()).toEqual([ids]);
      expect(b.db.getTask(task.id)?.ownerKind).toBe(ownerKind);
      expect(b.sent).not.toHaveBeenCalled();
    }
  });

  it("goes to the team as far as the team can do it, and the card comes back with the rest", async () => {
    const b = newBoard();
    const { task, ids, handOver, card } = work(b, "agent", [terms, upload]);
    b.db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_at_work" }, "owner");
    await handOver();
    expect(b.db.listHeldActions()).toEqual([]);
    expect(card()).toEqual([[ids[0]]]);
    expect(ids.map((id) => b.db.getSubtask(id)?.ownerKind)).toEqual(["human", "agent"]);
    // The agent at work had left it to him.
    const told = b.sent.mock.calls.map(([m]) => m as { threadId: string }).filter((m) => m.threadId === "thr_at_work");
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).toContain(upload.title);
    expect(JSON.stringify(told)).not.toContain(terms.title);
  });

  it("takes the steps of the team along with his own work, and leaves him the one that is only his", async () => {
    const b = newBoard();
    const { task, ids, handOver, card } = work(b, "human", [{ title: "Prepare the store page", ownerKind: "agent" }, terms]);
    await handOver();
    expect(b.db.listHeldActions()).toEqual([]);
    expect(b.db.getTask(task.id)?.ownerKind).toBe("agent");
    expect(card()).toEqual([[ids[1]]]);
  });

  it("goes to the team as a whole when he says so about work of his own without steps", async () => {
    const b = newBoard();
    const { id } = b.db.createTask({ projectId, ...terms });
    await b.held.hold({ kind: "hand_over", id });
    await pass(HOLD_MS);
    expect(b.db.listHeldActions()).toEqual([]);
    expect(b.db.getTask(id)?.ownerKind).toBe("agent");
  });
});

describe("what he gives to the team although it looks like his alone", () => {
  it("can be taken back, and then the team has every step, with a reminder that money and names still need his yes", async () => {
    for (const ownerKind of ["agent", "human"] as const) {
      const b = newBoard();
      const { task, ids, card } = work(b, ownerKind, [terms, pay]);
      b.db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_at_work" }, "owner");
      const press = () => b.held.hold({ kind: "hand_over", id: task.id, all: true });
      await press();
      expect(b.held.undo(`own_step_${task.id}`).undone).toBe(true);
      await pass(HOLD_MS);
      expect(card()).toEqual([ids]);
      expect(b.db.getSubtask(ids[1]!)?.humanOnlyReason).toBe("payment_legal_or_owner_signoff");

      await press();
      await pass(HOLD_MS);
      expect(b.db.listHeldActions()).toEqual([]);
      expect(card()).toEqual([]);
      expect(ids.map((id) => b.db.getSubtask(id)?.ownerKind)).toEqual(["agent", "agent"]);
      expect(b.db.getTask(task.id)?.ownerKind).toBe("agent");
      const told = b.sent.mock.calls.map(([m]) => m as { threadId: string }).filter((m) => m.threadId === "thr_at_work");
      expect(told).toHaveLength(1);
      expect(JSON.stringify(told)).toContain(pay.title);
      expect(JSON.stringify(told)).toMatch(/no payment, signature or publication/i);
    }
  });
});

describe("a review he gives to the manager", () => {
  it("is not opened again when it was finished meanwhile, and he reads that it was settled", async () => {
    const b = newBoard();
    const { id } = agentTask(b.db, "Choose the store pictures");
    b.db.updateTask(id, { stage: "done" }, "owner");
    expect((await b.held.hold({ kind: "to_manager", id })).outcome).toBe("settled");
    await expect(delegateTaskToExecutiveGm(b.room, b.db, id)).rejects.toThrow();
    expect(b.db.getTask(id)?.stage).toBe("done");
  });
});

describe("a press that says nothing", () => {
  it("is no answer to a question", async () => {
    const b = newBoard();
    const { id } = ask(b.db);
    await expect(b.held.hold({ kind: "answer", id, selectedChoices: [], manualAnswer: "  " })).rejects.toThrow();
    expect(b.db.listHeldActions()).toEqual([]);
  });
});

describe("his last step of a task", () => {
  const done = async (b: Board, id: string | undefined) => {
    await b.held.hold({ kind: "step_done", id: id! });
    await pass(HOLD_MS);
    expect(b.db.getSubtask(id!)?.status).toBe("done");
  };

  it("lets its agent go on, which hears of it once and not before", async () => {
    const b = newBoard();
    const { task, ids, card } = work(b, "agent", [terms, pay]);
    b.db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_at_work" }, "owner");
    await done(b, ids[0]);
    expect(card()).toEqual([[ids[1]]]);
    expect(b.sent).not.toHaveBeenCalled();
    await done(b, ids[1]);
    expect(card()).toEqual([]);
    expect(b.sent).toHaveBeenCalledTimes(1);
    expect(b.sent.mock.calls[0]![0]).toMatchObject({ threadId: "thr_at_work" });
    expect(saidToTeam(b)).toMatch(/Go on with the task.*Accept the terms.*Pay the yearly fee/);
  });

  it.each([
    ["step_done", "done"],
    ["hand_over", "handed over"],
  ] as const)("brings the work it kept waiting back to its manager (%s)", async (kind, what) => {
    const b = newBoard();
    b.db.updateProjectProfile({ projectId, autonomyMode: "full_autonomous" });
    const { task, ids } = work(b, "agent", [upload]);
    b.db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "No pictures yet" }, "owner");
    await b.held.hold({ kind, id: kind === "step_done" ? ids[0]! : task.id });
    await pass(HOLD_MS);
    expect(b.sent).toHaveBeenCalledTimes(1);
    expect(saidToTeam(b)).toContain(`The owner has ${what} his steps of: ${task.title}`);
  });

  it("disturbs nobody when the work is finished and waits to be looked at", async () => {
    const b = newBoard();
    const { task, ids } = work(b, "agent", [pay]);
    b.db.updateTask(task.id, { stage: "review", reviewLane: "owner", activeThreadId: "thr_at_work" }, "owner");
    await done(b, ids[0]);
    expect(b.sent).not.toHaveBeenCalled();
    expect(b.db.getTask(task.id)?.stage).toBe("review");
  });
});

describe("work without proof", () => {
  it("is not approved by a press alone, but with a word of his", async () => {
    const b = newBoard();
    const { id } = agentTask(b.db, "Finish the menu");
    b.db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
    const refused = await b.held.hold({ kind: "approve", id });
    expect(refused.outcome).toBe("no_proof");
    expect(refused.snapshot.heldActions).toEqual([]);
    expect((await b.held.hold({ kind: "approve", id, note: "I tried it myself" })).outcome).toBe("held");
    await pass(HOLD_MS);
    await vi.waitFor(() => expect(b.db.getTask(id)?.stage).toBe("done"));
  });
});

describe("the queue while a press waits", () => {
  const waiting = ({ room, db }: Board) => ownerQueue(publishSnapshot(room, db)).waiting.map((i) => i.key);

  it("does not ask again about what he has just settled, nor about something else of the same task", async () => {
    const b = newBoard();
    const { act, key } = presses.hand_back(b);
    const session = b.db.getTakeoverSession((act as { id: string }).id)!;
    // The task also has a step of his, which stood behind the hand-back.
    b.db.createSubtask({ taskId: session.taskId, title: "Type the code", ownerKind: "human" });
    expect(waiting(b)).toEqual([key]);
    await b.held.hold(act);
    expect(waiting(b)).toEqual([]);
    b.held.undo(key);
    expect(waiting(b)).toEqual([key]);
    b.handBack.mockRejectedValueOnce(new Error("no"));
    await b.held.hold(act);
    await pass(HOLD_MS);
    expect(waiting(b)).toEqual([key]);
  });

  it("takes single steps off the card, and the whole card with the last one", async () => {
    const b = newBoard();
    const task = agentTask(b.db, "Publish the page");
    const steps = ["Pay for the domain", "Sign the form"].map((title) =>
      b.db.createSubtask({ taskId: task.id, title, ownerKind: "human" }),
    );
    const left = () =>
      ownerQueue(publishSnapshot(b.room, b.db)).waiting.map((i) => (i.kind === "own_step" ? i.steps.map((s) => s.title) : i.kind));
    expect(left()).toEqual([["Pay for the domain", "Sign the form"]]);
    await b.held.hold({ kind: "step_done", id: steps[0]!.id });
    expect(left()).toEqual([["Sign the form"]]);
    await b.held.hold({ kind: "step_done", id: steps[1]!.id });
    expect(left()).toEqual([]);
  });

  it("asks nothing more about work he is deleting", async () => {
    const b = newBoard();
    const { act } = presses.approve(b);
    const { id } = act as { id: string };
    expect(waiting(b)).toEqual([`review_${id}`]);
    await b.held.hold({ kind: "delete_task", id });
    expect(waiting(b)).toEqual([]);
  });
});
