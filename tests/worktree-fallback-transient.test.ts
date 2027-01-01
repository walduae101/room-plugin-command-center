import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  classifyProviderFailure,
  parseResetsAtFromError,
  shouldFallbackToProjectDefault,
  spawnWithSmartFailover,
} from "../src/server/orchestrator";

// Real log lines from RUNTIME_TRIAGE.md (T1).
const INFRA_ERRORS = [
  'HTTP 502: The "project-checkout" environment provider for proj_x did not decide within 10000ms',
  "TypeError: fetch failed",
  "DESKTOP-EXAMPLE is not connected (its daemon disconnected 1 s ago) (step: thread create)",
  "RoomRequestTimeoutError: Cloudroom request timed out after 75 seconds",
  "Host DESKTOP-EXAMPLE is not connected",
  // T11: lost session / stuck turn/start -> fresh session on the same model, no failover.
  "No conversation found with session ID: 3f1c2a9e-7b1d-4c55-9a0e-2d6f1e8b4c10",
  "JSON-RPC request timed out: turn/start",
];

function makeRoom(spawn: ReturnType<typeof vi.fn>): RoomPluginApi {
  return {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      threads: { spawn },
      plugins: { callRpc: vi.fn(async () => null) },
      system: { providerStates: vi.fn(async () => ({ providers: [] })), usageLimits: vi.fn(async () => ({})) },
      providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
    },
  } as unknown as RoomPluginApi;
}

describe("T1: infra_transient classification", () => {
  it.each(INFRA_ERRORS)("classifies %s as infra_transient", (msg) => {
    expect(classifyProviderFailure(msg)).toBe("infra_transient");
  });

  it("keeps real provider outages and workspace conflicts in their categories", () => {
    expect(classifyProviderFailure("HTTP 503 Service Unavailable")).toBe("provider_unavailable");
    expect(classifyProviderFailure("Request timed out")).toBe("provider_unavailable");
    expect(classifyProviderFailure("fetch failed", { category: "connection-failed" })).toBe(
      "provider_unavailable",
    );
    expect(classifyProviderFailure("HTTP 409: worktree already in use")).toBe("workspace_or_env");
  });

  it.each(INFRA_ERRORS)(
    "spawnWithSmartFailover rethrows %s without cooldown, rotation or next model",
    async (msg) => {
      const db = new ExecutiveCenterDb(new Database(":memory:"));
      const spawn = vi.fn().mockRejectedValue(new Error(msg));
      await expect(
        spawnWithSmartFailover({
          room: makeRoom(spawn),
          db,
          baseArgs: {
            projectId: "proj_1",
            environment: { type: "project-default" },
            title: "T",
            visibility: "hidden",
            pluginMetadata: {},
            prompt: "hi",
          },
          candidates: [
            { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
            { providerId: "codex", model: "gpt", reasoningLevel: "", permissionMode: null },
          ],
          label: "Unit",
        }),
      ).rejects.toThrow();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(db.isProviderHealthy("claude-code")).toBe(true);
    },
  );
});

describe("T2: managed-worktree -> project-default fallback", () => {
  it("still falls back for non-Git projects and missing hostId", () => {
    expect(shouldFallbackToProjectDefault("fatal: not a git repository (or any parent)")).toBe(true);
    expect(
      shouldFallbackToProjectDefault("HTTP 400: hostId is required unless workspace.type is personal"),
    ).toBe(true);
  });

  it.each([...INFRA_ERRORS, "HTTP 504 Gateway Timeout", "Request timed out"])(
    "never falls back to the shared checkout on transient error: %s",
    (msg) => {
      expect(shouldFallbackToProjectDefault(msg)).toBe(false);
    },
  );
});

const baseArgs = {
  projectId: "proj_1",
  environment: { type: "project-default" as const },
  title: "T",
  visibility: "hidden" as const,
  pluginMetadata: {},
  prompt: "hi",
};
const DAY = 86_400_000;
const blockedUntil = (db: ExecutiveCenterDb, pid: string) =>
  db.listProviderHealth().find((h) => h.providerId === pid)?.resetsAtMs ?? null;

describe("T9: rate limit with a stated reset time", () => {
  it("parses relative, Retry-After and absolute reset hints", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    expect(parseResetsAtFromError("429 Too Many Requests. Try again in 2h 30m.", now)).toBe(
      now + 2.5 * 3_600_000,
    );
    expect(parseResetsAtFromError("Usage limit reached, resets in 3 days", now)).toBe(now + 3 * DAY);
    expect(parseResetsAtFromError("HTTP 429 Retry-After: 90", now)).toBe(now + 90_000);
    expect(
      parseResetsAtFromError("Weekly limit hit. Your limit resets at 2026-12-30T08:00:00Z", now),
    ).toBe(Date.UTC(2026, 11, 30, 8, 0, 0));
    expect(parseResetsAtFromError("HTTP 429 Too Many Requests", now)).toBeNull();
  });

  it.each([
    ["Usage limit reached. Try again in 3 days.", 3 * DAY],
    ["Usage limit reached. Try again in 30 days.", 7 * DAY],
  ])("blocks the provider until the stated reset (capped at 7 days): %s", async (msg, expectedMs) => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const spawn = vi
      .fn()
      .mockRejectedValueOnce(new Error(msg))
      .mockResolvedValue({ id: "thr_ok", environmentId: null });
    const before = Date.now();
    const res = await spawnWithSmartFailover({
      room: makeRoom(spawn),
      db,
      baseArgs,
      candidates: [
        { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
        { providerId: "codex", model: "gpt", reasoningLevel: "", permissionMode: null },
      ],
      label: "Unit",
    });
    expect(res.usedChoice?.providerId).toBe("codex");
    expect(db.isProviderHealthy("claude-code")).toBe(false);
    const until = blockedUntil(db, "claude-code") ?? 0;
    expect(until).toBeGreaterThanOrEqual(before + expectedMs);
    expect(until).toBeLessThanOrEqual(Date.now() + expectedMs);
  });
});

describe("T10: failover never picks a blocked (BLK) provider", () => {
  it("skips an exhausted weekly quota after cooldown and reuses the provider after reset", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const spawn = vi.fn().mockResolvedValue({ id: "thr_ok", environmentId: null });
    const args = {
      room: makeRoom(spawn), db, baseArgs,
      candidates: [
        { providerId: "codex", model: "gpt", reasoningLevel: "", permissionMode: null },
        { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
      ],
    };
    for (const offset of [DAY, -DAY]) {
      db.upsertProviderHealth({
        providerId: "codex", status: "allowed", ready: true, resetsAtMs: null,
        windows: [{ label: "Weekly limit", usedPercent: 100, remainingPct: 0,
          resetsAtMs: Date.now() + offset, windowDurationMs: 7 * DAY, hoursLeft: 24, daysLeft: 1 }],
      });
      await spawnWithSmartFailover(args);
    }
    expect(spawn.mock.calls.map(([input]) => input.providerId)).toEqual(["claude-code", "codex"]);
  });

  it("rethrows without spawning when every allowed candidate is blocked", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    for (const providerId of ["claude-code", "codex"]) {
      db.upsertProviderHealth({ providerId, status: "blocked", resetsAtMs: Date.now() + DAY });
    }
    const spawn = vi.fn().mockResolvedValue({ id: "thr_x", environmentId: null });
    await expect(
      spawnWithSmartFailover({
        room: makeRoom(spawn),
        db,
        baseArgs,
        candidates: [
          { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
          { providerId: "codex", model: "gpt", reasoningLevel: "", permissionMode: null },
        ],
        label: "Unit",
      }),
    ).rejects.toThrow(/no healthy provider/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("skips a provider blocked earlier in the same failover chain", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const spawn = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 429 Too Many Requests"))
      .mockResolvedValue({ id: "thr_ok", environmentId: null });
    const res = await spawnWithSmartFailover({
      room: makeRoom(spawn),
      db,
      baseArgs,
      candidates: [
        { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
        { providerId: "claude-code", model: "sonnet", reasoningLevel: "", permissionMode: null },
        { providerId: "codex", model: "gpt", reasoningLevel: "", permissionMode: null },
      ],
      label: "Unit",
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(res.usedChoice?.providerId).toBe("codex");
  });

  it("rethrows the provider error when no healthy candidate is left", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const spawn = vi.fn().mockRejectedValue(new Error("HTTP 429 Too Many Requests"));
    await expect(
      spawnWithSmartFailover({
        room: makeRoom(spawn),
        db,
        baseArgs,
        candidates: [
          { providerId: "claude-code", model: "opus", reasoningLevel: "", permissionMode: null },
          { providerId: "claude-code", model: "sonnet", reasoningLevel: "", permissionMode: null },
        ],
        label: "Unit",
      }),
    ).rejects.toThrow(/429/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
