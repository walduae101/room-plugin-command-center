import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import { getModelAvailability } from "../src/server/unified-model-controller";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  ensureProjectGmThread,
  rotateStaleGmThreadsIfIdle,
  threadHasFileChanges,
} from "../src/server/orchestrator";

// Mirrors the live Codex row (2026-12-28): the short cooldown elapsed so status is back to
// "allowed" with no resetsAtMs, but the weekly window is 100% used and both accounts are
// limited until the weekly reset. `db.isProviderHealthy` alone reports this as healthy.
const NOW = Date.UTC(2026, 11, 28, 0, 0, 0);
const WEEKLY_RESET = NOW + 6 * 24 * 3600_000;

function seedDb(): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_cc", name: "ExecutiveCenter", kind: "standard" }]);
  const window = {
    label: "Weekly limit",
    usedPercent: 100,
    remainingPct: 0,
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
    limitedUntilMs: WEEKLY_RESET,
    windows: [window],
    pacingRegime: "blocked" as const,
    usedPercent: 100,
    remainingPct: 0,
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
  db.upsertProviderHealth({
    providerId: "claude-code",
    displayName: "Claude Code",
    status: "allowed",
    usedPercent: 35,
    pacingRegime: "redeem_surplus",
    ready: true,
    enabledInCloudroom: true,
    pickerOrder: 1,
    updatedAt: NOW,
  });
  db.setSmartHarnessPolicy({
    autoModelPlanMode: "strict_allowlist",
    allowSmartRerankWithinPlan: false,
    autoModelPlan: [
      { providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "high", enabled: true },
      { providerId: "claude-code", model: "claude-opus-5[1m]", reasoningEffort: "high", enabled: true },
    ],
  });
  return db;
}

const GM_POOL = [
  { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
];

function top(db: ExecutiveCenterDb, args: Partial<Parameters<typeof selectAdaptiveModelCandidates>[1]>) {
  const sel = selectAdaptiveModelCandidates(db, {
    seatId: "seat_gm",
    projectId: "proj_cc",
    riskLevel: "critical",
    attemptIndex: 0,
    ...args,
  });
  return { sel, first: sel.candidates[0] ? `${sel.candidates[0].providerId}/${sel.candidates[0].model}` : null };
}

describe("GM model selection skips a quota-blocked provider", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("treats an exhausted weekly window as unavailable even after the cooldown elapsed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    expect(db.isProviderHealthy("codex", NOW)).toBe(true); // the old, cooldown-only view
    expect(getModelAvailability(db, { providerId: "codex" }, NOW)).toEqual({
      usable: false,
      signedIn: true,
      offered: true,
      availableAt: WEEKLY_RESET,
    });
    expect(getModelAvailability(db, { providerId: "claude-code" }, NOW).usable).toBe(true);
  });

  it("Project GM custom pool (all-projects default = codex) picks the first healthy plan model", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: GM_POOL });
    expect(db.resolveGmExecutionSpec("project", "proj_cc").source).toBe("all_projects_gm_custom");

    const { sel, first } = top(db, { isGm: true, gmScope: "project" });
    expect(first).toBe("claude-code/claude-opus-5[1m]");
    expect(sel.candidates.some((c) => c.providerId === "codex")).toBe(false);
    expect(sel.pacingRegime).not.toBe("blocked");
  });

  it("Executive GM custom seat on codex also skips the blocked provider", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.upsertSeat({
      id: "seat_gm",
      name: "Executive GM",
      role: "General Manager",
      modelMode: "custom",
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      modelPool: GM_POOL,
    });
    expect(db.resolveGmExecutionSpec("executive").source).toBe("exec_gm_custom");
    expect(top(db, { isGm: true, gmScope: "executive", projectId: "" }).first).toBe(
      "claude-code/claude-opus-5[1m]",
    );
    // recommend_for_task passes seatId=seat_gm without isGm (seat custom spec path).
    expect(top(db, {}).first).toBe("claude-code/claude-opus-5[1m]");
  });

  it("auto strict plan (no custom pool) keeps codex behind the healthy model", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    expect(top(db, { isGm: true, gmScope: "project" }).first).toBe("claude-code/claude-opus-5[1m]");
  });

  it("returns to codex automatically once the weekly reset has passed", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: GM_POOL });
    expect(top(db, { isGm: true, gmScope: "project" }).first).toBe("claude-code/claude-opus-5[1m]");

    vi.setSystemTime(WEEKLY_RESET + 60_000);
    expect(top(db, { isGm: true, gmScope: "project" }).first).toBe("codex/gpt-6.3-astra");
    expect(top(db, { isGm: true, gmScope: "project", attemptIndex: 0 }).sel.candidates[0]?.providerId).toBe(
      "codex",
    );
  });

  it("a stale blocked pacing regime with no reset does not pin codex down after recovery", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", usedPercent: 100, resetsAtMs: NOW + 86_400_000, pacingRegime: "blocked", ready: true });
    // Rows written by older versions kept the old regime next to status "allowed".
    db.upsertProviderHealth({ providerId: "codex", status: "allowed", usedPercent: 0, resetsAtMs: null, pacingRegime: "blocked", ready: true });
    const h = db.listProviderHealth().find((x) => x.providerId === "codex");
    expect(h?.pacingRegime).toBe("blocked");
    expect(getModelAvailability(db, { providerId: "codex" }, NOW + 60_000).usable).toBe(true);
  });

  it("worker dispatch skips codex on status=blocked even when its accounts report remainingPct=100", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.setSmartHarnessPolicy({ autoSwitchAccounts: true });
    const freshAccount = (id: string) => ({
      id,
      label: "acc",
      plan: null,
      inUse: id === "local",
      usable: true,
      limitedUntilMs: null,
      windows: [],
      pacingRegime: "redeem_surplus" as const,
      usedPercent: 0,
      remainingPct: 100,
      resetsAtMs: null,
      hoursLeft: null,
      daysLeft: null,
      error: null,
    });
    // Auto cooldown after a failed start: provider-level block, accounts still look full.
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      resetsAtMs: NOW + 30 * 60_000,
      windows: [],
      pacingRegime: "redeem_surplus",
      accounts: [freshAccount("local"), freshAccount("second")],
      updatedAt: NOW,
    });
    expect(db.isProviderHealthy("codex", NOW)).toBe(false);

    // Auto strict plan (Verify/Builder step dispatch).
    expect(top(db, { seatId: "seat_builder", riskLevel: "medium" }).first).toBe(
      "claude-code/claude-opus-5[1m]",
    );
    // Worker seat with an explicit custom pool on codex.
    db.upsertSeat({
      id: "seat_qa_blocked",
      name: "QA Verifier",
      role: "QA Verifier",
      modelMode: "custom",
      providerId: "codex",
      model: "gpt-6.3-astra",
      reasoningLevel: "high",
      modelPool: GM_POOL,
    });
    expect(top(db, { seatId: "seat_qa_blocked", riskLevel: "medium" }).first).toBe(
      "claude-code/claude-opus-5[1m]",
    );
    // Project GM spawn candidates (explicit gmProviderId=codex pool).
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: GM_POOL });
    expect(top(db, { isGm: true, gmScope: "project" }).first).toBe("claude-code/claude-opus-5[1m]");

    // Cooldown over -> codex is first again.
    vi.setSystemTime(NOW + 31 * 60_000);
    expect(top(db, { seatId: "seat_builder", riskLevel: "medium" }).first).toBe("codex/gpt-6.3-astra");
  });

  it("stays stable across repeated selections while codex is blocked (no flip-flop)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: GM_POOL });
    const picks = new Set<string | null>();
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(NOW + i * 5 * 60_000); // the 5-minute health sweep cadence
      picks.add(top(db, { isGm: true, gmScope: "project" }).first);
    }
    expect([...picks]).toEqual(["claude-code/claude-opus-5[1m]"]);
  });
});

describe("GM thread stays stable across health sweeps while codex is blocked (integration)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one Project GM over 10 sweeps 5 minutes apart, then returns to codex after the reset", async () => {
    // Only Date is faked: SDK calls and internal timers keep running on real time.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const db = seedDb();
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: GM_POOL });

    type Stored = { id: string; providerId: string; model: string; archivedAt: number | null };
    const store = new Map<string, Stored>();
    const spawnedProviders: string[] = [];
    let seq = 0;
    const thread = (t: Stored) =>
      makeThreadResponse({
        id: t.id,
        projectId: "proj_cc",
        providerId: t.providerId,
        status: "idle",
        archivedAt: t.archivedAt,
        deletedAt: null,
      });
    const { bb: room } = createFakePluginHost({
      pluginId: "executive-center",
      sdk: {
        projects: {
          list: async () => [
            { id: "proj_cc", name: "ExecutiveCenter", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
            const t: Stored = {
              id: `thr_gm_${seq}`,
              providerId: String(args.providerId ?? ""),
              model: String(args.model ?? ""),
              archivedAt: null,
            };
            store.set(t.id, t);
            spawnedProviders.push(t.providerId);
            return thread(t);
          },
          get: async ({ threadId }: { threadId: string }) => {
            const t = store.get(threadId);
            if (!t) throw new Error(`Thread ${threadId} not found`);
            return thread(t);
          },
          defaultExecutionOptions: async ({ threadId }: { threadId: string }) => ({
            model: store.get(threadId)?.model ?? "",
            permissionMode: "auto",
            reasoningLevel: "high",
            serviceTier: "default",
            source: "client/turn/requested",
          }),
          list: async () => [...store.values()].filter((t) => t.archivedAt == null).map(thread),
          experimental_listPluginMetadata: async () => ({ threads: [] }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
          stop: async () => ({ ok: true }),
          archive: async ({ threadId }: { threadId: string }) => {
            const t = store.get(threadId);
            if (t) t.archivedAt = Date.now();
            return { ok: true };
          },
          update: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          send: async () => ({ ok: true }),
          timeline: async () => ({ rows: [] }),
        },
      } as never,
    });
    const api = room as unknown as RoomPluginApi;
    const activeGms = () => [...store.values()].filter((t) => t.archivedAt == null);

    const first = await ensureProjectGmThread(api, db, "proj_cc");
    expect(first.created).toBe(true);
    expect(store.get(first.threadId)?.providerId).toBe("claude-code");
    const gmId = first.threadId;

    for (let i = 1; i <= 10; i += 1) {
      vi.setSystemTime(NOW + i * 5 * 60_000); // the 5-minute health sweep cadence
      await rotateStaleGmThreadsIfIdle(api, db);
      const again = await ensureProjectGmThread(api, db, "proj_cc");
      expect(again.threadId).toBe(gmId);
      expect(db.getProject("proj_cc")?.gmThreadId).toBe(gmId);
      expect(activeGms().map((t) => t.id)).toEqual([gmId]);
    }
    expect(spawnedProviders).toEqual(["claude-code"]);

    // Weekly reset passed: the next sweep moves the idle GM back up to codex (plan #1).
    vi.setSystemTime(WEEKLY_RESET + 60 * 60_000);
    await rotateStaleGmThreadsIfIdle(api, db);
    const after = db.getProject("proj_cc")?.gmThreadId ?? "";
    expect(after).not.toBe(gmId);
    expect(store.get(after)?.providerId).toBe("codex");
    expect(activeGms().map((t) => t.id)).toEqual([after]);
    expect(spawnedProviders).toEqual(["claude-code", "codex"]);
  });
});

describe("threadHasFileChanges reads the public threads.timeline API", () => {
  const roomWith = (timeline: unknown) => ({ sdk: { threads: { timeline } } }) as unknown as RoomPluginApi;
  const work = (workKind: string, status = "completed") => ({ kind: "work", workKind, status });

  it("detects a completed file edit, including one nested inside a turn row", async () => {
    const calls: unknown[] = [];
    const nested = async (args: unknown) => {
      calls.push(args);
      return { rows: [{ kind: "turn", children: [work("command"), work("file-change")] }] };
    };
    expect(await threadHasFileChanges(roomWith(nested), "thr_1")).toBe(true);
    expect(calls).toEqual([{ threadId: "thr_1", includeNestedRows: "true" }]);
  });

  it("is false for no edits, failed edits, a missing API, or a timeline error", async () => {
    expect(await threadHasFileChanges(roomWith(async () => ({ rows: [work("command")] })), "t")).toBe(false);
    expect(await threadHasFileChanges(roomWith(async () => ({ rows: [work("file-change", "error")] })), "t")).toBe(false);
    expect(await threadHasFileChanges(roomWith(undefined), "t")).toBe(false);
    expect(
      await threadHasFileChanges(roomWith(async () => { throw new Error("timeout"); }), "t"),
    ).toBe(false);
  });
});
