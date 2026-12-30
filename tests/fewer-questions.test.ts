// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { maybeCompactThreadContext, resetContextCompactionCooldownForTest } from "../src/server/context-hygiene";
import { extractAndRecordSupportThreadTokenUsage, clearCostGovernorState } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import { syncAllActivePendingInteractions } from "../src/server/interaction-bridge";
import {
  PROJECT_GM_TOOLS_FINGERPRINT,
  SEAT_AGENT_TOOLS_FINGERPRINT,
  clearAutonomousContinuationState,
  ensureAgentSeatThread,
  ensureExecutiveGmOpsThread,
  ensureProjectGmThread,
  reconcileActiveWorkersWithModelController,
  rotateStaleGmThreadsIfIdle,
} from "../src/server/orchestrator";
import {
  CATALOG_BACKGROUND_TTL_MS,
  CATALOG_CACHE_TTL_MS,
  clearAccountTelemetryStateForTest,
  discoverAllProviderCatalogs,
  setCachedTelemetryForTest,
} from "../src/server/provider-telemetry";
import { ensureOperationalProjectGmThread } from "../src/server/escalations";
import { readThreadOverview } from "../src/server/thread-overview";
import { runWatchdogSweep } from "../src/server/watchdog";
import { REAL_MODELS, providersDouble } from "./models-fixture";

type Chat = {
  id: string;
  status: string;
  providerId: string;
  model: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  hasPendingInteraction: boolean;
  lastActivityAt: number | null;
};

const chat = (id: string, extra: Partial<Chat> = {}): Chat => ({
  id,
  status: "idle",
  providerId: "codex",
  model: "gpt-6.3-astra",
  archivedAt: null,
  deletedAt: null,
  hasPendingInteraction: false,
  lastActivityAt: 1_000,
  ...extra,
});

/** Cloudroom with these chats; `asked` names every question about a single chat. */
function cloudroom(chats: Chat[], extra: Record<string, unknown> = {}) {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const asked: string[] = [];
  const writes: string[] = [];
  const one = <T>(name: string, answer: (c: Chat | undefined, args: { threadId: string }) => T) =>
    vi.fn(async (args: { threadId: string }) => {
      asked.push(`${name} ${args.threadId}`);
      return answer(byId.get(args.threadId), args);
    });
  const list = vi.fn(async (args: { limit: number; beforeId?: string }) =>
    [...byId.values()]
      .filter((c) => c.archivedAt === null && (!args.beforeId || c.id < args.beforeId))
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, args.limit),
  );
  const threads = {
    list,
    get: one("get", (c) => (c ? { ...c, model: undefined } : null)),
    context: one("context", () => ({ usage: { usedTokens: 40, modelContextWindow: 100 } })),
    compact: vi.fn(async ({ threadId }: { threadId: string }) => void writes.push(`compact ${threadId}`)),
    defaultExecutionOptions: one("options", (c) => (c?.model ? { model: c.model, reasoningLevel: "high" } : null)),
    update: vi.fn(async (args: { threadId: string; model?: string }) => void writes.push(`update ${args.threadId} ${args.model}`)),
    interactions: {
      list: one("questions", (c) =>
        c?.hasPendingInteraction
          ? [
              {
                id: `int_${c.id}`,
                status: "pending",
                payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Which colour?", options: [] }] },
              },
            ]
          : [],
      ),
    },
    events: { list: one("events", () => [{ seq: 1, createdAt: 5, data: { tokenUsage: { total: { totalTokens: 70 } } } }]) },
    ...extra,
  };
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: { threads },
  } as unknown as RoomPluginApi;
  const questions = () => asked.splice(0).sort();
  return { room, byId, list, questions, writes, threads };
}

function board(): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  for (const providerId of ["codex", "claude-code"]) {
    db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
  }
  return db;
}

/** The project has its manager's chat, made by this version of the plugin. */
function giveManager(db: ExecutiveCenterDb): void {
  db.updateProjectProfile({ projectId: "p1", gmThreadId: "thr_p1" });
  db.setProjectGmToolsFingerprint("p1", "custom", PROJECT_GM_TOOLS_FINGERPRINT);
}

beforeEach(() => {
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
  clearAutonomousContinuationState();
  resetContextCompactionCooldownForTest();
  clearCostGovernorState();
});
afterEach(() => vi.useRealTimers());

describe("the check of each minute asks about all chats at once", () => {
  it("reads every open chat, page by page", async () => {
    const many = Array.from({ length: 1_100 }, (_, i) => chat(`thr_${String(i).padStart(4, "0")}`));
    const { room, list } = cloudroom([...many, chat("thr_old", { archivedAt: 5 })]);
    const chats = await readThreadOverview(room);
    expect(chats?.size).toBe(1_100);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("has no list when Cloudroom does not answer", async () => {
    const { room } = cloudroom([], { list: async () => Promise.reject(new Error("timeout")) });
    expect(await readThreadOverview(room)).toBeNull();
    expect(await readThreadOverview({ sdk: { threads: {} } } as never)).toBeNull();
  });
});

describe("open questions of the agents", () => {
  function team(db: ExecutiveCenterDb) {
    db.setGmThreadId("thr_gm");
    giveManager(db);
    db.setAgentSeatThread("seat_builder", "p1", "thr_seat", "x");
  }

  it("only a chat with one is asked, and once more when it is answered", async () => {
    const db = board();
    team(db);
    const { room, byId, questions } = cloudroom([chat("thr_gm"), chat("thr_p1"), chat("thr_seat", { hasPendingInteraction: true })]);
    expect((await syncAllActivePendingInteractions(room, db)).map((i) => i.threadId)).toEqual(["thr_seat"]);
    expect(questions()).toEqual(["questions thr_seat"]);

    byId.set("thr_seat", chat("thr_seat"));
    expect(await syncAllActivePendingInteractions(room, db)).toEqual([]);
    expect(questions()).toEqual(["questions thr_seat"]);
    await syncAllActivePendingInteractions(room, db);
    expect(questions()).toEqual([]);
  });

  it("without the list every chat is asked, and so is one that the list does not have", async () => {
    const db = board();
    team(db);
    const without = cloudroom([chat("thr_gm")], { list: async () => Promise.reject(new Error("timeout")) });
    await syncAllActivePendingInteractions(without.room, db);
    expect(without.questions()).toEqual(["questions thr_gm", "questions thr_p1", "questions thr_seat"]);
    const partly = cloudroom([chat("thr_gm")]);
    await syncAllActivePendingInteractions(partly.room, db);
    expect(partly.questions()).toEqual(["questions thr_p1", "questions thr_seat"]);
  });
});

describe("the size of a conversation", () => {
  const look = async (room: RoomPluginApi, db: ExecutiveCenterDb, thresholdPct = 75) =>
    maybeCompactThreadContext(room, db, {
      threadId: "thr_gm",
      projectId: null,
      role: "gm",
      thresholdPct,
      chats: await readThreadOverview(room),
    });

  it("is asked again only after something has happened in the chat", async () => {
    const db = board();
    const { room, byId, questions } = cloudroom([chat("thr_gm")]);
    expect((await look(room, db)).usedPct).toBe(40);
    expect(questions()).toEqual(["context thr_gm"]);
    expect(await look(room, db)).toEqual({ compacted: false, usedPct: 40 });
    expect(questions()).toEqual([]);
    byId.set("thr_gm", chat("thr_gm", { lastActivityAt: 2_000 }));
    await look(room, db);
    expect(questions()).toEqual(["context thr_gm"]);
  });

  it("is not asked while the chat works, and shortens it afterwards", async () => {
    const db = board();
    const full = async () => ({ usage: { usedTokens: 90, modelContextWindow: 100 } });
    const { room, byId, writes } = cloudroom([chat("thr_gm", { status: "active" })], { context: full });
    await look(room, db);
    expect(writes).toEqual([]);
    byId.set("thr_gm", chat("thr_gm"));
    expect(await look(room, db)).toEqual({ compacted: true, usedPct: 90 });
    expect(writes).toEqual(["compact thr_gm"]);
  });

  it("a lower limit of the owner counts at once", async () => {
    const db = board();
    const { room, writes } = cloudroom([chat("thr_gm")], {
      context: async () => ({ usage: { usedTokens: 60, modelContextWindow: 100 } }),
    });
    await look(room, db);
    expect(writes).toEqual([]);
    await look(room, db, 50);
    expect(writes).toEqual(["compact thr_gm"]);
  });

  it("the tokens of a chat are counted again only after something has happened in it", async () => {
    const db = board();
    const { room, questions } = cloudroom([chat("thr_p1")]);
    const count = (now: number, activityAt: number) =>
      extractAndRecordSupportThreadTokenUsage(room, db, { projectId: "p1", threadId: "thr_p1", now, activityAt });
    const start = Date.now();
    expect(await count(start, 1_000)).toBe(true);
    expect(questions()).toHaveLength(2);
    expect(await count(start + 6 * 60_000, 1_000)).toBe(false);
    expect(questions()).toEqual([]);
    expect(await count(start + 12 * 60_000, 2_000)).toBe(true);
    expect(questions()).toEqual(["events thr_p1"]);
  });
});

describe("the health of the chats", () => {
  const allow = (db: ExecutiveCenterDb, providerId: string, model: string) =>
    db.setSmartHarnessPolicy({
      autoModelPlanMode: "strict_allowlist",
      autoModelPlan: [{ providerId, model, reasoningEffort: "auto", enabled: true }],
    });

  it("healthy managers cost no question of their own", async () => {
    const db = board();
    allow(db, "codex", "gpt-6.3-astra");
    giveManager(db);
    const { room, questions, writes } = cloudroom([chat("thr_p1")]);
    expect(await rotateStaleGmThreadsIfIdle(room, db)).toEqual([]);
    expect(questions()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("a finished project gets a new manager only when it has work again", async () => {
    const db = board();
    allow(db, "codex", "gpt-6.3-astra");
    db.updateProjectProfile({ projectId: "p1", gmThreadId: "thr_p1" });
    db.setProjectGmToolsFingerprint("p1", "custom", "tools of an older version");
    const task = db.createTask({ projectId: "p1", title: "Search", ownerKind: "agent" });
    db.updateTask(task.id, { stage: "done" }, "owner");
    const spawn = vi.fn(async () => ({ id: "thr_p2" }));
    const { room, questions } = cloudroom([chat("thr_p1")], { spawn, archive: vi.fn(async () => undefined) });
    expect(await rotateStaleGmThreadsIfIdle(room, db)).toEqual([]);
    expect(questions()).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();

    db.createTask({ projectId: "p1", title: "Filters", ownerKind: "agent" });
    expect(await rotateStaleGmThreadsIfIdle(room, db)).toEqual(["thr_p2"]);
  });

  it("a manager that has begun to work since the list was read is not replaced", async () => {
    const db = board();
    allow(db, "claude-code", "claude-opus-5-5[1m]");
    giveManager(db);
    const spawn = vi.fn();
    const { room, byId } = cloudroom([chat("thr_p1")], { spawn });
    const chats = await readThreadOverview(room);
    byId.set("thr_p1", chat("thr_p1", { status: "active" }));
    expect(await rotateStaleGmThreadsIfIdle(room, db, chats)).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(db.getProject("p1")?.gmThreadId).toBe("thr_p1");
  });

  it("nor is an agent whose turn has begun since then cut off", async () => {
    const db = board();
    allow(db, "claude-code", "claude-opus-5-5[1m]");
    db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous" });
    const task = db.createTask({ projectId: "p1", title: "Search", ownerKind: "agent", assignedSeatId: "seat_builder" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_worker" }, "owner");
    const spawn = vi.fn();
    const stop = vi.fn();
    const { room, byId } = cloudroom([chat("thr_worker")], { spawn, stop });
    const chats = await readThreadOverview(room);
    byId.set("thr_worker", chat("thr_worker", { status: "active" }));
    expect(await reconcileActiveWorkersWithModelController(room, db, Date.now(), chats)).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(db.getTask(task.id)?.activeThreadId).toBe("thr_worker");
  });

  it("a chat that did not answer in time is not opened a second time, one that is gone is", async () => {
    const db = board();
    db.setAgentSeatThread("seat_builder", "p1", "thr_builder", SEAT_AGENT_TOOLS_FINGERPRINT);
    db.updateProjectProfile({ projectId: "p1", projectGmOpsThreadId: "thr_l1" });
    db.setExecutiveOpsThreadId("thr_ops");
    let failure = new Error("Request timed out after 75000 ms");
    const get = vi.fn(async () => Promise.reject(failure));
    let n = 0;
    const spawn = vi.fn(async () => chat(`thr_new${(n += 1)}`));
    const { room } = cloudroom([], { get, spawn });
    Object.assign(room.sdk, { projects: { list: async () => [{ id: "p1", name: "Shop", kind: "standard" }] } });
    const open = async () => [
      (await ensureAgentSeatThread(room, db, { seatId: "seat_builder", projectId: "p1" })).threadId,
      (await ensureOperationalProjectGmThread(room, db, "p1")).threadId,
      (await ensureExecutiveGmOpsThread(room, db)).threadId,
    ];
    expect(await open()).toEqual(["thr_builder", "thr_l1", "thr_ops"]);
    expect(spawn).not.toHaveBeenCalled();

    failure = Object.assign(new Error("Thread not found"), { status: 404 });
    expect(await open()).toEqual(["thr_new1", "thr_new2", "thr_new3"]);
  });

  it("a manager's chat gets the chosen model and effort once, not every minute", async () => {
    const db = board();
    allow(db, "codex", "gpt-6.3-astra");
    giveManager(db);
    const updates: Array<Record<string, unknown>> = [];
    let options: Record<string, unknown> = { model: "gpt-6.3-astra", reasoningLevel: "an older choice" };
    const { room } = cloudroom([chat("thr_p1")], {
      defaultExecutionOptions: async () => options,
      update: async ({ threadId, ...chosen }: Record<string, unknown>) => {
        updates.push({ threadId, ...chosen });
        options = { ...options, ...chosen };
      },
    });
    for (let minute = 0; minute < 3; minute += 1) await ensureProjectGmThread(room, db, "p1");
    expect(updates).toEqual([
      { threadId: "thr_p1", model: "gpt-6.3-astra", reasoningLevel: expect.any(String) },
    ]);
  });
});

describe("the check of each minute", () => {
  it("lets Cloudroom answer others between the projects", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects(Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, name: `Shop ${i}`, kind: "standard" })));
    const { room } = cloudroom([]);
    let turns = 0;
    let running = true;
    const count = (): void => {
      if (!running) return;
      turns += 1;
      setImmediate(count);
    };
    count();
    await runWatchdogSweep(room, db);
    running = false;
    expect(turns).toBeGreaterThan(8);
  });
});

describe("the lists of models", () => {
  const MIN = 60_000;

  function lists(broken: string[] = []) {
    const db = board();
    const providers = providersDouble({ offered: { ...REAL_MODELS } });
    const answer = providers.models.bind(providers);
    const models = vi.spyOn(providers, "models").mockImplementation(async (args) => {
      if (broken.includes(args?.providerId ?? "")) throw new Error("the program ended");
      return answer(args);
    });
    const room = { log: { warn: vi.fn() }, sdk: { providers } } as unknown as RoomPluginApi;
    const askedIn = async (opts: Parameters<typeof discoverAllProviderCatalogs>[2]) => {
      models.mockClear();
      await discoverAllProviderCatalogs(room, db, opts);
      return models.mock.calls.map(([args]) => (args as { providerId: string }).providerId);
    };
    return { db, askedIn };
  }

  it("are read in the background every 30 minutes, for the settings every 5", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const { askedIn } = lists();
    expect(await askedIn({ background: true })).toEqual(expect.arrayContaining(["codex", "claude-code"]));
    vi.setSystemTime(1_000_000 + CATALOG_CACHE_TTL_MS + MIN);
    expect(await askedIn({ background: true })).toEqual([]);
    vi.setSystemTime(1_000_000 + CATALOG_BACKGROUND_TTL_MS + MIN);
    expect(await askedIn({ background: true })).toEqual(expect.arrayContaining(["codex", "claude-code"]));
    vi.setSystemTime(1_000_000 + CATALOG_BACKGROUND_TTL_MS + CATALOG_CACHE_TTL_MS + 3 * MIN);
    expect(await askedIn({})).toEqual(expect.arrayContaining(["codex", "claude-code"]));
  });

  it("are not read in the background for a provider that the owner has switched off, unless his own list names it", async () => {
    const { db, askedIn } = lists();
    for (const providerId of ["claude-code", "acp-antigravity"]) {
      db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 1, resetsAtMs: null, windows: [], ready: true, enabledInCloudroom: false });
    }
    db.setSmartHarnessPolicy({
      autoModelPlan: [{ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningEffort: "auto", enabled: true }],
    });
    const asked = await askedIn({ background: true });
    expect(asked).toContain("codex");
    expect(asked).toContain("acp-antigravity");
    expect(asked).not.toContain("claude-code");
    expect(await askedIn({ force: true })).toContain("claude-code");
  });

  it("that could not be read are asked for again soon when the owner's own models are on them", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const { db, askedIn } = lists(["codex", "claude-code"]);
    db.setSmartHarnessPolicy({
      autoModelPlan: [{ providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "auto", enabled: true }],
    });
    await askedIn({ background: true });
    vi.setSystemTime(1_000_000 + CATALOG_CACHE_TTL_MS + MIN);
    const again = await askedIn({ background: true });
    expect(again).toContain("codex");
    expect(again).not.toContain("claude-code");
  });
});
