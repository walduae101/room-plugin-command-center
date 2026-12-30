import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { MachineLimiter } from "../src/server/machine-limit";
import { endRestingSessions } from "../src/server/resting-agents";
import type { ThreadEntry } from "../src/server/thread-overview";

const NOW = 1_800_000_000_000;
const quiet = {
  activeBackgroundAgentCount: 0,
  activeBackgroundCommandCount: 0,
  activeGoalCount: 0,
  activePlanModeCount: 0,
  activeWorkflowCount: 0,
};

/** A chat of ours whose agent answered so many minutes ago. */
function chat(id: string, minutes: number, more: Record<string, unknown> = {}): ThreadEntry {
  const at = NOW - minutes * 60_000;
  return {
    id,
    status: "idle",
    runtime: { displayStatus: "idle", hostReconnectGraceExpiresAt: null },
    queuedWork: "none",
    hasPendingInteraction: false,
    executionTarget: "local",
    activity: quiet,
    originPluginId: "executive-center",
    lastActivityAt: at,
    updatedAt: at,
    ...more,
  } as unknown as ThreadEntry;
}

const open: MachineLimiter[] = [];
afterEach(() => {
  for (const limiter of open.splice(0)) limiter.dispose();
});

/** The agents use this much of the computer's memory; the owner allows them half of it unless he chose otherwise. */
async function agentsUse(memoryPercent: number, allowed = 50): Promise<void> {
  const limiter = new MachineLimiter({
    readPercent: () => allowed,
    log: { info: () => undefined, warn: () => undefined },
    supported: true,
    isAlive: () => true,
    look: async () => ({ hosts: [500], programs: 500, changed: 0, failed: 0, processorPercent: 20, memoryPercent }),
  });
  open.push(limiter);
  await limiter.check();
}

function setup(entries: ThreadEntry[]) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  const chats = new Map(entries.map((entry) => [entry.id, entry]));
  const now = new Map(chats);
  const get = vi.fn(async ({ threadId }: { threadId: string }) => now.get(threadId));
  const stop = vi.fn(async (_: { threadId: string }) => ({ ok: true }));
  const room = { pluginId: "executive-center", sdk: { threads: { get, stop } } } as unknown as RoomPluginApi;
  return { db, chats, now, stop, room, stopped: () => stop.mock.calls.map(([call]) => call.threadId) };
}

describe("agents that rest", () => {
  it("give their memory back a few at a time, those that rest longest first, once agents use half of their share", async () => {
    const { db, chats, room, stopped } = setup([6, 9, 7, 20, 12, 8].map((minutes) => chat(`m${minutes}`, minutes)));
    await agentsUse(24);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual([]);

    await agentsUse(25);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual(["m20", "m12", "m9", "m8"]);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped().slice(4)).toEqual(["m7", "m6"]);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toHaveLength(6);
  });

  it("end again after the next answer, not while they are still fresh or already ended by Cloudroom", async () => {
    const { db, chats, now, room, stopped } = setup([chat("fresh", 4), chat("long", 33), chat("seat", 10)]);
    await agentsUse(40);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual(["seat"]);
    const later = NOW + 20 * 60_000;
    const again = chat("seat", -12);
    chats.set("seat", again);
    now.set("seat", again);
    await endRestingSessions(room, db, chats, later);
    expect(stopped()).toEqual(["seat", "fresh", "seat"]);
  });

  it("keep their session while something is still going on in it, and when it is not ours", async () => {
    const { db, chats, room, stopped } = setup([
      chat("working", 10, { status: "active", runtime: { displayStatus: "active" } }),
      chat("failed", 10, { status: "error" }),
      chat("command", 10, { activity: { ...quiet, activeBackgroundCommandCount: 1 } }),
      chat("queued", 10, { queuedWork: "waiting" }),
      chat("asks", 10, { hasPendingInteraction: true }),
      chat("cloud", 10, { executionTarget: "cloud" }),
      chat("owner", 10, { originPluginId: null }),
      chat("other", 10, { originPluginId: "another-plugin" }),
      chat("gm", 10),
      chat("ops", 10),
      chat("taken-over", 10),
    ]);
    db.setGmThreadId("gm");
    db.setExecutiveOpsThreadId("ops");
    db.syncProjects([{ id: "proj_alpha", name: "Alpha" }]);
    const task = db.createTask({ projectId: "proj_alpha", title: "Sign in", ownerKind: "agent" });
    db.createTakeoverSession({
      projectId: "proj_alpha",
      taskId: task.id,
      threadId: "taken-over",
      kind: "browser_auth",
      summary: "Sign in with your account",
    });
    await agentsUse(45);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual([]);
  });

  it("are left alone when a message came in since the list was read", async () => {
    const { db, chats, now, room, stopped } = setup([chat("a", 10), chat("b", 9)]);
    now.set("a", chat("a", 0, { status: "active" }));
    now.set("b", chat("b", 0));
    await agentsUse(45);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual([]);
  });

  it("are left alone when the owner allows agents the whole computer", async () => {
    const { db, chats, room, stopped } = setup([chat("a", 10)]);
    await agentsUse(80, 100);
    await endRestingSessions(room, db, chats, NOW);
    expect(stopped()).toEqual([]);
  });
});
