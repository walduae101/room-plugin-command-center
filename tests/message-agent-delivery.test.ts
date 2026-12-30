import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import { SEAT_AGENT_TOOLS_FINGERPRINT } from "../src/server/orchestrator";
import { clearTeamOrchestratorState, sendInterAgentMessage } from "../src/server/team-orchestrator";

function createMockRoom(archived: Set<string> = new Set()) {
  const sent: Array<{ threadId: string }> = [];
  let seq = 0;
  const spawn = vi.fn(async (args: Record<string, unknown>) => {
    seq += 1;
    return makeThreadResponse({
      id: `thr_new_${seq}`,
      projectId: String(args.projectId ?? "proj_a"),
      environmentId: `env_${seq}`,
      title: String(args.title ?? ""),
    });
  });
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: { list: vi.fn(async () => [{ id: "proj_a", name: "Meridian", kind: "standard" }]) },
      threads: {
        spawn,
        send: vi.fn(async (args: { threadId: string }) => {
          sent.push(args);
          return { ok: true };
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_a",
            archivedAt: archived.has(threadId) ? 1 : null,
            deletedAt: null,
            status: "running",
          } as never),
        ),
        stop: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: "" })),
      },
    },
  };
  return { room: room as never, sent, spawn };
}

function setup() {
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  db.syncProjects([{ id: "proj_a", name: "Meridian", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous", status: "active" });
  return { sqlite, db };
}

function startTask(db: ExecutiveCenterDb, threadId: string) {
  const task = db.createTask({ projectId: "proj_a", title: "Swarm task", assignedSeatId: "seat_builder" });
  db.updateTask(task.id, { stage: "doing", activeThreadId: threadId } as never, "owner");
  return task;
}

describe("hq_message_agent delivery target (jzs7z8)", () => {
  afterEach(() => clearTeamOrchestratorState());

  it("delivers to the seat's live active-task thread instead of spawning a seat thread", async () => {
    const { sqlite, db } = setup();
    startTask(db, "thr_newer_step");
    const { room, sent, spawn } = createMockRoom();

    const res = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_qa",
      toSeatId: "seat_builder",
      body: "GM check-in",
    });

    expect(res.ok).toBe(true);
    expect(res.deliveredThreadIds).toEqual(["thr_newer_step"]);
    expect(sent.map((s) => s.threadId)).toEqual(["thr_newer_step"]);
    expect(spawn).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("reuses an existing seat thread even when its tools fingerprint is stale (no rotation)", async () => {
    const { sqlite, db } = setup();
    db.setAgentSeatThread("seat_builder", "proj_a", "thr_seat_builder", "stale-fp");
    const { room, sent, spawn } = createMockRoom();

    const res = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_qa",
      toSeatId: "seat_builder",
      body: "Hello",
    });

    expect(res.deliveredThreadIds).toEqual(["thr_seat_builder"]);
    expect(sent.map((s) => s.threadId)).toEqual(["thr_seat_builder"]);
    expect(spawn).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("broadcast also prefers the live active-task thread", async () => {
    const { sqlite, db } = setup();
    startTask(db, "thr_task_live");
    db.setAgentSeatThread("seat_builder", "proj_a", "thr_seat_builder", SEAT_AGENT_TOOLS_FINGERPRINT);
    const { room, sent } = createMockRoom();

    await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_qa",
      body: "Team update",
    });

    const ids = sent.map((s) => s.threadId);
    expect(ids).toContain("thr_task_live");
    expect(ids).not.toContain("thr_seat_builder");
    sqlite.close();
  });

  it("skips an archived task thread and falls back to the live seat thread", async () => {
    const { sqlite, db } = setup();
    startTask(db, "thr_task_archived");
    db.setAgentSeatThread("seat_builder", "proj_a", "thr_seat_builder", SEAT_AGENT_TOOLS_FINGERPRINT);
    const { room, sent, spawn } = createMockRoom(new Set(["thr_task_archived"]));

    const res = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_qa",
      toSeatId: "seat_builder",
      body: "Fallback",
    });

    expect(res.deliveredThreadIds).toEqual(["thr_seat_builder"]);
    expect(sent.map((s) => s.threadId)).toEqual(["thr_seat_builder"]);
    expect(spawn).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("spawns a seat thread only when the seat has no live thread at all", async () => {
    const { sqlite, db } = setup();
    const { room, sent, spawn } = createMockRoom();

    const res = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_qa",
      toSeatId: "seat_builder",
      body: "First contact",
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(res.deliveredThreadIds).toHaveLength(1);
    expect(sent).toHaveLength(1);
    sqlite.close();
  });

  it("a manager opens no session of an agent for a question that belongs to no open task", async () => {
    const { sqlite, db } = setup();
    const { room, sent, spawn } = createMockRoom();
    const ask = (toSeatId: string, taskId: string | null) =>
      sendInterAgentMessage(room, db, {
        projectId: "proj_a",
        fromSeatId: "seat_gm",
        toSeatId,
        taskId,
        body: "Read this file and tell me what you see",
      });

    expect(await ask("seat_qa", null)).toMatchObject({ ok: false, reason: expect.stringMatching(/^NO_OPEN_TASK/) });
    const finished = db.createTask({ projectId: "proj_a", title: "Finished", assignedSeatId: "seat_builder" });
    db.updateTask(finished.id, { stage: "done" }, "owner");
    expect(await ask("seat_builder", finished.id)).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(db.listAgentMessages({ projectId: "proj_a" })).toEqual([]);

    const task = startTask(db, "thr_task_live");
    expect(await ask("seat_architect", task.id)).toMatchObject({ ok: true });
    expect(await ask("seat_reviewer", task.id)).toMatchObject({ ok: true });
    expect(await ask("seat_architect", task.id)).toMatchObject({ ok: true });
    expect(await ask("seat_qa", task.id)).toMatchObject({ ok: false, reason: expect.stringMatching(/^ENOUGH_ADVICE: 2/) });
    // The one who does the work always hears its manager, and agents still talk with each other.
    expect(await ask("seat_builder", task.id)).toMatchObject({ ok: true, deliveredThreadIds: ["thr_task_live"] });
    const peer = { projectId: "proj_a", fromSeatId: "seat_qa", toSeatId: "seat_architect", body: "Which port?" };
    expect(await sendInterAgentMessage(room, db, peer)).toMatchObject({ ok: true });
    sqlite.close();
  });
});
