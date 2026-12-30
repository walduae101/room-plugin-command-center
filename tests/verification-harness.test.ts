import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { readTreeId } from "../src/server/git";
import {
  buildTaskExecutionReceipt,
  runProjectVerificationHarness,
  stopReviewChecks,
} from "../src/server/verification-harness";
import { git } from "./merge-train-fixture";

// Each check starts a real `npm`, which can take many seconds on a busy machine.
vi.setConfig({ testTimeout: 180_000 });

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("project checks tell a failure from a missing verdict", () => {
  let dir = "";
  const project = (pkg: object) => fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-checks-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("reports a check that really fails, with its output and the command to repeat", async () => {
    project({ scripts: { test: "node fail.cjs" } });
    fs.writeFileSync(path.join(dir, "fail.cjs"), 'console.log("expected 2 to be 3"); process.exit(1);');

    const res = await runProjectVerificationHarness(dir, ["npm test"]);

    expect(res).toMatchObject({ ran: true, passed: false, failedCommand: "npm test" });
    expect(res.failureOutput).toContain("expected 2 to be 3");
  });

  it("stops a check that takes too long, together with everything it started", async () => {
    project({ scripts: { test: "node slow.cjs" } });
    fs.writeFileSync(
      path.join(dir, "slow.cjs"),
      'require("fs").writeFileSync("pid.txt", String(process.pid)); setTimeout(() => {}, 170000);',
    );

    const res = await runProjectVerificationHarness(dir, ["npm test"], { timeoutMs: 25_000 });

    expect(res).toMatchObject({ ran: false, passed: false });
    expect(res.summary).toMatch(/^Not verified/);
    expect(res.results[0]?.exitCode).toBeNull();
    const pid = Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8"));
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 20_000, interval: 250 });
  });

  it("takes a failed test for a failure although its output sounds like a missing tool", async () => {
    project({ scripts: { test: "node fail.cjs", lint: "no-such-tool-here --fix" } });
    fs.writeFileSync(
      path.join(dir, "fail.cjs"),
      'console.log("expected 200 from /users/5: Not Found\\nfake shell says command not found"); process.exit(1);',
    );

    expect(await runProjectVerificationHarness(dir, ["npm test"])).toMatchObject({ ran: true, passed: false });
    const missing = await runProjectVerificationHarness(dir, ["npm run lint"]);
    expect(missing).toMatchObject({ ran: false, passed: false });
    expect(missing.summary).toContain("a tool it needs is not available");
  });

  it("does not wait for a program that a finished check leaves running", async () => {
    project({ scripts: { test: "node daemon.cjs" } });
    fs.writeFileSync(
      path.join(dir, "daemon.cjs"),
      [
        'const { spawn } = require("child_process");',
        'const options = { cwd: require("os").tmpdir(), detached: true, stdio: "inherit", windowsHide: true };',
        'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 90000)"], options);',
        'require("fs").writeFileSync("pid.txt", String(child.pid));',
        "child.unref();",
      ].join("\n"),
    );

    const res = await runProjectVerificationHarness(dir, ["npm test"], { timeoutMs: 60_000 });

    process.kill(Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8")));
    expect(res).toMatchObject({ ran: true, passed: true });
  });

  it("does not run package scripts in a checkout without its packages", async () => {
    project({ scripts: { test: "node ran.cjs" }, devDependencies: { vitest: "4.0.0" } });
    fs.writeFileSync(path.join(dir, "ran.cjs"), 'require("fs").writeFileSync("ran.txt", "1");');

    const res = await runProjectVerificationHarness(dir, ["npm test"]);

    expect(res).toMatchObject({ ran: false, passed: false });
    expect(res.summary).toContain("packages are not installed");
    expect(fs.existsSync(path.join(dir, "ran.txt"))).toBe(false);

    // The package can live in a subfolder.
    fs.mkdirSync(path.join(dir, "web"));
    fs.renameSync(path.join(dir, "package.json"), path.join(dir, "web", "package.json"));
    const inSubfolder = await runProjectVerificationHarness(dir, ["npm --prefix web test"]);
    expect(inSubfolder.summary).toContain("packages are not installed");
  });

  it("names the packages that a failing check needs and that are not installed yet", async () => {
    project({
      scripts: { test: "node check.cjs" },
      dependencies: { "@scope/new-one": "1.0.0" },
      devDependencies: { vitest: "4.0.0" },
    });
    fs.mkdirSync(path.join(dir, "node_modules", "vitest"), { recursive: true });
    fs.writeFileSync(path.join(dir, "check.cjs"), 'require("@scope/new-one/part");');

    const missing = await runProjectVerificationHarness(dir, ["npm test"]);
    expect(missing).toMatchObject({ ran: true, passed: false, missingPackages: ["@scope/new-one"] });
    expect(missing.summary).toContain("Not installed here: @scope/new-one.");

    // Another failure has nothing to do with it.
    fs.writeFileSync(path.join(dir, "check.cjs"), 'console.log("expected 2 to be 3"); process.exit(1);');
    const other = await runProjectVerificationHarness(dir, ["npm test"]);
    expect(other).toMatchObject({ ran: true, passed: false });
    expect(other.missingPackages).toBeUndefined();
  });

  it("ends a running check at once when it is stopped, and says that there is no verdict", async () => {
    project({ scripts: { test: "node slow.cjs" } });
    fs.writeFileSync(
      path.join(dir, "slow.cjs"),
      'require("fs").writeFileSync("pid.txt", String(process.pid)); setTimeout(() => {}, 170000);',
    );
    const stop = new AbortController();
    const run = runProjectVerificationHarness(dir, ["npm test"], { signal: stop.signal });
    const pid = await vi.waitFor(
      () => Number(fs.readFileSync(path.join(dir, "pid.txt"), "utf8") || Number.NaN),
      { timeout: 60_000, interval: 100 },
    );

    stop.abort();

    expect(await run).toMatchObject({ ran: false, passed: false, stopped: true });
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 20_000, interval: 250 });
    // Nothing starts any more once it is stopped.
    const res = await runProjectVerificationHarness(dir, ["npm test"], { signal: stop.signal });
    expect(res).toMatchObject({ ran: false, stopped: true });
  });

  it("keeps a place free for a check that decides something", async () => {
    project({ scripts: { test: "node slow.cjs", lint: "node quick.cjs" } });
    fs.writeFileSync(path.join(dir, "slow.cjs"), "setTimeout(() => {}, 170000);");
    fs.writeFileSync(path.join(dir, "quick.cjs"), "process.exit(0);");
    const stop = new AbortController();
    const order: string[] = [];
    const informs = { signal: stop.signal, informs: true };
    const first = runProjectVerificationHarness(dir, ["npm test"], informs).then(() => order.push("informs 1"));
    const second = runProjectVerificationHarness(dir, ["npm test"], informs).then(() => order.push("informs 2"));

    const decides = await runProjectVerificationHarness(dir, ["npm run lint"]);
    expect(decides).toMatchObject({ ran: true, passed: true });
    expect(order).toEqual([]);

    stop.abort();
    await Promise.all([first, second]);
  });

  it("runs the deciding checks of one project one after the other, and does not hold up other projects", async () => {
    const [main, other] = [path.join(dir, "main"), path.join(dir, "other")];
    for (const folder of [main, other]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
      fs.writeFileSync(
        path.join(folder, "check.cjs"),
        `const fs = require("fs");
         fs.writeFileSync("started", "");
         const wait = () => (fs.existsSync("wait") ? setTimeout(wait, 50) : process.exit(0));
         wait();`,
      );
    }
    git(main, "init", "-q", "--template=", "-b", "main");
    git(main, "add", ".");
    git(main, "-c", "user.name=Test", "-c", "user.email=test@local.test", "commit", "-q", "-m", "start");
    const worktree = path.join(dir, "task");
    git(main, "worktree", "add", "-q", "-b", "task", worktree);
    fs.writeFileSync(path.join(main, "wait"), "");
    const started = (folder: string) => fs.existsSync(path.join(folder, "started"));

    const merge = runProjectVerificationHarness(main, ["npm test"]);
    const review = runProjectVerificationHarness(worktree, ["npm test"]);
    const elsewhere = await runProjectVerificationHarness(other, ["npm test"]);
    await vi.waitFor(() => expect(started(main)).toBe(true), { timeout: 60_000, interval: 100 });

    expect(elsewhere.passed).toBe(true);
    expect(started(worktree)).toBe(false);
    fs.rmSync(path.join(main, "wait"));
    expect((await Promise.all([merge, review])).map((r) => r.passed)).toEqual([true, true]);
    expect(started(worktree)).toBe(true);
  });
});

describe("a check result belongs to the files it was run on", () => {
  let dir = "";
  let log = "";
  let sqlite: InstanceType<typeof Database>;
  let db: ExecutiveCenterDb;
  let taskId = "";
  const room = {
    log: { warn: vi.fn() },
    sdk: {
      environments: { get: async () => ({ path: dir }) },
      threads: { events: { list: async () => [] } },
    },
  } as never;
  const review = (opts?: Parameters<typeof buildTaskExecutionReceipt>[3]) =>
    buildTaskExecutionReceipt(room, db, db.getTask(taskId)!, opts);
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").length : 0);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-checked-"));
    log = `${dir}.runs`;
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    fs.writeFileSync(
      path.join(dir, "check.cjs"),
      `const fs = require("fs");
       fs.appendFileSync(${JSON.stringify(log)}, "x");
       const wait = () => (fs.existsSync("wait") ? setTimeout(wait, 50) : process.exit(fs.existsSync("broken") ? 1 : 0));
       wait();`,
    );
    sqlite = new Database(":memory:");
    db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_c", name: "Checks", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_c", sourcePath: dir, verifyCommands: ["npm test"] });
    taskId = db.createTask({ projectId: "proj_c", title: "Tabs" }).id;
    db.updateTask(taskId, { stage: "doing", environmentId: "env_1" }, "owner");
    db.addEvidence({ taskId, summary: "First report" });
    db.updateTask(taskId, { stage: "review" }, "owner");
  });

  afterEach(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(log, { force: true });
  });

  function useGit() {
    git(dir, "init", "-q", "--template=", "-b", "main");
    fs.appendFileSync(
      path.join(dir, ".git", "config"),
      "[user]\n\temail = test@local.test\n\tname = Test\n[core]\n\tautocrlf = false\n",
    );
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "start");
  }

  it("runs once for a review that is repeated, and again as soon as a file or the work changed", async () => {
    useGit();

    expect(await review()).toMatchObject({ harnessPassed: true });
    expect(await review()).toMatchObject({
      harnessPassed: true,
      commands: [expect.objectContaining({ command: "npm test", exitCode: 0, source: "harness" })],
    });
    expect(runs()).toBe(1);

    fs.writeFileSync(path.join(dir, "broken"), "a new file that Git does not know yet\n");
    expect(await review()).toMatchObject({ harnessPassed: false });
    expect(runs()).toBe(2);

    db.addEvidence({ taskId, summary: "Second report" });
    const handedIn = await review({ runHarness: false, evidenceThreadId: "thr_2" });
    expect(handedIn).toMatchObject({ harnessPassed: null, commands: [] });
    expect(handedIn.harnessSummary).toContain("have not run on this work yet");
    expect(await review()).toMatchObject({ harnessPassed: false });
    expect(runs()).toBe(3);

    await review({ fresh: true });
    expect(runs()).toBe(4);
  });

  it("runs once per submission in a folder without Git", async () => {
    await review();
    await review();
    expect(runs()).toBe(1);

    db.addEvidence({ taskId, summary: "Second report" });
    await review();
    expect(runs()).toBe(2);
  });

  it("does not store the result of a check that new work or a shutdown overtook", async () => {
    fs.writeFileSync(path.join(dir, "wait"), "");
    const late = review();
    await vi.waitFor(() => expect(runs()).toBe(1), { timeout: 60_000, interval: 50 });
    db.addEvidence({ taskId, summary: "Second report" });
    fs.rmSync(path.join(dir, "wait"));
    expect(await late).toMatchObject({ harnessPassed: true });
    expect(db.getTask(taskId)?.lastExecutionReceipt).toBeNull();

    fs.writeFileSync(path.join(dir, "wait"), "");
    const cut = review();
    await vi.waitFor(() => expect(runs()).toBe(2), { timeout: 60_000, interval: 50 });
    stopReviewChecks();
    expect(await cut).toMatchObject({ harnessPassed: null });
    fs.rmSync(path.join(dir, "wait"));
    expect(await review()).toMatchObject({ harnessPassed: true });
    expect(runs()).toBe(3);
  });

  it("names the files that a commit of everything would hold, and leaves the repository alone", async () => {
    useGit();
    const folders = () => fs.readdirSync(path.join(dir, ".git", "objects")).sort();
    fs.writeFileSync(path.join(dir, "check.cjs"), "// changed\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "new\n");
    const [status, objects] = [git(dir, "status", "--porcelain"), folders()];

    const tree = await readTreeId(dir);

    expect([git(dir, "status", "--porcelain"), folders()]).toEqual([status, objects]);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "everything");
    expect(tree).toBe(git(dir, "rev-parse", "HEAD^{tree}"));
    expect(await readTreeId(os.tmpdir())).toBeNull();
  });
});
