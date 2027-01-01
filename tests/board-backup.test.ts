import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COPIES_FOLDER, createBoardBackup, openWithCopy } from "../src/server/board-backup";
import { ExecutiveCenterDb } from "../src/server/db";

const HOUR = 3_600_000;
const temp: string[] = [];
const open: Array<{ close: () => unknown }> = [];
afterEach(() => {
  while (open.length > 0) open.pop()!.close();
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeBoard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-board-"));
  temp.push(dir);
  const file = path.join(dir, "data.db");
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  open.push(sqlite);
  const copies = path.join(dir, COPIES_FOLDER);
  const warn = vi.fn();
  const room = { pluginId: "executive-center", log: { warn } };
  const names = (kind = "") => (fs.existsSync(copies) ? fs.readdirSync(copies).filter((n) => n.endsWith(".db") && n.includes(kind)).sort() : []);
  const read = <T>(name: string, look: (db: Database.Database) => T): T => {
    const copy = new Database(path.join(copies, name), { readonly: true });
    try {
      return look(copy);
    } finally {
      copy.close();
    }
  };
  return { dir, file, sqlite, copies, warn, room, names, read };
}

describe("the copy of the board", () => {
  it("is made once a day with everything in it, and the last 7 stay", async () => {
    const { sqlite, copies, room, names, read, warn } = makeBoard();
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_1", name: "Shop", kind: "standard" }]);
    const saved: number[] = [];
    const backup = createBoardBackup(room as never, sqlite, (at) => saved.push(at));
    const start = Date.now();
    await Promise.all([backup.tick(start), backup.tick(start)]);
    await backup.tick(start + HOUR);
    // Also a plugin that has just started sees that today's copy is there.
    await createBoardBackup(room as never, sqlite, (at) => saved.push(at)).tick(start + 2 * HOUR);
    expect(saved).toEqual([start]);
    expect(names("daily")).toHaveLength(1);
    expect(read(names("daily")[0]!, (c) => c.prepare("SELECT name FROM project_profiles").pluck().all())).toEqual(["Shop"]);

    for (let day = 1; day <= 9; day += 1) await backup.tick(start + day * 24 * HOUR);
    expect(saved).toHaveLength(10);
    expect(names("daily")).toHaveLength(7);
    expect(names("daily").at(-1)).toContain(new Date(start + 9 * 24 * HOUR).toISOString().slice(0, 10).replaceAll("-", ""));
    // One file each: nothing beside it that would have to go along.
    expect(fs.readdirSync(copies).filter((n) => /-(wal|shm|journal)$|\.new$/.test(n))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("tries again after an hour when it failed, and says nothing worse than a line in the log", async () => {
    const { sqlite, copies, room, names, warn } = makeBoard();
    new ExecutiveCenterDb(sqlite);
    // Something else has the name of the folder.
    fs.writeFileSync(copies, "");
    const saved = vi.fn();
    const backup = createBoardBackup(room as never, sqlite, saved);
    const now = Date.now();
    await backup.tick(now);
    await backup.tick(now + HOUR / 2);
    expect(warn).toHaveBeenCalledTimes(1);
    fs.rmSync(copies);
    await backup.tick(now + HOUR + 1);
    expect(names("daily")).toHaveLength(1);
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it("does not keep a damaged copy, and leaves the good ones alone", async () => {
    const { sqlite, room, names, warn } = makeBoard();
    new ExecutiveCenterDb(sqlite);
    const saved = vi.fn();
    const now = Date.now();
    await createBoardBackup(room as never, sqlite, saved).tick(now);
    const real = sqlite.backup.bind(sqlite);
    vi.spyOn(sqlite, "backup").mockImplementation(async (file: string) => {
      const done = await real(file);
      const bytes = fs.readFileSync(file);
      bytes.fill(0xff, 4096, 3 * 4096);
      fs.writeFileSync(file, bytes);
      return done;
    });
    await createBoardBackup(room as never, sqlite, saved).tick(now + 24 * HOUR);
    expect(names("daily")).toHaveLength(1);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/could not be copied/);
  });

  it("is made before an update changes the tables, with the board as it was, and not at any other start", () => {
    const { sqlite, names, read, warn } = makeBoard();
    openWithCopy(sqlite, () => new ExecutiveCenterDb(sqlite), warn);
    // A board that is new has nothing to lose.
    expect(names()).toEqual([]);
    sqlite.exec("DROP TABLE quality_daily; ALTER TABLE project_memory DROP COLUMN safety_gaps_json");

    openWithCopy(sqlite, () => new ExecutiveCenterDb(sqlite), warn);
    expect(names("before-update")).toHaveLength(1);
    const tables = read(names()[0]!, (c) => c.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all());
    expect(tables).toContain("tasks");
    expect(tables).not.toContain("quality_daily");
    expect(sqlite.prepare("SELECT count(*) FROM quality_daily").pluck().get()).toBe(0);

    openWithCopy(sqlite, () => new ExecutiveCenterDb(sqlite), warn);
    expect(names()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is kept too when the update itself breaks off, and never stands in the way of a start", () => {
    const { sqlite, copies, names, warn } = makeBoard();
    new ExecutiveCenterDb(sqlite);
    const broken = () => {
      sqlite.exec("CREATE TABLE halfway (id TEXT)");
      throw new Error("the update broke off");
    };
    expect(() => openWithCopy(sqlite, broken, warn)).toThrow("the update broke off");
    expect(names("before-update")).toHaveLength(1);

    fs.rmSync(copies, { recursive: true });
    fs.writeFileSync(copies, "");
    expect(openWithCopy(sqlite, () => (sqlite.exec("DROP TABLE halfway"), "open"), warn)).toBe("open");
    expect(warn).toHaveBeenCalledTimes(1);
    // A board in memory has no folder for copies.
    const memory = new Database(":memory:");
    open.push(memory);
    expect(openWithCopy(memory, () => new ExecutiveCenterDb(memory), warn)).toBeInstanceOf(ExecutiveCenterDb);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe.runIf(process.platform === "win32")("the way back", () => {
  /** A Cloudroom that only writes down what it was told. */
  async function makeWayBack(answer = 0) {
    const board = makeBoard();
    const db = new ExecutiveCenterDb(board.sqlite);
    db.setMeta("said", "first");
    const backup = createBoardBackup(board.room as never, board.sqlite, () => undefined);
    const now = Date.now();
    await backup.tick(now - 24 * HOUR);
    db.setMeta("said", "second");
    await backup.tick(now);
    db.setMeta("said", "third");
    const bin = path.join(board.dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "room-cli.cmd"), `@echo off\r\necho %*>>"${path.join(bin, "told.txt")}"\r\nexit /b ${answer}\r\n`);
    const run = (...args: string[]) =>
      execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", path.join(board.copies, "restore-board.cmd"), ...args], {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, PATH: `${bin};${process.env.PATH}`, RESTORE_WITHOUT_ASKING: "1" },
      });
    const said = (file: string) => {
      const sqlite = new Database(file, { readonly: true });
      try {
        return sqlite.prepare("SELECT value FROM board_meta WHERE key = 'said'").pluck().get();
      } finally {
        sqlite.close();
      }
    };
    const told = () => fs.readFileSync(path.join(bin, "told.txt"), "utf8").trim().split(/\s*\r\n/);
    const kept = (n: number) => path.join(board.copies, `before-restore-${n}`, "data.db");
    return { ...board, run, said, told, kept };
  }

  it("brings the newest copy in, or the one that is dropped on it, and keeps what was there", async () => {
    const { sqlite, copies, file, run, said, told, kept, names } = await makeWayBack();
    sqlite.close();
    expect(run()).toContain("Done.");
    expect(told()).toEqual(["plugin disable executive-center", "plugin enable executive-center"]);
    expect(said(file)).toBe("second");
    expect(said(kept(1))).toBe("third");

    run(path.join(copies, names("daily")[0]!));
    expect(said(file)).toBe("first");
    expect(said(kept(2))).toBe("second");
    // The copies themselves are still all there, and one explains itself in both languages.
    expect(names("daily")).toHaveLength(2);
    const readme = fs.readFileSync(path.join(copies, "README.txt"), "utf8");
    expect(readme).toContain("للرجوع إلى نسخة");
    expect(readme).toContain("To go back to a copy");
    expect(readme).not.toMatch(/[٠-٩۰-۹]/);
  });

  it("changes nothing when Cloudroom does not answer", async () => {
    const { sqlite, copies, file, run, said, told } = await makeWayBack(1);
    sqlite.close();
    expect(run()).toContain("Nothing was changed.");
    expect(told()).toEqual(["plugin disable executive-center"]);
    expect(said(file)).toBe("third");
    expect(fs.readdirSync(copies).filter((n) => n.startsWith("before-restore"))).toEqual([]);
  });

  it("changes nothing while the board still uses its data", async () => {
    const { sqlite, run, told, kept } = await makeWayBack();
    expect(run()).toContain("still in use");
    expect(told()).toEqual(["plugin disable executive-center", "plugin enable executive-center"]);
    expect(sqlite.prepare("SELECT value FROM board_meta WHERE key = 'said'").pluck().get()).toBe("third");
    expect(fs.existsSync(kept(1))).toBe(false);
  }, 60_000);
});
