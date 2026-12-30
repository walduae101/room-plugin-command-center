import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ExecutiveCenterDb } from "../src/server/db";
import { isHostFaultText } from "../src/server/orchestrator";
import { syncUnifiedModelController } from "../src/server/unified-model-controller";

const HOST_TIMEOUT_REASON =
  "Auto cooldown (provider_unavailable): JSON-RPC request timed out: turn/start";

function liveConfig(defaultProviderId: string) {
  return {
    generalSettings: {
      showKeyboardHints: true,
      steerActiveThreadOnEnter: false,
      showDiagnosticEvents: false,
      defaultProviderId,
      streamerMode: false,
      telemetryEnabled: true,
      machineGitCredentialsEnabled: false,
      managedBranchPrefix: "room/",
      defaultMachineAccess: null,
      machineServerUrl: null,
      hiddenProviderIds: [],
      customProviderOrder: ["codex", "claude-code"],
    },
  };
}

function setup() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.setSmartHarnessPolicy({
    enabled: true,
    syncCloudroomDefaultProvider: true,
    autoModelPlanMode: "strict_allowlist",
    autoModelPlan: [
      { providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "high", enabled: true },
      { providerId: "claude-code", model: "claude-opus-5-5", reasoningEffort: "high", enabled: true },
    ],
  });
  let currentDefault = "codex";
  const saved: string[] = [];
  const room = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    sdk: {
      system: {
        config: vi.fn(async () => liveConfig(currentDefault)),
        updateGeneralSettings: vi.fn(async (p: Record<string, unknown>) => {
          currentDefault = String(p.defaultProviderId ?? "");
          saved.push(currentDefault);
          return p;
        }),
      },
    },
  } as unknown as RoomPluginApi;
  return { db, room, saved, getDefault: () => currentDefault };
}

describe("Unified Model Controller background failover", () => {
  it("fails over to the next healthy allowlist slot and returns to primary on the next periodic sync", async () => {
    const { db, room, getDefault } = setup();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 6 * 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", usedPercent: 19, ready: true });

    const s1 = await syncUnifiedModelController(room, db, { now });
    expect(s1.effectiveProviderId).toBe("claude-code");
    expect(s1.effectiveModel).toBe("claude-opus-5-5");
    expect(s1.fallbackActive).toBe(true);
    expect(getDefault()).toBe("claude-code");

    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 0, resetsAtMs: null, ready: true });
    const s2 = await syncUnifiedModelController(room, db, { now: now + 5 * 60_000 });
    expect(s2.effectiveProviderId).toBe("codex");
    expect(s2.fallbackActive).toBe(false);
    expect(getDefault()).toBe("codex");
  });

  it("ignores a host 'JSON-RPC request timed out: turn/start' cooldown when quota is left", async () => {
    const { db, room, getDefault } = setup();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 6 * 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", usedPercent: 19, ready: true });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "blocked",
      usedPercent: 19,
      resetsAtMs: now + 4 * 60_000,
      reason: HOST_TIMEOUT_REASON,
      ready: true,
    });
    // Only older versions stored such a row; the start of the plugin lifts it.
    expect(db.clearExpiredProviderBlocks(now, isHostFaultText)).toEqual(["claude-code"]);

    const s = await syncUnifiedModelController(room, db, { now });
    expect(s.effectiveProviderId).toBe("claude-code");
    expect(getDefault()).toBe("claude-code");
  });

  it("still treats a host-timeout cooldown as blocked when quota is exhausted", async () => {
    const { db, room } = setup();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 10, ready: true });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "blocked",
      usedPercent: 99,
      resetsAtMs: now + 4 * 60_000,
      reason: HOST_TIMEOUT_REASON,
      ready: true,
    });
    db.setSmartHarnessPolicy({
      autoModelPlan: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningEffort: "high", enabled: true },
        { providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "high", enabled: true },
      ],
    });
    expect(db.clearExpiredProviderBlocks(now, isHostFaultText)).toEqual([]);

    const s = await syncUnifiedModelController(room, db, { now });
    expect(s.effectiveProviderId).toBe("codex");
    expect(s.fallbackActive).toBe(true);
  });

  it("when every slot is blocked, never picks a slot whose known reset is later than another's", async () => {
    const { db, room, getDefault } = setup();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 6 * 86_400_000, ready: true });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: now + 10 * 60_000,
      reason: "Auto cooldown (quota_or_rate_limit): 429",
      ready: true,
    });

    const s = await syncUnifiedModelController(room, db, { now });
    expect(s.effectiveProviderId).toBe("claude-code");
    expect(getDefault()).toBe("claude-code");
  });
});
