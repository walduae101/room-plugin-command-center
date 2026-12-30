// @vitest-environment node
// Behaviour that only exists once the packages work together; each package tests its own part elsewhere.
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import type { AutoModelPlanEntry } from "../src/shared/ui-model";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearAutonomousContinuationState,
  dispatchTaskStep,
  kickAutoSwarmQueue,
  pauseHiddenProject,
  startOrQueueTask,
  switchAgentModelMidWork,
} from "../src/server/orchestrator";
import { setCachedTelemetryForTest } from "../src/server/provider-telemetry";

const MIN = 60_000;
const DAY = 86_400_000;

type FakeThread = { role: string; status: string; providerId: string; model: string; prompt: string };

/** Fake Cloudroom that keeps its chats, with one project "Shop" (p1) that works by itself. */
function setup() {
  const threads = new Map<string, FakeThread>();
  /** Every attempt to send, also one that Cloudroom answers with an error. */
  const sent: Array<{ threadId: string; text: string }> = [];
  const stopped: string[] = [];
  const hooks: { onSpawn?: (role: string) => Promise<void> | void; onSend?: () => void } = {};
  /** request id -> chat that Cloudroom created although its answer never arrived. */
  const lostStarts = new Map<string, string>();
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: { list: vi.fn(async () => [{ id: "p1", name: "Shop", kind: "standard" }]) },
      threads: {
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          const role = String((args.pluginMetadata as { boardRole?: string })?.boardRole ?? "");
          await hooks.onSpawn?.(role);
          const id = `thr_${threads.size + 1}`;
          threads.set(id, {
            role,
            status: role === "worker" ? "active" : "idle",
            providerId: String(args.providerId ?? ""),
            model: String(args.model ?? ""),
            prompt: String(args.prompt ?? ""),
          });
          return makeThreadResponse({ id, projectId: String(args.projectId), environmentId: `env_${id}` });
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) => {
          const t = threads.get(threadId);
          if (!t) throw new Error("HTTP 404: thread not found");
          return makeThreadResponse({
            id: threadId,
            projectId: "p1",
            environmentId: `env_${threadId}`,
            providerId: t.providerId,
            archivedAt: null,
            deletedAt: null,
            status: t.status,
          } as never);
        }),
        send: vi.fn(async (args: { threadId: string; input: Array<{ text: string }> }) => {
          sent.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
          hooks.onSend?.();
          return { ok: true };
        }),
        stop: vi.fn(async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          const t = threads.get(threadId);
          if (t) t.status = "idle";
          return { ok: true };
        }),
        update: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: "" })),
        experimental_findByRequestId: vi.fn(async ({ requestId }: { requestId: string }) => {
          const threadId = lostStarts.get(requestId);
          return threadId ? { state: "created", threadId, thread: null } : { state: "missing" };
        }),
      },
      environments: { diffFiles: vi.fn(async () => ({ files: [] })) },
    },
  } as never;
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  db.updateProjectProfile({
    projectId: "p1",
    autonomyMode: "full_autonomous",
    status: "active",
    autopilotEnabled: true,
    autoAdvancePipeline: true,
  });
  const newTask = (title = "Fix the checkout button") =>
    db.createTask({ projectId: "p1", title, assignedSeatId: "seat_builder", useSwarm: true });
  const agentOf = (taskId: string) => threads.get(db.getTask(taskId)?.activeThreadId ?? "") ?? null;
  return { room, db, threads, sent, stopped, hooks, lostStarts, newTask, agentOf };
}

const entry = (providerId: string, model: string): AutoModelPlanEntry => ({
  providerId,
  model,
  reasoningEffort: "auto",
  enabled: true,
});
const CODEX = entry("codex", "gpt-6.3-astra");
const CLAUDE = entry("claude-code", "claude-opus-5-5[1m]");
const onlyMyModels = (db: ExecutiveCenterDb, ...plan: AutoModelPlanEntry[]) =>
  db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: plan });
const signedIn = (db: ExecutiveCenterDb, providerId: string, ready = true) =>
  db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, ready });
const outUntil = (db: ExecutiveCenterDb, providerId: string, resetsAtMs: number) =>
  db.upsertProviderHealth({ providerId, status: "blocked", usedPercent: 100, resetsAtMs, ready: true });

beforeEach(() => {
  clearAutonomousContinuationState();
  setCachedTelemetryForTest(null);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a task that waits for a model", () => {
  it("starts as soon as the owner allows another model, not only at the announced hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, threads, newTask, agentOf } = setup();
    const backAt = Date.now() + 6 * DAY;
    onlyMyModels(db, CODEX);
    outUntil(db, "codex", backAt);
    signedIn(db, "claude-code");
    const task = newTask();

    const waiting = await startOrQueueTask(room, db, task.id);
    expect(waiting.stage).toBe("backlog");
    expect(waiting.startWait).toMatchObject({ code: "provider_wait", retryAt: backAt });
    vi.setSystemTime(Date.now() + 20 * MIN);
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([]);
    expect(threads.size).toBe(0);

    onlyMyModels(db, CODEX, CLAUDE);
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([task.id]);
    expect(agentOf(task.id)).toMatchObject({ providerId: "claude-code", model: CLAUDE.model });
  });

  it("waits for the owner's sign-in without a mark against the task or a word to the manager", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, threads, sent, newTask, agentOf } = setup();
    db.updateProjectProfile({ projectId: "p1", gmThreadId: "thr_gm" });
    signedIn(db, "codex", false);
    signedIn(db, "claude-code", false);
    const task = newTask();

    await startOrQueueTask(room, db, task.id);
    for (let i = 0; i < 5; i += 1) {
      vi.setSystemTime(Date.now() + 16 * MIN);
      await kickAutoSwarmQueue(room, db, "p1");
    }
    expect(threads.size).toBe(0);
    expect(sent).toEqual([]);
    expect(db.getTaskStartState(task.id)).toMatchObject({ failures: 0, managerTold: false });
    expect(db.getTask(task.id)).toMatchObject({ lastError: null, startWait: { code: "provider_wait" } });
    expect(db.getTask(task.id)!.startWait!.en).toContain("You are not signed in to any service for models yet");

    signedIn(db, "codex");
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([task.id]);
    expect(agentOf(task.id)?.providerId).toBe("codex");
  });
});

describe("a task whose agent does not start", () => {
  it("is reported to the project manager once, also when Cloudroom confirms the message too late", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, sent, hooks, newTask } = setup();
    signedIn(db, "codex");
    signedIn(db, "claude-code");
    hooks.onSpawn = (role) => {
      if (role === "worker") throw new Error("HTTP 500: could not create the thread");
    };
    hooks.onSend = () => {
      throw new Error("Request timed out after 60000 ms");
    };
    const task = newTask();

    await startOrQueueTask(room, db, task.id);
    for (let i = 0; i < 6; i += 1) {
      vi.setSystemTime(Date.now() + 16 * MIN);
      await kickAutoSwarmQueue(room, db, "p1");
    }
    expect(db.getTaskStartState(task.id).failures).toBeGreaterThan(4);
    expect(sent.filter((m) => m.text.includes("[TASK CANNOT START]"))).toHaveLength(1);
  });
});

describe("a manager who names a model for a running agent", () => {
  async function running() {
    const ctx = setup();
    onlyMyModels(ctx.db, CODEX);
    signedIn(ctx.db, "codex");
    signedIn(ctx.db, "claude-code");
    const task = ctx.newTask();
    await dispatchTaskStep(ctx.room, ctx.db, task.id);
    const switchTo = (providerId: string, model: string) =>
      switchAgentModelMidWork(ctx.room, ctx.db, { taskId: task.id, mode: "specific", providerId, model });
    return { ...ctx, task, switchTo };
  }

  it("stays inside the owner's list", async () => {
    const { db, stopped, task, agentOf, switchTo } = await running();
    const refused = await switchTo(CLAUDE.providerId, CLAUDE.model);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("MODEL_NOT_ALLOWED");
    expect(stopped).toEqual([]);
    expect(agentOf(task.id)).toMatchObject({ providerId: "codex", status: "active" });

    onlyMyModels(db, CODEX, CLAUDE);
    expect(await switchTo(CLAUDE.providerId, CLAUDE.model)).toMatchObject({ ok: true, providerId: "claude-code" });
    expect(agentOf(task.id)?.providerId).toBe("claude-code");
  });

  it("never brings in an uncensored model, also when it is in the list", async () => {
    const { db, stopped, switchTo } = await running();
    const uncensored = entry("uncensored", "uncensored/glm-5-3-flash-uncensored");
    onlyMyModels(db, CODEX, uncensored);
    signedIn(db, "uncensored");
    const res = await switchTo(uncensored.providerId, uncensored.model);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("MODEL_NOT_ALLOWED");
    expect(stopped).toEqual([]);
  });
});

describe("hiding a project", () => {
  function twoProviders() {
    const ctx = setup();
    signedIn(ctx.db, "codex");
    signedIn(ctx.db, "claude-code");
    return ctx;
  }

  it("also stops an agent that is just being created, and its task starts again with the project", async () => {
    const { room, db, threads, stopped, hooks, newTask, agentOf } = twoProviders();
    const task = newTask();
    let answer = () => {};
    const starting = new Promise<void>((started) => {
      hooks.onSpawn = (role) => {
        if (role !== "worker") return;
        started();
        return new Promise<void>((resolve) => (answer = resolve));
      };
    });
    const start = dispatchTaskStep(room, db, task.id);
    await starting;
    expect(await pauseHiddenProject(room, db, "p1")).toBe(0);
    hooks.onSpawn = undefined;
    answer();
    await start;
    expect(stopped).toEqual([...threads.keys()]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", activeThreadId: null });
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([]);

    db.updateProjectProfile({ projectId: "p1", pausedByOwner: false });
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([task.id]);
    expect(agentOf(task.id)?.status).toBe("active");
  });

  it("keeps the place of a task that was at work, also where nothing starts by itself", async () => {
    const { room, db, newTask, agentOf } = twoProviders();
    db.updateProjectProfile({ projectId: "p1", autonomyMode: "supervised", autoAdvancePipeline: false });
    const task = newTask();
    await dispatchTaskStep(room, db, task.id, { ownerExplicit: true });
    expect(await pauseHiddenProject(room, db, "p1")).toBe(1);
    expect(db.getTask(task.id)).toMatchObject({
      stage: "backlog",
      startWait: { code: "paused", asked: true },
    });

    db.updateProjectProfile({ projectId: "p1", pausedByOwner: false });
    expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([task.id]);
    expect(agentOf(task.id)?.status).toBe("active");
  });

  it("stops an agent whose start got lost instead of taking it over later", async () => {
    const { room, db, threads, stopped, lostStarts, newTask } = twoProviders();
    const task = newTask();
    threads.set("thr_lost", { role: "worker", status: "active", providerId: "codex", model: "", prompt: "" });
    lostStarts.set("cc-lost", "thr_lost");
    db.updateTaskStartState(task.id, {
      requests: [{ id: "cc-lost", at: Date.now() - MIN, stepIndex: 1, feedbackIds: [] }],
    });
    await pauseHiddenProject(room, db, "p1");
    expect(stopped).toEqual(["thr_lost"]);
    expect(db.getTaskStartState(task.id).requests).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", activeThreadId: null });
  });
});
