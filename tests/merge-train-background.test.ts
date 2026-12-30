import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearMergeTrainState,
  enqueueTaskForMergeTrain,
  handleConflictResolverEnded,
  processMergeQueueForProject,
  registerMergeReopenHandler,
} from "../src/server/merge-train";
import {
  approveTask,
  breakAutonomousProjectDeadlock,
  cancelAllAutoSwarmTimers,
  kickAutoSwarmQueue,
} from "../src/server/orchestrator";
import { git, makeMergeRepoTemplate, makeMergeRoom, setUpMergeProject } from "./merge-train-fixture";

type Verdict = { ran?: boolean; passed: boolean; summary: string };
const verify = vi.hoisted(() => ({
  run: null as null | ((cwd: string, signal?: AbortSignal) => Verdict | Promise<Verdict>),
}));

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
        ...(opts?.signal?.aborted ? { stopped: true } : {}),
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

describe("merge train works in the background", () => {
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
    cancelAllAutoSwarmTimers();
    verify.run = null;
    clearMergeTrainState();
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A check that runs until `finish` is called or the train stops it. */
  function slowCheck() {
    const started: string[] = [];
    let finish: (verdict: Verdict) => void = () => undefined;
    verify.run = (cwd, signal) =>
      new Promise((resolve) => {
        started.push(git(cwd, "log", "-1", "--format=%s"));
        finish = resolve;
        signal?.addEventListener("abort", () => resolve({ ran: false, passed: false, summary: "Not verified: stopped" }));
      });
    return { started, finish: (verdict: Verdict) => finish(verdict) };
  }

  function queueSecondFeature(): string {
    const second = db.createTask({ projectId: "proj_m", title: "Feature Y" });
    db.updateTask(
      second.id,
      { stage: "done", activeThreadId: "thr_y", environmentId: "env_y", branchName: "feat/y" },
      "owner",
    );
    return second.id;
  }

  const sentTexts = (room: ReturnType<typeof makeMergeRoom>) =>
    room.sdk.threads.send.mock.calls.map(([args]) => args.input.map((i) => i.text ?? "").join("\n"));

  it("answers an approval at once and starts independent work while the checks still run", async () => {
    db.deleteMergeItem(itemId);
    db.updateTask(taskId, { stage: "review", environmentId: "env_x", branchName: "feat/x" }, "owner");
    const next = db.createTask({ projectId: "proj_m", title: "Builds on X", dependsOn: [taskId] });
    const other = db.createTask({ projectId: "proj_m", title: "Independent" });
    const check = slowCheck();
    const room = makeMergeRoom();

    await approveTask(room as never, db, taskId, "Looks good");

    expect(db.getTask(other.id)?.stage).toBe("doing");
    expect(db.getTask(next.id)?.stage).toBe("backlog");
    await vi.waitFor(() => expect(check.started).toHaveLength(1), { timeout: 60_000 });
    expect(db.getTask(taskId)?.mergeStatus).toBe("verifying");

    check.finish({ passed: true, summary: "ok" });
    await vi.waitFor(() => expect(db.getTask(next.id)?.stage).toBe("doing"), { timeout: 60_000 });
    expect(db.getTask(taskId)?.mergeStatus).toBe("merged");
  });

  it("merges what is queued while a merge is being checked", async () => {
    const check = slowCheck();
    const room = makeMergeRoom();
    const first = processMergeQueueForProject(room as never, db, "proj_m");
    await vi.waitFor(() => expect(check.started).toHaveLength(1), { timeout: 60_000 });

    const queued = await enqueueTaskForMergeTrain(room as never, db, queueSecondFeature());
    expect(queued?.status).toBe("queued");
    check.finish({ passed: true, summary: "ok" });
    await vi.waitFor(() => expect(check.started).toHaveLength(2), { timeout: 60_000 });
    check.finish({ passed: true, summary: "ok" });

    expect((await first).merged).toEqual([itemId, queued!.id]);
    expect(fs.existsSync(path.join(dir, "y.txt"))).toBe(true);
  });

  it("runs checks nobody confirmed once after the last merge, and stops them for a new one", async () => {
    db.updateProjectProfile({ projectId: "proj_m", verifyCommands: [] });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const check = slowCheck();
    const room = makeMergeRoom();
    const run = processMergeQueueForProject(room as never, db, "proj_m");
    await vi.waitFor(() => expect(check.started).toHaveLength(1), { timeout: 60_000 });
    // The merge itself is already finished, so nothing waits for these checks.
    expect(db.getMergeItem(itemId)?.status).toBe("merged");

    await enqueueTaskForMergeTrain(room as never, db, queueSecondFeature());
    await vi.waitFor(() => expect(check.started).toHaveLength(2), { timeout: 60_000 });
    check.finish({ passed: true, summary: "All checks passed." });
    await run;

    expect(check.started[1]).toContain("feat/y");
    const checked = db.getSnapshot().activity.filter((a) => a.kind === "merge_train_checked");
    expect(checked).toHaveLength(1);
    expect(checked[0]!.summary).toBe("The project's checks passed with \u2068Feature X\u2069, \u2068Feature Y\u2069 in it.");
  });

  it("checks a merge again when a plugin reload cut its checks off, even after local edits held it up", async () => {
    const check = slowCheck();
    const cutOff = processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");
    await vi.waitFor(() => expect(check.started).toHaveLength(1), { timeout: 60_000 });
    clearMergeTrainState();
    await expect(cutOff).rejects.toThrow();
    expect(db.getMergeItem(itemId)?.status).toBe("verifying");

    // The stopped test run left a changed file behind.
    fs.writeFileSync(path.join(dir, "app.txt"), "left by a stopped check\n");
    await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");
    expect(db.getMergeItem(itemId)?.status).toBe("waiting");
    git(dir, "checkout", "--", "app.txt");

    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(res.failed).toEqual([itemId]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(reopened).toHaveLength(1);
  });

  it("never undoes a merge that the owner finished by hand", async () => {
    git(dir, "checkout", "-q", "-b", "feat/clash");
    fs.writeFileSync(path.join(dir, "app.txt"), "from the branch\n");
    git(dir, "commit", "-q", "-am", "clash");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "app.txt"), "from main\n");
    git(dir, "commit", "-q", "-am", "main edit");
    db.enqueueMergeItem({ projectId: "proj_m", taskId, environmentId: "env_x", branchName: "feat/clash" });
    db.updateMergeItem(itemId, { attempts: 1 });
    await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");
    expect(db.getMergeItem(itemId)?.status).toBe("conflict");

    git(dir, "merge", "-q", "-X", "ours", "--no-edit", "feat/clash");
    const byOwner = git(dir, "rev-parse", "HEAD");
    db.updateMergeItem(itemId, { status: "queued" });
    verify.run = () => ({ passed: false, summary: "npm test failed" });
    await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(git(dir, "rev-parse", "HEAD")).toBe(byOwner);
    expect(db.getMergeItem(itemId)?.status).toBe("merged");
  });

  it("says why a merge waits, since when, and tells the Project GM once", async () => {
    fs.writeFileSync(path.join(dir, "app.txt"), "unsaved owner edit\n");
    const room = makeMergeRoom();
    await processMergeQueueForProject(room as never, db, "proj_m");
    const waiting = db.getMergeItem(itemId)!;
    expect(waiting).toMatchObject({ status: "waiting", lastError: expect.stringContaining("changes that are not saved in Git") });

    await processMergeQueueForProject(room as never, db, "proj_m", waiting.updatedAt + 60_000);
    expect(room.sdk.threads.send).not.toHaveBeenCalled();
    const later = waiting.updatedAt + 11 * 60_000;
    await processMergeQueueForProject(room as never, db, "proj_m", later);
    await processMergeQueueForProject(room as never, db, "proj_m", later + 60_000);

    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("app.txt");
    expect(db.getMergeItem(itemId)?.updatedAt).toBe(waiting.updatedAt);
    expect(fs.readFileSync(path.join(dir, "app.txt"), "utf8")).toBe("unsaved owner edit\n");
  });

  it("counts a broken check together with the reviewer's repairs and then asks the Project GM", async () => {
    verify.run = (cwd) => ({ passed: !fs.existsSync(path.join(cwd, "x.txt")), summary: "npm test failed" });
    const room = makeMergeRoom();
    // The reviewer sent it back twice already, and four repairs are the limit for everybody together.
    db.updateTask(taskId, { autoRevisionCount: 2 }, "owner");
    for (let round = 0; round < 3; round += 1) {
      db.updateTask(taskId, { stage: "done" }, "owner");
      db.enqueueMergeItem({ projectId: "proj_m", taskId, environmentId: "env_x", branchName: "feat/x" });
      await processMergeQueueForProject(room as never, db, "proj_m");
    }

    expect(reopened).toHaveLength(2);
    expect(db.getTask(taskId)).toMatchObject({ stage: "done", autoRevisionCount: 4 });
    expect(db.listChangeRequests(taskId)).toEqual([
      "A project check failed and needs a fix: npm test failed",
      "A project check failed and needs a fix: npm test failed",
    ]);
    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("not sent back again");
  });

  it("merges the new work when a task is approved again after a conflict", async () => {
    db.updateMergeItem(itemId, { status: "conflict", conflictFiles: ["app.txt"], attempts: 1 });

    const again = db.enqueueMergeItem({
      projectId: "proj_m",
      taskId,
      environmentId: "env_y",
      branchName: "feat/y",
    });
    const res = await processMergeQueueForProject(makeMergeRoom() as never, db, "proj_m");

    expect(again.id).toBe(itemId);
    expect(res.merged).toEqual([itemId]);
    expect(fs.existsSync(path.join(dir, "y.txt"))).toBe(true);
  });

  it("does not leave a conflict unnoticed when its resolver fails", async () => {
    git(dir, "checkout", "-q", "feat/x");
    fs.writeFileSync(path.join(dir, "app.txt"), "from the branch\n");
    git(dir, "commit", "-q", "-am", "clash");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "app.txt"), "from main\n");
    git(dir, "commit", "-q", "-am", "main edit");
    db.updateMergeItem(itemId, { status: "resolving_conflict", resolverThreadId: "thr_resolver", attempts: 1 });
    const room = makeMergeRoom();

    expect(handleConflictResolverEnded(room as never, db, "thr_resolver", "quota exceeded")).toBe(true);
    await processMergeQueueForProject(room as never, db, "proj_m");

    expect(db.getMergeItem(itemId)?.status).toBe("conflict");
    expect(sentTexts(room)).toHaveLength(1);
    expect(sentTexts(room)[0]).toContain("app.txt");
  });

  it("tells a task to fetch finished work that is not merged", async () => {
    db.updateMergeItem(itemId, { status: "conflict", attempts: 1 });
    db.updateTask(taskId, { environmentId: "env_x", branchName: "feat/x" }, "owner");
    const next = db.createTask({ projectId: "proj_m", title: "Builds on X", dependsOn: [taskId] });
    const room = makeMergeRoom();

    expect(await kickAutoSwarmQueue(room as never, db, "proj_m")).toEqual([next.id]);

    const prompt = room.sdk.threads.spawn.mock.calls.map(([args]) => args.prompt ?? "").find((p) => p.includes("Builds on X"));
    expect(prompt).toContain("Feature X: branch feat/x");
    expect(prompt).toContain("git merge <branch>");
  });

  it("does not call a project stuck while its next task waits for a merge", async () => {
    db.createTask({ projectId: "proj_m", title: "Builds on X", dependsOn: [taskId] });
    const room = makeMergeRoom();
    const now = Date.now() + 60 * 60_000;

    for (const status of ["queued", "verifying"] as const) {
      db.updateMergeItem(itemId, { status });
      const res = await breakAutonomousProjectDeadlock(room as never, db, "proj_m", { now });
      expect(res).toMatchObject({ deadlocked: false, action: "none" });
    }
    expect(room.sdk.threads.send).not.toHaveBeenCalled();
  });

  it("lets the next task start when the project folder is gone", async () => {
    const next = db.createTask({ projectId: "proj_m", title: "Builds on X", dependsOn: [taskId] });
    db.updateProjectProfile({ projectId: "proj_m", sourcePath: path.join(dir, "moved-away") });
    const room = makeMergeRoom();

    await processMergeQueueForProject(room as never, db, "proj_m");

    expect(db.getMergeItem(itemId)).toMatchObject({
      status: "waiting",
      lastError: "The project folder is not on your computer.",
    });
    await vi.waitFor(() => expect(db.getTask(next.id)?.stage).toBe("doing"), { timeout: 60_000 });
  });
});
