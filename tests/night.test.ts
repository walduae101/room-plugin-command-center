// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  escalateToHuman,
  raiseWorkerObstacle,
  sweepTimedOutEscalations,
} from "../src/server/escalations";
import {
  clearAllLoopGuardState,
  handleLoopGuardIntervention,
  observeThreadEventForLoopGuard,
} from "../src/server/loop-guard";
import {
  PROJECT_GM_TOOL_NAMES,
  clearAutonomousContinuationState,
  ensureProjectGmThread,
  handleThreadEvent,
  pauseHiddenProject,
  settleRunningReviews,
  stopTaskAgent,
  triageAutonomousBlockedTasks,
} from "../src/server/orchestrator";
import { clearCostGovernorState } from "../src/server/cost-governor";
import { clearMissedTurnState } from "../src/server/missed-turns";
import { setHostCliForTests } from "../src/server/night-settings";
import { clearOvernightMissionState } from "../src/server/overnight-mission";
import { buildMorningHandoverReport } from "../src/server/morning-report";
import { askOwnerAboutGate } from "../src/server/owner-decisions";
import { requestAgentTakeoverHandoff } from "../src/server/takeover";
import { listOwnChecks, type HarnessRunResult } from "../src/server/verification-harness";
import { runWatchdogSweep } from "../src/server/watchdog";
import { letCount } from "./by-hand";
import type {
  BoardSnapshot,
  MorningHandoverReport,
  OvernightMissionState,
  ProjectProfile,
  TaskItem,
} from "../src/shared/ui-model";

/** Set by a test that decides itself when the checks of a project end, and how. */
const checks = vi.hoisted(() => ({
  run: null as null | ((cwd: string, commands: readonly string[]) => Promise<unknown>),
}));
vi.mock("../src/server/verification-harness", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server/verification-harness")>();
  return {
    ...real,
    runProjectVerificationHarness: (...args: Parameters<typeof real.runProjectVerificationHarness>) =>
      checks.run?.(args[0], args[1]) ?? real.runProjectVerificationHarness(...args),
  };
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PROJECT = "proj_night";

type ThreadRow = {
  id: string;
  seq: number;
  createdAt: number;
  threadId: string;
  type: string;
  scope: { kind: "turn"; turnId: string };
  data: Record<string, unknown>;
};
type FakeThread = ReturnType<typeof makeThreadResponse>;

/** The real server on the SDK's test host, with threads and their event log kept like the host keeps them. */
async function setupNight() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-night-"));
  const threads = new Map<string, FakeThread>();
  const log = new Map<string, ThreadRow[]>();
  const sent: Array<{ threadId: string; mode: string; text: string }> = [];
  const stopped: string[] = [];
  const spawned: Array<Record<string, unknown>> = [];
  const pushes: Array<{ kind: string; title: string; text: string }> = [];
  const outputs = new Map<string, string>();
  const errors = new Map<string, string>();
  const interactions = new Map<string, Array<Record<string, unknown>>>();
  const fail = { send: null as Error | null, get: null as Error | null, push: null as Error | null };
  const projects = [{ id: PROJECT, name: "Night", kind: "standard", createdAt: 1, updatedAt: 1, sources: [] }];
  let spawnSeq = 0;

  const host = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      hosts: { list: async () => [] },
      projects: { list: async () => projects },
      cloudroom: {
        phonePush: async (args: { kind: string; title: string; text: string }) => {
          if (fail.push) throw fail.push;
          pushes.push(args);
          return { ok: true };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          if (fail.get) throw fail.get;
          const thread = threads.get(threadId);
          if (!thread) throw new Error(`Thread not found: ${threadId}`);
          return thread;
        },
        spawn: async (args: Record<string, unknown>) => {
          spawnSeq += 1;
          spawned.push(args);
          return putThread(`thr_new_${spawnSeq}`, "active");
        },
        send: async (args: { threadId: string; mode: string; input: Array<{ text?: string }> }) => {
          if (fail.send) throw fail.send;
          sent.push({
            threadId: args.threadId,
            mode: args.mode,
            text: args.input.map((part) => part.text ?? "").join("\n"),
          });
          return { ok: true };
        },
        stop: async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          putThread(threadId, "idle");
          return { ok: true };
        },
        output: async ({ threadId }: { threadId: string }) => ({
          output: outputs.get(threadId) ?? "",
          error: errors.get(threadId) ?? null,
        }),
        interactions: {
          list: async ({ threadId }: { threadId: string }) => interactions.get(threadId) ?? [],
        },
        events: {
          list: async (args: {
            threadId: string;
            afterSeq?: string;
            order?: "asc" | "desc";
            limit?: string;
            types?: string[];
          }) => {
            const rows = (log.get(args.threadId) ?? []).filter(
              (row) =>
                row.seq > Number(args.afterSeq ?? 0) && (!args.types || args.types.includes(row.type)),
            );
            if (args.order === "desc") rows.reverse();
            return rows.slice(0, Number(args.limit ?? 100));
          },
        },
      },
    } as never,
  });

  function putThread(id: string, status: FakeThread["status"], extra: Partial<FakeThread> = {}): FakeThread {
    const thread = makeThreadResponse({
      ...(threads.get(id) ?? { id, projectId: PROJECT }),
      ...extra,
      status,
    } as Partial<FakeThread>);
    threads.set(id, thread);
    return thread;
  }

  function addEvent(threadId: string, type: string, data: Record<string, unknown>, at = Date.now()): ThreadRow {
    const rows = log.get(threadId) ?? [];
    const seq = (rows.at(-1)?.seq ?? 0) + 1;
    const scope = { kind: "turn" as const, turnId: "turn_1" };
    const row: ThreadRow = { id: `evt_${threadId}_${seq}`, seq, createdAt: at, threadId, type, scope, data };
    log.set(threadId, [...rows, row]);
    return row;
  }

  /** What the host stores while an agent works: how many tokens its chat has used in all. */
  function useTokens(threadId: string, totalTokens: number): void {
    addEvent(threadId, "thread/tokenUsage/updated", {
      tokenUsage: {
        total: { totalTokens, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        last: { totalTokens, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
        modelContextWindow: 200_000,
      },
    });
  }

  function addRow(
    threadId: string,
    item: Record<string, unknown>,
    opts: { type?: string; at?: number } = {},
  ): { item: Record<string, unknown> } {
    const withId = { id: `item_${(log.get(threadId)?.length ?? 0) + 1}`, ...item };
    addEvent(threadId, opts.type ?? "item/completed", { item: withId }, opts.at);
    return { item: withId };
  }

  /** An agent's turn ends. The plugin hears of it only when `announceEnd` is called. */
  function endTurn(threadId: string, end: { output?: string; error?: string }): void {
    putThread(threadId, end.error ? "error" : "idle");
    outputs.set(threadId, end.output ?? "");
    if (end.error) errors.set(threadId, end.error);
    addEvent(threadId, "turn/completed", { status: end.error ? "failed" : "completed" });
  }

  await plugin(host.bb);
  const night = {
    dir,
    host,
    db: new ExecutiveCenterDb(host.bb.storage.database() as never),
    threads,
    putThread,
    addRow,
    useTokens,
    endTurn,
    sent,
    stopped,
    spawned,
    pushes,
    outputs,
    interactions,
    fail,
    addProject(name: string, settings: Partial<ProjectProfile> = {}): string {
      const projectId = `proj_${name.toLowerCase()}`;
      projects.push({ id: projectId, name, kind: "standard", createdAt: 1, updatedAt: 1, sources: [] });
      night.db.syncProjects(projects as never);
      night.db.updateProjectProfile({ autonomyMode: "full_autonomous", pausedByOwner: false, ...settings, projectId });
      return projectId;
    },
    async announceEnd(threadId: string) {
      const thread = threads.get(threadId)!;
      const error = errors.get(threadId);
      await (thread.status === "error"
        ? host.harness.behavior.emitThreadEvent("thread.failed", { thread, error, errorInfo: null } as never)
        : host.harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: null } as never));
      await settle();
    },
    /** What the host tells the plugin about new rows: only the thread and the newest sequence number. */
    async announce(threadId: string) {
      await host.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: threads.get(threadId),
        sequence: log.get(threadId)?.at(-1)?.seq ?? 0,
      } as never);
      await settle();
    },
  };
  opened.push(night);
  return night;
}

type Night = Awaited<ReturnType<typeof setupNight>>;
const opened: Array<{ dir: string; host: FakePluginHost }> = [];

/** Lets detached work of the plugin run to its next real wait. */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

afterEach(async () => {
  vi.useRealTimers();
  for (const night of opened.splice(0)) {
    await night.host.harness.lifecycle.dispose();
    await rm(night.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  clearAllLoopGuardState();
  clearAutonomousContinuationState();
  clearMissedTurnState();
  clearCostGovernorState();
  clearOvernightMissionState();
  setHostCliForTests(null);
  checks.run = null;
});

/** The next look of the watchdog, `minutes` after the last one. */
async function sweep(night: Night, minutes = 1) {
  vi.setSystemTime(Date.now() + minutes * MINUTE);
  const result = await runWatchdogSweep(night.host.bb, night.db, { now: Date.now() });
  await settle();
  return result;
}

/** The agents that were started for tasks, without managers and helpers. */
function startedWorkers(night: Night) {
  return night.spawned.filter(
    (args) => (args.pluginMetadata as { boardRole?: string } | undefined)?.boardRole === "worker",
  );
}

function autonomousProject(night: Night): void {
  night.db.syncProjects([{ id: PROJECT, name: "Night", kind: "standard" }]);
  night.db.updateProjectProfile({
    projectId: PROJECT,
    autonomyMode: "full_autonomous",
    autopilotEnabled: true,
    pausedByOwner: false,
  });
}

function runningTask(night: Night, threadId: string, title = "Build the app") {
  const task = night.db.createTask({ projectId: PROJECT, title, ownerKind: "agent" });
  night.putThread(threadId, "active");
  return night.db.updateTask(task.id, { stage: "doing", activeThreadId: threadId }, "owner");
}

function command(text: string, exitCode: number) {
  return { type: "commandExecution", command: text, exitCode, status: exitCode === 0 ? "completed" : "failed" };
}

function row(item: Record<string, unknown>) {
  return { type: "item/completed", data: { item } };
}

const POWERSHELL =
  '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command ';

describe("Loop guard: what counts as a loop", () => {
  it("tells different commands apart, however long their common start is", () => {
    const cd = `cd "C:\\projects\\a-project-with-a-rather-long-folder-name\\packages\\desktop-application\\resources\\generated"; `;
    const commands = ["Test-Path out.zip", "Get-Item build.log", "npm run lint"].map(
      (inner) => `${POWERSHELL}'${cd}${inner}'`,
    );
    const start = Date.now();
    commands.forEach((text, i) => {
      expect(observeThreadEventForLoopGuard("thr_a", row(command(text, 1)), start + i * 1000)).toBeNull();
    });
  });

  it("reports the same command failing three times and names it without the shell around it", () => {
    const start = Date.now();
    const text = `${POWERSHELL}'npm run lint'`;
    observeThreadEventForLoopGuard("thr_a", row(command(text, 1)), start);
    observeThreadEventForLoopGuard("thr_a", row(command(text, 1)), start + 1000);
    const hit = observeThreadEventForLoopGuard("thr_a", row(command(text, 1)), start + 2000);
    expect(hit?.kind).toBe("repeated_command_failure");
    expect(hit?.detail).toContain("npm run lint");
    expect(hit?.detail).not.toContain("powershell");
  });

  it("reads commands of Claude's PowerShell tool, which arrive as plain tool calls", () => {
    const start = Date.now();
    const call = (text: string, status = "failed", tool = "PowerShell") =>
      row({ type: "toolCall", tool, arguments: { command: text }, status });
    const see = (threadId: string, event: ReturnType<typeof call>, i: number) =>
      observeThreadEventForLoopGuard(threadId, event, start + i * 1000);

    expect(see("thr_ps", call("npm run lint"), 0)).toBeNull();
    expect(see("thr_ps", call("npm run lint"), 1)).toBeNull();
    expect(see("thr_ps", call("npm run lint"), 2)?.detail).toContain("npm run lint");

    ["failed", "failed", "completed", "failed", "interrupted", "failed"].forEach((status, i) => {
      expect(see("thr_ps_ok", call("npm run lint", status), i)).toBeNull();
      expect(see("thr_other", call("npm run lint", "failed", "Grep"), i)).toBeNull();
    });
  });

  it("is no loop when the command passes in between or the worker changes files between its runs", () => {
    const start = Date.now();
    const results = [1, 1, 0, 1, 1].map((exitCode, i) =>
      observeThreadEventForLoopGuard("thr_pass", row(command("npm test", exitCode)), start + i * 1000),
    );
    expect(results).toEqual([null, null, null, null, null]);

    for (let i = 0; i < 4; i += 1) {
      const edit = { type: "fileChange", changes: [{ path: "src/a.ts", kind: "update", diff: `+line ${i}` }] };
      expect(observeThreadEventForLoopGuard("thr_fix", row(edit), start + i * MINUTE)).toBeNull();
      expect(
        observeThreadEventForLoopGuard("thr_fix", row(command("npm test", 1)), start + i * MINUTE + 5000),
      ).toBeNull();
    }
  });

  it("lets a worker look for a result again and again, but not for half an hour", () => {
    const wait = "sleep 58; test -f out/result.json";
    const start = Date.now();
    let hit = null;
    for (let minute = 0; minute <= 20; minute += 1) {
      hit = observeThreadEventForLoopGuard("thr_wait", row(command(wait, 1)), start + minute * MINUTE);
      expect(hit).toBeNull();
    }
    for (let minute = 21; minute <= 28; minute += 1) {
      hit = observeThreadEventForLoopGuard("thr_wait", row(command(wait, 1)), start + minute * MINUTE);
    }
    expect(hit?.kind).toBe("repeated_command_failure");
  });

  it("sees a file that goes back and forth, not a file or a plan that grows", () => {
    const start = Date.now();
    const edit = (threadId: string, file: string, diff: string | undefined, i: number) =>
      observeThreadEventForLoopGuard(
        threadId,
        row({ type: "fileChange", changes: [{ path: file, kind: "update", ...(diff ? { diff } : {}) }] }),
        start + i * 1000,
      );
    for (let i = 0; i < 6; i += 1) {
      expect(edit("thr_grow", "src/a.ts", `+step ${i}`, i)).toBeNull();
      expect(edit("thr_plan", "docs/plan.md", undefined, i)).toBeNull();
    }
    expect(edit("thr_flip", "src/a.ts", "-old\n+new", 0)).toBeNull();
    expect(edit("thr_flip", "src/a.ts", "-new\n+old", 1)).toBeNull();
    expect(edit("thr_flip", "src/a.ts", "-old\n+new", 2)).toBeNull();
    expect(edit("thr_flip", "src/a.ts", "-new\n+old", 3)?.kind).toBe("file_oscillation");
  });
});

describe("Loop guard: what it does about a loop", () => {
  const loop = (target: string, progressAt?: number) => ({
    kind: "repeated_command_failure" as const,
    target,
    detail: `Command failed 3 times with exit code 1: ${target}`,
    ...(progressAt === undefined ? {} : { progressAt }),
  });

  it("neither stops nor reports a worker when the warning could not be delivered", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const escalate = vi.fn(async () => undefined);
    night.fail.send = new Error("socket hang up");

    await handleLoopGuardIntervention(night.host.bb, night.db, task, loop("npm test"), {
      onEscalateOrRetry: escalate,
    });
    expect(night.stopped).toEqual([]);
    expect(escalate).not.toHaveBeenCalled();
    expect(night.db.getSnapshot().activity.filter((a) => a.kind === "doom_loop_caught")).toEqual([]);

    // The next look warns it, as if it were the first time.
    night.fail.send = null;
    await handleLoopGuardIntervention(night.host.bb, night.db, task, loop("npm test"), {
      onEscalateOrRetry: escalate,
    });
    expect(night.sent.map((m) => [m.threadId, m.mode])).toEqual([["thr_w1", "steer"]]);
    expect(night.stopped).toEqual([]);
  });

  it("does not add up warnings about different things", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const escalate = vi.fn(async () => undefined);
    for (const target of ["npm test", "npm run lint", "npm run build"]) {
      await handleLoopGuardIntervention(night.host.bb, night.db, task, loop(target), {
        onEscalateOrRetry: escalate,
      });
    }
    expect(night.sent).toHaveLength(3);
    expect(night.stopped).toEqual([]);
    expect(escalate).not.toHaveBeenCalled();
  });

  it("warns again after progress, stops real repetition, and writes down why", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const escalate = vi.fn(async () => undefined);
    const warn = vi.spyOn(night.host.bb.log, "warn");
    const intervene = (task: ReturnType<typeof runningTask>, progressAt?: number) =>
      handleLoopGuardIntervention(night.host.bb, night.db, task, loop("npm test", progressAt), {
        onEscalateOrRetry: escalate,
      });

    const stuck = runningTask(night, "thr_stuck", "Stuck");
    expect(await intervene(stuck, Date.now() - MINUTE)).toBe("steered");
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    expect(await intervene(stuck, Date.now() - 20 * MINUTE)).toBe("stopped");
    expect(night.stopped).toEqual(["thr_stuck"]);

    const trying = runningTask(night, "thr_trying", "Trying");
    expect(await intervene(trying)).toBe("steered");
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    expect(await intervene(trying, Date.now() - MINUTE)).toBe("steered");
    // Bounded: the third time the same command fails like this, it is over.
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    expect(await intervene(trying, Date.now() - MINUTE)).toBe("stopped");

    const caught = night.db.getSnapshot().activity.filter((a) => a.kind === "doom_loop_caught");
    expect(caught.filter((a) => a.summary.startsWith("The agent was stopped because the same command kept failing"))).toHaveLength(2);
    const reasons = warn.mock.calls.map(([line]) => String(line)).filter((line) => /^Loop guard .*stopped/.test(line));
    expect(reasons).toHaveLength(2);
    expect(reasons.some((r) => /nothing new since the warning 5m ago/.test(r))).toBe(true);
    expect(reasons.some((r) => /third warning/.test(r))).toBe(true);
  });

  it("puts the obstacle on record before it stops the worker, and the worker then waits for the answer", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    night.db.createSubtask({ taskId: task.id, title: "Still open", ownerKind: "agent" });
    const { raiseWorkerObstacle } = await import("../src/server/escalations");
    const openAtStop: boolean[] = [];
    night.host.harness.inspection.sdk.stub("threads.stop", async () => {
      openAtStop.push(Boolean(night.db.findOpenEscalationByTask(task.id)));
      return { ok: true };
    });
    const deps = {
      onEscalateOrRetry: async (taskId: string, reason: string) => {
        await raiseWorkerObstacle(night.host.bb, night.db, { taskId, summary: reason, source: "watchdog" });
      },
    };
    await handleLoopGuardIntervention(night.host.bb, night.db, task, loop("npm test"), deps);
    await handleLoopGuardIntervention(night.host.bb, night.db, task, loop("npm test"), deps);
    expect(openAtStop).toEqual([true]);

    night.sent.length = 0;
    night.outputs.set("thr_w1", "Interrupted. Should I continue?");
    await handleThreadEvent(night.host.bb, night.db, "idle", "thr_w1");
    expect(night.sent.filter((m) => m.threadId === "thr_w1")).toEqual([]);
    expect(night.spawned.filter((s) => JSON.stringify(s).includes(task.id))).toEqual([]);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 0 });
  });
});

describe("Loop guard: what it looks at", () => {
  it("does not replay the history of a thread after a reload", async () => {
    const night = await setupNight();
    autonomousProject(night);
    runningTask(night, "thr_w1");
    for (let i = 3; i > 0; i -= 1) {
      night.addRow("thr_w1", command("npm test", 1), { at: Date.now() - i * 2 * HOUR });
    }
    night.addRow("thr_w1", command("git status", 0));
    await night.announce("thr_w1");
    expect(night.sent).toEqual([]);

    // The same three failures from now on are a loop.
    for (let i = 0; i < 3; i += 1) night.addRow("thr_w1", command("npm test", 1));
    await night.announce("thr_w1");
    await vi.waitFor(() => expect(night.sent.map((m) => m.mode)).toEqual(["steer"]), { timeout: 5000 });
  });

  it("leaves a worker alone while a long command runs, and warns one that really hangs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const quiet = async (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      await runWatchdogSweep(night.host.bb, night.db, { now: Date.now() });
    };
    await quiet(0);
    const build = night.addRow("thr_w1", { ...command("npm run build", 0), id: "build", status: "pending" }, {
      type: "item/started",
    });
    night.db.touchTaskHeartbeat(task.id, Date.now());
    for (let i = 0; i < 12; i += 1) await quiet(1);
    expect(night.sent.filter((m) => m.threadId === "thr_w1")).toEqual([]);
    expect(night.stopped).toEqual([]);

    // The build ends, then nothing happens at all.
    night.addRow("thr_w1", { ...build.item, status: "completed" });
    night.db.touchTaskHeartbeat(task.id, Date.now());
    for (let i = 0; i < 6; i += 1) await quiet(1);
    expect(night.sent.filter((m) => m.threadId === "thr_w1").map((m) => m.mode)).toEqual(["steer"]);
    expect(night.stopped).toEqual([]);
    for (let i = 0; i < 6; i += 1) await quiet(1);
    expect(night.stopped).toEqual(["thr_w1"]);
    expect(night.db.findOpenEscalationByTask(task.id)).not.toBeNull();
  });

  it("assumes nothing when the host does not answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    runningTask(night, "thr_w1");
    await runWatchdogSweep(night.host.bb, night.db, { now: Date.now() });
    night.fail.get = new Error("connect ECONNREFUSED");
    for (let i = 0; i < 12; i += 1) {
      vi.setSystemTime(Date.now() + MINUTE);
      await runWatchdogSweep(night.host.bb, night.db, { now: Date.now() });
    }
    expect(night.sent.filter((m) => m.threadId === "thr_w1")).toEqual([]);
    expect(night.stopped).toEqual([]);
  });
});

describe("The end of a turn that the plugin did not hear or could not handle", () => {
  it("is handled once: the next step starts, and the finished one is not repeated", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_plan");
    night.endTurn("thr_plan", { output: "The plan: three small steps." });

    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(0);

    const { recoveredTasks } = await sweep(night, 2);
    expect(recoveredTasks).toEqual([task.id]);
    await vi.waitFor(() => expect(startedWorkers(night)).toHaveLength(1));
    expect(night.db.getTask(task.id)).toMatchObject({
      stage: "doing",
      currentStepIndex: 1,
      autoRevisionCount: 0,
    });

    await sweep(night, 1);
    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(1);
  });

  it("is handled again when the first handling failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_plan");
    night.endTurn("thr_plan", { output: "The plan: three small steps." });
    const find = vi.spyOn(ExecutiveCenterDb.prototype, "findTaskByThreadId").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await night.announceEnd("thr_plan");
    find.mockRestore();
    expect(night.db.getTask(task.id)?.currentStepIndex).toBe(0);

    await sweep(night, 3);
    await vi.waitFor(() => expect(night.db.getTask(task.id)?.currentStepIndex).toBe(1));
    expect(startedWorkers(night)).toHaveLength(1);
  });

  it("carries the reason of a turn that failed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    night.endTurn("thr_w1", { error: "The disk is full: ENOSPC" });

    await sweep(night, 3);
    await vi.waitFor(() =>
      expect(
        night.db.findOpenEscalationByTask(task.id)?.rawDetails ?? JSON.stringify(startedWorkers(night)),
      ).toContain("ENOSPC"),
    );
  });

  it("is left alone while its worker waits for an answer, also after a reload", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    await raiseWorkerObstacle(night.host.bb, night.db, {
      taskId: task.id,
      summary: "The build tool is missing.",
      source: "worker_help",
    });
    night.endTurn("thr_w1", { output: "I wait for the answer." });
    await night.announceEnd("thr_w1");
    clearMissedTurnState();

    await sweep(night, 3);
    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(0);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 0, activeThreadId: "thr_w1" });
  });

  it("is not assumed when Cloudroom does not answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    night.fail.get = new Error("HTTP 503: the server is busy");
    for (let i = 0; i < 20; i += 1) await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(0);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "doing", autoRevisionCount: 0, activeThreadId: "thr_w1" });
  });

  it("goes on with a new agent when the chat is no longer there", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    night.threads.delete("thr_w1");
    await sweep(night, 3);
    expect(startedWorkers(night)).toHaveLength(1);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: 0 });
  });

  it("ends a contest between two agents, and no third one starts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_old");
    night.putThread("thr_old", "idle");
    const candidate = (index: number) => ({
      index,
      threadId: `thr_c${index}`,
      environmentId: null,
      modelLabel: "auto",
      status: "running" as const,
      receiptPassed: null,
      diffLines: 0,
      summary: "",
    });
    night.db.updateTask(
      task.id,
      {
        tournamentState: {
          active: true,
          triggeredAt: Date.now(),
          winnerIndex: null,
          candidates: [candidate(0), candidate(1)],
        },
      },
      "owner",
    );
    for (const id of ["thr_c0", "thr_c1"]) night.endTurn(id, { output: "Done." });

    await sweep(night, 3);
    await vi.waitFor(() => expect(night.db.getTask(task.id)?.tournamentState?.active).toBe(false));
    expect(startedWorkers(night)).toHaveLength(0);
  });
});

describe("A task whose automatic repairs did not work", () => {
  /** Four repairs have failed, and nobody works on it or answers any more. */
  async function repairsFailed(night: Night, task: TaskItem, repairs = 4) {
    const esc = night.db.createEscalation({
      projectId: PROJECT,
      taskId: task.id,
      level: "executive_gm",
      obstacleSummary: "Unit test failed: expected 2, received 3",
    });
    for (let n = 1; n <= repairs; n += 1) {
      night.db.appendEscalationAttempt(esc.id, {
        level: "executive_gm",
        summary: `Repair ${n}`,
        action: `self_heal:${n}`,
      });
    }
    night.putThread(night.db.getTask(task.id)!.activeThreadId!, "idle");
    vi.setSystemTime(Date.now() + 16 * MINUTE);
    await sweepTimedOutEscalations(night.host.bb, night.db, Date.now());
    await settle();
    return esc;
  }

  async function setAside(night: Night, title = "Fix the parser") {
    const task = runningTask(night, `thr_${title}`, title);
    const esc = await repairsFailed(night, task);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "morning_quarantine" });
    night.sent.length = 0;
    night.spawned.length = 0;
    return { task, esc };
  }

  it("is tried once a day, and goes straight back when that fails too", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const { task } = await setAside(night);
    await triageAutonomousBlockedTasks(night.host.bb, night.db);
    await sweep(night, 23 * 60);
    expect(night.db.getTask(task.id)?.blockedKind).toBe("morning_quarantine");
    expect(startedWorkers(night)).toHaveLength(0);

    await sweep(night, 61);
    expect(startedWorkers(night)).toHaveLength(1);
    expect(String(startedWorkers(night)[0]!.prompt)).toContain("expected 2, received 3");
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "doing", autoRevisionCount: 0 });

    const second = await repairsFailed(night, task, 0);
    expect(night.db.getEscalation(second.id)?.attempts.map((a) => a.action)).toEqual(["self_heal_parked"]);
    await sweep(night, 60);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "morning_quarantine" });
    expect(startedWorkers(night)).toHaveLength(1);
  });

  it.each<[string, (night: Night, task: TaskItem) => void]>([
    [
      "a task it builds on is finished",
      (night, task) => {
        const base = night.db.createTask({ projectId: PROJECT, title: "Fix the lexer" });
        night.db.setTaskDependencies(task.id, [base.id]);
        night.db.updateTask(base.id, { stage: "done" }, "owner");
      },
    ],
    [
      "a task that changed the same files is finished",
      (night, task) => {
        const other = night.db.createTask({ projectId: PROJECT, title: "Tidy up", ownedPaths: ["src/parser.ts"] });
        night.db.updateTask(task.id, { ownedPaths: ["src/parser.ts"] }, "owner");
        night.db.updateTask(other.id, { stage: "done" }, "owner");
      },
    ],
    [
      "the owner answers",
      (night, task) =>
        void night.db.recordOwnerDirective({
          projectId: PROJECT,
          taskId: task.id,
          sourceKind: "decision",
          actionKind: "decision_answer",
          summary: "Use the old format",
        }),
    ],
    ["a model can be used again", (night) => void night.db.clearExpiredProviderBlocks(Date.now() + HOUR)],
  ])("gets one new attempt when %s", async (_why, change) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    night.db.recordProviderCooldown({ providerId: "codex", defaultCooldownMs: 50 * MINUTE, reason: "429" });
    const { task } = await setAside(night);
    const unrelated = night.db.createTask({ projectId: PROJECT, title: "Write the imprint" });
    vi.setSystemTime(Date.now() + MINUTE);
    night.db.updateTask(unrelated.id, { stage: "done" }, "owner");
    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(0);

    change(night, task);
    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(1);
    await repairsFailed(night, task, 0);
    await sweep(night, 1);
    expect(startedWorkers(night)).toHaveLength(1);
  });

  it("is reported to the project manager once, with what was tried and what research found", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const { task, esc } = await setAside(night);
    const reports = () => night.sent.filter((m) => m.text.includes("[TASK SET ASIDE]"));
    await sweep(night, 1);
    expect(reports()).toHaveLength(0);
    night.db.updateEscalation(esc.id, {
      researchStatus: "ready",
      researchSolutions: [1, 2, 3].map((rank) => ({
        rank: rank as 1 | 2 | 3,
        title: `Option ${rank}`,
        plainSummary: "Rewrite the parser",
        pros: "",
        cons: "",
        effort: "",
        risk: "low" as const,
        confidence: 80,
        executionPlan: "",
        recommended: rank === 1,
      })),
    });
    for (let i = 0; i < 4; i += 1) await sweep(night, 5);
    expect(reports()).toHaveLength(1);
    const { text, threadId } = reports()[0]!;
    expect(threadId).toBe(night.db.getProject(PROJECT)?.gmThreadId);
    for (const part of [task.id, "Repair 1", "Repair 4", "Option 3", "expected 2, received 3"]) {
      expect(text).toContain(part);
    }
    const tools = text.match(/\bhq_[a-z_]+\b/g) ?? [];
    expect(tools.filter((name) => !(PROJECT_GM_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);
  });

  it("stays where it is while the project is paused or when the owner stopped it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const night = await setupNight();
    autonomousProject(night);
    const { task } = await setAside(night);
    night.db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: true });
    await sweep(night, 25 * 60);
    expect(startedWorkers(night)).toHaveLength(0);
    night.db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: false });
    await stopTaskAgent(night.host.bb, night.db, task.id, { by: "owner" });
    await sweep(night, 25 * 60);
    expect(startedWorkers(night)).toHaveLength(0);
    expect(night.db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
  });
});

describe("The daily budget", () => {
  const DAY = 24 * HOUR;

  /** A project at noon that may use 1000 tokens a day, with two workers and its manager's chat. */
  async function budgetNight() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 28, 12));
    const night = await setupNight();
    autonomousProject(night);
    night.db.updateProjectProfile({
      projectId: PROJECT,
      budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true },
    });
    const { threadId: gm } = await ensureProjectGmThread(night.host.bb, night.db, PROJECT);
    night.putThread(gm, "idle");
    const first = runningTask(night, "thr_w1", "Build the app");
    const second = runningTask(night, "thr_w2", "Write the imprint");
    return { night, first, second, gm };
  }

  const project = (night: Night) => night.db.getProject(PROJECT)!;
  const summaries = (night: Night) => night.db.getSnapshot().activity.map((a) => a.summary).join("\n");
  const setBudget = (night: Night, budgetPolicy: Record<string, unknown>) =>
    night.host.harness.behavior.callRpc("updateProjectBudgetPolicy", { projectId: PROJECT, budgetPolicy });

  it("stops all workers when a manager's chat uses it up, and lets them go on by itself on a new day", async () => {
    const { night, first, second, gm } = await budgetNight();
    night.useTokens(gm, 1200);
    await sweep(night);
    expect(project(night)).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    expect(night.stopped).toEqual(expect.arrayContaining(["thr_w1", "thr_w2"]));
    for (const task of [first, second]) {
      expect(night.db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "paused" } });
      expect(night.db.getTask(task.id)?.startWait?.en).toContain("budget");
    }
    // It is not the owner's pause, and nobody is told that it is.
    expect(night.db.listOwnerDirectives({ projectId: PROJECT })).toEqual([]);
    expect(summaries(night)).not.toContain("Owner paused");
    expect(night.sent.filter((m) => m.text.includes("pause"))).toEqual([]);
    const { snapshot } = (await night.host.harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { projects: Array<{ projectId: string; pauseReason?: string }> };
    };
    expect(snapshot.projects.find((p) => p.projectId === PROJECT)?.pauseReason).toBe("budget");

    await sweep(night, 60);
    expect(project(night).pausedByOwner).toBe(true);
    vi.setSystemTime(Date.now() + DAY);
    await sweep(night);
    expect(project(night).pausedByOwner).toBe(false);
    expect(startedWorkers(night)).toHaveLength(2);
  });

  it("stops at the next check when it is used up already, also when nothing more is spent", async () => {
    const { night, first } = await budgetNight();
    night.db.upsertThreadTokenUsage({ projectId: PROJECT, threadId: "thr_past", totalTokens: 1200, inputTokens: 1200, updatedAt: Date.now() });
    await sweep(night, 0);
    expect(project(night)).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    expect(night.stopped).toEqual(expect.arrayContaining(["thr_w1", "thr_w2"]));
    expect(startedWorkers(night)).toEqual([]);
    expect(night.db.getTask(first.id)).toMatchObject({ stage: "backlog", startWait: { code: "paused" } });
    expect(summaries(night)).toContain("Today's budget is used up (120%), so the project was paused automatically.");
    await sweep(night);
    const told = night.host.harness.inspection.realtimeSignals.filter(
      (s) => s.channel === "owner-attention" && JSON.stringify(s.payload).includes("budget is used up"),
    );
    expect(told).toHaveLength(1);
  });

  it("moves the task on whose own turn used it up, and starts nothing new", async () => {
    const { night, first, second } = await budgetNight();
    night.useTokens("thr_w1", 1200);
    night.endTurn("thr_w1", { output: "The plan is ready." });
    await night.announceEnd("thr_w1");
    expect(project(night).pauseReason).toBe("budget");
    expect(night.stopped).toContain("thr_w2");
    expect(startedWorkers(night)).toHaveLength(0);

    vi.setSystemTime(Date.now() + DAY);
    await sweep(night);
    expect(night.db.getTask(first.id)).toMatchObject({ stage: "doing", currentStepIndex: 1 });
    expect(night.db.getTask(second.id)).toMatchObject({ stage: "doing", currentStepIndex: 0 });
  });

  it("does not hand finished work to the owner because of it", async () => {
    const { night, first } = await budgetNight();
    night.db.updateTask(first.id, { currentStepIndex: 2 }, "owner");
    night.useTokens("thr_w1", 1200);
    night.endTurn("thr_w1", { output: "All checks passed." });
    await night.announceEnd("thr_w1");
    expect(project(night).pauseReason).toBe("budget");
    expect(night.db.getTask(first.id)).toMatchObject({ stage: "review", reviewLane: "gm_review" });
    const asked = night.host.harness.inspection.realtimeSignals.filter(
      (s) => s.channel === "owner-attention" && (s.payload as { kind?: string }).kind === "approval",
    );
    expect(asked).toEqual([]);

    Object.assign(night.host.bb, {
      experimental_aiServices: {
        complete: async () => ({ verdict: "pass", confidence: 0.95, summary: "All checks passed.", gaps: [] }),
      },
    });
    vi.setSystemTime(Date.now() + DAY);
    await sweep(night);
    await settleRunningReviews();
    expect(night.db.getTask(first.id)?.criticVerdict).not.toBe("none");
  });

  it.each([
    ["raised", { dailyTokenLimit: 5000 }],
    ["removed", { dailyTokenLimit: null }],
    ["no longer a stop", { hardPauseOnCap: false }],
  ])("lets the project go on when the limit is %s", async (_what, change) => {
    const { night, gm } = await budgetNight();
    night.useTokens(gm, 1200);
    await sweep(night);
    await setBudget(night, { dailyTokenLimit: 1100 });
    expect(project(night).pausedByOwner).toBe(true);
    await setBudget(night, change);
    expect(project(night).pausedByOwner).toBe(false);
    await sweep(night);
    expect(startedWorkers(night)).toHaveLength(2);
  });

  it("never lifts a pause of the owner or of a hidden project", async () => {
    const { night, gm } = await budgetNight();
    const pause = (paused: boolean) =>
      night.host.harness.behavior.callRpc("pauseOrResumeProject", { projectId: PROJECT, paused, stopActive: false });
    night.useTokens(gm, 1200);
    await sweep(night);
    await pause(true);
    vi.setSystemTime(Date.now() + DAY);
    await sweep(night);
    await setBudget(night, { dailyTokenLimit: null });
    expect(project(night)).toMatchObject({ pausedByOwner: true, pauseReason: "owner" });

    await setBudget(night, { dailyTokenLimit: 1000 });
    await pause(false);
    night.useTokens(gm, 2400);
    await sweep(night, 6);
    expect(project(night).pauseReason).toBe("budget");
    await pauseHiddenProject(night.host.bb, night.db, PROJECT);
    vi.setSystemTime(Date.now() + DAY);
    await sweep(night);
    expect(project(night)).toMatchObject({ pausedByOwner: true, pauseReason: "hidden" });
  });

  it("follows the owner who resumes the project in spite of it, for the rest of that day", async () => {
    const { night, gm } = await budgetNight();
    night.useTokens(gm, 1200);
    await sweep(night);
    await night.host.harness.behavior.callRpc("pauseOrResumeProject", {
      projectId: PROJECT,
      paused: false,
      stopActive: false,
    });
    await settle();
    const worker = `thr_new_${night.spawned.length}`;
    night.useTokens(gm, 1500);
    night.useTokens(worker, 500);
    night.endTurn(worker, { output: "The plan is ready." });
    await night.announceEnd(worker);
    await sweep(night, 6);
    expect(project(night).pausedByOwner).toBe(false);

    vi.setSystemTime(Date.now() + DAY);
    night.useTokens(gm, 2700);
    await sweep(night);
    expect(project(night)).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
  });
});

describe("Quiet hours", () => {
  /** A quarter to midnight in a supervised project, and the owner's phone is silent from 23:00 to 07:00. */
  async function quietNight() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 28, 23, 45));
    const night = await setupNight();
    night.db.syncProjects([{ id: PROJECT, name: "Night", kind: "standard" }]);
    night.db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "supervised" });
    night.db.setPhonePushSettings({ quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 });
    return night;
  }

  const askToSignIn = (night: Night, task: TaskItem) =>
    requestAgentTakeoverHandoff(night.host.bb, night.db, {
      taskId: task.id,
      kind: "browser_auth",
      summary: "Sign in to the app store",
    });
  const askOwner = (night: Night, task: TaskItem) =>
    escalateToHuman(night.host.bb, night.db, {
      escalationId: night.db.createEscalation({
        projectId: PROJECT,
        taskId: task.id,
        level: "executive_gm",
        obstacleSummary: "Payment needed",
      }).id,
      plainSummary: "The plan of the hosting has to be paid.",
      whyHumanNeeded: "Only the owner may spend money.",
      choices: ["Pay", "Do not pay"],
    });
  /** Cloudroom asks for a permission in the chat of a worker, as it does for a risky command. */
  async function askPermission(night: Night, threadId: string) {
    const row = {
      id: `int_${threadId}`,
      status: "pending",
      createdAt: Date.now(),
      payload: { kind: "approval", subject: { kind: "command", command: "npm publish" } },
    };
    night.interactions.set(threadId, [row]);
    await night.host.harness.behavior.emitThreadEvent("interaction.pending", {
      thread: night.threads.get(threadId),
      interaction: row,
    } as never);
    await settle();
  }

  it("hold what needs the owner and tell him once when they end, without what was settled meanwhile", async () => {
    const night = await quietNight();
    const signIn = runningTask(night, "thr_sign", "Publish the app");
    const paid = runningTask(night, "thr_pay", "Rent the server");
    const gone = runningTask(night, "thr_gone", "Write the imprint");
    const stopped = runningTask(night, "thr_stopped", "Send the letter");
    runningTask(night, "thr_ok", "Release the package");
    runningTask(night, "thr_cmd", "Clean the registry");
    await askToSignIn(night, signIn);
    await askOwner(night, paid);
    await askToSignIn(night, gone);
    await askToSignIn(night, stopped);
    await askPermission(night, "thr_ok");
    await askPermission(night, "thr_cmd");
    await settle();
    expect(night.pushes).toEqual([]);

    night.db.closeOpenTakeovers(gone.id);
    night.db.updateTask(stopped.id, { stage: "blocked", blockedKind: "owner_hold" }, "owner");
    night.interactions.set("thr_ok", []);
    await sweep(night, 5 * 60);
    expect(night.pushes).toEqual([]);

    vi.setSystemTime(new Date(2026, 11, 29, 6, 59));
    await sweep(night, 1);
    expect(night.pushes).toHaveLength(1);
    const [push] = night.pushes;
    expect(push!.title).toBe("Waiting for you: 3");
    expect(push!.text).toContain("Sign in to the app store");
    expect(push!.text).toContain("Rent the server");
    expect(push!.text).toContain("npm publish");
    expect(push!.text.split("\n")).toHaveLength(3);

    await sweep(night);
    await sweep(night, 60);
    expect(night.pushes).toHaveLength(1);
  });

  /** Something only the owner may decide, asked outside of any chat. */
  const askToSpend = (night: Night, prompt: string) =>
    askOwnerAboutGate(night.host.bb, night.db, { gate: "financial_spend", projectId: PROJECT, prompt, choices: ["Yes", "No"] });

  it("hold a decision that only the owner may take, until he has answered it", async () => {
    const night = await quietNight();
    night.db.setGmThreadId("thr_gm");
    const answered = askToSpend(night, "Buy the domain?");
    askToSpend(night, "Rent a second server?");
    await settle();
    expect(night.pushes).toEqual([]);

    night.db.answerDecision(answered.id, "No");
    vi.setSystemTime(new Date(2026, 11, 29, 7));
    await sweep(night, 0);
    expect(night.pushes).toMatchObject([{ title: "Night", text: "Rent a second server?" }]);
  });

  it("are over: questions right after another one follow together, and the same one does not ring twice", async () => {
    const night = await quietNight();
    vi.setSystemTime(new Date(2026, 11, 29, 14));
    night.db.setGmThreadId("thr_gm");
    const task = runningTask(night, "thr_sign", "Publish the app");
    await askToSignIn(night, task);
    await askToSignIn(night, task);
    askToSpend(night, "Buy the domain?");
    await settle();
    askToSpend(night, "Rent a second server?");
    askToSpend(night, "Pay for the fonts?");
    await settle();
    expect(night.pushes).toMatchObject([{ thread: "thr_sign" }, { thread: "thr_gm", text: "Buy the domain?" }]);

    await sweep(night);
    expect(night.pushes).toHaveLength(3);
    // The number is the one of the board: he has seen the first two.
    expect(night.pushes[2]).toMatchObject({
      title: "Waiting for you: 4",
      text: "Night: Rent a second server?\nNight: Pay for the fonts?\n+2",
    });
    await sweep(night);
    expect(night.pushes).toHaveLength(3);
  });

  it("keep the words of an alert that is the only one left, in the language of the board", async () => {
    const night = await quietNight();
    night.db.setLocale("ar");
    const task = runningTask(night, "thr_sign", "Publish the app");
    await askToSignIn(night, task);
    await askToSignIn(night, task);
    vi.setSystemTime(new Date(2026, 11, 29, 7, 30));
    await sweep(night, 0);
    expect(night.pushes).toMatchObject([
      { title: "خطوة لا يكملها غيرك في \u2068Night\u2069", text: "Sign in to the app store", thread: "thr_sign" },
    ]);

    vi.setSystemTime(new Date(2026, 11, 29, 23, 30));
    await askToSignIn(night, task);
    await askOwner(night, runningTask(night, "thr_pay", "Rent the server"));
    vi.setSystemTime(new Date(2026, 11, 30, 8));
    await sweep(night, 0);
    expect(night.pushes).toHaveLength(2);
    expect(night.pushes[1]!.title).toBe("أمور تنتظرك: 2");
  });

  it("forget nothing while the phone cannot be reached", async () => {
    const night = await quietNight();
    await askToSignIn(night, runningTask(night, "thr_sign", "Publish the app"));
    vi.setSystemTime(new Date(2026, 11, 29, 7));
    night.fail.push = new Error("503 no connection");
    await sweep(night, 0);
    night.fail.push = null;
    await sweep(night, 11);
    expect(night.pushes).toHaveLength(1);
    await sweep(night, 11);
    expect(night.pushes).toHaveLength(1);

    // By day it is the same.
    night.fail.push = new Error("503 no connection");
    await askToSignIn(night, runningTask(night, "thr_store", "Update the store page"));
    night.fail.push = null;
    await sweep(night);
    expect(night.pushes).toHaveLength(1);
    await sweep(night, 11);
    expect(night.pushes).toMatchObject([{}, { thread: "thr_store" }]);
  });

  it("hold the stop for the daily budget as long as it lasts, and mute the warning before it", async () => {
    const night = await quietNight();
    night.db.updateProjectProfile({
      projectId: PROJECT,
      budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true },
    });
    const spend = async (threadId: string, tokens: number) => {
      runningTask(night, threadId, `Work of ${threadId}`);
      night.useTokens(threadId, tokens);
      night.endTurn(threadId, { output: "Done." });
      await night.announceEnd(threadId);
    };
    // The day of the counter begins at midnight UTC, so the stop has to come after that to last until the morning.
    vi.setSystemTime(new Date(2026, 11, 29, 6));
    await spend("thr_a", 850);
    await spend("thr_b", 300);
    expect(night.db.getProject(PROJECT)?.pauseReason).toBe("budget");
    expect(night.pushes).toEqual([]);
    vi.setSystemTime(new Date(2026, 11, 29, 7));
    await sweep(night, 0);
    expect(night.pushes).toHaveLength(1);
    expect(night.pushes[0]!.title).toBe("\u2068Night\u2069 paused: today's budget is used up");
    expect(night.pushes[0]!.text).toBe("Work goes on with a new day or when you raise the limit.");
  });
});

describe("A rejected tool call", () => {
  it("names the fields that are wrong and what they should be, but not their values", async () => {
    const night = await setupNight();
    const reply = await night.host.harness.behavior.callAgentTool("hq_worker_progress", {
      taskId: "task_1",
      progressPct: 250,
      stage: "almost",
      remark: "token sk-123",
    });
    const text = JSON.stringify(reply);
    expect(reply).toMatchObject({ isError: true });
    expect(text).toMatch(/progressPct.*95/);
    expect(text).toMatch(/stage.*doing.*blocked.*review/);
    expect(text).toContain("remark");
    expect(text).not.toMatch(/250|almost|sk-123/);
  });

  it("is never answered without a field name, whatever the tool", async () => {
    const night = await setupNight();
    const bare: string[] = [];
    for (const tool of night.host.harness.inspection.registrations.agentTools) {
      const reply = await night.host.harness.behavior.callAgentTool(tool.name, { noSuchField: 1 });
      const text = typeof reply === "string" ? reply : JSON.stringify(reply);
      if (/invalid parameters/i.test(text) && !text.includes("noSuchField")) bare.push(tool.name);
    }
    expect(bare).toEqual([]);
  });
});

describe("A question to the managers", () => {
  async function ask(night: Night, taskId: string) {
    const esc = await raiseWorkerObstacle(night.host.bb, night.db, {
      taskId,
      summary: "The build tool is missing.",
      source: "worker_help",
    });
    await settle();
    night.sent.length = 0;
    night.spawned.length = 0;
    return esc;
  }
  const sweepAfter = (night: Night, minutes: number) =>
    sweepTimedOutEscalations(night.host.bb, night.db, Date.now() + minutes * MINUTE);

  it("ends with its task: finished, handed in, put aside or deleted", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const ends: Record<string, (taskId: string) => void> = {
      finished: (id) => night.db.updateTask(id, { stage: "done" }, "owner"),
      "handed in": (id) => night.db.updateTask(id, { stage: "review" }, "owner"),
      "next step": (id) => night.db.updateTask(id, { currentStepIndex: 1 }, "owner"),
      "stopped by the owner": (id) =>
        night.db.updateTask(id, { stage: "blocked", blockedKind: "owner_hold" }, "owner"),
      "waits for another task": (id) =>
        night.db.updateTask(id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "gm"),
      deleted: (id) => night.db.deleteTask(id),
    };
    const levels: Record<string, string | undefined> = {};
    let n = 0;
    for (const [how, end] of Object.entries(ends)) {
      n += 1;
      const task = runningTask(night, `thr_w${n}`, `Task ${n}`);
      const esc = await ask(night, task.id);
      end(task.id);
      levels[how] = night.db.getEscalation(esc.id)?.level;
    }
    expect(levels).toEqual(Object.fromEntries(Object.keys(ends).map((how) => [how, "resolved"])));

    await sweepAfter(night, 30);
    await settle();
    expect(night.sent).toEqual([]);
    expect(night.spawned).toEqual([]);
  });

  it("stays with the owner while the task is only put aside, and ends for him when it is finished", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const esc = await ask(night, task.id);
    await escalateToHuman(night.host.bb, night.db, {
      escalationId: esc.id,
      plainSummary: "Sign in to the store.",
      whyHumanNeeded: "Only you have the password.",
    });
    night.db.updateTask(task.id, { stage: "blocked", blockedKind: "owner_hold" }, "owner");
    await sweepAfter(night, 1);
    expect(night.db.getEscalation(esc.id)?.level).toBe("human");
    night.db.updateTask(task.id, { stage: "done" }, "owner");
    expect(night.db.getEscalation(esc.id)?.level).toBe("resolved");
  });

  it("from before an update is closed too when its task is finished or parked", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const open = ["done", "blocked"].map((stage, i) => {
      const task = runningTask(night, `thr_w${i}`, `Duplicate ${i}`);
      const esc = night.db.createEscalation({
        projectId: PROJECT,
        taskId: task.id,
        obstacleSummary: "Blocked task needs recovery",
      });
      // As an older version left it: the task changed, the question stayed open.
      night.host.bb.storage
        .database()
        .prepare("UPDATE tasks SET stage = ?, blocked_kind = ? WHERE id = ?")
        .run(stage, stage === "blocked" ? "gm_dependency_hold" : "none", task.id);
      return { task, esc };
    });
    await sweepAfter(night, 30);
    await settle();
    expect(open.map(({ esc }) => night.db.getEscalation(esc.id)?.level)).toEqual(["resolved", "resolved"]);
    expect(open.map(({ task }) => night.db.getTask(task.id)?.stage)).toEqual(["done", "blocked"]);
    expect(night.sent).toEqual([]);
    expect(night.spawned).toEqual([]);
  });

  it("does not start a finished or parked task again, neither when asked nor when answered late", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const parked = runningTask(night, "thr_w1");
    const esc = await ask(night, parked.id);
    night.db.updateTask(parked.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "gm");

    const finished = runningTask(night, "thr_w2");
    const old = await ask(night, finished.id);
    night.db.updateTask(finished.id, { stage: "done" }, "owner");

    night.db.setExecutiveOpsThreadId("thr_exec");
    const answer = async (escalationId: string) =>
      JSON.stringify(
        await night.host.harness.behavior.callAgentTool(
          "hq_resolve_escalation",
          {
            escalationId,
            resolutionSummary: "Install it",
            workerGuidance: "Install the tool and go on.",
            action: "redispatch",
          },
          { threadId: "thr_exec" },
        ),
      );
    expect(await answer(old.id)).toMatch(/isError.*closed/);
    // The next agent of the parked task still gets the answer.
    expect(await answer(esc.id)).toContain("nothing was started");
    expect(night.db.getTaskStartState(parked.id).feedback.map((f) => f.text)).toEqual([
      expect.stringContaining("Install the tool and go on."),
    ]);
    expect(await answer(esc.id)).toMatch(/isError.*closed/);

    expect((await ask(night, parked.id)).level).toBe("resolved");
    expect((await ask(night, finished.id)).level).toBe("resolved");

    await settle();
    expect(night.db.getTask(parked.id)).toMatchObject({ stage: "blocked", blockedKind: "gm_dependency_hold" });
    expect(night.db.getTask(finished.id)?.stage).toBe("done");
    expect(night.sent).toEqual([]);
    expect(night.spawned).toEqual([]);
  });

  it("that only ended is not taken for the reason of a hold", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    await ask(night, task.id);
    night.db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "gm");
    await triageAutonomousBlockedTasks(night.host.bb, night.db);
    expect(night.db.getTask(task.id)?.blockedReason).toBe("The manager put it off until what it waits for is there.");
  });

  it("does not wait for a busy manager without end", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    night.putThread("thr_exec", "active");
    night.db.setExecutiveOpsThreadId("thr_exec");
    const esc = night.db.createEscalation({
      projectId: PROJECT,
      taskId: task.id,
      level: "executive_gm",
      obstacleSummary: "Unit test failed",
    });
    night.putThread("thr_w1", "idle");
    await sweepAfter(night, 10);
    expect(night.db.getEscalation(esc.id)?.attempts).toEqual([]);
    await sweepAfter(night, 16);
    expect(night.db.getEscalation(esc.id)?.attempts.map((a) => a.action)).toEqual(["self_heal:1"]);
  });

  it("gives an automatic repair the time its agent works", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const esc = night.db.createEscalation({
      projectId: PROJECT,
      taskId: task.id,
      level: "executive_gm",
      obstacleSummary: "Unit test failed",
    });
    night.db.appendEscalationAttempt(esc.id, { level: "executive_gm", summary: "", action: "self_heal:1" });
    await sweepAfter(night, 40);
    expect(night.db.getEscalation(esc.id)?.attempts.map((a) => a.action)).toEqual(["self_heal:1"]);
    night.putThread("thr_w1", "idle");
    // Two agents compete for the repair; the thread on the task is the one from before.
    night.putThread("thr_c1", "active");
    const contest = (active: boolean) => ({
      active,
      triggeredAt: Date.now(),
      winnerIndex: null,
      candidates: [
        {
          index: 0,
          threadId: "thr_c1",
          environmentId: null,
          modelLabel: "auto",
          status: "running" as const,
          receiptPassed: null,
          diffLines: 0,
          summary: "",
        },
      ],
    });
    night.db.updateTask(task.id, { tournamentState: contest(true) }, "owner");
    await sweepAfter(night, 41);
    expect(night.db.getEscalation(esc.id)?.attempts.map((a) => a.action)).toEqual(["self_heal:1"]);
    night.db.updateTask(task.id, { tournamentState: contest(false) }, "owner");
    await sweepAfter(night, 41);
    expect(night.db.getEscalation(esc.id)?.attempts.map((a) => a.action)).toEqual([
      "self_heal:1",
      "self_heal:2",
    ]);
  });

  it("does not move up while the owner has paused the project", async () => {
    const night = await setupNight();
    autonomousProject(night);
    const task = runningTask(night, "thr_w1");
    const esc = await ask(night, task.id);
    night.db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: true });
    await sweepAfter(night, 30);
    expect(night.db.getEscalation(esc.id)?.level).toBe("project_gm");
    expect(night.sent).toEqual([]);
    expect(night.pushes).toEqual([]);
  });
});

describe("A night", () => {
  /** A quarter to eleven in the evening. The project of the fixture waits for its owner's approvals. */
  async function evening() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 28, 22, 45));
    const night = await setupNight();
    night.db.syncProjects([{ id: PROJECT, name: "Night", kind: "standard" }]);
    night.db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "supervised", pausedByOwner: false });
    return night;
  }

  const rpc = (night: Night, name: string, input: unknown = {}) =>
    night.host.harness.behavior.callRpc(name as never, input as never) as Promise<unknown>;
  /** With every project named, as the page does it for those that he ticked. */
  const start = (night: Night, input: Record<string, unknown> = {}) =>
    rpc(night, "startOvernightMission", { projectIds: night.db.listProjects().map((p) => p.projectId), ...input }) as Promise<{
      mission: OvernightMissionState;
      snapshot: BoardSnapshot;
    }>;
  const stop = (night: Night) =>
    rpc(night, "stopOvernightMission") as Promise<{ handover: MorningHandoverReport; snapshot: BoardSnapshot }>;
  const mission = (night: Night) => night.db.getOvernightMission()!;
  const report = (night: Night) => night.db.getMorningHandover()!;
  const sweepAt = async (night: Night, ...clock: [day: number, hour: number, minute: number]) => {
    vi.setSystemTime(new Date(2026, 11, ...clock));
    return sweep(night, 0);
  };
  const settingsOf = (night: Night, projectId = PROJECT) => {
    // What he has set apart is noted with his first press, and no night touches that.
    const { updatedAt, lastActivityAt, lastScheduledQaAt, ownSettings, ...settings } = night.db.getProject(projectId)!;
    return settings;
  };

  describe("starts", () => {
    it("the projects that work by themselves, and names those that do not", async () => {
      const night = await evening();
      const auto = night.addProject("Auto");
      night.addProject("Paused", { pausedByOwner: true });
      night.addProject("Finished", { status: "completed" });
      night.addProject("Broke", { pausedByOwner: true, pauseReason: "budget" });
      const over = night.addProject("Over", { budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } });
      night.db.upsertThreadTokenUsage({ projectId: over, threadId: "thr_over", totalTokens: 1200, inputTokens: 1200, updatedAt: Date.now() });
      night.addProject("Hidden", { hidden: true });
      const started = await start(night);
      expect(started.mission.projectIds).toEqual([auto]);
      expect(night.db.getProject(over)).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
      expect(settingsOf(night).autonomyMode).toBe("supervised");
      expect(night.db.getProject("proj_paused")).toMatchObject({ pausedByOwner: true, autonomyMode: "full_autonomous" });
      expect(night.db.getProject("proj_finished")?.status).toBe("completed");
    });

    it("without names only the projects that have a goal or open work", async () => {
      const night = await evening();
      night.addProject("Nothing");
      const goal = night.addProject("Goal", { ultimateGoal: "A shop for tea" });
      const open = night.addProject("Open");
      night.db.createTask({ projectId: open, title: "Paint the door" });
      const past = night.addProject("Past");
      night.db.updateTask(night.db.createTask({ projectId: past, title: "Hang the sign" }).id, { stage: "done" }, "owner");
      const { mission: started } = (await rpc(night, "startOvernightMission", {})) as { mission: OvernightMissionState };
      expect(started.projectIds.sort()).toEqual([goal, open].sort());
    });

    it("no louder than the phone of the owner is set", async () => {
      const night = await evening();
      night.addProject("Auto");
      const own = { quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 8 };
      night.db.setPhonePushSettings({ enabled: true, ...own });
      await start(night, { quietHoursEnabled: false, quietStartHour: 23, quietEndHour: 7 });
      expect(night.db.getPhonePushSettings()).toMatchObject(own);
      await stop(night);
      expect(night.db.getPhonePushSettings()).toMatchObject(own);
    });

    it("the others too when the owner says so, but never one he paused, also when it is named", async () => {
      const night = await evening();
      const paused = night.addProject("Paused", { pausedByOwner: true, autonomyMode: "supervised" });
      const { mission: started } = await start(night, { projectIds: [PROJECT, paused], includeOthers: true });
      expect(started.projectIds).toEqual([PROJECT]);
      expect(settingsOf(night).autonomyMode).toBe("full_autonomous");
      expect(night.db.getProject(paused)).toMatchObject({ pausedByOwner: true, autonomyMode: "supervised" });
      expect(night.db.getSnapshot().activity.map((a) => a.summary)).toContain(
        "For this night only, the team of this project works by itself.",
      );
    });

    it("nothing when no project would work, or when a night is on already", async () => {
      const night = await evening();
      await expect(start(night)).rejects.toThrow("NIGHT_WITHOUT_PROJECTS");
      expect(night.db.getOvernightMission()).toBeNull();
      expect(night.db.getPhonePushSettings().quietHoursEnabled).toBe(false);

      night.addProject("Auto");
      const both = await Promise.allSettled([start(night), start(night)]);
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const first = mission(night);
      vi.setSystemTime(Date.now() + HOUR);
      await expect(start(night)).rejects.toThrow("NIGHT_ALREADY_ON");
      expect(mission(night)).toEqual(first);
    });

    it("with one plain sentence about the copies it could not make, on the board until the owner has read it", async () => {
      setHostCliForTests(async () => ({ ok: false, stdout: "" }));
      const night = await evening();
      // Secrets are never copied, so nothing can be saved of a folder that has nothing else.
      for (const name of ["Auto", "Shop"]) {
        const sourcePath = path.join(night.dir, name);
        await mkdir(sourcePath);
        await writeFile(path.join(sourcePath, ".env"), "KEY=1");
        night.addProject(name, { sourcePath });
      }
      night.addProject("New");
      const started = await start(night);
      await settle();
      const warnings = ["No copy was saved before the night of: \u2068Auto\u2069, \u2068Shop\u2069."];
      expect(started.mission.warnings).toEqual(warnings);
      expect(mission(night)).toMatchObject({ warnings, keepAwakeStatus: "unknown" });

      await sweep(night, 60);
      expect(mission(night).warnings).toEqual(warnings);
      const read = (await rpc(night, "markOvernightRead", { what: "warnings" })) as { snapshot: BoardSnapshot };
      expect(read.snapshot.overnightMission).toMatchObject({ active: true, warnings: [] });
    });
  });

  describe("gives back what it changed", () => {
    const owners = {
      autonomyMode: "autopilot_gated",
      autoAdvancePipeline: false,
      autopilotEnabled: false,
      autoResearchBeforeHuman: false,
      scheduledQaIntervalHours: 0,
      verifyCommands: [],
      capabilityPolicy: { defaultPermissionMode: "accept-edits" },
    } as unknown as Partial<ProjectProfile>;
    const phone = { quietHoursEnabled: false, quietStartHour: 21, quietEndHour: 9, onMorningHandover: false };

    /** A project in a folder with checks, as its owner has set it, and his phone. */
    async function ownSettings() {
      const night = await evening();
      const folder = path.join(night.dir, "shop");
      await mkdir(folder);
      await writeFile(path.join(folder, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest" } }));
      const shop = night.addProject("Shop", { ...owners, sourcePath: folder });
      night.db.setPhonePushSettings(phone);
      return { night, shop, before: settingsOf(night, shop), beforePhone: night.db.getPhonePushSettings() };
    }
    const input = { includeOthers: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 };

    it("when the owner ends it", async () => {
      const { night, shop, before, beforePhone } = await ownSettings();
      await start(night, { ...input, projectIds: ["proj_shop"] });
      expect(settingsOf(night, shop)).toMatchObject({
        autonomyMode: "full_autonomous",
        autoAdvancePipeline: true,
        autopilotEnabled: true,
        autoResearchBeforeHuman: true,
        scheduledQaIntervalHours: 2,
        verifyCommands: [expect.stringContaining("typecheck"), expect.stringContaining("test")],
        // His own limit is not widened for the night.
        capabilityPolicy: { defaultPermissionMode: "accept-edits" },
      });
      expect(night.db.getPhonePushSettings()).toMatchObject({ quietHoursEnabled: true, quietEndHour: 7, onMorningHandover: false });

      vi.setSystemTime(Date.now() + 2 * HOUR);
      const { snapshot } = await stop(night);
      expect(snapshot.overnightMission).toMatchObject({ active: false, changed: null });
      expect(settingsOf(night, shop)).toEqual(before);
      expect(night.db.getPhonePushSettings()).toEqual(beforePhone);
      expect(night.db.getSnapshot().activity.map((a) => a.summary)).toContain(
        "The night is over, and the project asks you again the way you chose.",
      );
    });

    it("when its time is over, also when the computer slept through it", async () => {
      const { night, shop, before, beforePhone } = await ownSettings();
      // A failed scheduled check starts a repair and its GM. Keep the fake shop healthy
      // while the clock jumps across two nights, without running npm in an empty folder.
      checks.run = async (_cwd, commands): Promise<HarnessRunResult> => ({
        ran: true, passed: true, summary: "", failureOutput: "",
        results: commands.map(command => ({ command, exitCode: 0, durationMs: 1, source: "harness" })),
      });
      await start(night, { ...input, wakeUpHour: 6 });
      expect(new Date(mission(night).wakeAt!)).toEqual(new Date(2026, 11, 29, 6));
      await sweepAt(night, 29, 5, 59);
      expect(mission(night).active).toBe(true);
      // The night is over, but the quiet hours of that night are not.
      await sweepAt(night, 29, 6, 1);
      expect(mission(night)).toMatchObject({ active: false, endedAt: Date.now() });
      expect(settingsOf(night, shop)).toEqual(before);
      expect(night.db.getPhonePushSettings().quietHoursEnabled).toBe(true);
      await sweepAt(night, 29, 7, 0);
      expect(night.db.getPhonePushSettings()).toEqual(beforePhone);

      vi.setSystemTime(new Date(2026, 11, 29, 22));
      await start(night, { ...input, wakeUpHour: 6 });
      await sweepAt(night, 30, 11, 20);
      expect(mission(night).active).toBe(false);
      expect(settingsOf(night, shop)).toEqual(before);
      expect(night.db.getPhonePushSettings()).toEqual(beforePhone);
    });

    it("when Cloudroom ended in the middle of it", async () => {
      const { night, shop, before, beforePhone } = await ownSettings();
      await start(night, input);
      vi.setSystemTime(new Date(2026, 11, 29, 8));
      night.host = await night.host.harness.lifecycle.reload(plugin);
      night.db = new ExecutiveCenterDb(night.host.bb.storage.database() as never);
      expect(mission(night).active).toBe(true);
      await sweep(night, 0);
      expect(mission(night).active).toBe(false);
      expect(settingsOf(night, shop)).toEqual(before);
      expect(night.db.getPhonePushSettings()).toEqual(beforePhone);
      expect(mission(night).changed).toBeNull();
    });

    it("but not what the owner changed during it", async () => {
      const { night, shop, before } = await ownSettings();
      const free = night.addProject("Free", { autonomyMode: "supervised" });
      const kept = night.addProject("Kept", { autonomyMode: "autopilot_gated" });
      const other = night.addProject("Other", { autonomyMode: "supervised", scheduledQaIntervalHours: 0 });
      await start(night, input);
      await rpc(night, "setProjectAutonomy", { projectId: free, autonomyMode: "full_autonomous" });
      await rpc(night, "updateProjectProfile", { projectId: kept, autonomyMode: "full_autonomous" });
      await rpc(night, "setProjectAutonomy", { projectId: other, autonomyMode: "autopilot_gated" });
      await letCount(night.host.bb);
      night.db.updateProjectProfile({ projectId: other, scheduledQaIntervalHours: 5 });
      await rpc(night, "updatePhonePushSettings", { settings: { quietStartHour: 22 } });
      await stop(night);
      expect(settingsOf(night, free).autonomyMode).toBe("full_autonomous");
      expect(settingsOf(night, kept).autonomyMode).toBe("full_autonomous");
      expect(settingsOf(night, other)).toMatchObject({ autonomyMode: "autopilot_gated", scheduledQaIntervalHours: 5 });
      expect(settingsOf(night, shop)).toEqual(before);
      expect(night.db.getPhonePushSettings()).toMatchObject({ quietHoursEnabled: true, quietStartHour: 22 });
    });

    it("also when he took back what he had changed during it, before or after its end", async () => {
      const { night, shop, before } = await ownSettings();
      await start(night, input);
      const press = async (autonomyMode: string) =>
        ((await rpc(night, "setProjectAutonomy", { projectId: shop, autonomyMode }).finally(() => letCount(night.host.bb))) as {
          before: unknown;
        }).before;
      const takeBack = (back: unknown) => rpc(night, "setAllProjectsAutonomy", { back });
      // The mode of the night, then another one: neither press counts any more.
      await takeBack(await press("full_autonomous"));
      await takeBack(await press("supervised"));
      expect(settingsOf(night, shop)).toMatchObject({ autonomyMode: "full_autonomous", autopilotEnabled: true });
      const back = await press("full_autonomous");
      await stop(night);
      expect(settingsOf(night, shop).autonomyMode).toBe("full_autonomous");
      await takeBack(back);
      expect(settingsOf(night, shop)).toEqual(before);
    });

    it("and one choice for all covers a project that has this mode only for the night", async () => {
      const night = await evening();
      const shop = night.addProject("Shop", { autonomyMode: "supervised" });
      night.addProject("Till", { autonomyMode: "supervised" });
      night.db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "supervised" });
      await start(night, { ...input, projectIds: [shop] });
      expect(settingsOf(night, shop).autonomyMode).toBe("full_autonomous");
      await rpc(night, "setAllProjectsAutonomy", { autonomyMode: "full_autonomous" });
      await letCount(night.host.bb);
      await stop(night);
      expect(settingsOf(night, shop).autonomyMode).toBe("full_autonomous");
    });

    it("and leaves the owner what still waits for a manager where he approves everything himself", async () => {
      const night = await evening();
      await start(night, input);
      const task = night.db.createTask({ projectId: PROJECT, title: "Add a basket" });
      night.db.updateTask(task.id, { stage: "review", reviewLane: "gm_review" }, "owner");
      await stop(night);
      expect(night.db.getTask(task.id)).toMatchObject({ stage: "review", reviewLane: "owner" });
    });

    it("and never lets check commands that it found decide about a merge, unless the owner chooses them", async () => {
      const { night, shop } = await ownSettings();
      await start(night, input);
      const found = night.db.getProject(shop)!.verifyCommands!;
      expect(found).toHaveLength(2);
      expect(listOwnChecks(night.db, shop)).toEqual([]);

      await rpc(night, "updateProjectOrchestrationConfig", { projectId: shop, verifyCommands: found });
      await stop(night);
      expect(listOwnChecks(night.db, shop)).toEqual(found);
    });
  });

  it("that is still starting ends too when the owner says so", async () => {
    const night = await evening();
    night.addProject("Shop", { autonomyMode: "supervised" });
    const before = settingsOf(night, "proj_shop");
    const started = start(night, { includeOthers: true });
    const { snapshot } = await stop(night);
    expect((await started).mission.projectIds).toContain("proj_shop");
    expect(snapshot.overnightMission).toMatchObject({ active: false, changed: null });
    await settle();
    expect(mission(night).active).toBe(false);
    expect(settingsOf(night, "proj_shop")).toEqual(before);
  });

  describe("turns on auto-compact and keep-awake in Cloudroom", () => {
    /** Cloudroom's own switches, as `room-cli` shows and changes them. */
    function cloudroom(now: { enabled: boolean; level: string }) {
      const changes: string[] = [];
      const host = { ...now, changes, broken: false, slow: null as Promise<void> | null };
      setHostCliForTests(async ([setting, ...args]) => {
        if (host.broken) return { ok: false, stdout: "" };
        if (args[0] !== "status") {
          await host.slow;
          changes.push([setting, ...args.filter((a) => a !== "--json")].join(" "));
        }
        if (args[0] === "on" || args[0] === "off") host.enabled = args[0] === "on";
        if (args[0] === "level") host.level = args[1]!;
        return { ok: true, stdout: JSON.stringify(setting === "keep-awake" ? { level: host.level } : { enabled: host.enabled }) };
      });
      return host;
    }

    it("only where they are off, and turns exactly those off again", async () => {
      const host = cloudroom({ enabled: false, level: "off" });
      const night = await evening();
      night.addProject("Auto");
      await start(night);
      await settle();
      expect(mission(night)).toMatchObject({ autoCompactEnabled: true, keepAwakeStatus: "working" });
      expect(mission(night).warnings!.join()).not.toMatch(/awake|compact/);
      await stop(night);
      await settle();
      expect(host).toMatchObject({ enabled: false, level: "off" });

      host.enabled = true;
      host.changes.length = 0;
      await start(night);
      await stop(night);
      await settle();
      expect(host.changes).toEqual(["keep-awake level working", "keep-awake level off"]);
      expect(host.enabled).toBe(true);
    });

    it("without letting the owner wait for its commands, neither at the start nor at the end", async () => {
      const host = cloudroom({ enabled: false, level: "off" });
      const night = await evening();
      night.addProject("Auto");
      let finish = () => {};
      host.slow = new Promise((resolve) => (finish = resolve));
      expect((await start(night)).snapshot.overnightMission?.active).toBe(true);
      expect((await stop(night)).snapshot.overnightMission?.active).toBe(false);
      expect(host.changes).toEqual([]);
      finish();
      await settle();
      expect(host).toMatchObject({ enabled: false, level: "off" });
      expect(host.changes).toHaveLength(4);
      expect(mission(night)).toMatchObject({ active: false, changed: null });
    });

    it("and leaves alone what the owner chose meanwhile, or did not want", async () => {
      const host = cloudroom({ enabled: false, level: "off" });
      const night = await evening();
      night.addProject("Auto");
      await start(night, { enableAutoCompact: false });
      expect(host.enabled).toBe(false);
      host.level = "always";
      await stop(night);
      await settle();
      expect(host.level).toBe("always");
      expect(mission(night).changed).toBeNull();
    });

    it("and tries again until they are off, and tells the owner when that does not work", async () => {
      const host = cloudroom({ enabled: false, level: "off" });
      const night = await evening();
      night.addProject("Auto");
      await start(night);
      await rpc(night, "markOvernightRead", { what: "warnings" });
      host.broken = true;
      await stop(night);
      await settle();
      expect(mission(night).changed).toMatchObject({ autoCompact: true, keepAwake: true });
      for (let i = 0; i < 6; i += 1) await sweep(night, 11);
      expect(mission(night).warnings).toEqual([
        "If you like, turn off in the settings of Cloudroom what stayed on after the night: shortening long chats and keeping this computer awake.",
      ]);
      host.broken = false;
      await sweep(night, 25 * 60);
      expect(host).toMatchObject({ enabled: false, level: "off" });
      expect(mission(night).changed).toBeNull();
    });
  });

  describe("and its report", () => {
    type Check = { folder: string; end: (result: Partial<HarnessRunResult>) => Promise<void> };
    /** Two projects with checks that end when the test says so. */
    async function withChecks() {
      const night = await evening();
      const started: Check[] = [];
      checks.run = (cwd, commands) =>
        new Promise((resolve) => {
          started.push({
            folder: path.basename(cwd),
            end: async (result) => {
              const command = { command: commands[0], exitCode: 0, durationMs: 1, source: "harness" };
              resolve({ ran: true, passed: true, results: [command], summary: "", failureOutput: "", ...result });
              await settle();
            },
          });
        });
      for (const name of ["Alpha", "Beta"]) {
        const sourcePath = path.join(night.dir, name);
        night.addProject(name, { sourcePath, verifyCommands: ["npm test"], scheduledQaIntervalHours: 168, lastScheduledQaAt: Date.now() });
      }
      await start(night);
      // Only now, so that no safety copies have to be made of them.
      for (const name of ["Alpha", "Beta"]) await mkdir(path.join(night.dir, name));
      return { night, started };
    }
    const states = (night: Night) => report(night).projects.map((p) => p.checks);

    it("are there at once, and the checks run one project at a time behind them", async () => {
      const { night, started } = await withChecks();
      const { handover, snapshot } = await stop(night);
      expect(handover.projects.map((p) => p.projectName)).toEqual(["Alpha", "Beta"]);
      expect(snapshot.overnightMission?.active).toBe(false);
      await settle();
      expect(states(night)).toEqual(["running", "waiting"]);
      await sweep(night);
      buildMorningHandoverReport(night.host.bb, night.db, { checks: true });
      await settle();
      expect(started.map((c) => c.folder)).toEqual(["Alpha"]);

      await started[0]!.end({});
      expect(states(night)).toEqual(["done", "running"]);
      expect(report(night).projects[0]).toMatchObject({ verificationPassed: true, verificationSummary: "Checks passed: 1" });
      await rpc(night, "markOvernightRead", { what: "report" });
      expect(report(night).readAt).toBeTypeOf("number");
      await started[1]!.end({ passed: false });
      expect(states(night)).toEqual(["done", "done"]);
      expect(report(night).projects[1]).toMatchObject({
        verificationPassed: false,
        verificationSummary: "This check failed: npm test",
      });
      // That is new, so he sees it again.
      expect(report(night).readAt).toBeNull();
    });

    it("say so when a check was stopped, and it runs again later", async () => {
      const { night, started } = await withChecks();
      await stop(night);
      await settle();
      await started[0]!.end({ ran: false, passed: false, stopped: true });
      expect(states(night)).toEqual(["waiting", "waiting"]);
      await sweep(night);
      expect(started).toHaveLength(2);
      await started[1]!.end({ ran: false, passed: false });
      expect(report(night).projects[0]).toMatchObject({
        checks: "done",
        verificationPassed: null,
        verificationSummary: "This check did not finish: npm test",
      });
    });

    it("do not switch the night on again when the owner ends it during the checks", async () => {
      const { night, started } = await withChecks();
      for (const projectId of ["proj_alpha", "proj_beta"]) {
        const task = night.db.createTask({ projectId, title: `Work of ${projectId}`, ownerKind: "agent" });
        night.db.updateTask(task.id, { stage: "done" }, "owner");
      }
      const looking = sweep(night, 60);
      await settle();
      expect(started).toHaveLength(1);
      await stop(night);
      await started[0]!.end({});
      await started[1]?.end({});
      await looking;
      await sweep(night);
      expect(mission(night).active).toBe(false);
    });

    it("tell the owner once that nothing is left to do, although tasks wait for him", async () => {
      const night = await evening();
      night.addProject("Auto");
      const add = (title: string, patch: Partial<TaskItem> = {}, dependsOn: string[] = []) => {
        const { id } = night.db.createTask({ projectId: "proj_auto", title, ownerKind: "agent" });
        if (dependsOn.length > 0) night.db.setTaskDependencies(id, dependsOn);
        return night.db.updateTask(id, patch as never, "owner");
      };
      const aside = add("Repair the login", { stage: "blocked", blockedKind: "morning_quarantine", blockedReason: "Four repairs failed" });
      add("Test the login", {}, [aside.id]);
      night.db.setPhonePushSettings({ enabled: true, onMorningHandover: true });
      await start(night);
      const work = add("Build the shop", { stage: "doing", activeThreadId: "thr_shop" });
      night.putThread("thr_shop", "active");
      await sweep(night);
      expect(report(night)).toBeNull();

      night.db.updateTask(work.id, { stage: "done" }, "owner");
      await sweepAt(night, 28, 23, 30);
      expect(report(night)).toMatchObject({ totalCompletedOvernight: 1, missionActive: true });
      expect(mission(night).active).toBe(true);
      expect(night.pushes).toEqual([]);
      night.db.askDecision({ projectId: "proj_auto", prompt: "Which name?", choices: ["Ada", "Bea"] });

      await sweepAt(night, 29, 7, 0);
      expect(mission(night).active).toBe(false);
      await sweep(night, 60);
      expect(night.pushes).toMatchObject([
        {
          // The owner has no chat with the GM yet, and an alert needs one to open.
          thread: night.db.getProject("proj_auto")!.gmThreadId,
          title: "Your teams finished tonight's work",
          // What waits for him in the morning, as the board counts it. The login is for his managers to repair.
          text: "Tasks done: 1. Waiting for you: 1.",
        },
      ]);
    });

    it("belong to one night: the next one starts with its own", async () => {
      const night = await evening();
      night.addProject("Auto");
      await start(night);
      await stop(night);
      const first = report(night);
      expect(first.missionStartedAt).toBe(mission(night).startedAt);
      vi.setSystemTime(new Date(2026, 11, 29, 22));
      const { snapshot } = await start(night);
      expect(snapshot.morningHandover).toBeNull();
      await sweepAt(night, 30, 7, 0);
      expect(report(night).missionStartedAt).toBe(new Date(2026, 11, 29, 22).getTime());
    });

    it("count every merge of the night, however much else happened", async () => {
      const night = await evening();
      const projectId = night.addProject("Auto");
      const merged = (at: number) => {
        const task = night.db.createTask({ projectId, title: `Merge ${at}`, ownerKind: "agent" });
        const item = night.db.enqueueMergeItem({ projectId, taskId: task.id, environmentId: "env_1", branchName: `cc/${task.id}` });
        night.db.updateMergeItem(item.id, { status: "merged", updatedAt: at });
        return task.id;
      };
      merged(Date.now() - HOUR);
      await start(night);
      const now = Date.now();
      const again = merged(now + 1);
      merged(now + 2);
      const log = (kind: string, taskId: string | null = null) =>
        night.db.logActivity({ projectId, taskId, actorSeatId: null, kind, summary: kind });
      log("merge_train_reopened_for_fix", again);
      log("merge_train_reopened_for_fix", again);
      for (let i = 0; i < 100; i += 1) log("task_updated");
      vi.setSystemTime(now + HOUR);
      const { handover } = await stop(night);
      expect(handover).toMatchObject({ totalMergedOvernight: 2, totalCompletedOvernight: 0 });
      expect(handover.projects[0]).toMatchObject({ mergedBranches: 2, rolledBackAndReopened: 1 });

      // What is finished by day is not the work of the night.
      vi.setSystemTime(now + 10 * HOUR);
      night.db.updateTask(merged(Date.now()), { stage: "done" }, "owner");
      const byDay = buildMorningHandoverReport(night.host.bb, night.db);
      expect(byDay).toMatchObject({ totalMergedOvernight: 2, totalCompletedOvernight: 0 });
      expect(byDay.projects[0]).toMatchObject({ totalDone: 1 });
    });
  });

  it("counts the work that was finished in it, also when earlier work is opened again", async () => {
    const night = await evening();
    const projectId = night.addProject("Auto");
    const add = (title: string) => night.db.createTask({ projectId, title }).id;
    const finish = (id: string) => night.db.updateTask(id, { stage: "done" }, "owner");
    const [again, also, tonight] = [add("Paint the door"), add("Hang the sign"), add("Write the menu")] as const;
    finish(again);
    finish(also);
    vi.setSystemTime(Date.now() + MINUTE);
    await start(night);
    vi.setSystemTime(Date.now() + HOUR);
    for (const id of [again, also]) night.db.updateTask(id, { stage: "backlog" }, "owner");
    finish(tonight);
    const { handover } = await stop(night);
    expect(handover).toMatchObject({ totalCompletedOvernight: 1, projects: [{ completedOvernight: 1 }] });
  });

  it("is on record with how it was started and ended, not as the GM's work", async () => {
    const night = await evening();
    night.addProject("Auto");
    const entries = () =>
      night.db
        .getSnapshot()
        .activity.filter((a) => a.kind.startsWith("overnight_mission"))
        .map((a) => [a.actorSeatId, a.summary]);
    const later = () => vi.setSystemTime(Date.now() + MINUTE);
    await start(night);
    later();
    await stop(night);
    const { endedAt } = mission(night);
    later();
    // Nothing is running any more: this ends nothing and says so nowhere.
    await stop(night);
    expect(mission(night).endedAt).toBe(endedAt);
    await start(night);
    await sweepAt(night, 29, 7, 0);
    expect(entries().reverse()).toEqual([
      [null, "Overnight mode started by a request from your computer. Projects: 1. It ends at 07:00 AM."],
      [null, "Overnight mode ended by a request from your computer"],
      [null, "Overnight mode started by a request from your computer. Projects: 1. It ends at 07:00 AM."],
      [null, "Overnight mode ended at its time."],
    ]);
  });
});
