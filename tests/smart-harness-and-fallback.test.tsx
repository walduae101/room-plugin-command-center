// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { CommandCenterDb } from "../src/server/db";
import {
  clearAccountTelemetryStateForTest,
  computeProviderPacing,
  ensureOptimalProviderAccount,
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
import {
  classifyProviderFailure,
  clearAutonomousContinuationState,
  handleThreadEvent,
  spawnGmThreadWithFailover,
  spawnWithSmartFailover,
} from "../src/server/orchestrator";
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
    fireEvent.click(inheritBtn);
    await waitFor(() => {
      expect(updateAllProjectsGmDefault).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "inherit_exec" }),
      );
    });
  });
});
