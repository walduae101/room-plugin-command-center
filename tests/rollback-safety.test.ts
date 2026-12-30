import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Set per test: fails (like a timeout does) every `git` call whose args match. */
const failGit = vi.hoisted(() => ({ when: null as null | ((args: readonly string[]) => boolean) }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((bin: string, args: string[], opts: unknown, cb: (...a: unknown[]) => void) => {
    if (bin === "git" && failGit.when?.(args)) {
      cb(Object.assign(new Error("spawn git ETIMEDOUT"), { killed: true, code: null }), "", "");
      return undefined;
    }
    return (real.execFile as unknown as (...a: unknown[]) => unknown)(bin, args, opts, cb);
  }) as unknown as typeof real.execFile;
  return { ...real, default: { ...real, execFile }, execFile };
});

import { ExecutiveCenterDb } from "../src/server/db";
import {
  previewOvernightRollback,
  rollbackProjectToOvernightCheckpoint,
  startOvernightMission,
} from "../src/server/overnight-mission";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

function makeRoom(): RoomPluginApi {
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {},
  } as unknown as RoomPluginApi;
}

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

describe("overnight rollback never loses work", () => {
  let template = "";
  let dir = "";
  let checkpoint = "";
  let before = "";
  let sqlite: InstanceType<typeof Database>;
  let db: ExecutiveCenterDb;

  beforeAll(() => {
    template = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rollback-tpl-"));
    git(template, "init", "-q", "--template=");
    fs.appendFileSync(
      path.join(template, ".git", "config"),
      "[user]\n\temail = test@local.test\n\tname = Test\n[core]\n\tautocrlf = false\n",
    );
    fs.writeFileSync(path.join(template, "README.md"), "# start\n");
    git(template, "add", ".");
    git(template, "commit", "-q", "-m", "start");
    checkpoint = git(template, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(template, "after.txt"), "committed overnight\n");
    git(template, "add", "after.txt");
    git(template, "commit", "-q", "-m", "overnight work");
    before = git(template, "rev-parse", "HEAD");
  });

  afterAll(() => {
    fs.rmSync(template, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rollback-"));
    fs.cpSync(template, dir, { recursive: true });

    sqlite = new Database(":memory:");
    db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_rb", name: "Rollback", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_rb", sourcePath: dir, status: "active" });
    db.setOvernightMission({
      active: false,
      startedAt: 1,
      endedAt: 2,
      wakeUpHour: 7,
      keepAwakeStatus: "working",
      autoCompactEnabled: true,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 7,
      projectIds: ["proj_rb"],
      checkpoints: [
        {
          projectId: "proj_rb",
          projectName: "Rollback",
          checkpointRef: "refs/executive-center/checkpoints/x",
          checkpointSha: checkpoint,
          dirtyCheckpointRef: null,
          verifyCommandsBootstrapped: [],
          startedDoneCount: 0,
          startedTotalCount: 0,
        },
      ],
      providerFailovers: 0,
      autoDecomposedTasks: 0,
      morningPushSentAt: null,
    });

    fs.writeFileSync(path.join(dir, "README.md"), "# owner edit\n");
  });

  afterEach(() => {
    failGit.when = null;
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("aborts and keeps uncommitted edits when `git status` cannot be read", async () => {
    failGit.when = (args) => args[0] === "status";

    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");

    expect(res.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# owner edit\n");
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
  });

  it("puts untracked files back when their safety ref cannot be pinned", async () => {
    fs.writeFileSync(path.join(dir, "notes.txt"), "owner notes\n");
    failGit.when = (args) => args[0] === "update-ref";
    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");

    expect(res.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("owner notes\n");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# owner edit\n");
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
  });

  it("pins the commits it moves away from, so they stay recoverable", async () => {
    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");

    expect(res.ok).toBe(true);
    expect(git(dir, "rev-parse", "HEAD")).toBe(checkpoint);
    expect(res.stashedRef).toBeTruthy();
    expect(git(dir, "show", `${res.stashedRef}:README.md`)).toBe("# owner edit");
    const pinned = git(dir, "for-each-ref", "--format=%(objectname)", "refs/executive-center/pre-rollback");
    expect(pinned.split("\n")).toContain(before);
    expect(res.previousHeadRef).toBeTruthy();
    expect(git(dir, "rev-parse", res.previousHeadRef!)).toBe(before);
  });

  it("does not reset when the current commits cannot be pinned", async () => {
    fs.writeFileSync(path.join(dir, "README.md"), "# start\n");
    failGit.when = (args) => args[0] === "update-ref";
    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");

    expect(res.ok).toBe(false);
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
  });

  it("refuses to use a later checkpoint when none was saved before the night", async () => {
    const mission = db.getOvernightMission()!;
    db.setOvernightMission({
      ...mission,
      checkpoints: mission.checkpoints.map((c) => ({ ...c, checkpointSha: null, checkpointRef: null })),
    });
    db.updateProjectMemoryCheckpoint("proj_rb", {
      ref: "refs/executive-center/checkpoints/later",
      sha: git(dir, "rev-parse", "HEAD"),
      createdAt: 5,
    });

    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");

    expect(res.ok).toBe(false);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# owner edit\n");
  });

  /** What the owner reads speaks of his project, not of the tool behind it. */
  const plain = (text: string) => expect(text).not.toMatch(/git|commit|stash|refs?\b|[0-9a-f]{8}/i);

  it("says that nothing was changed when what is there now cannot be saved first", async () => {
    failGit.when = (args) => args[0] === "update-ref";
    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");
    expect(res).toMatchObject({
      ok: false,
      message: "What is in the project now could not be saved first, so nothing was changed.",
    });
  });

  it("puts his files back when the last step fails, and does not blame the copy, which it has saved", async () => {
    fs.writeFileSync(path.join(dir, "notes.txt"), "owner notes\n");
    failGit.when = (args) => args[0] === "reset" && args[1] === "--hard";
    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");
    expect(res).toMatchObject({
      ok: false,
      message: "The project did not go back to before the night. What was in it is kept.",
    });
    expect(res.stashedRef).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("owner notes\n");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# owner edit\n");
  });

  it("brings back the edits that were open when the night began, and counts before what would go", async () => {
    // The evening: one open edit and one new file. Then the night commits, edits and adds.
    git(dir, "reset", "-q", "--hard", checkpoint);
    fs.writeFileSync(path.join(dir, "README.md"), "# evening edit\n");
    fs.writeFileSync(path.join(dir, "draft.txt"), "evening draft\n");
    db.setOvernightMission(null);
    db.updateProjectProfile({ projectId: "proj_rb", autonomyMode: "full_autonomous" });
    const { mission } = await startOvernightMission(makeRoom(), db, { projectIds: ["proj_rb"] });
    expect(mission.checkpoints[0]!.dirtyCheckpointRef).toBeTruthy();
    expect(await previewOvernightRollback(db, "proj_rb")).toEqual({ changedFiles: 0, newFilesStay: false });

    fs.writeFileSync(path.join(dir, "night.txt"), "from the night\n");
    git(dir, "add", "night.txt");
    git(dir, "commit", "-q", "-m", "night");
    fs.writeFileSync(path.join(dir, "draft.txt"), "changed in the night\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
    const index = fs.readFileSync(path.join(dir, ".git", "index"));
    expect(await previewOvernightRollback(db, "proj_rb")).toEqual({ changedFiles: 3, newFilesStay: false });
    expect(fs.readFileSync(path.join(dir, ".git", "index")).equals(index)).toBe(true);

    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");
    expect(res.ok).toBe(true);
    expect(res.message).toBe("The project is back as it was before the night. Your team keeps a copy of what was in it.");
    plain(db.getSnapshot().activity.find((a) => a.kind === "overnight_checkpoint_rolled_back")!.summary);
    expect(git(dir, "rev-parse", "HEAD")).toBe(checkpoint);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# evening edit\n");
    expect(fs.readFileSync(path.join(dir, "draft.txt"), "utf8")).toBe("evening draft\n");
    expect(fs.existsSync(path.join(dir, "night.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "new.txt"))).toBe(false);
    expect(await previewOvernightRollback(db, "proj_rb")).toEqual({ changedFiles: 0, newFilesStay: false });
  });

  it("does not invent a number when the files cannot be counted", async () => {
    failGit.when = (args) => args[0] === "ls-files";
    expect(await previewOvernightRollback(db, "proj_rb")).toEqual({ changedFiles: null, newFilesStay: false });
  });

  it("takes a project without Git back from the copy in the plugin's folder", async () => {
    fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
    db.setOvernightMission(null);
    db.updateProjectProfile({ projectId: "proj_rb", autonomyMode: "full_autonomous" });
    const { mission } = await startOvernightMission(makeRoom(), db, { projectIds: ["proj_rb"] });
    expect(mission.checkpoints[0]).toMatchObject({ checkpointSha: null, checkpointRef: expect.any(String) });
    fs.writeFileSync(path.join(dir, "README.md"), "# night\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
    expect(await previewOvernightRollback(db, "proj_rb")).toEqual({ changedFiles: null, newFilesStay: true });

    const res = await rollbackProjectToOvernightCheckpoint(makeRoom(), db, "proj_rb");
    expect(res.ok).toBe(true);
    plain(res.message);
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("# owner edit\n");
    expect(fs.existsSync(path.join(dir, "new.txt"))).toBe(true);
  });
});
