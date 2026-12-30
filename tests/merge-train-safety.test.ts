import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearMergeTrainState,
  processMergeQueueForProject,
  registerMergeReopenHandler,
} from "../src/server/merge-train";
import { checkedWith } from "../src/server/verification-harness";
import { git, makeMergeRepoTemplate, makeMergeRoom, setUpMergeProject } from "./merge-train-fixture";

const failGit = vi.hoisted(() => ({ when: null as null | ((args: readonly string[]) => boolean) }));
const verify = vi.hoisted(() => ({
  run: null as null | ((cwd: string) => { ran?: boolean; passed: boolean; summary: string }),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((file: string, args: string[], opts: unknown, cb: (...a: unknown[]) => void) => {
    if (file === "git" && failGit.when?.(args)) {
      queueMicrotask(() => cb(Object.assign(new Error("simulated git failure"), { code: 128 }), "", "simulated git failure"));
      return undefined as never;
    }
    return (real.execFile as unknown as (...a: unknown[]) => unknown)(file, args, opts, cb);
  }) as unknown as typeof real.execFile;
  return { ...real, execFile, default: { ...real, execFile } };
});

vi.mock("../src/server/verification-harness", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server/verification-harness")>();
  return {
    ...real,
    runProjectVerificationHarness: async (cwd: string, commands: readonly string[]) => {
      const res = verify.run ? verify.run(cwd) : { passed: true, summary: "ok" };
      return {
        ran: commands.length > 0 && (res.ran ?? true),
        passed: res.passed,
        results: [],
        summary: res.summary,
        failureOutput: "",
        failedCommand: commands[0],
      };
    },
  };
});

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

describe("merge train never loses work and reports what really happened", () => {
  let template = "";
  let dir = "";
  let before = "";
  let sqlite: InstanceType<typeof Database>;
  let db: ExecutiveCenterDb;
  let taskId = "";
  let itemId = "";
  const reopened: string[] = [];

  beforeAll(() => {
    template = makeMergeRepoTemplate();
    before = git(template, "rev-parse", "main");
  });

  afterAll(() => {
    registerMergeReopenHandler(null);
    fs.rmSync(template, { recursive: true, force: true, maxRetries: 5 });
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-merge-"));
    fs.cpSync(template, dir, { recursive: true });
    sqlite = new Database(":memory:");
    db = new ExecutiveCenterDb(sqlite);
    ({ taskId, itemId } = setUpMergeProject(db, dir));
    reopened.length = 0;
    registerMergeReopenHandler(async (_room, _db, _taskId, feedback) => {
      reopened.push(feedback);
    });
  });

  afterEach(() => {
    failGit.when = null;
    verify.run = null;
    clearMergeTrainState();
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keeps a commit that lands while the checks run, and says the merge is still there", async () => {
    let newer = "";
    verify.run = (cwd) => {
      fs.writeFileSync(path.join(cwd, "owner.txt"), "owner commit\n");
      git(cwd, "add", "owner.txt");
      git(cwd, "commit", "-q", "-m", "owner commit during checks");
      newer = git(cwd, "rev-parse", "HEAD");
      return { passed: false, summary: "npm test failed" };
    };

    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(res.failed).toEqual([itemId]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(newer);
    expect(fs.existsSync(path.join(dir, "owner.txt"))).toBe(true);
    const kinds = db.getSnapshot().activity.map((a) => a.kind);
    expect(kinds).not.toContain("merge_train_rolled_back");
    expect(db.getTask(taskId)?.stage).toBe("doing");
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).not.toMatch(/was rolled back/i);
  });

  it("undoes a merge that fails the checks and keeps unrelated edits made meanwhile", async () => {
    verify.run = (cwd) => {
      fs.writeFileSync(path.join(cwd, "app.txt"), "owner edit\n");
      fs.writeFileSync(path.join(cwd, "report.log"), "build output\n");
      return { passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" };
    };

    await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("owner edit\n");
    expect(fs.readFileSync(path.join(dir, "report.log"), "utf8")).toBe("build output\n");
    expect(db.getSnapshot().activity.map((a) => a.kind)).toContain("merge_train_rolled_back");
  });

  it("does not claim a rollback when git could not do it", async () => {
    verify.run = () => ({ passed: false, summary: "npm test failed" });
    failGit.when = (args) => args[0] === "reset";

    await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(git(dir, "rev-parse", "HEAD")).not.toBe(before);
    expect(db.getMergeItem(itemId)?.status).toBe("failed");
    expect(db.getMergeItem(itemId)?.lastError).toMatch(/^This work could not be taken out of the project/);
    expect(db.getSnapshot().activity.map((a) => a.kind)).not.toContain("merge_train_rolled_back");
  });

  it("waits instead of merging and deleting a worktree whose changes were not committed", async () => {
    const room = makeMergeRoom({ worktree: "dirty", commitFails: true });

    const res = await processMergeQueueForProject(room as never, db, "proj_m");

    expect(res.merged).toEqual([]);
    expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(db.getMergeItem(itemId)?.status).toBe("waiting");
    expect(db.getMergeItem(itemId)?.lastError).toBe("Not all files of this work are saved yet.");
    expect(room.log.warn.mock.calls.join("\n")).toContain("pre-commit hook failed");
  });

  it("merges a worktree whose state cannot be read only after its work was saved", async () => {
    const unsaved = makeMergeRoom({ worktree: "unreadable", commitFails: true });
    expect((await processMergeQueueForProject(unsaved as never, db, "proj_m")).merged).toEqual([]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(db.getMergeItem(itemId)?.status).toBe("waiting");
    expect(db.getMergeItem(itemId)?.lastError).toContain("Nobody can tell yet");

    db.updateMergeItem(itemId, { status: "queued" });
    const saved = makeMergeRoom({ worktree: "unreadable" });
    expect((await processMergeQueueForProject(saved as never, db, "proj_m")).merged).toEqual([itemId]);
  });

  it("merges past untracked files in the main checkout and leaves them alone", async () => {
    fs.writeFileSync(path.join(dir, "notes.txt"), "owner notes\n");
    const room = makeMergeRoom();

    const res = await processMergeQueueForProject(room as never, db, "proj_m");

    expect(res.merged).toEqual([itemId]);
    expect(fs.readFileSync(path.join(dir, "notes.txt"), "utf8")).toBe("owner notes\n");
    expect(room.sdk.environments.delete).not.toHaveBeenCalled();
  });

  it("reports a merge that never started as failed with the reason, not as a conflict", async () => {
    failGit.when = (args) => args[0] === "merge";

    const room = makeMergeRoom();
    const res = await processMergeQueueForProject(room as never, db, "proj_m");

    expect(res.conflicted).toEqual([]);
    expect(res.failed).toEqual([itemId]);
    expect(db.getMergeItem(itemId)?.status).toBe("failed");
    expect(db.getMergeItem(itemId)?.lastError).toBe("Git did not accept this work.");
    expect(room.log.warn.mock.calls.join("\n")).toContain("simulated git failure");
  });

  it.each([
    ["has no copy any more", "The copy with this work is gone.", () => db.updateMergeItem(itemId, { branchName: "room/plan-hhzt" })],
    ["clashes with other work", "Other work changed the same files", () => {
      fs.writeFileSync(path.join(dir, "x.txt"), "other work\n");
      git(dir, "add", "x.txt");
      git(dir, "commit", "-q", "-m", "other work");
    }],
    ["fails the check of the project", "", () => {
      verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    }],
    ["finds the folder open on its own copy", "The project folder is open on the copy with this work itself.", () => {
      sqlite.prepare("UPDATE merge_queue SET target_branch = 'HEAD' WHERE id = ?").run(itemId);
      git(dir, "checkout", "-q", "feat/x");
    }],
    ["finds the folder open on another copy", "The project folder is open on another version than the one this work goes into.", () => void git(dir, "checkout", "-q", "feat/y")],
  ])("work that %s has the name that he sees, and no name of a branch", async (_, reason, happens) => {
    const BRANCH = /room\/plan|feat\/[xy]/;
    sqlite.prepare("UPDATE tasks SET owner_title = ? WHERE id = ?").run("The map has three pages", taskId);
    db.updateProjectProfile({ projectId: "proj_m", autonomyMode: "supervised" });
    happens();
    const long = Date.now() + 26 * 3_600_000;
    const room = makeMergeRoom();
    await processMergeQueueForProject(room as never, db, "proj_m");
    // What only waits is told when nobody has cleared it for a while.
    if (db.getMergeItem(itemId)?.status === "waiting") {
      vi.spyOn(Date, "now").mockReturnValue(long);
      await processMergeQueueForProject(room as never, db, "proj_m");
      vi.restoreAllMocks();
    }
    const [notice] = room.realtime.publish.mock.calls.filter(([channel]) => channel === "owner-attention").map(([, said]) => said as { title: string; reason: string });
    expect(notice!.title).toContain("The map has three pages");
    expect(notice!.title).not.toContain("Feature X");
    expect(notice!.reason).toContain(reason);
    for (const text of [notice!.title, notice!.reason, db.getMergeItem(itemId)!.lastError, ...db.getSnapshot().activity.map((a) => a.summary)]) expect(text).not.toMatch(BRANCH);
  });

  it("the manager of the project still reads which branch it is", async () => {
    db.updateMergeItem(itemId, { branchName: "room/plan-hhzt" });
    const room = makeMergeRoom();
    await processMergeQueueForProject(room as never, db, "proj_m");
    expect(room.sdk.threads.send.mock.calls[0]![0].input[0]!.text).toContain("The project has no local branch named room/plan-hhzt.");
  });

  it("keeps a merge whose check failed the same way before it, and tells the Project GM once", async () => {
    verify.run = () => ({ passed: false, summary: "npm test failed" });
    const room = makeMergeRoom();

    const res = await processMergeQueueForProject(room as never, db, "proj_m");

    expect(res.merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
    expect(reopened).toEqual([]);
    expect(db.getTask(taskId)?.stage).toBe("done");
    expect(db.getMergeItem(itemId)?.lastError).toContain("nothing shows that this work is the cause");
    expect(room.sdk.threads.send).toHaveBeenCalledTimes(1);
  });

  it("does not count a check that never finished as a failed one", async () => {
    verify.run = () => ({ ran: false, passed: false, summary: "Not verified (npm test): stopped after 10 min without a result." });

    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(res.merged).toEqual([itemId]);
    expect(reopened).toEqual([]);
    const note = db.getSnapshot().activity.find((a) => a.kind === "merge_train_merged")?.summary ?? "";
    expect(note).toContain("gave no result");
    expect(note).not.toMatch(/safely/i);
  });

  it("runs the checks it finds when the owner set none, and never undoes work because of them", async () => {
    db.updateProjectProfile({ projectId: "proj_m", verifyCommands: [] });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    let checked = 0;
    verify.run = () => {
      checked += 1;
      return { passed: false, summary: "npm test failed" };
    };
    const room = makeMergeRoom();

    const res = await processMergeQueueForProject(room as never, db, "proj_m");

    expect(checked).toBe(1);
    expect(res.merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
    expect(reopened).toEqual([]);
    expect(room.sdk.threads.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { moved: false, checks: 0 },
    { moved: true, checks: 1 },
  ])("repeats the review's checks only when the merged files differ (project moved on: $moved)", async ({ moved, checks }) => {
    db.updateTask(
      taskId,
      {
        lastExecutionReceipt: {
          capturedAt: 1,
          commands: [],
          changedFiles: [],
          harnessPassed: true,
          harnessSummary: "All 1 deterministic check(s) passed.",
        },
      },
      "owner",
    );
    db.updateTaskReviewState(taskId, {
      checked: checkedWith(git(dir, "rev-parse", "feat/x^{tree}"), ["npm test"]),
    });
    if (moved) {
      fs.writeFileSync(path.join(dir, "later.txt"), "another task\n");
      git(dir, "add", "later.txt");
      git(dir, "commit", "-q", "-m", "another task");
    }
    let ran = 0;
    verify.run = () => {
      ran += 1;
      return { passed: true, summary: "ok" };
    };

    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(res.merged).toEqual([itemId]);
    expect(ran).toBe(checks);
  });

  it("leaves a branch alone while the owner is inside its task", async () => {
    const { id } = db.createTakeoverSession({
      taskId,
      projectId: "proj_m",
      threadId: "thr_x",
      kind: "manual_override",
      status: "human_active",
      summary: "Owner took control",
      instructionsAr: "",
      instructionsEn: "",
      originalVisibility: "visible",
    });
    const room = makeMergeRoom();

    expect((await processMergeQueueForProject(room as never, db, "proj_m")).merged).toEqual([]);
    expect(room.sdk.environments.commit).not.toHaveBeenCalled();
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);

    db.updateTakeoverSession(id, { status: "resumed" });
    expect((await processMergeQueueForProject(room as never, db, "proj_m")).merged).toEqual([itemId]);
  });

  it("resumes a merge that a plugin reload interrupted", async () => {
    db.updateMergeItem(itemId, { status: "merging" });

    // Its git process may still be running, so it is left alone at first.
    expect((await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m")).merged).toEqual([]);
    const later = Date.now() + 6 * 60_000;
    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m", later);

    expect(res.merged).toEqual([itemId]);
    expect(db.getMergeItem(itemId)?.status).toBe("merged");
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
  });
});
