// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { git } from "./merge-train-fixture";
import { commitFile, commitOf, makeRepository, startBoard, type Board } from "./workspaces-fixture";

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
const SOON = { timeout: 60_000, interval: 50 };

let board: Board;
afterEach(async () => {
  await board?.close();
  vi.useRealTimers();
});

const newTask = (title: string, extra: object = {}) =>
  board.db.createTask({ projectId: "proj_w", title, ...extra });
const taskOf = (taskId: string) => board.db.getTask(taskId)!;
const agentOf = (taskId: string) => taskOf(taskId).activeThreadId!;
const isIn = (commit: string, branch = "main") => git(board.folder, "branch", "--contains", commit, "--format=%(refname:short)").split("\n").includes(branch);

/** The next agent of a task that is not one of `known`, as soon as the board has started it. */
async function nextAgent(taskId: string, ...known: string[]): Promise<string> {
  return vi.waitFor(() => {
    const id = agentOf(taskId);
    if (!id || known.includes(id)) throw new Error(`No new agent for the task yet: ${taskOf(taskId).stage}`);
    return id;
  }, SOON);
}

/** The agent of a step commits a file and ends its turn. */
async function doStep(threadId: string, file: string): Promise<{ folder: string; commit: string }> {
  const folder = await board.bringUp(threadId);
  const commit = commitFile(folder, file);
  await board.finish(threadId);
  return { folder, commit };
}

async function approve(taskId: string): Promise<void> {
  await board.hand.approveTask({ taskId, note: "Looks good" });
}

const isMerged = (taskId: string) => vi.waitFor(() => expect(taskOf(taskId).mergeStatus).toBe("merged"), SOON);

/** One agent does `work` in its folder, and the task is approved. */
async function doTask(work: (folder: string) => void, beforeApproval = () => {}): Promise<string> {
  const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
  await board.rpc("dispatchTask", { taskId: task.id });
  const agent = agentOf(task.id);
  work(await board.bringUp(agent));
  await board.finish(agent);
  await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
  beforeApproval();
  await approve(task.id);
  return task.id;
}

const HOUR = 60 * 60_000;
/** The board looks after everything again when `hours` have passed. */
async function later(hours: number): Promise<void> {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + hours * HOUR);
  await board.schedule("executive-center-watchdog");
}
const hasBranch = (name: string) => commitOf(board.folder, `refs/heads/${name}`) !== "";
const messagesFor = (threadId: string, start: string) =>
  board.sent.filter((m) => m.threadId === threadId && m.text.startsWith(start)).map((m) => m.text);
const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("one task keeps one workspace, and all its work arrives in the project", () => {
  it("three steps with a commit each: every commit is merged", async () => {
    board = await startBoard();
    const task = newTask("Login form");
    await board.rpc("dispatchTask", { taskId: task.id });
    const planner = agentOf(task.id);
    const plan = await doStep(planner, "plan.txt");
    const builder = await nextAgent(task.id, planner);
    const build = await doStep(builder, "login.txt");
    const tester = await nextAgent(task.id, planner, builder);
    const test = await doStep(tester, "login.test.txt");

    expect([build.folder, test.folder]).toEqual([plan.folder, plan.folder]);
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect([plan, build, test].map((step) => isIn(step.commit))).toEqual([true, true, true]);
  });

  it("the folder of the first step is gone before the second one starts: its commits still arrive", async () => {
    board = await startBoard();
    const task = newTask("Login form");
    await board.rpc("dispatchTask", { taskId: task.id });
    const planner = agentOf(task.id);
    const folder = await board.bringUp(planner);
    const planned = commitFile(folder, "plan.txt");
    board.loseFolder(board.threadOf(planner).environmentId!);
    await board.finish(planner);
    const builder = await nextAgent(task.id, planner);
    const build = await doStep(builder, "login.txt");
    expect(fs.existsSync(path.join(build.folder, "plan.txt"))).toBe(true);
    await doStep(await nextAgent(task.id, planner, builder), "login.test.txt");
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect(fs.readdirSync(board.folder)).toEqual(expect.arrayContaining(["plan.txt", "login.txt", "login.test.txt"]));
    expect(isIn(planned)).toBe(true);
  });

  it("the board hears of a folder late: the next step still goes on in it", async () => {
    board = await startBoard();
    const task = newTask("Login form");
    await board.rpc("dispatchTask", { taskId: task.id });
    const planner = agentOf(task.id);
    const folder = await board.bringUp(planner, { quietly: true });
    commitFile(folder, "plan.txt");
    await board.finish(planner);
    const builder = await nextAgent(task.id, planner);
    expect(board.threadOf(builder).environmentId).toBe(board.threadOf(planner).environmentId);
  });

  it("another model takes over in the middle: the work of the first one arrives, too", async () => {
    board = await startBoard();
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const first = agentOf(task.id);
    const folder = await board.bringUp(first);
    const half = commitFile(folder, "half.txt");
    fs.writeFileSync(path.join(folder, "open.txt"), "not committed yet\n");
    // Cloudroom does not give this folder to the next chat.
    board.environmentOf(board.threadOf(first).environmentId!).status = "error";
    await board.hand.requestTaskChanges({ taskId: task.id, feedback: "Use the new colours." });
    await board.rpc("dispatchTask", { taskId: task.id, force: true });
    const second = await nextAgent(task.id, first);
    await doStep(second, "rest.txt");
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect(isIn(half)).toBe(true);
    expect(fs.readdirSync(board.folder)).toEqual(expect.arrayContaining(["half.txt", "open.txt", "rest.txt"]));
  });

  it("work that nobody committed at the end arrives, too", async () => {
    board = await startBoard();
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const agent = agentOf(task.id);
    const folder = await board.bringUp(agent);
    fs.writeFileSync(path.join(folder, "login.txt"), "never committed\n");
    await board.finish(agent);
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect(fs.existsSync(path.join(board.folder, "login.txt"))).toBe(true);
  });

  it("the project works on another branch than main: new agents see what is there", async () => {
    board = await startBoard({
      folder: (root) => {
        const folder = makeRepository(path.join(root, "project"));
        git(folder, "switch", "-q", "-c", "develop");
        commitFile(folder, "only-on-develop.txt");
        return folder;
      },
    });
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const agent = agentOf(task.id);
    const folder = await board.bringUp(agent);
    expect(fs.existsSync(path.join(folder, "only-on-develop.txt"))).toBe(true);
    const { commit } = await doStep(agent, "login.txt");
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect([isIn(commit, "develop"), isIn(commit, "main")]).toEqual([true, false]);
  });

  it("an agent switches to a branch of its own in its folder: that is the work which arrives", async () => {
    board = await startBoard();
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const agent = agentOf(task.id);
    const folder = await board.bringUp(agent);
    git(folder, "switch", "-q", "-c", "login-form");
    const { commit } = await doStep(agent, "login.txt");
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect(isIn(commit)).toBe(true);
    expect(taskOf(task.id).branchName).toBe("login-form");
  });

  it("an agent leaves its folder on no branch: that work arrives, too", async () => {
    board = await startBoard();
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const agent = agentOf(task.id);
    const folder = await board.bringUp(agent);
    git(folder, "switch", "-q", "--detach");
    const { commit } = await doStep(agent, "login.txt");
    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await approve(task.id);
    await isMerged(task.id);
    expect(isIn(commit)).toBe(true);
  });

  it("an agent works on two branches in its folder: the project gets both", async () => {
    board = await startBoard();
    let made: string[] = [];
    const taskId = await doTask((folder) => {
      git(folder, "switch", "-q", "-c", "form");
      const form = commitFile(folder, "form.txt");
      git(folder, "switch", "-q", "-");
      made = [form, commitFile(folder, "notes.txt")];
    });
    await isMerged(taskId);
    expect(made.map((commit) => isIn(commit))).toEqual([true, true]);
  });

  it("an agent only looks at a branch of somebody else: that one stays where it is", async () => {
    board = await startBoard();
    git(board.folder, "switch", "-q", "-c", "next-year");
    const theirs = commitFile(board.folder, "not-yet.txt");
    git(board.folder, "switch", "-q", "main");
    const taskId = await doTask((folder) => {
      git(folder, "switch", "-q", "next-year");
      git(folder, "switch", "-q", "-");
      commitFile(folder, "login.txt");
    });
    await isMerged(taskId);
    expect([isIn(theirs), fs.existsSync(path.join(board.folder, "login.txt"))]).toEqual([false, true]);
  });

  it("two parts of the work do not fit together: the task does not say merged, and the manager hears which part is missing", async () => {
    board = await startBoard();
    let left = "";
    const taskId = await doTask(
      (folder) => {
        git(folder, "switch", "-q", "-c", "blue");
        left = commitFile(folder, "colour.txt", "blue\n");
        git(folder, "switch", "-q", "-");
        commitFile(folder, "colour.txt", "red\n");
      },
      () => board.db.updateProjectProfile({ projectId: "proj_w", autonomyMode: "full_autonomous" }),
    );
    await vi.waitFor(() => expect(taskOf(taskId).mergeStatus).toBe("failed"), SOON);
    expect(fs.readFileSync(path.join(board.folder, "colour.txt"), "utf8")).toBe("red\n");
    await vi.waitFor(() => expect(board.sent.map((m) => m.text).join("\n")).toContain("- blue: conflicts in colour.txt"), SOON);

    // Somebody brings the rest in by hand.
    expect(() => git(board.folder, "merge", "-q", "blue")).toThrow();
    git(board.folder, "checkout", "--ours", "colour.txt");
    git(board.folder, "commit", "-q", "-a", "-m", "both");
    await board.schedule("executive-center-watchdog");
    await isMerged(taskId);
    expect(isIn(left)).toBe(true);
  });

  it("a finished task without any change says that there was nothing to merge", async () => {
    board = await startBoard();
    const taskId = await doTask(() => undefined);
    await vi.waitFor(() => expect(taskOf(taskId).mergeStatus).toBe("no_changes"), SOON);
    expect(board.db.listMergeQueue("proj_w")).toEqual([]);
  });

  it("a project that is merged by hand never calls a task merged that is only on its branch", async () => {
    board = await startBoard();
    board.db.updateProjectProfile({ projectId: "proj_w", mergePolicy: "branch_only" });
    let commit = "";
    const taskId = await doTask((folder) => {
      commit = commitFile(folder, "login.txt");
    });
    await vi.waitFor(() => expect(taskOf(taskId).mergeStatus).toBe("on_branch"), SOON);
    expect(isIn(commit)).toBe(false);
  });
});

describe("a project whose repository has no commit yet", () => {
  it("its first task works in the project folder", async () => {
    board = await startBoard({
      folder: (root) => {
        const folder = path.join(root, "project");
        fs.mkdirSync(folder);
        git(folder, "init", "-q", "--template=", "-b", "main");
        return folder;
      },
    });
    const task = newTask("First screen", { pipelineTemplateId: "pipe_quick" });
    const other = newTask("Second screen", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    expect(await board.bringUp(agentOf(task.id))).toBe(board.folder);
    // One folder, so one agent at a time.
    await board.rpc("dispatchTask", { taskId: other.id });
    expect(taskOf(other.id).startWait).toMatchObject({ code: "path_busy" });
  });
});

describe("the changes of a task", () => {
  it("are what its agent committed as well as what is not committed yet", async () => {
    board = await startBoard();
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const folder = await board.bringUp(agentOf(task.id));
    commitFile(folder, "login.txt");
    fs.writeFileSync(path.join(folder, "open.txt"), "not committed yet\n");
    const { files } = (await board.rpc("getTaskDiffFiles", { taskId: task.id })) as { files: Array<{ path: string }> };
    expect(files.map((f) => f.path).sort()).toEqual(["login.txt", "open.txt"]);
  });
});

describe("two attempts at the same task", () => {
  /** A project whose check passes only where the file `good.txt` is. */
  const checkedProject = (root: string) => {
    const folder = makeRepository(path.join(root, "project"));
    const scripts = { test: "node check.js" };
    commitFile(folder, "package.json", JSON.stringify({ name: "shop", version: "1.0.0", private: true, scripts }));
    commitFile(
      folder,
      "check.js",
      'const fs = require("fs");\nfs.writeFileSync("checked.log", "");\nprocess.exit(fs.existsSync("good.txt") ? 0 : 1);\n',
    );
    commitFile(folder, ".gitignore", "checked.log\n");
    return folder;
  };
  const wasChecked = (folder: string) => fs.existsSync(path.join(folder, "checked.log"));

  it("are each checked in their own folder, and only the better one arrives", async () => {
    board = await startBoard({ folder: checkedProject });
    board.db.updateProjectProfile({ projectId: "proj_w", verifyCommands: ["npm test"] });
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    board.db.updateTaskStartState(task.id, { ownerStarted: true });
    await board.hand.triggerBestOfTwo({ taskId: task.id });
    const [first, second] = board.spawned as [string, string];
    // Cloudroom makes the folders after it has answered, and the board misses the news about them.
    const bad = await board.bringUp(first, { quietly: true });
    const good = await board.bringUp(second, { quietly: true });
    const worse = commitFile(bad, "bad.txt");
    const better = commitFile(good, "good.txt");
    const loser = board.standsOn(bad);
    await board.finish(first);
    await board.finish(second);

    await vi.waitFor(() => expect(taskOf(task.id).tournamentState?.winnerIndex).toBe(1), SOON);
    await vi.waitFor(async () => {
      await board.schedule("executive-center-watchdog");
      expect(fs.existsSync(bad)).toBe(false);
    }, SOON);
    expect(board.liveChatsOf(task.id).map((t) => t.id)).toEqual([second]);
    expect(taskOf(task.id)).toMatchObject({
      activeThreadId: second,
      environmentId: board.threadOf(second).environmentId,
      branchName: board.standsOn(good),
    });
    expect([wasChecked(good), wasChecked(board.folder)]).toEqual([true, false]);

    await vi.waitFor(() => expect(taskOf(task.id).stage).toBe("review"), SOON);
    await later(1);
    expect(hasBranch(loser)).toBe(true);
    await approve(task.id);
    await isMerged(task.id);
    expect([isIn(better), isIn(worse)]).toEqual([true, false]);

    // Its branch goes, too, but not the work on it.
    await later(2);
    await vi.waitFor(() => expect(hasBranch(loser)).toBe(false), SOON);
    expect(git(board.folder, "for-each-ref", "--contains", worse, "--format=%(refname)")).toContain("refs/executive-center/");
  });

  it("a check without the folder of its task says so and never runs in the project folder", async () => {
    board = await startBoard({ folder: checkedProject });
    board.db.updateProjectProfile({ projectId: "proj_w", verifyCommands: ["npm test"] });
    const task = newTask("Login form");
    const result = await board.rpc("runTaskVerificationNow", { taskId: task.id });
    expect(result).toMatchObject({ passed: false, summary: expect.stringMatching(/^Not verified: the folder/) });
    expect(taskOf(task.id).lastExecutionReceipt?.harnessPassed).toBeNull();
    expect(wasChecked(board.folder)).toBe(false);
  });
});

describe("after the merge the folder of a task goes away", () => {
  /** A merged task with its only chat, the folder of it and the branch. */
  async function mergedTask(work = (folder: string) => void commitFile(folder, "login.txt")) {
    let folder = "";
    const taskId = await doTask((f) => {
      folder = f;
      work(f);
    });
    await isMerged(taskId);
    return { taskId, chat: agentOf(taskId), folder, branch: taskOf(taskId).branchName! };
  }

  it("a day later, with its chats and its branch, and its pictures still open", async () => {
    board = await startBoard();
    const { taskId, folder, branch } = await mergedTask((f) => {
      commitFile(f, "login.txt");
      fs.writeFileSync(path.join(f, "screen.png"), PICTURE);
    });
    const picture = path.join(folder, "screen.png");
    board.db.addEvidence({
      taskId,
      summary: "The new form",
      attachments: [
        { id: "a1", kind: "image", label: "Form", path: picture, url: null, mimeType: "image/png", sizeBytes: PICTURE.length, caption: "" },
        { id: "a2", kind: "link", label: "Page", path: null, url: "https://example.test/", mimeType: null, sizeBytes: null, caption: "" },
      ],
    });
    board.db.askDecision({
      projectId: "proj_w",
      taskId,
      prompt: "Which colour?",
      choices: ["Blue"],
      category: "design",
      designOptions: [
        { id: "o1", title: "Blue", concept: "A blue form", layout: "", palette: [], uxStrengths: "", tradeoffs: "", tags: [], recommended: true, previewPath: picture },
      ],
    });
    await later(20);
    await later(3);
    expect(fs.existsSync(folder)).toBe(true);
    await later(2);
    await vi.waitFor(async () => {
      // The board looks again every minute. A look is left out while the one before still runs.
      await later(0);
      expect(hasBranch(branch)).toBe(false);
    }, SOON);
    expect(fs.existsSync(folder)).toBe(false);
    expect(board.liveChatsOf(taskId)).toEqual([]);
    expect(git(board.folder, "worktree", "list").split("\n")).toHaveLength(1);

    const [proof] = board.db.listEvidenceForTask(taskId).filter((e) => e.summary === "The new form");
    const card = board.db.getSnapshot().decisions.find((d) => d.taskId === taskId);
    const shown = [proof!.attachments[0]!.path!, card!.designOptions[0]!.previewPath!];
    for (const file of shown) {
      const answer = await board.fetch(`/evidence-media?path=${encodeURIComponent(file)}`);
      expect(answer.status).toBe(200);
      expect(Buffer.from(await answer.arrayBuffer())).toEqual(PICTURE);
    }
    expect(proof!.attachments[1]).toMatchObject({ kind: "link", url: "https://example.test/" });
  });

  it("not while a picture in it cannot be kept", async () => {
    board = await startBoard();
    const { taskId, folder, branch } = await mergedTask();
    fs.mkdirSync(path.join(board.root, "far"));
    fs.writeFileSync(path.join(board.root, "far", "shot.png"), PICTURE);
    fs.symlinkSync(path.join(board.root, "far"), path.join(folder, "shots"), "junction");
    board.db.addEvidence({
      taskId,
      summary: "The new form",
      attachments: [
        { id: "a1", kind: "image", label: "Form", path: path.join(folder, "shots", "shot.png"), url: null, mimeType: "image/png", sizeBytes: null, caption: "" },
      ],
    });
    git(folder, "config", "core.excludesFile", path.join(board.root, "ignore"));
    fs.writeFileSync(path.join(board.root, "ignore"), "shots\n");
    await later(25);
    await vi.waitFor(() => expect(board.logged()).toContain("its files could not be copied"), SOON);
    expect([fs.existsSync(folder), hasBranch(branch), board.liveChatsOf(taskId).length]).toEqual([true, true, 1]);
  });

  it("not while it holds a file that exists nowhere else and that Git does not report", async () => {
    board = await startBoard();
    const { taskId, folder, branch } = await mergedTask((f) => {
      commitFile(f, ".gitignore", ".env.local\n");
      fs.writeFileSync(path.join(f, ".env.local"), "KEY=only-here\n");
    });
    await later(25);
    await later(1);
    expect([fs.existsSync(folder), hasBranch(branch), board.liveChatsOf(taskId).length]).toEqual([true, true, 1]);
    fs.copyFileSync(path.join(folder, ".env.local"), path.join(board.folder, ".env.local"));
    await vi.waitFor(async () => {
      await later(25);
      expect(fs.existsSync(folder)).toBe(false);
    }, SOON);
  });

  it("not when the owner wrote in one of its chats", async () => {
    board = await startBoard();
    const { taskId, chat, folder } = await mergedTask();
    board.ownerWrites(chat, "Please show me the form.");
    await later(25);
    await vi.waitFor(() => expect(board.db.isOwnerChat(chat)).toBe(true), SOON);
    await later(25);
    expect([fs.existsSync(folder), board.liveChatsOf(taskId).length]).toEqual([true, 1]);
  });

  it.each([
    ["pinned one of its chats", async (chat: string) => void (board.threadOf(chat).pinnedAt = Date.now())],
    ["has a chat of his own in it", async (chat: string) => {
      const { environmentId } = board.threadOf(chat);
      const own = await board.sdk.threads.spawn({
        projectId: "proj_w", title: "My chat", prompt: "Hello", environment: { type: "reuse", environmentId },
      });
      Object.assign(board.threadOf(own.id), { originPluginId: null, status: "idle" });
    }],
  ])("not when the owner %s", async (_name, prepare) => {
    board = await startBoard();
    const { folder, chat, branch } = await mergedTask();
    await prepare(chat);
    board.sdk.threads.experimental_listPluginMetadata.mockClear();
    await later(25);
    await vi.waitFor(() => expect(board.sdk.threads.experimental_listPluginMetadata).toHaveBeenCalled(), SOON);
    await later(1);
    expect([fs.existsSync(folder), hasBranch(branch), board.threadOf(chat).archivedAt]).toEqual([true, true, null]);
  });

  it("a chat that an agent started in another folder goes on by itself", async () => {
    board = await startBoard();
    const { folder, chat } = await mergedTask();
    const helper = await board.sdk.threads.spawn({
      projectId: "proj_w",
      title: "Helper",
      prompt: "Look around",
      environment: { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } } },
    });
    Object.assign(board.threadOf(helper.id), { originPluginId: null, parentThreadId: chat, status: "idle" });
    const other = await board.bringUp(helper.id, { quietly: true });
    await later(25);
    await vi.waitFor(() => expect(fs.existsSync(folder)).toBe(false), SOON);
    expect([fs.existsSync(other), board.threadOf(helper.id).archivedAt]).toEqual([true, null]);
  });

  it("a branch that got more work meanwhile stays, and the next folder still goes", async () => {
    board = await startBoard();
    const { folder, branch } = await mergedTask();
    const archive = board.sdk.environments.archiveThreads.getMockImplementation()!;
    let more = "";
    board.sdk.environments.archiveThreads.mockImplementationOnce(async (args) => {
      const answer = await archive(args);
      // Somebody goes on on the branch as soon as its folder is gone.
      more = git(board.folder, "commit-tree", "-p", branch, "-m", "more", `${branch}^{tree}`);
      git(board.folder, "update-ref", `refs/heads/${branch}`, more);
      return answer;
    });
    await later(25);
    await vi.waitFor(() => expect(more).not.toBe(""), SOON);
    await vi.waitFor(() => expect(board.db.listBranchesThatMayGo()).toEqual([]), SOON);
    expect([fs.existsSync(folder), commitOf(board.folder, branch)]).toEqual([false, more]);

    const next = await mergedTask((f) => void commitFile(f, "second.txt"));
    await later(25);
    await vi.waitFor(() => expect(hasBranch(next.branch)).toBe(false), SOON);
    expect([fs.existsSync(next.folder), commitOf(board.folder, branch)]).toEqual([false, more]);
  });

  it("work that was added after the merge is merged first", async () => {
    board = await startBoard();
    const { taskId, folder, branch } = await mergedTask();
    const added = commitFile(folder, "later.txt");
    await later(25);
    await vi.waitFor(() => expect(isIn(added)).toBe(true), SOON);
    await isMerged(taskId);
    await later(25);
    await vi.waitFor(() => expect(hasBranch(branch)).toBe(false), SOON);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it("sooner when a project has many: the oldest first, and 20 stay for their day", async () => {
    board = await startBoard();
    const tasks = Array.from({ length: 22 }, (_, i) => {
      const task = newTask(`Task ${i}`);
      board.db.rememberTaskWorkspace(task.id, { projectId: "proj_w", environmentId: `env_gone_${i}`, branchName: "" });
      board.db.updateTask(task.id, { stage: "done", mergeStatus: "merged" }, "owner");
      board.room.storage.database()
        .prepare("UPDATE task_workspaces SET last_used_at = ? WHERE task_id = ?")
        .run(Date.now() - (22 - i) * 60_000, task.id);
      return task.id;
    });
    await board.schedule("executive-center-watchdog");
    await vi.waitFor(() => expect(board.db.listStandingWorkspaces()).toHaveLength(20), SOON);
    expect(board.db.listStandingWorkspaces().map((w) => w.taskId).sort()).toEqual(tasks.slice(2).sort());
    await later(1);
    expect(board.db.listStandingWorkspaces()).toHaveLength(20);
  });
});

describe("work that never arrived in the project", () => {
  const REPORT = "[WORK LEFT BEHIND]";
  /** A branch with one commit, as an earlier version left it. */
  function leaveBranch(name: string, file: string): string {
    git(board.folder, "switch", "-q", "-c", name);
    const commit = commitFile(board.folder, file);
    git(board.folder, "switch", "-q", "main");
    return commit;
  }
  /** The first start of this version on data of an earlier one. */
  async function update(): Promise<void> {
    const sqlite = board.room.storage.database();
    sqlite.prepare("DELETE FROM task_workspaces").run();
    board.db.setMeta("work_checked_since", null);
    await board.reload();
  }
  const leftOver = () => board.db.getProject("proj_w")!.leftOverBranches;

  it("before this version: the manager gets one list and decides, and nobody merges or deletes anything", async () => {
    board = await startBoard();
    board.db.updateProjectProfile({ projectId: "proj_w", autonomyMode: "full_autonomous" });
    const old = leaveBranch("room/old-form-1234", "old-form.txt");
    const loose = leaveBranch("room/an-idea-5678", "idea.txt");
    leaveBranch("my-own-plans", "plans.txt");
    const task = newTask("Old form");
    board.db.updateTask(
      task.id,
      { stage: "done", environmentId: "env_old", branchName: "room/old-form-1234", mergeStatus: "none" },
      "owner",
    );
    await update();
    await later(2);
    const { threadId: manager } = (await board.rpc("ensureProjectGmThread", { projectId: "proj_w" })) as { threadId: string };
    await vi.waitFor(() => expect(messagesFor(manager, REPORT)).toHaveLength(1), SOON);
    const [list] = messagesFor(manager, REPORT);
    expect(list).toContain("2 branches hold work that is not in main");
    expect(list).toMatch(new RegExp(`room/old-form-1234 \\| ${task.id}: Old form \\| \\d{4}-\\d\\d-\\d\\d \\| 1 commits \\| 1 files: old-form.txt`));
    expect(list).toContain("room/an-idea-5678 | (no task)");
    expect(list).not.toContain("my-own-plans");
    expect(leftOver()).toBe(2);
    expect([isIn(old), isIn(loose), taskOf(task.id).mergeStatus]).toEqual([false, false, "none"]);

    // The same list does not come every day, but the owner can send it again.
    await later(25);
    await later(25);
    expect(messagesFor(manager, REPORT)).toHaveLength(1);
    const again = (await board.rpc("sendLeftOverWork", { projectId: "proj_w" })) as { sent: number };
    expect(again.sent).toBe(2);
    await vi.waitFor(() => expect(messagesFor(manager, REPORT)).toHaveLength(2), SOON);

    const answer = await board.tool(
      "hq_left_over_work",
      { projectId: "proj_w", action: "not_needed", branches: ["room/an-idea-5678", "room/unknown"], reason: "Only a sketch." },
      manager,
    );
    expect(JSON.parse(answer)).toMatchObject({ ok: true, dropped: ["room/an-idea-5678"], unknown: ["room/unknown"], open: 1 });
    expect(leftOver()).toBe(1);
    expect(commitOf(board.folder, "room/an-idea-5678")).toBe(loose);
    // What a task brought in later is off the list by itself.
    git(board.folder, "merge", "-q", "--no-edit", "room/old-form-1234");
    await later(25);
    await vi.waitFor(() => expect(leftOver()).toBe(0), SOON);
  });

  it("since this version: it goes back on the merge train", async () => {
    board = await startBoard();
    const taskId = await doTask((folder) => void commitFile(folder, "login.txt"));
    await isMerged(taskId);
    // Its folder is gone, and there is work on the branch that nobody has merged.
    const branch = taskOf(taskId).branchName!;
    const chat = agentOf(taskId);
    board.loseFolder(board.threadOf(chat).environmentId!);
    git(board.folder, "switch", "-q", branch);
    const missing = commitFile(board.folder, "missing.txt");
    git(board.folder, "switch", "-q", "main");
    expect(isIn(missing)).toBe(false);
    await later(2);
    await vi.waitFor(() => expect(isIn(missing)).toBe(true), SOON);
    await isMerged(taskId);
    expect(leftOver()).toBe(0);
  });
});

describe("the owner clears away the folders of finished tasks", () => {
  type Folders = { old: number; cleanUp: { status: string; total: number; waiting: number; removed: number; kept: unknown[] } | null };
  const folders = () => board.rpc("getWorkFolders") as Promise<Folders>;

  /** A chat of an earlier version with its folder. */
  async function leaveFolder(taskId: string): Promise<{ folder: string; branch: string }> {
    const { id } = await board.sdk.threads.spawn({
      projectId: "proj_w",
      title: "Old work",
      prompt: "Do it",
      visibility: "hidden",
      pluginMetadata: { boardRole: "worker", taskId, projectId: "proj_w" },
      environment: { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } } },
    });
    const folder = await board.bringUp(id, { quietly: true });
    board.threadOf(id).status = "idle";
    return { folder, branch: board.standsOn(folder) };
  }
  const finishedTask = (title: string, mergeStatus: "merged" | "none") => {
    const task = newTask(title);
    board.db.updateTask(task.id, { stage: "done", mergeStatus }, "owner");
    return task.id;
  };

  it("nothing goes by itself; after the click everything that is safe goes, and the result says what stayed", async () => {
    board = await startBoard();
    const merged = await leaveFolder(finishedTask("Merged", "merged"));
    fs.writeFileSync(path.join(merged.folder, "rest.txt"), "never committed\n");
    const deleted = await leaveFolder("task_deleted");
    const work = commitFile(deleted.folder, "work.txt");
    const empty = await leaveFolder(finishedTask("Nothing in it", "none"));
    const missing = await leaveFolder(finishedTask("Never merged", "none"));
    commitFile(missing.folder, "missing.txt");
    const open = await leaveFolder(newTask("Still open").id);
    const all = [merged, deleted, empty, missing, open];

    await later(25);
    await later(25);
    expect(all.map((f) => fs.existsSync(f.folder))).toEqual([true, true, true, true, true]);
    expect(await folders()).toEqual({ old: 4, cleanUp: null });

    expect(await board.rpc("startFolderCleanUp")).toMatchObject({ old: 4, cleanUp: { status: "running", total: 4, waiting: 4 } });
    await vi.waitFor(async () => {
      await board.schedule("executive-center-watchdog");
      expect((await folders()).cleanUp?.status).toBe("done");
    }, SOON);
    expect((await folders()).cleanUp).toMatchObject({ total: 4, removed: 3, waiting: 0, kept: [{ reason: "unmerged", count: 1 }] });
    expect(all.map((f) => fs.existsSync(f.folder))).toEqual([false, false, false, true, true]);
    // The branches stay, with everything that was in the folders.
    expect(git(board.folder, "show", `${merged.branch}:rest.txt`)).toBe("never committed");
    expect(commitOf(board.folder, deleted.branch)).toBe(work);
    expect(hasBranch(empty.branch)).toBe(true);
  });

  it("two in a minute at most, and Stop ends it", async () => {
    board = await startBoard();
    for (let i = 0; i < 5; i += 1) await leaveFolder(`task_deleted_${i}`);
    const left = () => fs.readdirSync(path.join(board.root, "worktrees")).length;
    await board.rpc("startFolderCleanUp");
    await board.schedule("executive-center-watchdog");
    await vi.waitFor(() => expect(left()).toBe(3), SOON);
    expect(await board.rpc("stopFolderCleanUp")).toMatchObject({ cleanUp: { status: "stopped" } });
    await later(0.1);
    await later(0.1);
    expect(left()).toBe(3);
    expect(await folders()).toMatchObject({ old: 3, cleanUp: { status: "stopped", removed: 2 } });

    expect(await board.rpc("startFolderCleanUp")).toMatchObject({ old: 3, cleanUp: { status: "running", total: 3, removed: 0 } });
  });
});

describe("managers and permanent agents read the project as it is now", () => {
  const openChat = async (kind: "manager" | "agent") =>
    ((await (kind === "manager"
      ? board.rpc("ensureProjectGmThread", { projectId: "proj_w" })
      : board.rpc("ensureAgentSeatThread", { projectId: "proj_w", seatId: "seat_builder" }))) as { threadId: string }).threadId;
  const has = (folder: string, name: string) => fs.existsSync(path.join(folder, name));
  const TOLD = "[YOUR FOLDER]";

  it.each(["manager", "agent"] as const)("the folder of a %s starts from the branch of the project and follows it", async (kind) => {
    board = await startBoard({
      folder: (root) => {
        const folder = makeRepository(path.join(root, "project"));
        git(folder, "switch", "-q", "-c", "develop");
        commitFile(folder, "only-on-develop.txt");
        return folder;
      },
    });
    const chat = await openChat(kind);
    const folder = await board.bringUp(chat);
    expect(has(folder, "only-on-develop.txt")).toBe(true);
    commitFile(board.folder, "news.txt");
    expect(await board.wake(chat)).toEqual({ action: "proceed" });
    // A message waits 2 seconds for it at most. On a busy computer it ends after that.
    await vi.waitFor(() => expect([has(folder, "news.txt"), commitOf(folder, "HEAD")]).toEqual([true, commitOf(board.folder, "HEAD")]), SOON);
    expect(messagesFor(chat, TOLD)).toEqual([]);
  });

  it("commits of a manager stay where they are, and he hears about them once", async () => {
    board = await startBoard();
    const chat = await openChat("manager");
    const folder = await board.bringUp(chat);
    const own = commitFile(folder, "my-notes.txt");
    const branch = board.standsOn(folder);
    commitFile(board.folder, "news.txt");
    await board.wake(chat);
    await vi.waitFor(() => expect(messagesFor(chat, TOLD)).toHaveLength(1), SOON);
    expect(messagesFor(chat, TOLD)[0]).toContain(`1 commit, on branch \`${branch}\``);
    commitFile(board.folder, "more-news.txt");
    await board.wake(chat);
    expect(messagesFor(chat, TOLD)).toHaveLength(1);
    expect(commitOf(folder, "HEAD")).toBe(own);

    // A task brought them into the project.
    git(board.folder, "merge", "-q", "--no-edit", branch);
    await board.wake(chat);
    await vi.waitFor(() => expect(commitOf(folder, "HEAD")).toBe(commitOf(board.folder, "HEAD")), SOON);
  });

  it("a project that moves on while the folder is brought up to date is followed all the way", async () => {
    board = await startBoard();
    const chat = await openChat("manager");
    const folder = await board.bringUp(chat);
    commitFile(board.folder, "news.txt");
    const first = board.wake(chat);
    commitFile(board.folder, "later.txt");
    // This message waits for the same work.
    await Promise.all([first, board.wake(chat)]);
    await vi.waitFor(() => expect([has(folder, "later.txt"), commitOf(folder, "HEAD")]).toEqual([true, commitOf(board.folder, "HEAD")]), SOON);
    expect(messagesFor(chat, TOLD)).toEqual([]);
  });

  it("changes that are not committed are never overwritten", async () => {
    board = await startBoard();
    const chat = await openChat("agent");
    const folder = await board.bringUp(chat);
    fs.writeFileSync(path.join(folder, "README.md"), "a change of its own\n");
    commitFile(board.folder, "README.md", "a change of the project\n");
    await board.wake(chat);
    await vi.waitFor(() => expect(messagesFor(chat, TOLD)).toHaveLength(1), SOON);
    expect(messagesFor(chat, TOLD)[0]).toContain("uncommitted changes in 1 file");
    expect(fs.readFileSync(path.join(folder, "README.md"), "utf8")).toBe("a change of its own\n");
  });

  it("a file that only Git ignores is not overwritten either, and its agent hears that it is in the way", async () => {
    board = await startBoard();
    const chat = await openChat("agent");
    commitFile(board.folder, ".gitignore", "local.txt\n");
    const folder = await board.bringUp(chat);
    await board.wake(chat);
    await vi.waitFor(() => expect(has(folder, ".gitignore")).toBe(true), SOON);
    fs.writeFileSync(path.join(folder, "local.txt"), "only here\n");
    fs.writeFileSync(path.join(board.folder, "local.txt"), "of the project\n");
    git(board.folder, "add", "-f", "local.txt");
    git(board.folder, "commit", "-qm", "a file that was ignored");
    await board.wake(chat);
    await vi.waitFor(() => expect(messagesFor(chat, TOLD)).toHaveLength(1), SOON);
    expect(messagesFor(chat, TOLD)[0]).toContain("a file that Git ignores");
    expect(fs.readFileSync(path.join(folder, "local.txt"), "utf8")).toBe("only here\n");
  });

  it("a copy of an earlier version that started from another branch moves to the project's branch", async () => {
    board = await startBoard({
      folder: (root) => {
        const folder = makeRepository(path.join(root, "project"));
        git(folder, "switch", "-q", "-c", "develop");
        git(folder, "switch", "-q", "main");
        commitFile(folder, "only-on-main.txt");
        git(folder, "switch", "-q", "develop");
        commitFile(folder, "only-on-develop.txt");
        return folder;
      },
    });
    const chat = await openChat("manager");
    board.threadOf(chat).waitsFor = { base: { kind: "default" } };
    const folder = await board.bringUp(chat);
    expect([has(folder, "only-on-main.txt"), has(folder, "only-on-develop.txt")]).toEqual([true, false]);
    await board.wake(chat);
    // The chat waits 2 s at most; on a busy computer the copy gets there a little later.
    const files = () => [has(folder, "only-on-main.txt"), has(folder, "only-on-develop.txt")];
    await vi.waitFor(() => expect(files()).toEqual([false, true]), SOON);
    expect(messagesFor(chat, TOLD)).toEqual([]);
  });

  it("a message that joins a turn, or one for an agent at work, moves nothing", async () => {
    board = await startBoard();
    const chat = await openChat("manager");
    const folder = await board.bringUp(chat);
    const task = newTask("Login form", { pipelineTemplateId: "pipe_quick" });
    await board.rpc("dispatchTask", { taskId: task.id });
    const worker = agentOf(task.id);
    const work = await board.bringUp(worker);
    commitFile(board.folder, "news.txt");
    await board.wake(chat, { attempt: "join-turn" });
    await board.wake(worker);
    expect([has(folder, "news.txt"), has(work, "news.txt")]).toEqual([false, false]);
  });
});
