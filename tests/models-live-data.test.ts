// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import type { AutoModelPlanEntry, ProviderWindowQuota, SmartHarnessPolicy } from "../src/shared/ui-model";
import { boardSnapshotSchema } from "../src/shared/model";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import { clampEffortToSupported } from "../src/server/efforts";
import { buildAiServiceModelCandidates } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearAccountTelemetryStateForTest,
  discoverAllProviderCatalogs,
  ensureOptimalProviderAccount,
  getCatalogModelsForProvider,
  pauseFailedProvider,
  refreshProviderTelemetry,
  setCachedTelemetryForTest,
  switchProviderAccountManual,
  tryRotateProviderAccount,
  type RateLimitReport,
} from "../src/server/provider-telemetry";
import { findNoModelReason, getModelAvailability } from "../src/server/unified-model-controller";
import {
  REAL_MODELS,
  listedModel,
  pluginsDouble,
  providersDouble,
  savedAccount,
  settingsDouble,
  type ModelLists,
  type SavedAccount,
  type UsageEntry,
  type UsageMachine,
} from "./models-fixture";

type PluginHarness = ReturnType<typeof createFakePluginHost>["harness"];
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const entry = (providerId: string, model: string, reasoningEffort = "auto"): AutoModelPlanEntry => ({
  providerId,
  model,
  reasoningEffort,
  enabled: true,
});
const CODEX = entry("codex", "gpt-6.3-astra");
const CLAUDE = entry("claude-code", "claude-opus-5-5[1m]");
const ON_CODEX = "codex/gpt-6.3-astra";
const ON_CLAUDE = "claude-code/claude-opus-5-5[1m]";

/** Without `plan` the owner uses every active provider. */
function setup(plan?: AutoModelPlanEntry[], extra: Partial<SmartHarnessPolicy> = {}): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  db.setSmartHarnessPolicy({
    allowCloudCreditsForUncensored: true, syncCloudroomDefaultProvider: true,
    autoModelPlanMode: plan ? "strict_allowlist" : "auto_all",
    autoModelPlan: plan ?? [],
    ...extra,
  });
  for (const providerId of ["codex", "claude-code", "acp-antigravity"]) {
    db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
  }
  return db;
}

const realLists = (): ModelLists => ({ offered: { ...REAL_MODELS } });
const without = (providerId: string, ...models: string[]) =>
  REAL_MODELS[providerId]!.filter((m) => !models.includes(m.model));

/** `sdk` adds or replaces parts of what Cloudroom answers. */
function liveRoom(lists: ModelLists = realLists(), sdk: Record<string, unknown> = {}) {
  const providers = providersDouble(lists);
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const room = {
    log,
    realtime: { publish: vi.fn() },
    sdk: { providers, ...sdk },
  } as unknown as RoomPluginApi;
  return { providers, log, room };
}

async function discover(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: Parameters<typeof discoverAllProviderCatalogs>[2] = { force: true },
) {
  const { providers } = await discoverAllProviderCatalogs(room, db, opts);
  const group = (providerId: string) => providers.find((g) => g.providerId === providerId)!;
  return { group, names: (providerId: string) => group(providerId).models.map((m) => m.model) };
}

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
const gone = (db: ExecutiveCenterDb) => db.getSnapshot().noLongerOfferedModels;
const health = (db: ExecutiveCenterDb, providerId: string) =>
  db.listProviderHealth().find((h) => h.providerId === providerId)!;
/** A stored quota window. */
const quota = (label: string, usedPercent: number, resetsAtMs: number | null): ProviderWindowQuota => ({
  label,
  usedPercent,
  remainingPct: 100 - usedPercent,
  resetsAtMs,
  windowDurationMs: 7 * DAY,
  daysLeft: null,
  hoursLeft: null,
});
const usable = (db: ExecutiveCenterDb, providerId: string, model: string) =>
  getModelAvailability(db, { providerId, model }).usable;

beforeEach(() => {
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the plugin knows the models that each provider really offers", () => {
  it.each([
    ["codex", 9],
    ["claude-code", 18],
    ["acp-antigravity", 8],
  ])("%s: all %i models with the provider's own names, efforts and default", async (providerId, count) => {
    const { room } = liveRoom(realLists());
    const { group } = await discover(room, setup());

    expect(group(providerId).models).toHaveLength(count);
    expect(group(providerId).loadError).toBeNull();
    expect(group(providerId).models).toEqual(
      REAL_MODELS[providerId]!.map((m) =>
        expect.objectContaining({
          providerId,
          model: m.model,
          displayName: m.displayName,
          description: m.description,
          isDefault: m.isDefault,
          defaultReasoningEffort: m.defaultReasoningEffort,
          supportedEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
          offer: "offered",
        }),
      ),
    );
  });

  it("the automatic choice uses that list, not the built-in one", async () => {
    const lists = realLists();
    const { room } = liveRoom(lists);
    const db = setup(undefined, { priorityOrder: ["claude-code"] });
    await discover(room, db);
    expect(select(db, { riskLevel: "low", stageName: "research docs" }).models[0]).toBe(
      "claude-code/claude-haiku-5-5",
    );
    expect(select(db, { riskLevel: "critical" }).models[0]).toBe(ON_CLAUDE);

    // The built-in list still knows this model, but the provider has answered without it.
    lists.offered["claude-code"] = without("claude-code", "claude-opus-5-5[1m]");
    await discover(room, db);
    expect(select(db, { riskLevel: "critical" }).models[0]).toBe("claude-code/claude-opus-5[1m]");
  });

  it("a model of the owner's list that its provider dropped is skipped with that reason until it returns", async () => {
    const lists = realLists();
    const { room } = liveRoom(lists);
    const db = setup([CODEX, CLAUDE]);
    await discover(room, db);
    expect(select(db).models).toEqual([ON_CODEX, ON_CLAUDE]);
    expect(gone(db)).toEqual([]);

    lists.offered["claude-code"] = [
      ...without("claude-code", CLAUDE.model),
      listedModel("claude-opus-6", "Opus 6", "low high", "high"),
    ];
    const { names } = await discover(room, db);
    expect(names("claude-code")).toContain("claude-opus-6");
    expect(names("claude-code")).not.toContain(CLAUDE.model);
    expect(select(db).models).toEqual([ON_CODEX]);
    expect(getModelAvailability(db, CLAUDE)).toEqual({
      usable: false,
      signedIn: true,
      offered: false,
      availableAt: null,
    });
    expect(gone(db)).toEqual([{ providerId: "claude-code", model: CLAUDE.model }]);
    expect(boardSnapshotSchema.parse(db.getSnapshot()).noLongerOfferedModels).toEqual(gone(db));

    lists.offered["claude-code"] = REAL_MODELS["claude-code"]!;
    await discover(room, db);
    expect(select(db).models).toEqual([ON_CODEX, ON_CLAUDE]);
    expect(gone(db)).toEqual([]);
  });

  it("an agent's own model that is gone is replaced, and the result says why", async () => {
    const lists = realLists();
    lists.offered.codex = without("codex", "gpt-6.2-sol");
    const { room } = liveRoom(lists);
    const db = setup();
    const { name, role } = db.getSeat("seat_builder")!;
    db.upsertSeat({
      id: "seat_builder",
      name,
      role,
      modelMode: "custom",
      modelPool: [
        { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high", permissionMode: null },
        { providerId: "codex", model: "gpt-6.1-terra", reasoningLevel: "high", permissionMode: null },
      ],
    });
    expect(select(db).models.slice(0, 2)).toEqual(["codex/gpt-6.2-sol", "codex/gpt-6.1-terra"]);

    await discover(room, db);
    const { models, ignoredChoices, routingReason } = select(db);
    expect(models[0]).toBe("codex/gpt-6.1-terra");
    expect(models).not.toContain("codex/gpt-6.2-sol");
    expect(ignoredChoices).toEqual([
      { providerId: "codex", model: "gpt-6.2-sol", reason: "no_longer_offered" },
    ]);
    expect(routingReason).toContain("gpt-6.2-sol skipped: its provider no longer offers it");
    expect(gone(db)).toEqual([{ providerId: "codex", model: "gpt-6.2-sol" }]);
  });

  it("a model kept only for existing choices still runs for the owner's list, marked, and is never picked by itself", async () => {
    const lists = realLists();
    const astra = REAL_MODELS.codex![0]!;
    lists.offered.codex = without("codex", astra.model);
    lists.older = { codex: [{ ...astra, isDefault: false }, listedModel("gpt-5-old", "GPT-5", "low high", "low")] };
    const { room } = liveRoom(lists);

    const listed = setup([CODEX]);
    const { group, names } = await discover(room, listed);
    expect(select(listed).models).toEqual([ON_CODEX]);
    expect(gone(listed)).toEqual([]);
    expect(group("codex").models.find((m) => m.model === astra.model)?.offer).toBe("existing_only");
    expect(names("codex")).not.toContain("gpt-5-old");

    const open = setup(undefined, { priorityOrder: ["codex"] });
    const shown = await discover(room, open);
    expect(shown.names("codex")).toEqual(without("codex", astra.model).map((m) => m.model));
    expect(select(open, { riskLevel: "critical" }).models[0]).toBe("codex/gpt-6.2-astra");
  });

  it("a provider that cannot be read keeps its last list and says why, while another one changes", async () => {
    const lists = realLists();
    const { room, log } = liveRoom(lists);
    const db = setup([CODEX, CLAUDE]);
    await discover(room, db);

    lists.offered.codex = [];
    lists.errors = { codex: { providerId: "codex", code: "auth_required", detail: "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz" } };
    lists.offered["claude-code"] = without("claude-code", CLAUDE.model);
    const { group, names } = await discover(room, db);
    expect(names("codex")).toEqual(REAL_MODELS.codex!.map((m) => m.model));
    expect(group("codex").loadError).toBe("sign_in");
    expect(group("codex").models.every((m) => m.offer === "offered")).toBe(true);
    expect(group("claude-code").loadError).toBeNull();
    expect(names("claude-code")).toHaveLength(17);
    expect(select(db).models).toEqual([ON_CODEX]);
    await discover(room, db);
    const logged = log.warn.mock.calls.map(([line]) => String(line)).filter((l) => l.includes("codex"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("sk-ant-api03");
  });

  it.each([
    [{ code: "provider_unavailable" }, "unavailable"],
    [{ code: "missing_executable" }, "not_installed"],
    [{ code: "failed", updateHint: "npm install -g @openai/codex" }, "outdated"],
    [{ code: "auth_required" }, "sign_in"],
    [{ code: "timeout" }, "timeout"],
    [{ code: "failed", hostUnavailable: "disconnected" }, "offline"],
    [{ code: "failed" }, "unreadable"],
  ] as const)("the reason %j is passed on in the owner's terms", async (error, expected) => {
    const lists = realLists();
    lists.errors = { codex: { providerId: "codex", ...error } };
    lists.offered.codex = [];
    const { group } = await discover(liveRoom(lists).room, setup());
    expect(group("codex").loadError).toBe(expected);
  });

  it("before a provider's first answer its list is marked as not confirmed and rules nothing out", async () => {
    const lists = realLists();
    lists.errors = { codex: { providerId: "codex", code: "timeout" } };
    lists.offered.codex = [listedModel("gpt-6.1-sol", "GPT-6.1-Sol", "low medium", "low")];
    const { room } = liveRoom(lists);
    const db = setup([CODEX, entry("acp-antigravity", "gemini-9")]);
    db.upsertProviderHealth({ providerId: "acp-antigravity", status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: false });
    const { group, names } = await discover(room, db);

    // What Cloudroom falls back to after a timeout is no answer of the provider.
    expect(names("codex")).toEqual(["gpt-6.1-sol"]);
    expect(group("codex").models[0]!.offer).toBe("unconfirmed");
    expect(select(db).models[0]).toBe(ON_CODEX);
    // Nobody is signed in there, so it was not asked at all: only the built-in list is known.
    expect(group("acp-antigravity").models.length).toBeGreaterThan(0);
    expect(group("acp-antigravity").models.every((m) => m.offer === "unconfirmed")).toBe(true);
    expect(gone(db)).toEqual([]);
  });

  it("an answer that says nothing about the provider's models rules nothing out", async () => {
    const lists = realLists();
    const { room } = liveRoom(lists);
    const db = setup([CODEX, entry("acp-kimi", "kimi-k3")]);
    const first = await discover(room, db);
    // For a provider that is not registered the server answers with another provider's models.
    for (const missing of ["acp-kimi", "acp-opencode"]) {
      expect(first.names(missing)).toEqual([]);
      expect(first.group(missing).loadError).toBe("unavailable");
    }
    expect(gone(db)).toEqual([]);

    const ownModel = listedModel("my-own-model", "My own model", "low medium high", "medium", "", { private: true });
    const placeholder = listedModel("acp-default", "Default", "medium", "medium", "", { isDefault: true });
    for (const nothing of [[], [ownModel], [placeholder]]) {
      lists.offered.codex = nothing;
      const { names } = await discover(room, db);
      expect(names("codex")).toHaveLength(9);
      expect(usable(db, "codex", CODEX.model)).toBe(true);
      expect(gone(db)).toEqual([]);
    }
  });

  it("a name without its context suffix stands for the variants that have one, not the other way round", async () => {
    const lists = realLists();
    lists.offered["claude-code"] = without("claude-code", "claude-opus-5-5", "claude-opus-5[1m]");
    const db = setup();
    await discover(liveRoom(lists).room, db);
    expect(usable(db, "claude-code", "claude-opus-5-5")).toBe(true);
    expect(usable(db, "claude-code", "claude-opus-5[1m]")).toBe(false);
  });

  it("the plugin's own short questions go to a model that is still offered", async () => {
    const lists = realLists();
    lists.offered.codex = without("codex", "gpt-6.2-sol");
    lists.offered["acp-antigravity"] = without("acp-antigravity", "gemini-4-carbon");
    const db = setup();
    await discover(liveRoom(lists).room, db);
    expect(new Set(buildAiServiceModelCandidates(db).map((c) => c.fullModel))).toEqual(
      new Set([
        "codex/gpt-6.1-terra",
        "claude-code/claude-sonnet-5-5",
        "acp-antigravity/claude-opus-5-5",
        "acp-antigravity/claude-sonnet-5-5",
        "acp-antigravity/gemini-4-neon",
      ]),
    );
  });

  it("after a switch to another account nothing counts as gone until the provider lists its models again", async () => {
    const lists = realLists();
    lists.offered.codex = without("codex", CODEX.model);
    const { room } = liveRoom(lists);
    const callRpc = async ({ method }: { method: string }) =>
      method === "accounts.list"
        ? ["a", "b"].map((id) => ({ id, name: id, plan: "Pro", inUse: id === "a", windows: [] }))
        : null;
    Object.assign(room.sdk, { plugins: { callRpc } });
    const db = setup([CODEX]);
    await discover(room, db);
    expect(select(db).models).toEqual([]);

    await switchProviderAccountManual(room, db, "codex", "b");
    expect(select(db).models).toEqual([ON_CODEX]);
    // The next look asks at once, although the last answer is only seconds old.
    await discover(room, db, {});
    expect(select(db).models).toEqual([]);
  });

  it("a family name always means the newest model and is never gone", async () => {
    const db = setup([entry("claude-code", "opus"), entry("claude-code", "opus[1m]")]);
    await discover(liveRoom(realLists()).room, db);
    expect(select(db).models).toEqual(["claude-code/opus", "claude-code/opus[1m]"]);
    expect(gone(db)).toEqual([]);
  });

  it("when the whole exclusive list is gone, nothing starts and the owner reads which models and what to do", async () => {
    const db = setup([entry("codex", "gpt-4-old"), entry("claude-code", "claude-3-old")]);
    await discover(liveRoom(realLists()).room, db);
    expect(select(db).models).toEqual([]);
    const reason = findNoModelReason(db)!;
    expect(reason.retryAt).toBeNull();
    for (const text of [reason.ownerMessage.ar, reason.ownerMessage.en]) {
      expect(text).toContain("gpt-4-old");
      expect(text).toContain("claude-3-old");
    }
    expect(reason.ownerMessage.en).toContain("no longer offered");
    expect(reason.ownerMessage.en).toContain("Settings");
  });

  it("a rescan of a provider that cannot restart its search asks it normally", async () => {
    const lists = realLists();
    lists.noRestart = ["codex"];
    const { room, providers } = liveRoom(lists);
    const rescan = (providerId: string) =>
      discover(room, setup(), { providerId, restartDiscovery: true, force: true });
    const { group } = await rescan("codex");
    expect(group("codex").models).toHaveLength(9);
    expect(group("codex").loadError).toBeNull();
    await rescan("claude-code");
    expect(providers.restarted).toEqual(["claude-code"]);
    expect(providers.asked).toEqual(["codex"]);
  });

  it("a list that arrives after we stopped waiting still counts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { room, providers } = liveRoom(realLists());
    const answer = providers.models;
    providers.models = async (args) => {
      if (args.providerId === "codex") await new Promise((done) => setTimeout(done, 20_000));
      return answer(args);
    };
    const waiting = discover(room, setup());
    await vi.advanceTimersByTimeAsync(7_000);
    const { group } = await waiting;
    expect(group("codex").loadError).toBe("timeout");
    expect(group("codex").models.every((m) => m.offer === "unconfirmed")).toBe(true);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(getCatalogModelsForProvider("codex")).toHaveLength(9);
  });
});

describe("a model runs with an effort that it really has", () => {
  it("an effort the owner chose stays, also one that only the real list knows", async () => {
    const plan = [
      entry("codex", "gpt-6.3-astra", "persistent"),
      entry("codex", "gpt-6.2-astra", "persistent"),
      entry("claude-code", "claude-opus-5-6", "ultracode"),
      entry("claude-code", "claude-opus-4-6", "ultracode"),
      entry("claude-code", "claude-haiku-4-5-20251001", "max"),
      entry("acp-antigravity", "gemini-pro-orchestrator", "auto"),
    ];
    const db = setup(plan, { allowSmartRerankWithinPlan: false });
    // Before the first answer nobody knows the efforts of a model, so the owner's choice stands.
    expect(select(db).candidates.slice(0, 5).map((c) => c.reasoningLevel)).toEqual([
      "persistent", "persistent", "ultracode", "ultracode", "max",
    ]);
    await discover(liveRoom(realLists()).room, db);
    expect(select(db).candidates.map((c) => c.reasoningLevel)).toEqual([
      "persistent", "max", "ultracode", "high", "low", "medium",
    ]);
  });

  it("no automatic step ever reaches the modes that work on by themselves", async () => {
    const db = setup([CODEX, entry("claude-code", "claude-opus-5-6")]);
    await discover(liveRoom(realLists()).room, db);
    const levels = [0, 1, 2, 3].flatMap((attemptIndex) =>
      select(db, { attemptIndex, riskLevel: "critical" }).candidates.map((c) => c.reasoningLevel),
    );
    expect(new Set(levels)).toEqual(new Set(["high", "xhigh", "max"]));
    const both = ["low", "ultracode", "persistent"];
    expect(clampEffortToSupported("max", both)).toBe("low");
    expect(clampEffortToSupported("auto", ["low", "high", "max"], "high")).toBe("high");
    expect(clampEffortToSupported("xhigh", ["low", "medium", "high", "max"])).toBe("high");
  });
});

describe("a provider is blocked only for its own fault, and never without an end", () => {
  it("the start of the plugin repairs the rows of older versions, before Cloudroom has answered anything", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: { projects: { list: () => new Promise(() => undefined) } } as never,
    });
    try {
      const db = new ExecutiveCenterDb(bb.storage.database() as never);
      const now = Date.now();
      const store = bb.storage.database().prepare(
        `INSERT INTO provider_health
           (provider_id, status, resets_at_ms, reason, updated_at, windows_json, pacing_regime, ready)
         VALUES (?, 'blocked', ?, ?, ?, ?, 'blocked', 1)`,
      );
      const blocked = (
        providerId: string,
        reason: string,
        resetsAtMs: number | null,
        updatedAt = now,
        windows: ProviderWindowQuota[] = [],
      ) => store.run(providerId, resetsAtMs, reason, updatedAt, JSON.stringify(windows));
      // The first one is a real row of the owner's database: blocked for good.
      const HOST_FAULT =
        "Auto cooldown (provider_unavailable): RoomHttpError: HTTP 504: Timed out waiting for command result (step: host.inspect_git_source)";
      blocked("acp-opencode", HOST_FAULT, null, 1798397235974);
      blocked("claude-code", HOST_FAULT, null);
      blocked("acp-kimi", "Auto cooldown (provider_unavailable): JSON-RPC request timed out: turn/start", now + 4 * MIN);
      // These are the provider's own, or it has nothing left.
      blocked("acp-cursor", "Auto cooldown (provider_unavailable): HTTP 503 Service Unavailable", now + 3 * MIN);
      blocked("codex", "Auto cooldown (quota_or_rate_limit): You've hit your usage limit", now + 10 * MIN, now, [
        quota("Weekly limit", 100, now + 6 * DAY),
      ]);
      blocked("acp-grok", HOST_FAULT, now + 4 * MIN, now, [quota("Weekly limit", 100, now + 2 * DAY)]);
      blocked("acp-cline", "", null);

      await plugin(bb);

      const state = Object.fromEntries(
        db.listProviderHealth().map((h) => [h.providerId, [h.status, h.resetsAtMs]]),
      );
      expect(state).toEqual({
        "acp-opencode": ["allowed", null],
        "claude-code": ["allowed", null],
        "acp-kimi": ["allowed", null],
        "acp-cursor": ["blocked", now + 3 * MIN],
        codex: ["blocked", now + 6 * DAY],
        "acp-grok": ["blocked", now + 2 * DAY],
        "acp-cline": ["blocked", now + 10 * MIN],
      });
      // No cooldown of Claude has elapsed: there was no reason for one.
      expect(health(db, "claude-code").reason).toBe("");
    } finally {
      await harness.lifecycle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Cloudroom's settings belong to the owner", () => {
  /** Codex has no quota for days, so new chats have to start with Claude. */
  function desk(settings: ReturnType<typeof settingsDouble>, whileReading: () => void = () => undefined) {
    const db = setup([CODEX, CLAUDE]);
    db.upsertProviderHealth({
      providerId: "codex",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: Date.now() + 6 * DAY,
      windows: [quota("Weekly limit", 100, Date.now() + 6 * DAY)],
    });
    const { room } = liveRoom(realLists(), {
      system: {
        config: vi.fn(settings.config),
        updateGeneralSettings: settings.updateGeneralSettings,
        usageLimits: async () => {
          whileReading();
          return {};
        },
      },
    });
    return { room, refresh: () => refreshProviderTelemetry(room, db, { force: true }) };
  }

  it("what the owner changes while the usage is read stays; only the default provider moves, once", async () => {
    const settings = settingsDouble();
    const changed = { showKeyboardHints: false, hiddenProviderIds: ["acp-cursor"], commandGuardEnabled: true };
    let first = true;
    const { refresh } = desk(settings, () => {
      if (first) settings.change(changed);
      first = false;
    });
    await refresh();
    expect(settings.now).toMatchObject({ ...changed, defaultProviderId: "claude-code" });
    // A save that names an optional setting could undo a change made at that moment.
    expect(settings.writes).toEqual([
      {
        defaultMachineAccess: null,
        defaultProviderId: "claude-code",
        machineGitCredentialsEnabled: true,
        machineServerUrl: null,
        managedBranchPrefix: "room/",
        showDiagnosticEvents: false,
        showKeyboardHints: false,
        steerActiveThreadOnEnter: false,
        streamerMode: false,
      },
    ]);
    await refresh();
    expect(settings.writes).toHaveLength(1);
  });

  it("nothing is saved when the owner has picked that provider in the meantime", async () => {
    const settings = settingsDouble();
    const { refresh } = desk(settings, () => settings.change({ defaultProviderId: "claude-code" }));
    await refresh();
    expect(settings.writes).toEqual([]);
  });

  it("nothing is saved from an old copy when the settings cannot be read again", async () => {
    const settings = settingsDouble();
    const { room, refresh } = desk(settings);
    vi.mocked(room.sdk.system.config)
      .mockImplementationOnce(settings.config as never)
      .mockRejectedValue(new Error("HTTP 504: Timed out"));
    await refresh();
    expect(settings.writes).toEqual([]);
  });
});

describe("a saved account works until it is signed out", () => {
  const RESET = Date.now() + 3 * DAY;
  const open = [{ label: "Weekly limit", usedPercent: 20, resetsAt: RESET }];
  const full = [{ label: "Weekly limit", usedPercent: 100, resetsAt: RESET }];
  type Flag = Partial<SavedAccount>;
  const runsLimited: [string, Flag] = ["an older sign-in", { limitedLogin: true }];
  const unread: [string, Flag] = ["a usage reading that failed", { error: "The usage could not be read." }];
  const notForCloud: [string, Flag] = ["no approval for Cloud", { needsSignIn: true }];

  function desk(...accounts: SavedAccount[]) {
    const db = setup([CODEX, CLAUDE]);
    const plugins = pluginsDouble({ accounts: { "claude-code": accounts } });
    const { room } = liveRoom(realLists(), { plugins });
    return {
      db,
      plugins,
      accounts,
      refresh: () => refreshProviderTelemetry(room, db, { force: true }),
      /** What every start of a chat asks first. */
      beforeStart: () => ensureOptimalProviderAccount(room, db, "claude-code"),
      afterLimit: () =>
        tryRotateProviderAccount(room, db, "claude-code", {
          reason: "429 usage limit",
          mode: "failover",
          bypassThrottle: true,
        }),
    };
  }

  it.each([runsLimited, unread, notForCloud])(
    "the account that the owner chose stays in use with %s",
    async (_, flag) => {
      const { db, plugins, refresh, beforeStart } = desk(
        savedAccount("main", { inUse: true, windows: open, ...flag }),
        savedAccount("second", { windows: open }),
      );
      await refresh();
      expect(health(db, "claude-code").accounts).toMatchObject([
        { inUse: true, usable: true, usedPercent: 20 },
        { inUse: false, usable: true },
      ]);
      await beforeStart();
      expect(plugins.switched).toEqual([]);
    },
  );

  it.each([runsLimited, unread])("at a limit the work moves to an account with %s", async (_, flag) => {
    const { db, plugins, refresh, afterLimit } = desk(
      savedAccount("main", { inUse: true, windows: full }),
      savedAccount("second", { windows: open, ...flag }),
    );
    await refresh();
    expect(health(db, "claude-code").status).toBe("allowed");
    expect(await afterLimit()).toMatchObject({ switched: true });
    expect(plugins.switched).toEqual(["second"]);
  });

  it.each<[string, Flag]>([
    ["signed out", { signedOut: true }],
    ["signed out on this computer", { localSignedOut: true }],
    notForCloud,
  ])("the work never moves to an account that cannot take it: %s", async (_, flag) => {
    const main = savedAccount("main", { inUse: true, windows: full });
    const second = savedAccount("second", { windows: open, ...flag });
    const alone = desk(main, second);
    await alone.refresh();
    // The provider waits for the account that works, and says until when.
    expect(getModelAvailability(alone.db, CLAUDE)).toMatchObject({ usable: false, availableAt: RESET });
    await alone.afterLimit();
    expect(alone.plugins.switched).toEqual([]);

    const third = savedAccount("third", { windows: [{ ...open[0]!, usedPercent: 60 }] });
    const three = desk({ ...main }, second, third);
    await three.refresh();
    await three.afterLimit();
    expect(three.plugins.switched).toEqual(["third"]);
  });

  it("with every account used up, the provider is back with the first of them", async () => {
    const { db, refresh } = desk(
      savedAccount("main", { inUse: true, windows: full }),
      savedAccount("second", { windows: [{ ...full[0]!, resetsAt: RESET - DAY }] }),
    );
    await refresh();
    expect(getModelAvailability(db, CLAUDE)).toMatchObject({ usable: false, availableAt: RESET - DAY });
    expect(health(db, "claude-code").resetsAtMs).toBe(RESET - DAY);
  });

  it("after a move to an account whose usage is unknown, the numbers of the old one are gone", async () => {
    const { db, refresh, afterLimit } = desk(
      savedAccount("main", { inUse: true, windows: full }),
      savedAccount("second", { error: "The usage could not be read." }),
    );
    await refresh();
    await afterLimit();
    expect(health(db, "claude-code")).toMatchObject({ status: "allowed", usedPercent: null, resetsAtMs: null, windows: [] });
    await refresh();
    expect(health(db, "claude-code")).toMatchObject({ status: "allowed", usedPercent: null, windows: [] });
    expect(usable(db, "claude-code", CLAUDE.model)).toBe(true);
  });

  it.each<[string, Flag]>([
    unread,
    ["numbers measured a minute earlier", { windows: [{ ...open[0]!, checkedAt: Date.now() - MIN }] }],
  ])("a limit is not over because of %s", async (_, flag) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const main = savedAccount("main", { inUse: true, windows: open, ...flag });
    const measured = { error: null, windows: [{ ...open[0]!, checkedAt: Date.now() }] };

    const alone = desk({ ...main });
    alone.db.recordProviderCooldown({ providerId: "claude-code", defaultCooldownMs: 10 * MIN, reason: "429" });
    await alone.refresh();
    expect(usable(alone.db, "claude-code", CLAUDE.model)).toBe(false);
    Object.assign(alone.accounts[0]!, measured);
    await alone.refresh();
    expect(usable(alone.db, "claude-code", CLAUDE.model)).toBe(true);

    // The same for one account of several: the work does not go back to it.
    const two = desk({ ...main }, savedAccount("second", { windows: open }));
    const first = () => health(two.db, "claude-code").accounts![0]!.pacingRegime;
    await two.refresh();
    await two.afterLimit();
    await two.refresh();
    expect(first()).toBe("blocked");
    Object.assign(two.accounts[0]!, measured);
    await two.refresh();
    expect(first()).not.toBe("blocked");
  });
});

describe("the usage numbers come from Cloudroom's own usage page", () => {
  const RESET = Date.now() + 3 * DAY;
  const read = (usedPercent: number): UsageEntry["usage"] => ({
    status: "ok",
    accountEmail: null,
    planLabel: "Pro",
    credits: { detail: "$12.40 left" },
    windows: [{ label: "Weekly limit", usedPercent, resetsAt: new Date(RESET).toISOString(), cost: null }],
  });
  const machine = (id: string, providers: UsageEntry[], extra: Partial<UsageMachine> = {}): UsageMachine => ({
    id,
    displayName: id,
    status: "connected",
    error: null,
    providers,
    ...extra,
  });
  /** `host_1` is the computer that Cloudroom runs on. */
  function desk(providers: UsageEntry[]) {
    const db = setup([CODEX, CLAUDE]);
    const page = machine("host_1", providers, { primary: true });
    const plugins = pluginsDouble({
      machines: [machine("host_2", [{ providerId: "codex", usage: read(95) }]), page],
    });
    const usageLimits = vi.fn(async () => ({ codex: read(41) }));
    const { room, log } = liveRoom(realLists(), {
      plugins,
      system: { config: settingsDouble().config, usageLimits },
    });
    const refresh = (now?: number) => refreshProviderTelemetry(room, db, now ? { now } : { force: true });
    return { db, page, plugins, room, log, usageLimits, refresh };
  }

  it("of the computer that Cloudroom runs on, for the account in use", async () => {
    const { db, plugins, usageLimits, refresh } = desk([
      { providerId: "codex", usage: read(30) },
      { providerId: "claude-code", accountId: "old", inUse: false, usage: read(100) },
      { providerId: "claude-code", accountId: "new", inUse: true, usage: read(12) },
      { providerId: "acp-cursor", usage: { status: "error", message: "The usage could not be read." } },
      { providerId: "acp-grok", usage: null },
    ]);
    await refresh();
    expect(plugins.usageReads).toEqual([
      { force: true, machineIds: ["host_1"], providerId: null, maxAgeMs: expect.any(Number) },
    ]);
    const known = { source: "provider-usage", status: "allowed", resetsAtMs: RESET };
    expect(health(db, "codex")).toMatchObject({ ...known, usedPercent: 30 });
    expect(health(db, "claude-code")).toMatchObject({ ...known, usedPercent: 12 });
    // Credits come as a text; nobody sent an amount or a limit.
    expect(health(db, "codex")).toMatchObject({ creditsRemaining: null, creditsLimit: null });
    // The host reads the same providers a second time only when that page does not answer.
    expect(usageLimits).not.toHaveBeenCalled();
  });

  it("numbers kept from before a pause do not end it, newly read ones do", async () => {
    const { db, page, plugins, refresh } = desk([{ providerId: "codex", usage: read(60) }]);
    const start = Date.now();
    const pause = (now: number) =>
      db.recordProviderCooldown({ providerId: "codex", defaultCooldownMs: HOUR, reason: "429", now });
    const paused = (now: number) => !getModelAvailability(db, CODEX, now).usable;

    await refresh(start);
    pause(start + MIN);
    await refresh(start + 2 * MIN);
    expect(paused(start + 2 * MIN)).toBe(false);

    pause(start + 3 * MIN);
    await refresh(start + 4 * MIN);
    expect(paused(start + 4 * MIN)).toBe(true);
    // Nobody knows which provider was not read: all of them may show old numbers again.
    page.error = "Some usage could not be refreshed.";
    await refresh(start + 8 * MIN);
    expect(paused(start + 8 * MIN)).toBe(true);
    page.error = null;
    await refresh(start + 13 * MIN);
    expect(paused(start + 13 * MIN)).toBe(false);
    expect(plugins.usageReads.map((r) => r.force)).toEqual([false, true, false, true, true]);
  });

  it("an answer that Cloudroom refuses is reported once, and the older source takes over", async () => {
    const { db, room, log, refresh } = desk([]);
    room.sdk.plugins.callRpc = async ({ pluginId }: { pluginId: string }) => {
      if (pluginId === "provider-usage") throw new Error("HTTP 404: no such plugin, api_key=sk-1234567890abcdefghijkl");
      return null as never;
    };
    await refresh();
    await refresh();
    expect(health(db, "codex")).toMatchObject({ source: "usageLimits", usedPercent: 41 });
    const told = log.warn.mock.calls.map((c) => String(c[0])).filter((line) => /usage/i.test(line));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("HTTP 404");
    expect(told[0]).not.toContain("sk-1234567890abcdefghijkl");
  });

  it.each([
    ["regular refresh", 10],
    ["refresh that the owner asked for", 30],
  ])("a page that never answers holds a %s up for %i seconds at most", async (kind, seconds) => {
    vi.useFakeTimers();
    const { db, room, refresh } = desk([]);
    room.sdk.plugins.callRpc = ({ pluginId }: { pluginId: string }) =>
      pluginId === "provider-usage" ? new Promise<never>(() => undefined) : Promise.resolve(null as never);
    const done = refresh(kind === "regular refresh" ? Date.now() : undefined);
    await vi.advanceTimersByTimeAsync(seconds * 1_000);
    await done;
    expect(health(db, "codex")).toMatchObject({ source: "usageLimits", usedPercent: 41 });
  });

  it("a page that is late once is not followed by the same slow question; the last numbers stay", async () => {
    vi.useFakeTimers();
    const { db, room, log, usageLimits, refresh } = desk([{ providerId: "codex", usage: read(30) }]);
    const start = Date.now();
    await refresh(start);
    const answer = room.sdk.plugins.callRpc;
    room.sdk.plugins.callRpc = ({ pluginId }: { pluginId: string }) =>
      pluginId === "provider-usage" ? new Promise<never>(() => undefined) : Promise.resolve(null as never);
    const late = async (now: number) => {
      const done = refresh(now);
      await vi.advanceTimersByTimeAsync(10_000);
      await done;
    };
    await late(start + MIN);
    expect(usageLimits).not.toHaveBeenCalled();
    expect(log.warn.mock.calls.filter((c) => /usage/i.test(String(c[0])))).toEqual([]);
    expect(health(db, "codex")).toMatchObject({ source: "provider-usage", usedPercent: 30 });
    // Numbers that are too old are worth the wait.
    await late(start + 12 * MIN);
    expect(health(db, "codex")).toMatchObject({ source: "usageLimits", usedPercent: 41 });
    expect(usageLimits).toHaveBeenCalledTimes(1);
    room.sdk.plugins.callRpc = answer;
  });
});

describe("whether the providers are signed in", () => {
  it("is asked every 5 minutes, because each question starts a program of every provider", async () => {
    const db = setup([CODEX, CLAUDE]);
    let status = "ready";
    const providerStates = vi.fn(async () => ({
      providers: [{ providerId: "codex", displayName: "Codex", status }],
    }));
    const { room } = liveRoom(realLists(), {
      plugins: pluginsDouble({}),
      system: { config: settingsDouble().config, usageLimits: async () => ({}), providerStates },
    });
    const start = Date.now();
    const ready = () => health(db, "codex")?.ready;
    for (let minute = 0; minute < 5; minute++) await refreshProviderTelemetry(room, db, { now: start + minute * MIN });
    expect(providerStates).toHaveBeenCalledTimes(1);
    expect(ready()).toBe(true);

    status = "unauthenticated";
    await refreshProviderTelemetry(room, db, { now: start + 5 * MIN });
    expect(ready()).toBe(false);
    // The owner's own check does not wait.
    status = "ready";
    await refreshProviderTelemetry(room, db, { now: start + 6 * MIN, force: true });
    expect(ready()).toBe(true);
    expect(providerStates).toHaveBeenCalledTimes(3);
  });
});

describe("a used-up model family stops only its own models", () => {
  const SESSION = Date.now() + 2 * HOUR;
  const WEEK = Date.now() + 5 * DAY;
  const SONNET = "claude-sonnet-5-6";
  const FABLE = "claude-fable-5-2";
  const NOT_BLOCKED = expect.not.stringContaining("blocked");
  type EventWindow = RateLimitReport["windows"][number];
  const window = (
    providerKey: string,
    label: string,
    status: EventWindow["status"],
    resetsAtMs: number | null,
    extra: Partial<EventWindow> = {},
  ): EventWindow => ({ providerKey, label, status, resetsAtMs, ...extra });
  /** The week's Opus quota is used up. Cloudroom names it only by its label, without a percentage. */
  const opusOut = window("seven_day_opus", "Weekly Opus limit", "blocked", WEEK);
  const event = (
    providerId: string,
    status: RateLimitReport["status"],
    windows: EventWindow[],
    reachedReason: string | null = null,
  ): RateLimitReport => ({
    providerId,
    status,
    kind: "subscription-window",
    windows,
    reachedReason,
    overageStatus: null,
    overageReason: null,
  });

  /** The plugin itself; its first start does not get past the project list, so nothing else runs. */
  async function withPlugin(
    run: (desk: {
      db: ExecutiveCenterDb;
      bb: RoomPluginApi;
      harness: PluginHarness;
      emit: (rateLimits: RateLimitReport) => Promise<void>;
      /** What Cloudroom hears when an agent's message is about to go to its chat. */
      beforeMessage: (providerId: string) => unknown;
    }) => Promise<void>,
    sdk: Record<string, unknown> = {},
  ) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: { projects: { list: () => new Promise(() => undefined) }, ...sdk } as never,
    });
    try {
      const db = new ExecutiveCenterDb(bb.storage.database() as never);
      db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
      db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: [CODEX, CLAUDE] });
      for (const providerId of ["codex", "claude-code"]) {
        db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 40, windows: [quota("Weekly limit", 40, WEEK)], ready: true });
      }
      const task = db.createTask({ projectId: "p1", title: "Cart", description: "" });
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_1" }, "owner");
      await plugin(bb);
      await run({
        db,
        bb,
        harness,
        emit: async (rateLimits) => {
          await harness.behavior.emitThreadEvent("experimental_provider.rateLimits", {
            threadId: "thr_1",
            rateLimits,
            observedAtMs: Date.now(),
          });
        },
        beforeMessage: (providerId) =>
          harness.registrations.hooks["message.dispatch"]!({
            thread: { id: "thr_1" },
            fromComposer: false,
            attempt: "new-turn",
            requestedExecution: { providerId },
          } as never),
      });
    } finally {
      await harness.lifecycle.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("Opus waits for its week, Claude's other models and the messages to its chats go on", async () => {
    await withPlugin(async ({ db, emit, beforeMessage }) => {
      await emit(event("claude-code", "blocked", [opusOut], "seven_day_opus"));
      expect(getModelAvailability(db, CLAUDE)).toMatchObject({ usable: false, availableAt: WEEK });
      expect(usable(db, "claude-code", SONNET)).toBe(true);
      expect(health(db, "claude-code")).toMatchObject({ status: NOT_BLOCKED, usedPercent: 40, reason: "" });
      expect(beforeMessage("claude-code")).toEqual({ action: "proceed" });
      // The owner's list has no other Claude model, so its next choice takes over.
      expect(select(db).models[0]).toBe(ON_CODEX);
      expect(boardSnapshotSchema.parse(db.getSnapshot()).usedUpModels).toEqual([
        { providerId: "claude-code", model: CLAUDE.model },
      ]);
    });
  });

  it("an event names one window: the others stay known until their reset", async () => {
    await withPlugin(async ({ db, emit }) => {
      const claude = () => getModelAvailability(db, CLAUDE);
      db.upsertProviderHealth({
        providerId: "claude-code",
        status: "blocked",
        resetsAtMs: WEEK,
        windows: [quota("Weekly limit", 100, WEEK), { ...quota("Five-hour limit", 100, Date.now() - MIN), windowDurationMs: 5 * HOUR }],
      });
      await emit(event("claude-code", "allowed", [window("five_hour", "Five-hour limit", "allowed", SESSION, { usedPercent: 10 })]));
      expect(claude()).toMatchObject({ usable: false, availableAt: WEEK });
      expect(health(db, "claude-code").windows!.map((w) => [w.label, w.usedPercent])).toEqual([
        ["Weekly limit", 100],
        ["Five-hour limit", 10],
      ]);
      // The same window by its other name, open again and without a percentage: the old one is out of date.
      await emit(event("claude-code", "allowed", [window("secondary", "Weekly limit", "allowed", WEEK + DAY)]));
      expect(claude().usable).toBe(true);
    });
  });

  it("a limit without a percentage lasts until the reset of the window that ran out, also after the chat has failed", async () => {
    await withPlugin(async ({ db, harness, emit, beforeMessage }) => {
      const codex = () => getModelAvailability(db, CODEX);
      await emit(
        event(
          "codex",
          "blocked",
          [window("primary", "Current session", "blocked", SESSION), window("secondary", "Weekly limit", "allowed", WEEK)],
          "rate_limit_reached",
        ),
      );
      expect(codex()).toMatchObject({ usable: false, availableAt: SESSION });
      expect(beforeMessage("codex")).toMatchObject({ action: "wait", sendAt: SESSION });
      // These three fields are all that a failure tells: no time. The project is paused, so that nothing follows it here.
      const task = db.findTaskByThreadId("thr_1")!;
      db.updateProjectProfile({ projectId: "p1", pausedByOwner: true });
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: { id: "thr_1", providerId: "codex" },
        error: "You've hit your usage limit.",
        errorInfo: { category: "rate-limit", providerCode: "usage_limit_reached", httpStatusCode: 429 },
      } as never);
      expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", lastError: expect.stringContaining("usage limit") });
      expect(codex()).toMatchObject({ usable: false, availableAt: SESSION });
    });
  });

  it("an extra budget that is used up stops nothing", async () => {
    await withPlugin(async ({ db, emit }) => {
      await emit(
        event("claude-code", "allowed", [
          window("five_hour", "Five-hour limit", "allowed", SESSION, { usedPercent: 20 }),
          window("seven_day_overage_included", "Weekly included overage", "allowed", WEEK, { usedPercent: 100 }),
          window("overage", "Overage", "blocked", WEEK),
        ]),
      );
      expect(usable(db, "claude-code", CLAUDE.model)).toBe(true);
    });
  });

  it("the end of a limit is told to Cloudroom, and a refusal of that call ends nothing", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      await withPlugin(async ({ bb, emit }) => {
        // A plain function: a spy would handle the rejection itself.
        const asked: string[] = [];
        bb.experimental_hooks.recheck = async (hook) => {
          asked.push(hook);
          throw new Error("HTTP 503");
        };
        await emit(event("codex", "blocked", [window("primary", "Current session", "blocked", SESSION)], "rate_limit_reached"));
        await emit(event("codex", "allowed", [window("primary", "Current session", "allowed", SESSION, { usedPercent: 1 })]));
        expect(asked).toEqual(["message.dispatch"]);
        await new Promise((resolve) => setImmediate(resolve));
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  const session = (usedPercent: number, extra = {}) => ({ label: "Five-hour limit", usedPercent, resetsAt: SESSION, ...extra });
  const week = (usedPercent: number, extra = {}) => ({ label: "Weekly limit", usedPercent, resetsAt: WEEK, ...extra });
  const fable = (usedPercent: number, resetsAt = WEEK) => ({ label: "Weekly \u00b7 Fable", usedPercent, resetsAt, model: "fable" });

  /** Saved accounts of one provider, without the plugin around them. */
  function saved(providerId: string, ...accounts: SavedAccount[]) {
    const db = setup([CODEX, CLAUDE]);
    const plugins = pluginsDouble({ accounts: { [providerId]: accounts } });
    const { room } = liveRoom(realLists(), { plugins });
    return {
      db,
      plugins,
      accounts,
      refresh: () => refreshProviderTelemetry(room, db, { force: true }),
      beforeStart: (model: string) => ensureOptimalProviderAccount(room, db, providerId, { model }),
      afterFailure: (model: string, reason: string) =>
        tryRotateProviderAccount(room, db, providerId, { reason, mode: "failover", bypassThrottle: true, model }),
    };
  }

  it("an account that Cloudroom marks as limited because of one family keeps the others", async () => {
    // Cloudroom's mark is for the whole account and carries the reset of the family.
    const { db, accounts, refresh } = saved(
      "claude-code",
      savedAccount("main", { inUse: true, limitedUntil: WEEK, windows: [session(20), week(40), fable(100)] }),
    );
    await refresh();
    expect(getModelAvailability(db, entry("claude-code", FABLE))).toMatchObject({ usable: false, availableAt: WEEK });
    expect(usable(db, "claude-code", CLAUDE.model)).toBe(true);
    expect(health(db, "claude-code")).toMatchObject({ status: NOT_BLOCKED, usedPercent: 40 });
    // With the week itself used up nothing of that account is left.
    accounts[0]!.windows = [session(20), week(100), fable(100)];
    await refresh();
    expect(getModelAvailability(db, CLAUDE)).toMatchObject({ usable: false, availableAt: WEEK });
  });

  it("what a chat reported outlives Cloudroom's older numbers and a restart, until newer ones say otherwise", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const at = (minutes: number) => ({ checkedAt: start + minutes * MIN });
    const main = savedAccount("main", { inUse: true, windows: [session(20, at(0)), week(40, at(0))] });
    const plugins = pluginsDouble({ accounts: { "claude-code": [main] } });
    await withPlugin(
      async ({ db, bb, emit }) => {
        const opus = async (minutes: number) => {
          vi.setSystemTime(start + minutes * MIN);
          await refreshProviderTelemetry(bb, db, { force: true });
          expect(usable(db, "claude-code", SONNET)).toBe(true);
          return usable(db, "claude-code", CLAUDE.model);
        };
        expect(await opus(1)).toBe(true);
        vi.setSystemTime(start + 2 * MIN);
        await emit(event("claude-code", "blocked", [opusOut], "seven_day_opus"));
        expect(await opus(3)).toBe(false);
        // Cloudroom's own page has the same quota under another name, measured before the event.
        main.windows.push({ label: "Weekly \u00b7 Opus", usedPercent: 97, resetsAt: WEEK, model: "opus", ...at(0) });
        expect(await opus(4)).toBe(false);
        clearAccountTelemetryStateForTest();
        setCachedTelemetryForTest(null);
        expect(await opus(5)).toBe(false);
        Object.assign(main.windows.at(-1)!, { usedPercent: 3, ...at(6) });
        expect(await opus(7)).toBe(true);
      },
      {
        plugins,
        providers: providersDouble(realLists()),
        system: { config: settingsDouble().config, usageLimits: async () => ({}) },
      },
    );
  });

  it("with several accounts only the work for that family moves, to one that still has it", async () => {
    const { db, plugins, accounts, refresh, beforeStart, afterFailure } = saved(
      "claude-code",
      savedAccount("main", { inUse: true, limitedUntil: WEEK, windows: [week(40), fable(100)] }),
      savedAccount("second", { limitedUntil: WEEK - DAY, windows: [week(10), fable(100, WEEK - DAY)] }),
      savedAccount("third", { windows: [week(60), fable(10)] }),
    );
    await refresh();
    await beforeStart(CLAUDE.model);
    expect(plugins.switched).toEqual([]);
    expect(usable(db, "claude-code", FABLE)).toBe(true);
    await beforeStart(FABLE);
    expect(plugins.switched).toEqual(["third"]);

    // Now it is used up there as well: Fable waits for the first account that has it again.
    accounts[2]!.windows = [week(60), fable(100)];
    await refresh();
    expect(getModelAvailability(db, entry("claude-code", FABLE))).toMatchObject({ usable: false, availableAt: WEEK - DAY });
    expect(await afterFailure(FABLE, "You've hit your Fable limit")).toMatchObject({ switched: false });
    expect(plugins.switched).toEqual(["third"]);
    // None of the three has lost its other models.
    await refresh();
    expect(health(db, "claude-code").accounts!.map((a) => [a.pacingRegime === "blocked", a.limitedUntilMs])).toEqual([
      [false, null],
      [false, null],
      [false, null],
    ]);
  });

  it("a chat that ended at its family's limit pauses that family, any other limit pauses the provider", async () => {
    const failed = (db: ExecutiveCenterDb, errorText: string) =>
      pauseFailedProvider(db, { providerId: "claude-code", model: CLAUDE.model, kind: "limit", errorText });
    const known = setup([CODEX, CLAUDE]);
    known.upsertProviderHealth({
      providerId: "claude-code",
      status: "allowed",
      windows: [quota("Weekly limit", 40, WEEK), quota("Weekly Opus limit", 100, WEEK)],
    });
    failed(known, "Claude usage limit reached");
    expect(getModelAvailability(known, CLAUDE)).toMatchObject({ usable: false, availableAt: WEEK });
    expect(usable(known, "claude-code", SONNET)).toBe(true);

    // Nothing was known, but the message names the family.
    const named = setup([CODEX, CLAUDE]);
    const before = Date.now();
    failed(named, "You've hit your Opus limit, try again in 3 hours");
    expect(getModelAvailability(named, CLAUDE).usable).toBe(false);
    expect(getModelAvailability(named, CLAUDE).availableAt! - before).toBeGreaterThanOrEqual(3 * HOUR);
    expect(usable(named, "claude-code", SONNET)).toBe(true);

    const all = setup([CODEX, CLAUDE]);
    failed(all, "You've hit your weekly limit");
    expect(usable(all, "claude-code", SONNET)).toBe(false);
  });

  it("the automatic choice takes another model of that provider", async () => {
    const db = setup();
    const { room } = liveRoom();
    await discover(room, db);
    for (const providerId of ["codex", "acp-antigravity"]) {
      db.upsertProviderHealth({ providerId, status: "blocked", usedPercent: 100, resetsAtMs: WEEK, windows: [quota("Weekly limit", 100, WEEK)] });
    }
    const best = () => select(db, { riskLevel: "critical" }).models[0]!;
    expect(best()).toMatch(/^claude-code\/claude-opus/);
    db.upsertProviderHealth({ providerId: "claude-code", status: "allowed", windows: [quota("Weekly Opus limit", 100, WEEK)] });
    expect(best()).toMatch(/^claude-code\/claude-(?!opus)/);
  });

  it("Antigravity's two quotas do not stop each other, on none of its accounts", async () => {
    const gemini = "gemini-4-neon";
    const opus = "claude-opus-5-5";
    const claudeOut = [
      { label: "Five-hour limit", usedPercent: 3, resetsAt: SESSION },
      { label: "Weekly limit", usedPercent: 20, resetsAt: WEEK },
      { label: "Weekly \u00b7 3P", usedPercent: 100, resetsAt: WEEK, model: "3p" },
    ];
    const { db, refresh } = saved(
      "acp-antigravity",
      savedAccount("main", { inUse: true, limitedUntil: WEEK, windows: claudeOut }),
      savedAccount("second", { limitedUntil: WEEK, windows: claudeOut }),
    );
    await refresh();
    expect(usable(db, "acp-antigravity", gemini)).toBe(true);
    expect(usable(db, "acp-antigravity", opus)).toBe(false);
    expect(health(db, "acp-antigravity").status).not.toBe("blocked");

    // Google's five hours are used up, the Claude models there have five hours of their own.
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "warning",
      windows: [
        { ...quota("Five-hour limit", 100, SESSION), windowDurationMs: 5 * HOUR },
        quota("Weekly limit", 20, WEEK),
        { ...quota("Five-hour \u00b7 3P", 3, SESSION), windowDurationMs: 5 * HOUR },
        quota("Weekly \u00b7 3P", 58, WEEK),
      ],
    });
    expect(usable(db, "acp-antigravity", gemini)).toBe(false);
    expect(usable(db, "acp-antigravity", opus)).toBe(true);
  });
});
