// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearAccountTelemetryStateForTest,
  discoverAllProviderCatalogs,
} from "../src/server/provider-telemetry";
import {
  selectAdaptiveModelCandidates,
  selectCrossProviderCriticHint,
} from "../src/server/adaptive-router";
import { buildAiServiceModelCandidates } from "../src/server/critic";
import {
  computeDynamicPriorityRank,
  formatUnifiedModelControllerForPrompt,
  resolveEffectivePrioritySlots,
  syncUnifiedModelController,
} from "../src/server/unified-model-controller";
import { listedModel, providersDouble } from "./models-fixture";

function createTestDb(): ExecutiveCenterDb {
  return new ExecutiveCenterDb(new Database(":memory:"));
}

function makeRoom(providers?: ReturnType<typeof providersDouble>) {
  return {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      providers: providers ?? {
        list: vi.fn(async () => [
          { providerId: "codex", displayName: "Codex" },
          { providerId: "claude-code", displayName: "Claude Code" },
          { providerId: "acp-antigravity", displayName: "Antigravity" },
          { providerId: "uncensored", displayName: "Uncensored" },
          { providerId: "acp-opencode", displayName: "opencode" },
        ]),
        models: vi.fn(async () => ({ models: [] })),
        restartModelDiscovery: vi.fn(async () => ({ models: [] })),
      },
      system: {
        providerStates: vi.fn(async () => ({ providers: [] })),
        usageLimits: vi.fn(async () => ({})),
        config: vi.fn(async () => ({
          generalSettings: {
            defaultMachineAccess: null,
            defaultProviderId: "codex",
            machineGitCredentialsEnabled: false,
            machineServerUrl: null,
            managedBranchPrefix: "room/",
            showDiagnosticEvents: false,
            showKeyboardHints: true,
            steerActiveThreadOnEnter: false,
            streamerMode: false,
            telemetryEnabled: false,
            customProviderOrder: ["codex", "claude-code", "acp-antigravity", "uncensored"],
            hiddenProviderIds: ["acp-opencode"],
          },
        })),
        updateGeneralSettings: vi.fn(async (p: unknown) => p),
      },
      plugins: { callRpc: vi.fn(async () => null) },
      cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      threads: {
        get: vi.fn(async () => ({ id: "t1", status: "idle" })),
        spawn: vi.fn(async () => ({ id: "t1", environmentId: "env_1" })),
        send: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: "" })),
      },
    },
  } as unknown as RoomPluginApi;
}

describe("v1.1.0 — Full Per-Provider Model Catalog & Strict Allowlist Fallback Plan", () => {
  beforeEach(() => {
    cleanup();
    clearAccountTelemetryStateForTest();
  });
  afterEach(() => {
    cleanup();
    clearAccountTelemetryStateForTest();
  });

  it("discovers models per provider concurrently, caches results, and falls back gracefully on provider error", async () => {
    const db = createTestDb();
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", ready: true, enabledInCloudroom: true, pickerOrder: 0 });
    db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", ready: true, enabledInCloudroom: true, pickerOrder: 1 });
    db.upsertProviderHealth({ providerId: "acp-opencode", displayName: "opencode", status: "allowed", ready: true, enabledInCloudroom: false, pickerOrder: 2 });

    const providers = providersDouble({
      offered: {
        codex: [
          listedModel("gpt-6.3-astra", "GPT-6.3-Astra", "low ultra", "low", "", { isDefault: true }),
          listedModel("gpt-6.1-sol", "GPT-6.1 Sol", "low medium", "low"),
        ],
        "claude-code": [],
        "acp-opencode": [
          listedModel("opencode/big-pickle", "OpenCode/Big Pickle", "low", "low", "", { isDefault: true }),
        ],
      },
    });
    const seenArgs = providers.asked;
    const answer = providers.models;
    providers.models = async (args) => {
      const res = await answer(args);
      if (args.providerId === "claude-code") throw new Error("Simulated timeout");
      return res;
    };
    const room = makeRoom(providers);

    await discoverAllProviderCatalogs(room, db, { known: true });
    expect(seenArgs).toEqual([]);

    const first = await discoverAllProviderCatalogs(room, db);
    expect(seenArgs).toContain("codex");
    expect(seenArgs).toContain("claude-code");
    const codexGroup = first.providers.find((g) => g.providerId === "codex")!;
    expect(codexGroup.models.map((m) => m.model)).toEqual(["gpt-6.3-astra", "gpt-6.1-sol"]);
    expect(codexGroup.models[0]?.supportedEfforts).toEqual(["low", "ultra"]);

    const claudeGroup = first.providers.find((g) => g.providerId === "claude-code")!;
    expect(claudeGroup.loadError).toBe("timeout");
    expect(claudeGroup.models.length).toBeGreaterThan(0); // built-in fallback
    expect(claudeGroup.models.every((m) => m.offer === "unconfirmed")).toBe(true);

    // Second call uses cache (no extra SDK calls).
    const callsBefore = seenArgs.length;
    await discoverAllProviderCatalogs(room, db);
    expect(seenArgs.length).toBe(callsBefore);
  });

  it("strictly excludes unselected models across router, Smart Balancing (1.ج), Waterfall, Critic, Unified Controller, hidden providers (2.أ), and uncensoredModelPlan", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_strict", name: "Strict", kind: "standard" }]);
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", usedPercent: 10, ready: true, enabledInCloudroom: true, pickerOrder: 0 });
    db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", usedPercent: 20, ready: true, enabledInCloudroom: true, pickerOrder: 1 });
    db.upsertProviderHealth({ providerId: "acp-antigravity", displayName: "Antigravity", status: "allowed", usedPercent: 5, ready: true, enabledInCloudroom: true, pickerOrder: 2 });
    db.upsertProviderHealth({ providerId: "acp-opencode", displayName: "opencode", status: "allowed", usedPercent: 0, ready: true, enabledInCloudroom: false, pickerOrder: 3 });
    db.upsertProviderHealth({ providerId: "uncensored", displayName: "Uncensored", status: "allowed", usedPercent: 0, ready: true, enabledInCloudroom: true, pickerOrder: 4 });

    // Strict list: ONLY codex/gpt-6.3-astra (xhigh) and claude-code/claude-sonnet-5 (auto)
    db.setSmartHarnessPolicy({
      allowCloudCreditsForUncensored: true, syncCloudroomDefaultProvider: true,
      autoModelPlanMode: "strict_allowlist",
      allowSmartRerankWithinPlan: true,
      autoModelPlan: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "xhigh", enabled: true },
        { providerId: "claude-code", model: "claude-sonnet-5", reasoningEffort: "auto", enabled: true },
        { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningEffort: "high", enabled: false },
      ],
      uncensoredModelPlan: [
        { providerId: "uncensored", model: "uncensored/glm-5-3-flash-uncensored", reasoningEffort: "auto", enabled: true },
      ],
    });

    // Critical task picks #1 frontier gpt-6.3-astra with pinned xhigh; NO antigravity/opencode/opus-5-5!
    const critical = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_strict",
      riskLevel: "critical",
      attemptIndex: 0,
      isGm: true,
    });
    expect(critical.candidates.map((c) => `${c.providerId}/${c.model}`)).toEqual([
      "codex/gpt-6.3-astra",
      "claude-code/claude-sonnet-5",
    ]);
    expect(critical.candidates[0]?.reasoningLevel).toBe("xhigh");

    // Simple task with allowSmartRerankWithinPlan=true (1.ج) prefers lighter selected model (claude-sonnet-5)
    const simpleSmart = selectAdaptiveModelCandidates(db, {
      seatId: "seat_researcher",
      projectId: "proj_strict",
      riskLevel: "low",
      attemptIndex: 0,
      stageName: "research docs",
    });
    expect(simpleSmart.candidates.map((c) => `${c.providerId}/${c.model}`)).toEqual([
      "claude-code/claude-sonnet-5",
      "codex/gpt-6.3-astra",
    ]);

    // Switching allowSmartRerankWithinPlan=false strictly preserves #1 -> #2 waterfall even for simple tasks!
    db.setSmartHarnessPolicy({ allowSmartRerankWithinPlan: false });
    const simpleWaterfall = selectAdaptiveModelCandidates(db, {
      seatId: "seat_researcher",
      projectId: "proj_strict",
      riskLevel: "low",
      attemptIndex: 0,
      stageName: "research docs",
    });
    expect(simpleWaterfall.candidates.map((c) => `${c.providerId}/${c.model}`)).toEqual([
      "codex/gpt-6.3-astra",
      "claude-code/claude-sonnet-5",
    ]);

    // AI Critic uses ONLY allowed models with exact IDs.
    expect(buildAiServiceModelCandidates(db).map((c) => c.fullModel)).toEqual([
      "codex/gpt-6.3-astra",
      "claude-code/claude-sonnet-5",
    ]);
    // Cross-provider hint only picks from strict plan providers.
    expect(selectCrossProviderCriticHint(db, "codex")).toBe("claude-code");
    expect(selectCrossProviderCriticHint(db, "claude-code")).toBe("codex");

    // Dynamic priority rank returns 999 for excluded models.
    expect(computeDynamicPriorityRank(db, "codex", "gpt-6.3-astra")).toBe(1);
    expect(computeDynamicPriorityRank(db, "claude-code", "claude-sonnet-5")).toBe(2);
    expect(computeDynamicPriorityRank(db, "claude-code", "claude-opus-5-5[1m]")).toBe(999);
    expect(computeDynamicPriorityRank(db, "acp-antigravity", "gemini-4-neon")).toBe(999);

    // Block #1 -> Unified Model Controller falls back to #2 exact model.
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 3600_000, ready: true, enabledInCloudroom: true, pickerOrder: 0 });
    const room = makeRoom();
    const ctrl = await syncUnifiedModelController(room, db, { now });
    expect(ctrl.effectiveProviderId).toBe("claude-code");
    expect(ctrl.effectiveModel).toBe("claude-sonnet-5");
    expect(ctrl.fallbackActive).toBe(true);
    expect(formatUnifiedModelControllerForPrompt(db)).toContain("strictAllowlist=on(2 models");

    // Uncensored safety fallback respects uncensoredModelPlan strictly (2.أ).
    const uncSlots = resolveEffectivePrioritySlots(db, { requireUncensored: true });
    expect(uncSlots.map((s) => `${s.providerId}/${s.model}`)).toEqual([
      "uncensored/uncensored/glm-5-3-flash-uncensored",
    ]);
    const uncPick = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_strict",
      riskLevel: "medium",
      attemptIndex: 0,
      requireUncensored: true,
    });
    expect(uncPick.candidates.map((c) => `${c.providerId}/${c.model}`)).toEqual([
      "uncensored/uncensored/glm-5-3-flash-uncensored",
    ]);

    // Explicitly selecting a model from a provider hidden in Cloudroom is honored (2.أ).
    db.setSmartHarnessPolicy({
      autoModelPlan: [
        { providerId: "acp-opencode", model: "opencode/big-pickle", reasoningEffort: "auto", enabled: true },
      ],
    });
    const hiddenPick = resolveEffectivePrioritySlots(db);
    expect(hiddenPick.map((s) => `${s.providerId}/${s.model}`)).toEqual([
      "acp-opencode/opencode/big-pickle",
    ]);
  });
});
