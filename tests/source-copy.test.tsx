// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fireEvent, waitFor } from "@testing-library/react";
import Database from "better-sqlite3";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ProjectMemoryPanel } from "../src/app/ProjectMemoryPanel";
import { SafetyNotice } from "../src/app/SafetyPoints";
import { createDailyCopies } from "../src/server/daily-copies";
import { ExecutiveCenterDb } from "../src/server/db";
import { startOvernightMission } from "../src/server/overnight-mission";
import { createProjectSafetyCheckpoint } from "../src/server/project-memory";
import {
  SAFETY_LIMITS,
  listProjectSafetyPoints,
  restoreProjectSafetyPoint,
  safetyCopyBeforeStart,
} from "../src/server/safety-copies";
import { SOURCE_LIMITS } from "../src/server/source-copy";
import type { SourceGaps } from "../src/shared/ui-model";
import { RTL } from "./toast-fixture";

/** Set by a test that wants to see what happens while a large copy is being made. */
const gate = vi.hoisted(() => ({ wait: null as Promise<void> | null, go: () => {}, copies: 0 }));
const holdCopies = () => {
  gate.wait = new Promise<void>((resolve) => {
    gate.go = resolve;
  });
  return gate.go;
};
vi.mock("../src/server/source-copy", async (load) => {
  const real = await load<typeof import("../src/server/source-copy")>();
  return {
    ...real,
    readSource: async (...args: Parameters<typeof real.readSource>) => {
      gate.copies += 1;
      await gate.wait;
      return real.readSource(...args);
    },
  };
});

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const limits = { ...SAFETY_LIMITS };
const sourceLimits = { ...SOURCE_LIMITS };
const HOUR = 3_600_000;
const temp: string[] = [];
const open: Array<{ close: () => unknown }> = [];
const tempDir = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-source-${name}-`));
  temp.push(dir);
  return dir;
};
const write = (dir: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};

beforeEach(() => {
  Object.assign(SAFETY_LIMITS, { timeoutMs: 170_000, files: 6 });
  Object.assign(gate, { wait: null, copies: 0 });
});
afterEach(async () => {
  // A test that failed halfway must not hold up the next one.
  gate.go();
  Object.assign(SAFETY_LIMITS, limits);
  Object.assign(SOURCE_LIMITS, sourceLimits);
  vi.restoreAllMocks();
  while (open.length > 0) await open.pop()!.close();
  while (temp.length > 0) fs.rmSync(temp.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A Unity game the way it lies on the disk: source, results of checks, finished builds, and what Unity makes again. */
const GAME = {
  "Assets/Scripts/Deal.cs": "class Deal {}\n",
  "Assets/Art/small.png": "s",
  "Assets/Art/large.png": "l".repeat(5000),
  "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6\n",
  "Library/cache.bin": "c",
  "Temp/lock.txt": "t",
  ".gm/plan.md": "the plan\n",
  ".gm/qa/run-1/report.md": "all good\n",
  ".gm/qa/run-1/frame.png": "f",
  ".gm/qa/run-1/player/UnityPlayer.dll": "u",
  ".gm/qa/run-1/player/notes.txt": "part of a build\n",
  "Release/UnityPlayer.dll": "u",
  "Release/game.exe": "g",
  "node_modules/x/index.js": "x\n",
  "google-services.json": '{"key":"secret"}\n',
  ".env": "TOKEN=secret\n",
};

function makeBoard(folder: string) {
  const data = tempDir("data");
  const sqlite = new Database(path.join(data, "data.db"));
  open.push(sqlite);
  const db = new ExecutiveCenterDb(sqlite);
  db.setLocale("en");
  db.syncProjects([{ id: "proj_s", name: "Safe", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "proj_s", sourcePath: folder });
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
  };
  const store = path.join(data, "safety", "proj_s.git");
  const git = (...args: string[]) =>
    execFileSync("git", [`--git-dir=${store}`, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const pointIds = async () => (await listProjectSafetyPoints(db, "proj_s")).points.map((p) => p.id);
  return {
    db,
    room,
    store,
    git,
    save: (reason = "owner_manual") => createProjectSafetyCheckpoint(room as never, db, "proj_s", reason),
    memory: () => db.getProjectMemory("proj_s")!,
    log: () => db.getSnapshot().activity.map((a) => a.summary).join("\n"),
    warned: () => room.log.warn.mock.calls.map(([line]) => String(line)).join("\n"),
    pointIds,
    /** What the newest point holds. */
    files: async () =>
      git("-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", `refs/executive-center/checkpoints/${(await pointIds())[0]}`).split("\n"),
    restore: (id: string) => restoreProjectSafetyPoint(room as never, db, "proj_s", "private", id),
  };
}

describe("a folder that is too large for a whole copy", () => {
  it("gets a copy of its source, without results, builds, caches and secrets, and says by name what is not in it", async () => {
    const folder = tempDir("game");
    write(folder, GAME);
    const board = makeBoard(folder);
    const saved = await board.save();
    expect(saved).toMatchObject({ ok: true, store: "private" });
    expect(await board.files()).toEqual(
      [
        ".gm/plan.md",
        ".gm/qa/run-1/report.md",
        "Assets/Art/large.png",
        "Assets/Art/small.png",
        "Assets/Scripts/Deal.cs",
        "ProjectSettings/ProjectVersion.txt",
      ],
    );
    expect(saved.dirtyFileCount).toBe(6);
    expect(board.memory().safetyProblem).toBeUndefined();
    expect(board.memory().safetyGaps).toEqual({ folders: [".gm/qa", "Release"], noRoom: 0, tooLarge: 0 });
    expect(saved.message).toContain("Safety points");
    expect(board.log()).not.toMatch(/could be saved/);
    // The folder itself has nothing new in it.
    expect(fs.readdirSync(folder)).not.toContain(".git");
  });

  it("takes the smallest media first when there is not room for all, and code before any of it", async () => {
    const folder = tempDir("room");
    write(folder, { ...GAME, "Assets/Scripts/Long.cs": "// long\n".repeat(400) });
    const board = makeBoard(folder);
    SOURCE_LIMITS.bytes = 4000;
    expect(await board.save()).toMatchObject({ ok: true });
    const files = await board.files();
    expect(files).toContain("Assets/Scripts/Long.cs");
    expect(files).toContain("Assets/Art/small.png");
    expect(files).not.toContain("Assets/Art/large.png");
    expect(board.memory().safetyGaps).toMatchObject({ noRoom: 1 });

    // With more room the same file comes in; one that is too large by itself never does.
    Object.assign(SOURCE_LIMITS, { bytes: 1_000_000 });
    SAFETY_LIMITS.fileBytes = 4500;
    await board.save();
    expect(board.memory().safetyGaps).toMatchObject({ noRoom: 0, tooLarge: 1 });
    SAFETY_LIMITS.fileBytes = limits.fileBytes;
    await board.save();
    expect(await board.files()).toContain("Assets/Art/large.png");
  });

  it("brings the source back as it was, and first keeps what is there now", async () => {
    const folder = tempDir("back");
    write(folder, GAME);
    const board = makeBoard(folder);
    await board.save();
    const [good] = await board.pointIds();

    write(folder, { "Assets/Scripts/Deal.cs": "broken\n", "Assets/Scripts/New.cs": "new\n" });
    fs.rmSync(path.join(folder, "Assets/Art"), { recursive: true });
    const res = await board.restore(good!);
    expect(res).toMatchObject({ ok: true, restoredFileCount: 3 });
    const read = (name: string) => fs.readFileSync(path.join(folder, name), "utf8");
    expect(read("Assets/Scripts/Deal.cs")).toBe(GAME["Assets/Scripts/Deal.cs"]);
    expect(read("Assets/Art/large.png")).toBe(GAME["Assets/Art/large.png"]);
    // What is newer stays, and so does everything the copy does not hold.
    expect(read("Assets/Scripts/New.cs")).toBe("new\n");
    expect(read(".env")).toBe(GAME[".env"]);
    expect(read("Release/game.exe")).toBe("g");

    const [before] = await board.pointIds();
    expect(before).toMatch(/before_restore$/);
    expect(board.git("show", `refs/executive-center/checkpoints/${before}:Assets/Scripts/Deal.cs`)).toBe("broken");
  });

  it("holds up no start of an agent: it has the copy of the day and is told so", async () => {
    const folder = tempDir("start");
    write(folder, GAME);
    const board = makeBoard(folder);
    // Before there is a copy, a start does not make one either: that takes minutes.
    expect(await safetyCopyBeforeStart(board.room as never, board.db, "proj_s")).toContain("no safety copy");
    expect(gate.copies).toBe(0);
    expect(board.memory().safetyProblem).toBe("too_large");

    await board.save();
    const points = await board.pointIds();
    write(folder, { "Assets/Scripts/Deal.cs": "changed\n" });
    const log = board.log();
    const said = await safetyCopyBeforeStart(board.room as never, board.db, "proj_s");
    expect(said).toContain("once a day");
    expect(said).toContain("keep a copy of it");
    expect(await board.save("pre_merge_train")).toMatchObject({ ok: false, problem: "too_large" });
    expect(await board.pointIds()).toEqual(points);
    // An agent that starts is no reason to alarm the owner.
    expect(board.memory().safetyProblem).toBeUndefined();
    expect(board.log()).toBe(log);
  });

  it("answers in time while the copy goes on, makes only one, and says when it is there", async () => {
    const folder = tempDir("slow");
    write(folder, GAME);
    const board = makeBoard(folder);
    const go = holdCopies();
    SAFETY_LIMITS.timeoutMs = 6000;
    expect(await board.save()).toMatchObject({ ok: false, problem: "still_saving", message: expect.stringContaining("background") });
    // That is no failure, so nothing says that a copy is missing.
    expect(board.db.getProjectMemory("proj_s")?.safetyProblem).toBeUndefined();
    expect(board.warned()).toBe("");
    SAFETY_LIMITS.timeoutMs = 170_000;
    const again = board.save();
    expect(await safetyCopyBeforeStart(board.room as never, board.db, "proj_s", "worktree_fallback")).toContain("no safety copy");
    go();
    expect(await again).toMatchObject({ ok: true });
    expect(gate.copies).toBe(1);
    expect(await board.pointIds()).toHaveLength(1);
    expect(board.log()).toContain("Safety copy of the project saved");
  });

  it("follows the folder: what is deleted or changed is so in the next copy, and an unchanged day adds none", async () => {
    const folder = tempDir("next");
    write(folder, GAME);
    const board = makeBoard(folder);
    await board.save();
    fs.rmSync(path.join(folder, "Assets/Art/small.png"));
    write(folder, { "Assets/Scripts/Deal.cs": "class Deal { int n; }\n", "Assets/Scripts/Score.cs": "class Score {}\n" });
    await board.save("daily");
    expect(await board.files()).toEqual(
      expect.arrayContaining(["Assets/Scripts/Score.cs", "Assets/Art/large.png"]),
    );
    expect(await board.files()).not.toContain("Assets/Art/small.png");
    const points = await board.pointIds();
    expect(points).toHaveLength(2);
    await board.save("daily");
    expect(await board.pointIds()).toEqual(points);
  });

  it("keeps its large copies when the folder is suddenly small, because that may be the loss they are for", async () => {
    const folder = tempDir("shrunk");
    write(folder, GAME);
    const board = makeBoard(folder);
    await board.save("daily");
    const [good] = await board.pointIds();
    for (const name of ["Assets", "Release", ".gm", "Library"]) fs.rmSync(path.join(folder, name), { recursive: true });
    // The store of a small folder may be this large. These copies are larger, and still nothing goes.
    SAFETY_LIMITS.privateStoreBytes = 1;
    SAFETY_LIMITS.automaticPoints = 2;
    for (const [i, reason] of ["daily", "pre_dispatch", "pre_dispatch", "pre_dispatch", "pre_dispatch"].entries()) {
      write(folder, { "notes.txt": `${i}\n` });
      expect(await board.save(reason)).toMatchObject({ ok: true });
    }
    // Copied whole again, and before every start.
    expect(board.memory().safetyGaps).toBeUndefined();
    expect(await board.pointIds()).toHaveLength(4);
    expect(await board.pointIds()).toContain(good);
    expect(await board.restore(good!)).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(folder, "Assets/Art/large.png"), "utf8")).toBe(GAME["Assets/Art/large.png"]);
  });

  it("says that it is too large when there is nothing but source in it", async () => {
    const folder = tempDir("text");
    write(folder, Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/${i}.ts`, `${i}\n`])));
    const board = makeBoard(folder);
    expect(await board.save()).toMatchObject({ ok: false, problem: "too_large" });
    expect(board.warned()).toContain("more than 6 files");
    expect(board.memory()).toMatchObject({ safetyProblem: "too_large" });
    expect(board.memory().safetyGaps).toBeUndefined();
  });

  it("does not warn before the night about a copy that is being made", async () => {
    const folder = tempDir("night");
    write(folder, GAME);
    const board = makeBoard(folder);
    const go = holdCopies();
    SAFETY_LIMITS.timeoutMs = 6000;
    const { mission } = await startOvernightMission(board.room as never, board.db, { projectIds: ["proj_s"], includeOthers: true });
    go();
    expect(mission.projectIds).toEqual(["proj_s"]);
    expect((mission.warnings ?? []).join("\n")).not.toContain("No copy was saved");
    SAFETY_LIMITS.timeoutMs = 170_000;
    expect(await board.save()).toMatchObject({ ok: true });
  });
});

describe("the copy of the day", () => {
  it("is made once a day for a folder that is too large, and for no other", async () => {
    const folder = tempDir("daily");
    write(folder, GAME);
    const board = makeBoard(folder);
    let stopped = false;
    const daily = () => createDailyCopies(board.room as never, board.db, () => stopped);
    const now = Date.now();
    await daily().tick(now);
    // Nobody has found out yet that the folder is too large.
    expect(gate.copies).toBe(0);

    await safetyCopyBeforeStart(board.room as never, board.db, "proj_s");
    stopped = true;
    await daily().tick(now);
    expect(gate.copies).toBe(0);
    stopped = false;
    const copies = daily();
    await Promise.all([copies.tick(now), copies.tick(now)]);
    expect(gate.copies).toBe(1);
    expect((await board.pointIds())[0]).toMatch(/daily$/);
    expect(board.memory().safetyProblem).toBeUndefined();

    write(folder, { "Assets/Scripts/Deal.cs": "changed\n" });
    await copies.tick(now + 5 * HOUR);
    // Also a plugin that has just started knows of it.
    await daily().tick(now + 5 * HOUR);
    expect(gate.copies).toBe(1);
    await copies.tick(now + 24 * HOUR);
    expect(gate.copies).toBe(2);
    expect(await board.pointIds()).toHaveLength(2);
  });

  it("is tried again after some hours when it failed, and a plugin that stops says nothing about it", async () => {
    const folder = tempDir("again");
    write(folder, GAME);
    const board = makeBoard(folder);
    await safetyCopyBeforeStart(board.room as never, board.db, "proj_s");
    let stopped = false;
    const copies = createDailyCopies(board.room as never, board.db, () => stopped);
    const log = board.log();
    SOURCE_LIMITS.timeoutMs = -1;
    const now = Date.now();
    await copies.tick(now);
    expect(board.memory().safetyProblem).toBe("timeout");
    SOURCE_LIMITS.timeoutMs = sourceLimits.timeoutMs;
    await copies.tick(now + HOUR);
    expect(gate.copies).toBeLessThanOrEqual(1);

    // Stopped in the middle: the next start of the plugin makes it, and the owner reads nothing.
    const go = holdCopies();
    board.db.setProjectSafetyState("proj_s", "private", "too_large");
    const before = board.log();
    const running = copies.tick(now + 7 * HOUR);
    await vi.waitFor(() => expect(gate.copies).toBeGreaterThan(0));
    stopped = true;
    go();
    await running;
    expect(board.log()).toBe(before);
    expect(board.memory().safetyProblem).toBe("too_large");
    expect(log).toContain("No safety copy");

    stopped = false;
    gate.wait = null;
    await createDailyCopies(board.room as never, board.db, () => false).tick(now + 8 * HOUR);
    expect(board.memory().safetyProblem).toBeUndefined();
  });
});

describe("what the owner reads about it", () => {
  const gaps: SourceGaps = { folders: ["Verification", ".local", ".gm/qa", ".gm/ops", "Release", "Tools/Old", "z/y/x"], noRoom: 12, tooLarge: 3 };
  const memoryWith = (of: SourceGaps | null, locale: "ar" | "en") => {
    const board = makeBoard(tempDir("ui"));
    board.db.setLocale(locale);
    board.db.setProjectSafetyState("proj_s", "private", null, of);
    return { memory: board.memory(), snapshot: board.db.getSnapshot() };
  };
  const show = (of: SourceGaps | null, locale: "ar" | "en", rpc: Record<string, unknown> = {}) => {
    const { memory, snapshot } = memoryWith(of, locale);
    const view = renderSlot(
      { component: ProjectMemoryPanel },
      { projectId: "proj_s", memory, locale, agentWorking: false },
      { pluginId: "executive-center", rpc: { listProjectSafetyPoints: () => ({ points: [] }), ...rpc } as never },
    );
    fireEvent.click(view.getByRole("button", { name: locale === "ar" ? /^نقاط الأمان/ : /^Safety points/ }));
    return { view, snapshot };
  };

  it.each(["ar", "en"] as const)("names what is not in the copy, the first folders at once and the others on request (%s)", (locale) => {
    const ar = locale === "ar";
    const { view } = show(gaps, locale);
    const text = () => view.container.textContent!;
    expect(text()).toContain(ar ? "تُحفظ منه نسخة كل يوم" : "a copy is saved every day");
    expect(text()).toContain(ar ? "3 ملفات فوق 100 MB" : "3 files over 100 MB");
    expect(text()).toContain(ar ? "12 ملفاً من الصور" : "12 files of large pictures");
    expect(text()).toContain("Verification");
    expect(text()).not.toContain("z/y/x");
    fireEvent.click(view.getByRole("button", { name: ar ? "أظهر الباقي (2)" : "Show the other 2" }));
    expect(text()).toContain("z/y/x");
    expect(text()).not.toMatch(/[٠-٩۰-۹]/);
    // Git would take in hundreds of thousands of files, so this is not offered here.
    expect(view.queryByRole("button", { name: /Git/ })).toBeNull();
    view.lifecycle.unmount();
  });

  it("says nothing about it for a folder that is copied whole", () => {
    const { view } = show(null, "ar");
    expect(view.container.textContent).not.toContain("هذا المجلد كبير");
    expect(view.getByRole("button", { name: /Git/ })).toBeTruthy();
    view.lifecycle.unmount();
  });

  it("does not call a copy that goes on a failure", async () => {
    const info = vi.spyOn(toast, "info");
    const bad = vi.spyOn(toast, "error");
    const message = "المجلد كبير، فيستمر الحفظ في الخلفية بضع دقائق.";
    const answer: { snapshot?: unknown } = {};
    const { view, snapshot } = show(gaps, "ar", {
      createProjectSafetyCheckpoint: () => ({ ok: false, problem: "still_saving", message, ...answer }),
    });
    answer.snapshot = snapshot;
    fireEvent.click(view.getByRole("button", { name: "احفظ نقطة أمان" }));
    await waitFor(() => expect(info).toHaveBeenCalledWith(message, RTL));
    expect(bad).not.toHaveBeenCalled();
    view.lifecycle.unmount();
  });

  it("still says when a newer copy fails, and does not offer Git there either", () => {
    const board = makeBoard(tempDir("late"));
    board.db.setProjectSafetyState("proj_s", "private", null, gaps);
    board.db.setProjectSafetyState("proj_s", "private", "timeout");
    expect(board.memory().safetyGaps).toEqual(gaps);
    const view = renderSlot(
      { component: SafetyNotice },
      { projectId: "proj_s", memory: board.memory(), locale: "en" },
      { pluginId: "executive-center", rpc: {} },
    );
    fireEvent.click(view.getByRole("button", { name: /backup/ }));
    expect(view.queryByRole("button", { name: /Git/ })).toBeNull();
    view.lifecycle.unmount();
  });
});
