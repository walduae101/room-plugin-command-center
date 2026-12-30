// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import type {
  AutoModelPlanEntry,
  ModelChoiceEntry,
  SmartHarnessPolicy,
} from "../src/shared/ui-model";
import {
  selectAdaptiveModelCandidates,
  selectCrossProviderCriticHint,
} from "../src/server/adaptive-router";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  breakAutonomousProjectDeadlock,
  classifyProviderFailure,
  clearAutonomousContinuationState,
  clearProviderHealthRotationCooldowns,
  dispatchTaskStep,
  ensureExecutiveGmThread,
  ensureProjectGmThread,
  getLiveDeskSnapshot,
  handleThreadEvent,
  kickAutoSwarmQueue,
  reconcileActiveWorkersWithModelController,
  stopTaskAgent,
  switchAgentModelMidWork,
} from "../src/server/orchestrator";
import {
  L1_TIMEOUT_MS,
  L2_TIMEOUT_MS,
  cancelAllEscalationTimers,
  ensureOperationalProjectGmThread,
  raiseWorkerObstacle,
  sweepTimedOutEscalations,
} from "../src/server/escalations";
import { runPreflightCheck } from "../src/server/preflight";
import { clearWatchdogState, runWatchdogSweep } from "../src/server/watchdog";
import {
  classifyModelTier,
  clearAccountTelemetryStateForTest,
  discoverAllProviderCatalogs,
  getActiveAntigravityBucketCooldown,
  markAntigravityBucketCooldown,
  refreshProviderTelemetry,
  setCachedTelemetryForTest,
} from "../src/server/provider-telemetry";
import { completeWithAiServicesFailover } from "../src/server/critic";
import { clearRightsRequestState, readAsRights } from "../src/server/proof-of-rights";
import { START_RETRY_MINUTES } from "../src/server/task-start";
import { findNoModelReason, readThreadModel, syncUnifiedModelController } from "../src/server/unified-model-controller";
import { REAL_MODELS, providersDouble } from "./models-fixture";

const MIN = 60_000;
const DAY = 86_400_000;

type SpawnArgs = {
  providerId?: string;
  model?: string;
  reasoningLevel?: string;
  pluginMetadata?: Record<string, unknown>;
};

/**
 * Room double that keeps the launched threads. As in Cloudroom, a thread names its provider but not
 * its model: that is only in its execution options (`models`), and those of the last turn.
 */
function fakeRoom(
  opts: {
    onSpawn?: (args: SpawnArgs, count: number) => Error | null | undefined;
    complete?: (args: { model?: string; timeoutMs?: number }) => Promise<unknown>;
    config?: unknown;
    accounts?: Record<string, unknown[]>;
    /** Cloudroom's own list of providers; without it Cloudroom does not answer. */
    providerStates?: () => Array<{ providerId: string; displayName: string; status: string }>;
    /** What an agent wrote last, and what its chat did. */
    output?: string;
    timeline?: () => Promise<{ rows: unknown[] }>;
    refusalCheck?: () => Promise<{ refused: boolean }>;
    providers?: ReturnType<typeof providersDouble>;
  } = {},
) {
  const spawned: string[] = [];
  const sent: string[] = [];
  const roles: string[] = [];
  const updated: Array<Record<string, unknown>> = [];
  const savedDefaults: string[] = [];
  const published: Array<Record<string, unknown>> = [];
  const threads = new Map<string, Record<string, unknown>>();
  const models = new Map<string, string>();
  const children: string[] = [];
  let config = opts.config as { generalSettings: Record<string, unknown> } | undefined;
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: {
      publish: (_channel: string, payload: Record<string, unknown>) => {
        published.push(payload);
      },
    },
    experimental_aiServices: {
      complete: opts.complete ?? (async () => { throw new Error("no AI service in this test"); }),
    },
    sdk: {
      threads: {
        spawn: async (args: SpawnArgs) => {
          spawned.push(`${args.providerId ?? "cloudroom-default"}/${args.model ?? ""}`);
          roles.push(String(args.pluginMetadata?.boardRole ?? ""));
          const err = opts.onSpawn?.(args, spawned.length);
          if (err) throw err;
          const id = `thr_${threads.size + 1}`;
          threads.set(id, {
            id,
            status: "idle",
            providerId: args.providerId,
            archivedAt: null,
            deletedAt: null,
          });
          if (args.model) models.set(id, args.model);
          return { id, environmentId: "env_1" };
        },
        defaultExecutionOptions: async ({ threadId }: { threadId: string }) =>
          models.has(threadId)
            ? {
                model: models.get(threadId)!,
                permissionMode: "auto",
                reasoningLevel: "high",
                serviceTier: "default",
                source: "client/turn/requested",
              }
            : null,
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: children })),
        }),
        update: async (args: Record<string, unknown>) => {
          updated.push(args);
          return args;
        },
        get: async ({ threadId }: { threadId: string }) => threads.get(threadId) ?? null,
        list: async () => [],
        stop: async () => undefined,
        send: async ({ input }: { input?: Array<{ text?: string }> }) => {
          sent.push((input ?? []).map((i) => i.text ?? "").join("\n"));
        },
        archive: async () => undefined,
        output: async () => ({ output: opts.output ?? "" }),
        timeline: opts.timeline ?? (async () => ({ rows: [] })),
        events: { list: async () => [] },
        interactions: { list: async () => [] },
      },
      plugins: {
        callRpc: async ({ input }: { input?: { provider?: string } }) =>
          opts.accounts?.[input?.provider ?? ""] ?? null,
      },
      system: {
        ...(opts.providerStates
          ? { providerStates: async () => ({ providers: opts.providerStates!() }) }
          : {}),
        usageLimits: async () => ({}),
        config: async () => config ?? null,
        updateGeneralSettings: async (patch: Record<string, unknown>) => {
          savedDefaults.push(String(patch.defaultProviderId));
          if (config) config = { generalSettings: { ...config.generalSettings, ...patch } };
          return {};
        },
      },
      providers: opts.providers ?? { models: async () => ({}), list: async () => [] },
      cloudroom: {
        status: async () => ({ ready: true, planUsage: null }),
        refusalCheck: opts.refusalCheck ?? (async () => ({ refused: true })),
      },
      projects: { list: async () => [{ id: "personal", name: "Personal", kind: "personal" }] },
    },
  } as unknown as RoomPluginApi;
  return { room, spawned, sent, roles, updated, savedDefaults, published, threads, models, children };
}

const entry = (providerId: string, model: string): AutoModelPlanEntry => ({
  providerId,
  model,
  reasoningEffort: "auto",
  enabled: true,
});
const CODEX = entry("codex", "gpt-6.3-astra");
const CLAUDE = entry("claude-code", "claude-opus-5-5[1m]");
const GEMINI = entry("acp-antigravity", "gemini-4-neon");
const UNCENSORED = entry("uncensored", "uncensored/glm-5-3-flash-uncensored");
const CREDIT = entry("cloudroom-agent", "gpt-6.3-astra");
const ON_CODEX = "codex/gpt-6.3-astra";
const ON_CLAUDE = "claude-code/claude-opus-5-5[1m]";
const ON_GEMINI = "acp-antigravity/gemini-4-neon";
const ON_UNCENSORED = "uncensored/uncensored/glm-5-3-flash-uncensored";
const ON_CREDIT = "cloudroom-agent/gpt-6.3-astra";
/** Antigravity's second quota: its Claude models are counted apart from Gemini. */
const OPUS = entry("acp-antigravity", "claude-opus-5-5");
const ON_OPUS = "acp-antigravity/claude-opus-5-5";

function setup(plan: AutoModelPlanEntry[], extra: Partial<SmartHarnessPolicy> = {}): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous", status: "active" });
  // Both begin switched off for a new user.
  db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: true, syncCloudroomDefaultProvider: true, autoModelPlanMode: "strict_allowlist", autoModelPlan: plan, ...extra });
  return db;
}

const weekly = (usedPercent: number, resetsAtMs: number) => ({
  label: "Weekly limit",
  usedPercent,
  remainingPct: 100 - usedPercent,
  resetsAtMs,
  windowDurationMs: 7 * DAY,
  hoursLeft: null,
  daysLeft: null,
});
const healthy = (db: ExecutiveCenterDb, providerId: string) =>
  db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
const exhausted = (db: ExecutiveCenterDb, providerId: string, resetsAtMs = Date.now() + 6 * DAY) =>
  db.upsertProviderHealth({
    providerId,
    status: "blocked",
    usedPercent: 100,
    resetsAtMs,
    reason: "Weekly limit reached",
    windows: [weekly(100, resetsAtMs)],
    ready: true,
  });
const health = (db: ExecutiveCenterDb, providerId: string) =>
  db.listProviderHealth().find((h) => h.providerId === providerId)!;
const newTask = (db: ExecutiveCenterDb, title = "Fix the checkout button") =>
  db.createTask({ projectId: "p1", title, assignedSeatId: "seat_builder", useSwarm: true });
/** A model pool of an agent's or a GM's own. */
const own = (...entries: AutoModelPlanEntry[]): ModelChoiceEntry[] =>
  entries.map((e) => ({ providerId: e.providerId, model: e.model, reasoningLevel: "high", permissionMode: null }));
const select = (
  db: ExecutiveCenterDb,
  extra: Partial<Parameters<typeof selectAdaptiveModelCandidates>[1]> = {},
) => {
  const selection = selectAdaptiveModelCandidates(db, {
    seatId: "seat_builder",
    projectId: "p1",
    riskLevel: "medium",
    attemptIndex: 0,
    ...extra,
  });
  return { ...selection, models: selection.candidates.map((c) => `${c.providerId}/${c.model}`) };
};
/** Starts a worker for a new task; a refusal to start is a valid outcome. */
async function startWorker(room: RoomPluginApi, db: ExecutiveCenterDb, title?: string) {
  const task = newTask(db, title);
  await dispatchTaskStep(room, db, task.id, { force: true }).catch(() => undefined);
  return db.getTask(task.id)!;
}
const cloudroomConfig = (defaultProviderId: string, hiddenProviderIds: string[] = []) => ({
  generalSettings: {
    defaultMachineAccess: null,
    defaultProviderId,
    hiddenProviderIds,
    machineGitCredentialsEnabled: true,
    machineServerUrl: null,
    managedBranchPrefix: "room/",
    showDiagnosticEvents: false,
    showKeyboardHints: true,
    steerActiveThreadOnEnter: false,
    streamerMode: false,
    telemetryEnabled: true,
  },
});

beforeEach(() => {
  clearAutonomousContinuationState();
  clearWatchdogState();
  cancelAllEscalationTimers();
  clearProviderHealthRotationCooldowns();
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a provider stays blocked until its real reset, and no longer", () => {
  it("a worker's usage-limit error without a reset keeps the weekly reset that is already known", async () => {
    const db = setup([CODEX, CLAUDE]);
    const reset = Date.now() + 6 * DAY;
    exhausted(db, "codex", reset);
    healthy(db, "claude-code");
    const task = newTask(db);
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_x" }, "owner");

    await handleThreadEvent(fakeRoom().room, db, "failed", "thr_x", "You've hit your usage limit", {
      category: "rate-limit",
      providerId: "codex",
    });

    expect(health(db, "codex").resetsAtMs).toBe(reset);
    expect(health(db, "codex").reason).toBe("Weekly limit reached");
    const later = Date.now() + 11 * MIN;
    expect(db.isProviderHealthy("codex", later)).toBe(false);
    expect(db.clearExpiredProviderBlocks(later)).toEqual([]);
  });

  it("the reviewer believes the reset its 429 states instead of guessing 10 minutes, and asks nobody whose week is used up", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    healthy(db, "claude-code");
    const asked: string[] = [];
    const { room } = fakeRoom({
      complete: async (args) => {
        asked.push(args.model!);
        if (args.model === ON_CODEX) throw new Error("429 You've hit your usage limit. Try again in 3 days");
        return { ok: true };
      },
    });
    const review = () =>
      completeWithAiServicesFailover(room, db, {
        prompt: "Review",
        outputSchema: {},
        reasoningEffort: "medium",
        timeoutMs: 1000,
        logLabel: "Critic",
      });

    const before = Date.now();
    await review();
    expect(asked).toEqual([ON_CODEX, ON_CLAUDE]);
    expect(health(db, "codex").status).toBe("blocked");
    expect(health(db, "codex").resetsAtMs).toBeGreaterThanOrEqual(before + 3 * DAY);

    // A full weekly window counts even while the row still says "allowed".
    const other = setup([CODEX, CLAUDE]);
    other.upsertProviderHealth({ providerId: "codex", status: "allowed", windows: [weekly(100, before + 6 * DAY)], ready: true });
    healthy(other, "claude-code");
    asked.length = 0;
    await completeWithAiServicesFailover(room, other, {
      prompt: "Review",
      outputSchema: {},
      reasoningEffort: "medium",
      timeoutMs: 1000,
      logLabel: "Critic",
    });
    expect(asked).toEqual([ON_CLAUDE]);
  });

  it("the latest known reset wins and the default is only used when nothing is known", () => {
    const db = setup([CODEX]);
    const now = Date.now();
    const cooldown = (resetsAtMs: number | null) =>
      db.recordProviderCooldown({ providerId: "codex", resetsAtMs, defaultCooldownMs: 10 * MIN, reason: "429", now });

    cooldown(null);
    expect(health(db, "codex").resetsAtMs).toBe(now + 10 * MIN);
    cooldown(now + 3 * DAY);
    expect(health(db, "codex").resetsAtMs).toBe(now + 3 * DAY);
    cooldown(now + 5 * MIN);
    expect(health(db, "codex").resetsAtMs).toBe(now + 3 * DAY);
  });

  it("a limit signal that carries no reset time keeps the reset of the running block", () => {
    const db = setup([CODEX]);
    const reset = Date.now() + 3 * DAY;
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: reset, ready: true });
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: null });
    expect(health(db, "codex").resetsAtMs).toBe(reset);
    // A real "available again" still clears it.
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", resetsAtMs: null });
    expect(health(db, "codex").resetsAtMs).toBeNull();
    expect(health(db, "codex").pacingRegime).toBe("unknown");
  });

  it("a guessed cooldown that ends while the week is still used up moves to the week's reset", () => {
    const db = setup([CODEX]);
    const now = Date.now();
    const reset = now + 6 * DAY;
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: now - MIN,
      windows: [weekly(100, reset)],
      ready: true,
    });

    expect(db.isProviderHealthy("codex", now)).toBe(false);
    expect(db.clearExpiredProviderBlocks(now)).toEqual([]);
    expect(health(db, "codex").status).toBe("blocked");
    expect(health(db, "codex").resetsAtMs).toBe(reset);
    expect(db.clearExpiredProviderBlocks(reset + 1)).toEqual(["codex"]);
    expect(db.isProviderHealthy("codex", reset + 1)).toBe(true);
  });

  it("one used-up Antigravity quota does not block the other one", () => {
    const db = setup([CODEX]);
    const now = Date.now();
    const opus = { ...weekly(100, now + 5 * DAY), label: "Claude (3P) weekly" };
    const gemini = { ...weekly(20, now + 5 * DAY), label: "Gemini weekly" };
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", windows: [gemini, opus], ready: true });

    db.recordProviderCooldown({
      providerId: "acp-antigravity",
      defaultCooldownMs: 4 * MIN,
      reason: "503",
      now,
    });

    expect(health(db, "acp-antigravity").resetsAtMs).toBe(now + 4 * MIN);
  });

  it("a shorter Antigravity cooldown never replaces a longer one", () => {
    const reset = Date.now() + 5 * DAY;
    markAntigravityBucketCooldown("3p", reset);
    markAntigravityBucketCooldown("3p", null, 10 * MIN);
    expect(getActiveAntigravityBucketCooldown("3p")).toBe(reset);
  });

  it("a cooldown that has ended stays ended when no fresh usage arrives", async () => {
    const db = setup([CLAUDE]);
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "blocked",
      resetsAtMs: Date.now() - MIN,
      reason: "Auto cooldown (provider_unavailable): 503",
      ready: true,
    });
    const { room, published } = fakeRoom();

    await refreshProviderTelemetry(room, db, { force: true });

    expect(db.isProviderHealthy("claude-code")).toBe(true);
    expect(health(db, "claude-code").status).not.toBe("blocked");
    expect(health(db, "claude-code").pacingRegime).not.toBe("blocked");
    expect(health(db, "claude-code").reason).toBe("");
    // Nothing measured the quota, so nobody may announce that it is back.
    expect(published).toEqual([]);
    expect(db.getSnapshot().activity.some((a) => a.kind === "provider_quota_recovered")).toBe(false);
  });

  it("a used-up window whose reset has passed no longer blocks the provider", async () => {
    const db = setup([CLAUDE]);
    exhausted(db, "claude-code", Date.now() - MIN);

    await refreshProviderTelemetry(fakeRoom().room, db, { force: true });

    expect(health(db, "claude-code").status).not.toBe("blocked");
    expect(db.isProviderHealthy("claude-code")).toBe(true);
  });

  it("a block without any known reset ends after 10 minutes, also across telemetry refreshes", async () => {
    const db = setup([CLAUDE]);
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "claude-code", status: "blocked", reason: "Limit reached", updatedAt: now, ready: true });

    expect(db.isProviderHealthy("claude-code", now + MIN)).toBe(false);
    await refreshProviderTelemetry(fakeRoom().room, db, { force: true, now: now + 5 * MIN });
    expect(db.isProviderHealthy("claude-code", now + 5 * MIN)).toBe(false);
    expect(db.clearExpiredProviderBlocks(now + 9 * MIN)).toEqual([]);
    expect(db.clearExpiredProviderBlocks(now + 11 * MIN)).toEqual(["claude-code"]);
    expect(db.isProviderHealthy("claude-code", now + 11 * MIN)).toBe(true);
  });

  it("a fresh check that still shows a full window keeps the block with that window's reset", async () => {
    const db = setup([CODEX]);
    const now = Date.now();
    const reset = now + 5 * DAY;
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: now - MIN, reason: "429", ready: true });
    const { room } = fakeRoom({
      accounts: {
        codex: [
          { id: "a1", name: "Main", plan: "pro", inUse: true, windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: reset }] },
        ],
      },
    });

    await refreshProviderTelemetry(room, db, { force: true });

    expect(health(db, "codex").status).toBe("blocked");
    expect(health(db, "codex").resetsAtMs).toBe(reset);
    expect(db.isProviderHealthy("codex")).toBe(false);
  });
});

describe("a fault of the host never counts against a provider", () => {
  // The first 3 are real texts from the owner's log (27 December).
  const HOST_FAULTS = [
    "Command turn.submit failed: JSON-RPC request timed out: turn/start",
    "Command thread.start failed: JSON-RPC request timed out: turn/start",
    'RoomHttpError: HTTP 502: The "project-checkout" environment provider (plugin "environment-project-checkout") failed to validate the request: timed out',
    "TypeError: fetch failed",
    "Host daemon is not connected",
    "Error: socket hang up",
    "WebSocket connection closed before the turn started",
    "read ECONNRESET",
  ];

  it.each(HOST_FAULTS)("a failed turn with '%s' keeps the provider available and retries on it", async (msg) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const db = setup([CLAUDE, CODEX]);
    healthy(db, "claude-code");
    healthy(db, "codex");
    const { room, spawned } = fakeRoom();
    const task = newTask(db);
    await dispatchTaskStep(room, db, task.id, { force: true });
    expect(spawned).toEqual(["claude-code/claude-opus-5-5[1m]"]);

    await handleThreadEvent(room, db, "failed", db.getTask(task.id)!.activeThreadId!, msg, null);
    // A host that could not even start the turn gets a pause before the same step is tried again.
    await vi.advanceTimersByTimeAsync(START_RETRY_MINUTES[0] * MIN);
    await kickAutoSwarmQueue(room, db, "p1");

    expect(health(db, "claude-code").status).toBe("allowed");
    expect(spawned).toEqual(["claude-code/claude-opus-5-5[1m]", "claude-code/claude-opus-5-5[1m]"]);
    // The model did not fail either, so its record stays clean.
    expect(db.getModelOutcomeStatsMap().size).toBe(0);
  });

  it("a host fault in a GM chat neither blocks the provider nor replaces the chat", async () => {
    const db = setup([CLAUDE, CODEX]);
    healthy(db, "claude-code");
    healthy(db, "codex");
    db.updateProjectProfile({ projectId: "p1", gmThreadId: "thr_pgm" });
    const { room, spawned } = fakeRoom();
    await handleThreadEvent(room, db, "failed", "thr_pgm", HOST_FAULTS[0], { providerId: "claude-code" });
    expect(health(db, "claude-code").status).toBe("allowed");
    expect(spawned).toEqual([]);
  });

  it("a full disk or a missing step result does not move the work to another provider", async () => {
    for (const msg of [
      "ENOSPC: no space left on device, write",
      "HTTP 504: Timed out waiting for command result (step: host.list_files)",
    ]) {
      expect(classifyProviderFailure(msg)).toBe("workspace_or_env");
    }
    const db = setup([CLAUDE, CODEX]);
    healthy(db, "claude-code");
    healthy(db, "codex");
    const { room, spawned } = fakeRoom();
    const task = newTask(db);
    await dispatchTaskStep(room, db, task.id, { force: true });
    await handleThreadEvent(
      room,
      db,
      "failed",
      db.getTask(task.id)!.activeThreadId!,
      "HTTP 504: Timed out waiting for command result (step: host.list_files)",
      null,
    );
    expect(spawned.slice(0, 2)).toEqual(["claude-code/claude-opus-5-5[1m]", "claude-code/claude-opus-5-5[1m]"]);
  });

  it("still sees the provider's own fault inside a host message", () => {
    expect(classifyProviderFailure("Command turn.submit failed: You've hit your usage limit")).toBe("quota_or_rate_limit");
    expect(classifyProviderFailure("Command thread.start failed: 401 Unauthorized")).toBe("provider_unavailable");
    expect(classifyProviderFailure("Command turn.submit failed: overloaded_error")).toBe("provider_unavailable");
    expect(classifyProviderFailure("socket hang up", { category: "stream-disconnected" })).toBe("provider_unavailable");
    expect(classifyProviderFailure("HTTP 503 Service Unavailable")).toBe("provider_unavailable");
    expect(
      classifyProviderFailure("HTTP 400 Bad Request: model is not available (step: thread create)"),
    ).toBe("invalid_model_or_effort");
  });
});

describe("smart balance ranks models by their real strength and history", () => {
  it("reads 'mini' as a part of the name, not as letters inside 'gemini'", () => {
    expect(classifyModelTier("acp-antigravity", "gemini-4-neon")).toBe("frontier");
    expect(classifyModelTier("codex", "gpt-6-mini")).toBe("economy");
    expect(classifyModelTier("acp-antigravity", "gemini-3.5-pro")).toBe("standard");
    expect(classifyModelTier("acp-antigravity", "gemini-4-flash")).toBe("economy");
  });

  it("finds the results of a model whatever effort it ran with", () => {
    const db = setup([CLAUDE]);
    const task = newTask(db);
    const record = (modelKey: string, outcome: "passed" | "failed") =>
      db.recordModelOutcome({ projectId: "p1", taskId: task.id, seatId: "seat_builder", modelKey, outcome });
    record("claude-code/claude-opus-5-5[1m] (high)", "failed");
    record("claude-code/claude-opus-5-5[1m] (xhigh)", "failed");
    record("claude-code/claude-opus-5-5[1m]", "passed");
    record("codex/gpt-6.3-astra (high) [project override]", "passed");

    const stats = db.getModelOutcomeStatsMap("seat_builder");
    expect(stats.get("claude-code/claude-opus-5-5[1m]")).toMatchObject({ passed: 1, failed: 2 });
    expect(stats.get("codex/gpt-6.3-astra")).toMatchObject({ passed: 1, failed: 0 });
  });
});

describe("only the owner's list does ordinary work", () => {
  it.each([
    { order: "ranked first", plan: [UNCENSORED, CLAUDE], claudeWorks: true },
    { order: "ranked last, the others used up", plan: [CLAUDE, UNCENSORED], claudeWorks: false },
  ])("an uncensored model $order never gets an ordinary task, whatever its switch says", async ({ plan, claudeWorks }) => {
    for (const allowCloudCreditsForUncensored of [true, false]) {
      const db = setup(plan, { allowCloudCreditsForUncensored });
      healthy(db, "uncensored");
      if (claudeWorks) healthy(db, "claude-code");
      else exhausted(db, "claude-code");
      const { room, spawned } = fakeRoom({ config: cloudroomConfig("claude-code") });

      await startWorker(room, db);
      await syncUnifiedModelController(room, db);

      expect(spawned).toEqual(claudeWorks ? [ON_CLAUDE] : []);
      expect(select(db).models).not.toContain(ON_UNCENSORED);
      expect(db.getUnifiedModelControllerState().effectiveProviderId).toBe("claude-code");
    }
  });

  it("'Cloud agents' off keeps Cloudroom credits out of ordinary work and out of new chats", async () => {
    const db = setup([CODEX, CREDIT], { allowCloudCreditsForStandardTasks: false });
    exhausted(db, "codex");
    healthy(db, "cloudroom-agent");
    const { room, spawned, savedDefaults } = fakeRoom({ config: cloudroomConfig("codex") });

    await startWorker(room, db);
    await syncUnifiedModelController(room, db);

    expect(spawned).toEqual([]);
    expect(savedDefaults).toEqual([]);
    expect(db.getUnifiedModelControllerState().effectiveProviderId).toBe("codex");
  });

  it("'Cloud agents' on makes credits the last resort, even when they stand first in the list", async () => {
    const db = setup([CREDIT, CODEX], { allowCloudCreditsForStandardTasks: true });
    healthy(db, "codex");
    healthy(db, "cloudroom-agent");
    const { room, spawned } = fakeRoom();

    expect(select(db).models).toEqual([ON_CODEX, ON_CREDIT]);
    // Smart balance prefers a provider with quota left over, but never at the price of credits.
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 90, pacingRegime: "conserve", ready: true });
    expect(select(db, { riskLevel: "critical" }).models[0]).toBe(ON_CODEX);
    await startWorker(room, db);
    exhausted(db, "codex");
    await startWorker(room, db, "Fix the footer");
    expect(spawned).toEqual([ON_CODEX, ON_CREDIT]);
  });

  it("an uncensored model in the list still answers after the safety refusals", async () => {
    const db = setup([CODEX, UNCENSORED, CLAUDE]);
    for (const id of ["codex", "claude-code", "uncensored"]) healthy(db, id);
    const { room, spawned } = fakeRoom();
    const task = await startWorker(room, db);
    for (const providerId of ["codex", "claude-code"]) {
      await handleThreadEvent(room, db, "failed", db.getTask(task.id)!.activeThreadId!, "Refused", {
        category: "policy",
        providerId,
      });
    }
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE, ON_UNCENSORED]);
  });

  it.each([
    [
      "the agent",
      (db: ExecutiveCenterDb) =>
        db.upsertSeat({ id: "seat_builder", name: "Builder", role: "Builder", modelMode: "custom", modelPool: own(GEMINI) }),
      "seat_auto",
    ],
    [
      "the agent in this project",
      (db: ExecutiveCenterDb) =>
        db.upsertProjectSeatOverride({ projectId: "p1", seatId: "seat_builder", modelMode: "custom", modelPool: own(GEMINI) }),
      "project_auto",
    ],
  ] as const)("a model saved for %s is skipped when it is not in the list, and the result says why", async (_who, save, source) => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    save(db);
    const { room, spawned } = fakeRoom();

    const selection = select(db);
    expect(selection.models).toEqual([ON_CODEX, ON_CLAUDE]);
    expect(selection.source).toBe(source);
    expect(selection.ignoredChoices).toEqual([
      { providerId: "acp-antigravity", model: "gemini-4-neon", reason: "not_in_list" },
    ]);
    expect(selection.routingReason).toContain("gemini-4-neon");

    const task = await startWorker(room, db);
    await dispatchTaskStep(room, db, task.id, { stepIndex: 1, force: true });
    await dispatchTaskStep(room, db, task.id, { stepIndex: 2, force: true });
    expect(spawned).toEqual([ON_CODEX, ON_CODEX, ON_CODEX]);
    expect(
      db.getSnapshot().activity.some((a) => a.taskId === task.id && /gemini-4-neon.* was not used, because your settings do not allow it/.test(a.summary)),
    ).toBe(true);
  });

  it.each([
    [
      "the Executive GM",
      (db: ExecutiveCenterDb) =>
        db.upsertSeat({ id: "seat_gm", name: "GM", role: "General Manager", modelMode: "custom", modelPool: own(GEMINI) }),
      (room: RoomPluginApi, db: ExecutiveCenterDb) => ensureExecutiveGmThread(room, db, { forceRecreate: true }),
    ],
    [
      "all project GMs",
      (db: ExecutiveCenterDb) => db.setAllProjectsGmDefault({ mode: "custom", modelPool: own(GEMINI) }),
      (room: RoomPluginApi, db: ExecutiveCenterDb) => ensureProjectGmThread(room, db, "p1", { forceRecreate: true }),
    ],
    [
      "one project's GM",
      (db: ExecutiveCenterDb) => db.updateProjectProfile({ projectId: "p1", gmMode: "custom", gmModelPool: own(GEMINI) }),
      (room: RoomPluginApi, db: ExecutiveCenterDb) => ensureProjectGmThread(room, db, "p1", { forceRecreate: true }),
    ],
    [
      "one project's GM without a model name",
      (db: ExecutiveCenterDb) => db.updateProjectProfile({ projectId: "p1", gmMode: "custom", gmProviderId: "acp-antigravity" }),
      (room: RoomPluginApi, db: ExecutiveCenterDb) => ensureProjectGmThread(room, db, "p1", { forceRecreate: true }),
    ],
  ] as const)("a model saved for %s is skipped when it is not in the list", async (_who, save, start) => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    save(db);
    const { room, spawned } = fakeRoom();
    await start(room, db);
    expect(spawned).toEqual([ON_CODEX]);
  });

  it("an agent's own choice from the list keeps its place, and only its unlisted part is skipped", () => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    db.upsertProjectSeatOverride({
      projectId: "p1",
      seatId: "seat_builder",
      modelMode: "custom",
      modelPool: own(GEMINI, CLAUDE),
    });
    const selection = select(db);
    expect(selection.models).toEqual([ON_CLAUDE, ON_CODEX]);
    expect(selection.source).toBe("project_custom");
    expect(selection.ignoredChoices?.map((c) => c.model)).toEqual(["gemini-4-neon"]);
  });

  it("what he chose for one project does its work there, its manager's too, and changes no other project", async () => {
    const db = setup([CODEX, CLAUDE, GEMINI]);
    db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }, { id: "p2", name: "Blog", kind: "standard" }]);
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    const first = (projectId = "p1", extra = {}) => select(db, { projectId, ...extra }).models[0];
    const manager = { seatId: "seat_gm", isGm: true, gmScope: "project" } as const;
    const others = [first("p2"), first("p2", manager)];
    const gemini = { on: true, pool: own(GEMINI) };
    db.updateProjectProfile({ projectId: "p1", ownModels: gemini });

    expect([first(), first("p1", manager)]).toEqual([ON_GEMINI, ON_GEMINI]);
    expect([first("p2"), first("p2", manager)]).toEqual(others);
    const { room, spawned } = fakeRoom();
    await ensureOperationalProjectGmThread(room, db, "p1");
    await ensureProjectGmThread(room, db, "p1", { forceRecreate: true });
    expect(spawned).toEqual([ON_GEMINI, ON_GEMINI]);

    // An agent with a choice of its own in this project keeps it, and one that follows his list there does too.
    db.upsertProjectSeatOverride({ projectId: "p1", seatId: "seat_builder", modelMode: "custom", modelPool: own(CLAUDE) });
    expect(first()).toBe(ON_CLAUDE);
    db.upsertProjectSeatOverride({ projectId: "p1", seatId: "seat_builder", modelMode: "auto" });
    expect(db.resolveSeatExecutionSpec("seat_builder", "p1")).toMatchObject({ source: "project_auto", choices: [] });
    db.resetProjectSeatOverrides("p1");
    // So does an agent that belongs to this project alone.
    const painter = db.upsertSeat({ name: "Painter", role: "Pictures", scope: "project", projectId: "p1", modelMode: "custom", modelPool: own(CLAUDE) });
    expect(first("p1", { seatId: painter.id })).toBe(ON_CLAUDE);

    // Copied, it holds there as well. Switched off, his models wait and nothing else changes.
    db.copyProjectModelConfig("p1", "p2");
    expect(db.getProject("p2")!.ownModels).toMatchObject(gemini);
    db.updateProjectProfile({ projectId: "p1", ownModels: { ...gemini, on: false } });
    expect(first()).toBe(others[0]);
    expect(db.getProject("p1")!.ownModels).toMatchObject({ on: false, pool: [{ model: GEMINI.model }] });
    db.updateProjectProfile({ projectId: "p1", ownModels: null });
    expect(db.getProject("p1")!.ownModels ?? null).toBeNull();
  });

  it("the list also holds while Smart Harness is off", () => {
    const db = setup([CODEX, CLAUDE], { enabled: false });
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    db.upsertProjectSeatOverride({ projectId: "p1", seatId: "seat_builder", modelMode: "custom", modelPool: own(GEMINI) });
    expect(select(db).models).toEqual([ON_CODEX, ON_CLAUDE]);
    // The agent's own listed model is used up: the rest of the list takes over.
    db.upsertProjectSeatOverride({ projectId: "p1", seatId: "seat_builder", modelMode: "custom", modelPool: own(CODEX) });
    exhausted(db, "codex");
    expect(select(db).models).toEqual([ON_CLAUDE]);
  });

  it.each([
    ["empty", []],
    ["fully paused", [{ ...CODEX, enabled: false }, { ...CLAUDE, enabled: false }]],
    ["left with an uncensored model only", [UNCENSORED]],
  ] as const)("a list that is %s starts nothing instead of using every provider", async (_state, plan) => {
    const db = setup([...plan]);
    for (const id of ["codex", "claude-code", "acp-antigravity", "uncensored"]) healthy(db, id);
    const complete = vi.fn(async () => ({ ok: true }));
    const { room, spawned, savedDefaults } = fakeRoom({ complete, config: cloudroomConfig("claude-code") });

    await startWorker(room, db);
    await ensureProjectGmThread(room, db, "p1", { forceRecreate: true }).catch(() => undefined);
    await ensureExecutiveGmThread(room, db, { forceRecreate: true }).catch(() => undefined);
    await completeWithAiServicesFailover(room, db, {
      prompt: "Review",
      outputSchema: {},
      reasoningEffort: "medium",
      timeoutMs: 1000,
      logLabel: "Critic",
    }).catch(() => undefined);
    const state = await syncUnifiedModelController(room, db);

    expect(select(db).models).toEqual([]);
    expect(spawned).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    expect(savedDefaults).toEqual([]);
    expect(state).toMatchObject({ exclusiveListEmpty: true, noModelAvailable: true, effectiveProviderId: null });
    expect(db.getUnifiedModelControllerState().exclusiveListEmpty).toBe(true);
  });

  it("the reviewer uses only listed models, never uncensored or switched-off credit models", async () => {
    const db = setup([UNCENSORED, CREDIT, CLAUDE]);
    for (const id of ["codex", "claude-code", "uncensored", "cloudroom-agent"]) healthy(db, id);
    const asked: string[] = [];
    const { room } = fakeRoom({ complete: async (args) => (asked.push(String(args.model)), { ok: true }) });
    await completeWithAiServicesFailover(room, db, {
      prompt: "Review",
      outputSchema: {},
      reasoningEffort: "medium",
      timeoutMs: 1000,
      logLabel: "Critic",
    });
    expect(asked).toEqual([ON_CLAUDE]);
    expect(selectCrossProviderCriticHint(db, "claude-code")).toBeNull();
    expect(selectCrossProviderCriticHint(db, "codex")).toBe("claude-code");
  });

  it("whoever waits for an answer gets the first one, and no slow model keeps the others from their turn", async () => {
    const db = setup([CODEX, CLAUDE, GEMINI]);
    for (const id of ["codex", "claude-code", "acp-antigravity"]) healthy(db, id);
    vi.useFakeTimers({ now: Date.now() });
    try {
      /** Each model answers after its seconds; one that is an error fails after 1 second. */
      const ask = async (models: Array<number | Error>, isWaitedFor = true) => {
        const [startedAt, asked] = [Date.now(), [] as number[]];
        const { room } = fakeRoom({
          complete: ({ timeoutMs }) => {
            const model = models[asked.length]!;
            asked.push(Date.now() - startedAt);
            return new Promise((resolve, reject) => {
              const seconds = typeof model === "number" ? model : 1;
              if (seconds * 1_000 >= timeoutMs!) setTimeout(() => reject(new Error("timed out")), timeoutMs);
              else setTimeout(() => (typeof model === "number" ? resolve(`after ${model}`) : reject(model)), seconds * 1_000);
            });
          },
        });
        const answer = completeWithAiServicesFailover(room, db, {
          prompt: "Read", outputSchema: {}, reasoningEffort: "low", timeoutMs: isWaitedFor ? 45_000 : 25_000, isWaitedFor, logLabel: "Reader",
        }).catch((err: Error) => err.message);
        let took = 0;
        void answer.then(() => (took = (Date.now() - startedAt) / 1_000));
        await vi.advanceTimersByTimeAsync(120_000);
        return { answer: await answer, took, asked: asked.map((ms) => ms / 1_000) };
      };
      const HANGS = 999;
      expect(await ask([3, 3, 3])).toEqual({ answer: "after 3", took: 3, asked: [0] });
      expect(await ask([35, HANGS, HANGS])).toEqual({ answer: "after 35", took: 35, asked: [0, 15, 30] });
      expect(await ask([HANGS, 18, HANGS])).toEqual({ answer: "after 18", took: 33, asked: [0, 15, 30] });
      expect(await ask([HANGS, HANGS, 3])).toEqual({ answer: "after 3", took: 33, asked: [0, 15, 30] });
      expect(await ask([new Error("refused"), new Error("refused"), 3])).toEqual({ answer: "after 3", took: 5, asked: [0, 1, 2] });
      expect(await ask([new Error("refused"), new Error("refused"), new Error("the last")])).toEqual({ answer: "the last", took: 3, asked: [0, 1, 2] });
      expect(await ask([HANGS, HANGS, HANGS])).toMatchObject({ answer: expect.stringMatching(/timed out|No answer/), took: 45 });
      // Where nobody waits, one after the other has its full time.
      expect(await ask([HANGS, HANGS, 3], false)).toEqual({ answer: "after 3", took: 53, asked: [0, 25, 50] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a second opinion comes from another model, and from the same one only when no other answers", async () => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code"]) healthy(db, id);
    let isClaudeThere = true;
    const asked: string[] = [];
    const { room } = fakeRoom({
      complete: async ({ model }) => {
        asked.push(model!);
        if (model !== ON_CODEX && !isClaudeThere) throw new Error("offline");
        return { hisPart: "", onlyRights: model === ON_CODEX };
      },
    });
    const both = async (about: string) => [await readAsRights(room, db, { about: [about] }), await readAsRights(room, db, { about: [about] }, { isSecond: true })];
    clearRightsRequestState();
    expect(await both("Is the song ours?")).toEqual([true, false]);
    expect(asked[0]).toBe(ON_CODEX);
    expect(asked[1]).not.toBe(ON_CODEX);
    // What each of them has said counts for a while.
    expect(await both("Is the song ours?")).toEqual([true, false]);
    expect(asked).toHaveLength(2);
    isClaudeThere = false;
    expect(await both("Is the picture ours?")).toEqual([true, true]);
  });

  it("a second opinion that takes its time is waited for: the first model does not confirm itself meanwhile", async () => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code"]) healthy(db, id);
    vi.useFakeTimers({ now: Date.now() });
    try {
      for (const [seconds, second] of [[13, false], [999, null]] as const) {
        clearRightsRequestState();
        const { room } = fakeRoom({
          complete: ({ model }) =>
            new Promise((resolve) => setTimeout(() => resolve({ hisPart: "", onlyRights: model === ON_CODEX }), (model === ON_CODEX ? 3 : seconds) * 1_000)),
        });
        const first = readAsRights(room, db, { about: ["Is the song ours?"] });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await first).toBe(true);
        const other = readAsRights(room, db, { about: ["Is the song ours?"] }, { isSecond: true });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await other).toBe(second);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("without a list, an uncensored own model still waits for a refusal", () => {
    const db = setup([], { autoModelPlanMode: "auto_all" });
    for (const id of ["codex", "claude-code", "uncensored"]) healthy(db, id);
    db.upsertProjectSeatOverride({
      projectId: "p1",
      seatId: "seat_builder",
      modelMode: "custom",
      modelPool: own(UNCENSORED, CLAUDE),
    });
    const selection = select(db);
    expect(selection.models[0]).toBe(ON_CLAUDE);
    expect(selection.models).not.toContain(ON_UNCENSORED);
    expect(selection.ignoredChoices).toEqual([
      { providerId: "uncensored", model: UNCENSORED.model, reason: "uncensored_only_after_refusal" },
    ]);
    // It would never be used, and that has another reason once he allows no credits for it.
    db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: false, safetyRefusalFallback: false, uncensoredEscalationEnabled: false });
    expect(select(db).ignoredChoices?.map((c) => c.reason)).toEqual(["cloudroom_credits_off"]);
  });

  it.each([
    ["uncensored", UNCENSORED],
    ["paid with Cloudroom credits", CREDIT],
  ])("a manager's own model that is %s stays out, also while everything else is used up", async (_name, saved) => {
    const db = setup([], { autoModelPlanMode: "auto_all" });
    for (const id of ["codex", "claude-code", "acp-antigravity", "acp-opencode"]) exhausted(db, id);
    healthy(db, saved.providerId);
    db.upsertSeat({ id: "seat_gm", name: "GM", role: "General Manager", modelMode: "custom", modelPool: own(saved) });
    const { room, spawned } = fakeRoom();
    await expect(ensureExecutiveGmThread(room, db, { forceRecreate: true })).rejects.toThrow(/no healthy provider/);
    await expect(ensureProjectGmThread(room, db, "p1", { forceRecreate: true })).rejects.toThrow(/no healthy provider/);
    expect(spawned).toEqual([]);
  });
});

describe("running workers follow the owner's list", () => {
  it("a waiting worker leaves a model that the owner removed from the list", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    healthy(db, "claude-code");
    const { room, spawned } = fakeRoom();
    const task = await startWorker(room, db);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);

    db.setSmartHarnessPolicy({ autoModelPlan: [CLAUDE] });
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([task.id]);
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE]);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
  });

  it("another model of the same provider counts too", async () => {
    const db = setup([CLAUDE, CODEX]);
    healthy(db, "codex");
    healthy(db, "claude-code");
    const { room, spawned } = fakeRoom();
    await startWorker(room, db);
    const sonnet = entry("claude-code", "claude-sonnet-5");
    db.setSmartHarnessPolicy({ autoModelPlan: [sonnet, CODEX] });
    await reconcileActiveWorkersWithModelController(room, db);
    expect(spawned).toEqual([ON_CLAUDE, "claude-code/claude-sonnet-5"]);
  });

  it.each<[string, Partial<SmartHarnessPolicy>]>([
    ["the owner's list", { autoModelPlan: [CLAUDE, entry("claude-code", "claude-opus-5-6")] }],
    ["every active provider", { autoModelPlanMode: "auto_all", priorityOrder: ["claude-code"] }],
  ])("a waiting worker leaves a model that its provider dropped, not the provider (%s)", async (_, policy) => {
    const db = setup([]);
    db.setSmartHarnessPolicy(policy);
    healthy(db, "claude-code");
    const offered = { "claude-code": REAL_MODELS["claude-code"]! };
    const { room, spawned } = fakeRoom({ providers: providersDouble({ offered }) });
    await discoverAllProviderCatalogs(room, db, { force: true });
    const task = await startWorker(room, db);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);

    const dropped = spawned[0]!.replace("claude-code/", "");
    offered["claude-code"] = offered["claude-code"].filter((m) => m.model !== dropped);
    await discoverAllProviderCatalogs(room, db, { force: true });
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([task.id]);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toMatch(/^claude-code\/claude-/);
    expect(spawned[1]).not.toBe(spawned[0]);
    expect(db.getSnapshot().activity[0]!.summary).toMatch(/^The model .+ is no longer offered/);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
  });

  it("a listed provider that is hidden in Cloudroom keeps its worker", async () => {
    const free = entry("acp-opencode", "opencode/big-pickle");
    const db = setup([free, CLAUDE]);
    healthy(db, "claude-code");
    db.upsertProviderHealth({ providerId: "acp-opencode", status: "allowed", usedPercent: 5, ready: true, enabledInCloudroom: false });
    db.setUnifiedModelControllerState({
      cloudroomConfigSynced: true,
      activeCloudroomProviderIds: ["claude-code"],
      hiddenCloudroomProviderIds: ["acp-opencode"],
    });
    const { room, spawned } = fakeRoom();
    await startWorker(room, db);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
    expect(spawned).toEqual(["acp-opencode/opencode/big-pickle"]);
  });

  it("a model that Cloudroom reports without its context suffix is still the listed one", async () => {
    const db = setup([CLAUDE, CODEX]);
    healthy(db, "codex");
    healthy(db, "claude-code");
    const { room, spawned, models } = fakeRoom();
    const task = await startWorker(room, db);
    models.set(task.activeThreadId!, "claude-opus-5-5");
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
    clearAutonomousContinuationState(); // a plugin restart forgets what was launched
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
    expect(spawned).toEqual([ON_CLAUDE]);
  });

  it("a worker that was moved to an uncensored model after refusals stays there", async () => {
    const db = setup([CODEX, CLAUDE]);
    for (const id of ["codex", "claude-code", "uncensored"]) healthy(db, id);
    db.setSmartHarnessPolicy({ uncensoredModelPlan: [UNCENSORED] });
    const { room, spawned } = fakeRoom();
    const task = await startWorker(room, db);
    for (const providerId of ["codex", "claude-code"]) {
      await handleThreadEvent(room, db, "failed", db.getTask(task.id)!.activeThreadId!, "Refused", {
        category: "policy",
        providerId,
      });
    }
    expect(spawned.at(-1)).toBe(ON_UNCENSORED);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);

    db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: false });
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([task.id]);
    expect(spawned.at(-1)).toBe(ON_CODEX);
  });

  it("a worker stays where it is while no other allowed model can take over", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    exhausted(db, "claude-code");
    const { room, spawned } = fakeRoom();
    const task = await startWorker(room, db);
    exhausted(db, "codex");
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
    expect(spawned).toEqual([ON_CODEX]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing", activeThreadId: task.activeThreadId });
  });
});

describe("a safety refusal goes through the owner's list, then to an uncensored model, never in circles", () => {
  const REFUSAL = "I cannot assist with that request.";
  const edited = { kind: "work", workKind: "file-change", status: "completed" };
  /** Codex is used up, Claude Code works, and Antigravity works too but is not on the list. */
  function onlyClaudeListed(extra: Partial<SmartHarnessPolicy> = {}) {
    const db = setup([CODEX, CLAUDE], { uncensoredModelPlan: [UNCENSORED], ...extra });
    exhausted(db, "codex");
    for (const id of ["claude-code", "acp-antigravity", "uncensored"]) healthy(db, id);
    return db;
  }
  const refuse = (room: RoomPluginApi, db: ExecutiveCenterDb, taskId: string, providerId: string) =>
    handleThreadEvent(room, db, "failed", db.getTask(taskId)!.activeThreadId!, "Refused", {
      category: "policy",
      providerId,
    });
  const refusalLog = (db: ExecutiveCenterDb) =>
    db.getSnapshot().activity.filter((a) => a.kind.startsWith("safety_refusal"));

  it.each([
    ["its check fails", { refusalCheck: async () => Promise.reject(new Error("check is down")) }],
    ["its check finds none", { refusalCheck: async () => ({ refused: false }) }],
    ["the agent changed files", { timeline: async () => ({ rows: [{ kind: "turn", children: [edited] }] }) }],
    ["nobody can tell whether files changed", { timeline: async () => Promise.reject(new Error("timeout")) }],
  ])("a finished turn is no refusal when %s", async (_case, answers) => {
    const db = onlyClaudeListed();
    const { room, spawned } = fakeRoom({ output: REFUSAL, ...answers });
    const task = await startWorker(room, db);
    await handleThreadEvent(room, db, "idle", task.activeThreadId!);
    expect(refusalLog(db)).toEqual([]);
    expect(spawned).not.toContain(ON_UNCENSORED);
    expect(db.findOpenEscalationByTask(task.id)).toBeNull();
    expect(db.getTask(task.id)!.currentStepIndex).toBe(task.currentStepIndex + 1);
  });

  it.each(["with an error", "in its answer"])(
    "a refusal %s goes to the uncensored model when no other listed model can take over",
    async (how) => {
      const db = onlyClaudeListed();
      const { room, spawned, published } = fakeRoom({ output: REFUSAL });
      const task = await startWorker(room, db);
      const refused = () =>
        how === "with an error"
          ? refuse(room, db, task.id, "claude-code")
          : handleThreadEvent(room, db, "idle", db.getTask(task.id)!.activeThreadId!);
      await refused();
      expect(spawned).toEqual([ON_CLAUDE, ON_UNCENSORED]);
      expect(published.filter((p) => p.title === "A model with fewer restrictions took over")).toMatchObject([
        { reason: `Your usual models refused this work for safety reasons: \u2068${task.title}\u2069. You can turn this off in Settings.` },
      ]);
      expect(db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex: task.currentStepIndex });

      // The uncensored model refuses as well: the project manager decides, nothing is started again.
      await handleThreadEvent(room, db, "failed", db.getTask(task.id)!.activeThreadId!, "Refused", {
        category: "policy",
        providerId: "uncensored",
      });
      expect(spawned.slice(2).filter((s) => s !== ON_CLAUDE)).toEqual([]);
      expect(db.findOpenEscalationByTask(task.id)!.obstacleSummary).toMatch(
        /^This task was refused for safety reasons \(claude-code\)\. An uncensored model was tried too/,
      );
    },
  );

  it.each([
    {
      off: "Uncensored agents",
      policy: { allowCloudCreditsForUncensored: false },
      en: /Uncensored models are off in Settings/,
      ar: /النماذج غير الخاضعة للرقابة متوقفة في الإعدادات/,
    },
    {
      off: "Auto-fallback on safety refusals",
      policy: { safetyRefusalFallback: false },
      en: /Switching to another model after a refusal is off in Settings/,
      ar: /التحويل إلى نموذج آخر بعد الرفض متوقف في الإعدادات/,
    },
  ])("with \"$off\" switched off, a refused task waits for the project manager and says why", async ({ policy, en, ar }) => {
    for (const locale of ["en", "ar"] as const) {
      const db = onlyClaudeListed(policy);
      db.setLocale(locale);
      const { room, spawned, roles } = fakeRoom({ output: REFUSAL });
      const task = await startWorker(room, db);
      await handleThreadEvent(room, db, "idle", task.activeThreadId!);
      expect(spawned.filter((_, i) => roles[i] === "worker")).toEqual([ON_CLAUDE]);
      const obstacle = db.findOpenEscalationByTask(task.id)!;
      expect(obstacle).toMatchObject({ level: "project_gm" });
      expect(obstacle.obstacleSummary).toMatch(locale === "en" ? en : ar);
      expect(db.getTask(task.id)).toMatchObject({ currentStepIndex: task.currentStepIndex });
    }
  });

  it("a refused task that cannot start on an uncensored model is handed over, without a claim that it switched", async () => {
    const db = onlyClaudeListed();
    exhausted(db, "uncensored");
    const { room, spawned, roles, published } = fakeRoom();
    const task = await startWorker(room, db);
    await refuse(room, db, task.id, "claude-code");
    expect(spawned.filter((_, i) => roles[i] === "worker")).toEqual([ON_CLAUDE]);
    expect(refusalLog(db)).toEqual([]);
    expect(published.filter((p) => p.title === "A model with fewer restrictions took over")).toEqual([]);
    expect(db.findOpenEscalationByTask(task.id)!.obstacleSummary).toMatch(/No uncensored model could start now/);
  });

  it("a finished turn ends the count: a later refusal tries the owner's other models again", async () => {
    const db = setup([CODEX, CLAUDE], { uncensoredModelPlan: [UNCENSORED] });
    for (const id of ["codex", "claude-code", "uncensored"]) healthy(db, id);
    const { room, spawned } = fakeRoom({ output: "Done: the button works." });
    const task = await startWorker(room, db);
    await refuse(room, db, task.id, "codex");
    await handleThreadEvent(room, db, "idle", db.getTask(task.id)!.activeThreadId!);
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE, ON_CODEX]);
    await refuse(room, db, task.id, "codex");
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE, ON_CODEX, ON_CLAUDE]);
  });

  it.each(["with an error", "in its answer"])("a refusal %s during a pause wakes no manager, and after the pause another model goes on", async (how) => {
    const db = setup([CODEX, CLAUDE], { uncensoredModelPlan: [UNCENSORED] });
    for (const id of ["codex", "claude-code", "uncensored"]) healthy(db, id);
    const { room, spawned, sent } = fakeRoom({ output: REFUSAL });
    const task = await startWorker(room, db);
    db.updateProjectProfile({ projectId: "p1", pausedByOwner: true });
    if (how === "with an error") await refuse(room, db, task.id, "codex");
    else await handleThreadEvent(room, db, "idle", task.activeThreadId!);
    expect(spawned).toEqual([ON_CODEX]);
    expect(sent).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", startWait: { code: "paused" } });

    db.updateProjectProfile({ projectId: "p1", pausedByOwner: false });
    await kickAutoSwarmQueue(room, db, "p1");
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE]);
  });

  it("a refused task that has to wait starts on the uncensored model later, which is announced once, when it happens", async () => {
    const db = onlyClaudeListed();
    const { room, spawned, published } = fakeRoom();
    const announced = () => published.filter((p) => p.title === "A model with fewer restrictions took over").length;
    const task = await startWorker(room, db);
    db.updateProjectProfile({ projectId: "p1", pausedByOwner: true });
    await refuse(room, db, task.id, "claude-code");
    expect(spawned).toEqual([ON_CLAUDE]);
    expect(announced()).toBe(0);

    db.updateProjectProfile({ projectId: "p1", pausedByOwner: false });
    await kickAutoSwarmQueue(room, db, "p1");
    expect(spawned).toEqual([ON_CLAUDE, ON_UNCENSORED]);
    expect(announced()).toBe(1);

    // Cloudroom does not get its turn going: the same model tries again.
    await handleThreadEvent(room, db, "failed", db.getTask(task.id)!.activeThreadId!, "request timed out: turn/start");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * MIN);
    await kickAutoSwarmQueue(room, db, "p1");
    expect(spawned).toEqual([ON_CLAUDE, ON_UNCENSORED, ON_UNCENSORED]);
    expect(announced()).toBe(1);
  });

  it("a refusal at the start of a chat also ignores a provider that is not on the list", async () => {
    const db = onlyClaudeListed();
    const { room, spawned } = fakeRoom({
      onSpawn: ({ providerId }) =>
        providerId === "claude-code" ? new Error("This request violates our Usage Policy") : null,
    });
    await startWorker(room, db);
    expect(spawned).toEqual([ON_CLAUDE, ON_UNCENSORED]);
  });

  it("a stop by the owner stays a stop when the uncensored model cannot start", async () => {
    const db = onlyClaudeListed();
    let stop = async () => undefined as unknown;
    const { room, spawned } = fakeRoom({
      onSpawn: ({ providerId }) => {
        if (providerId !== "uncensored") return null;
        void stop();
        return new Error("HTTP 400 Bad Request");
      },
    });
    const task = await startWorker(room, db);
    stop = () => stopTaskAgent(room, db, task.id);
    await refuse(room, db, task.id, "claude-code");
    expect(spawned).toEqual([ON_CLAUDE, ON_UNCENSORED]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(db.findOpenEscalationByTask(task.id)).toBeNull();
  });

  it.each([
    "PowerShell: running scripts is disabled by the execution policy",
    "Push rejected by the branch protection policy",
    "Blocked by the browser's CORS policy",
    "Row violates row-level security policy for table orders",
  ])("an error that only mentions a policy is no refusal: %s", (message) => {
    expect(classifyProviderFailure(message)).not.toBe("policy_refusal");
  });

  it.each([
    "API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy",
    "Your prompt was flagged as potentially violating our usage policy",
    "Request refused by content policy",
    "The response was blocked by the safety filter",
    "content_policy_violation",
    "PROHIBITED_CONTENT",
  ])("a provider's own refusal still counts: %s", (message) => {
    expect(classifyProviderFailure(message)).toBe("policy_refusal");
  });
});

describe("a chat is judged by the model it really runs on", () => {
  const USAGE_LIMIT = "You've hit your usage limit. Try again in 5 hours.";
  /** Codex and Claude Code are out, and so is one of Antigravity's two quotas. */
  function onlyAntigravityLeft(plan: AutoModelPlanEntry[], out: "gemini" | "opus") {
    const db = setup(plan);
    exhausted(db, "codex");
    exhausted(db, "claude-code");
    const reset = Date.now() + 5 * DAY;
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      windows: [
        { ...weekly(out === "gemini" ? 100 : 20, reset), label: "Gemini weekly" },
        { ...weekly(out === "opus" ? 100 : 20, reset), label: "Claude (3P) weekly" },
      ],
      ready: true,
    });
    return db;
  }
  const opened = (db: ExecutiveCenterDb) => [
    getActiveAntigravityBucketCooldown("1p") === null,
    getActiveAntigravityBucketCooldown("3p") === null,
    health(db, "acp-antigravity").status !== "blocked",
  ];

  it("a manager's chat on Antigravity Opus stays the same chat while only Gemini is used up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const db = onlyAntigravityLeft([], "gemini");
    db.setSmartHarnessPolicy({
      autoModelPlanMode: "auto_all",
      priorityOrder: ["codex", "claude-code", "acp-antigravity:3p", "acp-antigravity:1p"],
    });
    const { room, spawned, models } = fakeRoom();
    const first = await ensureProjectGmThread(room, db, "p1");
    expect(spawned).toEqual([ON_OPUS]);
    for (const minutes of [6, 12, 18]) {
      vi.setSystemTime(start + minutes * MIN);
      expect((await ensureProjectGmThread(room, db, "p1")).threadId).toBe(first.threadId);
    }
    // Nobody knows the model any more: Cloudroom does not say and the plugin was restarted.
    models.clear();
    clearAutonomousContinuationState();
    vi.setSystemTime(start + 24 * MIN);
    expect((await ensureProjectGmThread(room, db, "p1")).threadId).toBe(first.threadId);
    expect(spawned).toEqual([ON_OPUS]);
  });

  it("a chat whose own Antigravity quota is used up goes on with the other one, without a new chat", async () => {
    const db = onlyAntigravityLeft([CODEX, GEMINI, OPUS], "opus");
    const { room, spawned, updated } = fakeRoom();
    const first = await ensureExecutiveGmThread(room, db);
    expect(spawned).toEqual([ON_GEMINI]);
    const reset = Date.now() + 5 * DAY;
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      windows: [
        { ...weekly(100, reset), label: "Gemini weekly" },
        { ...weekly(20, reset), label: "Claude (3P) weekly" },
      ],
      ready: true,
    });
    expect((await ensureExecutiveGmThread(room, db)).threadId).toBe(first.threadId);
    expect(updated).toMatchObject([{ threadId: first.threadId, model: OPUS.model }]);
    // Cloudroom names the new model only after the next turn; until then the change is not repeated.
    expect((await ensureExecutiveGmThread(room, db)).threadId).toBe(first.threadId);
    expect(updated).toHaveLength(1);
    expect(spawned).toEqual([ON_GEMINI]);
  });

  it("a chat follows a changed list in place when its provider stays", async () => {
    const db = setup([entry("codex", "gpt-6.2-sol")]);
    healthy(db, "codex");
    const { room, spawned, updated } = fakeRoom();
    const first = await ensureExecutiveGmThread(room, db);
    expect(spawned).toEqual(["codex/gpt-6.2-sol"]);
    db.setSmartHarnessPolicy({ autoModelPlan: [CODEX] });
    expect((await ensureExecutiveGmThread(room, db)).threadId).toBe(first.threadId);
    expect(updated).toMatchObject([{ threadId: first.threadId, model: CODEX.model }]);
    expect(spawned).toHaveLength(1);
  });

  it("a waiting worker leaves the used-up Antigravity quota and keeps the open one", async () => {
    const db = onlyAntigravityLeft([CODEX, OPUS, GEMINI], "gemini");
    const { room, spawned } = fakeRoom();
    await startWorker(room, db);
    expect(await reconcileActiveWorkersWithModelController(room, db)).toEqual([]);
    expect(spawned).toEqual([ON_OPUS]);

    const other = onlyAntigravityLeft([CODEX, GEMINI, OPUS], "opus");
    const second = fakeRoom();
    const task = await startWorker(second.room, other);
    expect(second.spawned).toEqual([ON_GEMINI]);
    markAntigravityBucketCooldown("1p", Date.now() + DAY);
    other.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      windows: [{ ...weekly(20, Date.now() + 5 * DAY), label: "Claude (3P) weekly" }],
      ready: true,
    });
    expect(await reconcileActiveWorkersWithModelController(second.room, other)).toEqual([task.id]);
    expect(second.spawned).toEqual([ON_GEMINI, ON_OPUS]);
  });

  it.each(["worker", "manager", "worker in a live takeover"])(
    "a limit in the Opus chat of a %s pauses the Opus quota only",
    async (who) => {
      const db = onlyAntigravityLeft([CODEX, OPUS, GEMINI], "gemini");
      db.upsertProviderHealth({
        providerId: "acp-antigravity",
        status: "allowed",
        windows: [
          { ...weekly(20, Date.now() + 5 * DAY), label: "Gemini weekly" },
          { ...weekly(20, Date.now() + 5 * DAY), label: "Claude (3P) weekly" },
        ],
        ready: true,
      });
      const { room, spawned } = fakeRoom();
      let threadId: string;
      if (who === "manager") {
        threadId = (await ensureProjectGmThread(room, db, "p1")).threadId;
      } else {
        const task = await startWorker(room, db);
        threadId = task.activeThreadId!;
        if (who !== "worker") {
          db.createTakeoverSession({ projectId: "p1", taskId: task.id, threadId, kind: "manual_override", summary: "Look" });
        }
      }
      expect(spawned).toEqual([ON_OPUS]);
      await handleThreadEvent(room, db, "failed", threadId, USAGE_LIMIT, { providerId: "acp-antigravity" });
      expect(opened(db)).toEqual([true, false, true]);
      if (who === "worker") expect(spawned).toEqual([ON_OPUS, ON_GEMINI]);
    },
  );

  it("a limit in a chat nobody knows the model of pauses the provider, not a guessed quota", async () => {
    const db = onlyAntigravityLeft([CODEX, OPUS, GEMINI], "gemini");
    db.updateProjectProfile({ projectId: "p1", gmThreadId: "thr_old" });
    const { room, threads } = fakeRoom();
    threads.set("thr_old", { id: "thr_old", status: "idle", providerId: "acp-antigravity", archivedAt: null, deletedAt: null });
    await handleThreadEvent(room, db, "failed", "thr_old", USAGE_LIMIT, null);
    expect(opened(db)).toEqual([true, true, false]);
  });

  it("after a restart, a limit error that names no provider pauses the provider of the chat", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
    const { room } = fakeRoom();
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: room.sdk as never,
    });
    await plugin(bb);
    try {
      const db = new ExecutiveCenterDb(bb.storage.database() as never);
      db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
      db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous", status: "active" });
      healthy(db, "codex");
      healthy(db, "claude-code");
      const task = newTask(db);
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_work" }, "owner");
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: "thr_work", providerId: "claude-code" }),
        error: USAGE_LIMIT,
      });
      expect(health(db, "claude-code").status).toBe("blocked");
      expect(health(db, "codex").status).toBe("allowed");
    } finally {
      await harness.lifecycle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the live desk shows which model a helper runs on", async () => {
    const db = setup([CODEX]);
    healthy(db, "codex");
    const { room, threads, models, children } = fakeRoom();
    const task = await startWorker(room, db);
    children.push("thr_child", "thr_quiet");
    for (const id of children) {
      threads.set(id, { id, status: "active", providerId: "codex", title: id, archivedAt: null, deletedAt: null });
    }
    models.set("thr_child", "gpt-6.2-sol");
    const desk = await getLiveDeskSnapshot(room, db, "p1");
    expect(desk.activeSwarms).toMatchObject([
      {
        taskId: task.id,
        descendants: [
          { threadId: "thr_child", model: "gpt-6.2-sol" },
          { threadId: "thr_quiet", model: null },
        ],
      },
    ]);
  });
});

describe("a manager switches an agent to another model", () => {
  const SOL = entry("codex", "gpt-6.2-sol");
  function board(opts: Parameters<typeof fakeRoom>[0] = {}, plan = [CODEX, CLAUDE, OPUS]) {
    const db = setup(plan, { allowSmartRerankWithinPlan: false });
    for (const id of ["codex", "claude-code", "acp-antigravity", "uncensored", "cloudroom-agent"]) healthy(db, id);
    const fake = fakeRoom(opts);
    const switchTo = (
      target: { providerId: string; model?: string },
      who: { taskId?: string; seatId?: string },
    ) =>
      switchAgentModelMidWork(fake.room, db, {
        projectId: "p1",
        providerId: target.providerId,
        model: target.model,
        mode: "specific",
        ...who,
      });
    /** A persistent chat of the QA agent that runs on Codex. */
    const qaChat = () => {
      fake.threads.set("thr_qa", { id: "thr_qa", status: "idle", providerId: "codex", archivedAt: null, deletedAt: null });
      fake.models.set("thr_qa", CODEX.model);
      db.setAgentSeatThread("seat_qa", "p1", "thr_qa", null);
      return { seatId: "seat_qa" };
    };
    const switches = () => db.getSnapshot().activity.filter((a) => a.kind === "gm_model_switched").map((a) => a.summary);
    return { db, ...fake, switchTo, qaChat, switches };
  }

  it("the running task goes on with exactly the model that was asked for", async () => {
    const { db, room, spawned, switchTo } = board();
    const task = await startWorker(room, db);
    const res = await switchTo(OPUS, { taskId: task.id });
    expect(spawned).toEqual([ON_CODEX, ON_OPUS]);
    expect(res).toMatchObject({
      ok: true,
      providerId: OPUS.providerId,
      model: OPUS.model,
      threadId: db.getTask(task.id)!.activeThreadId,
    });
    expect(res.note).toBeUndefined();
  });

  it("the answer and the activity list name the model that really started", async () => {
    const { db, room, spawned, switchTo, switches } = board({
      onSpawn: (args) => (args.model === OPUS.model ? new Error("model not found: not supported here") : null),
    });
    const task = await startWorker(room, db);
    const res = await switchTo(OPUS, { taskId: task.id });
    expect(spawned).toEqual([ON_CODEX, ON_OPUS, ON_CLAUDE]);
    expect(res).toMatchObject({ ok: true, providerId: CLAUDE.providerId, model: CLAUDE.model });
    expect(res.note).toContain(ON_OPUS);
    expect(switches()).toHaveLength(1);
    expect(switches()[0]).toContain(ON_CLAUDE);
    expect(switches()[0]).not.toContain(ON_OPUS);
  });

  it("says that nothing was switched when no other agent took over", async () => {
    const { db, room, switchTo, switches } = board({
      onSpawn: (_args, count) => (count > 1 ? new Error("HTTP 429: usage limit reached") : null),
    });
    const task = await startWorker(room, db);
    const res = await switchTo(OPUS, { taskId: task.id });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("MODEL_NOT_SWITCHED");
    expect(res.providerId).toBeUndefined();
    expect(switches()).toEqual([]);
  });

  it("an agent's chat restarts on exactly that model, or stays as it is", async () => {
    let refuse = true;
    const { db, spawned, switchTo, qaChat, switches } = board({
      onSpawn: () => (refuse ? new Error("model not found: not supported here") : null),
    });
    const qa = qaChat();
    await expect(switchTo(OPUS, qa)).rejects.toThrow();
    expect(db.getAgentSeatThread("seat_qa", "p1")?.threadId).toBe("thr_qa");
    expect(switches()).toEqual([]);
    refuse = false;
    expect(await switchTo(OPUS, qa)).toMatchObject({ ok: true, providerId: OPUS.providerId, model: OPUS.model });
    expect(new Set(spawned)).toEqual(new Set([ON_OPUS]));
  });

  it("another model of the same provider goes on in the same chat, and its results count for it", async () => {
    const { db, room, updated, spawned, switchTo } = board({}, [CODEX, SOL, CLAUDE]);
    const task = await startWorker(room, db);
    const res = await switchTo(SOL, { taskId: task.id });
    expect(res).toMatchObject({ ok: true, method: "in_place_update", model: SOL.model, threadId: task.activeThreadId });
    expect(updated).toMatchObject([{ threadId: task.activeThreadId, model: SOL.model }]);
    expect(spawned).toEqual([ON_CODEX]);
    expect(await readThreadModel(room, task.activeThreadId!)).toBe(SOL.model);
    await handleThreadEvent(room, db, "failed", task.activeThreadId!, "The build script crashed.");
    expect([...db.getModelOutcomeStatsMap().keys()]).toEqual(["codex/gpt-6.2-sol"]);
  });

  it("a provider without a model name means the owner's model of that provider", async () => {
    const { db, room, spawned, switchTo } = board();
    const task = await startWorker(room, db);
    expect(await switchTo({ providerId: CLAUDE.providerId }, { taskId: task.id })).toMatchObject({
      ok: true,
      providerId: CLAUDE.providerId,
      model: CLAUDE.model,
    });
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE]);
  });

  it.each([
    ["a model outside the owner's list", SOL],
    ["an uncensored model, even from the list", UNCENSORED],
    ["a model on Cloudroom credits, even from the list", CREDIT],
  ])("%s is refused for every agent, and the answer names the allowed models", async (_name, target) => {
    const { db, room, spawned, updated, switchTo, qaChat } = board({}, [CODEX, CLAUDE, UNCENSORED, CREDIT]);
    const task = await startWorker(room, db);
    for (const who of [{ taskId: task.id }, qaChat(), { seatId: "seat_gm" }]) {
      const res = await switchTo(target, who);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("MODEL_NOT_ALLOWED");
      expect(res.error).toContain(`${ON_CODEX}, ${ON_CLAUDE}.`);
      expect(res.error!.split("Allowed")[1]).not.toMatch(/uncensored|cloudroom-agent/);
    }
    expect(spawned).toEqual([ON_CODEX]);
    expect(updated).toEqual([]);
    expect(db.getTask(task.id)?.activeThreadId).toBe(task.activeThreadId);
  });

  it("the managers' tools never present a model that cannot start now", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [{ id: "p1", name: "Shop", kind: "standard" }] },
        providers: { list: async () => [], models: async () => ({}) },
        system: { usageLimits: async () => ({}), config: async () => null },
        threads: { list: async () => [] },
      } as never,
    });
    try {
      await plugin(bb);
      const db = new ExecutiveCenterDb(bb.storage.database() as never);
      db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
      db.setGmThreadId("thr_gm");
      db.setSmartHarnessPolicy({
        autoModelPlanMode: "strict_allowlist",
        autoModelPlan: [CODEX, CLAUDE],
        allowSmartRerankWithinPlan: false,
      });
      const ask = async (tool: string, input: Record<string, unknown>) => {
        const answer = await harness.behavior.callAgentTool(
          tool,
          { projectId: "p1", ...input },
          { threadId: "thr_gm" },
        );
        expect(answer).toBeTypeOf("string");
        return JSON.parse(answer as string) as Record<string, unknown>;
      };
      const hire = (name: string) =>
        ask("hq_hire_project_agent", { name, role: name, hireReason: "Checks the shop" });

      exhausted(db, "codex");
      healthy(db, "claude-code");
      expect(await ask("hq_model_controller", { action: "recommend_for_task" })).toMatchObject({
        recommended: { providerId: CLAUDE.providerId, model: CLAUDE.model },
        fallbacks: [],
      });
      expect(await hire("Tester")).toMatchObject({ assignedModel: { providerId: CLAUDE.providerId } });

      exhausted(db, "claude-code");
      const none = await ask("hq_model_controller", { action: "recommend_for_task" });
      expect(none).toMatchObject({ recommended: null, fallbacks: [] });
      expect(none.noModelNow).toMatch(/No allowed model can run before/);
      const hired = await hire("Designer");
      expect(hired).toMatchObject({ assignedModel: null });
      expect(hired.noModelNow).toMatch(/No allowed model can run before/);
    } finally {
      await harness.lifecycle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("while no allowed model can run, work waits and comes back by itself", () => {
  /** Everything the board stores about a task, so the reason for the wait has to be somewhere in it. */
  const told = (db: ExecutiveCenterDb, taskId: string) => JSON.stringify(db.getTask(taskId));
  const kinds = (db: ExecutiveCenterDb) => db.getSnapshot().activity.map((a) => a.kind);
  const openEscalations = (db: ExecutiveCenterDb) => db.listEscalations({ openOnly: true });
  const HOUR = 60 * MIN;
  let start = 0;
  const at = (ms: number) => vi.setSystemTime(start + ms);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    start = Date.now();
  });

  it("the queue starts nothing, tells the owner why in his language, and starts the task once when a model returns", async () => {
    const db = setup([CODEX, CLAUDE]);
    db.setLocale("ar");
    exhausted(db, "codex", start + 6 * DAY);
    exhausted(db, "claude-code", start + 3 * HOUR);
    const { room, spawned } = fakeRoom();
    const task = newTask(db);

    for (const time of [0, 1 * MIN, 3 * MIN, HOUR]) {
      at(time);
      expect(await kickAutoSwarmQueue(room, db, "p1")).toEqual([]);
    }
    expect(spawned).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", activeThreadId: null });
    expect(told(db, task.id)).toContain("لا يتوفر أي نموذج مسموح به قبل");
    expect(told(db, task.id)).not.toContain("candidate");
    expect(openEscalations(db)).toEqual([]);
    expect(kinds(db)).not.toContain("swarm_auto_started");

    at(3 * HOUR + MIN);
    await kickAutoSwarmQueue(room, db, "p1");
    await kickAutoSwarmQueue(room, db, "p1");
    expect(spawned).toEqual([ON_CLAUDE]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "doing" });
    expect(told(db, task.id)).not.toContain("لا يتوفر أي نموذج مسموح به");
  });

  it("whoever asked for the start gets the earliest return and the reason in both languages", async () => {
    const db = setup([CODEX, CLAUDE]);
    exhausted(db, "codex", start + 6 * DAY);
    exhausted(db, "claude-code", start + 3 * HOUR);
    const { room } = fakeRoom();
    await expect(dispatchTaskStep(room, db, newTask(db).id, { force: true })).rejects.toMatchObject({
      name: "NoModelAvailableError",
      retryAt: start + 3 * HOUR,
      ownerMessage: {
        ar: expect.stringContaining("يستأنف العمل تلقائيًا"),
        en: expect.stringContaining("No allowed model can run before"),
      },
    });
  });

  it("tasks on hold do not go to the owner because their manager has no model", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    healthy(db, "claude-code");
    const { room, sent } = fakeRoom();
    await ensureProjectGmThread(room, db, "p1");
    const hold = newTask(db, "Connect the bank feed");
    db.updateTask(hold.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Needs the bank feed" }, "owner");
    exhausted(db, "codex", start + 6 * DAY);
    exhausted(db, "claude-code", start + 5 * HOUR);
    const before = sent.length;
    for (const time of [HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR]) {
      at(time);
      expect(await breakAutonomousProjectDeadlock(room, db, "p1")).toMatchObject({ action: "cooldown_or_busy" });
    }
    expect(sent).toHaveLength(before);
    expect(openEscalations(db)).toEqual([]);

    at(5 * HOUR + MIN);
    expect(await breakAutonomousProjectDeadlock(room, db, "p1")).toMatchObject({ action: "woke_executive_gm" });
  });

  it("a worker that hits its limit while the others are out goes back to the queue, however often that happens", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    exhausted(db, "claude-code", start + HOUR);
    const { room, spawned, roles } = fakeRoom();
    const task = await startWorker(room, db);

    // More rounds than a task may use for real failovers.
    for (let round = 1; round <= 5; round += 1) {
      await handleThreadEvent(
        room,
        db,
        "failed",
        db.getTask(task.id)!.activeThreadId!,
        "You've hit your usage limit. Try again in 2 hours",
        { category: "rate-limit" },
      );
      expect(spawned).toHaveLength(round);
      expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", activeThreadId: null, environmentId: "env_1" });
      at(round * (HOUR + MIN));
      await kickAutoSwarmQueue(room, db, "p1");
    }
    expect(spawned).toEqual([ON_CODEX, ON_CLAUDE, ON_CODEX, ON_CLAUDE, ON_CODEX, ON_CLAUDE]);
    expect(new Set(roles)).toEqual(new Set(["worker"]));
    expect(openEscalations(db)).toEqual([]);
    // Nothing took over, so no record may say so.
    expect(kinds(db)).not.toContain("provider_auto_failover");
  });

  it("a finished turn gives the task its full number of failovers back", async () => {
    const db = setup([CODEX, CLAUDE]);
    const { room, spawned } = fakeRoom();
    healthy(db, "codex");
    healthy(db, "claude-code");
    const task = await startWorker(room, db);
    // More limits than one step may survive, each followed by a turn that did its work.
    for (let turn = 1; turn <= 5; turn += 1) {
      const { currentStepIndex, activeThreadId } = db.getTask(task.id)!;
      const before = spawned.length;
      await handleThreadEvent(room, db, "failed", activeThreadId!, "529 overloaded_error", {
        category: "overloaded",
        providerId: "codex",
      });
      expect(spawned).toHaveLength(before + 1);
      expect(db.getTask(task.id)).toMatchObject({ stage: "doing", currentStepIndex });
      at(turn * 30 * MIN);
      db.addEvidence({ taskId: task.id, authorSeatId: null, kind: "report", summary: `Turn ${turn} is done` });
      await handleThreadEvent(room, db, "idle", db.getTask(task.id)!.activeThreadId!);
      await dispatchTaskStep(room, db, task.id, { stepIndex: 0, force: true });
    }
    expect(openEscalations(db)).toEqual([]);
  });

  it("the sweep that finds a dead worker keeps the task waiting without using up its attempts", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    exhausted(db, "claude-code", start + 3 * HOUR);
    const { room, spawned, roles, threads } = fakeRoom();
    const workers = () => spawned.filter((_, i) => roles[i] === "worker");
    const task = await startWorker(room, db);
    threads.get(task.activeThreadId!)!.archivedAt = start;
    exhausted(db, "codex", start + 6 * DAY);

    for (const time of [20 * MIN, 40 * MIN, 60 * MIN]) {
      at(time);
      const swept = await runWatchdogSweep(room, db);
      expect(swept.recoveredTasks).toEqual([]);
    }
    expect(spawned).toEqual([ON_CODEX]);
    expect(db.getTask(task.id)).toMatchObject({ stage: "backlog", autoRevisionCount: 0 });
    expect(openEscalations(db)).toEqual([]);

    at(3 * HOUR + MIN);
    await runWatchdogSweep(room, db);
    await runWatchdogSweep(room, db);
    expect(workers()).toEqual([ON_CODEX, ON_CLAUDE]);
  });

  it("an obstacle stays with the project manager until a model returns, then he gets it and his full time", async () => {
    const db = setup([CODEX, CLAUDE]);
    exhausted(db, "codex", start + 6 * DAY);
    exhausted(db, "claude-code", start + 3 * HOUR);
    const { room, spawned, sent, roles } = fakeRoom();
    const task = newTask(db);
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_x" }, "owner");

    await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "Port 22 is closed", source: "worker_help" });
    for (const time of [10 * MIN, 30 * MIN, HOUR, 2 * HOUR]) {
      at(time);
      await sweepTimedOutEscalations(room, db);
    }
    expect(spawned).toEqual([]);
    expect(openEscalations(db)).toMatchObject([{ level: "project_gm", l2Attempts: 0 }]);
    expect(kinds(db)).not.toContain("escalated_to_executive_gm");

    at(3 * HOUR + MIN);
    await sweepTimedOutEscalations(room, db);
    expect(spawned).toEqual([ON_CLAUDE]);
    expect(roles).toEqual(["project_gm"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Port 22 is closed");
    at(3 * HOUR + 3 * MIN);
    await sweepTimedOutEscalations(room, db);
    expect(openEscalations(db)).toMatchObject([{ level: "project_gm", l1Attempts: 1 }]);
    // He did have a model and his time is over: now it goes on as usual.
    at(3 * HOUR + 2 * MIN + L1_TIMEOUT_MS);
    await sweepTimedOutEscalations(room, db);
    expect(openEscalations(db)).toMatchObject([{ level: "executive_gm" }]);
  });

  it("an obstacle at the Executive GM does not reach the owner only because no model can run", async () => {
    const db = setup([CODEX, CLAUDE]);
    healthy(db, "codex");
    exhausted(db, "claude-code", start + 3 * HOUR);
    const { room, sent } = fakeRoom();
    const task = newTask(db);
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_x" }, "owner");
    for (const time of [0, MIN, 2 * MIN]) {
      at(time);
      await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "Port 22 is closed", source: "worker_help" });
    }
    expect(openEscalations(db)).toMatchObject([{ level: "executive_gm", l2Attempts: 1 }]);
    const before = sent.length;

    exhausted(db, "codex", start + 6 * DAY);
    for (const time of [2 * MIN + L2_TIMEOUT_MS, 20 * MIN, HOUR, 2 * HOUR]) {
      at(time);
      await sweepTimedOutEscalations(room, db);
    }
    expect(openEscalations(db)).toMatchObject([{ level: "executive_gm" }]);
    expect(kinds(db)).not.toContain("code_bug_self_heal");
    expect(kinds(db)).not.toContain("escalated_to_human");
    expect(sent).toHaveLength(before);

    at(3 * HOUR + MIN);
    await sweepTimedOutEscalations(room, db);
    expect(sent).toHaveLength(before + 1);
    expect(sent.at(-1)).toContain("Port 22 is closed");
    expect(openEscalations(db)).toMatchObject([{ level: "executive_gm", l2Attempts: 1 }]);
  });

  it("one of the owner's own decisions reaches him although no model can run", async () => {
    const db = setup([CODEX]);
    const { room } = fakeRoom();
    const task = newTask(db);
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_x" }, "owner");
    at(0);
    await raiseWorkerObstacle(room, db, { taskId: task.id, summary: "Only the owner has the password of the signing keystore", source: "worker_help" });
    exhausted(db, "codex", start + 6 * DAY);
    at(L1_TIMEOUT_MS - MIN);
    await sweepTimedOutEscalations(room, db);
    expect(openEscalations(db)).toMatchObject([{ level: "project_gm" }]);
    at(L1_TIMEOUT_MS + MIN);
    await sweepTimedOutEscalations(room, db);
    expect(openEscalations(db)).toMatchObject([{ level: "human", taskId: task.id }]);
  });

  it("a stop by the owner during the attempt stays a stop", async () => {
    const db = setup([CODEX]);
    exhausted(db, "codex", start + 3 * HOUR);
    const { room } = fakeRoom();
    const task = newTask(db);
    const attempt = dispatchTaskStep(room, db, task.id, { force: true }).catch(() => undefined);
    await stopTaskAgent(room, db, task.id);
    await attempt;
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
  });
});

describe("without a signed-in provider nothing starts, and the owner is told what to do", () => {
  const states = (status: string, ...ready: string[]) =>
    ["codex", "claude-code", "acp-antigravity"].map((providerId) => ({
      providerId,
      displayName: providerId,
      status: ready.includes(providerId) ? "ready" : status,
    }));
  const SIGN_IN = "You are not signed in to any service for models yet. Sign in to one";
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    ["every provider is signed out", () => states("unauthenticated")],
    ["nothing is installed", () => states("not_installed")],
    ["Cloudroom lists no provider at all", () => []],
  ])("%s: no start, one notice, and the work begins after the sign-in", async (_name, signedOut) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const db = setup([], { autoModelPlanMode: "auto_all" });
    let providers: ReturnType<typeof states> = signedOut();
    const { room, spawned, roles, published } = fakeRoom({ providerStates: () => providers });
    const task = newTask(db);
    for (const time of [0, 10 * MIN, 20 * MIN]) {
      vi.setSystemTime(start + time);
      await runWatchdogSweep(room, db);
    }
    expect(spawned).toEqual([]);
    expect(JSON.stringify(db.getTask(task.id))).toContain(SIGN_IN);
    expect(db.getSnapshot().activity.map((a) => a.kind)).not.toContain("provider_auto_failover");
    const notices = published.filter((p) => String(p.reason ?? "").includes(SIGN_IN));
    expect(notices).toMatchObject([{ kind: "harness", projectId: null, taskId: null }]);
    expect(notices[0]!.reason).toContain("Codex or Claude Code");

    providers = states("unauthenticated", "codex");
    vi.setSystemTime(start + 30 * MIN);
    await runWatchdogSweep(room, db);
    const workers = spawned.filter((_, i) => roles[i] === "worker");
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatch(/^codex\//);
    expect(db.getUnifiedModelControllerState()).toMatchObject({ noModelAvailable: false, noModelMessage: null });
  });

  it("does not disturb the owner about a quota that comes back by itself", async () => {
    const db = setup([CODEX, CLAUDE]);
    exhausted(db, "codex");
    exhausted(db, "claude-code");
    const { room, published } = fakeRoom();
    expect(await syncUnifiedModelController(room, db)).toMatchObject({ noModelAvailable: true });
    expect(published.filter((p) => p.kind === "harness")).toEqual([]);
  });

  it("a night can start by itself only when a provider is known to be ready", async () => {
    const db = setup([], { autoModelPlanMode: "auto_all" });
    const check = () => runPreflightCheck(db);
    expect(check()).toEqual({ needsOwner: true });

    db.upsertProviderHealth({ providerId: "codex", status: "allowed", ready: false });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", ready: false });
    expect(check()).toEqual({ needsOwner: true });
    expect(findNoModelReason(db)?.ownerMessage.en).toContain(SIGN_IN);

    // Most of its quota is used, but it still works.
    db.upsertProviderHealth({ providerId: "codex", status: "warning", usedPercent: 85, ready: true });
    expect(check()).toEqual({ needsOwner: false });

    db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: [] });
    expect(check()).toEqual({ needsOwner: true });
    expect(findNoModelReason(db)?.ownerMessage.ar).toContain("لا يعمل أي نموذج في قائمتك");
  });

  it("a night does not ask the owner about a quota that comes back by itself", () => {
    const db = setup([CODEX, CLAUDE]);
    exhausted(db, "codex");
    exhausted(db, "claude-code");
    expect(findNoModelReason(db)).not.toBeNull();
    expect(runPreflightCheck(db)).toEqual({ needsOwner: false });
  });

  it("the buttons of the board answer with the reason, and see the sign-in at once", async () => {
    let providers = states("unauthenticated");
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [], callRpc: async () => null },
        projects: { list: async () => [{ id: "p1", name: "Shop", kind: "standard" }] },
        providers: { list: async () => [], models: async () => ({}) },
        system: {
          providerStates: async () => ({ providers }),
          usageLimits: async () => ({}),
          config: async () => null,
        },
        threads: { list: async () => [] },
      } as never,
    });
    await plugin(bb);
    const call = (name: string, input: unknown) => harness.behavior.callRpc(name, input as never);
    try {
      expect(await call("runPreflightCheck", {})).toEqual({ needsOwner: true });
      await call("setLocale", { locale: "ar" });
      await expect(call("ensureGmThread", { forceRecreate: false })).rejects.toThrow(
        /^لم تسجّل الدخول إلى أي خدمة نماذج بعد/,
      );
      providers = states("unauthenticated", "codex");
      expect(await call("runPreflightCheck", {})).toEqual({ needsOwner: false });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
