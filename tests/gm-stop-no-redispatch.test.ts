// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { isExplicitlyStoppedTask } from "../src/server/task-start";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

type Task = {
  id: string;
  stage: string;
  blockedKind: string;
  activeThreadId: string | null;
  currentStepIndex: number;
};

describe("Explicit stop is never undone by autopilot", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-stop-"));
    tempDirs.push(dir);
    const spawned: string[] = [];
    const stopped: string[] = [];
    const hooks: {
      onStop?: (threadId: string) => Promise<void>;
      spawnGate?: Promise<void>;
    } = {};
    let seq = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () => [
            { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
            const id = `thr_${seq}`;
            spawned.push(id);
            if (hooks.spawnGate) await hooks.spawnGate;
            return makeThreadResponse({
              id,
              projectId: String(args.projectId),
              environmentId: `env_${seq}`,
              title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_alpha", archivedAt: null, deletedAt: null, status: "idle" } as never),
          stop: async ({ threadId }: { threadId: string }) => {
            stopped.push(threadId);
            await hooks.onStop?.(threadId);
            return { ok: true };
          },
          output: async () => ({ output: "Plan written." }),
          send: async () => ({ ok: true }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: { diffFiles: async () => ({ files: [] }) },
      } as never,
    });
    (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async () => ({ verdict: "pass", confidence: 0.9, summary: "ok", gaps: [] }),
    };
    await plugin(bb);

    const rpc = harness.behavior.callRpc;
    const snapshot = async () =>
      ((await rpc("getBoardSnapshot", null)) as {
        snapshot: { tasks: Task[]; escalations: Array<{ taskId: string; level: string }> };
      }).snapshot;
    const gmTool = async (name: string, input: object) => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      return config.tools.find((t) => t.name === name)!.execute(input as never, ctx as never);
    };
    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha", title: "Stop me", useSwarm: false,
    })) as { snapshot: { tasks: Task[] } };
    const taskId = created.snapshot.tasks[0]!.id;
    const task = async () => (await snapshot()).tasks.find((t) => t.id === taskId)!;
    return { harness, rpc, spawned, stopped, hooks, snapshot, gmTool, taskId, task };
  }

  it("(a) owner stop survives two watchdog sweeps in full autonomy: no relaunch, no escalation", async () => {
    const { harness, rpc, spawned, snapshot, taskId, task } = await setup();
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    await rpc("stopTaskAgent", { taskId });
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    const before = spawned.length;
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect((await snapshot()).escalations.filter((e) => e.taskId === taskId)).toHaveLength(0);
    expect(spawned).toHaveLength(before);
  });

  it("race: the stopped Plan thread going idle/failed never advances or fails over", async () => {
    const { harness, rpc, spawned, hooks, taskId, task } = await setup();
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    // Stopping the worker makes Cloudroom emit idle for it while stop is in flight.
    hooks.onStop = async (threadId) => {
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: threadId }),
        lastAssistantText: "Plan written.",
      });
    };
    const planThread = (await task()).activeThreadId!;
    const before = spawned.length;
    await rpc("stopTaskAgent", { taskId });
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: planThread }),
      error: "429 rate limit exceeded",
    });
    expect(spawned).toHaveLength(before);
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold", currentStepIndex: 0 });
  });

  it("race: a stop during spawn discards the new worker and keeps the stop", async () => {
    const { rpc, stopped, hooks, taskId, task } = await setup();
    let release!: () => void;
    hooks.spawnGate = new Promise<void>((r) => { release = r; });
    const dispatching = rpc("dispatchTask", { taskId, stepIndex: 0 });
    await new Promise((r) => setTimeout(r, 20));
    await rpc("stopTaskAgent", { taskId });
    release();
    await dispatching;
    const t = await task();
    expect(t).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(t.activeThreadId).not.toBeNull();
    expect(stopped).toContain(t.activeThreadId);
  });

  it("(b) explicit owner dispatch resumes an owner-stopped task", async () => {
    const { rpc, spawned, taskId, task } = await setup();
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    await rpc("stopTaskAgent", { taskId });
    const before = spawned.length;
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    expect(spawned).toHaveLength(before + 1);
    expect(await task()).toMatchObject({ stage: "doing", blockedKind: "none" });
  });

  it("(c) hq_dispatch_task of a GM does not undo an owner stop; after the owner's own dispatch it works again", async () => {
    const { rpc, spawned, gmTool, taskId, task } = await setup();
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    await rpc("stopTaskAgent", { taskId });
    const before = spawned.length;
    expect(JSON.stringify(await gmTool("hq_dispatch_task", { taskId, stepIndex: 0 }))).toContain("OWNER_STOPPED");
    expect(spawned).toHaveLength(before);
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    await rpc("dispatchTask", { taskId, stepIndex: 0 });
    expect(await task()).toMatchObject({ stage: "doing", blockedKind: "none" });
    await gmTool("hq_dispatch_task", { taskId, stepIndex: 1 });
    expect(spawned).toHaveLength(before + 2);
    expect(await task()).toMatchObject({ stage: "doing", currentStepIndex: 1 });
  });

  it("(d) GM stop does not set owner_hold, ignores its stopped thread, and GM can resume", async () => {
    const { harness, rpc, spawned, snapshot, gmTool, taskId, task } = await setup();
    // GM-started (an owner dispatch would make the owner-directive guard refuse a GM stop).
    await gmTool("hq_dispatch_task", { taskId, stepIndex: 0 });
    const thread = (await task()).activeThreadId!;
    await gmTool("hq_steer_or_stop_agent", { action: "stop", taskId });
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "none" });
    const before = spawned.length;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: thread }),
      lastAssistantText: "Plan written.",
    });
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toHaveLength(before);
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "none" });
    expect((await snapshot()).escalations.filter((e) => e.taskId === taskId)).toHaveLength(0);
    await gmTool("hq_dispatch_task", { taskId, stepIndex: 0 });
    expect(spawned).toHaveLength(before + 1);
    expect(await task()).toMatchObject({ stage: "doing" });
  });
  it("(e) GM stops of an earlier version of the plugin still count", () => {
    const blockedReason = "أوقفها GM صراحةً؛ لا تُستأنف إلا بإعادة إطلاق صريحة من المالك أو GM.";
    const stopped = { id: "task_old", stage: "blocked", blockedKind: "none", activeThreadId: null } as const;
    expect(isExplicitlyStoppedTask({ ...stopped, blockedReason })).toBe(true);
    expect(isExplicitlyStoppedTask({ ...stopped, blockedReason: "The tests fail" })).toBe(false);
  });

  it.each([
    ["ar", "أوقفها المدير"],
    ["en", "Stopped by the manager"],
  ])("(e) GM stop persists via blockedReason and survives a plugin restart (%s)", async (locale, reason) => {
    const { harness: oldHarness, rpc: oldRpc, spawned, gmTool: oldGmTool, taskId, task: taskBefore } = await setup();
    await oldRpc("setLocale", { locale });
    await oldGmTool("hq_dispatch_task", { taskId, stepIndex: 0 });
    const thread = (await taskBefore()).activeThreadId!;
    await oldGmTool("hq_steer_or_stop_agent", { action: "stop", taskId });
    // Restart with a fresh module: the in-memory stopped-thread marker is gone.
    vi.resetModules();
    const fresh = (await import("../server")).default;
    const { bb, harness } = await oldHarness.reload(fresh);
    const rpc = harness.behavior.callRpc;
    const gmTool = async (name: string, input: object) => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      return config.tools.find((t) => t.name === name)!.execute(input as never, ctx as never);
    };
    const task = async () =>
      ((await rpc("getBoardSnapshot", null)) as {
        snapshot: { tasks: Array<Task & { blockedReason: string }> };
      }).snapshot.tasks.find((t) => t.id === taskId)!;
    const stoppedTask = await task();
    expect(stoppedTask).toMatchObject({ stage: "blocked", blockedKind: "none", activeThreadId: thread });
    expect(stoppedTask.blockedReason).toContain(reason);
    const before = spawned.length;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: thread }),
      lastAssistantText: "Plan written.",
    });
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    // The next check of the restarted plugin lets it count.
    bb.storage.database().exec("UPDATE coming_settings SET due_at = 0");
    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toHaveLength(before);
    expect(await task()).toMatchObject({ stage: "blocked", blockedKind: "none", currentStepIndex: 0 });
    const escalations = ((await rpc("getBoardSnapshot", null)) as {
      snapshot: { escalations: Array<{ taskId: string }> };
    }).snapshot.escalations;
    expect(escalations.filter((e) => e.taskId === taskId)).toHaveLength(0);
    await gmTool("hq_dispatch_task", { taskId, stepIndex: 0 });
    expect(spawned).toHaveLength(before + 1);
    expect(await task()).toMatchObject({ stage: "doing", blockedReason: "" });
  });
});
