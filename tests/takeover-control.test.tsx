// @vitest-environment jsdom
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { NOT_TAKEN_OVER, ownerErrorText } from "../src/app/owner-errors";
import type { BoardSnapshot, TakeoverSession, TaskItem } from "../src/shared/ui-model";
import { byHand, createFakePluginHost, handBack, letCount } from "./by-hand";

type Sent = { threadId: string; text: string };

describe("Live takeover: the session stays in the owner's hands until the hand-back arrives", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-takeover-"));
    tempDirs.push(dir);
    const spawned: Array<{ id: string; prompt: string }> = [];
    const stopped: string[] = [];
    const sent: Sent[] = [];
    const revoked: string[] = [];
    const status = new Map<string, string>();
    const faults: { send?: Error; spawn?: Error; spawnGate?: Promise<void> } = {};
    let seq = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: {
          list: async () => [],
          callRpc: async (args: { pluginId: string; method: string; input: { threadId: string } }) => {
            if (args.method === "revokeThread") revoked.push(args.input.threadId);
            return {};
          },
        },
        projects: {
          list: async () => [
            { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            if (faults.spawn) throw faults.spawn;
            seq += 1;
            const id = `thr_${seq}`;
            const isWorker = (args.pluginMetadata as { boardRole?: string } | undefined)?.boardRole === "worker";
            if (isWorker) spawned.push({ id, prompt: JSON.stringify(args.prompt ?? args.input ?? "") });
            if (isWorker && faults.spawnGate) await faults.spawnGate;
            status.set(id, "active");
            return makeThreadResponse({
              id,
              projectId: String(args.projectId),
              environmentId: `env_${seq}`,
              title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_alpha",
              archivedAt: null,
              deletedAt: null,
              status: status.get(threadId) ?? "idle",
            } as never),
          stop: async ({ threadId }: { threadId: string }) => {
            stopped.push(threadId);
            status.set(threadId, "idle");
            return { ok: true };
          },
          update: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          send: async (args: { threadId: string; input: Array<{ text?: string }> }) => {
            if (faults.send) throw faults.send;
            sent.push({ threadId: args.threadId, text: args.input.map((i) => i.text ?? "").join("\n") });
            status.set(args.threadId, "active");
            return { ok: true };
          },
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: { diffFiles: async () => ({ files: [] }) },
      } as never,
    });
    await plugin(bb);

    const rpc = harness.behavior.callRpc;
    const board = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
    const tool = async (name: string, input: object, boardRole = "gm") => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      const raw = await config.tools.find((t) => t.name === name)!.execute(input as never, ctx as never);
      return typeof raw === "string" ? raw : JSON.stringify(raw);
    };
    const fail = async (threadId: string, error: string) => {
      status.set(threadId, "error");
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: threadId }),
        error,
      });
    };
    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha", title: "Verify the sign-in", useSwarm: false,
    })) as { snapshot: { tasks: TaskItem[] } };
    const taskId = created.snapshot.tasks[0]!.id;
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    let task = (await board()).tasks.find((t) => t.id === taskId)!;
    if (!task.activeThreadId) {
      await rpc("dispatchTask", { taskId, stepIndex: 0 });
      task = (await board()).tasks.find((t) => t.id === taskId)!;
    }
    const worker = task.activeThreadId!;
    expect(worker).toBeTruthy();
    const readTask = async () => (await board()).tasks.find((t) => t.id === taskId)!;
    const card = async () => (await board()).takeoverSessions?.find((s) => s.taskId === taskId) ?? null;
    const toWorkers = () => sent.filter((s) => s.text.includes("OWNER TAKEOVER COMPLETED"));
    return { harness, rpc, tool, fail, board, readTask, card, taskId, worker, spawned, stopped, sent, revoked, faults, status, toWorkers };
  }

  it.each([
    ["a provider limit", "429 rate limit exceeded"],
    ["an ordinary error", "ReferenceError: total is not defined"],
  ])("%s while the owner has control starts no agent, and the card says so", async (_label, error) => {
    const { harness, rpc, fail, card, readTask, board, taskId, worker, spawned } = await setup();
    await rpc("takeOverTaskLive", { taskId });
    const before = spawned.length;
    await fail(worker, error);
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toHaveLength(before);
    expect(await readTask()).toMatchObject({ stage: "doing", activeThreadId: worker });
    expect((await board()).escalations.filter((e) => e.taskId === taskId)).toHaveLength(0);
    expect(await card()).toMatchObject({ status: "human_active", agentError: expect.stringContaining(error.slice(0, 12)) });
  });

  it("hands back to exactly 1 new agent, with the owner's note, after the old one failed", async () => {
    const { harness, rpc, fail, card, readTask, taskId, worker, spawned } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    await fail(worker, "ReferenceError: total is not defined");
    const before = spawned.length;
    await handBack(harness, session.id, "Signed in as the test user.");
    expect(spawned).toHaveLength(before + 1);
    expect(spawned.at(-1)!.prompt).toContain("Signed in as the test user.");
    expect(await readTask()).toMatchObject({ stage: "doing", activeThreadId: spawned.at(-1)!.id });
    expect(await card()).toBeNull();
  });

  it("a hand-back while no model is available counts: the card closes and an agent starts with the note once one is", async () => {
    const { harness, rpc, fail, card, readTask, taskId, worker, spawned, faults } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    await fail(worker, "ReferenceError: total is not defined");
    faults.spawn = Object.assign(new Error("No model is available"), {
      retryAt: Date.now() + 3_600_000,
      ownerMessage: { ar: "لا يوجد نموذج متاح الآن", en: "No model is available now" },
    });
    const before = spawned.length;
    await handBack(harness, session.id, "Signed in as the test user.");
    expect(await card()).toBeNull();
    expect(await readTask()).toMatchObject({
      stage: "backlog",
      startWait: { code: "provider_wait", en: "No model is available now" },
    });

    faults.spawn = undefined;
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toHaveLength(before);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_660_000 });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toHaveLength(before + 1);
    expect(spawned.at(-1)!.prompt).toContain("Signed in as the test user.");
  });

  it("the card's button stops the agent once, withdraws desktop access and keeps the session open", async () => {
    const { rpc, tool, card, taskId, worker, stopped, revoked } = await setup();
    await tool("hq_worker_request_help", {
      taskId, prompt: "2FA is needed", choices: ["Done"], takeoverKind: "captcha_or_2fa",
    }, "worker");
    stopped.length = 0;
    const res = (await rpc("markTakeoverHumanActive", { takeoverId: (await card())!.id })) as { threadId: string };
    expect(res.threadId).toBe(worker);
    expect(stopped).toEqual([worker]);
    expect(revoked).toEqual([worker]);
    expect(await card()).toMatchObject({ status: "human_active" });
  });

  it("a second request of the agent does not take the control away again", async () => {
    const { rpc, tool, card, taskId } = await setup();
    const ask = () => tool("hq_worker_request_help", {
      taskId, prompt: "2FA is needed", choices: ["Done"], takeoverKind: "captcha_or_2fa",
    }, "worker");
    await ask();
    await rpc("markTakeoverHumanActive", { takeoverId: (await card())!.id });
    await ask();
    expect(await card()).toMatchObject({ status: "human_active" });
  });

  it("a hand-back that does not arrive keeps the card and the note, and a second try works", async () => {
    const { harness, rpc, card, taskId, worker, faults, toWorkers } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    faults.send = new Error("host offline");
    faults.spawn = new Error("host offline");
    await expect(
      handBack(harness, session.id, "The code is saved."),
    ).rejects.toThrow();
    expect(await card()).toMatchObject({ status: "human_active", ownerNote: "The code is saved.", resolvedAt: null });

    faults.send = undefined;
    faults.spawn = undefined;
    await handBack(harness, session.id);
    expect(await card()).toBeNull();
    expect(toWorkers()).toHaveLength(1);
    expect(toWorkers()[0]).toMatchObject({ threadId: worker, text: expect.stringContaining("The code is saved.") });
  });

  it("two presses on the hand-back button send one message", async () => {
    const { harness, rpc, taskId, toWorkers } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    await Promise.all([
      handBack(harness, session.id),
      handBack(harness, session.id),
    ]);
    expect(toWorkers()).toHaveLength(1);
  });

  it("a late press on a closed card does not stop the agent that is working again", async () => {
    const { harness, rpc, card, taskId, stopped } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    await handBack(harness, session.id);
    stopped.length = 0;
    await rpc("markTakeoverHumanActive", { takeoverId: session.id });
    expect(stopped).toEqual([]);
    expect(await card()).toBeNull();
  });

  it("guidance that arrives meanwhile starts nothing and goes along with the hand-back", async () => {
    const { harness, rpc, tool, taskId, worker, spawned, sent, toWorkers } = await setup();
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    const before = spawned.length;
    sent.length = 0;
    const steer = await tool("hq_steer_or_stop_agent", { action: "steer", taskId, message: "Use the staging account." });
    expect(steer).toContain("owner");
    const start = await tool("hq_dispatch_task", { taskId });
    expect(start).toContain("OWNER_HAS_CONTROL");
    await byHand(harness).requestTaskChanges({ taskId, feedback: "Add a screenshot of the result." }).catch(() => undefined);
    expect(spawned).toHaveLength(before);
    expect(sent.filter((s) => s.threadId === worker)).toEqual([]);

    await handBack(harness, session.id);
    expect(spawned).toHaveLength(before);
    expect(toWorkers()).toHaveLength(1);
    expect(toWorkers()[0]!.text).toContain("Use the staging account.");
    expect(toWorkers()[0]!.text).toContain("Add a screenshot of the result.");
  });

  it("Run on a task the owner holds is a hand-back, not a second agent", async () => {
    const { rpc, card, taskId, worker, spawned, toWorkers } = await setup();
    await rpc("takeOverTaskLive", { taskId });
    const before = spawned.length;
    await rpc("dispatchTask", { taskId, force: true });
    expect(spawned).toHaveLength(before);
    expect(toWorkers().map((s) => s.threadId)).toEqual([worker]);
    expect(await card()).toBeNull();
  });

  it("an agent that was starting while the owner stepped in waits for the hand-back", async () => {
    const { harness, rpc, card, readTask, taskId, stopped, spawned, faults, toWorkers } = await setup();
    await rpc("stopTaskAgent", { taskId });
    let release!: () => void;
    faults.spawnGate = new Promise<void>((r) => { release = r; });
    const before = spawned.length;
    const starting = rpc("dispatchTask", { taskId, stepIndex: 1, force: true });
    await waitFor(() => expect(spawned).toHaveLength(before + 1));
    const newWorker = spawned.at(-1)!.id;
    const { session } = (await rpc("takeOverTaskLive", { taskId })) as { session: TakeoverSession };
    release();
    await starting;
    faults.spawnGate = undefined;
    expect((await readTask()).activeThreadId).toBe(newWorker);
    expect(stopped).toContain(newWorker);
    expect((await card())?.status).toBe("human_active");
    await handBack(harness, session.id);
    expect(toWorkers().map((s) => s.threadId)).toEqual([newWorker]);
  });

  it("a card disappears with its task", async () => {
    const { harness, rpc, board, taskId } = await setup();
    await rpc("takeOverTaskLive", { taskId });
    await byHand(harness).deleteTask({ id: taskId });
    expect((await board()).takeoverSessions ?? []).toEqual([]);
  });
});

it("explains in plain words why a session could not be handed over", () => {
  const finished = new Error("TASK_FINISHED: this task is approved and closed");
  expect(ownerErrorText(finished, NOT_TAKEN_OVER, true)).toBe("هذه المهمة انتهت، فلا يوجد وكيل تتسلّم منه.");
  expect(ownerErrorText(finished, NOT_TAKEN_OVER, false)).toBe("This task is finished, so there is no agent to take over from.");
  expect(ownerErrorText(new Error("host offline"), NOT_TAKEN_OVER, true)).toContain("جرّب مرة أخرى");
  expect(ownerErrorText(new Error("host offline"), NOT_TAKEN_OVER, false)).toContain("Try again");
});
