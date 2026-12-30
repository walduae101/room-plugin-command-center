// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { applyBoardChanges, fillLeftOut, isOlderBoard, openBoard } from "../src/shared/live-board";
import { boardChangesSchema, boardSnapshotSchema, type BoardSnapshot } from "../src/shared/model";
import { ExecutiveCenterDb } from "../src/server/db";
import { extractAndRecordThreadTokenUsage } from "../src/server/cost-governor";
import { buildLiveSnapshot, readBoardChanges } from "../src/server/live-board";
import { clearPublishSnapshotThrottle, publishSnapshot } from "../src/server/orchestrator";

function makeDb(file = ":memory:") {
  const raw = new Database(file);
  const db = new ExecutiveCenterDb(raw);
  db.syncProjects([{ id: "proj_a", name: "Alpha", kind: "standard" }]);
  return { raw, db };
}

/** Counts how often the board is read from the database again. */
function countBoardReads(raw: Database.Database): () => number {
  let reads = 0;
  const prepare = raw.prepare.bind(raw);
  vi.spyOn(raw, "prepare").mockImplementation(((sql: string) => {
    if (/FROM tasks ORDER BY priority/.test(sql)) reads += 1;
    return prepare(sql);
  }) as never);
  return () => reads;
}

const folders: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-perf-"));
  folders.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearPublishSnapshotThrottle();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("the board is read again only when something was written", () => {
  it("reuses the last board and still gives every caller a newer time", () => {
    const { raw, db } = makeDb();
    db.createTask({ projectId: "proj_a", title: "Build the login", ownerKind: "agent" });
    const reads = countBoardReads(raw);
    const boards = [db.getSnapshot(), db.getSnapshot(), db.getSnapshot()];
    expect(reads()).toBe(1);
    expect(boards[1]!.updatedAt).toBeGreaterThan(boards[0]!.updatedAt);
    expect(boards[2]!.updatedAt).toBeGreaterThan(boards[1]!.updatedAt);
    expect(boards[2]!.tasks).toEqual(boards[0]!.tasks);
  });

  it("shows a write at once, whoever made it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-perf-"));
    const { raw, db } = makeDb(path.join(dir, "data.db"));
    const task = db.createTask({ projectId: "proj_a", title: "First title", ownerKind: "agent" });
    const titleOnBoard = () => db.getSnapshot().tasks.find((t) => t.id === task.id)!.title;
    expect(titleOnBoard()).toBe("First title");
    db.updateTask(task.id, { title: "Second title" }, "owner");
    expect(titleOnBoard()).toBe("Second title");
    raw.prepare("UPDATE tasks SET title = 'Third title' WHERE id = ?").run(task.id);
    expect(titleOnBoard()).toBe("Third title");
    const other = new Database(path.join(dir, "data.db"));
    other.prepare("UPDATE tasks SET title = 'Fourth title' WHERE id = ?").run(task.id);
    other.close();
    expect(titleOnBoard()).toBe("Fourth title");
    raw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("keeps nothing of a transaction that was taken back", () => {
    const { raw, db } = makeDb();
    const task = db.createTask({ projectId: "proj_a", title: "Real title", ownerKind: "agent" });
    expect(() =>
      raw.transaction(() => {
        raw.prepare("UPDATE tasks SET title = 'Never saved' WHERE id = ?").run(task.id);
        expect(db.getSnapshot().tasks[0]!.title).toBe("Never saved");
        throw new Error("taken back");
      })(),
    ).toThrow("taken back");
    expect(db.getSnapshot().tasks[0]!.title).toBe("Real title");
  });

  it("gives a caller that changes a project row its own copy", () => {
    const { db } = makeDb();
    const mine = db.getSnapshot().projects.find((p) => p.projectId === "proj_a")!;
    mine.status = "paused";
    expect(db.getSnapshot().projects.find((p) => p.projectId === "proj_a")!.status).toBe("active");
  });

  it("does not show numbers that belong to the clock for longer than a minute", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 28, 12, 0, 0));
    const { raw, db } = makeDb();
    const reads = countBoardReads(raw);
    db.getSnapshot();
    vi.setSystemTime(new Date(2026, 11, 28, 12, 0, 59));
    db.getSnapshot();
    expect(reads()).toBe(1);
    vi.setSystemTime(new Date(2026, 11, 28, 12, 1, 1));
    db.getSnapshot();
    expect(reads()).toBe(2);
    vi.setSystemTime(new Date(2026, 11, 28, 23, 59, 50));
    db.getSnapshot();
    vi.setSystemTime(new Date(2026, 11, 29, 0, 0, 5));
    db.getSnapshot();
    expect(reads()).toBe(4);
  });

  it("keeps the rows that did not change and leaves out long texts nobody reads from the board", () => {
    const { db } = makeDb();
    const calm = db.createTask({ projectId: "proj_a", title: "Calm", ownerKind: "agent" });
    const busy = db.createTask({ projectId: "proj_a", title: "Busy", ownerKind: "agent" });
    db.addEvidence({ taskId: calm.id, kind: "report", summary: "Report", details: "D".repeat(5000) });
    const row = (id: string) => db.getSnapshot().tasks.find((t) => t.id === id)!;
    const calmBefore = row(calm.id);
    const busyBefore = row(busy.id);
    db.updateTask(busy.id, { title: "Busier" }, "owner");
    expect(row(calm.id)).toBe(calmBefore);
    expect(row(busy.id)).not.toBe(busyBefore);
    expect(row(busy.id).title).toBe("Busier");
    db.setTaskDependencies(calm.id, [busy.id]);
    expect(row(calm.id).dependsOn).toEqual([busy.id]);
    expect(db.getSnapshot().evidence[0]!.details).toBe("");
    expect(db.listEvidenceForTask(calm.id)[0]!.details).toHaveLength(5000);
  });

  it("reads the tasks of a project once, and again after every write", () => {
    const { raw, db } = makeDb();
    const [first, second] = ["First", "Second"].map((title) => db.createTask({ projectId: "proj_a", title, ownerKind: "agent" }));
    const prepare = vi.spyOn(raw, "prepare");
    const reads = () => prepare.mock.calls.filter(([sql]) => /^SELECT \* FROM tasks WHERE project_id = \?/.test(String(sql))).length;
    const tasks = () => new Map(db.listProjectTasks("proj_a").map((t) => [t.id, t]));
    const before = tasks();
    // A caller may sort or shorten the list it gets.
    db.listProjectTasks("proj_a").length = 0;
    expect(db.listProjectTasks("proj_other")).toEqual([]);
    expect(tasks()).toEqual(before);
    expect(reads()).toBe(2);

    db.updateTask(first!.id, { title: "First, longer", description: "Whole" }, "owner");
    db.setTaskDependencies(second!.id, [first!.id]);
    expect(tasks().get(first!.id)).toMatchObject({ title: "First, longer", description: "Whole" });
    expect(tasks().get(second!.id)!.dependsOn).toEqual([first!.id]);

    // What is taken back was never there.
    expect(() => raw.transaction(() => {
      db.updateTask(first!.id, { title: "Never" }, "owner");
      expect(tasks().get(first!.id)!.title).toBe("Never");
      throw new Error("back");
    })()).toThrow("back");
    expect(tasks().get(first!.id)!.title).toBe("First, longer");
  });

  it("does not carry the descriptions and hand-offs of finished work around", () => {
    const { db } = makeDb();
    const task = db.createTask({
      projectId: "proj_a",
      title: "Ship it",
      description: "A long description",
      ownerKind: "agent",
    });
    expect(db.getSnapshot().tasks[0]!.description).toBe("A long description");
    db.updateTask(task.id, { stage: "done" }, "owner");
    expect(db.getSnapshot().tasks[0]!.description).toBe("");
    expect(db.getTask(task.id)!.description).toBe("A long description");
  });
});

const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const words = (n: number, seed: string) =>
  Array.from({ length: n }, (_, i) => `${seed}${(i * 7919) % 97} report`).join(" ");

/** As many tasks as the owner's board has after two weeks, with texts as long as agents write them. */
function fillLikeTheOwnersBoard(db: ExecutiveCenterDb, raw: Database.Database, tasks = 200) {
  db.syncProjects(
    Array.from({ length: 16 }, (_, i) => ({ id: `proj_${i}`, name: `Project ${i}`, kind: "standard" })),
  );
  const packet = {
    stepName: "Implement", stepIndex: 1, targetFiles: ["src/a.ts"], changedFiles: ["src/a.ts"],
    acceptanceCriteria: [words(20, "c")], verifyCommands: ["npm test"], commandsRun: ["npm test"],
    criteriaResults: [], openRisks: [], summary: words(60, "h"), createdAt: 1,
  };
  const receipt = {
    capturedAt: 1, changedFiles: ["src/a.ts"], harnessPassed: true, harnessSummary: "1 of 1",
    commands: [
      ...Array.from({ length: 24 }, (_, i) => ({ command: words(34, `r${i}`), exitCode: 0, durationMs: 5, source: "thread" as const })),
      { command: "npm test", exitCode: 0, durationMs: 5, source: "harness" as const },
    ],
  };
  const picture = (i: number, k: number) => ({
    id: `att_${i}_${k}`, kind: "image" as const, label: `Picture ${k}`, path: `C:/projects/one/shots/${i}/${k}.png`,
    url: null, mimeType: "image/png", sizeBytes: 9000, caption: words(12, "p"),
  });
  for (let i = 0; i < tasks; i += 1) {
    const task = db.createTask({
      projectId: `proj_${i % 16}`,
      title: `Task ${i} ${words(4, "t")}`,
      targetOutcome: words(30, "o"),
      description: words(150, "d"),
      ownerKind: i % 40 === 0 ? "human" : "agent",
    });
    db.updateTask(task.id, { stage: i < 130 ? "done" : i < 160 ? "blocked" : i < 170 ? "review" : "doing", lastExecutionReceipt: receipt }, "owner");
    raw
      .prepare("UPDATE tasks SET handoff_packets_json = ?, created_at = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify([packet, packet, packet]), 1000 + i, 2000 + i, task.id);
    for (let k = 0; k < 2; k += 1) {
      db.createSubtask({ taskId: task.id, title: `Step ${k} ${words(8, "s")}` });
      db.addEvidence({
        taskId: task.id, kind: "report", summary: words(30, "e"), details: words(300, "x"),
        highlights: [words(20, "g"), words(20, "g")], caveats: [words(20, "v")],
        attachments: [picture(i, k), picture(i, k + 2)],
      });
    }
  }
  for (let i = 0; i < 200; i += 1) {
    db.recordProjectLesson({
      projectId: `proj_${i % 16}`, triggerKind: "manual",
      antiPattern: words(25, `a${i}`), fixPattern: words(25, `f${i}`),
    });
  }
}

function signals(room: { realtime: unknown }) {
  const publish = vi.fn();
  room.realtime = { publish };
  return publish;
}

describe("windows get a small notice and only what changed", () => {
  it("sends less than a kilobyte for a change on a board of 200 tasks, and builds nothing for it", () => {
    vi.useFakeTimers();
    const { raw, db } = makeDb();
    fillLikeTheOwnersBoard(db, raw);
    const room = {} as { realtime: unknown };
    const publish = signals(room);
    publishSnapshot(room as never, db).updatedAt;
    vi.advanceTimersByTime(1000);
    const reads = countBoardReads(raw);
    for (let i = 0; i < 10; i += 1) {
      db.logActivity({ projectId: "proj_1", taskId: null, actorSeatId: null, kind: "note", summary: `Note ${i}` });
      publishSnapshot(room as never, db);
    }
    vi.advanceTimersByTime(1000);
    expect(reads()).toBeLessThanOrEqual(2);
    expect(publish.mock.calls.length).toBeLessThanOrEqual(3);
    for (const [channel, payload] of publish.mock.calls) {
      expect(channel).toBe("state-changed");
      expect(wireBytes(payload)).toBeLessThan(1000);
    }
  });

  it("keeps the first load below 1.2 MB and the answer to a click below 400 KB", () => {
    const { raw, db } = makeDb();
    fillLikeTheOwnersBoard(db, raw);
    const full = buildLiveSnapshot(db, { lite: false });
    expect(wireBytes(full)).toBeLessThan(1_200_000);
    const click = publishSnapshot({ realtime: { publish: vi.fn() } } as never, db);
    expect(wireBytes(click)).toBeLessThan(400_000);
    expect(click.leftOut!.length).toBeGreaterThan(0);
    // Every task is still counted, and an open one keeps all its rows.
    expect(openBoard(full).tasks).toHaveLength(200);
    expect(openBoard(full).tasks.filter((t) => t.stage === "done")).toHaveLength(130);
    expect(openBoard(fillLeftOut(full, click)).tasks).toHaveLength(200);
  });

  it("answers in the shape of the contract, with no empty field the host would refuse", () => {
    const { raw, db } = makeDb();
    fillLikeTheOwnersBoard(db, raw, 60);
    const click = publishSnapshot({ realtime: { publish: vi.fn() } } as never, db);
    for (const board of [buildLiveSnapshot(db, { lite: false }), click]) {
      expect(boardSnapshotSchema.safeParse(board).error?.issues ?? []).toEqual([]);
      expect(Object.entries(board).filter(([, value]) => value === undefined)).toEqual([]);
    }
    expect({ ...click }.tasks).toBe(click.tasks);
    expect(JSON.parse(JSON.stringify(click)).tasks).toEqual(click.tasks);
  });

  it("sends only the changed rows, and the window ends up with the same board", () => {
    const { raw, db } = makeDb();
    fillLikeTheOwnersBoard(db, raw);
    const first = buildLiveSnapshot(db, { lite: false });
    const task = first.tasks.find((t) => t.stage === "review")!;
    db.updateTask(task.id, { stage: "done" }, "owner");
    const fresh = db.createTask({ projectId: "proj_3", title: "Brand new", ownerKind: "agent" });
    db.deleteTask(first.tasks.find((t) => t.stage === "blocked")!.id);
    const changes = readBoardChanges(db, first.version!);
    expect(boardChangesSchema.safeParse(changes).error?.issues ?? []).toEqual([]);
    expect(changes.board.tasks!.map((t) => t.id).sort()).toEqual([task.id, fresh.id].sort());
    expect(wireBytes(changes)).toBeLessThan(60_000);
    const merged = applyBoardChanges(first, changes)!;
    const now = buildLiveSnapshot(db, { lite: false });
    expect({ ...merged, updatedAt: 0 }).toEqual({ ...now, updatedAt: 0 });
    // Nothing more to say.
    expect(readBoardChanges(db, changes.version).sections).toEqual([]);
  });

  it("sends everything to a window of an earlier start of the plugin", () => {
    const { db } = makeDb();
    db.createTask({ projectId: "proj_a", title: "One", ownerKind: "agent" });
    const now = buildLiveSnapshot(db, { lite: false });
    for (const since of [null, "someone.3", `${now.version!.split(".")[0]}.999`]) {
      const changes = readBoardChanges(db, since);
      expect(changes.order).toEqual({});
      expect(changes.board.tasks).toEqual(now.tasks);
      expect(changes.board.projects).toEqual(now.projects);
    }
  });

  it("notices when it does not know a row, and orders boards by time within one start only", () => {
    const { db } = makeDb();
    db.createTask({ projectId: "proj_a", title: "One", ownerKind: "agent" });
    const first = buildLiveSnapshot(db, { lite: false });
    db.createTask({ projectId: "proj_a", title: "Two", ownerKind: "agent" });
    const changes = readBoardChanges(db, first.version!);
    expect(applyBoardChanges({ ...first, tasks: [] }, changes)).toBeNull();
    const second = buildLiveSnapshot(db, { lite: false });
    expect(isOlderBoard(first, second)).toBe(true);
    expect(isOlderBoard(second, first)).toBe(false);
    expect(isOlderBoard({ ...first, version: "restart.1" }, second)).toBe(false);
  });

  it("never loses an open question or the proof of open work behind many newer rows", () => {
    const { raw, db } = makeDb();
    const waiting = db.createTask({ projectId: "proj_a", title: "Waits for the owner", ownerKind: "agent" });
    db.updateTask(waiting.id, { stage: "review" }, "owner");
    db.addEvidence({ taskId: waiting.id, kind: "report", summary: "The proof" });
    const open = db.createEscalation({
      projectId: "proj_a", taskId: waiting.id, level: "human", obstacleSummary: "Which account?",
    });
    raw.prepare("UPDATE escalations SET updated_at = 1 WHERE id = ?").run(open.id);
    raw.prepare("UPDATE evidence_items SET created_at = 1").run();
    const done = db.createTask({ projectId: "proj_a", title: "Finished", ownerKind: "agent" });
    db.updateTask(done.id, { stage: "done" }, "owner");
    const settle = raw.prepare(
      `INSERT INTO escalations (id, project_id, task_id, level, obstacle_summary, level_entered_at, created_at, updated_at)
       SELECT ?, project_id, ?, 'resolved', obstacle_summary, 5, 5, 5 FROM escalations WHERE id = ?`,
    );
    for (let i = 0; i < 90; i += 1) settle.run(`esc_old_${i}`, done.id, open.id);
    for (let i = 0; i < 410; i += 1) db.addEvidence({ taskId: done.id, kind: "report", summary: `Later ${i}` });
    const board = buildLiveSnapshot(db, { lite: false });
    expect(board.escalations.find((e) => e.id === open.id)?.level).toBe("human");
    expect(board.evidence.map((e) => e.summary)).toContain("The proof");
  });
});

describe("the board over RPC", () => {
  it("answers the changes and is open to other plugins like the board itself", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: tempDir(),
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () => [
            { id: "proj_a", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
      } as never,
    });
    await plugin(bb);
    const rpc = harness.behavior.callRpc;
    const { snapshot } = (await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot };
    await rpc("setLocale", { locale: "ar" });
    const changes = (await rpc("getBoardChanges", { since: snapshot.version! })) as {
      sections: string[];
      board: BoardSnapshot;
    };
    // What this computer can do is looked up after the start, so it may arrive with the same answer.
    expect(changes.sections.filter((s) => s !== "capabilities")).toEqual(["locale"]);
    expect(changes.board.locale).toBe("ar");
    await harness.lifecycle.dispose();
  });
});

describe("the use of tokens", () => {
  /** A moment on the owner's clock. */
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
  const use = (db: ExecutiveCenterDb, total: number, cached: number, updatedAt: number, more = {}) =>
    db.upsertThreadTokenUsage({
      projectId: "proj_a", threadId: "thr_a", modelKey: "codex", inputTokens: total, cachedTokens: cached,
      totalTokens: total, updatedAt, ...more,
    });

  it("counts what is new and keeps the rest as information", () => {
    const { db } = makeDb();
    db.updateProjectProfile({
      projectId: "proj_a",
      budgetPolicy: { dailyTokenLimit: 100_000, softAlertPct: 80, hardPauseOnCap: true },
    });
    use(db, 1_000_000, 970_000, at(28, 10));
    use(db, 3_000_000, 2_950_000, at(28, 11));
    for (const cost of [db.getCostSummary("proj_a", at(28, 12)), db.getCostSummaryByProject(at(28, 12)).proj_a!]) {
      expect(cost).toMatchObject({
        todayTokens: 50_000, totalTokens: 50_000, allTokens: 3_000_000, estimatedCredits: 0.5, budgetUsedPct: 50,
      });
      expect(cost.byModel).toEqual([{ modelKey: "codex", totalTokens: 50_000, estimatedCredits: 0.5 }]);
    }
  });

  it("starts a day at midnight of the owner's clock", () => {
    const { db } = makeDb();
    use(db, 1_000, 0, at(27, 23, 59));
    use(db, 3_000, 0, at(28, 1));
    use(db, 6_000, 0, at(28, 5));
    use(db, 10_000, 0, at(28, 23, 59));
    expect(db.getCostSummary("proj_a", at(27, 12)).todayTokens).toBe(1_000);
    expect(db.getCostSummary("proj_a", at(28, 3)).todayTokens).toBe(9_000);
    expect(db.getCostSummaryByProject(at(28, 20)).proj_a!.todayTokens).toBe(9_000);
    expect(db.getCostSummary("proj_a", at(29, 0)).todayTokens).toBe(0);
  });

  it("does not add the past of an older chat to today, only what it uses from now on", () => {
    const { db } = makeDb();
    use(db, 800_000, 0, at(28, 10), { startedAt: at(20, 9) });
    expect(db.getCostSummary("proj_a", at(28, 10))).toMatchObject({ todayTokens: 0, totalTokens: 800_000 });
    use(db, 810_000, 0, at(28, 11), { startedAt: at(20, 9) });
    expect(db.getCostSummary("proj_a", at(28, 11))).toMatchObject({ todayTokens: 10_000, totalTokens: 810_000 });
  });

  it("goes on counting when a model starts its counter again", () => {
    const { db } = makeDb();
    use(db, 500_000, 100_000, at(28, 10));
    use(db, 20_000, 5_000, at(28, 11));
    use(db, 30_000, 5_000, at(28, 12));
    expect(db.getCostSummary("proj_a", at(28, 12))).toMatchObject({
      todayTokens: 425_000, totalTokens: 425_000, allTokens: 530_000,
    });
  });

  it("counts a report once when two reads of the chat arrive in the wrong order", () => {
    const { db } = makeDb();
    use(db, 50_000, 0, at(28, 10), { reportSeq: 12 });
    use(db, 40_000, 0, at(28, 10), { reportSeq: 9 });
    use(db, 50_000, 0, at(28, 10), { reportSeq: 12 });
    expect(db.getCostSummary("proj_a", at(28, 10)).todayTokens).toBe(50_000);
  });

  it("reads from a chat what is new, also what the model writes to its cache, and when the chat began", async () => {
    const { db } = makeDb();
    const task = db.createTask({ projectId: "proj_a", title: "Build", ownerKind: "agent" });
    const report = (seq: number, createdAt: number, cacheRead: number, cacheWrite: number) => ({
      seq, createdAt, type: "thread/tokenUsage/updated",
      data: {
        tokenUsage: {
          total: {
            totalTokens: 1_000 + cacheRead + cacheWrite, inputTokens: 600, outputTokens: 400, reasoningOutputTokens: 0,
            cachedInputTokens: cacheRead + cacheWrite, cacheReadInputTokens: cacheRead, cacheWriteInputTokens: cacheWrite,
          },
        },
      },
    });
    const reports = [report(3, Date.now() - 1000, 0, 9_000)];
    const list = vi.fn(async (args: { order: string }) => (args.order === "asc" ? [reports[0]] : [...reports].reverse()));
    const room = { sdk: { threads: { events: { list } } } } as never;
    expect(await extractAndRecordThreadTokenUsage(room, db, task.id, "thr_w")).toBe(true);
    expect(db.getCostSummary("proj_a")).toMatchObject({ todayTokens: 10_000, allTokens: 10_000 });
    reports.push(report(9, Date.now(), 700_000, 12_000));
    await extractAndRecordThreadTokenUsage(room, db, task.id, "thr_w");
    expect(db.getCostSummary("proj_a")).toMatchObject({ todayTokens: 13_000, allTokens: 713_000 });
    // Only a chat that is not counted yet is asked for its first report.
    expect(list.mock.calls.filter(([args]) => args.order === "asc")).toHaveLength(1);
  });

  it("takes over what an earlier version counted: the totals of the chats, not its days", () => {
    const { raw } = makeDb();
    raw.exec(`
      INSERT INTO task_cost_ledger (id, project_id, thread_id, model_key, input_tokens, output_tokens, cached_tokens, total_tokens, estimated_credits, updated_at)
      VALUES ('c1', 'proj_a', 'thr_old', 'codex', 990000, 10000, 960000, 1000000, 10.15, 1);
      INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, estimated_credits, updated_at)
      VALUES ('2026-12-28', 'proj_a', 'codex', 1000000, 10.15, 1);
    `);
    const db = new ExecutiveCenterDb(raw);
    expect(db.getCostSummary("proj_a", at(28, 12))).toMatchObject({
      todayTokens: 0, todayCredits: 0, totalTokens: 40_000, allTokens: 1_000_000, estimatedCredits: 0.55,
    });
    db.upsertThreadTokenUsage({
      projectId: "proj_a", threadId: "thr_old", modelKey: "codex", outputTokens: 11_000, cachedTokens: 1_950_000,
      totalTokens: 2_000_000, updatedAt: at(28, 13),
    });
    expect(new ExecutiveCenterDb(raw).getCostSummary("proj_a", at(28, 14))).toMatchObject({
      todayTokens: 10_000, totalTokens: 50_000, allTokens: 2_000_000,
    });
  });
});
