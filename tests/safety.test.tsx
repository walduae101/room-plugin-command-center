// @vitest-environment jsdom
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fireEvent, waitFor, within } from "@testing-library/react";
import Database from "better-sqlite3";
import { toast } from "sonner";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { ProjectMemoryPanel } from "../src/app/ProjectMemoryPanel";
import { SafetyNotice } from "../src/app/SafetyPoints";
import { resetUiStateForTest } from "../src/app/store";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildLiveSnapshot } from "../src/server/live-board";
import { dispatchTaskStep } from "../src/server/orchestrator";
import { startOvernightMission } from "../src/server/overnight-mission";
import { createProjectSafetyCheckpoint } from "../src/server/project-memory";
import {
  SAFETY_LIMITS,
  listProjectSafetyPoints,
  restoreProjectSafetyPoint,
  safetyCopyBeforeStart,
} from "../src/server/safety-copies";
import type { BoardSnapshot, SafetyPoint } from "../src/shared/ui-model";
import { RTL } from "./toast-fixture";
import { byHand, createFakePluginHost } from "./by-hand";

// Every step is a real `git` process; a busy machine can take seconds to start each one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();

const limits = { ...SAFETY_LIMITS };
// The tests about slow saves set their own limit; all others must not depend on how busy the machine is.
SAFETY_LIMITS.timeoutMs = 170_000;
const temp: string[] = [];
const open: Array<{ close: () => unknown }> = [];
const tempDir = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-safety-${name}-`));
  temp.push(dir);
  return dir;
};
const write = (dir: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};

afterEach(async () => {
  Object.assign(SAFETY_LIMITS, limits, { timeoutMs: 170_000 });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (open.length > 0) await open.pop()!.close();
  while (temp.length > 0) {
    fs.rmSync(temp.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** A board whose data folder is its own temporary folder, with one project in `folder`. */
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
  const save = (reason = "owner_manual") =>
    createProjectSafetyCheckpoint(room as never, db, "proj_s", reason);
  const log = () => db.getSnapshot().activity.map((a) => a.summary).join("\n");
  /** Brings back the point a save returned, the way the owner picks it from the list. */
  const restore = async (saved: { checkpointRef: string | null }) => {
    const id = saved.checkpointRef!.split("/").at(-1);
    const point = (await listProjectSafetyPoints(db, "proj_s")).points.find((p) => p.id === id)!;
    return restoreProjectSafetyPoint(room as never, db, "proj_s", point.store, point.id);
  };
  return { db, data, room, save, log, restore };
}

/** The whole plugin on a pretend Cloudroom, called the way the board calls it. */
async function makeHost() {
  let projects = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: tempDir("host"),
    sdk: {
      hosts: { list: async () => [{ id: "host_1", name: "PC", status: "connected", platform: "win32" }] },
      plugins: { list: async () => [{ id: "sites", enabled: true, status: "running" }] },
      projects: {
        list: async () => [],
        create: async (args: { name: string; source: { path: string } }) => ({
          id: `proj_${(projects += 1)}`,
          name: args.name,
          kind: "standard",
          gitRemoteUrl: null,
          sources: [{ id: "src_1", hostId: "host_1", type: "local_path", path: args.source.path, isDefault: true }],
        }),
        delete: async () => ({ ok: true }),
      },
      threads: {
        spawn: async () => makeThreadResponse({ id: "thr_1" }),
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
        list: async () => [],
        send: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        update: async () => ({ ok: true }),
        output: async () => ({ output: "" }),
      },
      environments: { diffFiles: async () => ({ files: [] }) },
    } as never,
  });
  await plugin(bb);
  open.push({ close: () => harness.lifecycle.dispose() });
  const copies = path.join(path.dirname(bb.storage.database().name), "safety");
  temp.push(copies);
  const rpc = async <T = { ok: boolean; message: string }>(name: string, input: object | null) =>
    (await harness.behavior.callRpc(name, input)) as T & { snapshot: BoardSnapshot };
  await rpc("setLocale", { locale: "en" });
  const create = async (folder: string) => {
    const res = await byHand(harness).createProject({
      name: "Shop",
      path: folder,
      createDirectoryIfMissing: true,
    });
    return res.projectId;
  };
  const board = async () => (await rpc("getBoardSnapshot", null)).snapshot;
  const memory = async (projectId: string) =>
    (await board()).projectMemories?.find((m) => m.projectId === projectId);
  return { bb, harness, copies, rpc, create, board, memory };
}

/** As on a computer where nobody has told Git a name. Returns the file with Git's settings for the user. */
function forgetGitIdentity(): string {
  const settings = path.join(tempDir("gitconfig"), "gitconfig");
  fs.writeFileSync(settings, "");
  for (const name of Object.keys(process.env)) {
    if (/^(GIT_(CONFIG|AUTHOR|COMMITTER)|EMAIL$)/.test(name)) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", settings);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  return settings;
}

let template = "";
beforeAll(() => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), "cc-safety-tpl-"));
  git(template, "init", "-q", "--template=", "-b", "main");
  fs.appendFileSync(
    path.join(template, ".git", "config"),
    "[user]\n\temail = test@local.test\n\tname = Test\n[core]\n\tautocrlf = false\n",
  );
  write(template, { "a.txt": "one\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
  git(template, "add", ".");
  git(template, "commit", "-q", "-m", "start");
  return () => fs.rmSync(template, { recursive: true, force: true, maxRetries: 5 });
});

const makeRepo = () => {
  const dir = tempDir("repo");
  fs.cpSync(template, dir, { recursive: true });
  return dir;
};

describe("a safety point holds what the owner would lose", () => {
  it("contains new files, leaves secrets and ignored files out, and counts only what is inside", async () => {
    const repo = makeRepo();
    write(repo, {
      "a.txt": "edited\n",
      "new.txt": "new\n",
      "docs/خطة.txt": "plan\n",
      ".env": "API_KEY=made-up\n",
      "debug.log": "noise\n",
    });
    git(repo, "add", "new.txt");
    fs.rmSync(path.join(repo, "old.txt"));
    const status = git(repo, "status", "--porcelain", "-uall");
    const index = fs.readFileSync(path.join(repo, ".git", "index"));
    const board = makeBoard(repo);

    const res = await board.save();

    expect(res.ok).toBe(true);
    expect(res.dirtyCheckpointRef).toMatch(/^refs\/executive-center\/dirty-checkpoints\//);
    const changed = git(repo, "-c", "core.quotepath=false", "diff", "--name-status", "HEAD", res.dirtyCheckpointRef!);
    expect(changed.split(/\r?\n/).sort()).toEqual(["A\tdocs/خطة.txt", "A\tnew.txt", "D\told.txt", "M\ta.txt"]);
    expect(git(repo, "show", `${res.dirtyCheckpointRef}:docs/خطة.txt`)).toBe("plan");
    expect(res.dirtyFileCount).toBe(4);
    expect(board.log()).toMatch(/files in it: 4\. Left out: 1\b/);
    // Neither the folder nor the owner's own index changed.
    expect(fs.readFileSync(path.join(repo, ".git", "index")).equals(index)).toBe(true);
    expect(git(repo, "status", "--porcelain", "-uall")).toBe(status);
  });

  it("saves a point when only new files exist, and claims no files when everything is committed", async () => {
    const repo = makeRepo();
    const board = makeBoard(repo);
    const clean = await board.save();
    expect(clean).toMatchObject({ ok: true, dirtyCheckpointRef: null, dirtyFileCount: 0 });
    expect(board.log()).not.toMatch(/in it: \d/);

    write(repo, { "only-new.txt": "x\n" });
    const res = await board.save();
    expect(res).toMatchObject({ ok: true, dirtyFileCount: 1 });
    expect(git(repo, "show", `${res.dirtyCheckpointRef}:only-new.txt`)).toBe("x");
  });

  it("saves a repository that has no commit yet", async () => {
    const repo = tempDir("unborn");
    git(repo, "init", "-q", "--template=");
    write(repo, { "a.txt": "first\n" });
    const board = makeBoard(repo);
    const res = await board.save();
    expect(res.ok).toBe(true);
    expect(git(repo, "show", `${res.checkpointRef}:a.txt`)).toBe("first");
    // The owner's repository still has no commit and nothing staged.
    expect(git(repo, "status", "--porcelain", "-uall")).toBe("?? a.txt");
  });

  it("copies a folder without Git into the plugin's data folder and leaves the folder alone", async () => {
    const folder = tempDir("plain");
    write(folder, {
      "report.txt": "line one\r\nline two\r\n",
      "src/app.js": "work\n",
      ".gitattributes": "* text=auto\n",
      ".env": "API_KEY=made-up\n",
      "node_modules/lib/index.js": "dependency\n",
      "dist/app.js": "output\n",
      "front/.git/HEAD": "ref: refs/heads/main\n",
      "front/page.html": "nested\n",
    });
    fs.mkdirSync(path.join(folder, "front", ".git", "objects"));
    fs.mkdirSync(path.join(folder, "front", ".git", "refs"));
    const names = () => (fs.readdirSync(folder, { recursive: true }) as string[]).sort();
    const before = names();
    const board = makeBoard(folder);

    const res = await board.save();

    expect(res.ok).toBe(true);
    expect(names()).toEqual(before);
    const store = path.join(board.data, "safety", "proj_s.git");
    const inside = git(folder, `--git-dir=${store}`, "ls-tree", "-r", "--name-only", res.checkpointRef!);
    expect(inside.split(/\r?\n/).sort()).toEqual([".gitattributes", "front/page.html", "report.txt", "src/app.js"]);
    const bytes = execFileSync("git", [`--git-dir=${store}`, "cat-file", "blob", `${res.checkpointRef}:report.txt`]);
    expect(bytes.toString()).toBe("line one\r\nline two\r\n");
    // This commit is not in the owner's folder: nothing may offer it as a Git rollback target.
    expect(res.checkpointSha).toBeNull();
    expect(board.log()).toMatch(/Files in it: 4\. Left out: 1\b/);
  });

  it("keeps edits to tracked source files whatever their name, but no secret file", async () => {
    const repo = makeRepo();
    write(repo, { "src/password-reset.tsx": "v1\n", ".env": "KEY=old\n", "big.bin": "small\n" });
    git(repo, "add", "-f", ".");
    git(repo, "commit", "-q", "-m", "more");
    write(repo, { "src/password-reset.tsx": "v2\n", ".env": "KEY=new\n", "big.bin": "x".repeat(3000) });
    SAFETY_LIMITS.fileBytes = 2000;
    const board = makeBoard(repo);
    const res = await board.save();
    expect(res).toMatchObject({ ok: true, dirtyFileCount: 1, leftOutFileCount: 2 });
    const inside = git(repo, "ls-tree", "-r", "--name-only", res.dirtyCheckpointRef!).split(/\r?\n/);
    expect(git(repo, "show", `${res.dirtyCheckpointRef}:src/password-reset.tsx`)).toBe("v2");
    // Their old version must not look like the state that was saved.
    expect(inside).not.toContain(".env");
    expect(inside).not.toContain("big.bin");
  });

  it("saves the folder in the middle of an unfinished merge", async () => {
    const repo = makeRepo();
    git(repo, "checkout", "-q", "-b", "other");
    write(repo, { "a.txt": "theirs\n" });
    git(repo, "commit", "-q", "-am", "theirs");
    git(repo, "checkout", "-q", "main");
    write(repo, { "a.txt": "ours\n" });
    git(repo, "commit", "-q", "-am", "ours");
    expect(() => git(repo, "merge", "-q", "other")).toThrow();
    const board = makeBoard(repo);
    const res = await board.save();
    expect(res).toMatchObject({ ok: true, dirtyFileCount: 1 });
    expect(git(repo, "show", `${res.dirtyCheckpointRef}:a.txt`)).toContain("<<<<<<<");
  });

  it("saves only the project's new files when the project is one folder of a larger repository", async () => {
    const repo = makeRepo();
    write(repo, { "apps/[one]/new.txt": "mine\n", "apps/two/other.txt": "not this project\n" });
    const board = makeBoard(path.join(repo, "apps", "[one]"));
    const res = await board.save();
    expect(res).toMatchObject({ ok: true, store: "git", dirtyFileCount: 1 });
    expect(git(repo, "ls-tree", "-r", "--name-only", res.dirtyCheckpointRef!)).toContain("apps/[one]/new.txt");

    // A repository further up that ignores the folder is no protection for it.
    write(repo, { ".gitignore": "apps/\n" });
    const again = await board.save();
    expect(again).toMatchObject({ ok: true, store: "private", dirtyFileCount: 1 });
  });

  it("leaves out a file Git refuses instead of losing the whole copy", async () => {
    const folder = tempDir("refused");
    // Git skips this name on every system without an error; Windows does the same with a file called "nul".
    write(folder, { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "git~1": "x\n" });
    const res = await makeBoard(folder).save();
    expect(res).toMatchObject({ ok: true, dirtyFileCount: 3, leftOutFileCount: 1 });
  });

  it.runIf(process.platform === "win32")("leaves out a file another program has locked, and nothing else", async () => {
    const repo = makeRepo();
    write(repo, { "a.txt": "edited\n", "b.txt": "b\n", "locked.txt": "x\n" });
    const script = "$f=[IO.File]::Open($env:LOCKED,'Open','ReadWrite','None'); 'locked'; Start-Sleep 120";
    const holder = spawn("powershell.exe", ["-NoProfile", "-Command", script], {
      env: { ...process.env, LOCKED: path.join(repo, "locked.txt") },
      windowsHide: true,
    });
    try {
      await once(holder.stdout, "data");
      const res = await makeBoard(repo).save();
      expect(res).toMatchObject({ ok: true, dirtyFileCount: 2, leftOutFileCount: 1 });
      expect(git(repo, "show", `${res.dirtyCheckpointRef}:a.txt`)).toBe("edited");
    } finally {
      holder.kill();
      await once(holder, "exit");
    }
  });

  it("keeps the small files when the size limit is reached, and later saves stay inside it too", async () => {
    const folder = tempDir("limit");
    write(folder, { "a.txt": "a\n", "media-1.bin": "1".repeat(900), "media-2.bin": "2".repeat(901) });
    SAFETY_LIMITS.pointBytes = 1000;
    const board = makeBoard(folder);
    expect(await board.save()).toMatchObject({ ok: true, dirtyFileCount: 2, leftOutFileCount: 1 });
    write(folder, { "b.txt": "b".repeat(200) });
    expect(await board.save()).toMatchObject({ ok: true, dirtyFileCount: 2, leftOutFileCount: 2 });
  });
});

describe("safety points do not pile up", () => {
  const refs = (dir: string, where: string[] = []) =>
    git(dir, ...where, "for-each-ref", "--format=%(refname)", "refs/executive-center").split(/\r?\n/).filter(Boolean);

  it("keeps a limited number, always the newest one, and the one the night rollback needs", async () => {
    const repo = makeRepo();
    const board = makeBoard(repo);
    SAFETY_LIMITS.chosenPoints = 2;
    const saved = [];
    for (let i = 0; i < 4; i += 1) {
      write(repo, { "new.txt": `${i}\n` });
      saved.push(await board.save("pre_overnight"));
      if (i === 0) {
        board.db.setOvernightMission({
          checkpoints: [{ projectId: "proj_s", checkpointRef: saved[0]!.checkpointRef, dirtyCheckpointRef: saved[0]!.dirtyCheckpointRef }],
        } as never);
      }
    }
    git(repo, "update-ref", "refs/executive-center/pre-rollback/20260101-000000", "HEAD");
    const expected = [saved[0]!, saved[2]!, saved[3]!].flatMap((r) => [r.checkpointRef!, r.dirtyCheckpointRef!]);
    expect(refs(repo).sort()).toEqual([...expected, "refs/executive-center/pre-rollback/20260101-000000"].sort());
  });

  it("makes no second point before a start when nothing has changed, but always one the owner asks for", async () => {
    const folder = tempDir("same");
    write(folder, { "a.txt": "a\n" });
    const board = makeBoard(folder);
    const first = await board.save("pre_dispatch");
    const second = await board.save("pre_dispatch");
    expect(second).toMatchObject({ ok: true, unchanged: true, checkpointRef: first.checkpointRef });
    const asked = await board.save();
    expect(asked.checkpointRef).not.toBe(first.checkpointRef);
    write(folder, { "a.txt": "changed\n" });
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: true, unchanged: false });
    expect(board.log().match(/Safety copy saved/g)).toHaveLength(3);
  });

  it("shrinks a private copy that has grown too large, down to the newest point at most", async () => {
    const folder = tempDir("grown");
    const board = makeBoard(folder);
    const noise = () => Array.from({ length: 3000 }, () => Math.random().toString(36)).join("");
    let last = await board.save();
    SAFETY_LIMITS.privateStoreBytes = 100_000;
    for (let i = 0; i < 4; i += 1) {
      write(folder, { "data.txt": noise() });
      last = await board.save();
    }
    const store = path.join(board.data, "safety", "proj_s.git");
    const left = refs(folder, [`--git-dir=${store}`]);
    expect(left.length).toBeLessThan(4);
    expect(left).toContain(last.checkpointRef);
    expect(git(folder, `--git-dir=${store}`, "cat-file", "-s", `${last.checkpointRef}:data.txt`)).toBe(
      String(fs.statSync(path.join(folder, "data.txt")).size),
    );
  });
});

describe("when no copy can be made the owner reads it once and work goes on", () => {
  it("sends a new point to the open board the way every other change is sent", async () => {
    const board = makeBoard(makeRepo());
    await board.save();
    expect(board.room.realtime.publish).toHaveBeenCalledWith("state-changed", { updatedAt: expect.any(Number) });
    // The window then asks for what changed.
    expect(buildLiveSnapshot(board.db, { lite: false }).projectMemories).toEqual([
      expect.objectContaining({ projectId: "proj_s" }),
    ]);
  });

  it("tells the project card and the activity log one time, and clears it after a copy was saved", async () => {
    const folder = tempDir("large");
    write(folder, { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const board = makeBoard(folder);
    const memory = () => board.db.getProjectMemory("proj_s");
    SAFETY_LIMITS.files = 2;
    const res = await board.save("pre_dispatch");
    expect(res).toMatchObject({ ok: false, problem: "too_large" });
    expect(res.error).toBe("The folder holds more files than a safety copy can take.");
    expect(memory()).toMatchObject({ safetyProblem: "too_large", safetyStore: "private", checkpointRef: null });
    await board.save("pre_dispatch");
    await board.save();
    expect(board.log().match(/No safety copy/g)).toHaveLength(1);
    expect(board.log()).not.toMatch(/saved \(/);
    // The second start did not even try, so there is nothing new to write down.
    expect(board.room.log.warn).toHaveBeenCalledTimes(2);

    SAFETY_LIMITS.files = 50_000;
    // Single starts wait before they try a folder again that was too big; the owner's own click does not.
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: false, problem: "too_large" });
    expect(await board.save()).toMatchObject({ ok: true, dirtyFileCount: 3 });
    expect(memory()?.safetyProblem).toBeUndefined();
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: true });
  });

  it("counts the files of a huge folder itself, because Git needs minutes to list millions", async () => {
    const folder = tempDir("huge");
    write(folder, {
      "a.txt": "a\n",
      "deep/er/b.txt": "b\n",
      "deep/node_modules/x/1.js": "1\n",
      "deep/node_modules/x/2.js": "2\n",
    });
    const board = makeBoard(folder);
    const said = () => board.room.log.warn.mock.calls.map(([line]) => String(line)).join("\n");
    SAFETY_LIMITS.files = 2;
    expect(await board.save()).toMatchObject({ ok: true, dirtyFileCount: 2 });

    write(folder, { "deep/er/c.txt": "c\n", "d.txt": "d\n" });
    expect(await board.save()).toMatchObject({ ok: false, problem: "too_large" });
    expect(said()).toMatch(/more than 2 files/);
  });

  it("says in Arabic why, and stays silent about a folder that is empty or missing", async () => {
    const folder = tempDir("quiet");
    const board = makeBoard(folder);
    board.db.setLocale("ar");
    expect(await board.save()).toMatchObject({ ok: false, problem: "empty_folder", error: expect.stringMatching(/فارغ/) });
    fs.rmdirSync(folder);
    expect(await board.save()).toMatchObject({ ok: false, problem: "no_folder" });
    expect(board.log()).toBe("");
    fs.mkdirSync(folder);
    write(folder, { ".env": "KEY=1\n" });
    expect(await board.save()).toMatchObject({ ok: false, problem: "nothing_saved" });
    expect(board.log()).toMatch(/تعذّر حفظ نسخة أمان/);
  });

  it("goes on trying soon after a save that was only slow", async () => {
    const folder = tempDir("slow");
    write(folder, { "a.txt": "a\n" });
    const board = makeBoard(folder);
    SAFETY_LIMITS.timeoutMs = 0;
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: false, problem: "timeout" });
    SAFETY_LIMITS.timeoutMs = 170_000;
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: false, problem: "timeout" });
    const later = Date.now() + 31 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await board.save("pre_dispatch")).toMatchObject({ ok: true });
  });

  it("makes a copy before every start in a folder without Git and warns the agent when there is none", async () => {
    const folder = tempDir("start");
    write(folder, { "a.txt": "a\n" });
    const board = makeBoard(folder);
    const start = () => safetyCopyBeforeStart(board.room as never, board.db, "proj_s");
    expect(await start()).toBe("");
    const first = board.db.getProjectMemory("proj_s")?.checkpointRef;
    write(folder, { "a.txt": "second\n" });
    expect(await start()).toBe("");
    expect(board.db.getProjectMemory("proj_s")?.checkpointRef).not.toBe(first);
    write(folder, { "b.txt": "b\n", "c.txt": "c\n" });
    SAFETY_LIMITS.files = 1;
    expect(await start()).toMatch(/no safety copy/);
  });

  it("starts the night with the points of all projects together, inside one time limit", async () => {
    const { db, room } = makeBoard(tempDir("night"));
    const ids = ["a", "b", "c", "d", "e", "f"].map((name) => `proj_${name}`);
    db.syncProjects(ids.map((id) => ({ id, name: `Name ${id}`, kind: "standard" as const })));
    for (const projectId of ids) {
      const sourcePath = tempDir(projectId);
      write(sourcePath, { "a.txt": "a\n" });
      db.updateProjectProfile({ projectId, sourcePath });
    }
    // The clock jumps past the limit as soon as the first point is saved.
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now");
    const begun = new Set<string>();
    let begunBeforeTheFirstWasDone = 0;
    const getProject = db.getProject.bind(db);
    vi.spyOn(db, "getProject").mockImplementation((id) => {
      begun.add(id);
      return getProject(id);
    });
    const setState = db.setProjectSafetyState.bind(db);
    vi.spyOn(db, "setProjectSafetyState").mockImplementation((...args) => {
      begunBeforeTheFirstWasDone ||= begun.size;
      clock.mockImplementation(() => realNow() + SAFETY_LIMITS.timeoutMs);
      return setState(...args);
    });

    const { mission } = await startOvernightMission(room as never, db, {
      projectIds: ids,
      includeOthers: true,
    });

    expect(begunBeforeTheFirstWasDone).toBe(4);
    const without = mission.checkpoints.filter((point) => !point.checkpointRef);
    expect(mission.checkpoints.map((point) => point.projectId)).toEqual(ids);
    expect(without.length).toBeGreaterThan(1);
    expect(without.length).toBeLessThan(ids.length);
    const names = without.map((point) => `\u2068${point.projectName}\u2069`).join(", ");
    expect(mission.warnings).toEqual([`No copy was saved before the night of: ${names}.`]);
    // Their own folders were not slow, so the next start in one of them saves it.
    clock.mockRestore();
    const next = await createProjectSafetyCheckpoint(room as never, db, without[0].projectId, "pre_dispatch");
    expect(next.ok).toBe(true);
  });

  it("saves the folder before an agent starts in it, and tells the agent when that was not possible", async () => {
    const folder = tempDir("dispatch");
    write(folder, { "work.txt": "the only copy\n" });
    const board = makeBoard(folder);
    const starts: Array<{ prompt: string; environment: unknown; copy: string | null }> = [];
    const copyOf = () => {
      const ref = board.db.getProjectMemory("proj_s")?.checkpointRef;
      return ref ? git(folder, `--git-dir=${path.join(board.data, "safety", "proj_s.git")}`, "show", `${ref}:work.txt`) : null;
    };
    const room = {
      ...board.room,
      pluginId: "executive-center",
      sdk: {
        projects: { list: async () => [] },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            starts.push({ prompt: String(args.prompt), environment: args.environment, copy: copyOf() });
            return makeThreadResponse({ id: `thr_${starts.length}`, projectId: "proj_s" });
          },
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_s" }),
          update: async () => undefined,
          stop: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
        },
        environments: { diffFiles: async () => ({ files: [] }) },
      },
    };
    const start = async (title: string) => {
      const task = board.db.createTask({ projectId: "proj_s", title, assignedSeatId: "seat_builder" });
      await dispatchTaskStep(room as never, board.db, task.id, { ownerExplicit: true, stepIndex: 1 });
      // Tasks take turns in a folder without Git: the next one starts after this one is finished.
      board.db.updateTask(task.id, { stage: "done" }, "owner");
      return starts.at(-1)!;
    };

    const first = await start("First change");
    expect(first.environment).toEqual({ type: "project-default" });
    expect(first.copy).toBe("the only copy");
    expect(first.prompt).not.toMatch(/no safety copy/);

    write(folder, { "work.txt": "changed by the first agent\n" });
    expect((await start("Second change")).copy).toBe("changed by the first agent");

    SAFETY_LIMITS.files = 0;
    expect((await start("Third change")).prompt).toMatch(/no safety copy of this project folder/);
    expect(board.log().match(/No safety copy/g)).toHaveLength(1);
  });
});

describe("a safety point can be brought back", () => {
  const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8");

  it("brings back a lost new file and an edited one, leaves newer files alone, and can be undone", async () => {
    const repo = makeRepo();
    write(repo, { "a.txt": "edited\n", "notes/plan.txt": "the only copy\n" });
    const board = makeBoard(repo);
    const point = await board.save();
    fs.rmSync(path.join(repo, "notes"), { recursive: true });
    write(repo, { "a.txt": "damaged\n", "later.txt": "made afterwards\n" });

    const res = await board.restore(point);

    expect(res).toMatchObject({ ok: true, restoredFileCount: 2 });
    expect(read(repo, "notes/plan.txt")).toBe("the only copy\n");
    expect(read(repo, "a.txt")).toBe("edited\n");
    expect(read(repo, "later.txt")).toBe("made afterwards\n");
    expect(board.log()).toMatch(/Safety point of .+ restored/);

    const { points } = await listProjectSafetyPoints(board.db, "proj_s");
    expect(points.map((p) => p.reason)).toEqual(["before_restore", "owner_manual"]);
    expect(points[0]!.createdAt).toBeGreaterThan(Date.now() - 600_000);
    await restoreProjectSafetyPoint(board.room as never, board.db, "proj_s", "git", points[0]!.id);
    expect(read(repo, "a.txt")).toBe("damaged\n");
  });

  it("undoes work that was committed since, and leaves nothing behind that would hold up merges", async () => {
    const repo = makeRepo();
    write(repo, { "draft.txt": "not in Git\n" });
    const board = makeBoard(repo);
    const point = await board.save();
    write(repo, { "a.txt": "bad change\n", "draft.txt": "changed\n" });
    git(repo, "rm", "-q", "old.txt");
    git(repo, "commit", "-q", "-am", "an agent's work");
    write(repo, { "staged.txt": "the owner's own\n" });
    git(repo, "add", "staged.txt");

    const res = await board.restore(point);

    expect(res).toMatchObject({ ok: true, restoredFileCount: 3 });
    expect(git(repo, "show", "HEAD:a.txt")).toBe("one");
    expect(git(repo, "show", "HEAD:old.txt")).toBe("old");
    expect(read(repo, "draft.txt")).toBe("not in Git\n");
    // What was never in Git stays out of it, and what the owner prepared is not swept into the commit.
    expect(git(repo, "status", "--porcelain", "-uall").split(/\r?\n/).sort()).toEqual(["?? draft.txt", "A  staged.txt"]);
    expect(git(repo, "log", "-1", "--format=%an")).toBe("Test");
  });

  it("puts a folder without Git back byte for byte, even when the whole folder is gone", async () => {
    const folder = tempDir("gone");
    const files = { "report.txt": "one\r\ntwo\n", "deep/er/لوحة.txt": "x\n", ".gitattributes": "* text eol=lf\n" };
    write(folder, files);
    const board = makeBoard(folder);
    const point = await board.save();
    fs.rmSync(folder, { recursive: true });
    expect(await board.restore(point)).toMatchObject({ ok: true, restoredFileCount: 3 });
    for (const [name, text] of Object.entries(files)) expect(read(folder, name)).toBe(text);
    expect(await board.restore(point)).toMatchObject({ ok: true, restoredFileCount: 0 });
  });

  it("never writes over something it could not save first", async () => {
    const outside = tempDir("outside");
    write(outside, { "c.txt": "belongs to someone else\n" });
    const folder = tempDir("careful");
    write(folder, { "a.txt": "small\n", "b.txt": "file\n", "link/c.txt": "inside\n", "d.txt": "back\n" });
    const board = makeBoard(folder);
    const point = await board.save();
    SAFETY_LIMITS.fileBytes = 100;
    write(folder, { "a.txt": "now far too large to be copied ".repeat(10) });
    fs.rmSync(path.join(folder, "b.txt"));
    write(folder, { "b.txt/new.txt": "a folder took its place\n" });
    fs.rmSync(path.join(folder, "link"), { recursive: true });
    fs.symlinkSync(outside, path.join(folder, "link"), "junction");
    fs.rmSync(path.join(folder, "d.txt"));

    const res = await board.restore(point);

    expect(res).toMatchObject({ ok: true, restoredFileCount: 1 });
    expect(res.message).toMatch(/Not brought back: 3\b/);
    expect(read(folder, "a.txt")).toMatch(/far too large/);
    expect(read(folder, "b.txt/new.txt")).toBe("a folder took its place\n");
    expect(read(outside, "c.txt")).toBe("belongs to someone else\n");
    expect(read(folder, "d.txt")).toBe("back\n");
  });

  it("changes nothing during a merge, for an unknown point, or when the present state cannot be saved", async () => {
    const repo = makeRepo();
    const board = makeBoard(repo);
    const point = await board.save();
    write(repo, { "a.txt": "now\n" });
    write(repo, { ".git/MERGE_HEAD": `${git(repo, "rev-parse", "HEAD")}\n` });
    expect(await board.restore(point)).toMatchObject({ ok: false, message: expect.stringMatching(/^Work is going into this project now/) });
    fs.rmSync(path.join(repo, ".git", "MERGE_HEAD"));
    for (const id of ["20200101-000000-000-owner_manual", "../../heads/main", "-f"]) {
      const res = await restoreProjectSafetyPoint(board.room as never, board.db, "proj_s", "git", id);
      expect(res).toMatchObject({ ok: false, restoredFileCount: 0 });
    }
    SAFETY_LIMITS.files = 0;
    expect(await board.restore(point)).toMatchObject({ ok: false, message: expect.stringMatching(/nothing was changed/i) });
    expect(read(repo, "a.txt")).toBe("now\n");
    // The owner may no longer be looking at the button when a slow attempt fails.
    expect(board.log()).toMatch(/was not restored.*could not be saved first/);
    expect(board.log()).not.toMatch(/Safety point of/);

    const gone = path.join(tempDir("never"), "project");
    const other = makeBoard(gone);
    const unknown = await restoreProjectSafetyPoint(other.room as never, other.db, "proj_s", "private", "20200101-000000-000-owner_manual");
    expect(unknown).toMatchObject({ ok: false, restoredFileCount: 0 });
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(path.join(other.data, "safety"))).toBe(false);
  });

  it("does not call a point restored when none of its files could come back", async () => {
    const folder = tempDir("taken");
    write(folder, { "b.txt": "file\n" });
    const board = makeBoard(folder);
    const point = await board.save();
    fs.rmSync(path.join(folder, "b.txt"));
    write(folder, { "b.txt/new.txt": "a folder took its place\n" });
    expect(await board.restore(point)).toMatchObject({ ok: false, restoredFileCount: 0 });
    expect(board.log()).toMatch(/was not restored/);
    expect(board.log()).not.toMatch(/Safety point of/);
  });

  it("brings an older copy back into a folder that has got its Git repository since then", async () => {
    const folder = tempDir("later-git");
    write(folder, { "a.txt": "first idea\n", "b.txt": "same\n" });
    const board = makeBoard(folder);
    const point = await board.save();
    fs.cpSync(path.join(template, ".git"), path.join(folder, ".git"), { recursive: true });
    write(folder, { "a.txt": "second idea\n" });
    git(folder, "add", "-A");
    git(folder, "commit", "-q", "-m", "now in Git");
    expect(await board.restore(point)).toMatchObject({ ok: true, restoredFileCount: 1 });
    expect(git(folder, "show", "HEAD:a.txt")).toBe("first idea");
    expect(git(folder, "status", "--porcelain")).toBe("");
  });
});

describe("a new project gets its Git repository", () => {
  it("when the plugin makes the folder, without touching the settings of the computer", async () => {
    const settings = forgetGitIdentity();
    const folder = path.join(tempDir("new"), "my shop");
    const host = await makeHost();

    const id = await host.create(folder);

    expect(git(folder, "log", "--format=%an <%ae>")).toBe("Executive Center <executive-center@localhost>");
    expect(git(folder, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(folder, "status", "--porcelain")).toBe("");
    expect(fs.readFileSync(settings, "utf8")).toBe("");
    expect(await host.memory(id)).toMatchObject({ safetyStore: "git" });
  });

  it("but never in a folder that has something in it, or that belongs to a repository already", async () => {
    const host = await makeHost();
    const folder = tempDir("mine");
    write(folder, { "index.html": "<h1>Mine</h1>\n" });
    const id = await host.create(folder);
    expect(fs.readdirSync(folder)).toEqual(["index.html"]);
    // The board knows at once that this project has no Git, so it can offer the button.
    expect(await host.memory(id)).toMatchObject({ safetyStore: "private" });

    const repo = makeRepo();
    const inside = await host.create(path.join(repo, "apps", "new-app"));
    expect(fs.existsSync(path.join(repo, "apps", "new-app", ".git"))).toBe(false);
    expect(await host.memory(inside)).toMatchObject({ safetyStore: "git" });
  });

  it("with a button for a folder that has files: everything the owner made goes in, the rest is named", async () => {
    forgetGitIdentity();
    const host = await makeHost();
    const folder = tempDir("button");
    const files = {
      "index.html": "<h1>Mine</h1>\r\n",
      "docs/خطة.txt": "plan\n",
      ".env": "API_KEY=made-up\n",
      "keys/#1 [old].pem": "made-up\n",
      "node_modules/lib/index.js": "x\n",
      "node_modules/lib/dist/lib.js": "x\n",
      "dist/app.js": "built\n",
      "video.mov": "v".repeat(2000),
    };
    write(folder, files);
    const id = await host.create(folder);
    await host.rpc("createProjectSafetyCheckpoint", { projectId: id, reason: "owner_manual" });
    SAFETY_LIMITS.fileBytes = 1000;

    const res = await host.rpc("createProjectGitRepository", { projectId: id });

    expect(res).toMatchObject({ ok: true });
    expect(res.message).toMatch(/files in it: 2\b/i);
    expect(res.message).toMatch(/left out: 3\b/i);
    expect(git(folder, "-c", "core.quotepath=false", "ls-tree", "-r", "--name-only", "HEAD").split(/\r?\n/).sort()).toEqual([
      "docs/خطة.txt",
      "index.html",
    ]);
    // What may never be added by accident is ignored; a large file stays visible to the owner.
    expect(git(folder, "status", "--porcelain", "-uall")).toBe("?? video.mov");
    for (const [name, text] of Object.entries(files)) expect(fs.readFileSync(path.join(folder, name), "utf8")).toBe(text);
    expect(await host.memory(id)).toMatchObject({ safetyStore: "git", checkpointSha: git(folder, "rev-parse", "HEAD") });
    // The copy from before is still there to go back to.
    const { points } = await host.rpc<{ points: SafetyPoint[] }>("listProjectSafetyPoints", { projectId: id });
    expect(points.map((p) => p.store).sort()).toEqual(["git", "private"]);
    expect((await host.board()).activity.map((a) => a.summary).join("\n")).toMatch(/Git is set up for this project/);

    const again = await host.rpc("createProjectGitRepository", { projectId: id });
    expect(again.message).toMatch(/already/);
    expect(git(folder, "rev-list", "--count", "HEAD")).toBe("1");
  });

  it("which also solves a folder that is too large for a copy, because later points only hold what changed", async () => {
    const host = await makeHost();
    const folder = tempDir("many");
    write(folder, { "1.txt": "1\n", "2.txt": "2\n", "3.txt": "3\n", "4.txt": "4\n" });
    const id = await host.create(folder);
    const save = () => host.rpc("createProjectSafetyCheckpoint", { projectId: id, reason: "owner_manual" });
    SAFETY_LIMITS.files = 2;
    SAFETY_LIMITS.pointBytes = 5;
    expect(await save()).toMatchObject({ ok: false });
    expect(await host.memory(id)).toMatchObject({ safetyProblem: "too_large" });

    const res = await host.rpc("createProjectGitRepository", { projectId: id });

    expect(res).toMatchObject({ ok: true, message: expect.stringMatching(/files in it: 4\b/i) });
    expect(git(folder, "ls-files").split(/\r?\n/)).toEqual(["1.txt", "2.txt", "3.txt", "4.txt"]);
    write(folder, { "1.txt": "x\n" });
    expect(await save()).toMatchObject({ ok: true, dirtyFileCount: 1 });
    expect((await host.memory(id))?.safetyProblem).toBeUndefined();
  });

  it("leaves no half-made repository behind, and does not start one under a working agent", async () => {
    const host = await makeHost();
    const folder = tempDir("half");
    write(folder, { "a.txt": "a\n" });
    const id = await host.create(folder);
    SAFETY_LIMITS.files = 0;
    const failed = await host.rpc("createProjectGitRepository", { projectId: id });
    expect(failed).toMatchObject({ ok: false, message: expect.stringMatching(/Git was not set up for this project\.$/) });
    expect(fs.readdirSync(folder)).toEqual(["a.txt"]);

    SAFETY_LIMITS.files = limits.files;
    const { snapshot } = await byHand(host.harness).createTask({ projectId: id, title: "Busy" });
    host.bb.storage.database().prepare("UPDATE tasks SET stage = 'doing', active_thread_id = 'thr_1' WHERE id = ?").run(snapshot.tasks[0]!.id);
    const busy = await host.rpc("createProjectGitRepository", { projectId: id });
    expect(busy).toMatchObject({ ok: false, message: expect.stringMatching(/agent is working/i) });
    expect(fs.readdirSync(folder)).toEqual(["a.txt"]);
  });

  it("and a project that is deleted for good takes its private copies with it", async () => {
    const host = await makeHost();
    const folder = tempDir("deleted");
    write(folder, { "a.txt": "a\n" });
    const id = await host.create(folder);
    await host.rpc("createProjectSafetyCheckpoint", { projectId: id });
    expect(fs.readdirSync(host.copies)).toEqual([`${id}.git`]);
    await host.rpc("deleteCloudroomProject", { projectId: id, confirmName: "Shop" });
    expect(fs.readdirSync(host.copies)).toEqual([]);
    expect(fs.readdirSync(folder)).toEqual(["a.txt"]);
  });

  it("also when a merge deletes it", async () => {
    const host = await makeHost();
    const ids: string[] = [];
    for (const name of ["merge-from", "merge-into"]) {
      const folder = tempDir(name);
      write(folder, { [`${name}.txt`]: "a\n" });
      ids.push(await host.create(folder));
      await host.rpc("createProjectSafetyCheckpoint", { projectId: ids.at(-1)! });
    }
    const [from, into] = ids as [string, string];
    const { result } = await host.rpc<{ result: { sourceOutcomes: unknown[] } }>("mergeCloudroomProjects", {
      sourceProjectIds: [from],
      targetProjectId: into,
      afterMergeSourceAction: "delete",
      confirmSourceNames: { [from]: "Shop" },
    });
    expect(result.sourceOutcomes).toMatchObject([{ projectId: from, outcome: "deleted" }]);
    expect(fs.readdirSync(host.copies)).toEqual([`${into}.git`]);
  });
});

describe("the owner sees where his files are safe and acts on it", () => {
  const snapshotWith = (...state: Parameters<ExecutiveCenterDb["setProjectSafetyState"]>) => {
    const { db } = makeBoard(tempDir("ui"));
    db.setLocale("ar");
    db.updateProjectProfile({ projectId: "proj_s", ultimateGoal: "متجر صغير" });
    db.setProjectSafetyState(...state);
    return db.getSnapshot();
  };
  const memoryIn = (snapshot: BoardSnapshot) => snapshot.projectMemories![0]!;

  it.each([
    {
      locale: "ar",
      list: "مشاريعك",
      notice: "لا توجد نسخة احتياطية",
      why: "في المجلد ملفات أكثر مما تتسع له نسخة أمان.",
      git: "استعمل Git لهذا المشروع",
    },
    {
      locale: "en",
      list: "Your projects",
      notice: "No backup",
      why: "The folder holds more files than a safety copy can take.",
      git: "Use Git for this project",
    },
  ] as const)("says a missing copy once, on the project page, with the button for Git, and not in the rows of the projects ($locale)", async (words) => {
    resetUiStateForTest();
    const boardWith = (...state: Parameters<typeof snapshotWith>) => ({ ...snapshotWith(...state), locale: words.locale });
    const snapshot = boardWith("proj_s", "private", "too_large");
    const good = vi.spyOn(toast, "success");
    const made: unknown[] = [];
    const app = await loadPluginApp(() => import("../app"));
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot }),
        focusGmProject: () => ({ snapshot: { ...snapshot, focusedProjectId: "proj_s" } }),
        getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
        createProjectGitRepository: (input: unknown) => {
          made.push(input);
          return { ok: true, message: "أصبح لهذا المشروع مستودع Git.", snapshot: boardWith("proj_s", "git", null) };
        },
      },
    });
    onTestFinished(() => slot.lifecycle.unmount());
    const row = async () => within(await slot.findByRole("region", { name: words.list })).getByRole("button", { name: /Safe/ });
    expect((await row()).textContent).not.toMatch(/نسخة|copy|backup/);
    fireEvent.click(await row());

    // One quiet line, so it does not stand over a question that waits for him.
    const line = await slot.findByRole("button", { name: words.notice });
    const notice = line.parentElement!;
    expect(notice.textContent).not.toContain(words.why);
    fireEvent.click(line);
    expect(notice.textContent).toContain(words.why);
    fireEvent.click(within(notice).getByRole("button", { name: words.git }));
    await waitFor(() => expect(good).toHaveBeenCalledWith("أصبح لهذا المشروع مستودع Git.", RTL));
    expect(made).toEqual([{ projectId: "proj_s" }]);
    await waitFor(() => expect(slot.queryByRole("button", { name: words.notice })).toBeNull());
  });

  it("offers Git with the settings of the project, and never a button that cannot work", () => {
    const show = (snapshot: BoardSnapshot, component: typeof SafetyNotice | typeof ProjectMemoryPanel) => {
      const props = { projectId: "proj_s", memory: memoryIn(snapshot), locale: "ar" as const };
      const slot = renderSlot({ component: component as typeof SafetyNotice }, props, { pluginId: "executive-center" });
      onTestFinished(() => slot.lifecycle.unmount());
      return within(slot.container);
    };
    const withoutGit = snapshotWith("proj_s", "private", null);
    expect(show(withoutGit, SafetyNotice).queryAllByRole("button")).toEqual([]);
    const settings = show(withoutGit, ProjectMemoryPanel);
    fireEvent.click(settings.getByRole("button", { name: /^نقاط الأمان/ }));
    expect(settings.getByRole("button", { name: "استعمل Git لهذا المشروع" })).toBeTruthy();

    const noProgram = show(snapshotWith("proj_s", null, "git_missing"), SafetyNotice);
    fireEvent.click(noProgram.getByRole("button", { name: "لا توجد نسخة احتياطية" }));
    expect(noProgram.getByText(/برنامج Git غير مثبّت/)).toBeTruthy();
    expect(noProgram.getAllByRole("button").map((b) => b.textContent)).toEqual(["لا توجد نسخة احتياطية", "احفظ نسخة الآن"]);
  });

  it("brings an earlier state back only after a second click, and says what happened", async () => {
    const snapshot = snapshotWith("proj_s", "private", null);
    const good = vi.spyOn(toast, "success");
    const bad = vi.spyOn(toast, "error");
    const restored: unknown[] = [];
    let answer: () => unknown = () => ({ ok: true, message: "الملفات التي عادت كما كانت: 3.", restoredFileCount: 3, snapshot });
    const points: SafetyPoint[] = Array.from({ length: 9 }, (_, i) => ({
      id: `2026122${8 - (i % 8)}-06150${i}-123-owner_manual`,
      store: "private",
      createdAt: Date.UTC(2026, 11, 28 - i, 6, 15),
      reason: "owner_manual",
    }));
    const view = renderSlot(
      { component: ProjectMemoryPanel },
      { projectId: "proj_s", memory: memoryIn(snapshot), locale: "ar", agentWorking: true },
      {
        pluginId: "executive-center",
        rpc: {
          createProjectSafetyCheckpoint: () => ({ ok: true, message: "حُفظت نسخة أمان.", snapshot }),
          listProjectSafetyPoints: () => ({ points }),
          restoreProjectSafetyPoint: (input: unknown) => {
            restored.push(input);
            return answer();
          },
        },
      },
    );
    fireEvent.click(view.getByRole("button", { name: /^نقاط الأمان/ }));
    fireEvent.click(view.getByRole("button", { name: "احفظ نقطة أمان" }));
    await waitFor(() => expect(good).toHaveBeenCalledWith("حُفظت نسخة أمان.", RTL));

    const list = await view.findByRole("group", { name: "العودة إلى حالة سابقة" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(6));
    fireEvent.click(within(list).getByRole("button", { name: "أظهر الباقي (3)" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(9);
    expect(list.textContent).not.toMatch(/[٠-٩۰-۹]/);
    expect(list.textContent).toContain("بطلب منك");

    const first = () => within(within(list).getAllByRole("listitem")[0]!);
    fireEvent.click(first().getByRole("button", { name: /^استرجاع/ }));
    expect(list.textContent).toContain("تُحفظ الحالة الحالية أولًا");
    expect(list.textContent).toContain("يعمل وكيل في هذا المجلد الآن");
    fireEvent.click(first().getByRole("button", { name: "رجوع" }));
    expect(restored).toEqual([]);

    fireEvent.click(first().getByRole("button", { name: /^استرجاع/ }));
    fireEvent.click(first().getByRole("button", { name: "نعم، أعد الملفات" }));
    await waitFor(() => expect(good).toHaveBeenCalledWith("الملفات التي عادت كما كانت: 3.", RTL));
    expect(restored).toEqual([{ projectId: "proj_s", store: "private", pointId: points[0]!.id }]);

    // A slow restore goes on after Cloudroom has given up on the request: that is not called a failure.
    answer = () => {
      throw new Error("RPC timed out after 75000ms");
    };
    await waitFor(() => expect(first().getByRole("button", { name: /^استرجاع/ })).toBeTruthy());
    fireEvent.click(first().getByRole("button", { name: /^استرجاع/ }));
    fireEvent.click(first().getByRole("button", { name: "نعم، أعد الملفات" }));
    await waitFor(() => expect(bad).toHaveBeenCalledWith(expect.stringContaining("عُد إلى هنا بعد قليل"), RTL));
    expect(bad.mock.calls.flat().join(" ")).not.toMatch(/RPC|75000/);
    view.lifecycle.unmount();
  });
});
