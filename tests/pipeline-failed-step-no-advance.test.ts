// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  MAX_STEP_NO_OUTPUT_RETRIES,
  clearAutonomousContinuationState,
  dispatchTaskStep,
  handleThreadEvent,
  kickAutoSwarmQueue,
} from "../src/server/orchestrator";
import { START_RETRY_MINUTES } from "../src/server/task-start";

const TASK_TITLE = "Failed step regression";

/** Fake room: worker spawns are tracked by title; thread output and statuses are test-controlled. */
function setup() {
  const statuses = new Map<string, string>();
  const workerSpawns: string[] = [];
  const state = { output: "" };
  let seq = 0;
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: { list: vi.fn(async () => [{ id: "proj_a", name: "Alpha", kind: "standard" }]) },
      threads: {
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          seq += 1;
          const id = `thr_${seq}`;
          if (String(args.title ?? "").includes(TASK_TITLE)) workerSpawns.push(id);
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
        send: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async ({ threadId }: { threadId: string }) => {
          statuses.set(threadId, "idle");
          return { ok: true };
        }),
        update: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: state.output })),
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
  const task = db.createTask({ projectId: "proj_a", title: TASK_TITLE, assignedSeatId: "seat_builder" });
  const start = async () => {
    const t = await dispatchTaskStep(room, db, task.id, { stepIndex: 1 });
    expect(t.activeThreadId).toBe(workerSpawns[0]);
    expect(t.currentStepIndex).toBe(1);
    return t.activeThreadId!;
  };
  return { room, db, taskId: task.id, statuses, workerSpawns, state, start };
}

afterEach(() => {
  clearAutonomousContinuationState();
  vi.useRealTimers();
});

describe("a pipeline step that fails or produces nothing never advances (erxi5a)", () => {
  it("failed then idle on the same thread does not advance to the next step", async () => {
    const { room, db, taskId, statuses, workerSpawns, start } = setup();
    const thr = await start();
    statuses.set(thr, "error");
    await handleThreadEvent(room, db, "failed", thr, "Worker crashed: unexpected EOF in tool output");
    const spawnsAfterFailed = workerSpawns.length;
    await handleThreadEvent(room, db, "idle", thr);
    const t = db.getTask(taskId)!;
    expect(t.currentStepIndex).toBe(1);
    expect(t.stage).not.toBe("review");
    expect(workerSpawns.length).toBe(spawnsAfterFailed);
  });

  it("empty idle retries the same step up to the cap, then stops without advancing", async () => {
    const { room, db, taskId, statuses, workerSpawns, start } = setup();
    let thr = await start();
    for (let i = 1; i <= MAX_STEP_NO_OUTPUT_RETRIES; i++) {
      statuses.set(thr, "idle");
      await handleThreadEvent(room, db, "idle", thr);
      const t = db.getTask(taskId)!;
      expect(workerSpawns.length).toBe(1 + i);
      expect(t.currentStepIndex).toBe(1);
      expect(t.activeThreadId).toBe(workerSpawns[i]);
      thr = t.activeThreadId!;
    }
    statuses.set(thr, "idle");
    await handleThreadEvent(room, db, "idle", thr);
    const t = db.getTask(taskId)!;
    expect(workerSpawns.length).toBe(1 + MAX_STEP_NO_OUTPUT_RETRIES);
    expect(t.currentStepIndex).toBe(1);
    expect(t.stage).not.toBe("review");
    expect(t.lastError).toBe(`The agent stopped without any result each time. Times: ${1 + MAX_STEP_NO_OUTPUT_RETRIES}.`);
    const retries = db
      .getSnapshot()
      .activity.filter((a) => a.taskId === taskId && a.kind === "step_no_output_retry");
    expect(retries.length).toBe(MAX_STEP_NO_OUTPUT_RETRIES);
  });

  it("after a thread.start timeout the queue starts the same step exactly once more, after the first pause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { room, db, taskId, statuses, workerSpawns, start } = setup();
    const thr = await start();
    statuses.set(thr, "error");
    await handleThreadEvent(
      room,
      db,
      "failed",
      thr,
      "Command thread.start failed: JSON-RPC request timed out: turn/start",
    );
    // The trailing idle of the failed thread must not advance or respawn.
    await handleThreadEvent(room, db, "idle", thr);
    expect(workerSpawns.length).toBe(1);
    expect(db.getTask(taskId)!.currentStepIndex).toBe(1);

    const pause = START_RETRY_MINUTES[0] * 60_000;
    vi.setSystemTime(Date.now() + pause - 1000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([]);
    expect(workerSpawns.length).toBe(1);
    vi.setSystemTime(Date.now() + 1000);
    expect(await kickAutoSwarmQueue(room, db, "proj_a")).toEqual([taskId]);
    expect(workerSpawns.length).toBe(2);
    vi.setSystemTime(Date.now() + pause * 3);
    await kickAutoSwarmQueue(room, db, "proj_a");
    expect(workerSpawns.length).toBe(2);
    const t = db.getTask(taskId)!;
    expect(t.currentStepIndex).toBe(1);
    expect(t.activeThreadId).toBe(workerSpawns[1]);
  });
});
