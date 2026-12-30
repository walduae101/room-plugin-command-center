// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  applyHumanEscalationChoice,
  cancelAllEscalationTimers,
  raiseWorkerObstacle,
  resolveEscalation,
  sweepTimedOutEscalations,
} from "../src/server/escalations";
import {
  clearAutonomousContinuationState,
  dispatchBestOfTwoTournament,
  dispatchTaskStep,
  handleThreadEvent,
  kickAutoSwarmQueue,
  pauseOrResumeProject,
  requestTaskChanges,
  stopTaskAgent,
  switchAgentModelMidWork,
} from "../src/server/orchestrator";
import { keepFeedback } from "../src/server/task-start";
import { ensureTeamStaffingForProject } from "../src/server/team-orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import { taskStartWaitSchema } from "../src/shared/model";
import { actsOn, letCount } from "./by-hand";

const tempDirs: string[] = [];
afterEach(() => {
  cancelAllEscalationTimers();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** A project folder on disk; without `.git` every agent of the project works in that same folder. */
function projectFolder(kind: "git" | "plain"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-dispatch-"));
  tempDirs.push(dir);
  if (kind === "git") fs.mkdirSync(path.join(dir, ".git"));
  return dir;
}

type FakeThread = {
  role: string;
  status: string;
  title: string;
  prompt: string;
  environmentId: string;
  providerId: string;
  model: string;
};
type SpawnArgs = {
  providerId?: string;
  model?: string;
  prompt?: string;
  requestId?: string;
  pluginMetadata?: { boardRole?: string };
};

/** A Cloudroom whose threads the test controls. */
function fakeCloudroom(opts?: { sharedEnvironment?: boolean }) {
  const threads = new Map<string, FakeThread>();
  /** Starts Cloudroom knows by their request id; null = the agent is still being created. */
  const starts = new Map<string, string | null>();
  /** Worker threads only; the managers' chats are in `threads`. */
  const spawned: string[] = [];
  const stopped: string[] = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  /** Agents started and stopped, in order. */
  const events: string[] = [];
  const hooks: {
    onSpawn?: (args: SpawnArgs) => Promise<void> | void;
    onSend?: (threadId: string) => void;
    onStop?: (threadId: string) => void;
  } = {};
  let seq = 0;
  const threadResponse = (id: string) => {
    const t = threads.get(id);
    if (!t) throw new Error("HTTP 404: thread not found");
    return makeThreadResponse({
      id,
      projectId: "proj_a",
      environmentId: t.environmentId,
      providerId: t.providerId,
      archivedAt: null,
      deletedAt: null,
      status: t.status,
    } as never);
  };
  const sdk = {
    projects: {
      list: vi.fn(async () => [
        { id: "proj_a", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
      ]),
    },
    plugins: { list: vi.fn(async () => []) },
    threads: {
      spawn: vi.fn(async (args: Record<string, unknown> & SpawnArgs) => {
        const role = args.pluginMetadata?.boardRole ?? "";
        if (args.requestId) starts.set(args.requestId, null);
        try {
          if (role === "worker") await hooks.onSpawn?.(args);
        } catch (err) {
          // Cloudroom refused it: there is no such agent.
          if (args.requestId) starts.delete(args.requestId);
          throw err;
        }
        seq += 1;
        const id = `thr_${seq}`;
        const environmentId = opts?.sharedEnvironment ? "env_shared" : `env_${seq}`;
        threads.set(id, {
          role,
          status: role === "worker" ? "active" : "idle",
          title: String(args.title ?? ""),
          prompt: String(args.prompt ?? ""),
          environmentId,
          providerId: String(args.providerId ?? ""),
          model: String(args.model ?? ""),
        });
        if (args.requestId) starts.set(args.requestId, id);
        if (role === "worker") {
          spawned.push(id);
          events.push(`start ${id}`);
        }
        return makeThreadResponse({ id, projectId: String(args.projectId), environmentId });
      }),
      get: vi.fn(async ({ threadId }: { threadId: string }) => threadResponse(threadId)),
      send: vi.fn(async (args: { threadId: string; input: Array<{ text: string }> }) => {
        hooks.onSend?.(args.threadId);
        sent.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
        return { ok: true };
      }),
      stop: vi.fn(async ({ threadId }: { threadId: string }) => {
        hooks.onStop?.(threadId);
        stopped.push(threadId);
        events.push(`stop ${threadId}`);
        const t = threads.get(threadId);
        if (t) t.status = "idle";
        return { ok: true };
      }),
      update: vi.fn(async () => undefined),
      archive: vi.fn(async () => undefined),
      output: vi.fn(async () => ({ output: "" })),
      experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
      })),
      experimental_findByRequestId: vi.fn(async ({ requestId }: { requestId: string }) => {
        const threadId = starts.get(requestId);
        if (threadId === undefined) return { state: "none", threadId: null, thread: null };
        if (threadId === null) return { state: "creating", threadId: null, thread: null };
        return { state: "created", threadId, thread: threadResponse(threadId) };
      }),
    },
    environments: { diffFiles: vi.fn(async () => ({ files: [] })) },
  };
  const live = () =>
    [...threads].filter(([, t]) => t.role === "worker" && t.status === "active").map(([id]) => id);
  return { sdk, threads, spawned, stopped, sent, events, hooks, live };
}

/** The board's functions on a database in memory. */
function setup(opts?: { cap?: number; sharedEnvironment?: boolean; sourcePath?: string }) {
  const { sdk, ...cloudroom } = fakeCloudroom(opts);
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk,
  };
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_a", name: "Alpha", kind: "standard" }]);
  db.updateProjectProfile({
    projectId: "proj_a",
    autonomyMode: "full_autonomous",
    autopilotEnabled: true,
    autoAdvancePipeline: true,
    maxConcurrentSwarms: opts?.cap ?? 3,
    ...(opts?.sourcePath ? { sourcePath: opts.sourcePath } : {}),
  });
  const agentOf = (taskId: string) => db.getTask(taskId)?.activeThreadId ?? "";
  return { ...cloudroom, room: room as never, db, agentOf };
}

/** The whole plugin in the SDK's test host, with one project in full autonomy. */
async function startPlugin() {
  const { sdk, ...cloudroom } = fakeCloudroom();
  const host = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: projectFolder("plain"),
    sdk: sdk as never,
  });
  await plugin(host.bb);
  const drive = ({ bb, harness }: typeof host) => {
    const db = new ExecutiveCenterDb(bb.storage.database());
    return {
      rpc: harness.behavior.callRpc,
      hand: actsOn(bb, db),
      /** The plugin's own data. */
      db,
      sweep: () => harness.behavior.runSchedule("executive-center-watchdog"),
      /** The command `sweep` of the terminal. */
      sweepByHand: async () => JSON.parse((await harness.behavior.runCli(["sweep"])).stdout!) as object,
      /** Calls a board tool from the chat `threadId`, which the board created with `metadata`. */
      tool: async (metadata: Record<string, string>, name: string, input: object, threadId = "thr_chat") => {
        const config = await harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({ pluginMetadata: metadata, thread: { id: threadId } }),
        );
        const answer = await config.tools.find((t) => t.name === name)!.execute(input as never, {
          threadId,
          projectId: "proj_a",
          signal: new AbortController().signal,
        });
        return typeof answer === "string" ? JSON.parse(answer) : answer;
      },
      /** The plugin is replaced: its memory is gone, its data stays. */
      reload: async () => {
        vi.resetModules();
        const fresh = (await import("../server")).default;
        return drive(await harness.reload(fresh));
      },
    };
  };
  const board = drive(host);
  await board.rpc("setProjectAutonomy", { projectId: "proj_a", autonomyMode: "full_autonomous" });
  await letCount(host.bb);
  // The plugin also starts waiting tasks once after it loads. The tests begin after that.
  await vi.waitFor(() => expect(board.db.getMeta("blocked_shield_v54_triaged")).toBe("1"));
  await board.sweep();
  return { ...cloudroom, ...board };
}

describe("file locks between tasks of one project", () => {
  it("a workspace id on the running task never opens its files to another task", async () => {
    const { room, db } = setup({ sharedEnvironment: true });
    const running = db.createTask({
      projectId: "proj_a",
      title: "Schema migration",
      ownedPaths: ["src/server/db.ts"],
      priority: 1,
    });
    const waiting = db.createTask({
      projectId: "proj_a",
      title: "Server clean-up",
      ownedPaths: ["src/server/*"],
      assignedSeatId: "seat_reviewer",
    });

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([running.id]);
    expect(db.getTask(running.id)?.environmentId).toBe("env_shared");

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(db.claimReadyTaskForSeat("proj_a", "seat_reviewer")).toBeNull();
    const staffing = await ensureTeamStaffingForProject(room, db, "proj_a");
    expect(staffing.reassignedTaskIds).not.toContain(waiting.id);

    db.updateTask(running.id, { stage: "done" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([waiting.id]);
  });

  it("in a project folder without Git only one task writes at a time, planning goes on beside it", async () => {
    const { room, db } = setup({ sharedEnvironment: true, sourcePath: projectFolder("plain") });
    const first = db.createTask({
      projectId: "proj_a",
      title: "Build the lobby",
      pipelineTemplateId: "pipe_quick",
      priority: 1,
    });
    const second = db.createTask({
      projectId: "proj_a",
      title: "Build the shop",
      pipelineTemplateId: "pipe_quick",
      ownedPaths: ["Assets/Shop"],
      priority: 2,
    });
    const planning = db.createTask({ projectId: "proj_a", title: "Plan the tutorial", priority: 3 });

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([first.id, planning.id]);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(db.getTask(second.id)?.stage).toBe("backlog");

    db.updateTask(first.id, { stage: "done" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([second.id]);
  });

  it("two tasks without declared files run side by side when each has its own Git workspace", async () => {
    const { room, db } = setup({ sourcePath: projectFolder("git") });
    const a = db.createTask({ projectId: "proj_a", title: "One", pipelineTemplateId: "pipe_quick", priority: 1 });
    const b = db.createTask({ projectId: "proj_a", title: "Two", pipelineTemplateId: "pipe_quick", priority: 2 });
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([a.id, b.id]);
  });

  it("work that is finished but not merged yet still owns its files", async () => {
    const { room, db } = setup({ sourcePath: projectFolder("git") });
    const unmerged = db.createTask({ projectId: "proj_a", title: "Login form", ownedPaths: ["src/app/login"] });
    db.updateTask(
      unmerged.id,
      { stage: "review", environmentId: "env_login", branchName: "feat/login" },
      "owner",
    );
    const next = db.createTask({ projectId: "proj_a", title: "Login styles", ownedPaths: ["src/app/login/form.css"] });

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    db.updateTask(unmerged.id, { stage: "done", mergeStatus: "queued" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    db.updateTask(unmerged.id, { mergeStatus: "merged" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([next.id]);
  });

  it("a merge that is held up keeps its files for ten minutes; then the next agent merges the branch itself", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const folder = projectFolder("git");
    fs.mkdirSync(path.join(folder, ".git/refs/heads/feat"), { recursive: true });
    fs.writeFileSync(path.join(folder, ".git/refs/heads/feat/login"), `${"a".repeat(40)}\n`);
    const { room, db, threads } = setup({ sourcePath: folder });
    const finished = db.createTask({ projectId: "proj_a", title: "Login form", ownedPaths: ["src/app/login"] });
    db.updateTask(
      finished.id,
      { stage: "done", environmentId: "env_login", branchName: "feat/login" },
      "owner",
    );
    const merge = db.enqueueMergeItem({
      projectId: "proj_a",
      taskId: finished.id,
      environmentId: "env_login",
      branchName: "feat/login",
    });
    const builtOnIt = db.createTask({ projectId: "proj_a", title: "Sign-up form", dependsOn: [finished.id] });
    const sameFiles = db.createTask({ projectId: "proj_a", title: "Login styles", ownedPaths: ["src/app/login"] });
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(db.getTask(builtOnIt.id)?.startWait).toMatchObject({
      code: "waiting_tasks",
      ar: "بانتظار وصول «\u2068Login form\u2069» إلى المشروع",
      en: 'Waiting until "\u2068Login form\u2069" is in the project',
    });

    db.updateMergeItem(merge.id, { status: "waiting", lastError: "Waiting: main working tree has uncommitted edits." });
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([builtOnIt.id]);
    expect(db.getTask(sameFiles.id)?.startWait).toMatchObject({
      code: "path_busy",
      path: "src/app/login",
      ar: "بانتظار وصول «\u2068Login form\u2069» إلى المشروع: غيّرت الملفات نفسها",
      en: 'Waiting until "\u2068Login form\u2069" is in the project: it changed the same files',
    });

    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([sameFiles.id]);
    for (const task of [builtOnIt, sameFiles]) {
      expect(threads.get(db.getTask(task.id)!.activeThreadId!)!.prompt).toContain("- Login form: branch feat/login");
    }
  });
});

describe("switching the model of a running agent", () => {
  async function running() {
    const ctx = setup();
    for (const providerId of ["codex", "claude-code"]) {
      ctx.db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, ready: true });
    }
    const task = ctx.db.createTask({ projectId: "proj_a", title: "Fix the checkout" });
    await dispatchTaskStep(ctx.room, ctx.db, task.id);
    const first = ctx.db.getTask(task.id)!.activeThreadId!;
    const target =
      ctx.threads.get(first)!.providerId === "codex"
        ? { providerId: "claude-code", model: "claude-opus-5-5[1m]" }
        : { providerId: "codex", model: "gpt-6.3-astra" };
    const switchModel = () =>
      switchAgentModelMidWork(ctx.room, ctx.db, {
        projectId: "proj_a",
        taskId: task.id,
        mode: "specific",
        ...target,
      });
    return { ...ctx, task, first, target, switchModel };
  }

  it("stops the old agent first, then starts exactly the chosen model and names it", async () => {
    const { db, threads, events, task, first, target, switchModel, live } = await running();
    const res = await switchModel();
    const next = db.getTask(task.id)!.activeThreadId!;
    expect(events).toEqual([`start ${first}`, `stop ${first}`, `start ${next}`]);
    expect(live()).toEqual([next]);
    expect(threads.get(next)).toMatchObject(target);
    expect(res).toMatchObject({ ok: true, method: "provider_rotation", threadId: next, ...target });
    expect(res.note).toBeUndefined();
  });

  it("names the model that really started when the chosen one does not", async () => {
    const { threads, hooks, target, switchModel, live } = await running();
    hooks.onSpawn = (args) => {
      if (args.model === target.model) throw new Error("model not found: this model is not supported");
    };
    const res = await switchModel();
    const started = threads.get(live()[0]!)!;
    expect(live()).toHaveLength(1);
    expect(started.model).not.toBe(target.model);
    expect(res).toMatchObject({ ok: true, providerId: started.providerId, model: started.model });
    expect(res.note).toContain(target.model);
  });

  it("says that nothing was switched when the old agent cannot be stopped", async () => {
    const { db, hooks, task, first, switchModel, live, spawned } = await running();
    hooks.onStop = () => {
      throw new Error("HTTP 502: host not reachable");
    };
    const res = await switchModel();
    expect(res).toMatchObject({ ok: false, threadId: first });
    expect(res.error).toContain("MODEL_NOT_SWITCHED");
    expect(spawned).toEqual([first]);
    expect(live()).toEqual([first]);
    // The note for a successor that never came does not reach the agent that stays.
    expect(db.getTaskStartState(task.id).feedback).toEqual([]);
  });
});

describe("answers of the managers and the owner", () => {
  /** A task with a running agent that has asked its project manager for help. */
  async function askedForHelp(opts?: Parameters<typeof setup>[0]) {
    const ctx = setup(opts);
    const task = ctx.db.createTask({ projectId: "proj_a", title: "Import the price list" });
    await dispatchTaskStep(ctx.room, ctx.db, task.id);
    const agent = ctx.agentOf(task.id);
    const esc = await raiseWorkerObstacle(ctx.room, ctx.db, {
      taskId: task.id,
      summary: "The supplier file is missing",
      source: "worker_help",
    });
    ctx.sent.length = 0;
    const answer = (action: "steer" | "redispatch" | "defer_backlog", workerGuidance = "Use the sample file.") =>
      resolveEscalation(ctx.room, ctx.db, {
        escalationId: esc.id,
        resolverLevel: "project_gm",
        resolutionSummary: "The supplier sends the file tomorrow.",
        workerGuidance,
        action,
      });
    return { ...ctx, task, agent, esc, answer };
  }

  it("a task the manager puts off stays put: its agent stops and two sweeps start nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, task, agent, answer, spawned, live } = await askedForHelp();
    await answer("defer_backlog");
    expect(live()).toEqual([]);
    for (let sweep = 0; sweep < 2; sweep += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      await runWatchdogSweep(room, db);
    }
    expect(spawned).toEqual([agent]);
    expect(db.getTask(task.id)).toMatchObject({
      stage: "blocked",
      blockedKind: "gm_dependency_hold",
      blockedReason: "The supplier sends the file tomorrow.",
      activeThreadId: null,
      environmentId: "env_1",
      lastError: null,
    });
  });

  it("an obstacle on a task without an agent does not make it look like it is running", async () => {
    const { room, db, spawned } = setup({ cap: 1 });
    const queued = db.createTask({ projectId: "proj_a", title: "Queued", priority: 2 });
    const blocked = db.createTask({ projectId: "proj_a", title: "Blocked", priority: 1 });
    db.updateTask(blocked.id, { stage: "blocked", lastError: "Crash: exit 1" }, "owner");
    for (const task of [queued, blocked]) {
      await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "It crashed", source: "watchdog" });
    }
    expect(db.getTask(queued.id)?.stage).toBe("backlog");
    expect(db.getTask(blocked.id)?.stage).toBe("blocked");
    // Neither of them takes the only slot from a task that can work.
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([queued.id]);
    expect(spawned).toHaveLength(1);
  });

  it("the owner's stop survives every answer of a manager, and the answer waits for the restart", async () => {
    for (const action of ["steer", "redispatch", "defer_backlog"] as const) {
      const { room, db, threads, task, agent, answer, spawned, sent, agentOf } = await askedForHelp();
      const sub = db.createSubtask({ taskId: task.id, title: "Wait for the supplier" });
      db.updateSubtask(sub.id, { status: "blocked" });
      await stopTaskAgent(room, db, task.id, { by: "owner" });
      sent.length = 0;
      await answer(action);
      expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold", lastError: null });
      expect(sent).toEqual([]);
      expect(spawned).toEqual([agent]);

      await dispatchTaskStep(room, db, task.id, { ownerExplicit: true, force: true });
      const prompt = threads.get(agentOf(task.id))!.prompt;
      if (action !== "defer_backlog") expect(prompt).toContain("Use the sample file.");
    }
  });

  it("an answer for a task without an agent follows the start rules and is not lost", async () => {
    const { room, db, threads, agentOf } = setup({ cap: 1 });
    const running = db.createTask({ projectId: "proj_a", title: "Running", priority: 1 });
    await dispatchTaskStep(room, db, running.id);
    const task = db.createTask({ projectId: "proj_a", title: "Crashed", priority: 2 });
    db.updateTask(task.id, { stage: "blocked", lastError: "Crash: exit 1" }, "owner");
    const esc = await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "It crashed", source: "watchdog" });
    await resolveEscalation(room, db, {
      escalationId: esc.id,
      resolverLevel: "project_gm",
      resolutionSummary: "Retry with the smaller file.",
      workerGuidance: "Retry with the smaller file.",
    });
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "no_slot", asked: true } });

    db.updateTask(running.id, { stage: "done" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([task.id]);
    expect(threads.get(agentOf(task.id))!.prompt).toContain("[PROJECT_GM SOLUTION] Retry with the smaller file.");
  });

  it("an answer wakes the agent that asked, and the end of its work counts even after an earlier failure", async () => {
    const { room, db, threads, task, agent, answer, sent, spawned } = await askedForHelp();
    threads.get(agent)!.status = "error";
    await handleThreadEvent(room, db, "failed", agent, "No devices found");
    sent.length = 0;
    await answer("steer");
    expect(sent.map((m) => m.threadId)).toEqual([agent]);
    expect(sent[0]!.text).toContain("Use the sample file.");
    expect(spawned).toEqual([agent]);

    threads.get(agent)!.status = "idle";
    db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "Plan written" });
    await handleThreadEvent(room, db, "idle", agent);
    expect(db.getTask(task.id)?.currentStepIndex).toBe(1);
    expect(spawned).toHaveLength(2);
  });

  it("the owner's choice starts the task even when the plugin reloads before the start", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, threads, hooks, agentOf } = setup({ cap: 1 });
    const task = db.createTask({ projectId: "proj_a", title: "Choose the payment page" });
    db.updateTask(task.id, { stage: "blocked", lastError: "Which design?" }, "owner");
    const esc = db.createEscalation({
      projectId: "proj_a",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Which design?",
    });
    hooks.onSpawn = () => {
      throw new Error("Cloudroom is restarting");
    };
    await applyHumanEscalationChoice(room, db, { escalationId: esc.id, choice: "Use design B" });
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { asked: true } });

    // The new plugin has only what the board kept.
    vi.resetModules();
    hooks.onSpawn = undefined;
    const fresh = await import("../src/server/orchestrator");
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await fresh.kickAutoSwarmQueue(room, db, "proj_a")).toEqual([task.id]);
    expect(threads.get(agentOf(task.id))!.prompt).toContain("Use design B");
  });

  it("a repair whose agent does not start leaves the task in the queue, not running without an agent", async () => {
    const { room, db, hooks } = setup({ cap: 1 });
    const task = db.createTask({ projectId: "proj_a", title: "Crashed" });
    db.updateTask(task.id, { stage: "blocked", lastError: "Crash: exit 1" }, "owner");
    const esc = db.createEscalation({
      projectId: "proj_a",
      taskId: task.id,
      level: "executive_gm",
      obstacleSummary: "Crash: exit 1",
    });
    db.updateEscalation(esc.id, { l2Attempts: 2 });
    hooks.onSpawn = () => {
      throw new Error("spawn EAGAIN");
    };
    await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "Crash: exit 1", source: "watchdog" });
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      activeThreadId: null,
      startWait: { code: "start_failed", asked: true },
    });
  });

  it("nothing repairs a task that was stopped: its open question is closed and the stop stays", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, task, agent, esc, spawned } = await askedForHelp();
    await stopTaskAgent(room, db, task.id, { by: "owner" });
    db.updateEscalation(esc.id, { level: "executive_gm", l2Attempts: 2 });
    for (let round = 0; round < 6; round += 1) {
      vi.setSystemTime(Date.now() + 6 * 60_000);
      await sweepTimedOutEscalations(room, db);
    }
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(db.getEscalation(esc.id)?.level).toBe("resolved");
    expect(spawned).toEqual([agent]);
  });
});

describe("two agents side by side on one task", () => {
  async function comparing() {
    const ctx = setup({ sourcePath: projectFolder("git") });
    const task = ctx.db.createTask({ projectId: "proj_a", title: "Fix the flaky import" });
    await dispatchTaskStep(ctx.room, ctx.db, task.id);
    await dispatchBestOfTwoTournament(ctx.room, ctx.db, task.id);
    expect(ctx.live()).toEqual(ctx.spawned.slice(1));
    expect(ctx.live()).toHaveLength(2);
    return { ...ctx, task, rivals: ctx.live() };
  }

  it("a change request ends the comparison and leaves one agent, which gets the text", async () => {
    const { room, db, threads, task, live, agentOf } = await comparing();
    await requestTaskChanges(room, db, task.id, "Keep the old file format", { actor: "gm" });
    expect(live()).toEqual([agentOf(task.id)]);
    expect(threads.get(agentOf(task.id))!.prompt).toContain("Keep the old file format");
  });

  it("asking for the comparison twice does not start four agents", async () => {
    const { room, db, task, live, rivals } = await comparing();
    await dispatchBestOfTwoTournament(room, db, task.id);
    expect(live()).toEqual(rivals);
  });

  it("both get the instructions that waited for the next agent", async () => {
    const { room, db, threads, live } = setup({ sourcePath: projectFolder("git") });
    const task = db.createTask({ projectId: "proj_a", title: "Fix the flaky import" });
    keepFeedback(db, task.id, "The file has a second header line", null);
    await dispatchBestOfTwoTournament(room, db, task.id, "The parser is the likely cause");
    const prompts = live().map((id) => threads.get(id)!.prompt);
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain("The file has a second header line");
      expect(prompt).toContain("The parser is the likely cause");
    }
    expect(db.getTaskStartState(task.id).feedback).toEqual([]);
  });

  it("results that arrive together both count, and so does one that nobody heard about", async () => {
    const together = await comparing();
    await Promise.all(
      together.rivals.map((threadId) => handleThreadEvent(together.room, together.db, "idle", threadId)),
    );
    const unheard = await comparing();
    for (const threadId of unheard.rivals) unheard.threads.get(threadId)!.status = "idle";
    await runWatchdogSweep(unheard.room, unheard.db);
    for (const { db, task, rivals } of [together, unheard]) {
      const { tournamentState } = db.getTask(task.id)!;
      expect(tournamentState?.active).toBe(false);
      expect(tournamentState?.candidates.map((c) => c.status).sort()).toEqual(["discarded", "selected"]);
      expect(rivals).toContain(db.getTask(task.id)!.activeThreadId);
    }
  });

  it("the owner's stop ends both, and their late results change nothing", async () => {
    const { room, db, task, live, rivals } = await comparing();
    await stopTaskAgent(room, db, task.id, { by: "owner" });
    expect(live()).toEqual([]);
    for (const threadId of rivals) await handleThreadEvent(room, db, "idle", threadId);
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
  });

  it("the owner's stop also wins while the two are being created", async () => {
    const { room, db, hooks, live } = setup({ sourcePath: projectFolder("git") });
    const task = db.createTask({ projectId: "proj_a", title: "Fix the flaky import" });
    let created = 0;
    hooks.onSpawn = async () => {
      created += 1;
      if (created === 2) await stopTaskAgent(room, db, task.id, { by: "owner" });
    };
    await dispatchBestOfTwoTournament(room, db, task.id);
    expect(live()).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
  });
});

describe("pausing a project and stopping its agents", () => {
  it("nothing advances, and the same step starts again after the pause", async () => {
    const { room, db, spawned, live, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    await dispatchTaskStep(room, db, task.id);
    const agent = agentOf(task.id);
    db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "Half of the plan" });
    await pauseOrResumeProject(room, db, "proj_a", true, true);
    // Cloudroom reports the end of the turn that the pause cut off.
    await handleThreadEvent(room, db, "idle", agent);
    expect(live()).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      currentStepIndex: 0,
      environmentId: "env_1",
      startWait: { code: "paused", asked: true },
    });

    await pauseOrResumeProject(room, db, "proj_a", false);
    expect(spawned).toHaveLength(2);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 0 });
  });

  it("an agent that is being created at that moment does not work either", async () => {
    const { room, db, hooks, live } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    hooks.onSpawn = () => pauseOrResumeProject(room, db, "proj_a", true, true);
    await dispatchTaskStep(room, db, task.id);
    expect(live()).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "paused", asked: true } });

    hooks.onSpawn = undefined;
    await pauseOrResumeProject(room, db, "proj_a", false);
    expect(live()).toHaveLength(1);
  });

  it("a finished turn still counts: the task goes on with its next step after the pause", async () => {
    const { room, db, threads, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    await dispatchTaskStep(room, db, task.id);
    const agent = agentOf(task.id);
    db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "The plan" });
    threads.get(agent)!.status = "idle";
    await pauseOrResumeProject(room, db, "proj_a", true, true);
    await handleThreadEvent(room, db, "idle", agent);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", currentStepIndex: 1, startWait: { code: "paused" } });
  });

  it("one click for all projects pauses every project before it waits for the first agent to stop", async () => {
    const { room, db, hooks, live } = setup();
    db.syncProjects([
      { id: "proj_a", name: "Alpha", kind: "standard" },
      { id: "proj_b", name: "Beta", kind: "standard" },
    ]);
    for (const projectId of ["proj_a", "proj_b"]) {
      const task = db.createTask({ projectId, title: "Import the price list" });
      await dispatchTaskStep(room, db, task.id, { ownerExplicit: true });
    }
    const pausedMeanwhile: boolean[][] = [];
    hooks.onStop = () => {
      pausedMeanwhile.push(db.getSnapshot().projects.map((p) => p.pausedByOwner === true));
    };
    await pauseOrResumeProject(room, db, null, true, true);
    expect(live()).toEqual([]);
    expect(pausedMeanwhile).toEqual([
      [true, true],
      [true, true],
    ]);
  });
});

describe("where he is asked before every task", () => {
  it("nobody else begins one, also not one that was on hold, and his yes holds until it has begun", async () => {
    const { room, db, live, agentOf } = setup({ cap: 1 });
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "supervised" });
    const make = (title: string, patch = {}) => db.createTask({ projectId: "proj_a", title, ...patch });
    const [map, sounds, held] = [make("Draw the map"), make("Record the sounds", { useSwarm: false }), make("Write the help page")];
    db.updateTask(held.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "After the map" }, "owner");
    await runWatchdogSweep(room, db);
    await dispatchTaskStep(room, db, held.id, { resumeStopped: true });
    await dispatchTaskStep(room, db, map.id, { force: true });
    await kickAutoSwarmQueue(room, db, "proj_a");
    expect(live()).toEqual([]);
    for (const { id } of [map, sounds, held]) expect(db.getTask(id)).toMatchObject({ stage: "backlog", startWait: { code: "owner_start" } });

    await dispatchTaskStep(room, db, map.id, { ownerExplicit: true });
    // He says yes to a second one while the only place is taken.
    await dispatchTaskStep(room, db, sounds.id, { ownerExplicit: true });
    expect(live()).toContain(agentOf(map.id));
    const isWaiting = db.getTask(sounds.id)!.stage === "backlog";
    db.updateTask(map.id, { stage: "done" }, "owner");
    if (isWaiting) await kickAutoSwarmQueue(room, db, "proj_a");
    expect(db.getTask(sounds.id)!.stage).toBe("doing");
    expect(db.getTask(held.id)).toMatchObject({ stage: "backlog", startWait: { code: "owner_start" } });

    // From now on the team begins by itself.
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "autopilot_gated", maxConcurrentSwarms: 3 });
    await kickAutoSwarmQueue(room, db, "proj_a");
    expect(db.getTask(held.id)!.stage).toBe("doing");
  });
});

describe("a task that waits for its start", () => {
  it("a change request of the review waits for a free slot with its text; the unchanged work is not reviewed again", async () => {
    const { room, db, threads, live, agentOf } = setup({ cap: 1 });
    const complete = vi.fn(async () => {
      // The next task takes the slot while the reviewer still reads.
      await kickAutoSwarmQueue(room, db, "proj_a");
      return { verdict: "revise", confidence: 90, summary: "Not finished.", gaps: ["An empty price is imported as 0"] };
    });
    Object.assign(room, { experimental_aiServices: { complete } });
    const task = db.createTask({
      projectId: "proj_a",
      title: "Import the price list",
      pipelineTemplateId: "pipe_quick",
      priority: 1,
    });
    const other = db.createTask({ projectId: "proj_a", title: "Write the help page", priority: 2 });
    await dispatchTaskStep(room, db, task.id);
    const agent = agentOf(task.id);
    db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "The import works" });
    threads.get(agent)!.status = "idle";
    await handleThreadEvent(room, db, "idle", agent);

    expect(live()).toEqual([agentOf(other.id)]);
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      currentStepIndex: 0,
      autoRevisionCount: 1,
      startWait: { code: "no_slot", asked: true },
    });
    await runWatchdogSweep(room, db);
    expect(live()).toHaveLength(1);

    db.updateTask(other.id, { stage: "done" }, "owner");
    await runWatchdogSweep(room, db);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 0, autoRevisionCount: 1 });
    expect(threads.get(agentOf(task.id))!.prompt).toContain("An empty price is imported as 0");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("a manager's change request waits for a free slot, the owner's starts at once", async () => {
    const { room, db, threads, spawned, live, agentOf } = setup({ cap: 1 });
    const running = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const [first, second] = ["Import the price list", "Export the invoices"].map((title) => {
      const task = db.createTask({ projectId: "proj_a", title });
      db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "Finished" });
      return db.updateTask(task.id, { stage: "review", currentStepIndex: 3 }, "owner");
    });
    await dispatchTaskStep(room, db, running.id);

    const asked = await requestTaskChanges(room, db, first!.id, "Skip empty rows", { actor: "gm" });
    expect(asked).toMatchObject({ stage: "backlog", currentStepIndex: 1, startWait: { code: "no_slot" } });
    expect(spawned).toHaveLength(1);

    await requestTaskChanges(room, db, second!.id, "Add the tax number", { actor: "owner" });
    expect(live()).toEqual([agentOf(running.id), agentOf(second!.id)]);

    for (const id of [running.id, second!.id]) db.updateTask(id, { stage: "done" }, "owner");
    await runWatchdogSweep(room, db);
    expect(threads.get(agentOf(first!.id))!.prompt).toContain("Skip empty rows");
  });

  it("what is said again stands last in the instructions that wait: the last word counts", async () => {
    const { room, db, threads, agentOf } = setup({ cap: 1 });
    const running = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const task = db.createTask({ projectId: "proj_a", title: "Start the test server" });
    await dispatchTaskStep(room, db, running.id);
    for (const port of [4000, 5000, 4000, 4000]) {
      const told = { feedback: `Use port ${port}`, respectExplicitStop: true };
      expect(await dispatchTaskStep(room, db, task.id, told)).toMatchObject({ stage: "backlog" });
    }

    db.updateTask(running.id, { stage: "done" }, "owner");
    await runWatchdogSweep(room, db);
    const { prompt } = threads.get(agentOf(task.id))!;
    expect(prompt.match(/Use port \d+/g)).toEqual(["Use port 5000", "Use port 4000"]);
  });

  it("a start that keeps failing is tried less and less often, and its project manager hears about it once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, hooks, sent, live, threads, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    const begin = Date.now();
    /** The minutes in which a start was tried; one try goes through several models. */
    const tries = new Set<number>();
    hooks.onSpawn = () => {
      tries.add(Math.round((Date.now() - begin) / 60_000));
      if (tries.size <= 5) throw new Error("HTTP 400: hostId is required for workspace-backed thread creation");
    };
    const notices = () => sent.filter((m) => m.text.includes("[TASK CANNOT START]"));
    const minutes = async (count: number, sweep = runWatchdogSweep) => {
      for (let i = 0; i < count; i += 1) {
        await sweep(room, db);
        vi.setSystemTime(Date.now() + 60_000);
      }
    };
    await minutes(5);
    expect([...tries]).toEqual([0, 1, 3]);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.text).toContain("hostId is required");
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      startWait: { code: "start_failed", retryAt: begin + 8 * 60_000 },
    });

    // The pause and the count are stored: a plugin reload does not begin again.
    vi.resetModules();
    await minutes(33, (await import("../src/server/watchdog")).runWatchdogSweep);
    expect([...tries]).toEqual([0, 1, 3, 8, 23]);
    expect(notices()).toHaveLength(1);

    await minutes(1);
    expect(live()).toEqual([agentOf(task.id)]);
    db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: "The plan" });
    threads.get(agentOf(task.id))!.status = "idle";
    await handleThreadEvent(room, db, "idle", agentOf(task.id));
    expect(db.getTaskStartState(task.id)).toMatchObject({ failures: 0, managerTold: false, retry: null });
  });

  it("without a usable model it waits until the given time and says so; that is no failure of the task", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, hooks, sent, live, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    const back = Date.now() + 40 * 60_000;
    const tries = new Set<number>();
    hooks.onSpawn = () => {
      tries.add(Date.now());
      if (Date.now() >= back) return;
      throw Object.assign(new Error("No allowed model can run now"), {
        retryAt: back,
        ownerMessage: { ar: "بلغت كل النماذج المسموحة حدها", en: "All allowed models are at their limit" },
      });
    };
    for (let i = 0; i < 40; i += 1) {
      await runWatchdogSweep(room, db);
      vi.setSystemTime(Date.now() + 60_000);
    }
    expect(tries.size).toBe(1);
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      lastError: null,
      startWait: {
        code: "provider_wait",
        ar: "بلغت كل النماذج المسموحة حدها",
        en: "All allowed models are at their limit",
        retryAt: back,
      },
    });
    expect(db.getTaskStartState(task.id).failures).toBe(0);
    expect(sent.filter((m) => m.text.includes("[TASK CANNOT START]"))).toEqual([]);

    await runWatchdogSweep(room, db);
    expect(live()).toEqual([agentOf(task.id)]);
  });

  it("a task that comes in while another agent is being created starts right after it", async () => {
    const { room, db, hooks, agentOf } = setup();
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "supervised" });
    const first = db.createTask({ projectId: "proj_a", title: "Draw the map" });
    const second = db.createTask({ projectId: "proj_a", title: "Record the sounds" });
    // His yes to the first one only: he is asked before every task here.
    db.updateTaskStartState(first.id, { ownerStarted: true });
    let own: string[] | null = null;
    hooks.onSpawn = async () => {
      if (own) return;
      // The owner turns on full autonomy, and with it the second task, at this very moment.
      db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous" });
      own = await kickAutoSwarmQueue(room, db, "proj_a");
    };

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([first.id, second.id]);
    expect(own).toEqual([]);
    expect(agentOf(second.id)).not.toBe("");
  });

  it("an agent that waits for the owner leaves its slot free, but keeps its files", async () => {
    const { room, db, spawned, agentOf } = setup({ cap: 1, sourcePath: projectFolder("git") });
    const login = db.createTask({ projectId: "proj_a", title: "Shop login", ownedPaths: ["src/login"], priority: 1 });
    const sameFiles = db.createTask({ projectId: "proj_a", title: "Login styles", ownedPaths: ["src/login/form.css"], priority: 2 });
    const other = db.createTask({ projectId: "proj_a", title: "Write the help page", ownedPaths: ["docs"], priority: 3 });
    await dispatchTaskStep(room, db, login.id);
    db.createTakeoverSession({
      projectId: "proj_a",
      taskId: login.id,
      threadId: agentOf(login.id),
      kind: "browser_auth",
      status: "human_active",
      summary: "Sign in to the shop",
    });

    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([other.id]);
    expect(db.getTask(sameFiles.id)?.startWait).toMatchObject({ code: "path_busy", taskIds: [login.id] });
    const asked = await dispatchTaskStep(room, db, login.id, { force: true });
    expect(asked.startWait).toMatchObject({ code: "owner_session" });
    expect(spawned).toHaveLength(2);
  });

  it("a request nobody answers does not stop a project that has only one folder", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, agentOf } = setup({ cap: 2, sharedEnvironment: true, sourcePath: projectFolder("plain") });
    const create = (title: string, priority: number) =>
      db.createTask({ projectId: "proj_a", title, pipelineTemplateId: "pipe_quick", priority });
    const windowTest = create("Try the game window", 1);
    const next = create("Fix the back button", 2);
    const third = create("Write the help page", 3);
    await dispatchTaskStep(room, db, windowTest.id);
    const session = db.createTakeoverSession({
      projectId: "proj_a",
      taskId: windowTest.id,
      threadId: agentOf(windowTest.id),
      kind: "computer_use_grant",
      summary: "Allow the agent to see the game window",
    });

    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(db.getTask(next.id)?.startWait).toMatchObject({ code: "path_busy", taskIds: [windowTest.id] });

    // Its agent still works on something else: the folder stays its own.
    db.touchTaskHeartbeat(windowTest.id);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);

    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([next.id]);
    expect(db.getTask(third.id)?.startWait).toMatchObject({ code: "path_busy", taskIds: [next.id] });

    // The owner is at it in person: from now on nobody else starts beside this task.
    db.updateTakeoverSession(session.id, { status: "human_active" });
    db.updateTask(next.id, { stage: "done" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(db.getTask(third.id)?.startWait).toMatchObject({ code: "path_busy", taskIds: [windowTest.id] });
  });
});

describe("the sweep every minute", () => {
  it("a task marked as running without an agent is back in the queue after five minutes and starts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, spawned, agentOf } = setup({ cap: 2 });
    const phantom = db.createTask({ projectId: "proj_a", title: "Phantom", priority: 1 });
    const inSeatChat = db.createTask({ projectId: "proj_a", title: "Worked on in a chat", priority: 2 });
    for (const task of [phantom, inSeatChat]) db.updateTask(task.id, { stage: "doing" }, "owner");

    vi.setSystemTime(Date.now() + 4 * 60_000);
    await runWatchdogSweep(room, db);
    expect(spawned).toEqual([]);

    db.touchTaskHeartbeat(inSeatChat.id);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await runWatchdogSweep(room, db)).kickedTasks).toEqual([phantom.id]);
    expect(spawned).toEqual([agentOf(phantom.id)]);
    expect(db.getTask(inSeatChat.id)).toMatchObject({ stage: "doing", activeThreadId: null });
    expect(db.getSnapshot().activity.map((a) => a.summary)).toContainEqual(
      "Nobody was working on this, so it waits for its turn again: Phantom",
    );
  });

  it("an agent that vanished is replaced; when that start fails the task waits in the queue", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, threads, hooks, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    await dispatchTaskStep(room, db, task.id);
    threads.delete(agentOf(task.id));
    hooks.onSpawn = () => {
      throw new Error("HTTP 400: hostId is required for workspace-backed thread creation");
    };
    vi.setSystemTime(Date.now() + 60 * 60_000);
    const sweep = await runWatchdogSweep(room, db);
    expect(sweep.recoveredTasks).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "start_failed", asked: true } });
  });

  it("a sweep asked for by hand joins the one that is running", async () => {
    const { sweepByHand, db, sweep, hooks, spawned } = await startPlugin();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    let created: (() => void) | undefined;
    hooks.onSpawn = () => new Promise<void>((done) => { created = done; });
    const scheduled = sweep();
    await vi.waitFor(() => expect(created).toBeDefined());
    const asked = sweepByHand();
    created!();
    expect(await asked).toMatchObject({ sweep: { kickedTasks: [task.id] } });
    await scheduled;
    expect(spawned).toHaveLength(1);
  });
});

describe("a plugin reload", () => {
  it("the old and the new plugin start the same task at the same moment: one agent works", async () => {
    const { room, db, spawned, agentOf } = setup();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    vi.resetModules();
    const other = await import("../src/server/orchestrator");
    await Promise.all([
      dispatchTaskStep(room, db, task.id),
      other.dispatchTaskStep(room, db, task.id),
    ]);
    expect(spawned).toEqual([agentOf(task.id)]);
  });

  it("while an agent is being created leaves exactly one agent on every task", async () => {
    const old = await startPlugin();
    const { hooks, spawned, live } = old;
    const slow = old.db.createTask({ projectId: "proj_a", title: "Import the price list", priority: 1 });
    const next = old.db.createTask({ projectId: "proj_a", title: "Write the help page", priority: 2 });
    let created: (() => void) | undefined;
    hooks.onSpawn = () => new Promise<void>((done) => { created = done; });
    const cutOff = old.sweep();
    await vi.waitFor(() => expect(created).toBeDefined());
    hooks.onSpawn = undefined;

    const { db, sweep } = await old.reload();
    await sweep();
    expect(spawned).toHaveLength(1);
    expect(db.getTask(next.id)?.activeThreadId).toBe(spawned[0]);
    expect(db.getTask(slow.id)).toMatchObject({ stage: "backlog", startWait: { code: "starting" } });

    created!();
    await cutOff;
    await sweep();
    expect(spawned).toHaveLength(2);
    expect(db.getTask(slow.id)).toMatchObject({ stage: "doing", activeThreadId: spawned[1] });
    expect(live()).toEqual(spawned);
  });
});

describe("the tools of the managers and agents", () => {
  const manager = { boardRole: "project_gm", projectId: "proj_a" };
  const seatChat = { boardRole: "seat_agent", projectId: "proj_a", seatId: "seat_builder" };

  /** The plugin with one running agent, whose tool calls and those of any other thread the test makes. */
  async function working() {
    const board = await startPlugin();
    const task = board.db.createTask({ projectId: "proj_a", title: "Import the price list" });
    const dispatch = (taskId: string, stepIndex?: number) =>
      board.tool(manager, "hq_dispatch_task", { taskId, ...(stepIndex === undefined ? {} : { stepIndex }) });
    expect(await dispatch(task.id)).toMatchObject({ ok: true });
    const agentOf = (taskId: string) => board.db.getTask(taskId)?.activeThreadId ?? "";
    const asAgent = (threadId: string, name: string, input: object) =>
      board.tool({ boardRole: "worker", projectId: "proj_a", taskId: task.id }, name, input, threadId);
    return { ...board, task, dispatch, agentOf, asAgent, agent: agentOf(task.id) };
  }

  it("a start that has to wait is queued, the answer says why, and it follows by itself", async () => {
    const { db, task, dispatch, spawned, sweep } = await working();
    db.updateTask(task.id, { ownedPaths: ["src/prices"] }, "owner");
    const next = db.createTask({ projectId: "proj_a", title: "Show the prices", dependsOn: [task.id], priority: 1 });
    const sameFiles = db.createTask({ projectId: "proj_a", title: "Sort the prices", ownedPaths: ["src/prices/sort.ts"] });
    const other = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    expect(await dispatch(next.id)).toMatchObject({
      ok: true,
      agentAtWork: false,
      reason: 'queued: Waiting for "\u2068Import the price list\u2069" to finish',
      waitsFor: [task.id],
      task: { stage: "backlog", activeThreadId: null },
    });
    expect(await dispatch(sameFiles.id)).toMatchObject({
      agentAtWork: false,
      waitsFor: [task.id],
      path: "src/prices/sort.ts",
    });
    db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 1 });
    expect((await dispatch(other.id)).reason).toContain("the limit is 1");
    expect(spawned).toHaveLength(1);

    db.updateTask(task.id, { stage: "done" }, "owner");
    await sweep();
    expect(db.getTask(next.id)).toMatchObject({ stage: "doing", activeThreadId: spawned[1] });
  });

  it("the owner's Run goes past the limit, but never past an unfinished task", async () => {
    const { db, rpc, task, agentOf, spawned } = await working();
    db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 1 });
    const other = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const next = db.createTask({ projectId: "proj_a", title: "Show the prices", dependsOn: [task.id] });
    await rpc("dispatchTask", { taskId: other.id, force: true });
    expect(spawned).toEqual([agentOf(task.id), agentOf(other.id)]);
    const { snapshot } = (await rpc("dispatchTask", { taskId: next.id, force: true })) as {
      snapshot: { tasks: Array<{ id: string; stage: string; startWait: { ar: string } | null }> };
    };
    expect(snapshot.tasks.find((t) => t.id === next.id)).toMatchObject({
      stage: "backlog",
      startWait: { ar: "بانتظار اكتمال «\u2068Import the price list\u2069»" },
    });
    expect(spawned).toHaveLength(2);
  });

  it("another step replaces the agent: the old one is stopped first, and if that fails none is added", async () => {
    const { db, task, dispatch, agent, agentOf, events, hooks, live } = await working();
    await dispatch(task.id, 1);
    const second = agentOf(task.id);
    expect(events).toEqual([`start ${agent}`, `stop ${agent}`, `start ${second}`]);
    hooks.onStop = () => {
      throw new Error("HTTP 502: host not reachable");
    };
    expect((await dispatch(task.id, 2)).reason).toContain("could not be stopped");
    expect(live()).toEqual([second]);
    expect(db.getTask(task.id)).toMatchObject({ currentStepIndex: 1, activeThreadId: second });
  });

  it("a specialist keeps the work after a check by somebody else, and a manager can name one", async () => {
    const { db, tool } = await startPlugin();
    const hire = (name: string, projectId = "proj_a") => {
      db.syncProjects([{ id: projectId, name: projectId, kind: "standard" }]);
      return db.hireProjectAgent({ projectId, name, role: name, hireReason: "The game needs it", hiredBy: "gm" }).seat.id;
    };
    const designer = hire("Game designer");
    const dispatch = (taskId: string, more: object) => tool(manager, "hq_dispatch_task", { taskId, ...more });
    const seatNow = (taskId: string) => db.getTask(taskId)!.assignedSeatId;
    const { steps } = db.getPipeline("pipe_standard")!;
    const at = (seatId: string) => steps.findIndex((step) => step.seatId === seatId);

    const given = db.createTask({ projectId: "proj_a", title: "Play every game to its end", assignedSeatId: designer });
    const named = db.createTask({ projectId: "proj_a", title: "Record the way back" });
    await dispatch(given.id, { stepIndex: at("seat_builder") });
    expect(seatNow(given.id)).toBe(designer);
    await dispatch(given.id, { stepIndex: at("seat_qa") });
    expect(seatNow(given.id)).toBe("seat_qa");
    await dispatch(given.id, { stepIndex: at("seat_builder") });
    expect(seatNow(given.id)).toBe(designer);

    // Both work in the same folder.
    db.updateTask(given.id, { stage: "done", activeThreadId: null }, "owner");
    expect(await dispatch(named.id, { stepIndex: at("seat_builder") })).toMatchObject({ agentAtWork: true });
    expect(seatNow(named.id)).toBe("seat_builder");
    expect(await dispatch(named.id, { stepIndex: at("seat_builder"), seatId: designer })).toMatchObject({ agentAtWork: true });
    expect(seatNow(named.id)).toBe(designer);
    await dispatch(named.id, { stepIndex: at("seat_qa") });
    expect(seatNow(named.id)).toBe("seat_qa");

    const elsewhere = hire("Other designer", "proj_b");
    for (const seatId of [elsewhere, "seat_builder", "seat_nobody"]) {
      expect(JSON.stringify(await dispatch(named.id, { seatId }))).toContain("active specialist of this project");
    }
    db.archiveSeat(designer);
    await dispatch(named.id, { stepIndex: at("seat_builder") });
    expect(seatNow(named.id)).toBe("seat_builder");
  });

  it("two change requests right after each other reach one agent, and it starts at the work", async () => {
    const { db, tool, threads, task, agent, sent, live } = await working();
    threads.get(agent)!.status = "idle";
    db.updateTask(task.id, { stage: "review", currentStepIndex: 3 }, "owner");
    const revise = (revisionGuidance: string) =>
      tool(manager, "hq_gm_review_task", {
        taskId: task.id,
        action: "request_revision",
        auditNote: "Not yet",
        revisionGuidance,
      });
    await Promise.all([revise("The total is wrong"), revise("Add the currency")]);
    expect(live()).toHaveLength(1);
    const next = live()[0]!;
    const heard = [threads.get(next)!.prompt, ...sent.filter((s) => s.threadId === next).map((s) => s.text)].join("\n");
    expect(heard).toContain("The total is wrong");
    expect(heard).toContain("Add the currency");
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 1, activeThreadId: next });
  });

  it("guidance during the creation of an agent reaches that agent", async () => {
    const { db, tool, hooks, sent, live } = await startPlugin();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    hooks.onSpawn = async () => {
      const guidance = { action: "steer", taskId: task.id, message: "Add the currency" };
      expect(await tool(manager, "hq_steer_or_stop_agent", guidance)).toMatchObject({ ok: true });
    };
    await tool(manager, "hq_dispatch_task", { taskId: task.id });
    expect(live()).toEqual([db.getTask(task.id)!.activeThreadId]);
    expect(sent.filter((s) => s.threadId === live()[0]).map((s) => s.text)).toEqual(["Add the currency"]);
  });

  it("guidance reaches the agent or waits for the next one, and never revives a stopped task", async () => {
    const { db, rpc, tool, threads, task, agent, agentOf, sent, spawned, hooks } = await working();
    const steer = (message: string) =>
      tool(manager, "hq_steer_or_stop_agent", { action: "steer", taskId: task.id, message });
    expect(await steer("Use the sample file")).toMatchObject({ ok: true, agentAtWork: true, threadId: agent });
    expect(sent.filter((s) => s.threadId === agent).map((s) => s.text)).toEqual(["Use the sample file"]);

    threads.get(agent)!.status = "error";
    hooks.onSend = (threadId) => {
      if (threadId === agent) throw new Error("HTTP 409: the chat takes no messages");
    };
    await steer("The file has a second header line");
    expect(spawned).toHaveLength(2);
    expect(threads.get(agentOf(task.id))!.prompt).toContain("The file has a second header line");

    await rpc("stopTaskAgent", { taskId: task.id });
    sent.length = 0;
    expect(await steer("Skip empty lines")).toMatchObject({ ok: true, agentAtWork: false });
    expect(sent.filter((s) => spawned.includes(s.threadId))).toEqual([]);
    expect(spawned).toHaveLength(2);
    await rpc("dispatchTask", { taskId: task.id, force: true });
    expect(threads.get(agentOf(task.id))!.prompt).toContain("Skip empty lines");

    db.updateTask(task.id, { stage: "done" }, "owner");
    expect(await steer("One more thing")).toMatchObject({ isError: true });
    expect(spawned).toHaveLength(3);
  });

  it("late calls of a replaced agent are refused and change nothing", async () => {
    const { db, task, dispatch, agent, agentOf, asAgent } = await working();
    const sub = db.createSubtask({ taskId: task.id, title: "Read the header" });
    await dispatch(task.id, 1);
    const calls: Array<[string, object]> = [
      ["hq_worker_progress", { taskId: task.id, stage: "doing", progressPct: 80 }],
      ["hq_worker_submit_evidence", { taskId: task.id, summary: "All done" }],
      ["hq_worker_subtask_done", { subtaskId: sub.id, status: "done" }],
      ["hq_worker_request_help", { taskId: task.id, prompt: "Which file?", choices: ["The new one"] }],
    ];
    const before = JSON.stringify([db.getTask(task.id), db.getSubtask(sub.id), db.listEvidenceForTask(task.id)]);
    for (const [name, input] of calls) {
      expect(await asAgent(agent, name, input), name).toMatchObject({ isError: true });
    }
    expect(JSON.stringify([db.getTask(task.id), db.getSubtask(sub.id), db.listEvidenceForTask(task.id)])).toBe(before);
    expect(db.findOpenEscalationByTask(task.id)).toBeNull();
    for (const [name, input] of calls) {
      expect(await asAgent(agentOf(task.id), name, input), name).toMatchObject({ ok: true });
    }
  });

  it("agents that are compared or just being created are heard, until the comparison is over", async () => {
    const { hand, db, tool, hooks, live, spawned } = await startPlugin();
    db.updateProjectProfile({ projectId: "proj_a", sourcePath: projectFolder("git") });
    const task = db.createTask({ projectId: "proj_a", title: "Fix the flaky import" });
    const progress = (threadId: string) =>
      tool(
        { boardRole: "worker", projectId: "proj_a", taskId: task.id },
        "hq_worker_progress",
        { taskId: task.id, stage: live().length > 1 ? "review" : undefined, progressPct: 10 },
        threadId,
      );
    const early: unknown[] = [];
    hooks.onSpawn = async () => {
      if (live().length > 0) early.push(await progress(live()[0]!));
    };
    await hand.triggerBestOfTwo({ taskId: task.id });
    expect(early).toEqual([expect.objectContaining({ ok: true })]);
    const rivals = live();
    expect(rivals).toHaveLength(2);
    for (const threadId of rivals) expect(await progress(threadId)).toMatchObject({ ok: true });
    expect(db.getTask(task.id)?.stage).toBe("doing");

    await tool(manager, "hq_dispatch_task", { taskId: task.id });
    expect(live()).toEqual([spawned.at(-1)]);
    for (const threadId of rivals) expect(await progress(threadId)).toMatchObject({ isError: true });
    expect(await progress(live()[0]!)).toMatchObject({ ok: true });
  });

  it("a seat's chat reports progress, but cannot mark a task as running or bring it back from the review", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, tool, sweep, spawned } = await startPlugin();
    const task = db.createTask({ projectId: "proj_a", title: "Import the price list" });
    const progress = (input: object) => tool(seatChat, "hq_worker_progress", { taskId: task.id, ...input });
    const answer = await progress({ stage: "doing", progressPct: 40, note: "Read the files" });
    expect(answer.note).toContain("hq_claim_next_task");
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", progressPct: 40 });
    db.updateTask(task.id, { stage: "review" }, "owner");
    await tool(seatChat, "hq_worker_submit_evidence", { taskId: task.id, summary: "Looks good" });
    expect(db.getTask(task.id)?.stage).toBe("review");

    // One that an older version left as running stays there while the chat reports, then it gets an agent.
    db.updateTask(task.id, { stage: "doing" }, "owner");
    const sub = db.createSubtask({ taskId: task.id, title: "Read the header" });
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await tool(seatChat, "hq_worker_subtask_done", { subtaskId: sub.id, status: "done" });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await sweep();
    expect(spawned).toEqual([]);
    vi.setSystemTime(Date.now() + 4 * 60_000);
    await sweep();
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", activeThreadId: spawned[0] });
  });

  it("a late report of the stopped agent does not lift the owner's stop, nor reopen a finished task", async () => {
    const { db, rpc, task, agent, asAgent } = await working();
    await rpc("stopTaskAgent", { taskId: task.id });
    const report = async () => {
      await asAgent(agent, "hq_worker_progress", { taskId: task.id, stage: "review", progressPct: 90 });
      await asAgent(agent, "hq_worker_progress", { taskId: task.id, stage: "blocked", note: "Which file?" });
      await asAgent(agent, "hq_worker_submit_evidence", { taskId: task.id, summary: "Half of it is done" });
    };
    db.updateTask(task.id, { currentStepIndex: 2 }, "owner");
    await report();
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(db.findOpenEscalationByTask(task.id)).toBeNull();
    expect(db.listEvidenceForTask(task.id).map((e) => e.summary)).toContain("Half of it is done");

    db.updateTask(task.id, { stage: "done", progressPct: 100 }, "owner");
    await report();
    expect(db.getTask(task.id)).toMatchObject({ stage: "done", progressPct: 100 });
  });

  it("a claimed task follows the same rules", async () => {
    const { db, tool, spawned, agentOf } = await working();
    db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 1 });
    const other = db.createTask({ projectId: "proj_a", title: "Write the help page", assignedSeatId: "seat_builder" });
    const claim = () => tool(seatChat, "hq_claim_next_task", {});
    const waiting = await claim();
    expect(waiting).toMatchObject({ ok: true, claimed: { id: other.id }, agentAtWork: false });
    expect(waiting.reason).toContain("the limit is 1");
    expect(spawned).toHaveLength(1);
    db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 2 });
    expect(await claim()).toMatchObject({ claimed: { id: other.id }, agentAtWork: true });
    expect(spawned).toEqual([spawned[0], agentOf(other.id)]);
  });

  type Tool = Awaited<ReturnType<typeof working>>["tool"];
  const putOff = (tool: Tool, taskId: string, input: object) =>
    tool(manager, "hq_gm_review_task", { taskId, action: "defer_waiting", auditNote: "Not yet", ...input });

  it("putting a task off needs unfinished tasks or a time; the refusal lists what is open and changes nothing", async () => {
    const { db, tool, task, agent, live } = await working();
    const open = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const done = db.createTask({ projectId: "proj_a", title: "Choose the colours" });
    db.updateTask(done.id, { stage: "done" }, "owner");
    for (const input of [{}, { dependsOn: ["task_typo"] }, { dependsOn: [done.id] }, { dependsOn: [task.id] }]) {
      const refused = JSON.stringify(await putOff(tool, task.id, input));
      expect(refused).toContain("NOTHING_TO_WAIT_FOR");
      expect(refused).toContain(open.id);
      expect(refused).toContain("Write the help page");
      expect(refused).not.toContain("Choose the colours");
    }
    expect(live()).toEqual([agent]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", activeThreadId: agent, dependsOn: [] });
  });

  it("a phone that is not there holds no other task: the manager hears it before it puts the task off", async () => {
    const { db, tool, task, agent, live } = await working();
    const next = db.createTask({ projectId: "proj_a", title: "Switch the picture check on", dependsOn: [task.id] });
    const later = db.createTask({ projectId: "proj_a", title: "Send it to the shop", dependsOn: [next.id] });
    const input = { recheckInMinutes: 120, waitReason: "لم يظهر Pixel 8 Pro في فحص الاتصال الوحيد. يبقى تحديثه بانتظار اتصاله." };
    const refused = JSON.stringify(await putOff(tool, task.id, input));
    for (const said of ["DEVICE_HOLDS_WORK: 1 open task stands", next.id, "never stops work", "hq_replan_project_scope"]) expect(refused).toContain(said);
    expect(refused).not.toContain(later.id);
    expect(live()).toEqual([agent]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", activeThreadId: agent });

    // Alone it may wait for the phone. The tool that the manager was told of frees the others.
    await tool(manager, "hq_replan_project_scope", { projectId: "proj_a", updateTasks: [{ taskId: next.id, dependsOn: [] }], reason: "It does not need the phone" });
    expect(db.getTask(next.id)!.dependsOn).toEqual([]);
    expect(await putOff(tool, task.id, input)).toMatchObject({ ok: true, action: "defer_waiting" });
  });

  it("a manager who says once more that the others need the result is heard, and no other reason is stopped", async () => {
    const { db, tool, task } = await working();
    db.createTask({ projectId: "proj_a", title: "Switch the picture check on", dependsOn: [task.id] });
    expect(await putOff(tool, task.id, { recheckInMinutes: 60, waitReason: "The free quota is used up until noon" })).toMatchObject({ ok: true });
    await tool(manager, "hq_dispatch_task", { taskId: task.id });
    const input = { recheckInMinutes: 60, waitReason: "The round on the phone comes in an hour" };
    expect(JSON.stringify(await putOff(tool, task.id, input))).toContain("DEVICE_HOLDS_WORK");
    expect(await putOff(tool, task.id, input)).toMatchObject({ ok: true, action: "defer_waiting" });
  });

  it("no task is made for rows in a register, unless its maker says what users get from it", async () => {
    const { db, tool } = await working();
    const count = () => db.listProjectTasks("proj_a").length;
    const before = count();
    const create = (title: string, more = {}) =>
      tool(manager, "hq_create_task", { projectId: "proj_a", title, assignedSeatId: null, ...more });
    for (const title of ["تسجيل حجز تخطيط الرجوع للألعاب الـ3", "جمع إيصالَي الدومينو مرة واحدة", "Record the handover of the login work"]) {
      expect(JSON.stringify(await create(title)), title).toContain("PAPERWORK");
    }
    expect(JSON.stringify(await create("إرسال إيصال الدفع بالبريد", { productChange: "yes" }))).toContain("PAPERWORK");
    expect(count()).toBe(before);
    expect(await create("إرسال إيصال الدفع بالبريد", { productChange: "يصل العميل إيصال بالبريد بعد كل دفعة" })).toMatchObject({ ok: true });
    for (const title of ["تسجيل الدخول برقم الهاتف", "إصلاح: إيصال فارغ بعد الدفع", "صفحة سجل الطلبات", "Log in with a phone number", "Record a voice message"]) {
      expect(await create(title), title).toMatchObject({ ok: true });
    }
    expect(count()).toBe(before + 6);
  });

  it("an agent is told that the board replaces the registers of the project", async () => {
    const { db, hooks, dispatch } = await working();
    let told = "";
    hooks.onSpawn = (args) => { told = JSON.stringify(args); };
    await dispatch(db.createTask({ projectId: "proj_a", title: "Write the help page" }).id);
    expect(told).toContain("Executive Center, called Command Center before, is the record of who works on what");
  });

  it("a task that waits for the owner's word needs a question he can see", async () => {
    const { hand, db, tool, sweep, sent, task, agent, live } = await working();
    const input = { recheckInMinutes: 1440, waitReason: "بانتظار المالك ليرفع تعليق Android" };
    expect(JSON.stringify(await putOff(tool, task.id, input))).toContain("WAITS_FOR_OWNER");
    const elsewhere = db.askDecision({ projectId: null, taskId: null, prompt: "Which colour?", choices: ["Red", "Blue"] });
    expect(JSON.stringify(await putOff(tool, task.id, { ...input, ownerQuestionId: elsewhere.id }))).toContain("WAITS_FOR_OWNER");
    expect(live()).toEqual([agent]);

    const question = db.askDecision({
      projectId: "proj_a",
      taskId: null,
      prompt: "هل نكمل نسخة Android الآن؟",
      choices: ["نعم", "انتظروا"],
    });
    expect(JSON.stringify(await putOff(tool, task.id, input))).toContain(`${question.id}: هل نكمل نسخة Android الآن؟ -> NOT ANSWERED YET`);
    expect(await putOff(tool, task.id, { ...input, ownerQuestionId: question.id })).toMatchObject({ ok: true });
    // No time: looking again every day cost a whole session each and changed nothing.
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      startWait: { code: "held", questionId: question.id, retryAt: null },
    });
    // The screen gets it too: a field the board did not know was cut out of every answer, with an error in the log.
    expect(taskStartWaitSchema.parse(db.getTask(task.id)!.startWait)).toMatchObject({ questionId: question.id });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 86_400_000 });
    await sweep();
    expect(live()).toEqual([]);

    // His answer names the tasks that rested for it, and moves them even if the manager misses it.
    await hand.answerDecision({ id: question.id, choice: "نعم" });
    await vi.waitFor(() => expect(sent.map((m) => m.text).join("\n")).toContain(`put off for this answer: ${task.id}`));
    await sweep();
    expect(live()).toEqual([]);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await sweep();
    expect(live()).toHaveLength(1);
  });

  it.each(["the owner", "its manager"])("work that %s starts by hand is not put off any more, also when it first waits for other work", async (who) => {
    const { db, tool, rpc, sweep, dispatch, task, live } = await working();
    const question = db.askDecision({ projectId: "proj_a", taskId: null, prompt: "Do we need a help page?", choices: ["Yes", "No"] });
    const page = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const wait = { dependsOn: [task.id], waitReason: "بانتظار المالك", ownerQuestionId: question.id };
    expect(await putOff(tool, page.id, wait)).toMatchObject({ ok: true });
    await (who === "the owner" ? rpc("dispatchTask", { taskId: page.id }) : dispatch(page.id));
    expect(db.getTask(page.id)).toMatchObject({ stage: "backlog", startWait: { taskIds: [task.id] } });

    db.updateTask(task.id, { stage: "done" }, "owner");
    await sweep();
    expect(db.getTask(page.id)?.stage).toBe("doing");
    expect(live()).toContain(db.getTask(page.id)?.activeThreadId);
  });

  it("a step that he gives to the team, though it looks like his alone, reaches the agent of the task once", async () => {
    const { db, rpc, task, agent, sent } = await working();
    const fee = { title: "Pay the fee with your credit card", ownerKind: "human", humanOnlyReason: "payment_legal_or_owner_signoff" } as const;
    const step = db.createSubtask({ taskId: task.id, ...fee });
    await rpc("handoffSubtaskToAgent", { subtaskId: step.id });
    expect(db.getSubtask(step.id)).toMatchObject({ ownerKind: "agent", humanOnlyReason: null });
    const told = () => sent.filter((m) => m.threadId === agent).map((m) => m.text);
    expect(told()).toEqual([expect.stringContaining(`[${step.id}] ${fee.title}`)]);
    await rpc("handoffSubtaskToAgent", { subtaskId: step.id });
    expect(told()).toHaveLength(1);
  });

  it("the last step that he ticks as done lets the agent of the task go on, which hears of it once", async () => {
    const { db, rpc, sweep, task, agent, sent } = await working();
    const [key, fee] = ["Get the signing key", "Pay the fee"].map((title) =>
      db.createSubtask({ taskId: task.id, title, ownerKind: "human" }),
    );
    const own = db.createSubtask({ taskId: task.id, title: "Read the columns", ownerKind: "agent" });
    const told = () => sent.filter((m) => m.threadId === agent).map((m) => m.text);
    const tick = async (id: string, status = "done") => {
      await rpc("updateSubtask", { id, status });
      await new Promise((resolve) => setTimeout(resolve, 25));
    };
    await tick(key!.id);
    await tick(own.id);
    expect(told()).toEqual([]);
    await tick(fee!.id);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("Pay the fee");
    expect(told()[0]).toContain("Get the signing key");
    expect(told()[0]).not.toContain("Read the columns");
    await tick(fee!.id);
    await sweep();
    expect(told()).toHaveLength(1);
  });

  it("an answer to a question that stopped nothing else still names and starts the tasks that rested for it", async () => {
    // Seen live: he let five tasks go on, and their manager read it as a change of taste, without their names.
    for (const picked of ["Go on with the phones", "Finish Windows first"]) {
      const { hand, db, tool, sweep, task, live, sent } = await working();
      const question = db.askDecision({
        projectId: "proj_a",
        prompt: "Do the phones go on?",
        choices: ["Finish Windows first", "Go on with the phones"],
        recommendedChoices: ["Finish Windows first"],
        category: "scope",
        blocking: false,
        appliedChoice: "Finish Windows first",
      });
      expect(await putOff(tool, task.id, { waitReason: "Until the owner lets the phones go on", ownerQuestionId: question.id })).toMatchObject({ ok: true });
      await hand.submitDecisionAnswers({ answers: [{ id: question.id, selectedChoices: [picked] }] });
      await vi.waitFor(() => expect(sent.map((m) => m.text).join("\n")).toContain(`put off for this answer: ${task.id}`));
      expect(sent.map((m) => m.text).join("\n")).not.toContain("TASTE");
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
      await sweep();
      expect(live()).toHaveLength(1);
      vi.useRealTimers();
    }
  });

  it("tasks start after an answer that reached nobody", async () => {
    const { db, tool, sweep, task, live } = await working();
    const question = db.askDecision({ projectId: "proj_a", prompt: "Do the phones go on?", choices: ["Yes", "No"], blocking: false });
    expect(await putOff(tool, task.id, { waitReason: "Until the owner lets the phones go on", ownerQuestionId: question.id })).toMatchObject({ ok: true });
    db.answerDecision(question.id, "Yes", { selectedChoices: ["Yes"] });
    await sweep();
    expect(live()).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
    await sweep();
    expect(live()).toHaveLength(1);
  });

  it("the owner's wish to let a task rest needs no time and no second question", async () => {
    const { db, tool, sweep, task, live } = await working();
    const waits = { waitReason: "معلّقة بقرار المالك دون تذكير" };
    const ask = (prompt: string, choices: string[], answer: string) => {
      const card = db.askDecision({ projectId: "proj_a", taskId: task.id, prompt, choices });
      db.answerDecision(card.id, answer, { selectedChoices: [answer] });
      return card.id;
    };
    const goOn = ask("هل نبدأ الاختبار؟", ["نعم، ابدأ", "لا"], "نعم، ابدأ");
    expect(JSON.stringify(await putOff(tool, task.id, { ...waits, ownerQuestionId: goOn }))).toContain("ANSWERED");
    const rest = "إبقاء اختبار الصلاحيات معلّقًا بلا اتصال أو تذكير حتى أطلب استئنافه";
    const held = ask("كيف تريد متابعة عزل التقارير؟", [rest, "أسمح بمحاولة واحدة مجانية"], rest);
    expect(await putOff(tool, task.id, { ...waits, ownerQuestionId: held })).toMatchObject({ ok: true });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 9 * 86_400_000 });
    await sweep();
    expect(live()).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ startWait: { code: "held", questionId: held, retryAt: null } });
  });

  it("a task that was put off goes on by itself after the tasks it waits for, and its agent knows why it waited", async () => {
    const { db, tool, threads, sweep, task, agent, agentOf, live } = await working();
    const before = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const answer = await putOff(tool, task.id, {
      dependsOn: [before.id, "task_typo"],
      waitReason: "The help page names the columns",
    });
    expect(answer).toMatchObject({
      ok: true,
      agentAtWork: false,
      waitsFor: [before.id],
      refusedDependsOn: [{ id: "task_typo" }],
      task: { stage: "backlog", dependsOn: [before.id] },
    });
    expect(live()).toEqual([]);
    await sweep();
    expect(live()).toEqual([agentOf(before.id)]);
    db.updateTask(before.id, { stage: "done" }, "owner");
    await sweep();
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", blockedKind: "none" });
    expect(agentOf(task.id)).not.toBe(agent);
    expect(threads.get(agentOf(task.id))!.prompt).toContain("The help page names the columns");
  });

  it("a manager hears what stands still behind a question for the owner, and frees what does not need his answer", async () => {
    const { db, tool, sweep, task, live, agent } = await working();
    const store = db.createTask({ projectId: "proj_a", title: "Prepare the store package", dependsOn: [task.id] });
    const texts = db.createTask({ projectId: "proj_a", title: "Write the store texts", dependsOn: [store.id] });
    const asked = await tool(manager, "hq_ask_owner_decision", {
      projectId: "proj_a",
      taskId: task.id,
      prompt: "Can you sign in with your own account on the phone now?",
      choices: ["Yes, now", "Later"],
      choiceIntents: ["continue", "hold"],
      ownerGate: "physical_hardware_or_keys",
    });
    expect(asked).toMatchObject({ ok: true, workBehindIt: [expect.stringContaining(store.id), expect.stringContaining(texts.id)] });
    expect(asked.next).toContain("dependsOn");

    const free = (updateTasks: object[]) =>
      tool(manager, "hq_replan_project_scope", { projectId: "proj_a", reason: "The package needs no phone", updateTasks });
    // One wrong id must not free the task from the others.
    expect(await free([{ taskId: texts.id, dependsOn: ["task_typo"] }])).toMatchObject({ rejectedIds: [{ id: texts.id }] });
    expect(db.getTask(texts.id)?.dependsOn).toEqual([store.id]);
    expect(await free([{ taskId: store.id, dependsOn: [] }])).toMatchObject({ ok: true, updatedTaskIds: [store.id], rejectedIds: [] });
    expect(db.getTask(store.id)?.dependsOn).toEqual([]);
    expect(db.getTask(texts.id)?.dependsOn).toEqual([store.id]);
    await sweep();
    expect(live()).not.toEqual([agent]);
    expect(db.getTask(store.id)?.stage).toBe("doing");
  });

  it("naming what a task waits for from now on ends the not yet of its manager, but not the word of the owner", async () => {
    const { db, tool, sweep, task } = await working();
    const free = (taskId: string) =>
      tool(manager, "hq_replan_project_scope", { projectId: "proj_a", reason: "It can go on", updateTasks: [{ taskId, dependsOn: [] }] });
    await putOff(tool, task.id, { recheckInMinutes: 600, waitReason: "The store reviews the app" });
    await sweep();
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "held" } });
    expect(await free(task.id)).toMatchObject({ rejectedIds: [] });
    await sweep();
    expect(db.getTask(task.id)?.stage).toBe("doing");

    const rest = "إبقاء اختبار الصلاحيات معلّقًا بلا اتصال أو تذكير حتى أطلب استئنافه";
    const card = db.askDecision({ projectId: "proj_a", taskId: task.id, prompt: "كيف تريد متابعة الاختبار؟", choices: [rest, "تابعوا"] });
    db.answerDecision(card.id, rest, { selectedChoices: [rest] });
    expect(await putOff(tool, task.id, { waitReason: "معلّقة بقرار المالك", ownerQuestionId: card.id })).toMatchObject({ ok: true });
    expect(await free(task.id)).toMatchObject({ rejectedIds: [{ id: task.id, reason: expect.stringContaining("the owner answered") }] });
    await sweep();
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "held", questionId: card.id } });
  });

  it("a task that was put off until a time goes on then, unless its manager starts it earlier", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, tool, sweep, sent, dispatch, task } = await working();
    const from = Date.now();
    const inAnHour = { recheckInMinutes: 60, waitReason: "The store reviews the app" };
    const answer = await putOff(tool, task.id, inAnHour);
    expect(answer).toMatchObject({ ok: true, agentAtWork: false, nextTryAt: new Date(from + 60 * 60_000).toISOString() });
    expect(answer.reason).toContain("The store reviews the app");
    for (const minute of [15, 30, 45, 59]) {
      vi.setSystemTime(from + minute * 60_000);
      await sweep();
      expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "held" } });
    }
    // The manager chose this time, so nobody has to wake him because nothing runs.
    expect(sent.filter((s) => s.text.includes("DEADLOCK"))).toEqual([]);
    vi.setSystemTime(from + 60 * 60_000);
    await sweep();
    expect(db.getTask(task.id)?.stage).toBe("doing");

    await putOff(tool, task.id, inAnHour);
    expect(await dispatch(task.id)).toMatchObject({ ok: true, agentAtWork: true });
  });

  it("putting off changes nothing about what the owner stopped, what he is asked, or what is finished", async () => {
    const { db, rpc, tool, task } = await working();
    await rpc("stopTaskAgent", { taskId: task.id });
    const asked = db.createTask({ projectId: "proj_a", title: "Publish the app" });
    db.updateTask(asked.id, { stage: "blocked" }, "owner");
    db.createEscalation({ projectId: "proj_a", taskId: asked.id, level: "human", obstacleSummary: "Which store account?" });
    const done = db.createTask({ projectId: "proj_a", title: "Choose the colours" });
    db.updateTask(done.id, { stage: "done" }, "owner");
    for (const [id, why] of [
      [task.id, "OWNER_STOPPED"],
      [asked.id, "OWNER_WAS_ASKED"],
      [done.id, "TASK_DONE"],
    ] as const) {
      const before = db.getTask(id);
      expect(JSON.stringify(await putOff(tool, id, { recheckInMinutes: 30 }))).toContain(why);
      expect(db.getTask(id)).toEqual(before);
    }
    expect(db.findOpenEscalationByTask(asked.id)?.level).toBe("human");
  });

  it("a new task keeps the tasks it can wait for, names the wrong ids, and leaves time to correct them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { db, tool, sweep, task } = await working();
    const create = (input: object) => tool(manager, "hq_create_task", { projectId: "proj_a", ...input });
    expect(await create({ title: "Show the prices", dependsOn: ["task_typo", task.id] })).toMatchObject({
      ok: true,
      task: { dependsOn: [task.id] },
      refusedDependsOn: [{ id: "task_typo" }],
    });
    const corrected = await create({ title: "Sort the prices", dependsOn: ["task_typo"] });
    expect(corrected).toMatchObject({ ok: true, refusedDependsOn: [{ id: "task_typo" }] });
    const planned = await tool(manager, "hq_replan_project_scope", {
      projectId: "proj_a",
      reason: "The shop needs a printed list",
      addTasks: [{ title: "Print the prices", dependsOn: ["task_typo"] }],
    });
    const [left] = planned.addedTaskIds;
    expect(planned.refusedDependsOn).toMatchObject([{ taskId: left, id: "task_typo" }]);
    await sweep();
    expect(db.getTask(corrected.task.id)?.stage).toBe("backlog");
    expect(db.getTask(left)?.stage).toBe("backlog");

    expect(await putOff(tool, corrected.task.id, { dependsOn: [task.id] })).toMatchObject({ waitsFor: [task.id] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await sweep();
    expect(db.getTask(corrected.task.id)).toMatchObject({ stage: "backlog", startWait: { code: "waiting_tasks" } });
    expect(db.getTask(left)?.stage).toBe("doing");
  });

  it("a task that is open already is not created a second time, unless the manager insists", async () => {
    const { db, tool, task } = await working();
    db.updateTask(task.id, { ownedPaths: ["src/prices"] }, "owner");
    db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 1 });
    const create = (input: object) => tool(manager, "hq_create_task", { projectId: "proj_a", ...input });
    for (const input of [
      { title: "Import the price-list!" },
      { title: "Import the new price list", ownedPaths: ["./src/prices/"] },
    ]) {
      const refused = JSON.stringify(await create(input));
      expect(refused).toContain("DUPLICATE_TASK");
      expect(refused).toContain(task.id);
    }
    expect(db.listProjectTasks("proj_a")).toHaveLength(1);
    // Other files, or other work on the same files, is no repetition.
    expect(await create({ title: "Import the new price list" })).toMatchObject({ ok: true });
    expect(await create({ title: "Sort the prices", ownedPaths: ["src/prices"] })).toMatchObject({ ok: true });
    expect(await create({ title: "Import the price list", allowDuplicate: true })).toMatchObject({ ok: true });

    const planned = await tool(manager, "hq_replan_project_scope", {
      projectId: "proj_a",
      reason: "The shop needs a printed list",
      addTasks: [{ title: "طباعة القائمة رقم ٥" }, { title: "طباعةُ القائمة رقم 5" }, { title: "Sort the prices" }],
    });
    expect(planned.addedTaskIds).toHaveLength(1);
    expect(planned.rejectedIds.map((r: { id: string }) => r.id)).toContain(planned.addedTaskIds[0]);
    expect(planned.rejectedIds).toHaveLength(2);
  });
});

describe("tasks on hold", () => {
  const hold = (db: ExecutiveCenterDb, taskId: string, blockedReason: string) =>
    db.updateTask(taskId, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason }, "owner");

  it("one that builds on an unfinished task goes on by itself after it, and its agent hears why it was held", async () => {
    const { room, db, threads, agentOf } = setup();
    const before = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const held = db.createTask({ projectId: "proj_a", title: "Import the price list", dependsOn: [before.id] });
    hold(db, held.id, "Needs the column names");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([before.id]);
    expect(db.getTask(held.id)).toMatchObject({
      stage: "backlog",
      startWait: { code: "waiting_tasks", taskIds: [before.id] },
    });
    db.updateTask(before.id, { stage: "done" }, "owner");
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([held.id]);
    expect(threads.get(agentOf(held.id))!.prompt).toContain("Needs the column names");
  });

  it("one that waits for the owner's answer stays, whatever it builds on", async () => {
    const { room, db } = setup();
    const before = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    const held = db.createTask({ projectId: "proj_a", title: "Publish the app", dependsOn: [before.id] });
    hold(db, held.id, "The store account is missing");
    db.createEscalation({ projectId: "proj_a", taskId: held.id, level: "human", obstacleSummary: "Which store account?" });
    await kickAutoSwarmQueue(room, db, "proj_a");
    expect(db.getTask(held.id)?.stage).toBe("blocked");
  });

  it("the others stay, and their manager is reminded once an hour, also after a reload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, sent } = setup();
    const running = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    await kickAutoSwarmQueue(room, db, "proj_a");
    const start = Date.now();
    const held = db.createTask({ projectId: "proj_a", title: "Publish the price list" });
    hold(db, held.id, "The supplier has not answered");
    const reminded: number[] = [];
    for (let minute = 10; minute <= 180; minute += 10) {
      vi.setSystemTime(start + minute * 60_000);
      if (minute === 90) clearAutonomousContinuationState();
      const before = sent.length;
      await runWatchdogSweep(room, db);
      if (sent.slice(before).some((s) => s.text.includes("The supplier has not answered"))) reminded.push(minute);
    }
    expect(db.getTask(running.id)?.stage).toBe("doing");
    expect(db.getTask(held.id)?.stage).toBe("blocked");
    expect(reminded).toEqual([60, 120, 180]);
  });

  it("a project whose queue waits for a stopped task wakes its manager, who hears what waits for what", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, sent } = setup();
    const stopped = db.createTask({ projectId: "proj_a", title: "Write the help page" });
    db.createTask({ projectId: "proj_a", title: "Import the price list", dependsOn: [stopped.id] });
    await stopTaskAgent(room, db, stopped.id, { by: "gm" });
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await runWatchdogSweep(room, db);
    const wake = sent.find((s) => s.text.includes("DEADLOCK"));
    expect(wake?.text).toContain("Import the price list");
    expect(wake?.text).toContain('Waiting for "\u2068Write the help page\u2069" to finish');
  });
});
