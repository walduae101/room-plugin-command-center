// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { resetContextCompactionCooldownForTest } from "../src/server/context-hygiene";
import { clearAllLoopGuardState } from "../src/server/loop-guard";
import type { BoardSnapshot, TakeoverSession, TaskItem } from "../src/shared/ui-model";
import { byHand, createFakePluginHost, handBack as pressDone, letCount } from "./by-hand";

type Gate = { reached: Promise<void>; open: () => void };
type Sent = { threadId: string; mode: string; text: string };

const HAND_BACK = "[OWNER TAKEOVER COMPLETED]";

/** Session numbers never repeat, as in Cloudroom, because the plugin remembers sessions by their id. */
let seq = 0;

const tempDirs: string[] = [];
afterEach(async () => {
  resetContextCompactionCooldownForTest();
  clearAllLoopGuardState();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

/** The real plugin on a fake host, with 1 task whose agent is at work. */
async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-takeover-guards-"));
  tempDirs.push(dir);
  const spawned: Array<{ id: string; prompt: string }> = [];
  const stopped: string[] = [];
  const sent: Sent[] = [];
  const compacted: string[] = [];
  const removedEnvironments: string[] = [];
  const status = new Map<string, string>();
  const outputs = new Map<string, string>();
  const questions: object[] = [];
  /** The chat whose agent asks them. */
  let asks: string | null = null;
  const answered: string[] = [];
  const takenBack: string[] = [];
  const history = new Map<string, object[]>();
  const gates = new Map<string, { skip: number; arrived: () => void; wait: Promise<void> }>();
  const answers: { send?: () => unknown; stop?: () => unknown; spawn?: () => unknown } = {};
  let contextUse = 0;
  /** Holds the next SDK call of this name (after `skip` others), so a test can change the state meanwhile. */
  const hold = (call: string, skip = 0): Gate => {
    let arrived!: () => void;
    let open!: () => void;
    const reached = new Promise<void>((r) => { arrived = r; });
    const wait = new Promise<void>((r) => { open = r; });
    gates.set(call, { skip, arrived, wait });
    return { reached, open };
  };
  const pass = async (call: string) => {
    const gate = gates.get(call);
    if (!gate || gate.skip-- > 0) return;
    gates.delete(call);
    gate.arrived();
    await gate.wait;
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [], callRpc: async () => ({}) },
      projects: {
        list: async () => [
          { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
        ],
      },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          answers.spawn?.();
          seq += 1;
          const id = `thr_${seq}`;
          const role = (args.pluginMetadata as { boardRole?: string } | undefined)?.boardRole;
          if (role === "worker") spawned.push({ id, prompt: JSON.stringify(args.prompt ?? args.input ?? "") });
          await pass("spawn");
          status.set(id, "active");
          return makeThreadResponse({ id, projectId: String(args.projectId), environmentId: `env_${seq}` });
        },
        get: async ({ threadId }: { threadId: string }) => {
          await pass(`get:${threadId}`);
          return makeThreadResponse({
            id: threadId,
            projectId: "proj_alpha",
            environmentId: threadId.replace("thr_", "env_"),
            archivedAt: null,
            deletedAt: null,
            status: status.get(threadId) ?? "idle",
          } as never);
        },
        stop: async ({ threadId }: { threadId: string }) => {
          await pass(`stop:${threadId}`);
          answers.stop?.();
          stopped.push(threadId);
          status.set(threadId, "idle");
          return { ok: true };
        },
        update: async () => ({ ok: true }),
        events: {
          list: async ({ threadId }: { threadId: string }) => {
            await pass(`events:${threadId}`);
            return history.get(threadId) ?? [];
          },
        },
        interactions: {
          list: async ({ threadId }: { threadId: string }) => (threadId === asks ? questions : []),
          resolve: async ({ interactionId }: { interactionId: string }) => {
            answered.push(interactionId);
            return { ok: true };
          },
        },
        queuedMessages: {
          delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
            takenBack.push(queuedMessageId);
            return { ok: true };
          },
        },
        output: async ({ threadId }: { threadId: string }) => {
          await pass(`output:${threadId}`);
          return { output: outputs.get(threadId) ?? "" };
        },
        send: async (args: { threadId: string; mode: string; input: Array<{ text?: string }> }) => {
          const answer = answers.send?.();
          sent.push({
            threadId: args.threadId,
            mode: args.mode,
            text: args.input.map((i) => i.text ?? "").join("\n"),
          });
          status.set(args.threadId, "active");
          return answer ?? { ok: true };
        },
        context: async () => ({ usage: { usedTokens: contextUse, modelContextWindow: 100 } }),
        compact: async ({ threadId }: { threadId: string }) => {
          compacted.push(threadId);
          return { ok: true };
        },
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
      },
      environments: {
        diffFiles: async () => ({ files: [] }),
        delete: async ({ environmentId }: { environmentId: string }) => {
          removedEnvironments.push(environmentId);
          return { ok: true };
        },
      },
    } as never,
  });
  const recheck = vi.fn(async () => undefined);
  (bb as unknown as { experimental_hooks: { recheck: unknown } }).experimental_hooks.recheck = recheck;
  await plugin(bb);

  const rpc = harness.behavior.callRpc;
  const sql = () => bb.storage.database();
  const board = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
  const tool = async (name: string, input: object, boardRole = "gm", threadId?: string) => {
    const ctx = makePluginAgentConfigurationContext({
      pluginMetadata: { boardRole, projectId: "proj_alpha" },
      ...(threadId ? { thread: { id: threadId } } : {}),
    });
    const config = await harness.behavior.resolveAgentConfiguration(ctx);
    const raw = await config.tools.find((t) => t.name === name)!.execute(input as never, { ...ctx, threadId } as never);
    return typeof raw === "string" ? raw : JSON.stringify(raw);
  };
  const event = (
    name:
      | "thread.idle" | "thread.failed" | "interaction.pending" | "experimental_thread.events"
      | "message.dispatched" | "message.cancelled",
    threadId: string,
    extra: object = {},
  ) =>
    harness.behavior.emitThreadEvent(name, { thread: makeThreadResponse({ id: threadId }), ...extra } as never);
  /** What the plugin answers when a message is about to reach the agent of this thread. */
  const admit = async (threadId: string, over: object = {}) =>
    harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({ thread: { id: threadId }, ...over } as never),
    );

  const created = (await byHand(harness).createTask({
    projectId: "proj_alpha", title: "Verify the sign-in", useSwarm: false,
  })) as { snapshot: { tasks: TaskItem[] } };
  const taskId = created.snapshot.tasks[0]!.id;
  await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
  await letCount(harness);
  const readTask = async () => (await board()).tasks.find((t) => t.id === taskId)!;
  // It starts by itself. A press on Run would count as the owner's own order to the managers.
  await vi.waitFor(async () => expect((await readTask()).activeThreadId).toBeTruthy(), 10_000);
  const worker = (await readTask()).activeThreadId!;
  const card = async () => (await board()).takeoverSessions?.find((s) => s.taskId === taskId) ?? null;
  const takeOver = async () =>
    ((await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession }).session;
  /** What an agent was told; the managers hear about the owner's clicks as well. */
  const toldTo = (threadId: string) => sent.filter((m) => m.threadId === threadId);
  const handedBackTo = () => sent.filter((m) => m.text.startsWith(HAND_BACK)).map((m) => m.threadId);
  return {
    bb, harness, rpc, sql, tool, event, admit, hold, board, readTask, card, takeOver, recheck, toldTo, handedBackTo,
    taskId, worker, spawned, stopped, sent, compacted, removedEnvironments, status, outputs, answers,
    ask: (question: object) => { asks = worker; questions.push(question); },
    noneAsked: () => { questions.length = 0; },
    answered, takenBack, history,
    fillContext: () => { contextUse = 95; },
  };
}

describe("While the owner has control, no message starts the agent", () => {
  it.each([["starts a turn", "start-turn"], ["joins the owner's own turn", "join-turn"]])(
    "a waiting message of the team that %s stays in the queue until the hand-back",
    async (_label, attempt) => {
      const { harness, admit, takeOver, worker, recheck } = await setup();
      expect(await admit(worker, { attempt })).toEqual({ action: "proceed" });
      const session = await takeOver();
      expect(await admit(worker, { attempt })).toMatchObject({ action: "wait" });
      recheck.mockClear();
      await pressDone(harness, session.id);
      expect(await admit(worker, { attempt })).toEqual({ action: "proceed" });
      expect(recheck).toHaveBeenCalledWith("message.dispatch");
    },
  );

  it("the owner's own messages still reach the agent: from the chat and from the board", async () => {
    const { rpc, admit, takeOver, taskId, worker, answers } = await setup();
    await takeOver();
    expect(await admit(worker, { fromComposer: true })).toEqual({ action: "proceed" });
    let fromBoard: unknown;
    // The first message is his own; the next one only tells the manager about it.
    answers.send = () => { fromBoard ??= admit(worker); };
    await rpc("steerRunningTask", { taskId, message: "Open the second tab." });
    expect(await fromBoard).toEqual({ action: "proceed" });
    expect(await admit(worker)).toMatchObject({ action: "wait" });
  });

  it("the reason in the chat queue is in the owner's language and names the button", async () => {
    const { rpc, admit, takeOver, worker } = await setup();
    await takeOver();
    await rpc("setLocale", { locale: "ar" });
    expect(((await admit(worker)) as { reason: string }).reason).toContain("«أنهيت» على بطاقتها");
    await rpc("setLocale", { locale: "en" });
    expect(((await admit(worker)) as { reason: string }).reason).toContain("“Done” on its card");
  });

  it("a long session is not compacted under the owner's hands", async () => {
    const { harness, sql, takeOver, taskId, compacted, worker, status, fillContext } = await setup();
    const session = await takeOver();
    sql().prepare("UPDATE tasks SET created_at = 1 WHERE id = ?").run(taskId);
    fillContext();
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(compacted).not.toContain(worker);
    await pressDone(harness, session.id);
    status.set(worker, "idle");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(compacted).toContain(worker);
  });
});

describe("Two attempts that compete for a task the owner takes over", () => {
  it("do not start while the owner has control", async () => {
    const { harness, takeOver, readTask, taskId, worker, spawned } = await setup();
    await takeOver();
    const before = spawned.length;
    await byHand(harness).triggerBestOfTwo({ taskId });
    expect(spawned).toHaveLength(before);
    expect(await readTask()).toMatchObject({ activeThreadId: worker, tournamentState: null });
  });

  it("stop when the owner steps in while they are starting", async () => {
    const { harness, hold, takeOver, readTask, card, taskId, worker, spawned, stopped } = await setup();
    const before = spawned.length;
    const spawn = hold("spawn");
    const starting = byHand(harness).triggerBestOfTwo({ taskId });
    await spawn.reached;
    await takeOver();
    spawn.open();
    await starting;
    const attempts = spawned.slice(before).map((s) => s.id);
    expect(attempts).toHaveLength(1);
    expect(stopped).toEqual(expect.arrayContaining(attempts));
    expect(await readTask()).toMatchObject({ activeThreadId: worker, tournamentState: null });
    expect((await card())?.status).toBe("human_active");
  });

  it("both end when the owner steps in, and a late result changes nothing", async () => {
    const t = await setup();
    const before = t.spawned.length;
    await byHand(t.harness).triggerBestOfTwo({ taskId: t.taskId });
    const attempts = t.spawned.slice(before).map((s) => s.id);
    expect(attempts).toHaveLength(2);
    const session = await t.takeOver();
    expect(t.stopped).toEqual(expect.arrayContaining(attempts));
    for (const id of attempts) await t.event("thread.idle", id);
    // The agent from before is gone since the comparison began, so the first attempt is the owner's session.
    expect(await t.readTask()).toMatchObject({
      stage: "doing", activeThreadId: attempts[0], tournamentState: { active: false },
    });
    expect(t.removedEnvironments).toEqual([]);
    t.sent.length = 0;
    await pressDone(t.harness, session.id);
    expect(t.handedBackTo()).toEqual([attempts[0]]);
  });

  it("a result that is being checked when the owner steps in does not replace their session", async () => {
    const t = await setup();
    const before = t.spawned.length;
    await byHand(t.harness).triggerBestOfTwo({ taskId: t.taskId });
    const [first, second] = t.spawned.slice(before).map((s) => s.id);
    await t.event("thread.idle", first!);
    const check = t.hold(`events:${second}`);
    const finishing = t.event("thread.idle", second!);
    await check.reached;
    await t.takeOver();
    check.open();
    await finishing;
    expect(await t.readTask()).toMatchObject({ stage: "doing", activeThreadId: first });
    expect(t.removedEnvironments).toEqual([]);
    expect((await t.card())?.status).toBe("human_active");
  });

  it("two results at the same moment both count, and the comparison ends", async () => {
    const t = await setup();
    const before = t.spawned.length;
    await byHand(t.harness).triggerBestOfTwo({ taskId: t.taskId });
    const [first, second] = t.spawned.slice(before).map((s) => s.id);
    const check = t.hold(`events:${first}`);
    const finishing = t.event("thread.idle", first!);
    await check.reached;
    await t.event("thread.idle", second!);
    check.open();
    await finishing;
    expect((await t.readTask()).tournamentState).toMatchObject({ active: false });
    // The folder of the attempt that lost is put away later, together with those of finished tasks.
    await vi.waitFor(() =>
      expect(t.sql().prepare("SELECT discarded FROM task_workspaces WHERE task_id = ? AND discarded = 1").all(t.taskId)).toHaveLength(1),
    );
    expect(t.removedEnvironments).toEqual([]);
  });

  it("the attempt that asks for the owner becomes the task's only session", async () => {
    const t = await setup();
    const before = t.spawned.length;
    await byHand(t.harness).triggerBestOfTwo({ taskId: t.taskId });
    const [first, second] = t.spawned.slice(before).map((s) => s.id);
    await t.tool("hq_worker_request_help", {
      taskId: t.taskId, prompt: "2FA is needed", choices: ["Done"], takeoverKind: "captcha_or_2fa",
    }, "worker", second);
    expect(await t.card()).toMatchObject({ status: "waiting_human", threadId: second });
    expect(t.stopped).toContain(first);
    expect(t.stopped).not.toContain(second);
    t.sent.length = 0;
    await pressDone(t.harness, (await t.card())!.id);
    expect(t.handedBackTo()).toEqual([second]);
  });
});

describe("The owner steps in while the plugin is in the middle of something", () => {
  it("a change request that was already under way replaces no agent and waits for the hand-back", async () => {
    const t = await setup();
    const before = t.spawned.length;
    const probe = t.hold(`get:${t.worker}`);
    const changing = byHand(t.harness).requestTaskChanges({ taskId: t.taskId, feedback: "Add a screenshot of the result." });
    await probe.reached;
    const session = await t.takeOver();
    t.sent.length = 0;
    probe.open();
    await changing;
    expect(t.spawned).toHaveLength(before);
    expect(t.sent.filter((s) => s.threadId === t.worker)).toEqual([]);
    expect(await t.readTask()).toMatchObject({ activeThreadId: t.worker });
    await pressDone(t.harness, session.id);
    expect(t.toldTo(t.worker).at(-1)!.text).toContain("Add a screenshot of the result.");
  });

  it.each([
    ["asks whether to go on", "The plan is ready. Should I proceed?"],
    ["ended without a result", ""],
    ["finished the last step", "The tests pass and the page works."],
  ])("an agent that %s at that moment is not sent on, restarted or reviewed", async (_label, output) => {
    const t = await setup();
    if (output.startsWith("The tests")) {
      const steps = (await t.board()).pipelines.find((p) => p.id === "pipe_standard")!.steps;
      const last = steps.map((s) => s.gate !== "owner").lastIndexOf(true);
      t.sql().prepare("UPDATE tasks SET current_step_index = ? WHERE id = ?").run(last, t.taskId);
    }
    const before = t.spawned.length;
    t.outputs.set(t.worker, output);
    const reading = t.hold(`output:${t.worker}`);
    const ending = t.event("thread.idle", t.worker);
    await reading.reached;
    const session = await t.takeOver();
    t.sent.length = 0;
    reading.open();
    await ending;
    expect(t.sent.filter((s) => s.threadId === t.worker)).toEqual([]);
    expect(t.spawned).toHaveLength(before);
    expect(await t.readTask()).toMatchObject({ stage: "doing", activeThreadId: t.worker });
    const kinds = (await t.board()).activity.map((a) => a.kind);
    expect(kinds).not.toContain("step_no_output_retry");
    expect(await t.card()).toMatchObject({ id: session.id, status: "human_active" });
  });

  it("an agent that fails at that moment is not replaced, and the card shows the error", async () => {
    const t = await setup();
    const before = t.spawned.length;
    const cleanup = t.hold(`stop:${t.worker}`);
    const failing = t.event("thread.failed", t.worker, { error: "ReferenceError: total is not defined" });
    await cleanup.reached;
    const session = await t.takeOver();
    cleanup.open();
    await failing;
    expect(t.spawned).toHaveLength(before);
    expect(await t.card()).toMatchObject({
      status: "human_active", agentError: expect.stringContaining("total is not defined"),
    });
    expect((await t.board()).escalations.filter((e) => e.taskId === t.taskId)).toEqual([]);
    await pressDone(t.harness, session.id);
    expect(t.spawned).toHaveLength(before + 1);
  });
});

describe("While the owner has control, no helper of the plugin acts in the session", () => {
  const question = {
    id: "int_1",
    status: "pending",
    payload: {
      kind: "approval",
      subject: { kind: "command", command: "npm test" },
      availableDecisions: ["allow_once", "deny"],
    },
  };
  const failures = () => [1, 2, 3].map((seq) => ({
    seq,
    type: "item/completed",
    createdAt: Date.now() + 60_000,
    data: { item: { id: `cmd_${seq}`, type: "commandExecution", command: "npm test", exitCode: 1 } },
  }));

  it("a request that comes up in their session is theirs to answer, and is answered again after the hand-back", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.ask(question);
    await t.event("interaction.pending", t.worker);
    await t.harness.behavior.runSchedule("executive-center-watchdog");
    expect(t.answered).toEqual([]);
    expect((await t.board()).pendingInteractions).toMatchObject([{ id: "int_1", taskId: t.taskId }]);
    await pressDone(t.harness, session.id);
    await t.event("interaction.pending", t.worker);
    expect(t.answered).toEqual(["int_1"]);
  });

  it("a pause of the agent in their session does not call the managers", async () => {
    const t = await setup();
    await t.takeOver();
    t.sent.length = 0;
    await t.event("interaction.pending", t.worker);
    expect((await t.board()).escalations.filter((e) => e.taskId === t.taskId)).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  it.each([["warns an agent that works alone", false], ["leaves the owner's session alone", true]])(
    "the loop guard %s",
    async (_label, ownerStepsIn) => {
      const t = await setup();
      t.history.set(t.worker, failures());
      const reading = t.hold(`events:${t.worker}`);
      await t.event("experimental_thread.events", t.worker, { sequence: 9, event: { type: "thread/changed" } });
      await reading.reached;
      if (ownerStepsIn) await t.takeOver();
      t.sent.length = 0;
      t.stopped.length = 0;
      reading.open();
      const orders = () => t.sent.filter((s) => s.text.includes("[LOOP GUARD]"));
      if (ownerStepsIn) {
        await new Promise((r) => setTimeout(r, 100));
        expect(orders()).toEqual([]);
        expect(t.stopped).toEqual([]);
        expect((await t.board()).activity.map((a) => a.kind)).not.toContain("doom_loop_caught");
      } else {
        await vi.waitFor(() => expect(orders()).toMatchObject([{ threadId: t.worker, mode: "steer" }]), { timeout: 15_000 });
      }
    },
  );

  it("the watchdog that looks at the session at that moment records no restart and tells the agent nothing", async () => {
    const t = await setup();
    const before = t.spawned.length;
    t.status.set(t.worker, "idle");
    const longAgo = Date.now() - 6 * 3_600_000;
    t.sql().prepare("UPDATE tasks SET last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(longAgo, longAgo, t.taskId);
    const looking = t.hold(`get:${t.worker}`, 1);
    const sweep = t.harness.behavior.runSchedule("executive-center-watchdog");
    await looking.reached;
    const session = await t.takeOver();
    t.sent.length = 0;
    looking.open();
    await sweep;
    expect(t.spawned).toHaveLength(before);
    expect(await t.readTask()).toMatchObject({ autoRevisionCount: 0, activeThreadId: t.worker });
    expect((await t.board()).activity.map((a) => a.kind)).not.toContain("watchdog_recovered");
    await pressDone(t.harness, session.id);
    expect(t.toldTo(t.worker).at(-1)!.text).not.toContain("Watchdog");
  });

  it("a manager cannot stop the agent in their session", async () => {
    const t = await setup();
    await t.takeOver();
    t.stopped.length = 0;
    expect(await t.tool("hq_steer_or_stop_agent", { action: "stop", taskId: t.taskId })).toContain("OWNER_HAS_CONTROL");
    expect(t.stopped).toEqual([]);
    expect(await t.readTask()).toMatchObject({ stage: "doing", activeThreadId: t.worker });
  });

  it("a manager who puts the task off is heard after the hand-back, and the session stays as it is", async () => {
    const t = await setup();
    await t.tool("hq_worker_request_help", { taskId: t.taskId, prompt: "The test server is down.", choices: ["Wait"] }, "worker", t.worker);
    const { id: escalationId } = (await t.board()).escalations.find((e) => e.taskId === t.taskId)!;
    const session = await t.takeOver();
    t.stopped.length = 0;
    expect(await t.tool("hq_resolve_escalation", {
      escalationId, action: "defer_backlog", resolutionSummary: "Wait for the server", workerGuidance: "Go on when the test server is back.",
    })).toMatch(/"ok":\s*true/);
    expect(t.stopped).toEqual([]);
    expect(await t.readTask()).toMatchObject({ stage: "doing", activeThreadId: t.worker });
    await pressDone(t.harness, session.id);
    expect(t.toldTo(t.worker).at(-1)!.text).toContain("Go on when the test server is back.");
  });
});

describe("The hand-back reaches exactly 1 agent, with the owner's note", () => {
  const note = "Use the second account.";
  const queued = (kind: string, threadId: string, extra: object = {}) => ({
    ok: true, delivery: "queued", queuedMessage: { id: "msg_1", threadId, waitingOn: { kind, ...extra } },
  });
  const handBacks = (t: Awaited<ReturnType<typeof setup>>) =>
    t.sent.filter((m) => m.text.startsWith(HAND_BACK));
  /** The queued message as Cloudroom announces it when it leaves the queue. */
  const leaving = (t: Awaited<ReturnType<typeof setup>>) => ({
    entry: { id: "msg_1", threadId: t.worker, content: [{ type: "text", text: handBacks(t).at(-1)!.text }] },
  });
  const handBack = (t: Awaited<ReturnType<typeof setup>>, takeoverId: string, ownerNote = note) =>
    pressDone(t.harness, takeoverId, ownerNote);
  const withNote = (t: Awaited<ReturnType<typeof setup>>) => [
    ...handBacks(t).filter((m) => m.text.includes(note)).map((m) => m.threadId),
    ...t.spawned.filter((w) => w.prompt.includes(note)).map((w) => w.id),
  ];
  /** The next hand-back stays under way until the test lets Cloudroom answer. */
  const slowSend = (t: Awaited<ReturnType<typeof setup>>, answer: object = { ok: true }) => {
    let settle!: () => void;
    const wait = new Promise<object>((r) => { settle = () => r(answer); });
    t.answers.send = () => wait;
    return { reached: () => vi.waitFor(() => expect(handBacks(t)).toHaveLength(1)), settle };
  };
  /** The card as it is stored, also when no screen shows it. */
  const stored = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    t.sql().prepare("SELECT status, owner_note AS ownerNote FROM takeover_sessions WHERE id = ?").get(id);

  it("a session whose agent had failed before the takeover moves the task on again", async () => {
    const t = await setup();
    await t.rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "supervised" });
    await t.event("thread.failed", t.worker, { error: "ReferenceError: total is not defined" });
    expect(await t.readTask()).toMatchObject({ stage: "doing", currentStepIndex: 0, activeThreadId: t.worker });
    await handBack(t, (await t.takeOver()).id);
    expect(withNote(t)).toEqual([t.worker]);
    t.outputs.set(t.worker, "The sign-in works.");
    await t.event("thread.idle", t.worker);
    expect((await t.readTask()).currentStepIndex).toBe(1);
  });

  it("a restart that was planned before the takeover starts no second agent after the hand-back", async () => {
    const t = await setup();
    const before = t.spawned.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // The agent never got going: the task waits for the next try and has no session to hand back to.
      await t.event("thread.failed", t.worker, { error: "request timed out: turn/start" });
      await handBack(t, (await t.takeOver()).id);
      t.stopped.length = 0;
      await vi.advanceTimersByTimeAsync(200_000);
    } finally {
      vi.useRealTimers();
    }
    expect(t.spawned).toHaveLength(before + 1);
    expect(t.stopped).toEqual([]);
    expect(withNote(t)).toEqual([t.spawned.at(-1)!.id]);
  });

  it("a hand-back while an agent of the task is just starting has to wait for it", async () => {
    const t = await setup();
    const spawn = t.hold("spawn");
    const starting = t.rpc("dispatchTask", { taskId: t.taskId, force: true });
    await spawn.reached;
    const session = await t.takeOver();
    await expect(handBack(t, session.id)).rejects.toThrow();
    expect(await t.card()).toMatchObject({ status: "human_active", ownerNote: note });
    spawn.open();
    await starting;
    const next = (await t.readTask()).activeThreadId!;
    expect(next).not.toBe(t.worker);
    expect(t.stopped).toContain(next);
    await handBack(t, session.id);
    expect(withNote(t)).toEqual([next]);
  });

  it("the end of the owner's own turn is not the end of the step", async () => {
    const t = await setup();
    const session = await t.takeOver();
    const before = t.spawned.length;
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, session.id);
    t.stopped.length = 0;
    t.outputs.set(t.worker, "I opened the second tab for you.");
    await t.event("thread.idle", t.worker);
    expect(await t.readTask()).toMatchObject({ stage: "doing", currentStepIndex: 0, activeThreadId: t.worker });
    expect(t.stopped).toEqual([]);
    await t.event("message.dispatched", t.worker, leaving(t));
    t.outputs.set(t.worker, "The sign-in works.");
    await t.event("thread.idle", t.worker);
    expect((await t.readTask()).currentStepIndex).toBe(1);
    expect(t.spawned.length).toBeGreaterThan(before);
  });

  it("the end of the agent's turn before the hand-back does not count, even when it is handled later", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.stopped.length = 0;
    const slow = t.hold(`events:${t.worker}`);
    const ending = t.event("thread.idle", t.worker);
    await slow.reached;
    await handBack(t, session.id);
    slow.open();
    await ending;
    expect(await t.readTask()).toMatchObject({ stage: "doing", currentStepIndex: 0, activeThreadId: t.worker });
    expect(t.stopped).toEqual([]);
  });

  it("stepping in again takes back a hand-back that the agent does not have yet", async () => {
    const t = await setup();
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, (await t.takeOver()).id);
    const session = await t.takeOver();
    expect(t.takenBack).toEqual(["msg_1"]);
    await t.event("message.cancelled", t.worker, leaving(t));
    expect((await t.board()).takeoverSessions).toMatchObject([
      { id: session.id, status: "human_active", ownerNote: note },
    ]);
  });

  it.each([["reaches the agent", false], ["waits in the queue", true]])(
    "stepping in again while the hand-back is being sent keeps the agent out, when it %s",
    async (_label, waits) => {
      const t = await setup();
      const send = slowSend(t, waits ? queued("thread-busy", t.worker) : undefined);
      const pressing = handBack(t, (await t.takeOver()).id).catch(() => undefined);
      await send.reached();
      await t.takeOver();
      t.stopped.length = 0;
      send.settle();
      await pressing;
      if (waits) expect(t.takenBack).toEqual(["msg_1"]);
      else expect(t.stopped).toEqual([t.worker]);
      const open = (await t.board()).takeoverSessions!;
      expect(open).toMatchObject([{ status: "human_active", ownerNote: note }]);
      t.answers.send = undefined;
      await handBack(t, open[0]!.id);
      expect(await t.card()).toBeNull();
    },
  );

  it("a new request of the agent keeps the note of a hand-back that still waits", async () => {
    const t = await setup();
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, (await t.takeOver()).id);
    await t.tool(
      "hq_worker_request_help",
      { taskId: t.taskId, prompt: "Sign in, please", choices: ["Done"], takeoverKind: "browser_auth" },
      "worker",
      t.worker,
    );
    await t.rpc("markTakeoverHumanActive", { takeoverId: (await t.card())!.id });
    expect(t.takenBack).toEqual(["msg_1"]);
    expect((await t.board()).takeoverSessions).toMatchObject([
      { status: "human_active", kind: "browser_auth", ownerNote: note },
    ]);
  });

  it("a note that the owner deleted before he pressed again does not reach the agent", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.answers.send = t.answers.spawn = () => { throw new Error("no connection"); };
    await expect(handBack(t, session.id)).rejects.toThrow();
    t.answers.send = t.answers.spawn = undefined;
    await handBack(t, session.id, "");
    expect(handBacks(t)).toHaveLength(1);
    expect(withNote(t)).toEqual([]);
  });

  it("taking the waiting hand-back out of the queue gives the owner the control back", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, session.id);
    expect(await t.card()).toBeNull();
    await t.event("message.cancelled", t.worker, leaving(t));
    expect(await t.card()).toMatchObject({ id: session.id, status: "human_active", ownerNote: note, resolvedAt: null });
  });

  it("an agent whose provider is limited does not keep the hand-back until the limit resets", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.answers.send = () => queued("plugin", t.worker, { pluginId: "executive-center", reason: "limited" });
    await handBack(t, session.id);
    expect(t.takenBack).toEqual(["msg_1"]);
    const next = (await t.readTask()).activeThreadId!;
    expect(next).not.toBe(t.worker);
    expect(t.spawned.find((w) => w.id === next)!.prompt).toContain(note);
    expect(t.stopped).toContain(t.worker);
  });

  it("in a paused project the hand-back waits until the owner resumes the project", async () => {
    const t = await setup();
    const session = await t.takeOver();
    const before = t.spawned.length;
    await t.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: true });
    t.answers.send = () => queued("plugin", t.worker, { pluginId: "executive-center", reason: "paused" });
    await handBack(t, session.id);
    expect(t.takenBack).toEqual([]);
    expect(t.spawned).toHaveLength(before);
    expect(await t.card()).toBeNull();
  });

  it.each([["with it", false], ["before it left the queue", true]])(
    "an agent that fails %s is replaced by one that knows the note",
    async (_label, waits) => {
      const t = await setup();
      const session = await t.takeOver();
      if (waits) t.answers.send = () => queued("thread-busy", t.worker);
      await handBack(t, session.id);
      await t.event("thread.failed", t.worker, { error: "429 rate limit exceeded" });
      const next = (await t.readTask()).activeThreadId!;
      expect(next).not.toBe(t.worker);
      expect(withNote(t)).toEqual([t.worker, next]);
      expect(t.takenBack).toEqual(waits ? ["msg_1"] : []);
      expect(await t.card()).toBeNull();
      expect((await t.board()).activity.filter((a) => a.kind === "takeover_resumed")).toHaveLength(1);
    },
  );

  it.each([["reached the agent", false], ["waits in the queue", true]])(
    "an agent that fails while the hand-back is being sent is replaced by exactly 1 new agent, when it %s",
    async (_label, waits) => {
      const t = await setup();
      const session = await t.takeOver();
      const agents = t.spawned.length;
      const send = slowSend(t, waits ? queued("thread-busy", t.worker) : undefined);
      const pressing = handBack(t, session.id);
      await send.reached();
      await t.event("thread.failed", t.worker, { error: "429 rate limit exceeded" });
      t.stopped.length = 0;
      send.settle();
      await pressing;
      expect(t.spawned).toHaveLength(agents + 1);
      const next = (await t.readTask()).activeThreadId!;
      expect(withNote(t)).toEqual([t.worker, next]);
      if (waits) expect(t.takenBack).toEqual(["msg_1"]);
      else expect(t.stopped).toContain(t.worker);
      expect(await t.card()).toBeNull();
    },
  );

  it("an agent that fails with the hand-back in a paused project leaves the card open, and nothing starts", async () => {
    const t = await setup();
    const session = await t.takeOver();
    await handBack(t, session.id);
    const before = t.spawned.length;
    await t.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: true });
    await t.event("thread.failed", t.worker, { error: "429 rate limit exceeded" });
    expect(t.spawned).toHaveLength(before);
    expect(await t.card()).toMatchObject({
      id: session.id, status: "human_active", ownerNote: note, agentError: "429 rate limit exceeded",
    });
  });

  it.each([
    ["to the agent", true, false],
    ["to a new agent", false, false],
    ["to a new agent for the second time", false, true],
  ])(
    "an owner's stop while the hand-back is on its way %s stays a stop, and the note is kept",
    async (_label, sameAgent, stoppedBefore) => {
      const t = await setup();
      const session = await t.takeOver();
      if (stoppedBefore) await t.rpc("stopTaskAgent", { taskId: t.taskId });
      const send = sameAgent ? slowSend(t) : null;
      if (!send) t.answers.send = () => { throw new Error("no connection"); };
      const spawn = send ? null : t.hold("spawn");
      const pressing = handBack(t, session.id).catch(() => undefined);
      await (send ? send.reached() : spawn!.reached);
      await t.rpc("stopTaskAgent", { taskId: t.taskId });
      t.stopped.length = 0;
      send?.settle();
      spawn?.open();
      await pressing;
      const task = await t.readTask();
      expect(task).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
      expect(t.stopped).toContain(task.activeThreadId);
      expect(stored(t, session.id)).toEqual({ status: "human_active", ownerNote: note });
    },
  );

  it.each([
    ["stops the task", "stopTaskAgent", (taskId: string) => ({ taskId })],
    ["pauses the project with its agents", "pauseOrResumeProject", () => ({
      projectId: "proj_alpha", paused: true, stopActive: true,
    })],
  ])("a hand-back that still waits comes back to the card when the owner %s", async (_label, method, input) => {
    const t = await setup();
    const session = await t.takeOver();
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, session.id);
    await t.rpc(method as never, input(t.taskId) as never);
    expect(t.takenBack).toEqual(["msg_1"]);
    expect(stored(t, session.id)).toEqual({ status: "human_active", ownerNote: note });
  });

  it("an owner's stop after the hand-back stays a stop", async () => {
    const t = await setup();
    await handBack(t, (await t.takeOver()).id);
    const before = t.spawned.length;
    await t.rpc("stopTaskAgent", { taskId: t.taskId });
    await t.event("thread.failed", t.worker, { error: "interrupted" });
    expect(t.spawned).toHaveLength(before);
    expect(await t.readTask()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(await t.card()).toBeNull();
  });

  it.each([["arrives", true], ["does not arrive", false]])(
    "a second press while the first one is under way sends nothing more, when it %s",
    async (_label, arrives) => {
      const t = await setup();
      const session = await t.takeOver();
      let settle!: () => void;
      const wait = new Promise<void>((r) => { settle = r; });
      t.answers.send = () => wait.then(() => { if (!arrives) throw new Error("no connection"); return { ok: true }; });
      const agents = t.spawned.length;
      if (!arrives) t.answers.spawn = () => { throw new Error("no connection"); };
      const presses = Promise.allSettled([handBack(t, session.id), handBack(t, session.id)]);
      await vi.waitFor(() => expect(t.sent.some((m) => m.text.includes(note))).toBe(true));
      settle();
      const results = await presses;
      expect(results.map((r) => r.status)).toEqual(arrives ? ["fulfilled", "fulfilled"] : ["rejected", "rejected"]);
      expect(withNote(t)).toEqual([t.worker]);
      expect(t.spawned).toHaveLength(agents);
      if (arrives) expect(await t.card()).toBeNull();
      else expect(await t.card()).toMatchObject({ status: "human_active", ownerNote: note });
      const { n } = t.sql().prepare(
        "SELECT COUNT(*) AS n FROM owner_directives WHERE source_id = ?",
      ).get(session.id) as { n: number };
      expect(n).toBe(arrives ? 1 : 0);
    },
  );

  it("a plugin restart in the middle leaves the card open, with the note", async () => {
    const t = await setup();
    const session = await t.takeOver();
    let settle!: () => void;
    const wait = new Promise<object>((r) => { settle = () => r({ ok: true }); });
    t.answers.send = () => wait;
    const pressing = handBack(t, session.id).catch(() => undefined);
    await vi.waitFor(() => expect(t.sent.some((m) => m.text.includes(note))).toBe(true));
    const next = await t.harness.lifecycle.reload(plugin);
    settle();
    await pressing;
    // What the stopped plugin had begun gets the time to end.
    await new Promise((r) => setTimeout(r, 100));
    const { snapshot } = (await next.harness.behavior.callRpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot };
    expect(snapshot.takeoverSessions).toMatchObject([{ id: session.id, status: "human_active", ownerNote: note }]);
  });

  it("a hand-back that still waits does not start the agent of a finished task", async () => {
    const t = await setup();
    const session = await t.takeOver();
    t.answers.send = () => queued("thread-busy", t.worker);
    await handBack(t, session.id);
    await byHand(t.harness).approveTask({ taskId: t.taskId, note: "Done by hand" });
    expect(t.takenBack).toEqual(["msg_1"]);
    expect(await t.card()).toBeNull();
  });

  it.each([["arrives", true], ["does not arrive", false]])(
    "a task that is finished while the hand-back is under way stays finished, when it %s",
    async (_label, arrives) => {
      const t = await setup();
      const session = await t.takeOver();
      const agents = t.spawned.length;
      let settle!: () => void;
      const wait = new Promise<void>((r) => { settle = r; });
      t.answers.send = () => wait.then(() => { if (!arrives) throw new Error("no connection"); return { ok: true }; });
      const pressing = handBack(t, session.id);
      await vi.waitFor(() => expect(t.sent.some((m) => m.text.includes(note))).toBe(true));
      await byHand(t.harness).approveTask({ taskId: t.taskId, note: "Done by hand" });
      settle();
      await pressing;
      expect(await t.readTask()).toMatchObject({ stage: "done" });
      expect(t.spawned).toHaveLength(agents);
      expect(await t.card()).toBeNull();
    },
  );
});

describe("A task the owner stopped waits for nobody", () => {
  const stoppedWithNotes = async () => {
    const t = await setup();
    const session = await t.takeOver();
    await t.tool("hq_steer_or_stop_agent", { action: "steer", taskId: t.taskId, message: "Use port 4000." });
    await t.rpc("stopTaskAgent", { taskId: t.taskId });
    t.sent.length = 0;
    return { ...t, session, agents: t.spawned.length };
  };
  const toWorker = (t: { sent: Sent[]; worker: string }) => t.sent.filter((m) => m.threadId === t.worker);

  it("its card leaves the screen, and Run goes on in the same session with everything that was kept", async () => {
    const t = await stoppedWithNotes();
    expect(await t.card()).toBeNull();
    await t.rpc("dispatchTask", { taskId: t.taskId });
    expect(t.spawned).toHaveLength(t.agents);
    expect(toWorker(t)).toHaveLength(1);
    expect(toWorker(t)[0]!.text).toContain("Use port 4000.");
    // Nobody said that the manual step is done.
    expect(toWorker(t)[0]!.text).not.toContain("The owner finished the manual step");
    expect(await t.readTask()).toMatchObject({ stage: "doing", blockedKind: "none", activeThreadId: t.worker });
    expect(await t.card()).toBeNull();
  });

  it("stepping into its session again brings the card back", async () => {
    const t = await stoppedWithNotes();
    const again = await t.takeOver();
    expect(again.id).toBe(t.session.id);
    expect(await t.card()).toMatchObject({ id: again.id, status: "human_active" });
    expect(await t.readTask()).toMatchObject({ stage: "doing", blockedKind: "none" });
    expect(toWorker(t)).toEqual([]);
  });

  it("a manager cannot start it again, and hears that only the owner can", async () => {
    const t = await stoppedWithNotes();
    expect(await t.tool("hq_dispatch_task", { taskId: t.taskId })).toContain("OWNER_STOPPED");
    expect(t.spawned).toHaveLength(t.agents);
    expect(toWorker(t)).toEqual([]);
    expect(await t.readTask()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
  });

  it("a manager's own stop does not let him start it later under the owner's hands", async () => {
    const t = await setup();
    await t.tool("hq_steer_or_stop_agent", { action: "stop", taskId: t.taskId });
    expect((await t.readTask()).stage).toBe("blocked");
    await t.takeOver();
    expect(await t.tool("hq_dispatch_task", { taskId: t.taskId })).toContain("OWNER_HAS_CONTROL");
    expect(await t.card()).toMatchObject({ status: "human_active" });
    expect(toWorker(t)).toEqual([]);
  });
});

describe("A finished task has no session to take over", () => {
  it("the owner's press is refused, and nobody touches the session or its folder", async () => {
    const t = await setup();
    await byHand(t.harness).approveTask({ taskId: t.taskId, note: "Done by hand" });
    t.stopped.length = 0;
    await expect(t.takeOver()).rejects.toThrow("TASK_FINISHED");
    expect(await t.card()).toBeNull();
    expect(t.stopped).toEqual([]);
    expect((await t.board()).activity.filter((a) => a.kind === "takeover_human_active")).toEqual([]);
  });

  it("an agent that still works on it cannot call the owner", async () => {
    const t = await setup();
    await byHand(t.harness).approveTask({ taskId: t.taskId, note: "Done by hand" });
    const answer = await t.tool(
      "hq_worker_request_help",
      { taskId: t.taskId, prompt: "Sign in, please", choices: ["Done"], takeoverKind: "browser_auth" },
      "worker",
      t.worker,
    );
    expect(answer).toContain("already finished");
    expect(await t.card()).toBeNull();
  });

  it("an old card of a finished task is gone after the next start", async () => {
    const t = await setup();
    await t.takeOver();
    t.sql().prepare("UPDATE tasks SET stage = 'done' WHERE id = ?").run(t.taskId);
    const next = await t.harness.lifecycle.reload(plugin);
    const { snapshot } = (await next.harness.behavior.callRpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot };
    expect(snapshot.takeoverSessions).toEqual([]);
  });
});

describe("An agent that does not stop when the owner steps in", () => {
  const stopFails = () => { throw new Error("thread_stop_unconfirmed"); };

  it("the owner is told, in his own takeover and when he answers a call", async () => {
    const own = await setup();
    own.answers.stop = stopFails;
    own.status.set(own.worker, "stopping");
    expect(await own.rpc("takeOverTaskLive", { taskId: own.taskId })).toMatchObject({
      stopUnconfirmed: true, session: { status: "human_active" },
    });

    const called = await setup();
    await called.tool(
      "hq_worker_request_help",
      { taskId: called.taskId, prompt: "Sign in, please", choices: ["Done"], takeoverKind: "browser_auth" },
      "worker",
      called.worker,
    );
    called.answers.stop = stopFails;
    called.status.set(called.worker, "stopping");
    const takeoverId = (await called.card())!.id;
    expect(await called.rpc("markTakeoverHumanActive", { takeoverId })).toMatchObject({ stopUnconfirmed: true });
  });

  it("raises no alarm for an agent that stopped, or that was not running any more", async () => {
    const t = await setup();
    expect(await t.rpc("takeOverTaskLive", { taskId: t.taskId })).toMatchObject({ stopUnconfirmed: false });
    t.answers.stop = stopFails;
    expect(await t.rpc("takeOverTaskLive", { taskId: t.taskId })).toMatchObject({ stopUnconfirmed: false });
  });
});

it("the card of the owner's own takeover carries the task's title, in no language but its own", async () => {
  const t = await setup();
  const session = await t.takeOver();
  expect(session.summary).toBe("Verify the sign-in");
  expect(session.instructionsAr).not.toContain("Verify the sign-in");
  expect(session.instructionsEn).not.toContain("Verify the sign-in");
});

describe("An agent that waits for the owner's answer to a prompt in its session", () => {
  const prompt = {
    id: "int_9", status: "pending", createdAt: 1, expiresAt: null,
    origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
    payload: { title: "Allow this thread to use the desktop?", data: { app: "Chrome" } },
  };
  /** In full autonomy nobody asks him for his computer. */
  const asksHim = async () => {
    const t = await setup();
    await t.rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "autopilot_gated" });
    return t;
  };
  /** The agent calls the owner, who answers the call. Returns the sessions that were stopped for him. */
  const answerCall = async (takeoverKind: string, openPrompts: object[]) => {
    const t = await asksHim();
    await t.tool(
      "hq_worker_request_help",
      { taskId: t.taskId, prompt: "Please allow it", choices: ["Done"], takeoverKind },
      "worker",
      t.worker,
    );
    openPrompts.forEach(t.ask);
    t.stopped.length = 0;
    await t.rpc("markTakeoverHumanActive", { takeoverId: (await t.card())!.id });
    expect(await t.card()).toMatchObject({ status: "human_active" });
    return { ...t, wasStopped: t.stopped.includes(t.worker) };
  };

  it.each(["computer_use_grant", "secret_or_key"])(
    "does not stop when the owner comes to answer it, because the prompt would be gone (%s)",
    async (kind) => {
      const t = await answerCall(kind, [prompt]);
      expect(t.wasStopped).toBe(false);
      expect((await t.board()).pendingInteractions).toMatchObject([{ id: "int_9" }]);
    },
  );

  it("gets no second card while its request to use the computer stands, and one as soon as that has ended", async () => {
    const t = await asksHim();
    t.ask(prompt);
    const ask = () =>
      t.tool(
        "hq_worker_request_help",
        { taskId: t.taskId, prompt: "approval_pending", choices: ["Done"], takeoverKind: "computer_use_grant", desktopAppName: "Alpha.exe" },
        "worker",
        t.worker,
      );
    expect(await ask()).toContain("OWNER_ALREADY_ASKED");
    expect(await t.card()).toBeNull();

    // Cloudroom withdraws it after an hour without an answer.
    t.noneAsked();
    expect(await ask()).toContain("human_takeover");
    const card = (await t.card())!;
    expect(card).toMatchObject({ kind: "computer_use_grant", status: "waiting_human" });
    t.sent.length = 0;
    await pressDone(t.harness, card.id, "");
    const [told] = t.toldTo(t.worker);
    expect(told!.text).toContain("has not allowed anything yet");
    expect(told!.text).not.toContain("The owner finished the manual step");
  });

  it.each([
    ["جلسة Windows ما زالت تنتظر منك إعادة التحكم. هل تعيدها للفريق؟", ["أعيد التحكم للفريق", "أبقي التحكم عندي"]],
    ["The game is closed. Will you hand control back to the team?", ["Yes, go on", "Not now"]],
  ])("no manager asks him beside the card whether he presses its button: %s", async (question, choices) => {
    const t = await setup();
    const askHim = (words: string, among: string[]) =>
      t.tool("hq_ask_owner_decision", { taskId: t.taskId, prompt: words, choices: among, recommendation: "It costs nothing.", ownerGate: "financial_spend" });
    await t.takeOver();
    expect(await askHim(question, choices)).toContain("OWNER_ALREADY_ASKED");
    expect((await t.board()).decisions).toEqual([]);
    // Anything else about the same work still reaches him.
    await askHim("Publishing costs 25 USD once. Shall we pay it?", ["Pay 25 USD", "Do not publish"]);
    expect((await t.board()).decisions).toMatchObject([{ status: "open", ownerGate: "financial_spend" }]);
  });

  it("asks for nothing any more once he takes over the work himself", async () => {
    const t = await asksHim();
    await t.tool(
      "hq_worker_request_help",
      { taskId: t.taskId, prompt: "Grant it", choices: ["Done"], takeoverKind: "computer_use_grant", instructionsForHuman: "Allow the window" },
      "worker",
      t.worker,
    );
    expect(await t.takeOver()).toMatchObject({
      kind: "manual_override", status: "human_active", summary: "Verify the sign-in", instructionsAr: "", instructionsEn: "",
    });
  });

  it.each([
    ["computer_use_grant", "Grant it"],
    ["manual_override", "Allow Computer Use for the game window"],
    ["manual_override", "في طلب Cloudroom للمحادثة الحالية، اسمح لـ Computer Use بالتحكم بنافذة مجلس"],
  ])("gets no card at all in full autonomy, and hears how to go on (%s: %s)", async (takeoverKind, instructionsForHuman) => {
    const t = await setup();
    const answer = await t.tool(
      "hq_worker_request_help",
      { taskId: t.taskId, prompt: "The test needs it", choices: ["Done"], takeoverKind, instructionsForHuman },
      "worker",
      t.worker,
    );
    expect(answer).toContain("NOT_THE_OWNERS_STEP");
    expect(answer).toContain("allowedInThisThread");
    expect(await t.card()).toBeNull();
  });

  it("no manager asks him for his computer in full autonomy, and the other modes still do", async () => {
    const ask = (t: Awaited<ReturnType<typeof setup>>) =>
      t.tool("hq_ask_owner_decision", {
        taskId: t.taskId, prompt: "هل تسمح للفريق بالتحكم بجهازك لتجربة اللعبة؟", choices: ["أسمح", "لا أسمح"], recommendation: "التجربة قصيرة.", ownerGate: "physical_hardware_or_keys",
      });
    const full = await setup();
    expect(await ask(full)).toContain("NOT_THE_OWNERS_STEP");
    expect((await full.board()).decisions).toEqual([]);
    // A matter that is his own still gets through once it stands alone.
    const pay = (prompt: string) =>
      full.tool("hq_ask_owner_decision", { taskId: full.taskId, prompt, choices: ["Pay 25 USD", "Do not pay"], recommendation: "It is needed once.", ownerGate: "financial_spend" });
    expect(await pay("Shall we pay 25 USD, and may we control your computer for it?")).toContain("ask again for that alone");
    await pay("The store account costs 25 USD once. Shall we pay it?");
    expect((await full.board()).decisions).toMatchObject([{ status: "open", ownerGate: "financial_spend" }]);
    const gated = await asksHim();
    await ask(gated);
    expect((await gated.board()).decisions).toMatchObject([{ status: "open" }]);
  });

  it("stops as always without an open prompt, and for work by hand", async () => {
    expect((await answerCall("computer_use_grant", [])).wasStopped).toBe(true);
    expect((await answerCall("browser_auth", [prompt])).wasStopped).toBe(true);
  });
});
