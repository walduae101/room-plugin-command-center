import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { bootstrapGoalPlan } from "../src/server/goal-planner";
import {
  clearMergeTrainState,
  enqueueTaskForMergeTrain,
  processMergeQueueForProject,
  recoverStaleConflictResolvers,
  registerMergeReopenHandler,
} from "../src/server/merge-train";
import {
  approveTask,
  cancelAllAutoSwarmTimers,
  requestTaskChanges,
  verifyGoalCompletionOrContinue,
} from "../src/server/orchestrator";
import { rollbackProjectToOvernightCheckpoint } from "../src/server/overnight-mission";
import { runWatchdogSweep } from "../src/server/watchdog";
import { git, makeMergeRepoTemplate, makeMergeRoom, setUpMergeProject } from "./merge-train-fixture";

type Verdict = { ran?: boolean; passed: boolean; summary: string; output?: string; missingPackages?: string[] };
const verify = vi.hoisted(() => ({
  run: null as null | ((cwd: string, signal?: AbortSignal) => Verdict | Promise<Verdict>),
}));
/** Runs right before a Git command of the plugin. Returning a text makes that command fail with it. */
const beforeGit = vi.hoisted(() => ({ run: null as null | ((args: readonly string[]) => string | void) }));
const TIMED_OUT = "timed out";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((file: string, args: string[], opts: unknown, cb: (...a: unknown[]) => void) => {
    const failure = file === "git" ? beforeGit.run?.(args) : undefined;
    if (failure) {
      const how = failure === "timed out" ? { code: null, killed: true } : { code: 128 };
      queueMicrotask(() => cb(Object.assign(new Error(failure), how), "", how.code ? failure : ""));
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
    runProjectVerificationHarness: async (
      cwd: string,
      commands: readonly string[],
      opts?: { signal?: AbortSignal },
    ) => {
      const res: Verdict = verify.run ? await verify.run(cwd, opts?.signal) : { passed: true, summary: "ok" };
      return {
        ran: commands.length > 0 && (res.ran ?? true),
        passed: res.passed,
        results: [],
        summary: res.summary,
        failureOutput: res.output ?? "",
        failedCommand: commands[0],
        missingPackages: res.missingPackages,
      };
    },
  };
});

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
/** What a test has left running in the background can hold its folder for a moment longer. */
const PATIENTLY = { recursive: true, force: true, maxRetries: 20, retryDelay: 200 };

describe("the merge train in a project folder that somebody else uses too", () => {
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
    fs.rmSync(template, PATIENTLY);
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-atk-"));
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
    vi.unstubAllEnvs();
    beforeGit.run = null;
    verify.run = null;
    clearMergeTrainState();
    sqlite.close();
    fs.rmSync(dir, PATIENTLY);
    fs.rmSync(`${dir}-wt`, PATIENTLY);
  });

  const run = (room = makeMergeRoom(), now?: number) =>
    processMergeQueueForProject(room as never, db, "proj_m", now);
  const item = () => db.getMergeItem(itemId)!;
  const head = (ref = "HEAD") => git(dir, "rev-parse", ref);
  const mergeHead = () =>
    fs.existsSync(path.join(dir, ".git", "MERGE_HEAD"))
      ? fs.readFileSync(path.join(dir, ".git", "MERGE_HEAD"), "utf8").trim()
      : null;
  const commitFile = (name: string, text: string, message = name) => {
    fs.writeFileSync(path.join(dir, name), text);
    git(dir, "add", name);
    git(dir, "commit", "-q", "-m", message);
  };
  const sentTexts = (room: ReturnType<typeof makeMergeRoom>) =>
    room.sdk.threads.send.mock.calls.map(([args]) => args.input.map((i) => i.text ?? "").join("\n"));

  /** `feat/x` and `main` change the same line. */
  function makeConflict(): void {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    commitFile("app.txt", "from main\n");
  }

  it("waits when another Git process holds the folder, and merges as soon as it is free", async () => {
    const lock = path.join(dir, ".git", "index.lock");
    fs.writeFileSync(lock, "");

    await run();

    expect(item().status).toBe("waiting");
    expect(head()).toBe(before);
    fs.rmSync(lock);
    expect((await run()).merged).toEqual([itemId]);
    // One safety point for one state of the project, however often the merge is tried.
    expect(db.getSnapshot().activity.filter((a) => a.kind === "git_safety_checkpoint")).toHaveLength(1);
  });

  it("gets past a short lock in the same run", async () => {
    const lock = path.join(dir, ".git", "index.lock");
    beforeGit.run = (args) => {
      if (args[0] !== "merge") return;
      beforeGit.run = null;
      fs.writeFileSync(lock, "");
      setTimeout(() => fs.rmSync(lock, { force: true }), 700);
    };

    const { merged } = await run();
    expect({ merged, said: item().lastError, locked: fs.existsSync(lock) }).toEqual({ merged: [itemId], said: "", locked: false });
  });

  it("does not merge onto a detached HEAD, where the work would belong to no branch", async () => {
    git(dir, "checkout", "-q", "--detach");
    const room = makeMergeRoom();

    await run(room);

    expect(item().status).toBe("waiting");
    expect(head()).toBe(before);
    expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    git(dir, "checkout", "-q", "main");
    expect((await run()).merged).toEqual([itemId]);
  });

  it("leaves a merge alone that the owner has open", async () => {
    git(dir, "merge", "-q", "-s", "ours", "--no-commit", "feat/y");
    expect(mergeHead()).toBe(head("feat/y"));

    await run();

    expect(mergeHead()).toBe(head("feat/y"));
    expect(item().status).toBe("waiting");
  });

  it("leaves a merge alone that the owner starts at the same moment", async () => {
    beforeGit.run = (args) => {
      if (args[0] !== "merge") return;
      beforeGit.run = null;
      git(dir, "merge", "-q", "-s", "ours", "--no-commit", "feat/y");
    };

    await run();

    expect(mergeHead()).toBe(head("feat/y"));
    expect(item().status).toBe("waiting");
  });

  it("does not leave the project in the middle of a merge when the plugin is closed", async () => {
    makeConflict();
    beforeGit.run = (args) => {
      if (args[0] === "merge") clearMergeTrainState();
    };

    await expect(run()).rejects.toThrow();

    expect(mergeHead()).toBeNull();
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("from main\n");
  });

  it("clears its own unfinished merge after a crash", async () => {
    makeConflict();
    db.updateMergeItem(itemId, { status: "merging", checkpointSha: head() });
    expect(() => execFileSync("git", ["merge", "--no-ff", "--no-edit", "feat/x"], { cwd: dir, stdio: "pipe" })).toThrow();
    expect(mergeHead()).toBe(head("feat/x"));

    await run(makeMergeRoom(), Date.now() + 6 * 60_000);

    expect(mergeHead()).toBeNull();
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(["resolving_conflict", "conflict"]).toContain(item().status);
  });

  it("keeps what somebody already resolved in an unfinished merge after a crash", async () => {
    makeConflict();
    db.updateMergeItem(itemId, { status: "merging", checkpointSha: head() });
    expect(() => execFileSync("git", ["merge", "--no-ff", "--no-edit", "feat/x"], { cwd: dir, stdio: "pipe" })).toThrow();
    fs.writeFileSync(path.join(dir, "app.txt"), "resolved by the owner\n");
    git(dir, "add", "app.txt");

    await run(makeMergeRoom(), Date.now() + 6 * 60_000);

    expect(mergeHead()).toBe(head("feat/x"));
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("resolved by the owner\n");
    expect(item().status).toBe("waiting");
  });

  it("never leaves conflict markers behind when it puts a merge back after comparing", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    let checks = 0;
    verify.run = () => {
      checks += 1;
      // The owner commits while the check runs without the merge.
      if (checks === 2) commitFile("app.txt", "owner, meanwhile\n");
      return { passed: false, summary: "npm test failed" };
    };

    await run();

    expect(mergeHead()).toBeNull();
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("owner, meanwhile\n");
    expect(reopened).toEqual([]);
  });

  it("keeps a merge when the check gives no result without it", async () => {
    let checks = 0;
    verify.run = () => {
      checks += 1;
      return checks === 1
        ? { passed: false, summary: "npm test failed" }
        : { ran: false, passed: false, summary: "Not verified (npm test): stopped after 10 min without a result." };
    };
    const room = makeMergeRoom();

    expect((await run(room)).merged).toEqual([itemId]);

    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
    expect(reopened).toEqual([]);
    expect(sentTexts(room)).toHaveLength(1);
  });

  it("keeps a commit that lands in the moment in which a merge is undone", async () => {
    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    let owner = "";
    beforeGit.run = (args) => {
      if (args[0] !== "reset") return;
      beforeGit.run = null;
      commitFile("owner.txt", "owner\n", "owner commit");
      owner = head();
    };

    await run();

    expect(git(dir, "branch", "--contains", owner)).toContain("main");
    expect(fs.existsSync(path.join(dir, "owner.txt"))).toBe(true);
  });

  it("does not merge into another branch that the owner checked out meanwhile", async () => {
    git(dir, "checkout", "-q", "-b", "owner-work");
    commitFile("owner.txt", "owner\n");
    const ownerHead = head();

    await run();

    expect(head("owner-work")).toBe(ownerHead);
    expect(item()).toMatchObject({ status: "waiting", targetBranch: "main" });
    git(dir, "checkout", "-q", "main");
    expect((await run()).merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
  });

  it("follows a branch that the owner renamed meanwhile", async () => {
    git(dir, "branch", "-m", "main", "trunk");

    expect((await run()).merged).toEqual([itemId]);
    expect(item().targetBranch).toBe("trunk");
  });

  it("merges the branch and not a tag with the same name", async () => {
    git(dir, "tag", "feat/x", "main");

    expect((await run()).merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
  });

  it("merges a branch with an Arabic name", async () => {
    git(dir, "branch", "-m", "feat/x", "ميزة/الدفع#2");
    sqlite.prepare("UPDATE merge_queue SET branch_name = ? WHERE id = ?").run("ميزة/الدفع#2", itemId);

    expect((await run()).merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "x.txt"))).toBe(true);
  });

  it("still refuses a branch name that Git would read as an option or as a range", async () => {
    for (const name of ["--upload-pack=x", "main..feat/x", "feat/x~1", ""]) {
      sqlite.prepare("UPDATE merge_queue SET branch_name = ?, status = 'queued' WHERE id = ?").run(name, itemId);
      expect((await run()).failed).toEqual([itemId]);
    }
    expect(head()).toBe(before);
  });

  it("names Arabic files so that people and the board can read them", async () => {
    const name = `${"ملف".repeat(20)}.txt`;
    git(dir, "checkout", "-q", "feat/x");
    commitFile(name, "from the branch\n", "arabic");
    git(dir, "checkout", "-q", "main");
    commitFile(name, "from main\n", "arabic main");
    db.updateMergeItem(itemId, { attempts: 1 });

    await run();

    expect(item().status).toBe("conflict");
    expect(item().conflictFiles).toEqual([name]);
  });

  it("never replaces an ignored file of the owner", async () => {
    commitFile(".gitignore", ".env\n");
    git(dir, "checkout", "-q", "feat/x");
    fs.writeFileSync(path.join(dir, ".env"), "KEY=placeholder\n");
    git(dir, "add", "-f", ".env");
    git(dir, "commit", "-q", "-m", "env");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, ".env"), "KEY=the owner's real key\n");
    const room = makeMergeRoom();

    await run(room);
    await run(room, Date.now() + 11 * 60_000);
    git(dir, "branch", "feat/other");
    addItem("feat/other");
    await run(room, Date.now() + 12 * 60_000);
    await run(room, Date.now() + 13 * 60_000);

    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("KEY=the owner's real key\n");
    expect(item()).toMatchObject({ status: "waiting", lastError: expect.stringContaining(".env") });
    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("Never delete them");
  });

  it.each([
    ["--assume-unchanged", "changes"],
    ["--assume-unchanged", "deletes"],
    ["--skip-worktree", "changes"],
  ])("never replaces an edit that Git was told to overlook: %s, and the branch %s the file", async (how, change) => {
    git(dir, "checkout", "-q", "feat/x");
    if (change === "changes") {
      commitFile("app.txt", "from the branch\n");
    } else {
      git(dir, "rm", "-q", "app.txt");
      git(dir, "commit", "-q", "-m", "gone");
    }
    git(dir, "checkout", "-q", "main");
    git(dir, "update-index", how, "app.txt");
    fs.writeFileSync(path.join(dir, "app.txt"), "the owner's settings\n");
    const room = makeMergeRoom();

    await run(room);
    await run(room, Date.now() + 11 * 60_000);

    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("the owner's settings\n");
    expect(item()).toMatchObject({ status: "waiting", lastError: expect.stringContaining("app.txt") });
    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("does not show the edits in app.txt");
  });

  it("merges over a file that Git was told to overlook while nobody has edited it", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    git(dir, "update-index", "--assume-unchanged", "app.txt", "README.md");
    fs.writeFileSync(path.join(dir, "README.md"), "the owner's version\n");

    expect((await run()).merged).toEqual([itemId]);

    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("from the branch\n");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("the owner's version\n");
  });

  it("goes on with work that no longer brings a file for which other work still waits", async () => {
    git(dir, "checkout", "-q", "-b", "fixed", "feat/x");
    git(dir, "rm", "-q", "x.txt");
    commitFile("y.txt", "second feature\n");
    git(dir, "checkout", "-q", "main");
    git(dir, "branch", "-f", "feat/y", "feat/x");
    const second = addItem("feat/y");
    fs.writeFileSync(path.join(dir, "x.txt"), "the owner's notes\n");
    await run();
    expect(db.getMergeItem(second)?.status).toBe("waiting");
    git(dir, "branch", "-f", "feat/y", "fixed");

    expect((await run()).merged).toEqual([second]);

    expect(item().status).toBe("waiting");
    expect(fs.readFileSync(path.join(dir, "x.txt"), "utf8")).toBe("the owner's notes\n");
  });

  it("merges by itself once a file that an agent left in the project folder is saved in Git there", async () => {
    fs.writeFileSync(path.join(dir, "x.txt"), "feature\n");
    await run();
    expect(item()).toMatchObject({ status: "waiting", checkpointSha: null });
    git(dir, "add", "x.txt");
    git(dir, "commit", "-q", "-m", "left by an agent");

    expect((await run()).merged).toEqual([itemId]);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("waits while Git cannot say which files it keeps, instead of replacing an ignored one", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile(".env", "KEY=placeholder\n");
    git(dir, "checkout", "-q", "main");
    commitFile(".gitignore", ".env\n");
    fs.writeFileSync(path.join(dir, ".env"), "KEY=the owner's real key\n");
    beforeGit.run = (args) => (args[0] === "ls-files" ? TIMED_OUT : undefined);

    await run();

    expect(item().status).toBe("waiting");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("KEY=the owner's real key\n");
  });

  it("finishes a merge although the owner's Git settings stop every merge before its commit", async () => {
    git(dir, "config", "branch.main.mergeOptions", "--no-commit --edit");
    vi.stubEnv("GIT_EDITOR", "false");

    expect((await run()).merged).toEqual([itemId]);

    expect(mergeHead()).toBeNull();
    expect(git(dir, "ls-tree", "--name-only", "HEAD", "x.txt")).toBe("x.txt");
  });

  it("never replaces a local file that the project stopped keeping in Git", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    git(dir, "rm", "-q", "--cached", "app.txt");
    commitFile(".gitignore", "app.txt\n");
    fs.writeFileSync(path.join(dir, "app.txt"), "local settings\n");

    await run();

    expect(item().status).toBe("waiting");
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("local settings\n");
  });

  it("waits while another program has a file open, and leaves nothing behind that blocks the next try", async () => {
    beforeGit.run = (args) => {
      if (args[0] !== "merge") return;
      beforeGit.run = null;
      // What Git for Windows does: it puts the known files back and leaves the new ones.
      fs.writeFileSync(path.join(dir, "x.txt"), "feature\n");
      return "error: unable to unlink old 'app.txt': Invalid argument\nMerge with strategy ort failed.";
    };

    await run();

    expect(item()).toMatchObject({ status: "waiting", checkpointSha: null });
    expect(item().lastError).toContain("app.txt");
    expect((await run()).merged).toEqual([itemId]);
  });

  it("waits when the owner saves a file at the moment of the merge that changes it", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    beforeGit.run = (args) => {
      if (args[0] !== "merge") return;
      beforeGit.run = null;
      fs.writeFileSync(path.join(dir, "app.txt"), "owner edit\n");
    };

    await run();

    expect(item()).toMatchObject({ status: "waiting", checkpointSha: null });
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("owner edit\n");
    git(dir, "checkout", "-q", "--", "app.txt");
    expect((await run()).merged).toEqual([itemId]);
  });

  it("puts back an edit that Git was told to overlook when Git gives up the merge of other files", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    git(dir, "update-index", "--assume-unchanged", "README.md");
    fs.writeFileSync(path.join(dir, "README.md"), "the owner's version\n");
    beforeGit.run = (args) => {
      if (args[0] === "merge") fs.writeFileSync(path.join(dir, "app.txt"), "owner edit\n");
    };

    await run();

    expect(item().status).toBe("waiting");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("the owner's version\n");
  });

  it("leaves no half of a merge behind when Git gives up in the middle of it", async () => {
    // Like Git LFS when it cannot get a file.
    git(dir, "config", "filter.big.clean", "cat");
    git(dir, "config", "filter.big.smudge", "false");
    git(dir, "config", "filter.big.required", "true");
    commitFile("both.txt", "1\n2\n3\n4\n5\n");
    git(dir, "checkout", "-q", "-b", "feat/big");
    fs.writeFileSync(path.join(dir, "both.txt"), "from the branch\n2\n3\n4\n5\n");
    fs.writeFileSync(path.join(dir, "app.txt"), "from the branch\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
    fs.writeFileSync(path.join(dir, ".gitattributes"), "z.bin filter=big\n");
    fs.writeFileSync(path.join(dir, "z.bin"), "big\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "big");
    git(dir, "checkout", "-q", "-f", "main");
    commitFile("both.txt", "1\n2\n3\n4\nfrom main\n");
    db.updateMergeItem(itemId, { branchName: "feat/big" });

    const room = makeMergeRoom();
    expect((await run(room)).failed).toEqual([itemId]);

    expect(item().lastError).toBe("Git did not accept this work.");
    expect(room.log.warn.mock.calls.join("\n")).toContain("z.bin");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(path.join(dir, "both.txt"), "utf8")).toBe("1\n2\n3\n4\nfrom main\n");
  });

  it.each([
    "error: unable to unlink old 'x.txt': Invalid argument\nfatal: Could not reset index file to revision.",
    "fatal: x.txt: smudge filter lfs failed",
  ])("puts the files back when Git gives up an undo half way: %s", async (said) => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    verify.run = (cwd) => {
      fs.writeFileSync(path.join(cwd, "README.md"), "owner edit\n");
      return { passed: false, summary: "npm test failed" };
    };
    beforeGit.run = (args) => {
      if (args[0] !== "reset") return;
      beforeGit.run = null;
      fs.writeFileSync(path.join(dir, "app.txt"), "one\n");
      return said;
    };

    await run();

    expect(item().lastError).toContain("could not be taken out of the project");
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("from the branch\n");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("owner edit\n");
  });

  it("keeps a merge that somebody pushed while it was being checked", async () => {
    verify.run = () => {
      if (!exists("x.txt")) return { passed: true, summary: "ok" };
      // What a push leaves behind in the project folder.
      git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      return { passed: false, summary: "npm test failed" };
    };

    expect((await run()).failed).toEqual([itemId]);

    expect(exists("x.txt")).toBe(true);
    expect(item().lastError).toContain("both went online during the check");
    expect(reopened[0]).toContain("fix it forward");
  });

  it("keeps an owner edit that makes an undo impossible", async () => {
    git(dir, "checkout", "-q", "feat/x");
    commitFile("app.txt", "from the branch\n");
    git(dir, "checkout", "-q", "main");
    verify.run = (cwd) => {
      fs.writeFileSync(path.join(cwd, "app.txt"), "one\n");
      return { passed: false, summary: "npm test failed" };
    };

    await run();

    expect(item().lastError).toContain("could not be taken out of the project");
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("one\n");
  });

  it("checks a merge that Git finished after its time was up", async () => {
    beforeGit.run = (args) => (args[0] === "merge" ? TIMED_OUT : undefined);
    await run();
    beforeGit.run = null;
    expect(item()).toMatchObject({ status: "waiting", checkpointSha: before });
    git(dir, "merge", "-q", "--no-ff", "--no-edit", "feat/x");

    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    expect((await run()).failed).toEqual([itemId]);

    expect(head()).toBe(before);
    expect(reopened).toHaveLength(1);
  });

  it("undoes only its own merge when a commit landed right before it", async () => {
    let owner = "";
    beforeGit.run = (args) => {
      if (args[0] !== "merge") return;
      beforeGit.run = null;
      commitFile("owner.txt", "owner\n", "owner commit");
      owner = head();
    };
    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });

    await run();

    expect(head()).toBe(owner);
    expect(item().lastError).toContain("was taken out of the project");
  });

  it("checks a merge that was cut off even when newer commits lie on top of it, and leaves both", async () => {
    git(dir, "merge", "-q", "--no-ff", "--no-edit", "feat/x");
    commitFile("owner.txt", "owner\n");
    const newest = head();
    db.updateMergeItem(itemId, { status: "verifying", checkpointSha: before });
    verify.run = () => ({ passed: false, summary: "npm test failed" });

    expect((await run()).failed).toEqual([itemId]);

    expect(head()).toBe(newest);
    expect(item().lastError).toContain("newer work went in during the check");
  });

  it("checks again later when the owner changes the branch during the checks", async () => {
    verify.run = () => {
      git(dir, "checkout", "-q", "-b", "owner-work", before);
      return { passed: false, summary: "npm test failed" };
    };

    await run();
    expect(item()).toMatchObject({ status: "waiting", checkpointSha: before });
    expect(reopened).toEqual([]);
    expect(head("owner-work")).toBe(before);

    git(dir, "checkout", "-q", "main");
    let checked = 0;
    verify.run = () => ({ passed: (checked += 1) > 0, summary: "All checks passed." });
    expect((await run()).merged).toEqual([itemId]);
    expect(checked).toBe(1);
  });

  it("waits when Git cannot be started, and goes on as soon as it can", async () => {
    beforeGit.run = () => "spawn git ENOENT";
    await run();
    expect(item().status).toBe("waiting");

    beforeGit.run = null;
    expect((await run()).merged).toEqual([itemId]);
  });

  it("merges what is approved again while its earlier merge is being checked", async () => {
    db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
    const room = makeMergeRoom();
    let later = "";
    verify.run = async () => {
      if (later) return { passed: true, summary: "ok" };
      db.updateTask(taskId, { stage: "doing" }, "owner");
      later = git(dir, "commit-tree", "feat/x^{tree}", "-p", "feat/x", "-m", "the requested change");
      git(dir, "update-ref", "refs/heads/feat/x", later);
      db.updateTask(taskId, { stage: "done" }, "owner");
      await enqueueTaskForMergeTrain(room as never, db, taskId);
      return { passed: true, summary: "ok" };
    };

    await run(room);

    expect(git(dir, "branch", "--contains", later)).toContain("main");
    expect(db.getTask(taskId)?.mergeStatus).toBe("merged");
  });

  it("does not send a task back for an earlier merge while its newer work is next in the queue", async () => {
    git(dir, "checkout", "-q", "-b", "fixed", "feat/x");
    commitFile("fixed.txt", "the fix\n");
    git(dir, "checkout", "-q", "main");
    let checks = 0;
    verify.run = (cwd) => {
      checks += 1;
      if (checks === 1) {
        db.updateTask(taskId, { stage: "doing" }, "owner");
        git(dir, "update-ref", "refs/heads/feat/x", "fixed");
        db.updateTask(taskId, { stage: "done" }, "owner");
        db.enqueueMergeItem({ projectId: "proj_m", taskId, environmentId: "env_x", branchName: "feat/x" });
      }
      const broken = fs.existsSync(path.join(cwd, "x.txt")) && !fs.existsSync(path.join(cwd, "fixed.txt"));
      return { passed: !broken, summary: "npm test failed" };
    };

    const res = await run();

    expect(res.failed).toEqual([itemId]);
    expect(res.merged).toHaveLength(1);
    expect(reopened).toEqual([]);
    expect(db.getTask(taskId)).toMatchObject({ stage: "done", mergeStatus: "merged" });
    expect(fs.existsSync(path.join(dir, "fixed.txt"))).toBe(true);
  });

  it("keeps approved work on the list while the project folder is away", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
    db.updateProjectProfile({ projectId: "proj_m", sourcePath: path.join(dir, "away") });
    const room = makeMergeRoom();

    const queued = await enqueueTaskForMergeTrain(room as never, db, taskId);
    expect(queued).not.toBeNull();
    await run(room);
    expect(db.getMergeItem(queued!.id)?.status).toBe("waiting");

    db.updateProjectProfile({ projectId: "proj_m", sourcePath: dir });
    expect((await run(room)).merged).toEqual([queued!.id]);
  });

  /** A host whose folder for every task is `folder`. */
  const makeRoomAt = (folder: string) => {
    const room = makeMergeRoom();
    Object.assign(room.sdk.environments, { get: vi.fn(async () => ({ id: "env_main", path: folder })) });
    return room;
  };

  it("has nothing to merge for work that was done in the project folder itself", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { environmentId: "env_main", branchName: "main" }, "owner");

    expect(await enqueueTaskForMergeTrain(makeRoomAt(dir) as never, db, taskId)).toBeNull();

    expect(db.listMergeQueue("proj_m")).toEqual([]);
    expect(db.getTask(taskId)?.mergeStatus).toBe("no_changes");
  });

  it("does not lose work that is approved while the owner looks at its branch in the project folder", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
    git(dir, "checkout", "-q", "feat/x");
    const room = makeMergeRoom();

    const queued = await enqueueTaskForMergeTrain(room as never, db, taskId);
    await run(room);

    expect(db.listMergeQueue("proj_m")).toMatchObject([
      { status: "waiting", lastError: "The project folder is open on the copy with this work itself." },
    ]);
    git(dir, "checkout", "-q", "main");
    expect((await run(room)).merged).toEqual([queued?.id]);
    expect(exists("x.txt")).toBe(true);
  });

  it("has nothing to merge in a project that has no commit yet", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { environmentId: "env_main", branchName: "main" }, "owner");
    const fresh = path.join(dir, "fresh");
    git(dir, "init", "-q", "-b", "main", fresh);
    db.updateProjectProfile({ projectId: "proj_m", sourcePath: fresh });

    expect(await enqueueTaskForMergeTrain(makeRoomAt(fresh) as never, db, taskId)).toBeNull();

    expect(db.listMergeQueue("proj_m")).toEqual([]);
  });

  it("does not send a task back when the owner pauses the project during the check, and tells the owner", async () => {
    verify.run = (cwd) => {
      db.updateProjectProfile({ projectId: "proj_m", pausedByOwner: true });
      return { passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" };
    };
    const room = makeMergeRoom();

    expect((await run(room)).failed).toEqual([itemId]);

    expect(reopened).toEqual([]);
    expect(db.getTask(taskId)?.stage).toBe("done");
    expect(sentTexts(room)).toEqual([]);
    expect(room.realtime.publish).toHaveBeenCalledWith("owner-attention", expect.objectContaining({ taskId }));
  });

  it("never starts a task again that the owner stopped", async () => {
    db.updateTask(taskId, { stage: "blocked", blockedKind: "owner_hold", blockedReason: "Stopped" }, "owner");
    itemId = db.enqueueMergeItem({
      projectId: "proj_m",
      taskId,
      environmentId: "env_x",
      branchName: "feat/x",
      targetBranch: "main",
    }).id;
    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    const room = makeMergeRoom();

    expect((await run(room)).failed).toEqual([itemId]);

    expect(reopened).toEqual([]);
    expect(db.getTask(taskId)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(sentTexts(room)[0]).toContain("on hold");
  });

  it("tells the Project GM when the check fails for work whose task was deleted", async () => {
    db.deleteTask(taskId);
    verify.run = () => ({ passed: !exists("x.txt"), summary: "npm test failed", output: "expected 2 to be 3" });
    const room = makeMergeRoom();

    expect((await run(room)).failed).toEqual([itemId]);

    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("deleted");
    expect(sentTexts(room)[0]).toContain("expected 2 to be 3");
  });

  /** One more finished task whose branch is queued. */
  const addItem = (branchName: string, { projectId = "proj_m", targetBranch = "main" } = {}) => {
    const task = db.createTask({ projectId, title: `Task of ${branchName}` });
    db.updateTask(task.id, { stage: "done" }, "owner");
    const environmentId = `env_${task.id}`;
    return db.enqueueMergeItem({ projectId, taskId: task.id, environmentId, branchName, targetBranch }).id;
  };
  const exists = (name: string) => fs.existsSync(path.join(dir, name));

  it("merges one after the other when two projects stand in one repository", async () => {
    db.syncProjects([
      { id: "proj_m", name: "Merge", kind: "standard" },
      { id: "proj_2", name: "Second", kind: "standard" },
    ]);
    fs.mkdirSync(path.join(dir, "docs"));
    db.updateProjectProfile({ projectId: "proj_2", sourcePath: path.join(dir, "docs"), status: "active" });
    const second = addItem("feat/y", { projectId: "proj_2" });
    const others: Array<ReturnType<typeof run>> = [];
    verify.run = async () => {
      if (!exists("x.txt")) return { passed: true, summary: "ok" };
      const merged = head();
      others.push(processMergeQueueForProject(makeMergeRoom() as never, db, "proj_2"));
      const other = () => expect(head()).not.toBe(merged);
      await vi.waitFor(other, { timeout: 5_000, interval: 250 }).catch(() => undefined);
      return { passed: false, summary: "npm test failed" };
    };

    expect((await run()).failed).toEqual([itemId]);

    expect((await others[0]!).merged).toEqual([second]);
    expect([exists("x.txt"), exists("y.txt")]).toEqual([false, true]);
  });

  describe("tells somebody when finished work waits for long", () => {
    const runAtMinutes = async (room: ReturnType<typeof makeMergeRoom>, ...minutes: number[]) => {
      const start = Date.now();
      for (const minute of minutes) await run(room, start + minute * 60_000);
    };

    it("the owner, once, when the team may not act", async () => {
      db.updateProjectProfile({ projectId: "proj_m", autonomyMode: "supervised" });
      fs.writeFileSync(path.join(dir, "app.txt"), "owner edit\n");
      const room = makeMergeRoom();

      await runAtMinutes(room, 0, 5, 11, 12, 13);

      const told = room.realtime.publish.mock.calls.filter(([kind]) => kind === "owner-attention");
      expect(told).toHaveLength(1);
      expect(told[0]![1]).toMatchObject({
        taskId,
        title: expect.stringContaining("Feature X"),
        reason: expect.stringContaining("changes that are not saved in Git"),
      });
      expect(sentTexts(room)).toEqual([]);
    });

    it("the Project GM, once per reason, when two pieces of work wait for different things", async () => {
      git(dir, "branch", "dev");
      git(dir, "checkout", "-q", "-b", "owner-work");
      addItem("feat/y", { targetBranch: "dev" });
      const room = makeMergeRoom();

      await runAtMinutes(room, 0, 11, 12, 13);

      expect(sentTexts(room)).toHaveLength(2);
      // The finished tasks have to do nothing for it.
      expect(sentTexts(room).join()).not.toContain("request_revision");
    });

    it("the Project GM, when the project folder is gone", async () => {
      db.updateProjectProfile({ projectId: "proj_m", sourcePath: path.join(dir, "away") });
      const room = makeMergeRoom();

      await runAtMinutes(room, 0, 11, 12);

      expect(item().status).toBe("waiting");
      expect(sentTexts(room)).toHaveLength(1);
      expect(sentTexts(room)[0]).toContain("folder was not found");
      db.updateProjectProfile({ projectId: "proj_m", sourcePath: dir });
      expect((await run(room)).merged).toEqual([itemId]);
    });
  });

  it("knows that work which it could not merge arrived inside another branch", async () => {
    db.updateMergeItem(itemId, { status: "failed", lastError: "Git did not accept this merge" });
    git(dir, "checkout", "-q", "-b", "feat/z", "feat/x");
    commitFile("z.txt", "builds on x\n");
    git(dir, "checkout", "-q", "main");
    addItem("feat/z");

    await run();

    expect(item()).toMatchObject({ status: "merged", lastError: "" });
  });

  it("knows that somebody merged a conflicting branch by hand", async () => {
    db.updateMergeItem(itemId, { status: "conflict", conflictFiles: ["app.txt"] });
    const room = makeMergeRoom();
    await run(room);
    expect(item().status).toBe("conflict");

    git(dir, "merge", "-q", "--no-ff", "-m", "by hand", "feat/x");
    await run(room);

    expect(item()).toMatchObject({ status: "merged", conflictFiles: [] });
    expect(room.realtime.publish).toHaveBeenCalledWith("state-changed", expect.anything());
  });

  it("does not send the whole board again every minute while work goes on waiting", async () => {
    fs.writeFileSync(path.join(dir, "app.txt"), "owner edit\n");
    const first = makeMergeRoom();
    await run(first);
    expect(first.realtime.publish).toHaveBeenCalledWith("state-changed", expect.anything());
    const aMinuteLater = makeMergeRoom();

    await run(aMinuteLater);

    expect(item().status).toBe("waiting");
    expect(aMinuteLater.realtime.publish).not.toHaveBeenCalled();
  });

  it("asks Git once a minute, and not once per piece of waiting work, whether the folder is ready", async () => {
    addItem("feat/y");
    addItem("feat/y");
    fs.writeFileSync(path.join(dir, "app.txt"), "owner edit\n");
    await run();
    expect(db.listOpenMergeItems("proj_m").map((m) => m.status)).toEqual(["waiting", "waiting", "waiting"]);
    let looks = 0;
    beforeGit.run = (args) => {
      if (args.includes("status")) looks += 1;
    };

    await run();

    expect(looks).toBe(1);
    git(dir, "checkout", "-q", "--", "app.txt");
    expect((await run()).merged).toHaveLength(3);
  });

  it("does not count work as merged that was in the project already", async () => {
    git(dir, "merge", "-q", "--no-ff", "-m", "by hand", "feat/x");

    expect((await run()).merged).toEqual([itemId]);

    expect(db.getSnapshot().activity.map((a) => a.kind)).not.toContain("merge_train_merged");
  });

  it("says once that the owner's check gives no result, because merges then go in unchecked", async () => {
    addItem("feat/y");
    const summary = "Not verified (npm test): its packages are not installed in this checkout.";
    verify.run = () => ({ ran: false, passed: false, summary });
    const room = makeMergeRoom();

    expect((await run(room)).merged).toHaveLength(2);

    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("packages are not installed");
  });

  it("tells the agent what the check printed and how to see the failure in its own worktree", async () => {
    verify.run = () => ({ passed: !exists("x.txt"), summary: "npm test failed", output: "expected 2 to be 3" });

    expect((await run()).failed).toEqual([itemId]);

    expect(reopened[0]).toContain("expected 2 to be 3");
    expect(reopened[0]).toContain("`git merge main`");
  });

  it("does not send work back because a package that it adds is not installed in the project folder yet", async () => {
    verify.run = () => ({
      passed: !exists("x.txt"),
      summary: "npm test failed. Not installed here: left-pad.",
      missingPackages: exists("x.txt") ? ["left-pad"] : undefined,
    });
    const room = makeMergeRoom();

    expect((await run(room)).merged).toEqual([itemId]);

    expect(exists("x.txt")).toBe(true);
    expect(reopened).toEqual([]);
    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("Not installed here: left-pad");
  });

  it("lets only a check that the owner chose decide about a merge, not one that a plan found in the project", async () => {
    commitFile("package.json", '{"scripts":{"test":"vitest"}}');
    db.updateProjectProfile({ projectId: "proj_m", verifyCommands: [] });
    const room = makeMergeRoom();
    await bootstrapGoalPlan(room as never, db, { projectId: "proj_m", goal: "Ship it" });
    expect(db.getProject("proj_m")?.verifyCommands).toEqual(["npm test"]);
    verify.run = () =>
      exists("x.txt") ? { passed: false, summary: "npm test failed" } : { passed: true, summary: "ok" };

    expect((await run(room)).merged).toEqual([itemId]);

    expect(exists("x.txt")).toBe(true);
    expect(reopened).toEqual([]);
    expect(sentTexts(room).join()).toContain("npm test failed");
  });

  it("gives an Arabic owner the reason in Arabic and not what Git or the check printed", async () => {
    db.setLocale("ar");
    db.updateProjectProfile({ projectId: "proj_m", autonomyMode: "supervised" });
    makeConflict();
    const second = addItem("feat/y");
    verify.run = () => ({ passed: !exists("y.txt"), summary: "Verification failed (npm test, exit 1)." });

    await run();

    expect(item().lastError).toBe("تغيّرت الملفات نفسها في عمل آخر: \u2068app.txt\u2069");
    expect(db.getMergeItem(second)?.lastError).toBe("أُخرج هذا العمل من المشروع. لم ينجح هذا الفحص: \u2068npm test\u2069");
  });

  it("ends a merge that is still being checked before the owner's rollback of a night", async () => {
    db.updateProjectMemoryCheckpoint("proj_m", { ref: "refs/executive-center/night", sha: before, createdAt: 1 });
    let finish = () => undefined as unknown;
    verify.run = (_cwd, signal) =>
      new Promise((resolve) => {
        finish = () => resolve({ passed: true, summary: "ok" });
        signal?.addEventListener("abort", () => resolve({ ran: false, passed: false, summary: "stopped" }));
      });
    const running = run().catch(() => undefined);
    await vi.waitFor(() => expect(item().status).toBe("verifying"), { timeout: 60_000 });

    expect((await rollbackProjectToOvernightCheckpoint(makeMergeRoom() as never, db, "proj_m")).ok).toBe(true);

    finish();
    await running;
    expect(head()).toBe(before);
    expect(item().status).not.toBe("merged");
  });

  it("still merges the last work of a completed project", async () => {
    db.updateProjectProfile({ projectId: "proj_m", status: "completed" });
    const room = makeMergeRoom();

    await runWatchdogSweep({ ...room, log: { ...room.log, debug: vi.fn() } } as never, db);

    await vi.waitFor(() => expect(item().status).toBe("merged"), { timeout: 60_000 });
  });

  it("tells the manager at the final audit which finished work the project does not have", async () => {
    db.updateProjectProfile({ projectId: "proj_m", ultimateGoal: "Ship it" });
    db.updateTask(taskId, { branchName: "feat/x" }, "owner");
    db.updateMergeItem(itemId, { status: "conflict" });
    const room = makeMergeRoom();

    expect(await verifyGoalCompletionOrContinue(room as never, db, "proj_m")).toEqual({ audited: true });

    expect(sentTexts(room)[0]).toContain("Feature X (branch feat/x)");
  });

  describe("with the task's own worktree", () => {
    let room: ReturnType<typeof makeMergeRoom>;
    let worktree = "";
    const commit = vi.fn();
    const inWorktree = (...args: string[]) => git(worktree, ...args);
    const write = (name: string, text: string) => fs.writeFileSync(path.join(worktree, name), text);
    const saveInWorktree = (name: string, text = `${name}\n`) => {
      write(name, text);
      inWorktree("add", name);
      inWorktree("commit", "-q", "-m", name);
    };

    beforeEach(() => {
      worktree = `${dir}-wt`;
      git(dir, "worktree", "add", "-q", worktree, "feat/x");
      db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
      commit.mockReset().mockImplementation(async () => {
        inWorktree("add", "-A");
        inWorktree("commit", "-q", "-m", "automatic commit");
        return { ok: true };
      });
      room = makeMergeRoom();
      Object.assign(room.sdk.environments, {
        get: vi.fn(async () => ({ id: "env_x", path: worktree })),
        commit,
      });
    });

    it("saves what the agent did not commit, merges it and leaves the worktree to the later clean-up", async () => {
      write("late.txt", "not committed\n");

      expect((await run(room)).merged).toEqual([itemId]);

      expect(commit).toHaveBeenCalledTimes(1);
      expect(exists("late.txt")).toBe(true);
      expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    });

    it("saves a new file of the agent although the owner's Git settings hide such files", async () => {
      git(dir, "config", "status.showUntrackedFiles", "no");
      write("late.txt", "not committed\n");

      expect((await run(room)).merged).toEqual([itemId]);

      expect(exists("late.txt")).toBe(true);
    });

    it("does not call work merged of which only a pointer would arrive", async () => {
      fs.appendFileSync(path.join(dir, ".git", "config"), "[diff]\n\tignoreSubmodules = all\n");
      const app = path.join(worktree, "app");
      fs.mkdirSync(app);
      git(app, "init", "-q");
      write("app/main.ts", "the work\n");
      git(app, "add", ".");
      git(app, "-c", "user.name=Agent", "-c", "user.email=agent@local.test", "commit", "-q", "-m", "app");

      expect((await run(room)).failed).toEqual([itemId]);

      expect(item().lastError).toContain("app");
      expect(sentTexts(room)[0]).toContain("inner .git folder");
      expect(room.sdk.environments.delete).not.toHaveBeenCalled();

      // A submodule is meant to be a pointer.
      write(".gitmodules", '[submodule "app"]\n\tpath = app\n\turl = ../app\n');
      db.updateMergeItem(itemId, { status: "queued" });
      expect((await run(room)).merged).toEqual([itemId]);
    });

    it("merges the branch that the agent went on with instead of the recorded one", async () => {
      inWorktree("checkout", "-q", "-b", "better-name");
      saveInWorktree("better.txt");

      expect((await run(room)).merged).toEqual([itemId]);

      expect(exists("better.txt")).toBe(true);
      expect(item().branchName).toBe("better-name");
      expect(db.getTask(taskId)?.branchName).toBe("better-name");
    });

    it("keeps commits that the agent made on no branch at all", async () => {
      inWorktree("checkout", "-q", "--detach");
      saveInWorktree("loose.txt");
      const loose = inWorktree("rev-parse", "HEAD");

      expect((await run(room)).merged).toEqual([itemId]);

      expect(exists("loose.txt")).toBe(true);
      expect(head("feat/x")).toBe(loose);
    });

    it("merges the branch on which Cloudroom saved the work of a worktree that it removed", async () => {
      inWorktree("checkout", "-q", "--detach");
      saveInWorktree("loose.txt");
      git(dir, "branch", "cloudroom/saved-env_x", inWorktree("rev-parse", "HEAD"));
      git(dir, "worktree", "remove", "--force", worktree);
      const parked = async () => Promise.reject(new Error("409 environment_parked"));
      Object.assign(room.sdk.environments, {
        get: vi.fn(async () => ({ id: "env_x", path: worktree, branchName: "cloudroom/saved-env_x" })),
        status: vi.fn(parked),
        commit: vi.fn(parked),
      });

      expect((await run(room)).merged).toEqual([itemId]);

      expect(exists("loose.txt")).toBe(true);
    });

    it("waits while nobody can tell what its worktree still holds", async () => {
      write("late.txt", "not committed\n");
      const reachable = { ...room.sdk.environments };
      const away = async () => Promise.reject(new Error("Host is not connected"));
      Object.assign(room.sdk.environments, { get: vi.fn(away), status: vi.fn(away), commit: vi.fn(away) });

      expect((await run(room)).merged).toEqual([]);

      expect(head()).toBe(before);
      expect(item()).toMatchObject({ status: "waiting", lastError: "Nobody can tell yet whether all files of this work are saved." });
      expect(room.log.warn.mock.calls.join("\n")).toContain("Host is not connected");
      Object.assign(room.sdk.environments, reachable);
      expect((await run(room, Date.now() + 3 * 60_000)).merged).toEqual([itemId]);
      expect(exists("late.txt")).toBe(true);
    });

    it("does not take a branch of the same name for the work of a task that came from another project", async () => {
      git(dir, "worktree", "remove", "--force", worktree);
      fs.cpSync(template, worktree, { recursive: true });
      inWorktree("checkout", "-q", "feat/x");
      saveInWorktree("elsewhere.txt");

      expect((await run(room)).failed).toEqual([itemId]);

      expect(head()).toBe(before);
      expect(item().lastError).toBe("This work was done in the folder of another project.");
      expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    });

    it("does not call work merged while its worktree still holds more of it", async () => {
      db.updateMergeItem(itemId, { status: "conflict", conflictFiles: ["app.txt"] });
      git(dir, "merge", "-q", "--no-ff", "-m", "by hand", "feat/x");
      write("late.txt", "not saved yet\n");

      await run(room);
      expect(item().status).toBe("conflict");

      inWorktree("clean", "-q", "-f");
      const reachable = { ...room.sdk.environments };
      const away = async () => Promise.reject(new Error("Host is not connected"));
      Object.assign(room.sdk.environments, { get: vi.fn(away), status: vi.fn(away) });
      await run(room);
      expect(item().status).toBe("conflict");

      Object.assign(room.sdk.environments, reachable);
      await run(room);
      expect(item().status).toBe("merged");
    });

    it("merges both branches when the work is on two", async () => {
      inWorktree("checkout", "-q", "-b", "other-way", "main");
      saveInWorktree("other.txt");

      expect((await run(room)).merged).toEqual([itemId]);

      expect([exists("x.txt"), exists("other.txt")]).toEqual([true, true]);
      expect(sentTexts(room)).toEqual([]);
    });

    it("does not guess when two branches of the same work do not fit together", async () => {
      inWorktree("checkout", "-q", "-b", "other-way", "main");
      saveInWorktree("x.txt", "another way\n");

      expect((await run(room)).failed).toEqual([itemId]);

      expect(item().lastError).toBe("Only a part of this work is in the project. The rest is in another copy.");
      expect(sentTexts(room)[0]).toContain("- feat/x: conflicts in x.txt");
      expect(git(dir, "status", "--porcelain")).toBe("");
    });

    it("never commits conflict markers that a stopped agent left behind", async () => {
      saveInWorktree("app.txt", "from the branch\n");
      commitFile("app.txt", "from main\n");
      const unchanged = head();
      expect(() => inWorktree("merge", "-q", "main")).toThrow();

      expect((await run(room)).conflicted).toEqual([itemId]);

      expect(commit).not.toHaveBeenCalled();
      expect(item().status).toBe("resolving_conflict");
      expect(room.sdk.threads.spawn.mock.calls[0]![0].prompt).toContain("never finished");

      db.updateMergeItem(itemId, { status: "queued", resolverThreadId: null });
      expect((await run(room)).conflicted).toEqual([itemId]);
      expect(commit).not.toHaveBeenCalled();
      expect(item()).toMatchObject({ status: "conflict", conflictFiles: ["app.txt"] });
      expect(head()).toBe(unchanged);
      expect(sentTexts(room)[0]).toContain("never finished");

      write("app.txt", "both\n");
      inWorktree("commit", "-q", "-am", "finished by hand");
      db.updateMergeItem(itemId, { status: "queued" });
      expect((await run(room)).merged).toEqual([itemId]);
    });

    it("neither commits nor removes the project folder when the task worked there itself", async () => {
      Object.assign(room.sdk.environments, { get: vi.fn(async () => ({ id: "env_x", path: dir })) });
      fs.writeFileSync(path.join(dir, "app.txt"), "unsaved owner edit\n");

      await run(room);

      expect(item().status).toBe("waiting");
      expect(commit).not.toHaveBeenCalled();
      git(dir, "checkout", "--", "app.txt");
      expect((await run(room)).merged).toEqual([itemId]);
      expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    });

    it("keeps the worktree of a task that is not finished", async () => {
      db.updateTask(taskId, { stage: "review" }, "owner");
      itemId = db.enqueueMergeItem({
        projectId: "proj_m",
        taskId,
        environmentId: "env_x",
        branchName: "feat/x",
        targetBranch: "main",
      }).id;

      expect((await run(room)).merged).toEqual([itemId]);

      expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    });

    it("does not call work merged that got more commits while its merge was being checked", async () => {
      verify.run = () => {
        if (!fs.existsSync(path.join(worktree, "later.txt"))) saveInWorktree("later.txt");
        return { passed: true, summary: "ok" };
      };

      expect((await run(room)).merged).toEqual([itemId]);

      expect(exists("later.txt")).toBe(true);
      const kinds = db.getSnapshot().activity.map((a) => a.kind).reverse();
      expect(kinds.filter((kind) => /merge_train_(more_work|merged)/.test(kind))).toEqual([
        "merge_train_more_work",
        "merge_train_merged",
      ]);
    });

    it("does not ask the host for a commit message every minute while the commit cannot work", async () => {
      write("late.txt", "not committed\n");
      commit.mockImplementation(async () => {
        throw new Error(`pre-commit hook failed after ${commit.mock.calls.length} seconds`);
      });
      const start = Date.now();
      for (let minute = 0; minute < 60; minute += 5) await run(room, start + minute * 60_000);

      expect(item()).toMatchObject({ status: "waiting", lastError: "Not all files of this work are saved yet." });
      expect(room.log.warn.mock.calls.join("\n")).toContain("pre-commit hook failed");
      expect(commit.mock.calls.length).toBeLessThan(8);
      expect(sentTexts(room)).toHaveLength(1);

      // The owner's Retry does not wait.
      commit.mockClear();
      db.updateMergeItem(itemId, { status: "queued" });
      await run(room, start + 60 * 60_000);
      expect(commit).toHaveBeenCalledTimes(1);
    });

    it("does not merge unfinished work when its task went back to work after a reload", async () => {
      verify.run = (_cwd, signal) =>
        new Promise((resolve) =>
          signal?.addEventListener("abort", () => resolve({ ran: false, passed: false, summary: "stopped" })),
        );
      const cutOff = run(room);
      await vi.waitFor(() => expect(item().status).toBe("verifying"), { timeout: 60_000 });
      clearMergeTrainState();
      await expect(cutOff).rejects.toThrow();
      db.updateTask(taskId, { stage: "doing" }, "owner");
      saveInWorktree("half.txt");
      write("draft.txt", "being written right now\n");
      let checks = 0;
      verify.run = () => {
        checks += 1;
        return { passed: true, summary: "ok" };
      };

      expect((await run(room)).merged).toEqual([itemId]);

      expect(checks).toBe(1);
      expect(commit).not.toHaveBeenCalled();
      expect(exists("half.txt")).toBe(false);
      expect(room.sdk.environments.delete).not.toHaveBeenCalled();
    });

    it("forgets a merge that a reload cut off before it happened when its task went back to work", async () => {
      db.updateMergeItem(itemId, { status: "merging", checkpointSha: before });
      db.updateTask(taskId, { stage: "doing" }, "owner");

      await run(room, Date.now() + 6 * 60_000);

      expect(db.getMergeItem(itemId)).toBeNull();
      expect(db.getTask(taskId)?.mergeStatus).toBe("none");
      expect(commit).not.toHaveBeenCalled();
      expect(head()).toBe(before);
    });
  });

  it("does not start a second conflict resolver when the plugin closes while the first one starts", async () => {
    makeConflict();
    const room = makeMergeRoom();
    const isResolver = (args: { title?: string }) => Boolean(args.title?.startsWith("[Conflict Resolver]"));
    let started: (chat: { id: string }) => void = () => undefined;
    const spawn = vi.fn((args: { title?: string }) =>
      isResolver(args)
        ? new Promise<{ id: string }>((resolve) => (started = resolve))
        : Promise.resolve({ id: "thr_gm" }),
    );
    room.sdk.threads.spawn = spawn;
    const cutOff = run(room);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1), { timeout: 60_000 });
    clearMergeTrainState();
    started({ id: "thr_first" });
    await expect(cutOff).rejects.toThrow();

    expect(item()).toMatchObject({ status: "resolving_conflict", attempts: 1 });
    const later = Date.now() + 20 * 60_000;
    await recoverStaleConflictResolvers(room as never, db, "proj_m", later);
    expect((await run(room, later)).conflicted).toEqual([itemId]);

    expect(spawn.mock.calls.filter(([args]) => isResolver(args))).toHaveLength(1);
    expect(item().status).toBe("conflict");
  });

  it("keeps the one try of a conflict resolver when no chat could be started", async () => {
    makeConflict();
    const room = makeMergeRoom();
    room.sdk.threads.spawn = vi.fn(async () => {
      throw new Error("no provider is available");
    });

    expect((await run(room)).conflicted).toEqual([itemId]);

    expect(item()).toMatchObject({ status: "conflict", attempts: 0, resolverThreadId: null });
  });

  it("stops a conflict resolver whose task went back to work while its chat started", async () => {
    makeConflict();
    const room = makeMergeRoom();
    room.sdk.threads.spawn = vi.fn(async () => {
      db.updateTask(taskId, { stage: "doing" }, "owner");
      return { id: "thr_late" };
    });

    await run(room);

    await vi.waitFor(() => expect(room.sdk.threads.stop).toHaveBeenCalledWith({ threadId: "thr_late" }));
    expect(db.getMergeItem(itemId)).toBeNull();
  });

  it("goes on when a submodule stands on another commit", async () => {
    const sub = path.join(dir, "lib");
    fs.mkdirSync(sub);
    git(sub, "init", "-q", "--template=", "-b", "main");
    git(sub, "-c", "user.name=T", "-c", "user.email=t@l", "commit", "-q", "--allow-empty", "-m", "one");
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${git(sub, "rev-parse", "HEAD")},lib`);
    git(dir, "commit", "-q", "-m", "submodule");
    git(sub, "-c", "user.name=T", "-c", "user.email=t@l", "commit", "-q", "--allow-empty", "-m", "two");
    const subHead = git(sub, "rev-parse", "HEAD");

    expect((await run()).merged).toEqual([itemId]);
    expect(git(sub, "rev-parse", "HEAD")).toBe(subHead);
  });
});

describe("the queue of finished work", () => {
  let dir = "";
  let sqlite: InstanceType<typeof Database>;
  let db: ExecutiveCenterDb;
  let taskId = "";
  let itemId = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-atk-q-"));
    sqlite = new Database(":memory:");
    db = new ExecutiveCenterDb(sqlite);
    ({ taskId, itemId } = setUpMergeProject(db, dir));
  });

  afterEach(() => {
    cancelAllAutoSwarmTimers();
    clearMergeTrainState();
    sqlite.close();
    fs.rmSync(dir, PATIENTLY);
  });

  const queueAgain = (targetBranch = "main") =>
    db.enqueueMergeItem({ projectId: "proj_m", taskId, environmentId: "env_x", branchName: "feat/x", targetBranch });

  it("holds approved work before the approval waits for anything", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { stage: "review", environmentId: "env_x", branchName: "feat/x" }, "owner");
    const room = makeMergeRoom();
    const never = () => new Promise<never>(() => undefined);
    room.sdk.threads.send = vi.fn(never);
    room.sdk.threads.get = vi.fn(never);
    room.sdk.threads.spawn = vi.fn(never);

    void approveTask(room as never, db, taskId, "Looks good").catch(() => undefined);

    await vi.waitFor(() => expect(db.getTask(taskId)?.stage).toBe("done"));
    expect(db.findActiveMergeForTask(taskId)).toMatchObject({ branchName: "feat/x", status: "queued" });
  });

  it("does not queue work that goes back to its agent while the host looks up its branch", async () => {
    db.deleteMergeItem(itemId);
    const room = makeMergeRoom();
    room.sdk.threads.get = vi.fn(async () => {
      db.updateTask(taskId, { stage: "doing" }, "owner");
      return { id: "thr_x", status: "idle", environmentId: "env_x", environmentBranchName: "feat/x" };
    });
    db.updateTask(taskId, { activeThreadId: "thr_x", environmentId: null, branchName: null }, "owner");

    expect(await enqueueTaskForMergeTrain(room as never, db, taskId)).toBeNull();

    expect(db.getTask(taskId)).toMatchObject({ stage: "doing", branchName: "feat/x" });
    expect(db.listOpenMergeItems("proj_m")).toEqual([]);
  });

  it("takes work off the queue when its task goes back to work, and puts it on again when it is done", () => {
    for (const status of ["queued", "waiting", "resolving_conflict"] as const) {
      const { id } = queueAgain();
      db.updateMergeItem(id, { status });

      db.updateTask(taskId, { stage: "doing" }, "owner");

      expect(db.getMergeItem(id)).toBeNull();
      expect(db.getTask(taskId)?.mergeStatus).toBe("none");
      db.updateTask(taskId, { stage: "done" }, "owner");
    }
    expect(queueAgain().status).toBe("queued");
    expect(db.getSnapshot().activity.filter((a) => a.kind === "merge_train_withdrawn")).toHaveLength(3);
  });

  it("stops the conflict resolver before the task gets its worktree back", async () => {
    db.updateMergeItem(itemId, { status: "resolving_conflict", resolverThreadId: "thr_resolver", attempts: 1 });
    db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
    const room = makeMergeRoom();

    await requestTaskChanges(room as never, db, taskId, "Use the new colours", { actor: "owner" });

    expect(room.sdk.threads.stop).toHaveBeenCalledWith({ threadId: "thr_resolver" });
    expect(db.getTask(taskId)?.stage).toBe("doing");
    expect(db.getMergeItem(itemId)).toBeNull();
  });

  describe("behind a conflict resolver", () => {
    const minutes = (n: number) => Date.now() + n * 60_000;
    let room: ReturnType<typeof makeMergeRoom>;
    const recover = (now: number) => recoverStaleConflictResolvers(room as never, db, "proj_m", now);

    beforeEach(() => {
      room = makeMergeRoom();
      // Nothing may merge here: these tests are about the wait for the resolver.
      db.updateProjectProfile({ projectId: "proj_m", sourcePath: path.join(dir, "away") });
      db.updateMergeItem(itemId, { status: "resolving_conflict", resolverThreadId: "thr_resolver", attempts: 1 });
    });

    it("waits while nobody can tell whether the resolver is still at work", async () => {
      room.sdk.threads.get = vi.fn(async () => {
        throw new Error("Room request timed out");
      });

      expect(await recover(minutes(20))).toEqual([]);
      expect(db.getMergeItem(itemId)?.status).toBe("resolving_conflict");
      expect(await recover(minutes(70))).toEqual([itemId]);
    });

    it("stops a resolver that does not end, and goes on without it", async () => {
      room.sdk.threads.get = vi.fn(async () => ({ id: "thr_resolver", status: "active" }));

      expect(await recover(minutes(50))).toEqual([]);
      expect(room.sdk.threads.stop).not.toHaveBeenCalled();
      expect(await recover(minutes(70))).toEqual([itemId]);

      await vi.waitFor(() => expect(room.sdk.threads.stop).toHaveBeenCalledWith({ threadId: "thr_resolver" }));
      expect(db.getMergeItem(itemId)?.resolverThreadId).toBeNull();
    });

    it("leaves a merge alone whose resolver ended during the look", async () => {
      room.sdk.threads.get = vi.fn(async () => {
        db.updateMergeItem(itemId, { status: "merged", resolverThreadId: null });
        return { id: "thr_resolver", status: "idle" };
      });

      expect(await recover(minutes(20))).toEqual([]);
      expect(db.getMergeItem(itemId)?.status).toBe("merged");
    });
  });

  it("leaves a merge alone that is running or in conflict when its task goes back to work", () => {
    for (const status of ["merging", "verifying", "conflict"] as const) {
      db.updateMergeItem(itemId, { status });
      db.updateTask(taskId, { stage: "doing" }, "owner");
      expect(db.getMergeItem(itemId)?.status).toBe(status);
      expect(db.getTask(taskId)?.mergeStatus).toBe(status);
      db.updateTask(taskId, { stage: "done" }, "owner");
    }
  });

  it("keeps what the owner chose to merge before the task was finished", () => {
    db.updateTask(taskId, { stage: "review" }, "owner");
    const { id } = queueAgain();
    for (const stage of ["doing", "review", "done"] as const) db.updateTask(taskId, { stage }, "owner");
    expect(db.getMergeItem(id)?.status).toBe("queued");
  });

  it("takes unfinished work off the queue with its task and keeps finished work", () => {
    db.deleteTask(taskId);
    expect(db.getMergeItem(itemId)?.status).toBe("queued");

    const draft = db.createTask({ projectId: "proj_m", title: "Draft" });
    db.updateTask(draft.id, { stage: "doing" }, "owner");
    const early = db.enqueueMergeItem({
      projectId: "proj_m",
      taskId: draft.id,
      environmentId: "env_d",
      branchName: "feat/draft",
    });
    db.deleteTask(draft.id);
    expect(db.getMergeItem(early.id)).toBeNull();
  });

  it("shows the latest work of a task and not an earlier merge that ends later", () => {
    db.updateMergeItem(itemId, { status: "verifying" });
    const second = queueAgain();
    expect(second.id).not.toBe(itemId);

    db.updateMergeItem(itemId, { status: "merged" });

    expect(db.getTask(taskId)?.mergeStatus).toBe("queued");
  });

  it("keeps work that is not in its project yet on the list, however much was merged since", () => {
    db.updateMergeItem(itemId, { status: "waiting" });
    for (let n = 0; n < 130; n += 1) {
      const task = db.createTask({ projectId: "proj_m", title: `Merged ${n}` });
      db.updateTask(task.id, { stage: "done" }, "owner");
      const environmentId = `env_${n}`;
      const { id } = db.enqueueMergeItem({ projectId: "proj_m", taskId: task.id, environmentId, branchName: `b${n}` });
      db.updateMergeItem(id, { status: "merged" });
    }

    const board = db.getSnapshot();

    expect(board.mergeQueue?.map((m) => m.id)).toContain(itemId);
    expect(board.orchestrationScorecard?.mergedCount).toBe(130);
  });

  it("aims at the branch of today when a task is approved again after a conflict, but not at a second click", () => {
    expect(queueAgain("owner-work")).toMatchObject({ id: itemId, targetBranch: "main" });
    db.updateMergeItem(itemId, { status: "conflict", checkpointSha: "0".repeat(40) });
    expect(queueAgain("trunk")).toMatchObject({ id: itemId, targetBranch: "trunk", checkpointSha: null });
  });
});

describe("Retry and Dismiss on a board that is a moment old", () => {
  it("leave work alone that is on its way, merged, back at work or gone", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-atk-rpc-"));
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir,
      sdk: {
        plugins: { list: async () => [] },
        projects: { list: async () => [{ id: "proj_m", name: "Merge", kind: "standard", createdAt: 1, updatedAt: 1 }] },
      } as never,
    });
    await plugin(bb);
    const rpc = harness.behavior.callRpc;
    await rpc("getBoardSnapshot", null);
    const db = new ExecutiveCenterDb(bb.storage.database());
    const { taskId, itemId: id } = setUpMergeProject(db, path.join(dataDir, "away"));
    const status = () => db.getMergeItem(id)?.status;

    for (const current of ["merging", "verifying", "resolving_conflict", "merged"] as const) {
      db.updateMergeItem(id, { status: current });
      await rpc("retryMergeQueueItem", { id });
      await rpc("dismissMergeQueueItem", { id });
      expect(status()).toBe(current);
    }
    db.updateMergeItem(id, { status: "failed" });
    db.updateTask(taskId, { stage: "doing" }, "owner");
    await rpc("retryMergeQueueItem", { id });
    expect(status()).toBe("failed");

    db.updateTask(taskId, { stage: "done" }, "owner");
    await rpc("retryMergeQueueItem", { id });
    await vi.waitFor(() => expect(status()).toBe("waiting"));
    await rpc("dismissMergeQueueItem", { id });
    expect(status()).toBeUndefined();
    await rpc("retryMergeQueueItem", { id });
    clearMergeTrainState();
    fs.rmSync(dataDir, PATIENTLY);
  });
});
