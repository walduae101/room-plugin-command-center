// @vitest-environment node
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import { dispatchTaskStep } from "../src/server/orchestrator";
import { START_RETRY_MINUTES } from "../src/server/task-start";

/** Fake room whose thread statuses the test controls. */
function setup() {
  const statuses = new Map<string, string>();
  const spawned: string[] = [];
  const stopped: string[] = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  const hooks: { failSpawn?: boolean } = {};
  let seq = 0;
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: { list: vi.fn(async () => [{ id: "proj_a", name: "Alpha", kind: "standard" }]) },
      threads: {
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          if (hooks.failSpawn) throw new Error("thread.start timed out");
          seq += 1;
          const id = `thr_${seq}`;
          spawned.push(id);
          statuses.set(id, "starting");
          return makeThreadResponse({
            id,
            projectId: String(args.projectId),
            environmentId: `env_${seq}`,
            title: String(args.title ?? ""),
          });
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_a",
            archivedAt: null,
            deletedAt: null,
            status: statuses.get(threadId) ?? "idle",
          } as never),
        ),
        send: vi.fn(async (args: { threadId: string; input: Array<{ text: string }> }) => {
          sent.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
          return { ok: true };
        }),
        stop: vi.fn(async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          statuses.set(threadId, "idle");
          return { ok: true };
        }),
        update: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: "" })),
        experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        })),
      },
      environments: { diffFiles: vi.fn(async () => ({ files: [] })) },
    },
  } as never;
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_a", name: "Alpha", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "autopilot_gated" });
  const task = db.createTask({ projectId: "proj_a", title: "Idempotent step", assignedSeatId: "seat_builder" });
  const start = async () => {
    const t = await dispatchTaskStep(room, db, task.id, { stepIndex: 1 });
    expect(t.activeThreadId).toBe("thr_1");
    return t.activeThreadId!;
  };
  return { room, db, taskId: task.id, statuses, spawned, stopped, sent, hooks, start };
}

describe("dispatchTaskStep never doubles a live thread of the same step", () => {
  it("(a) feedback redispatch with a live thread spawns 0 and steers the live thread", async () => {
    const { room, db, taskId, statuses, spawned, stopped, sent, start } = setup();
    const live = await start();
    statuses.set(live, "active");
    const t = await dispatchTaskStep(room, db, taskId, {
      force: true,
      feedback: "[AUTONOMOUS SELF-HEAL 1/4] fix the failing test",
    });
    expect(spawned).toEqual(["thr_1"]);
    expect(stopped).toEqual([]);
    expect(sent).toEqual([{ threadId: live, text: "[AUTONOMOUS SELF-HEAL 1/4] fix the failing test" }]);
    expect(t.activeThreadId).toBe(live);
  });

  it("(b) a thread still starting plus a watchdog/force redispatch spawns 0", async () => {
    const { room, db, taskId, spawned, stopped, start } = setup();
    const live = await start(); // fake spawn leaves it in "starting"
    await dispatchTaskStep(room, db, taskId, {
      force: true,
      feedback: "Watchdog recovery: previous worker became inactive before finishing.",
    });
    await dispatchTaskStep(room, db, taskId); // automatic queue kick, no feedback
    expect(spawned).toEqual([live]);
    expect(stopped).toEqual([]);
    expect(db.getTask(taskId)?.activeThreadId).toBe(live);
  });

  it("(c) a dead thread plus redispatch spawns exactly 1", async () => {
    const { room, db, taskId, statuses, spawned, sent, start } = setup();
    const old = await start();
    statuses.set(old, "error");
    const t = await dispatchTaskStep(room, db, taskId, {
      force: true,
      feedback: "Watchdog recovery: previous worker became inactive before finishing.",
    });
    expect(spawned).toEqual([old, "thr_2"]);
    expect(sent).toEqual([]);
    expect(t.activeThreadId).toBe("thr_2");
  });

  it("(d) explicit owner dispatch still spawns and stops the superseded live thread", async () => {
    const { room, db, taskId, statuses, spawned, stopped, start } = setup();
    const old = await start();
    statuses.set(old, "active");
    const t = await dispatchTaskStep(room, db, taskId, { stepIndex: 1, force: true });
    expect(stopped).toContain(old);
    expect(spawned).toEqual([old, "thr_2"]);
    expect(t.activeThreadId).toBe("thr_2");
  });

  it("provider replacement (supersedeLive) stops the live thread before spawning its successor", async () => {
    const { room, db, taskId, statuses, spawned, stopped, start } = setup();
    const old = await start();
    statuses.set(old, "active");
    await dispatchTaskStep(room, db, taskId, {
      force: true,
      supersedeLive: true,
      feedback: "[UNIFIED MODEL CONTROLLER] provider became unavailable",
    });
    expect(stopped).toEqual([old]);
    expect(spawned).toEqual([old, "thr_2"]);
  });

  it("automatic redispatch during the pause after a failed spawn spawns 0; explicit owner dispatch still can", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { room, db, taskId, spawned, hooks } = setup();
      hooks.failSpawn = true;
      await expect(dispatchTaskStep(room, db, taskId, { stepIndex: 1 })).rejects.toThrow();
      hooks.failSpawn = false;
      await dispatchTaskStep(room, db, taskId, { force: true, feedback: "[AUTO-FAILOVER 1/3] retry" });
      await dispatchTaskStep(room, db, taskId, { stepIndex: 1 });
      expect(spawned).toEqual([]);
      vi.setSystemTime(Date.now() + START_RETRY_MINUTES[0] * 60_000 + 1000);
      await dispatchTaskStep(room, db, taskId, { stepIndex: 1 });
      expect(spawned).toEqual(["thr_1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explicit owner dispatch is not held by the failed-spawn cooldown", async () => {
    const { room, db, taskId, spawned, hooks } = setup();
    hooks.failSpawn = true;
    await expect(dispatchTaskStep(room, db, taskId, { stepIndex: 1 })).rejects.toThrow();
    hooks.failSpawn = false;
    await dispatchTaskStep(room, db, taskId, { stepIndex: 1, force: true });
    expect(spawned).toEqual(["thr_1"]);
  });
});
