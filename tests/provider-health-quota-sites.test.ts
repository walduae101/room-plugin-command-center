import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  reconcileActiveWorkersWithModelController,
  spawnWithSmartFailover,
} from "../src/server/orchestrator";

// Codex quota is exhausted (weekly window 100%, every account limited) but the short cooldown
// already elapsed, so `provider_health.status` is "allowed" with no resetsAtMs. The old
// `db.isProviderHealthy` view calls this healthy; every routing site must call it unavailable.
const NOW = Date.UTC(2026, 11, 28, 0, 0, 0);
const WEEKLY_RESET = NOW + 6 * 24 * 3600_000;

function seedCodex(db: ExecutiveCenterDb, usedPercent: number): void {
  const exhausted = usedPercent >= 100;
  const window = {
    label: "Weekly limit",
    usedPercent,
    remainingPct: 100 - usedPercent,
    resetsAtMs: WEEKLY_RESET,
    windowDurationMs: 604_800_000,
    hoursLeft: 144,
    daysLeft: 6,
  };
  const account = (id: string, inUse: boolean) => ({
    id,
    label: "acc",
    plan: null,
    inUse,
    usable: true,
    limitedUntilMs: exhausted ? WEEKLY_RESET : null,
    windows: [window],
    pacingRegime: exhausted ? ("blocked" as const) : ("balanced" as const),
    usedPercent,
    remainingPct: 100 - usedPercent,
    resetsAtMs: WEEKLY_RESET,
    hoursLeft: 144,
    daysLeft: 6,
    error: null,
  });
  db.upsertProviderHealth({
    providerId: "codex",
    displayName: "Codex",
    status: "allowed",
    resetsAtMs: null,
    reason: "Cooldown reset elapsed",
    windows: [window],
    pacingRegime: "unknown",
    ready: true,
    enabledInCloudroom: true,
    pickerOrder: 0,
    accounts: [account("local", true), account("second", false)],
    updatedAt: NOW,
  });
}

function seedDb(codexUsedPercent: number): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_q", name: "QuotaProj", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "proj_q", autonomyMode: "full_autonomous", status: "active" });
  seedCodex(db, codexUsedPercent);
  db.upsertProviderHealth({
    providerId: "claude-code",
    displayName: "Claude Code",
    status: "allowed",
    usedPercent: 5,
    ready: true,
    enabledInCloudroom: true,
    pickerOrder: 1,
    updatedAt: NOW,
  });
  return db;
}

describe("orchestrator routing sites treat an exhausted quota with no cooldown as unavailable", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("safety refusal: escalates to Uncensored instead of counting quota-exhausted Codex as a healthy alternative", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb(100);
    expect(db.isProviderHealthy("codex", NOW)).toBe(true); // the old, cooldown-only view
    // The other standard providers are not ready, so Codex is the only "alternative" left.
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", ready: false });
    db.upsertProviderHealth({ providerId: "acp-opencode", status: "allowed", ready: false });
    db.upsertProviderHealth({
      providerId: "uncensored",
      displayName: "Uncensored",
      status: "allowed",
      creditsRemaining: 100000,
      creditsLimit: 100000,
      ready: true,
      enabledInCloudroom: true,
    });
    db.setSmartHarnessPolicy({
      safetyRefusalFallback: true,
      uncensoredEscalationEnabled: true,
      allowCloudCreditsForUncensored: true,
      uncensoredAfterStandardRefusals: 3,
    });

    const spawnCalls: Array<{ providerId?: string }> = [];
    const spawn = vi.fn(async (args: { providerId?: string }) => {
      spawnCalls.push(args);
      if (args.providerId === "claude-code") {
        throw new Error("Request refused by content policy");
      }
      return { id: "thr_unc", environmentId: "env_1" };
    });
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: { threads: { spawn } },
    } as unknown as RoomPluginApi;

    const res = await spawnWithSmartFailover({
      room,
      db,
      baseArgs: {
        projectId: "proj_q",
        environment: { type: "project-default" },
        title: "Task",
        visibility: "hidden",
        pluginMetadata: {},
        prompt: "do it",
      },
      candidates: [
        { providerId: "claude-code", model: "claude-opus-5[1m]", reasoningLevel: "high", permissionMode: null },
      ],
      projectIdForLog: "proj_q",
    });

    expect(res.usedLabel).toContain("[uncensored-fallback]");
    expect(res.usedChoice?.providerId).toBe("uncensored");
    expect(spawnCalls.some((c) => c.providerId === "codex")).toBe(false);
  });

  function makeReconcileRoom(spawned: Array<{ providerId?: string }>): RoomPluginApi {
    return {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_q", name: "QuotaProj", kind: "standard" }]) },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            status: "idle",
            providerId: threadId === "thr_codex" ? "codex" : "claude-code",
            archivedAt: null,
            deletedAt: null,
          })),
          defaultExecutionOptions: vi.fn(async ({ threadId }: { threadId: string }) => ({
            model: threadId === "thr_codex" ? "gpt-6.3-astra" : "claude-opus-5[1m]",
            permissionMode: "auto",
            reasoningLevel: "high",
            serviceTier: "default",
            source: "client/turn/requested",
          })),
          spawn: vi.fn(async (args: { providerId?: string }) => {
            spawned.push(args);
            return { id: `thr_switched_${spawned.length}`, environmentId: "env_1" };
          }),
          update: vi.fn(async (args: Record<string, unknown>) => args),
          archive: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          output: vi.fn(async () => ({ output: "" })),
          interactions: { list: vi.fn(async () => []) },
        },
        plugins: { callRpc: vi.fn(async () => null) },
        system: {
          providerStates: vi.fn(async () => ({ providers: [] })),
          usageLimits: vi.fn(async () => ({})),
          config: vi.fn(async () => ({ generalSettings: { defaultProviderId: "codex" } })),
          updateGeneralSettings: vi.fn(async () => ({})),
        },
        providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
        cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      },
    } as unknown as RoomPluginApi;
  }

  function seedDoingTask(db: ExecutiveCenterDb): string {
    const task = db.createTask({ projectId: "proj_q", title: "Fix checkout", assignedSeatId: "seat_builder" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_codex", lastHeartbeatAt: NOW - 5_000 });
    return task.id;
  }

  it("reconcile: moves a doing worker off quota-exhausted Codex even though no cooldown is recorded", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb(100);
    const taskId = seedDoingTask(db);
    const spawned: Array<{ providerId?: string }> = [];

    const switched = await reconcileActiveWorkersWithModelController(makeReconcileRoom(spawned), db, NOW);

    expect(switched).toEqual([taskId]);
    expect(spawned.length).toBeGreaterThan(0);
    expect(spawned.every((s) => s.providerId !== "codex")).toBe(true);
  });

  it("reconcile: leaves a worker on a healthy Codex (quota not exhausted) untouched", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb(50);
    seedDoingTask(db);
    const spawned: Array<{ providerId?: string }> = [];

    const switched = await reconcileActiveWorkersWithModelController(makeReconcileRoom(spawned), db, NOW);

    expect(switched).toEqual([]);
    expect(spawned).toHaveLength(0);
  });
});
