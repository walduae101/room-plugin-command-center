// @vitest-environment jsdom
import Database from "better-sqlite3";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { CommandCenterDb } from "../src/server/db";
import {
  BLOCKED_PROVIDER_RECHECK_MS,
  clearAccountTelemetryStateForTest,
  computeAntigravityBucketPacing,
  computeEffectiveProviderPacing,
  computeProviderPacing,
  ensureOptimalProviderAccount,
  isCloudCreditsBilledModel,
  isFreeUnlimitedModel,
  markAntigravityBucketCooldown,
  maskAccountEmail,
  normalizeQuotaWindows,
  refreshProviderTelemetry,
  setCachedTelemetryForTest,
  tryRotateProviderAccount,
} from "../src/server/provider-telemetry";
import {
  classifyStruggleVsObstacle,
  clampEffortToSupported,
  selectAdaptiveModelCandidates,
} from "../src/server/adaptive-router";
import { buildAiServiceModelCandidates, evaluateTaskWithCritic } from "../src/server/critic";
import {
  MAX_SEAT_ROTATIONS_PER_SWEEP,
  classifyProviderFailure,
  clearAutonomousContinuationState,
  clearProviderHealthRotationCooldowns,
  ensureExecutiveGmOpsThread,
  ensureProjectGmThread,
  handleThreadEvent,
  migrateLegacyDependencyHolds,
  reconcileActiveWorkersWithModelController,
  rotateStaleGmThreadsIfIdle,
  spawnGmThreadWithFailover,
  spawnWithSmartFailover,
  switchAgentModelMidWork,
} from "../src/server/orchestrator";
import {
  buildSafeGeneralSettingsUpdate,
  formatUnifiedModelControllerForPrompt,
  resolveEffectivePrioritySlots,
  syncUnifiedModelController,
} from "../src/server/unified-model-controller";
import { formatGmInstructions } from "../src/shared/model";
import {
  DEFAULT_ALL_PROJECTS_GM_DEFAULT,
  DEFAULT_SMART_HARNESS_POLICY,
  emptyBoardSnapshot,
} from "../src/shared/ui-model";
import { SmartHarnessPanel } from "../src/app/SmartHarnessPanel";
import { RosterAndDecisions } from "../src/app/RosterAndDecisions";
import { resetUiStateForTest } from "../src/app/store";

function createTestDb(): CommandCenterDb {
  const sqlite = new Database(":memory:");
  return new CommandCenterDb(sqlite);
}

function makeFakeRoom(overrides: {
  spawn?: ReturnType<typeof vi.fn>;
  callRpc?: ReturnType<typeof vi.fn>;
  providerStates?: ReturnType<typeof vi.fn>;
  providerModels?: ReturnType<typeof vi.fn>;
  usageLimits?: ReturnType<typeof vi.fn>;
  cloudroomStatus?: ReturnType<typeof vi.fn>;
  refusalCheck?: ReturnType<typeof vi.fn>;
  output?: ReturnType<typeof vi.fn>;
  diff?: ReturnType<typeof vi.fn>;
  stop?: ReturnType<typeof vi.fn>;
  publish?: ReturnType<typeof vi.fn>;
} = {}): { room: RoomPluginApi; publish: ReturnType<typeof vi.fn> } {
  const publish = overrides.publish ?? vi.fn();
  const room = {
    log: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    realtime: { publish },
    sdk: {
      threads: {
        spawn: overrides.spawn ?? vi.fn(async () => ({ id: "thr_1", environmentId: "env_1" })),
        output: overrides.output ?? vi.fn(async () => ({ output: "" })),
        diff: overrides.diff ?? vi.fn(async () => ({ files: [] })),
        stop: overrides.stop ?? vi.fn(async () => undefined),
        send: vi.fn(async () => undefined),
        get: vi.fn(async () => ({ id: "thr_1", status: "idle" })),
        events: { list: vi.fn(async () => ({ events: [] })) },
      },
      plugins: {
        callRpc: overrides.callRpc ?? vi.fn(async () => null),
      },
      system: {
        providerStates:
          overrides.providerStates ??
          vi.fn(async () => ({
            providers: [
              { providerId: "codex", displayName: "Codex", status: "ready" },
              { providerId: "claude-code", displayName: "Claude Code", status: "ready" },
              { providerId: "acp-antigravity", displayName: "Antigravity", status: "ready" },
              { providerId: "cloudroom-agent", displayName: "Cloudroom", status: "ready" },
              { providerId: "uncensored", displayName: "Uncensored", status: "ready" },
            ],
          })),
        usageLimits: overrides.usageLimits ?? vi.fn(async () => ({})),
      },
      providers: {
        models: overrides.providerModels ?? vi.fn(async () => ({})),
        list: vi.fn(async () => []),
      },
      cloudroom: {
        status: overrides.cloudroomStatus ?? vi.fn(async () => ({ ready: true, planUsage: null })),
        refusalCheck: overrides.refusalCheck ?? vi.fn(async () => ({ refused: true })),
      },
      projects: {
        list: vi.fn(async () => []),
      },
    },
  } as unknown as RoomPluginApi;
  return { room, publish };
}

afterEach(() => {
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
  clearAutonomousContinuationState();
  resetUiStateForTest();
});

describe("Smart AI Harness & Model Fallback Audit Fixes (F1-F12)", () => {
  it("F1 & F2: auto mode generates a ranked multi-provider failover chain instead of empty {}", () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_1", name: "Alpha", kind: "standard" }]);
    const sel = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_1",
      riskLevel: "medium",
      attemptIndex: 0,
    });
    expect(sel.candidates.length).toBeGreaterThanOrEqual(3);
    const providers = new Set(sel.candidates.map((c) => c.providerId));
    expect(providers.has("codex")).toBe(true);
    expect(providers.has("claude-code")).toBe(true);
    expect(providers.has("acp-antigravity")).toBe(true);
    expect(providers.has("uncensored")).toBe(false);
  });

  it("F5 & F9: classifies 409 as workspace conflict (not provider outage) and HTTP 400 unsupported effort as invalid_model_or_effort", () => {
    expect(classifyProviderFailure("HTTP 409 conflict: worktree already in use")).toBe(
      "workspace_or_env",
    );
    expect(
      classifyProviderFailure("HTTP 400 Bad Request: reasoning effort xhigh is unsupported for this model"),
    ).toBe("invalid_model_or_effort");
    expect(
      classifyProviderFailure("Blocked", { category: "policy" }),
    ).toBe("policy_refusal");
    expect(
      classifyProviderFailure("Usage limit reached", { category: "rate-limit" }),
    ).toBe("quota_or_rate_limit");
    expect(
      classifyProviderFailure("Payment issue", { category: "billing" }),
    ).toBe("quota_or_rate_limit");
  });

  it("F9: spawnWithSmartFailover retries same model without reasoningLevel on HTTP 400 unsupported effort", async () => {
    const db = createTestDb();
    const spawn = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 400 Bad Request: unsupported reasoning effort"))
      .mockResolvedValueOnce({ id: "thr_ok", environmentId: "env_1" });
    const { room } = makeFakeRoom({ spawn });

    const res = await spawnWithSmartFailover({
      room,
      db,
      baseArgs: {
        projectId: "proj_1",
        environment: { type: "project-default" },
        title: "Test",
        visibility: "hidden",
        pluginMetadata: {},
        prompt: "hi",
      },
      candidates: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "xhigh", permissionMode: null },
      ],
      label: "Unit Test",
    });

    expect(res.spawned.id).toBe("thr_ok");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect((spawn.mock.calls[1]?.[0] as { reasoningLevel?: string }).reasoningLevel).toBeUndefined();
  });

  it("F10: clamps requested reasoning effort to model supportedEfforts", () => {
    expect(clampEffortToSupported("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(clampEffortToSupported("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(clampEffortToSupported("high", [])).toBeNull();
  });

  it("F7 & F12: preserves per-window resets without cross-window corruption and survives partial fetch errors", async () => {
    const db = createTestDb();
    const now = Date.now();
    const fiveH = now + 2 * 3_600_000;
    const sevenD = now + 6 * 86_400_000;
    const callRpc = vi.fn(async ({ pluginId }: { pluginId: string }) => {
      if (pluginId === "provider-usage") {
        return {
          machines: [
            {
              primary: true,
              providers: [
                {
                  providerId: "codex",
                  usage: {
                    status: "ok",
                    windows: [
                      { label: "5h session", usedPercent: 12, resetsAt: fiveH },
                      { label: "Weekly 7d", usedPercent: 60, resetsAt: sevenD },
                    ],
                  },
                },
                {
                  providerId: "acp-antigravity",
                  usage: { status: "error", error: "fetch failed" },
                },
              ],
            },
          ],
        };
      }
      return null;
    });
    const { room } = makeFakeRoom({
      callRpc,
      cloudroomStatus: vi.fn(async () => ({
        ready: true,
        planUsage: {
          plan: "pro",
          credits: 130_000,
          creditsLimit: 200_000,
          resetsAt: new Date(now + 10 * 86_400_000).toISOString(),
        },
      })),
    });

    await refreshProviderTelemetry(room, db, { force: true });
    const codex = db.listProviderHealth().find((h) => h.providerId === "codex")!;
    expect(codex.windows?.length).toBe(2);
    const w5 = codex.windows?.find((w) => w.label.includes("5h"))!;
    const w7 = codex.windows?.find((w) => w.label.includes("Weekly"))!;
    // Window percentages stay paired with their OWN reset times (never collapsed cross-window!).
    expect(w5.usedPercent).toBe(12);
    expect(w5.resetsAtMs).toBe(fiveH);
    expect(w7.usedPercent).toBe(60);
    expect(w7.resetsAtMs).toBe(sevenD);
    // Primary pacing window picks 7d (conserve when 6 days left & 40% remaining < expected ~86%).
    expect(codex.pacingRegime).toBe("conserve");
    // Cloud Credits populated for cloudroom-agent and uncensored.
    const cr = db.listProviderHealth().find((h) => h.providerId === "cloudroom-agent")!;
    expect(cr.creditsRemaining).toBe(130_000);
    expect(cr.creditsLimit).toBe(200_000);
  });

  it("Pacing math: 6 days left -> conserve (economy/low); 1 day left with 65% left -> redeem_surplus (frontier/boost)", () => {
    const now = Date.now();
    const policy = { ...DEFAULT_SMART_HARNESS_POLICY };

    const sixDaysWin = normalizeQuotaWindows(
      [{ label: "Weekly 7d", usedPercent: 60, resetsAt: now + 6 * 86_400_000 }],
      now,
    );
    const p6 = computeProviderPacing(sixDaysWin, "allowed", null, policy, now);
    expect(p6.pacingRegime).toBe("conserve");

    const oneDayWin = normalizeQuotaWindows(
      [{ label: "Weekly 7d", usedPercent: 35, resetsAt: now + 24 * 3_600_000 }],
      now,
    );
    const p1 = computeProviderPacing(oneDayWin, "allowed", null, policy, now);
    expect(p1.pacingRegime).toBe("redeem_surplus");

    const fullWin = normalizeQuotaWindows(
      [{ label: "Weekly 7d", usedPercent: 99, resetsAt: now + 24 * 3_600_000 }],
      now,
    );
    const pFull = computeProviderPacing(fullWin, "allowed", null, policy, now);
    expect(pFull.pacingRegime).toBe("blocked");
    expect(pFull.effectiveStatus).toBe("blocked");

    // Verify router acts on conserve vs redeem_surplus
    const db = createTestDb();
    db.syncProjects([{ id: "proj_p", name: "P", kind: "standard" }]);
    db.upsertProviderHealth({
      providerId: "codex",
      status: "allowed",
      usedPercent: 60,
      resetsAtMs: now + 6 * 86_400_000,
      pacingRegime: "conserve",
      windows: sixDaysWin,
    });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      usedPercent: 35,
      resetsAtMs: now + 24 * 3_600_000,
      pacingRegime: "redeem_surplus",
      windows: oneDayWin,
    });
    const pick = selectAdaptiveModelCandidates(db, {
      seatId: "seat_researcher",
      projectId: "proj_p",
      riskLevel: "low",
      attemptIndex: 0,
      stageName: "research",
    });
    // Surplus provider prioritized & upgraded!
    expect(pick.candidates[0]?.providerId).toBe("claude-code");
    expect(pick.redeemUpgraded).toBe(true);
    // Conserved provider downgraded to economy/low for simple task!
    const codexPick = pick.candidates.find((c) => c.providerId === "codex")!;
    expect(codexPick.reasoningLevel).toBe("low");
  });

  it("Struggle vs Obstacle: upgrades on technical retry, delegates external obstacles to Project GM", () => {
    const tech = classifyStruggleVsObstacle({
      errorMessage: "TypeScript compilation failed: TS2345 Argument of type string",
      attemptIndex: 1,
    });
    expect(tech.action).toBe("upgrade_and_retry");
    if (tech.action === "upgrade_and_retry") {
      expect(tech.preferDifferentProvider).toBe(true);
    }

    const missingKey = classifyStruggleVsObstacle({
      errorMessage: "Missing API key for Stripe (401 Unauthorized)",
      attemptIndex: 0,
    });
    expect(missingKey.action).toBe("delegate_project_gm");

    const noMac = classifyStruggleVsObstacle({
      errorMessage: "No Mac / Xcode required to sign iOS archive",
      attemptIndex: 0,
    });
    expect(noMac.action).toBe("delegate_project_gm");

    const conflict409 = classifyStruggleVsObstacle({
      errorMessage: "HTTP 409 conflict: workspace locked",
      attemptIndex: 0,
    });
    expect(conflict409.action).toBe("delegate_project_gm");
  });

  it("F3 & F11: 5-level override hierarchy resolves Exec GM -> All Projects' GM -> Per-Project GM -> All Agents -> Per-Project Agents", async () => {
    const db = createTestDb();
    db.syncProjects([
      { id: "proj_a", name: "Alpha", kind: "standard" },
      { id: "proj_b", name: "Beta", kind: "standard" },
    ]);
    db.upsertSeat({
      id: "seat_gm",
      name: "Executive GM",
      role: "General Manager",
      modelMode: "custom",
      providerId: "claude-code",
      model: "claude-opus-5[1m]",
      reasoningLevel: "high",
      modelPool: [
        {
          providerId: "claude-code",
          model: "claude-opus-5[1m]",
          reasoningLevel: "high",
          permissionMode: null,
        },
      ],
    });

    // Level 1: Exec GM custom
    expect(db.resolveGmExecutionSpec("executive").source).toBe("exec_gm_custom");
    // Level 2: All Projects' GM default (auto Smart Harness by default)
    expect(db.resolveGmExecutionSpec("project", "proj_a").source).toBe("all_projects_gm_auto");
    db.setAllProjectsGmDefault({
      mode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
      ],
    });
    expect(db.resolveGmExecutionSpec("project", "proj_a").source).toBe("all_projects_gm_custom");
    expect(db.resolveGmExecutionSpec("project", "proj_a").choices[0]?.providerId).toBe("codex");
    // Switch All Projects' GM to inherit_exec
    db.setAllProjectsGmDefault({ mode: "inherit_exec" });
    expect(db.resolveGmExecutionSpec("project", "proj_a").source).toBe("exec_gm_custom");
    // Level 3: Per-Project GM custom overrides All Projects' GM
    db.updateProjectProfile({
      projectId: "proj_b",
      gmMode: "custom",
      gmModelPool: [
        { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high", permissionMode: null },
      ],
    });
    expect(db.resolveGmExecutionSpec("project", "proj_b").source).toBe("project_gm_custom");
    expect(db.resolveGmExecutionSpec("project", "proj_b").choices[0]?.providerId).toBe(
      "acp-antigravity",
    );

    // Multi-step GM failover works even when custom Project GM passes seat=null
    const spawn = vi
      .fn()
      .mockRejectedValueOnce(new Error("429 rate limit exceeded on acp-antigravity"))
      .mockResolvedValueOnce({ id: "thr_gm_fallback", environmentId: "env_gm" });
    const { room } = makeFakeRoom({ spawn });
    const spawned = await spawnGmThreadWithFailover(
      room,
      db,
      {
        projectId: "proj_b",
        environment: { type: "project-default" },
        title: "GM Beta",
        visibility: "visible",
        pluginMetadata: { boardRole: "gm" },
        prompt: "hi",
      },
      { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" },
      null,
      "proj_b",
      "project",
    );
    expect(spawned.id).toBe("thr_gm_fallback");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("Multi-Account (accounts.list / accounts.use): masks emails, keeps provider allowed when sibling healthy, rotates on 429 before switching providers", async () => {
    expect(maskAccountEmail("developer@example.com")).toBe("de***@example.com");

    const db = createTestDb();
    const now = Date.now();
    const codexAccounts = [
      {
        id: "acc_1",
        name: "Work 1",
        email: "work1@example.com",
        plan: "pro",
        inUse: true,
        limitedUntil: now + 3_600_000,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 100, resetsAt: now + 3_600_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
      {
        id: "acc_2",
        name: "Personal 2",
        email: "personal2@example.com",
        plan: "pro",
        inUse: false,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 20, resetsAt: now + 5 * 86_400_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
      {
        id: "acc_3",
        name: "Signed Out",
        email: "out@example.com",
        plan: "free",
        inUse: false,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 0, resetsAt: now + 5 * 86_400_000 }],
        needsSignIn: true,
        limitedLogin: false,
        signedOut: true,
        localSignedOut: false,
      },
    ];

    const useCalls: Array<Record<string, unknown>> = [];
    const callRpc = vi.fn(
      async ({
        pluginId,
        method,
        input,
      }: {
        pluginId: string;
        method: string;
        input: Record<string, unknown>;
      }) => {
        if (pluginId === "accounts" && method === "accounts.list" && input.provider === "codex") {
          return codexAccounts;
        }
        if (pluginId === "accounts" && method === "accounts.use") {
          useCalls.push(input);
          for (const a of codexAccounts) a.inUse = a.id === input.id;
          return null;
        }
        return null;
      },
    );

    const { room, publish } = makeFakeRoom({ callRpc });
    await refreshProviderTelemetry(room, db, { force: true });

    const codex = db.listProviderHealth().find((h) => h.providerId === "codex")!;
    // Provider stays ALLOWED because sibling acc_2 is healthy!
    expect(codex.status).toBe("allowed");
    expect(codex.accounts?.length).toBe(3);
    expect(codex.accounts?.find((a) => a.id === "acc_3")?.usable).toBe(false);

    // Rotation picks acc_2 (NEVER acc_3 which needs sign-in)
    const rot = await tryRotateProviderAccount(room, db, "codex", {
      reason: "429 rate limit",
      mode: "failover",
    });
    expect(rot.switched).toBe(true);
    expect(rot.toAccountId).toBe("acc_2");
    expect(useCalls).toEqual([{ provider: "codex", id: "acc_2", where: "limit_card" }]);
    expect(publish).toHaveBeenCalledWith(
      "owner-attention",
      expect.objectContaining({ kind: "harness" }),
    );
  });

  it("Multi-Account spawnWithSmartFailover: rotates same provider on 429 before failing over to next provider, and falls over when all accounts fail", async () => {
    const db = createTestDb();
    const now = Date.now();
    const makeAccounts = () => [
      {
        id: "acc_1",
        name: "Primary",
        email: "a1@example.com",
        plan: "pro",
        inUse: true,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 40, resetsAt: now + 5 * 86_400_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
      {
        id: "acc_2",
        name: "Secondary",
        email: "a2@example.com",
        plan: "pro",
        inUse: false,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 10, resetsAt: now + 5 * 86_400_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
    ];

    // Case 1: 429 on acc_1 -> rotates to acc_2 -> succeeds on SAME provider (codex)!
    const list1 = makeAccounts();
    const useCalls1: Array<Record<string, unknown>> = [];
    const spawn1 = vi
      .fn()
      .mockRejectedValueOnce(new Error("429 rate limit on codex"))
      .mockResolvedValueOnce({ id: "thr_codex_acc2", environmentId: "env_1" });
    const callRpc1 = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: Record<string, unknown> }) => {
      if (pluginId === "accounts" && method === "accounts.list" && input.provider === "codex") return list1;
      if (pluginId === "accounts" && method === "accounts.use") {
        useCalls1.push(input);
        for (const a of list1) a.inUse = a.id === input.id;
        return null;
      }
      return null;
    });
    const r1 = makeFakeRoom({ spawn: spawn1, callRpc: callRpc1 }).room;
    const res1 = await spawnWithSmartFailover({
      room: r1,
      db,
      baseArgs: {
        projectId: "proj_ma1",
        environment: { type: "project-default" },
        title: "MA Test 1",
        visibility: "hidden",
        pluginMetadata: {},
        prompt: "hi",
      },
      candidates: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
        { providerId: "claude-code", model: "claude-opus-5[1m]", reasoningLevel: "high", permissionMode: null },
      ],
    });
    expect(res1.spawned.id).toBe("thr_codex_acc2");
    expect(res1.usedChoice?.providerId).toBe("codex");
    expect(useCalls1).toEqual([{ provider: "codex", id: "acc_2", where: "limit_card" }]);
    expect(spawn1).toHaveBeenCalledTimes(2);
    expect(db.isProviderHealthy("codex")).toBe(true);

    // Case 2: BOTH codex accounts return 429 -> rotates once, exhausts codex, marks cooldown, succeeds on claude-code!
    clearAccountTelemetryStateForTest();
    const list2 = makeAccounts();
    const useCalls2: Array<Record<string, unknown>> = [];
    const spawn2 = vi.fn(async (args: { providerId?: string }) => {
      if (args.providerId === "codex") throw new Error("429 rate limit on codex");
      return { id: "thr_claude_ok", environmentId: "env_2" };
    });
    const callRpc2 = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: Record<string, unknown> }) => {
      if (pluginId === "accounts" && method === "accounts.list" && input.provider === "codex") return list2;
      if (pluginId === "accounts" && method === "accounts.use") {
        useCalls2.push(input);
        for (const a of list2) a.inUse = a.id === input.id;
        return null;
      }
      return null;
    });
    const r2 = makeFakeRoom({ spawn: spawn2, callRpc: callRpc2 }).room;
    const res2 = await spawnWithSmartFailover({
      room: r2,
      db,
      baseArgs: {
        projectId: "proj_ma2",
        environment: { type: "project-default" },
        title: "MA Test 2",
        visibility: "hidden",
        pluginMetadata: {},
        prompt: "hi",
      },
      candidates: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
        { providerId: "claude-code", model: "claude-opus-5[1m]", reasoningLevel: "high", permissionMode: null },
      ],
    });
    expect(res2.spawned.id).toBe("thr_claude_ok");
    expect(res2.usedChoice?.providerId).toBe("claude-code");
    expect(useCalls2).toEqual([{ provider: "codex", id: "acc_2", where: "limit_card" }]);
    expect(db.isProviderHealthy("codex")).toBe(false);
  });

  it("Multi-Account surplus redemption: ensureOptimalProviderAccount switches to expiring sibling account", async () => {
    const db = createTestDb();
    const now = Date.now();
    const accounts = [
      {
        id: "acc_bal",
        name: "Primary",
        email: "p@example.com",
        plan: "pro",
        inUse: true,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 30, resetsAt: now + 5 * 86_400_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
      {
        id: "acc_exp",
        name: "Expiring Soon",
        email: "e@example.com",
        plan: "pro",
        inUse: false,
        limitedUntil: null,
        error: null,
        credits: null,
        windows: [{ label: "Weekly 7d", usedPercent: 35, resetsAt: now + 18 * 3_600_000 }],
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      },
    ];
    const usedIds: string[] = [];
    const callRpc = vi.fn(
      async ({
        pluginId,
        method,
        input,
      }: {
        pluginId: string;
        method: string;
        input: { provider?: string; id?: string };
      }) => {
        if (pluginId === "accounts" && method === "accounts.list" && input.provider === "claude-code") {
          return accounts;
        }
        if (pluginId === "accounts" && method === "accounts.use" && input.id) {
          usedIds.push(input.id);
          return null;
        }
        return null;
      },
    );
    const { room } = makeFakeRoom({ callRpc });
    await refreshProviderTelemetry(room, db, { force: true });
    const res = await ensureOptimalProviderAccount(room, db, "claude-code");
    expect(res.switched).toBe(true);
    expect(res.toAccountId).toBe("acc_exp");
    expect(usedIds).toEqual(["acc_exp"]);
  });

  it("F8: Safety refusal switches standard provider first, then escalates to Cloudroom uncensored (+ banner); never false-positives on real diffs", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_s", name: "Shield", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_s", autonomyMode: "full_autonomous" });
    const task = db.createTask({
      projectId: "proj_s",
      title: "Security audit helper",
      targetOutcome: "Audit auth guards",
    });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_ref_1" }, "owner");

    const spawnedProviders: string[] = [];
    let spawnCount = 0;
    const spawn = vi.fn(async (args: { providerId?: string }) => {
      spawnCount += 1;
      spawnedProviders.push(args.providerId ?? "auto");
      return { id: `thr_next_${spawnCount}`, environmentId: "env_1" };
    });
    const refusalCheck = vi.fn(async () => ({ refused: true }));
    const { room, publish } = makeFakeRoom({ spawn, refusalCheck });

    // Refusal #1 via thread.failed errorInfo.category="policy" -> alternate standard provider
    await handleThreadEvent(room, db, "failed", "thr_ref_1", "Policy refused", {
      category: "policy",
      providerId: "claude-code",
    });
    expect(spawnedProviders[0]).toBeTruthy();
    expect(spawnedProviders[0]).not.toBe("claude-code");
    expect(spawnedProviders[0]).not.toBe("uncensored");
    // Refusing provider is NOT globally blocked!
    expect(db.isProviderHealthy("claude-code")).toBe(true);

    // Refusal #2 -> escalates to Cloudroom uncensored + emits top-banner notice!
    const t2Id = `thr_next_${spawnCount}`;
    await handleThreadEvent(room, db, "failed", t2Id, "Policy refused again", {
      category: "policy",
      providerId: spawnedProviders[0]!,
    });
    expect(spawnedProviders[1]).toBe("uncensored");
    expect(publish).toHaveBeenCalledWith(
      "owner-attention",
      expect.objectContaining({ kind: "harness", taskId: task.id }),
    );

    // Idle turn WITH real file changes MUST NOT be misclassified as refusal
    const t3Id = `thr_next_${spawnCount}`;
    const roomWithDiff = makeFakeRoom({
      spawn: vi.fn(async () => ({ id: "thr_should_not_spawn", environmentId: "env_1" })),
      output: vi.fn(async () => ({ output: "I cannot assist with unsafe payloads, here are safe tests." })),
      diff: vi.fn(async () => ({ files: [{ path: "src/auth.test.ts" }] })),
      refusalCheck,
    }).room;
    await handleThreadEvent(roomWithDiff, db, "idle", t3Id);
    expect(refusalCheck).not.toHaveBeenCalled();
  });
});

describe("SmartHarnessPanel & 5-level Settings UI", () => {
  it("renders live provider quotas in Western digits (0-9), multi-account switch button, and policy toggle", async () => {
    const now = Date.now();
    const updateSmartHarnessPolicy = vi.fn(async (raw: unknown) => {
      const { policy } = raw as { policy: Record<string, unknown> };
      return {
        policy: { ...DEFAULT_SMART_HARNESS_POLICY, ...policy },
        snapshot: {
          ...emptyBoardSnapshot(),
          smartHarnessPolicy: { ...DEFAULT_SMART_HARNESS_POLICY, ...policy },
        },
      };
    });
    const switchProviderAccount = vi.fn(async (raw: unknown) => {
      const { providerId, accountId } = raw as { providerId: string; accountId: string };
      return {
        providerId,
        accountId,
        snapshot: emptyBoardSnapshot(),
      };
    });

    const view = renderSlot(
      {
        component: () => (
          <SmartHarnessPanel
            policy={DEFAULT_SMART_HARNESS_POLICY}
            updatedAt={now}
            locale="ar"
            providerHealth={[
              {
                providerId: "codex",
                displayName: "Codex",
                status: "allowed",
                usedPercent: 35,
                remainingPct: 65,
                resetsAtMs: now + 20 * 3_600_000,
                hoursLeft: 20,
                daysLeft: 0.8,
                pacingRegime: "redeem_surplus",
                reason: "",
                updatedAt: now,
                accounts: [
                  {
                    id: "acc_1",
                    label: "Work",
                    plan: "pro",
                    inUse: true,
                    usable: true,
                    limitedUntilMs: null,
                    windows: [],
                    pacingRegime: "balanced",
                    usedPercent: 50,
                    remainingPct: 50,
                    resetsAtMs: now + 5 * 86_400_000,
                    hoursLeft: 120,
                    daysLeft: 5,
                    error: null,
                  },
                  {
                    id: "acc_2",
                    label: "Backup",
                    plan: "pro",
                    inUse: false,
                    usable: true,
                    limitedUntilMs: null,
                    windows: [],
                    pacingRegime: "redeem_surplus",
                    usedPercent: 35,
                    remainingPct: 65,
                    resetsAtMs: now + 20 * 3_600_000,
                    hoursLeft: 20,
                    daysLeft: 0.8,
                    error: null,
                  },
                ],
              },
            ]}
          />
        ),
      },
      {},
      {
        rpc: {
          updateSmartHarnessPolicy,
          switchProviderAccount,
          refreshProviderTelemetry: vi.fn(async () => ({
            providers: [],
            updatedAt: now,
            snapshot: emptyBoardSnapshot(),
          })),
        },
      },
    );

    const text = view.container.textContent ?? "";
    expect(text).toContain("65%");
    expect(text).toContain("استثمار فائض");
    // Ensure strictly Western digits (0-9)
    expect(/[٠-٩]/.test(text)).toBe(false);

    // Click inactive Backup account to switch
    const backupBtn = view.getByText(/Backup/);
    fireEvent.click(backupBtn);
    await waitFor(() => {
      expect(switchProviderAccount).toHaveBeenCalledWith({
        providerId: "codex",
        accountId: "acc_2",
      });
    });

    // Toggle master switch
    const masterSwitch = view.getByRole("switch", { name: "تفعيل المُنسّق الذكي" });
    fireEvent.click(masterSwitch);
    await waitFor(() => {
      expect(updateSmartHarnessPolicy).toHaveBeenCalledWith({
        policy: { enabled: false },
      });
    });
  });

  it("renders All Projects' GM 3-way selector in Defaults tab", async () => {
    const updateAllProjectsGmDefault = vi.fn(async (raw: unknown) => {
      const input = raw as Record<string, unknown>;
      return {
        allProjectsGmDefault: { ...DEFAULT_ALL_PROJECTS_GM_DEFAULT, ...input },
        snapshot: emptyBoardSnapshot(),
      };
    });
    const snap = emptyBoardSnapshot();
    const view = renderSlot(
      {
        component: () => (
          <RosterAndDecisions
            seats={snap.seats}
            projectSeatOverrides={[]}
            tasteProfile={[]}
            projects={[]}
            selectedProjectId={null}
            allProjectsGmDefault={DEFAULT_ALL_PROJECTS_GM_DEFAULT}
            smartHarnessPolicy={DEFAULT_SMART_HARNESS_POLICY}
            providerHealth={[]}
            locale="ar"
            embedded
            activeSubTab="defaults"
          />
        ),
      },
      {},
      { rpc: { updateAllProjectsGmDefault } },
    );

    const inheritBtn = view.getByRole("button", { name: "يرث التنفيذي" });
    expect(inheritBtn).toBeTruthy();
    fireEvent.click(inheritBtn);
    await waitFor(() => {
      expect(updateAllProjectsGmDefault).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "inherit_exec" }),
      );
    });
  });
});

describe("v1.0.5 Global 5-Tier Priority, Zero Cloudroom Credits & Live Failover", () => {
  it("enforces exact default order: ChatGPT -> Claude -> Antigravity 1P -> Antigravity/Opus 3P -> Unlimited Free, excluding cloudroom-agent", () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_prio", name: "Priority", kind: "standard" }]);
    expect(DEFAULT_SMART_HARNESS_POLICY.allowCloudCreditsForStandardTasks).toBe(false);

    const sel = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_prio",
      riskLevel: "high",
      attemptIndex: 0,
    });
    const summary = sel.candidates.map((c) => `${c.providerId}:${c.model}`);
    expect(sel.candidates[0]?.providerId).toBe("codex");
    expect(sel.candidates[1]?.providerId).toBe("claude-code");
    expect(sel.candidates[2]?.providerId).toBe("acp-antigravity");
    expect(sel.candidates[2]?.model).not.toMatch(/claude|opus|sonnet/i);
    expect(sel.candidates[3]?.providerId).toBe("acp-antigravity");
    expect(sel.candidates[3]?.model).toBe("claude-opus-5-5");
    expect(sel.candidates[4]?.providerId).toBe("acp-opencode");
    expect(sel.candidates[4]?.model).toBe("opencode/big-pickle");
    expect(summary.some((s) => s.startsWith("cloudroom-agent:"))).toBe(false);
    expect(summary.some((s) => s.startsWith("uncensored:"))).toBe(false);

    // Classifier helpers strictly block billed cloudroom/nearai models and allow only free unlimited.
    expect(isCloudCreditsBilledModel("cloudroom-agent", "cloudroom/gpt-6.3-astra")).toBe(true);
    expect(isCloudCreditsBilledModel("acp-opencode", "cloudroom/claude-opus-5.5")).toBe(true);
    expect(isCloudCreditsBilledModel("acp-opencode", "nearai/openai/gpt-6.3-astra")).toBe(true);
    expect(isFreeUnlimitedModel("acp-opencode", "opencode/big-pickle")).toBe(true);
    expect(isFreeUnlimitedModel("acp-opencode", "opencode/deepseek-v4.1-flash-free")).toBe(true);
    expect(isFreeUnlimitedModel("acp-opencode", "cloudroom/claude-opus-5.5")).toBe(false);
    expect(isFreeUnlimitedModel("acp-opencode", "nearai/anthropic/claude-opus-5-5")).toBe(false);

    // Emergency custom-pool fallback also excludes cloudroom-agent by default.
    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      modelPool: [
        { providerId: "cloudroom-agent", model: "cloudroom/gpt-6.3-astra", reasoningLevel: "medium", permissionMode: null },
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
      ],
    });
    const customSel = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_prio",
      riskLevel: "medium",
      attemptIndex: 0,
    });
    expect(customSel.candidates.some((c) => c.providerId === "cloudroom-agent")).toBe(false);
    expect(customSel.candidates[0]?.providerId).toBe("codex");
  });

  it("separates Antigravity 1P and 3P (Opus) windows and keeps Opus healthy when 1P weekly is 98%", () => {
    const db = createTestDb();
    const now = Date.now();
    const agWindows = normalizeQuotaWindows(
      [
        { label: "Five-hour limit", usedPercent: 19, resetsAt: now + 3 * 3_600_000 },
        { label: "Weekly limit", usedPercent: 98, resetsAt: now + 3 * 86_400_000 },
        { label: "Weekly · 3P", usedPercent: 8, resetsAt: now + 6 * 86_400_000 },
      ],
      now,
    );
    const eff = computeEffectiveProviderPacing(
      "acp-antigravity",
      agWindows,
      "allowed",
      null,
      DEFAULT_SMART_HARNESS_POLICY,
      now,
    );
    expect(eff.effectiveStatus).toBe("warning");
    expect(eff.remainingPct).toBe(92);

    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: now + 6 * 86_400_000,
      ready: true,
    });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      ready: false,
    });
    // ready=0 MUST return false from isProviderHealthy!
    expect(db.isProviderHealthy("claude-code", now)).toBe(false);

    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: eff.effectiveStatus,
      usedPercent: eff.usedPercent,
      resetsAtMs: eff.resetsAtMs,
      pacingRegime: eff.pacingRegime,
      windows: agWindows,
      ready: true,
    });

    const pick = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_ag",
      riskLevel: "high",
      attemptIndex: 0,
    });
    expect(pick.candidates[0]?.providerId).toBe("acp-antigravity");
    expect(pick.candidates[0]?.model).toBe("claude-opus-5-5");

    // 1P bucket cooldown must NOT block 3P Opus!
    markAntigravityBucketCooldown("1p", now + 600_000);
    expect(
      computeAntigravityBucketPacing(agWindows, "allowed", null, DEFAULT_SMART_HARNESS_POLICY, "1p", now)
        .effectiveStatus,
    ).toBe("blocked");
    expect(
      computeAntigravityBucketPacing(agWindows, "allowed", null, DEFAULT_SMART_HARNESS_POLICY, "3p", now)
        .effectiveStatus,
    ).not.toBe("blocked");
  });

  it("AI Critic fails over across priority aiServices without getting stuck on Codex HTTP 429", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_cr", name: "CriticTest", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_cr", autonomyMode: "full_autonomous" });
    const task = db.createTask({ projectId: "proj_cr", title: "Verify build", targetOutcome: "Pass tests" });
    db.addEvidence({
      taskId: task.id,
      kind: "test_output",
      summary: "All tests passed 10/10.",
      details: "vitest exit 0",
    });

    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: now + 3_600_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", ready: true });
    const agWindows = normalizeQuotaWindows(
      [
        { label: "Weekly limit", usedPercent: 98, resetsAt: now + 3 * 86_400_000 },
        { label: "Weekly · 3P", usedPercent: 8, resetsAt: now + 6 * 86_400_000 },
      ],
      now,
    );
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      windows: agWindows,
      ready: true,
    });

    const cands = buildAiServiceModelCandidates(db);
    expect(cands.map((c) => c.fullModel)).toEqual([
      "claude-code/claude-sonnet-5-5",
      "acp-antigravity/claude-opus-5-5",
      "acp-antigravity/claude-sonnet-5-5",
    ]);

    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 429: rate limit reached"))
      .mockResolvedValueOnce({
        verdict: "pass",
        confidence: 92,
        summary: "Verified via Antigravity Opus failover.",
        gaps: [],
      });
    const { room } = makeFakeRoom();
    (room as unknown as { experimental_aiServices: { complete: typeof complete } }).experimental_aiServices = {
      complete,
    };

    const decision = await evaluateTaskWithCritic(room, db, task);
    expect(decision.verdict).toBe("pass");
    expect(decision.confidence).toBe(92);
    expect((complete.mock.calls[0]?.[0] as { model?: string }).model).toBe("claude-code/claude-sonnet-5-5");
    expect((complete.mock.calls[1]?.[0] as { model?: string }).model).toBe("acp-antigravity/claude-opus-5-5");
  });

  it("auto-rotates idle GM and Ops threads off errored/cloudroom-agent/blocked providers and stops deferral thrashing", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_rot", name: "RotProj", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_rot", gmThreadId: "thr_bad_gm", autonomyMode: "full_autonomous" });
    db.setExecutiveOpsThreadId("thr_bad_ops");
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: now + 3_600_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", ready: true });

    const spawned: Array<{ providerId?: string; title?: string }> = [];
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_rot", name: "RotProj", kind: "standard" }]) },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_bad_gm") {
              return { id: threadId, status: "error", providerId: "codex", archivedAt: null, deletedAt: null };
            }
            if (threadId === "thr_bad_ops") {
              return { id: threadId, status: "idle", providerId: "cloudroom-agent", archivedAt: null, deletedAt: null };
            }
            return { id: threadId, status: "idle", providerId: "claude-code", archivedAt: null, deletedAt: null };
          }),
          spawn: vi.fn(async (args: { providerId?: string; title?: string }) => {
            spawned.push(args);
            return { id: `thr_new_${spawned.length}`, environmentId: "env_1" };
          }),
          archive: vi.fn(async () => undefined),
          update: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          output: vi.fn(async () => ({ output: "" })),
        },
        plugins: { callRpc: vi.fn(async () => null) },
        system: { providerStates: vi.fn(async () => ({ providers: [] })), usageLimits: vi.fn(async () => ({})) },
        providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
        cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      },
    } as unknown as RoomPluginApi;

    const projRes = await ensureProjectGmThread(room, db, "proj_rot");
    expect(projRes.created).toBe(true);
    expect(projRes.rotatedFromThreadId).toBe("thr_bad_gm");
    expect(spawned[0]?.providerId).toBe("claude-code");

    const opsRes = await ensureExecutiveGmOpsThread(room, db);
    expect(opsRes.created).toBe(true);
    expect(opsRes.rotatedFromThreadId).toBe("thr_bad_ops");
    expect(spawned[1]?.providerId).toBe("claude-code");

    // Watchdog anti-thrash: skipRecentlyDeferred holds a just-deferred task for 30m until a sibling finishes.
    const held = db.createTask({ projectId: "proj_rot", title: "Deferred QA task", targetOutcome: "Wait" });
    db.updateTask(held.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waiting" }, "owner");
    const mig = await migrateLegacyDependencyHolds(room, db, "proj_rot", {
      skipRecentlyDeferred: true,
      now: Date.now() + 60_000,
    });
    expect(mig.migratedCount).toBe(0);
    expect(db.getTask(held.id)?.stage).toBe("blocked");
  });
});

describe("v1.0.6 5-Min Early-Reset Recovery Probe, Priority Return & Host-504 Guard", () => {
  it("re-probes blocked Codex with check=manual every 5 min, clears future resetsAtMs on early free reset, and restores Priority #1", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_rec", name: "Recovery", kind: "standard" }]);
    const t0 = Date.now();
    // Seed codex blocked for 6.3 days (100% used).
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      pacingRegime: "blocked",
      usedPercent: 100,
      resetsAtMs: t0 + 6 * 86_400_000,
      reason: "Weekly limit reached",
      ready: true,
      windows: normalizeQuotaWindows(
        [{ label: "Weekly limit", usedPercent: 100, resetsAt: t0 + 6 * 86_400_000 }],
        t0,
      ),
    });

    const listChecks: string[] = [];
    const callRpc = vi.fn(
      async ({
        pluginId,
        method,
        input,
      }: {
        pluginId: string;
        method: string;
        input: { provider?: string; check?: string };
      }) => {
        if (pluginId === "accounts" && method === "accounts.list" && input.provider === "codex") {
          listChecks.push(input.check ?? "");
          // Early free reset happened before scheduled 6-day due date!
          return [
            {
              id: "acc_local",
              name: "Main",
              email: "dev@example.com",
              plan: "pro",
              inUse: true,
              limitedUntil: null,
              error: null,
              credits: null,
              windows: [{ label: "Weekly limit", usedPercent: 0, resetsAt: t0 + 7 * 86_400_000 }],
              needsSignIn: false,
              limitedLogin: false,
              signedOut: false,
              localSignedOut: false,
            },
          ];
        }
        return null;
      },
    );

    const { room, publish } = makeFakeRoom({ callRpc });
    const tel = await refreshProviderTelemetry(room, db, { now: t0 + BLOCKED_PROVIDER_RECHECK_MS + 1000 });
    expect(listChecks).toContain("manual");
    expect(tel.recoveredProviderIds).toContain("codex");
    const codex = db.listProviderHealth().find((h) => h.providerId === "codex")!;
    expect(codex.status).toBe("allowed");
    expect(codex.remainingPct).toBe(100);
    expect(codex.reason).toBe("");
    expect(db.isProviderHealthy("codex", t0 + BLOCKED_PROVIDER_RECHECK_MS + 1000)).toBe(true);
    expect(publish).toHaveBeenCalledWith(
      "owner-attention",
      expect.objectContaining({ kind: "harness" }),
    );
    // Router immediately picks Codex Priority #1 again!
    const pick = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_rec",
      riskLevel: "high",
      attemptIndex: 0,
    });
    expect(pick.candidates[0]?.providerId).toBe("codex");
  });

  it("promotes idle GM threads back up to recovered Codex and caps seat_agent rotations to 3 per sweep", async () => {
    clearProviderHealthRotationCooldowns();
    const db = createTestDb();
    db.syncProjects([{ id: "proj_up", name: "PromoProj", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_up",
      gmThreadId: "thr_fallback_gm",
      autonomyMode: "full_autonomous",
    });
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 0, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", usedPercent: 10, ready: true });
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", usedPercent: 10, ready: true });

    // Seed 5 idle seat_agent threads sitting on fallback provider acp-antigravity.
    const seatIds = ["seat_architect", "seat_builder", "seat_qa", "seat_reviewer", "seat_researcher"];
    for (let i = 0; i < seatIds.length; i++) {
      db.setAgentSeatThread(seatIds[i]!, "proj_up", `thr_seat_${i}`, "stale_old_fp");
    }

    const spawned: Array<{ providerId?: string; title?: string }> = [];
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_up", name: "PromoProj", kind: "standard" }]) },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_fallback_gm") {
              return {
                id: threadId,
                status: "idle",
                providerId: "claude-code",
                lastTurnModel: "claude-opus-5-5[1m]",
                archivedAt: null,
                deletedAt: null,
              };
            }
            return {
              id: threadId,
              status: "idle",
              providerId: "acp-antigravity",
              lastTurnModel: "claude-opus-5-5",
              archivedAt: null,
              deletedAt: null,
            };
          }),
          spawn: vi.fn(async (args: { providerId?: string; title?: string }) => {
            spawned.push(args);
            return { id: `thr_promo_${spawned.length}`, environmentId: "env_1" };
          }),
          archive: vi.fn(async () => undefined),
          update: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          output: vi.fn(async () => ({ output: "" })),
        },
        plugins: { callRpc: vi.fn(async () => null) },
        system: { providerStates: vi.fn(async () => ({ providers: [] })), usageLimits: vi.fn(async () => ({})) },
        providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
        cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      },
    } as unknown as RoomPluginApi;

    const projRes = await ensureProjectGmThread(room, db, "proj_up");
    expect(projRes.created).toBe(true);
    expect(projRes.rotatedFromThreadId).toBe("thr_fallback_gm");
    expect(spawned[0]?.providerId).toBe("codex");

    // Seat rotations capped at MAX_SEAT_ROTATIONS_PER_SWEEP (3).
    const beforeCount = spawned.length;
    await rotateStaleGmThreadsIfIdle(room, db);
    expect(spawned.length - beforeCount).toBe(MAX_SEAT_ROTATIONS_PER_SWEEP);
  });

  it("classifies host-daemon HTTP 504 step errors as workspace_or_env (never blocking healthy providers)", () => {
    expect(
      classifyProviderFailure(
        "RoomHttpError: HTTP 504: Timed out waiting for command result (step: host.inspect_git_source)",
      ),
    ).toBe("workspace_or_env");
    expect(
      classifyProviderFailure(
        "HTTP 504: Timed out waiting for command result (step: host.list_files)",
      ),
    ).toBe("workspace_or_env");
  });
});

describe("v1.0.7 — Healthy-first custom pool, GM-hired auto mode, spawn gate & non-task failed rotation", () => {
  afterEach(() => {
    clearAccountTelemetryStateForTest();
    clearProviderHealthRotationCooldowns();
    vi.restoreAllMocks();
  });

  it("places healthy Smart Harness emergency fallbacks ahead of blocked custom-pool entries", () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_custom_blocked", name: "CustomPoolProj", kind: "standard" }]);
    db.upsertSeat({
      id: "seat_custom_legacy",
      name: "Custom Legacy QA",
      role: "QA Verifier",
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
        { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high", permissionMode: "full" },
      ],
      scope: "project",
      projectId: "proj_custom_blocked",
      hiredBy: "owner",
    });
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: now + 86_400_000,
      ready: true,
    });
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      usedPercent: 98,
      ready: true,
      windows: normalizeQuotaWindows(
        [
          { label: "Weekly limit", usedPercent: 98, resetsAt: now + 86_400_000 },
          { label: "Weekly · 3P", usedPercent: 100, resetsAt: now + 86_400_000 },
        ],
        now,
      ),
    });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      usedPercent: 5,
      ready: true,
    });

    const picked = selectAdaptiveModelCandidates(db, {
      seatId: "seat_custom_legacy",
      projectId: "proj_custom_blocked",
      riskLevel: "high",
      attemptIndex: 0,
    });
    expect(picked.candidates[0]?.providerId).toBe("claude-code");
    expect(picked.candidates.some((c) => c.providerId === "codex")).toBe(false);
  });

  it("keeps GM-hired seats in auto mode and migrates legacy GM-hired custom seats while preserving owner custom seats", () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_hire_auto", name: "HireAutoProj", kind: "standard" }]);
    // Make base QA seat custom on blocked codex.
    db.upsertSeat({
      id: "seat_qa",
      name: "QA",
      role: "QA Verifier",
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
      ],
    });

    const gmHire = db.hireProjectAgent({
      projectId: "proj_hire_auto",
      name: "فاحص جودة 3",
      role: "QA Verifier",
      hireReason: "Need parallel QA coverage",
      hiredBy: "executive_gm",
      modelInheritFromSeatId: "seat_qa",
      allowMultipleOfRole: true,
    });
    expect(gmHire.seat.modelMode).toBe("auto");
    expect(gmHire.seat.modelPool).toEqual([]);

    // Seed legacy GM-hired custom seat, GM-hired seat with explicit project override, and owner-hired custom seat.
    const gmLegacy = db.upsertSeat({
      name: "Legacy GM QA",
      role: "QA Verifier",
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
      ],
      scope: "project",
      projectId: "proj_hire_auto",
      hiredBy: "gm",
    });
    const gmWithOverride = db.upsertSeat({
      name: "Overridden GM QA",
      role: "QA Verifier",
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
      ],
      scope: "project",
      projectId: "proj_hire_auto",
      hiredBy: "executive_gm",
    });
    db.upsertProjectSeatOverride({
      projectId: "proj_hire_auto",
      seatId: gmWithOverride.id,
      modelMode: "custom",
      modelPool: [
        { providerId: "claude-code", model: "claude-opus-5-5[1m]", reasoningLevel: "high", permissionMode: "full" },
      ],
    });
    const ownerSeat = db.upsertSeat({
      name: "Owner Custom Dev",
      role: "Builder",
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
      ],
      scope: "project",
      projectId: "proj_hire_auto",
      hiredBy: "owner",
    });

    // Reset migration flag to simulate upgrading an existing database.
    db.setMeta("migrated_gm_hired_seats_auto_v1", null);
    const changed = db.migrateGmHiredSeatsToAuto();
    expect(changed).toBe(1);
    expect(db.getSeat(gmLegacy.id)?.modelMode).toBe("auto");
    expect(db.getSeat(gmLegacy.id)?.modelPool).toEqual([]);
    expect(db.getSeat(gmWithOverride.id)?.modelMode).toBe("custom");
    expect(db.getSeat(ownerSeat.id)?.modelMode).toBe("custom");
    // Idempotent second call does nothing.
    expect(db.migrateGmHiredSeatsToAuto()).toBe(0);
  });

  it("spawnWithSmartFailover skips blocked codex at index 0 and spawns directly on healthy claude-code", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_spawn_gate", name: "SpawnGate", kind: "standard" }]);
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: now + 86_400_000,
      ready: true,
    });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      usedPercent: 10,
      ready: true,
    });

    const spawnCalls: Array<{ providerId?: string; model?: string }> = [];
    const { room } = makeFakeRoom();
    const threadsMock = room.sdk.threads as unknown as {
      spawn: (args: { providerId?: string; model?: string }) => Promise<{ id: string; environmentId: string }>;
    };
    threadsMock.spawn = vi.fn(
      async (args: { providerId?: string; model?: string }) => {
        spawnCalls.push(args);
        return { id: "thr_ok_claude", environmentId: "env_1" };
      },
    );

    const res = await spawnWithSmartFailover({
      room,
      db,
      baseArgs: {
        projectId: "proj_spawn_gate",
        environment: { type: "project-default" },
        title: "QA Gate Test",
        visibility: "visible",
        pluginMetadata: { boardRole: "seat_agent" },
        prompt: "Check app",
      },
      candidates: [
        { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "full" },
        { providerId: "claude-code", model: "claude-opus-5-5[1m]", reasoningLevel: "high", permissionMode: "full" },
      ],
      label: "Gate QA",
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.providerId).toBe("claude-code");
    expect(res.usedChoice?.providerId).toBe("claude-code");
  });

  it("handleThreadEvent('failed') on a seat_agent thread cools down codex and auto-rotates onto claude-code", async () => {
    clearProviderHealthRotationCooldowns();
    const db = createTestDb();
    db.syncProjects([{ id: "proj_seat_fail", name: "Majalis", kind: "standard" }]);
    db.upsertProviderHealth({
      providerId: "codex",
      status: "allowed",
      usedPercent: 10,
      ready: true,
    });
    db.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      usedPercent: 5,
      ready: true,
    });

    const hired = db.hireProjectAgent({
      projectId: "proj_seat_fail",
      name: "فاحص جودة 3",
      role: "QA Verifier",
      hireReason: "Parallel QA",
      hiredBy: "executive_gm",
      allowMultipleOfRole: true,
    });
    db.setAgentSeatThread(hired.seat.id, "proj_seat_fail", "thr_codex_fail", null);

    const spawned: Array<{ providerId?: string }> = [];
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_seat_fail", name: "Majalis", kind: "standard" }]) },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            status: "error",
            providerId: "codex",
            lastTurnModel: "gpt-6.3-astra",
            archivedAt: null,
            deletedAt: null,
          })),
          spawn: vi.fn(async (args: { providerId?: string }) => {
            spawned.push(args);
            return { id: "thr_rotated_claude", environmentId: "env_1" };
          }),
          archive: vi.fn(async () => undefined),
          update: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          output: vi.fn(async () => ({ output: "" })),
          interactions: { list: vi.fn(async () => []) },
        },
        plugins: { callRpc: vi.fn(async () => null) },
        system: { providerStates: vi.fn(async () => ({ providers: [] })), usageLimits: vi.fn(async () => ({})) },
        providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
        cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      },
    } as unknown as RoomPluginApi;

    await handleThreadEvent(
      room,
      db,
      "failed",
      "thr_codex_fail",
      "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits.",
      { category: "rate-limit", providerId: "codex" },
    );

    expect(db.isProviderHealthy("codex", Date.now())).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.providerId).toBe("claude-code");
    expect(db.getAgentSeatThread(hired.seat.id, "proj_seat_fail")?.threadId).toBe("thr_rotated_claude");
  });
});

describe("v1.0.8 — Unified Model Controller, Cloudroom active agents, editable priority & dual Cloudroom Credits toggles", () => {
  beforeEach(() => {
    cleanup();
  });
  afterEach(() => {
    cleanup();
    clearAccountTelemetryStateForTest();
    clearProviderHealthRotationCooldowns();
    vi.restoreAllMocks();
  });

  function makeLiveConfig(overrides?: {
    defaultProviderId?: string | null;
    hiddenProviderIds?: string[];
    customProviderOrder?: string[];
  }) {
    return {
      generalSettings: {
        showKeyboardHints: true,
        steerActiveThreadOnEnter: false,
        showDiagnosticEvents: false,
        defaultProviderId: overrides?.defaultProviderId ?? "codex",
        collapseFinishedTurns: true,
        streamerMode: false,
        telemetryEnabled: true,
        commandGuardEnabled: false,
        systemPromptEnabled: true,
        bugReportsEnabled: true,
        macCommandReviewEnabled: false,
        agentQuestionsEnabled: true,
        stripAiCoAuthorsEnabled: true,
        autoSaveUploadsToCloud: true,
        cloudroomInferenceEnabled: true,
        liteMode: false,
        codexContextWindow: null,
        neverStopEnabled: true,
        neverStopModel: "cloudroom/gemini-4-neon",
        neverStopAutoReturn: true,
        providerAutoUpdate: ["codex", "claude-code", "acp-antigravity", "uncensored"],
        hiddenProviderIds: overrides?.hiddenProviderIds ?? [
          "pi",
          "acp-opencode",
          "cloudroom-agent",
          "acp-cline",
          "acp-agent-zero",
        ],
        customProviderOrder: overrides?.customProviderOrder ?? [
          "codex",
          "claude-code",
          "acp-antigravity",
          "uncensored",
          "cloudroom-agent",
          "pi",
          "acp-opencode",
          "acp-cline",
          "acp-agent-zero",
        ],
        managedBranchPrefix: "room/",
        machineServerUrl: null,
        machineGitCredentialsEnabled: true,
        defaultMachineAccess: null,
        providerCompletedTurnDisplay: {},
        providerOrder: [],
        showUnhandledProviderEvents: false,
      },
    };
  }

  it("shows ONLY activated Cloudroom agents in exact order and counts stats strictly over active agents", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", usedPercent: 2, ready: true });
    db.upsertProviderHealth({ providerId: "acp-antigravity", displayName: "Antigravity", status: "allowed", usedPercent: 40, ready: true });
    db.upsertProviderHealth({ providerId: "uncensored", displayName: "Uncensored", status: "allowed", usedPercent: 0, creditsRemaining: 178600, creditsLimit: 178600, ready: true });
    db.upsertProviderHealth({ providerId: "pi", displayName: "Pi", status: "allowed", ready: true });
    db.upsertProviderHealth({ providerId: "acp-opencode", displayName: "opencode", status: "allowed", ready: true });
    db.upsertProviderHealth({ providerId: "cloudroom-agent", displayName: "Cloudroom", status: "allowed", creditsRemaining: 178600, creditsLimit: 178600, ready: true });

    const { room } = makeFakeRoom();
    (room.sdk.system as unknown as { config: () => Promise<unknown> }).config = vi.fn(async () =>
      makeLiveConfig(),
    );
    (room.sdk.system as unknown as { updateGeneralSettings: () => Promise<unknown> }).updateGeneralSettings = vi.fn(async () => ({}));

    const ctrl = await syncUnifiedModelController(room, db, { now });
    expect(ctrl.cloudroomConfigSynced).toBe(true);
    expect(ctrl.activeCloudroomProviderIds).toEqual([
      "codex",
      "claude-code",
      "acp-antigravity",
      "uncensored",
    ]);
    const stats = db.getSmartHarnessStats();
    expect(stats.totalProviders).toBe(4);
    expect(stats.healthyProviders).toBe(3);

    const view = renderSlot(
      {
        component: () => (
          <SmartHarnessPanel
            policy={db.getSmartHarnessPolicy()}
            stats={stats}
            providerHealth={db.listProviderHealth()}
            unifiedModelController={ctrl}
            locale="ar"
          />
        ),
      },
      {},
      { rpc: { updateSmartHarnessPolicy: vi.fn(), refreshProviderTelemetry: vi.fn(), switchProviderAccount: vi.fn() } },
    );

    const cards = Array.from(
      view.container.querySelectorAll(".cc-harness-provider-pill .cc-item-title"),
    ).map((el) => el.textContent?.trim());
    expect(cards).toEqual(["Codex", "Claude Code", "Antigravity", "Uncensored"]);
    expect(view.container.textContent).not.toContain("opencode");
    expect(view.container.textContent).not.toContain("Agent Zero");
    view.unmount();
  });

  it("supports user-editable priorityOrder across router, critic, and UI Move Up/Down buttons", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", usedPercent: 5, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", usedPercent: 5, ready: true });
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      displayName: "Antigravity",
      status: "allowed",
      usedPercent: 10,
      ready: true,
      windows: normalizeQuotaWindows(
        [
          { label: "Weekly limit", usedPercent: 10, resetsAt: now + 86_400_000 },
          { label: "Weekly · 3P", usedPercent: 5, resetsAt: now + 86_400_000 },
        ],
        now,
      ),
    });

    db.setSmartHarnessPolicy({
      priorityOrder: ["acp-antigravity:3p", "claude-code", "codex"],
    });

    const pick = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_prio",
      riskLevel: "high",
      attemptIndex: 0,
    });
    expect(pick.candidates[0]?.providerId).toBe("acp-antigravity");
    expect(pick.candidates[0]?.model).toMatch(/opus/i);

    const criticCands = buildAiServiceModelCandidates(db);
    expect(criticCands[0]?.fullModel).toBe("acp-antigravity/claude-opus-5-5");

    const updateSmartHarnessPolicy = vi.fn(async (raw: unknown) => {
      const { policy } = raw as { policy: Record<string, unknown> };
      const next = db.setSmartHarnessPolicy(policy);
      return { policy: next, snapshot: { ...emptyBoardSnapshot(), smartHarnessPolicy: next } };
    });

    const view = renderSlot(
      {
        component: () => (
          <SmartHarnessPanel
            policy={db.getSmartHarnessPolicy()}
            providerHealth={db.listProviderHealth()}
            unifiedModelController={{
              cloudroomConfigSynced: true,
              activeCloudroomProviderIds: ["codex", "claude-code", "acp-antigravity", "uncensored"],
              hiddenCloudroomProviderIds: ["acp-opencode"],
              plannedPrimaryProviderId: "acp-antigravity",
              cloudroomDefaultProviderId: "acp-antigravity",
              effectiveProviderId: "acp-antigravity",
              effectiveSlotId: "acp-antigravity:3p",
              effectiveModel: "claude-opus-5-5",
              fallbackActive: false,
              fallbackReason: "",
              managedCloudroomDefault: true,
              lastSyncedAt: now,
              lastCloudroomDefaultSyncAt: now,
            }}
            locale="en"
          />
        ),
      },
      {},
      { rpc: { updateSmartHarnessPolicy, refreshProviderTelemetry: vi.fn(), switchProviderAccount: vi.fn() } },
    );

    const moveUpClaude = view.getByRole("button", { name: /Move Claude \(Claude Code\) up/i });
    fireEvent.click(moveUpClaude);
    await waitFor(() => {
      expect(updateSmartHarnessPolicy).toHaveBeenCalledWith({
        policy: { priorityOrder: ["claude-code", "acp-antigravity:3p", "codex"] },
      });
    });
    view.unmount();
  });

  it("enforces separate Cloudroom Credits toggles for Cloud agents and Uncensored agents", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_dual_credits", name: "DualCredits", kind: "standard" }]);
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "cloudroom-agent", displayName: "Cloudroom", status: "allowed", creditsRemaining: 100000, creditsLimit: 100000, ready: true, enabledInCloudroom: false });
    db.upsertProviderHealth({ providerId: "uncensored", displayName: "Uncensored", status: "allowed", creditsRemaining: 100000, creditsLimit: 100000, ready: true, enabledInCloudroom: true });

    // Default: Cloud agents OFF, Uncensored ON
    expect(resolveEffectivePrioritySlots(db).some((s) => s.providerId === "cloudroom-agent")).toBe(false);
    expect(resolveEffectivePrioritySlots(db, { requireUncensored: true }).map((s) => s.providerId)).toEqual(["uncensored"]);

    // Turn Uncensored OFF -> blocked from safety refusal escalation
    db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: false });
    expect(resolveEffectivePrioritySlots(db, { requireUncensored: true })).toEqual([]);

    // Turn Cloud agents ON -> permitted as fallback even if hidden in Cloudroom Harness
    db.setSmartHarnessPolicy({ allowCloudCreditsForStandardTasks: true });
    expect(resolveEffectivePrioritySlots(db).some((s) => s.providerId === "cloudroom-agent")).toBe(true);

    const updateSmartHarnessPolicy = vi.fn(async (raw: unknown) => {
      const { policy } = raw as { policy: Record<string, unknown> };
      const next = db.setSmartHarnessPolicy(policy);
      return { policy: next, snapshot: { ...emptyBoardSnapshot(), smartHarnessPolicy: next } };
    });

    const view = renderSlot(
      {
        component: () => (
          <SmartHarnessPanel
            policy={db.getSmartHarnessPolicy()}
            providerHealth={db.listProviderHealth()}
            locale="ar"
          />
        ),
      },
      {},
      { rpc: { updateSmartHarnessPolicy, refreshProviderTelemetry: vi.fn(), switchProviderAccount: vi.fn() } },
    );
    expect(view.container.querySelectorAll('[role="switch"]').length).toBeGreaterThanOrEqual(4);

    const cloudToggle = view.getByRole("switch", { name: /السماح برصيد Cloudroom للوكلاء السحابيين/i });
    const uncToggle = view.getByRole("switch", { name: /السماح برصيد Cloudroom للوكلاء غير الخاضعين للرقابة/i });
    fireEvent.click(cloudToggle);
    fireEvent.click(uncToggle);
    await waitFor(() => {
      expect(updateSmartHarnessPolicy).toHaveBeenCalledWith({
        policy: { allowCloudCreditsForStandardTasks: false },
      });
      expect(updateSmartHarnessPolicy).toHaveBeenCalledWith({
        policy: { allowCloudCreditsForUncensored: true },
      });
    });
    view.unmount();
  });

  it("syncs Cloudroom global defaultProviderId for + New Thread (stripping liteMode) and restores primary on recovery", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", usedPercent: 2, ready: true });
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", usedPercent: 30, ready: true });
    db.upsertProviderHealth({ providerId: "uncensored", status: "allowed", usedPercent: 0, ready: true });

    const savedPayloads: Array<Record<string, unknown>> = [];
    const { room } = makeFakeRoom();
    let currentDefault = "codex";
    (room.sdk.system as unknown as { config: () => Promise<unknown> }).config = vi.fn(async () =>
      makeLiveConfig({ defaultProviderId: currentDefault }),
    );
    (room.sdk.system as unknown as { updateGeneralSettings: (p: Record<string, unknown>) => Promise<unknown> }).updateGeneralSettings = vi.fn(
      async (p: Record<string, unknown>) => {
        savedPayloads.push(p);
        currentDefault = String(p.defaultProviderId ?? "");
        return p;
      },
    );

    const safePayload = buildSafeGeneralSettingsUpdate(
      makeLiveConfig({ defaultProviderId: "codex" }).generalSettings,
      { defaultProviderId: "claude-code" },
    );
    expect(safePayload).not.toBeNull();
    expect("liteMode" in safePayload!).toBe(false);

    // Codex exhausted -> Cloudroom + New Thread immediately switches to claude-code
    const s1 = await syncUnifiedModelController(room, db, { now });
    expect(s1.fallbackActive).toBe(true);
    expect(s1.effectiveProviderId).toBe("claude-code");
    expect(savedPayloads).toHaveLength(1);
    expect(savedPayloads[0]?.defaultProviderId).toBe("claude-code");
    expect("liteMode" in savedPayloads[0]!).toBe(false);

    // Codex recovers -> Cloudroom + New Thread automatically returns to codex
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 0, resetsAtMs: null, ready: true });
    const s2 = await syncUnifiedModelController(room, db, { now: now + 60_000 });
    expect(s2.fallbackActive).toBe(false);
    expect(s2.effectiveProviderId).toBe("codex");
    expect(savedPayloads).toHaveLength(2);
    expect(savedPayloads[1]?.defaultProviderId).toBe("codex");
  });

  it("exposes live Model Controller digest to GM, fails over doing workers immediately, and switches models in-place or cross-provider", async () => {
    const db = createTestDb();
    const now = Date.now();
    db.syncProjects([{ id: "proj_ctrl_gm", name: "CtrlProj", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_ctrl_gm",
      autonomyMode: "full_autonomous",
      status: "active",
    });
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: now + 86_400_000, ready: true });
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", usedPercent: 5, ready: true });
    db.setUnifiedModelControllerState({
      cloudroomConfigSynced: true,
      activeCloudroomProviderIds: ["codex", "claude-code"],
      plannedPrimaryProviderId: "codex",
      effectiveProviderId: "claude-code",
      effectiveSlotId: "claude-code",
      effectiveModel: "claude-opus-5-5[1m]",
      fallbackActive: true,
    });

    const digest = formatUnifiedModelControllerForPrompt(db);
    expect(digest).toContain("Model Controller:");
    expect(digest).toContain("claude-code");
    expect(digest).toContain("hq_model_controller");
    const gmPrompt = formatGmInstructions(db.getSnapshot(), "proj_ctrl_gm", "", digest);
    expect(gmPrompt).toContain("hq_model_controller");
    expect(gmPrompt).toContain("claude-code");

    const task = db.createTask({
      projectId: "proj_ctrl_gm",
      title: "Fix live checkout flow",
      assignedSeatId: "seat_builder",
    });
    db.updateTask(task.id, {
      stage: "doing",
      activeThreadId: "thr_dead_codex",
      lastHeartbeatAt: now - 5_000, // Recent heartbeat — must NOT wait 15 min!
    });

    const spawned: Array<{ providerId?: string }> = [];
    const updatedCalls: Array<Record<string, unknown>> = [];
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: { list: vi.fn(async () => [{ id: "proj_ctrl_gm", name: "CtrlProj", kind: "standard" }]) },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_dead_codex") {
              return { id: threadId, status: "idle", providerId: "codex", lastTurnModel: "gpt-6.3-astra", archivedAt: null, deletedAt: null };
            }
            return { id: threadId, status: "idle", providerId: "claude-code", lastTurnModel: "claude-sonnet-5", archivedAt: null, deletedAt: null };
          }),
          spawn: vi.fn(async (args: { providerId?: string }) => {
            spawned.push(args);
            return { id: `thr_switched_${spawned.length}`, environmentId: "env_1" };
          }),
          update: vi.fn(async (args: Record<string, unknown>) => {
            updatedCalls.push(args);
            return args;
          }),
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
          config: vi.fn(async () => makeLiveConfig()),
          updateGeneralSettings: vi.fn(async () => ({})),
        },
        providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
        cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
      },
    } as unknown as RoomPluginApi;

    const switched = await reconcileActiveWorkersWithModelController(room, db, now);
    expect(switched).toEqual([task.id]);
    expect(spawned[0]?.providerId).toBe("claude-code");

    // In-place switch when staying on claude-code
    const inPlace = await switchAgentModelMidWork(room, db, {
      projectId: "proj_ctrl_gm",
      taskId: task.id,
      providerId: "claude-code",
      model: "claude-opus-5-5[1m]",
      reasoningLevel: "high",
      mode: "specific",
    });
    expect(inPlace.ok).toBe(true);
    expect(inPlace.method).toBe("in_place_update");
    expect(updatedCalls).toHaveLength(1);
    expect(updatedCalls[0]?.model).toBe("claude-opus-5-5[1m]");

    // Cross-provider switch on seat thread
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", usedPercent: 10, ready: true });
    db.setAgentSeatThread("seat_qa", "proj_ctrl_gm", "thr_dead_codex", null);
    const rotated = await switchAgentModelMidWork(room, db, {
      projectId: "proj_ctrl_gm",
      seatId: "seat_qa",
      providerId: "acp-antigravity",
      model: "claude-opus-5-5",
      mode: "specific",
    });
    expect(rotated.ok).toBe(true);
    expect(rotated.method).toBe("provider_rotation");
    expect(rotated.threadId).toMatch(/^thr_switched_/);
  });

  it("keeps provider ready=true when providerStates temporarily reports unknown alongside live quota/account evidence", async () => {
    const db = createTestDb();
    const now = Date.now();
    const savedDefaults: string[] = [];
    const { room } = makeFakeRoom({
      providerStates: vi.fn(async () => ({
        providers: [
          { providerId: "codex", displayName: "Codex", status: "ready" },
          { providerId: "claude-code", displayName: "Claude Code", status: "unknown" },
        ],
      })),
      usageLimits: vi.fn(async () => ({
        codex: {
          status: "ok",
          windows: [{ label: "Weekly limit", usedPercent: 100, resetsAt: now + 86_400_000 }],
        },
        "claude-code": {
          status: "ok",
          windows: [{ label: "Weekly limit", usedPercent: 3, resetsAt: now + 26 * 3_600_000 }],
        },
      })),
    });
    (room.sdk.system as unknown as { config: () => Promise<unknown> }).config = vi.fn(async () =>
      makeLiveConfig({ defaultProviderId: "codex" }),
    );
    (room.sdk.system as unknown as { updateGeneralSettings: (p: Record<string, unknown>) => Promise<unknown> }).updateGeneralSettings = vi.fn(
      async (p: Record<string, unknown>) => {
        savedDefaults.push(String(p.defaultProviderId ?? ""));
        return p;
      },
    );

    const tel = await refreshProviderTelemetry(room, db, { force: true, now });
    const cc = db.listProviderHealth().find((h) => h.providerId === "claude-code")!;
    expect(cc.ready).toBe(true);
    expect(tel.readyProviderIds).toContain("claude-code");
    expect(db.getUnifiedModelControllerState().effectiveProviderId).toBe("claude-code");
    expect(savedDefaults).toEqual(["claude-code"]);
  });
});
