// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  CommandTimeoutError,
  importCommands,
  importGithubRepos,
  parseGithubRepoSpec,
  removeBrokenCopies,
  runImportCommand,
  scanGithubAccountRepos,
  type CommandRunner,
} from "../src/server/github-import";
import {
  executeMergeProjects,
  previewMergeProjects,
} from "../src/server/project-merge";
import { rpcContract } from "../src/server/rpc-contract";

describe("GitHub import & safe project merging", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("parses valid GitHub repo specs and rejects invalid/traversal inputs", () => {
    expect(parseGithubRepoSpec("https://github.com/Acme/Atlas.git")).toEqual({
      owner: "Acme",
      name: "Atlas",
      fullName: "Acme/Atlas",
      cloneUrl: "https://github.com/Acme/Atlas.git",
    });
    expect(parseGithubRepoSpec("git@github.com:org/nova-app.git")).toEqual({
      owner: "org",
      name: "nova-app",
      fullName: "org/nova-app",
      cloneUrl: "https://github.com/org/nova-app.git",
    });
    expect(parseGithubRepoSpec("basil-labs/core")).toEqual({
      owner: "basil-labs",
      name: "core",
      fullName: "basil-labs/core",
      cloneUrl: "https://github.com/basil-labs/core.git",
    });
    expect(() => parseGithubRepoSpec("../evil/repo")).toThrow();
    expect(() => parseGithubRepoSpec("https://gitlab.com/org/repo")).toThrow();
  });

  it("scans GitHub repos with pagination/dedupe and imports/links/skips safely", async () => {
    const parentDir = await mkdtemp(path.join(os.tmpdir(), "cc-gh-"));
    tempDirs.push(parentDir);

    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([
      {
        id: "proj_existing",
        name: "ExistingApp",
        gitRemoteUrl: "https://github.com/acme/existing.git",
      },
    ]);

    const createdProjects: Array<{ id: string; name: string; path: string }> = [];
    const clonedCalls: string[][] = [];
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: { list: vi.fn(async () => [{ id: "host_1", status: "connected" }]) },
        projects: {
          list: vi.fn(async () => []),
          create: vi.fn(async (args: { name: string; source: { path: string } }) => {
            const id = `proj_gh_${createdProjects.length + 1}`;
            createdProjects.push({ id, name: args.name, path: args.source.path });
            return { id, name: args.name };
          }),
          update: vi.fn(async () => ({ ok: true })),
        },
      },
    };

    // Pre-create a conflicting non-empty folder and a matching existing clone folder
    const conflictDir = path.join(parentDir, "conflict");
    await mkdir(conflictDir, { recursive: true });
    await writeFile(path.join(conflictDir, "keep.txt"), "other repo", "utf8");

    const matchingDir = path.join(parentDir, "matched");
    await mkdir(path.join(matchingDir, ".git"), { recursive: true });
    await writeFile(path.join(matchingDir, ".git", "index"), "", "utf8");
    await writeFile(path.join(matchingDir, "README.md"), "# Matched", "utf8");

    const runMock: CommandRunner = async (file, args) => {
      if (file === "git" && args[0] === "--version") return { stdout: "git 2.45", stderr: "" };
      if (file === "gh" && args[0] === "--version") return { stdout: "gh 2.60", stderr: "" };
      if (file === "gh" && args[0] === "api" && args[1] === "user") {
        return { stdout: JSON.stringify({ login: "acme", name: "Acme Dev" }), stderr: "" };
      }
      if (file === "gh" && args[0] === "api" && args[1] === "--paginate") {
        return {
          stdout: JSON.stringify([
            [
              {
                full_name: "acme/existing",
                name: "existing",
                owner: { login: "acme", type: "User" },
                clone_url: "https://github.com/acme/existing.git",
                html_url: "https://github.com/acme/existing",
                private: false,
                archived: false,
                fork: false,
                language: "TypeScript",
                default_branch: "main",
                updated_at: "2026-12-01T00:00:00Z",
              },
              {
                full_name: "org-a/shared",
                name: "shared",
                owner: { login: "org-a", type: "Organization" },
                clone_url: "https://github.com/org-a/shared.git",
                html_url: "https://github.com/org-a/shared",
                private: true,
                archived: false,
                fork: false,
                language: "Python",
                default_branch: "main",
                updated_at: "2026-12-02T00:00:00Z",
              },
            ],
            [
              {
                full_name: "org-a/shared",
                name: "shared",
                owner: { login: "org-a", type: "Organization" },
                clone_url: "https://github.com/org-a/shared.git",
                updated_at: "2026-12-02T00:00:00Z",
              },
              {
                full_name: "org-b/shared",
                name: "shared",
                owner: { login: "org-b", type: "Organization" },
                clone_url: "https://github.com/org-b/shared.git",
                updated_at: "2026-12-03T00:00:00Z",
              },
            ],
          ]),
          stderr: "",
        };
      }
      if (file === "git" && args[0] === "-C" && args[2] === "remote") {
        const dirArg = args[1] ?? "";
        if (dirArg === matchingDir) {
          return { stdout: "https://github.com/acme/matched.git\n", stderr: "" };
        }
        return { stdout: "https://github.com/other/different.git\n", stderr: "" };
      }
      if (file === "git" && args[0] === "-C" && args[2] === "rev-parse") {
        return { stdout: "0123456789abcdef\n.git/index\n", stderr: "" };
      }
      if (file === "git" && args[0] === "-C" && args[2] === "config") {
        return { stdout: "", stderr: "" };
      }
      if (file === "gh" && args[0] === "repo" && args[1] === "clone") {
        // Usage: gh repo clone <repository> [<directory>] [-- <gitflags>...]
        clonedCalls.push(args);
        await mkdir(path.join(args[3]!, ".git"), { recursive: true });
        await writeFile(path.join(args[3]!, "README.md"), `# ${args[2]}`, "utf8");
        return { stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    };

    const scanned = await scanGithubAccountRepos(db, runMock);
    expect(scanned.account.login).toBe("acme");
    expect(scanned.repos.length).toBe(3); // deduped org-a/shared
    expect(
      scanned.repos.find((r) => r.fullName === "acme/existing")?.alreadyImportedProjectId,
    ).toBe("proj_existing");

    const imported = await importGithubRepos(
      room as never,
      db,
      {
        parentDirectory: parentDir,
        repos: [
          { fullName: "org-a/shared" },
          { fullName: "org-b/shared" },
          { fullName: "acme/matched" },
          { fullName: "acme/conflict" },
        ],
      },
      runMock,
    );

    expect(imported.importedCount).toBe(2);
    expect(imported.linkedCount).toBe(1);
    expect(imported.skippedCount).toBe(1);
    expect(imported.failedCount).toBe(0);
    // Any other order makes git refuse the command: "fatal: Too many arguments."
    expect(clonedCalls).toEqual(
      ["org-a/shared", "org-b/shared"].map((fullName) => [
        "repo",
        "clone",
        fullName,
        expect.stringContaining(parentDir + path.sep),
        "--",
        "-c",
        "core.hooksPath=/dev/null",
      ]),
    );
    // Disambiguated duplicate repo names inside the same batch
    expect(await readFile(path.join(parentDir, "org-a-shared", "README.md"), "utf8")).toBe("# org-a/shared");
    expect(await readFile(path.join(parentDir, "org-b-shared", "README.md"), "utf8")).toBe("# org-b/shared");
    expect(createdProjects.map((p) => p.path)).toEqual([
      path.join(parentDir, "org-a-shared"),
      path.join(parentDir, "org-b-shared"),
      matchingDir,
    ]);
    expect(existsSync(path.join(conflictDir, "keep.txt"))).toBe(true);
    expect(readdirSync(parentDir).sort()).toEqual(["conflict", "matched", "org-a-shared", "org-b-shared"]);
  });

  it("merges projects safely in subfolder mode (excluding .git & node_modules) and root conflict-safe mode", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cc-merge-"));
    tempDirs.push(root);
    const targetDir = path.join(root, "atlas");
    const sourceDir = path.join(root, "nova");

    await mkdir(path.join(targetDir, ".git"), { recursive: true });
    await writeFile(path.join(targetDir, "README.md"), "# Atlas Target", "utf8");

    await mkdir(path.join(sourceDir, ".git"), { recursive: true });
    await mkdir(path.join(sourceDir, "node_modules", "pkg"), { recursive: true });
    await writeFile(path.join(sourceDir, ".git", "HEAD"), "ref: refs/heads/main", "utf8");
    await writeFile(path.join(sourceDir, "node_modules", "pkg", "index.js"), "heavy", "utf8");
    await writeFile(path.join(sourceDir, "README.md"), "# Nova Source", "utf8");
    await writeFile(path.join(sourceDir, "feature.ts"), "export const ok = true;", "utf8");

    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([
      { id: "proj_atlas", name: "Atlas" },
      { id: "proj_nova", name: "Nova" },
    ]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      sourcePath: targetDir,
      ultimateGoal: "Atlas main goal",
    });
    db.updateProjectProfile({
      projectId: "proj_nova",
      sourcePath: sourceDir,
      ultimateGoal: "Nova sub goal",
      projectGmOpsThreadId: "thr_nova_ops",
    });

    const ms = db.upsertMilestone({ projectId: "proj_nova", title: "Nova M1" });
    db.createTask({ projectId: "proj_nova", milestoneId: ms.id, title: "Nova task", ownerKind: "agent" });
    db.addProjectReferenceImage({
      projectId: "proj_nova",
      kind: "note",
      label: "Nova Note",
      filePath: "",
      mimeType: "text/plain",
      noteText: "Keep offline mode",
    });

    const movedThreads: Array<{ threadId: string; projectId: string }> = [];
    const archivedThreads: string[] = [];
    const updatedProjects: Array<Record<string, unknown>> = [];

    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          list: vi.fn(async ({ projectId, archived }: { projectId: string; archived?: boolean }) => {
            if (projectId !== "proj_nova") return [];
            if (archived) return [{ id: "thr_nova_arch", archivedAt: 100, status: "idle" }];
            return [
              { id: "thr_nova_vis", archivedAt: null, status: "idle" },
              { id: "thr_nova_ops", archivedAt: null, status: "idle" },
            ];
          }),
          move: vi.fn(async (args: { threadId: string; projectId: string }) => {
            if (args.threadId === "thr_nova_arch") throw archivedChatRefusal();
            movedThreads.push(args);
            return { ok: true };
          }),
          archive: vi.fn(async ({ threadId }: { threadId: string }) => {
            archivedThreads.push(threadId);
            return { ok: true };
          }),
        },
        projects: {
          update: vi.fn(async (args: Record<string, unknown>) => {
            updatedProjects.push(args);
            return { ok: true };
          }),
        },
      },
    };

    // 1. Preview subfolder merge (default excludeHeavyDirs=true)
    const preview = await previewMergeProjects(room as never, db, {
      sourceProjectIds: ["proj_nova"],
      targetProjectId: "proj_atlas",
    });
    expect(preview.totals).toMatchObject({ threads: 1, archivedThreads: 1 });
    expect(preview.totals.files).toBe(2); // README.md + feature.ts (excludes .git + node_modules)
    expect(preview.totals.tasks).toBe(1);

    // 2. Execute subfolder merge
    const res = await executeMergeProjects(room as never, db, {
      sourceProjectIds: ["proj_nova"],
      targetProjectId: "proj_atlas",
      fileMode: "subfolder",
      excludeHeavyDirs: true,
      mergeGoals: true,
      afterMergeSourceAction: "hide",
    });
    expect(res.movedThreads).toBe(1);
    expect(res.archivedOpsThreads).toBe(1);
    expect(res.copiedFiles).toBe(2);
    expect(res.movedTasks).toBe(1);
    expect(res.movedMilestones).toBe(1);
    expect(res.movedReferences).toBe(1);
    expect(archivedThreads).toEqual(["thr_nova_ops"]);
    expect(movedThreads.map((m) => m.threadId)).toEqual(["thr_nova_vis"]);
    expect(existsSync(path.join(targetDir, "merged", "nova", "feature.ts"))).toBe(true);
    expect(existsSync(path.join(targetDir, "merged", "nova", ".git"))).toBe(false);
    expect(existsSync(path.join(targetDir, "merged", "nova", "node_modules"))).toBe(false);
    // Original source dir untouched on disk!
    expect(existsSync(path.join(sourceDir, "feature.ts"))).toBe(true);
    expect(db.getProject("proj_atlas")?.ultimateGoal).toContain("Nova sub goal");
    expect(db.getProject("proj_nova")?.hidden).toBe(true);
    expect(updatedProjects).toContainEqual({ projectId: "proj_nova", hidden: true });

    // 3. Test root-mode conflict renaming + excludeHeavyDirs: false
    const src2Dir = path.join(root, "basil");
    await mkdir(path.join(src2Dir, "node_modules"), { recursive: true });
    await writeFile(path.join(src2Dir, "README.md"), "# Basil README", "utf8");
    await writeFile(path.join(src2Dir, "node_modules", "dep.js"), "ok", "utf8");
    db.syncProjects([{ id: "proj_basil", name: "Basil" }]);
    db.updateProjectProfile({ projectId: "proj_basil", sourcePath: src2Dir });

    const rootRes = await executeMergeProjects(room as never, db, {
      sourceProjectIds: ["proj_basil"],
      targetProjectId: "proj_atlas",
      fileMode: "root",
      excludeHeavyDirs: false,
      afterMergeSourceAction: "keep",
    });
    expect(rootRes.renamedConflicts).toContain("README.from-basil.md");
    expect(await readFile(path.join(targetDir, "README.md"), "utf8")).toBe("# Atlas Target");
    expect(await readFile(path.join(targetDir, "README.from-basil.md"), "utf8")).toBe("# Basil README");
    expect(existsSync(path.join(targetDir, "node_modules", "dep.js"))).toBe(true);
  });
});

describe("GitHub import keeps what exists and accepts only complete copies", () => {
  vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  async function newParentDir() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-gh-"));
    tempDirs.push(dir);
    return dir;
  }

  type HostProject = { id: string; name: string; path: string; hidden?: boolean; gitRemoteUrl?: string | null };

  /** Cloudroom's project list: hidden projects only appear when they are asked for. */
  function importHost(projects: HostProject[] = []) {
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: { list: vi.fn(async () => [{ id: "host_1", status: "connected" }]) },
        projects: {
          list: vi.fn(async (args?: { hidden?: boolean }) =>
            projects
              .filter((p) => Boolean(p.hidden) === Boolean(args?.hidden))
              .map((p) => ({
                id: p.id,
                name: p.name,
                kind: "standard",
                gitRemoteUrl: p.gitRemoteUrl ?? null,
                sources: [{ path: p.path, isDefault: true }],
              })),
          ),
          create: vi.fn(async (args: { name: string; source: { path: string } }) => {
            const project = { id: `proj_new_${projects.length + 1}`, name: args.name, path: args.source.path };
            projects.push(project);
            return project;
          }),
          update: vi.fn(async (args: { projectId: string; gitRemoteUrl?: string }) => {
            const project = projects.find((p) => p.id === args.projectId)!;
            if (args.gitRemoteUrl) project.gitRemoteUrl = args.gitRemoteUrl;
            return project;
          }),
        },
      },
    };
    return { room, projects };
  }

  /** GitHub as seen from a signed-in PC. `origins` says which folder is a copy of what. */
  function github(opts: {
    repos?: string[];
    origins?: Record<string, string>;
    clone?: (fullName: string, dir: string) => Promise<void>;
  }): CommandRunner {
    return async (file, args) => {
      const ok = (stdout = "") => ({ stdout, stderr: "" });
      if (args[0] === "--version") return ok(`${file} 2`);
      if (file === "gh" && args[1] === "user") return ok(JSON.stringify({ login: "acme" }));
      if (file === "gh" && args[0] === "api") {
        return ok(
          JSON.stringify([
            (opts.repos ?? []).map((full_name) => ({
              full_name,
              name: full_name.split("/")[1],
              owner: { login: full_name.split("/")[0], type: "User" },
            })),
          ]),
        );
      }
      if (file === "gh" && args[0] === "repo") {
        await opts.clone?.(args[2]!, args[3]!);
        return ok();
      }
      if (args[0] === "-C" && args[2] === "remote") {
        const origin = opts.origins?.[args[1]!];
        if (!origin) throw new Error("fatal: not a git repository");
        return ok(`https://github.com/${origin}.git\n`);
      }
      if (args[0] === "-C" && args[2] === "rev-parse") return ok("0123456789abcdef\n.git/index\n");
      if (args[0] === "-C" && args[2] === "config") return ok();
      throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
    };
  }

  /** A folder that looks like a finished clone. */
  async function cloneFolder(dir: string) {
    await mkdir(path.join(dir, ".git"), { recursive: true });
    await writeFile(path.join(dir, ".git", "index"), "", "utf8");
  }

  it("says in the owner's words that the list of repositories could not be loaded", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    const run = github({});
    const offline: CommandRunner = async (file, args, opts) => {
      if (args[1] === "--paginate") throw new Error("Command failed: gh api --paginate (HTTP 502)");
      return run(file, args, opts);
    };
    await expect(scanGithubAccountRepos(db, offline)).rejects.toThrow(/^تعذّر تحميل قائمة مشاريعك من GitHub/);
  });

  it("offers a repository again whose project he removed from Cloudroom", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const gone = { projectId: "proj_gone", name: "Atlas", gitRemoteUrl: "https://github.com/acme/atlas.git" };
    db.updateProjectProfile({ ...gone, hidden: true, pausedByOwner: true, pauseReason: "removed" });
    const { repos } = await scanGithubAccountRepos(db, github({ repos: ["acme/atlas"] }));
    expect(repos).toMatchObject([{ fullName: "acme/atlas", alreadyImportedProjectId: null }]);
  });

  it("never shows a list that it could not read as an account without projects", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    const run = github({});
    const answering =
      (stdout: string): CommandRunner =>
      async (file, args, opts) => (args[1] === "--paginate" ? { stdout, stderr: "" } : run(file, args, opts));
    for (const answer of ["", '[[{"full_name": "acme/at', '{"message":"Server Error"}']) {
      await expect(scanGithubAccountRepos(db, answering(answer)), answer).rejects.toThrow(/^تعذّر تحميل قائمة مشاريعك من GitHub/);
    }
    expect((await scanGithubAccountRepos(db, answering("[[]]"))).repos).toEqual([]);
  });

  it("tells a computer without internet from an account where he is not signed in", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    const run = github({});
    const failing =
      (err: Error): CommandRunner =>
      async (file, args, opts) => {
        if (args[1] === "user") throw err;
        return run(file, args, opts);
      };
    for (const err of [
      new Error("error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com"),
      new Error('Get "https://api.github.com/user": dial tcp 140.82.121.6:443: connectex: A socket operation was attempted to an unreachable host.'),
      new CommandTimeoutError("gh was stopped after 12 s."),
    ]) {
      await expect(scanGithubAccountRepos(db, failing(err)), err.message).rejects.toThrow(/^انقطع الاتصال بـ GitHub/);
    }
    const signedOut = await scanGithubAccountRepos(db, failing(new Error("HTTP 401: Bad credentials (https://api.github.com/user)")));
    expect(signedOut).toMatchObject({ account: { ghInstalled: true, authenticated: false }, repos: [] });
  });

  it("leaves a running project as it is, and recognises it by the origin of its folder", async () => {
    const parentDir = await newParentDir();
    const atlasDir = path.join(parentDir, "atlas-app");
    const beaconDir = path.join(parentDir, "beacon");
    await cloneFolder(atlasDir);
    await cloneFolder(beaconDir);
    const { room, projects } = importHost([
      { id: "proj_atlas", name: "Atlas (live)", path: atlasDir },
      { id: "proj_beacon", name: "Beacon", path: beaconDir, hidden: true },
    ]);
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.updateProjectProfile({
      projectId: "proj_atlas",
      name: "Atlas (live)",
      sourcePath: atlasDir,
      autonomyMode: "full_autonomous",
    });
    db.updateProjectProfile({
      projectId: "proj_beacon",
      name: "Beacon",
      sourcePath: beaconDir,
      hidden: true,
      pausedByOwner: true,
      pauseReason: "hidden",
    });
    const run = github({
      repos: ["acme/atlas-app", "acme/beacon", "acme/other"],
      origins: { [atlasDir]: "acme/atlas-app", [beaconDir]: "acme/beacon" },
    });

    const scan = await scanGithubAccountRepos(db, run);
    expect(
      Object.fromEntries(scan.repos.map((r) => [r.fullName, r.alreadyImportedProjectId])),
    ).toEqual({ "acme/atlas-app": "proj_atlas", "acme/beacon": "proj_beacon", "acme/other": null });

    const res = await importGithubRepos(
      room as never,
      db,
      {
        parentDirectory: parentDir,
        repos: [{ fullName: "acme/atlas-app" }, { fullName: "acme/beacon" }],
      },
      run,
    );
    expect(res.results.map((r) => [r.status, r.projectId])).toEqual([
      ["linked_existing", "proj_atlas"],
      ["linked_existing", "proj_beacon"],
    ]);
    expect(res.results[1]!.message).toMatch(/hidden/);
    expect(room.sdk.projects.create).not.toHaveBeenCalled();
    expect(db.getProject("proj_atlas")).toMatchObject({
      name: "Atlas (live)",
      autonomyMode: "full_autonomous",
      gitRemoteUrl: "https://github.com/acme/atlas-app.git",
    });
    expect(projects[0]!.gitRemoteUrl).toBe("https://github.com/acme/atlas-app.git");
    expect(db.getProject("proj_beacon")).toMatchObject({ hidden: true, pausedByOwner: true });
  });

  it("does not turn a copy that never finished into a project", async () => {
    const parentDir = await newParentDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        stdio: "ignore",
      });
    const complete = path.join(parentDir, "complete");
    git("init", "-q", complete);
    git("-C", complete, "commit", "-q", "--allow-empty", "-m", "one");
    await writeFile(path.join(complete, "a.txt"), "a", "utf8");
    git("-C", complete, "add", "a.txt");
    git("-C", complete, "commit", "-q", "-m", "two");
    git("-C", complete, "remote", "add", "origin", "https://github.com/acme/complete.git");
    // Stopped while files were still being written: there is a commit, but no index yet.
    const halfway = path.join(parentDir, "halfway");
    git("clone", "-q", "--no-checkout", complete, halfway);
    git("-C", halfway, "remote", "set-url", "origin", "https://github.com/acme/halfway.git");
    // Stopped during the download: only .git, and no commit.
    const started = path.join(parentDir, "started");
    git("init", "-q", started);
    git("-C", started, "remote", "add", "origin", "https://github.com/acme/started.git");

    const { room } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    const res = await importGithubRepos(
      room as never,
      db,
      {
        parentDirectory: parentDir,
        repos: ["complete", "halfway", "started"].map((name) => ({ fullName: `acme/${name}` })),
      },
      (file, args, opts) =>
        file === "git" ? runImportCommand(file, args, opts) : Promise.reject(new Error("no gh here")),
    );

    expect(res.results.map((r) => r.status)).toEqual(["linked_existing", "failed", "failed"]);
    expect(res).toMatchObject({ linkedCount: 1, failedCount: 2 });
    for (const unfinished of res.results.slice(1)) {
      expect(unfinished.message).toContain("نسخة لم تكتمل");
      expect(unfinished.projectId).toBeNull();
    }
    expect(room.sdk.projects.create).toHaveBeenCalledTimes(1);
  });

  it("leaves nothing behind when a copy fails, so the next try works", async () => {
    const parentDir = await newParentDir();
    const { room, projects } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    let connected = false;
    const run = github({
      clone: async (_fullName, dir) => {
        await mkdir(path.join(dir, ".git", "objects"), { recursive: true });
        const pack = path.join(dir, ".git", "objects", "pack");
        await writeFile(pack, "part", "utf8");
        await chmod(pack, 0o444);
        if (!connected) throw new Error("fatal: unable to access: Could not resolve host: github.com");
        await writeFile(path.join(dir, "README.md"), "# Atlas", "utf8");
      },
    });
    const importAtlas = () =>
      importGithubRepos(
        room as never,
        db,
        { parentDirectory: parentDir, repos: [{ fullName: "acme/atlas" }] },
        run,
      );

    const failed = await importAtlas();
    expect(failed.results[0]).toMatchObject({ status: "failed", projectId: null });
    // Plain words for the owner; the raw error belongs in the log.
    expect(failed.results[0]!.message).toMatch(/internet/i);
    expect(failed.results[0]!.message).not.toMatch(/fatal/);
    expect(readdirSync(parentDir)).toEqual([]);
    expect(projects).toEqual([]);

    connected = true;
    expect((await importAtlas()).results[0]).toMatchObject({ status: "imported" });
    expect(readdirSync(parentDir)).toEqual(["atlas"]);
    expect(await readFile(path.join(parentDir, "atlas", "README.md"), "utf8")).toBe("# Atlas");
  });

  it.each([
    ["error: unable to create file a.txt: Permission denied\nfatal: unable to checkout working tree", /^Nothing can be saved in this folder/],
    ["fatal: could not create leading directories of 'C:/x': Permission denied", /^Nothing can be saved in this folder/],
    ["EPERM: operation not permitted, rename '.cc-1' -> 'atlas'", /^Nothing can be saved in this folder/],
    ["error: unable to create file docs/404.html: Filename too long", /^The file names of this project are too long/],
    ["error: unable to write file docs/403.md: No space left on device", /^There is not enough free disk space/],
    ["git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.", /^This project could not be opened on GitHub/],
    ["remote: Permission to acme/atlas.git denied to somebody.", /^This project could not be opened on GitHub/],
    ["remote: Repository not found.\nfatal: repository 'https://github.com/acme/atlas/' not found", /^This project could not be opened on GitHub/],
  ])("says what really stopped a copy: %s", async (problem, sentence) => {
    const { room } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("en");
    const run = github({ clone: () => Promise.reject(new Error(problem)) });
    const input = { parentDirectory: await newParentDir(), repos: [{ fullName: "acme/atlas" }] };
    expect((await importGithubRepos(room as never, db, input, run)).results[0]!.message).toMatch(sentence);
  });

  it("says it in Arabic in the words he uses himself", async () => {
    const { room } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    const parentDirectory = await newParentDir();
    const after = async (problem: string) => {
      const run = github({ clone: () => Promise.reject(new Error(problem)) });
      return (await importGithubRepos(room as never, db, { parentDirectory, repos: [{ fullName: "acme/atlas" }] }, run)).results[0]!.message;
    };
    expect(await after("remote: Repository not found.")).toBe(
      "تعذر فتح هذا المشروع في GitHub. انظر إلى اسمه، وسجّل الدخول إلى GitHub على الكمبيوتر إن كان خاصاً.",
    );
    expect(await after("Could not resolve host: github.com")).toBe("انقطع الاتصال بـ GitHub. انظر هل يعمل الإنترنت، ثم أعد المحاولة.");
    expect(await after("fatal: something else")).toBe(
      "تعذر نسخ هذا المشروع من GitHub. أعد المحاولة، وإن تكرر ذلك فانسخه بنفسك ثم اكتب مسار مجلده في «مشروع جديد».",
    );
    await expect(
      importGithubRepos(room as never, db, { parentDirectory: "projects", repos: [{ fullName: "acme/atlas" }] }, github({})),
    ).rejects.toThrow("اختر مجلداً صالحاً على الكمبيوتر لتُحفظ المشاريع داخله.");
    // The line of the day names the repository. Between these marks it can not turn the sentence around.
    expect(db.getSnapshot().activity[0]!.summary).toMatch(/^لم يُستورد \u2068acme\/atlas\u2069 من GitHub\. تعذر نسخ/);
  });

  it("puts a second repository of that name beside the first, with its owner in front", async () => {
    const parentDir = await newParentDir();
    const { room, projects } = importHost([{ id: "proj_honey", name: "Honeyland", path: path.join(parentDir, "honey") }]);
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const origins: Record<string, string> = {};
    const run = github({
      origins,
      clone: async (fullName, dir) => {
        await cloneFolder(dir);
        origins[path.join(parentDir, fullName === "acme/atlas" ? "atlas" : fullName.replace("/", "-"))] = fullName;
      },
    });
    const fetch = async (fullName: string) =>
      (await importGithubRepos(room as never, db, { parentDirectory: parentDir, repos: [{ fullName }] }, run)).results[0]!;
    expect(await fetch("acme/atlas")).toMatchObject({ status: "imported", name: "atlas", targetPath: path.join(parentDir, "atlas") });
    expect(await fetch("bob/atlas")).toMatchObject({ status: "imported", name: "bob-atlas", targetPath: path.join(parentDir, "bob-atlas") });
    // The folder of a project of his is not there at the moment. Its place still belongs to it.
    expect(await fetch("acme/honey")).toMatchObject({ status: "imported", name: "acme-honey", targetPath: path.join(parentDir, "acme-honey") });
    expect(projects.map((p) => p.name)).toEqual(["Honeyland", "atlas", "bob-atlas", "acme-honey"]);
    expect(await fetch("bob/atlas")).toMatchObject({ status: "linked_existing", projectId: projects[2]!.id });
    expect(projects).toHaveLength(4);
  });

  it("does not clear away a copy that still grows, also when the computer has slept in between", async () => {
    const parentDir = await newParentDir();
    const { room } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const run = github({
      clone: async (_fullName, dir) => {
        await cloneFolder(dir);
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
        await removeBrokenCopies(db);
        clock.mockRestore();
      },
    });
    const { results } = await importGithubRepos(room as never, db, { parentDirectory: parentDir, repos: [{ fullName: "acme/atlas" }] }, run);
    expect(results).toMatchObject([{ status: "imported" }]);
    expect(readdirSync(parentDir)).toEqual(["atlas"]);
  });

  it("copies a repository once when he asks for it twice in the same moment", async () => {
    const parentDir = await newParentDir();
    const { room, projects } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const copies: string[] = [];
    const run = github({
      origins: { [path.join(parentDir, "atlas")]: "acme/atlas" },
      clone: async (fullName, dir) => {
        copies.push(fullName);
        await new Promise((done) => setTimeout(done, 100));
        await cloneFolder(dir);
      },
    });
    const importAtlas = (name?: string) =>
      importGithubRepos(room as never, db, { parentDirectory: parentDir, repos: [{ fullName: "acme/atlas", name }] }, run);
    const [first, second] = await Promise.all([importAtlas(), importAtlas("Another name")]);

    expect(copies).toEqual(["acme/atlas"]);
    expect(projects).toMatchObject([{ name: "atlas" }]);
    const projectId = projects[0]!.id;
    expect(first.results).toMatchObject([{ status: "imported", projectId }]);
    expect(second.results).toMatchObject([{ status: "linked_existing", projectId }]);
    expect(db.getProject(projectId)?.name).toBe("atlas");
  });

  it("gives a project the name of its repository, or with a number when he has that name already", async () => {
    const parentDir = await newParentDir();
    const { room, projects } = importHost();
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.updateProjectProfile({ projectId: "proj_old", name: "Atlas", sourcePath: path.join(parentDir, "old") });
    const run = github({ clone: async (_fullName, dir) => cloneFolder(dir) });
    const { results } = await importGithubRepos(
      room as never,
      db,
      { parentDirectory: parentDir, repos: [{ fullName: "acme/atlas", name: "atlas" }, { fullName: "acme/beacon", name: "Atlas" }] },
      run,
    );
    expect(projects.map((p) => p.name)).toEqual(["atlas 2", "Atlas"]);
    expect(results.map((r) => r.name)).toEqual(["atlas 2", "Atlas"]);
    expect(results.map((r) => db.getProject(r.projectId!)?.name)).toEqual(["atlas 2", "Atlas"]);
  });

  it.each([
    ["takes too long", () => ({ timeoutMs: 5_000 }), /5 s/],
    ["is called off", () => ({ signal: AbortSignal.timeout(5_000) }), /was called off/],
  ] as const)("stops a command that %s together with everything it started", async (_how, options, reason) => {
    const parentDir = await newParentDir();
    const beat = path.join(parentDir, "beat.txt");
    // Like gh, which starts git and would leave it writing.
    const child = `setInterval(() => require("fs").appendFileSync(${JSON.stringify(beat)}, "."), 50)`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}]); setInterval(() => {}, 1000)`;
    await expect(
      runImportCommand(process.execPath, ["-e", parent], options()),
    ).rejects.toThrow(reason);
    const size = async () => (await readFile(beat, "utf8")).length;
    expect(await size()).toBeGreaterThan(0);
    await vi.waitFor(
      async () => {
        const before = await size();
        await new Promise((r) => setTimeout(r, 500));
        expect(await size()).toBe(before);
      },
      { timeout: 20_000 },
    );
  });

  it("stops a command that writes without end", async () => {
    const flood = "process.stdout.write('x'.repeat(17 * 1024 * 1024))";
    await expect(runImportCommand(process.execPath, ["-e", flood])).rejects.toThrow(/16 MB/);
  });

  it("starts neither gh nor git in a test that forgot its stand-in", async () => {
    await expect(importCommands.run("gh", ["--version"])).rejects.toThrow(/must not start gh/);
    await expect(importCommands.run("git", ["--version"])).rejects.toThrow(/must not start git/);
  });
});

/** Cloudroom's own answer to `threads.move` for an archived chat. */
const archivedChatRefusal = () =>
  Object.assign(new Error("HTTP 409: Unarchive the thread, then move it."), {
    status: 409,
    code: "thread_not_writable",
  });

describe("Merging never deletes a chat that was not confirmed as moved", () => {
  type Chat = {
    id: string;
    projectId: string;
    archivedAt?: number | null;
    status?: string;
    parentThreadId?: string;
  };

  /** A host that pages like Cloudroom: `limit` and `offset` over the chats still in the project. */
  function mergeHost(
    chats: Chat[],
    opts: {
      pageCap?: number;
      listFails?: () => boolean;
      move?: (threadId: string) => "ok" | "pending" | "throw";
    } = {},
  ) {
    const stopped: string[] = [];
    const deleted: Array<{ projectId: string; chatsStillInside: number }> = [];
    const hidden: string[] = [];
    const inProject = (projectId: string) => chats.filter((c) => c.projectId === projectId);
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          list: vi.fn(
            async (args: { projectId: string; archived?: boolean; limit?: number; offset?: number }) => {
              if (opts.listFails?.()) throw new Error("HTTP 500: thread list unavailable");
              const size = Math.min(args.limit ?? 100, opts.pageCap ?? 500);
              const offset = args.offset ?? 0;
              return inProject(args.projectId)
                .filter((c) => Boolean(c.archivedAt) === Boolean(args.archived))
                .slice(offset, offset + size);
            },
          ),
          get: vi.fn(async ({ threadId }: { threadId: string }) =>
            chats.find((c) => c.id === threadId) ?? null,
          ),
          move: vi.fn(async (args: { threadId: string; projectId: string }) => {
            const outcome = opts.move?.(args.threadId) ?? "ok";
            if (outcome === "throw") throw new Error("HTTP 500: move failed");
            if (outcome === "pending") return { moved: false, previousPath: null };
            const chat = chats.find((c) => c.id === args.threadId)!;
            if (chat.archivedAt) throw archivedChatRefusal();
            chat.projectId = args.projectId;
            return { moved: true, previousPath: null };
          }),
          stop: vi.fn(async ({ threadId }: { threadId: string }) => {
            stopped.push(threadId);
            const chat = chats.find((c) => c.id === threadId);
            if (chat) chat.status = "idle";
            return { ok: true };
          }),
          // Like Cloudroom, together with every chat that this one started.
          archive: vi.fn(async ({ threadId }: { threadId: string }) => {
            const family = [threadId];
            for (const id of family) {
              chats.find((c) => c.id === id)!.archivedAt ??= 1;
              family.push(...chats.filter((c) => c.parentThreadId === id).map((c) => c.id));
            }
            return { ok: true };
          }),
        },
        projects: {
          update: vi.fn(async (args: { projectId: string; hidden?: boolean }) => {
            if (args.hidden) hidden.push(args.projectId);
            return { ok: true };
          }),
          delete: vi.fn(async ({ projectId }: { projectId: string }) => {
            deleted.push({ projectId, chatsStillInside: inProject(projectId).length });
            return { ok: true };
          }),
        },
      },
    };
    return { room, stopped, deleted, hidden, inProject };
  }

  function mergeDb() {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([
      { id: "proj_atlas", name: "Atlas" },
      { id: "proj_nova", name: "Nova" },
    ]);
    return db;
  }

  const deleteNova = {
    sourceProjectIds: ["proj_nova"],
    targetProjectId: "proj_atlas",
    afterMergeSourceAction: "delete" as const,
    confirmSourceNames: { proj_nova: "Nova" },
  };

  const manyChats = (count: number): Chat[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `thr_${i}`,
      projectId: "proj_nova",
      archivedAt: null,
      status: "idle",
    }));

  // 40 is a host that answers with fewer chats per page than it was asked for.
  it.each([500, 40])("moves all 620 chats before it deletes the source (host page size %i)", async (pageCap) => {
    const db = mergeDb();
    const host = mergeHost(manyChats(620), { pageCap });

    const preview = await previewMergeProjects(host.room as never, db, deleteNova);
    expect(preview.totals.threads).toBe(620);
    expect(preview.sources[0]!.chatListComplete).toBe(true);

    const res = await executeMergeProjects(host.room as never, db, deleteNova);
    expect(res.movedThreads).toBe(620);
    expect(host.inProject("proj_atlas")).toHaveLength(620);
    expect(host.deleted).toEqual([{ projectId: "proj_nova", chatsStillInside: 0 }]);
    expect(res.sourceOutcomes).toEqual([
      { projectId: "proj_nova", name: "Nova", outcome: "deleted", chatsLeft: 0 },
    ]);
    expect(db.getProject("proj_nova")).toBeNull();
    const logged = db.getSnapshot().activity.filter((a) => a.kind === "project_deleted");
    expect(logged.map((a) => a.summary)).toEqual(["Project permanently deleted by a request from your computer: Nova"]);
    expect(res.warnings).toEqual([]);
  });

  it.each([
    ["throws", "throw"],
    ["is still running (moved: false)", "pending"],
  ] as const)("hides the source and says so when moving one chat %s", async (_label, outcome) => {
    const db = mergeDb();
    db.setLocale("ar");
    const host = mergeHost(manyChats(3), { move: (id) => (id === "thr_1" ? outcome : "ok") });

    const res = await executeMergeProjects(host.room as never, db, deleteNova);

    expect(host.deleted).toEqual([]);
    expect(host.hidden).toEqual(["proj_nova"]);
    expect(host.inProject("proj_nova").map((c) => c.id)).toEqual(["thr_1"]);
    expect(res.movedThreads).toBe(2);
    expect(res.sourceOutcomes).toEqual([
      { projectId: "proj_nova", name: "Nova", outcome: "hidden", chatsLeft: 1 },
    ]);
    expect(db.getProject("proj_nova")).toMatchObject({ hidden: true, pausedByOwner: true });
    const said = res.warnings.join("\n");
    expect(said).toContain("أُخفي بدلاً من حذفه");
    expect(said).not.toMatch(/thr_|proj_|HTTP|Error/);
    rpcContract.mergeCloudroomProjects.output.shape.result.parse(res);
  });

  it("says in the owner's words that a project of the merge is gone", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_nova", name: "Nova" }]);
    const merge = { targetProjectId: "proj_gone", sourceProjectIds: ["proj_nova"] };
    const room = {} as never;
    await expect(previewMergeProjects(room, db, merge)).rejects.toThrow(/^المشروع الذي تريد الدمج فيه لم يعد موجوداً/);
    await expect(executeMergeProjects(room, db, merge)).rejects.toThrow(/^المشروع الذي تريد الدمج فيه لم يعد موجوداً/);
  });

  it("leaves archived chats where they are, says so before the merge, and hides their project", async () => {
    const db = mergeDb();
    const host = mergeHost([
      ...manyChats(2),
      { id: "thr_old", projectId: "proj_nova", archivedAt: 5, status: "idle" },
    ]);

    const preview = await previewMergeProjects(host.room as never, db, deleteNova);
    expect(preview.sources[0]).toMatchObject({ threadCount: 2, archivedThreadCount: 1 });
    expect(preview.warnings).toEqual([
      '"Nova" has 1 archived chat. Cloudroom does not move archived chats. They stay in "Nova", so this merge cannot delete it. To take them along, restore them in Cloudroom first.',
    ]);

    // Nothing is deleted, so there is no name to type.
    const res = await executeMergeProjects(host.room as never, db, {
      ...deleteNova,
      confirmSourceNames: {},
    });
    expect(host.room.sdk.threads.move).toHaveBeenCalledTimes(2);
    expect(host.inProject("proj_nova").map((c) => c.id)).toEqual(["thr_old"]);
    expect(host.deleted).toEqual([]);
    expect(host.hidden).toEqual(["proj_nova"]);
    expect(res).toMatchObject({
      movedThreads: 2,
      sourceOutcomes: [{ outcome: "hidden", chatsLeft: 1 }],
      warnings: [
        '1 archived chat stays in "Nova" because Cloudroom does not move archived chats, so it was hidden instead of deleted.',
      ],
    });
  });

  it("hides a source with unfinished changes and asks for no name, as the preview says", async () => {
    const db = mergeDb();
    const task = db.createTask({ projectId: "proj_nova", title: "Build login", ownerKind: "agent" });
    db.updateTask(task.id, { stage: "review", branchName: "cc/build-login" }, "owner");
    const host = mergeHost([]);
    const withoutName = { ...deleteNova, confirmSourceNames: {} };

    const preview = await previewMergeProjects(host.room as never, db, withoutName);
    expect(preview.sources[0]).toMatchObject({ canBeDeleted: false });
    expect(preview.warnings.join("\n")).toContain('"Nova" is not deleted');

    const res = await executeMergeProjects(host.room as never, db, withoutName);
    expect(host.deleted).toEqual([]);
    expect(res.sourceOutcomes).toMatchObject([{ outcome: "hidden" }]);
    expect(res.warnings.join("\n")).toMatch(/unfinished changes in its workspace, so it was hidden/);
  });

  it("deletes nothing without the typed name, even when the archived chats are gone at the end", async () => {
    const db = mergeDb();
    const host = mergeHost([{ id: "thr_old", projectId: "proj_nova", archivedAt: 5, status: "idle" }]);
    let calls = 0;
    const list = host.room.sdk.threads.list.getMockImplementation()!;
    host.room.sdk.threads.list.mockImplementation(async (args) => ((calls += 1) > 4 ? [] : list(args)));
    const res = await executeMergeProjects(host.room as never, db, {
      ...deleteNova,
      confirmSourceNames: {},
    });
    expect(host.deleted).toEqual([]);
    expect(res.sourceOutcomes).toMatchObject([{ outcome: "hidden", chatsLeft: 0 }]);
  });

  it("never deletes the source when Cloudroom cannot list its chats, and the preview says so first", async () => {
    const db = mergeDb();
    const host = mergeHost(manyChats(3), { listFails: () => true });

    const preview = await previewMergeProjects(host.room as never, db, deleteNova);
    expect(preview.sources[0]!.chatListComplete).toBe(false);
    expect(preview.warnings.join("\n")).toMatch(/full list of chats/);
    rpcContract.previewMergeProjects.output.shape.preview.parse(preview);

    const res = await executeMergeProjects(host.room as never, db, deleteNova);
    expect(host.deleted).toEqual([]);
    expect(host.hidden).toEqual(["proj_nova"]);
    expect(res.sourceOutcomes[0]!.outcome).toBe("hidden");
    expect(res.warnings.join("\n")).toMatch(/hidden instead of deleted/);
  });

  it("keeps the project when the list breaks after the chats were moved", async () => {
    const db = mergeDb();
    let calls = 0;
    const host = mergeHost(manyChats(3), { listFails: () => (calls += 1) > 4 });
    await executeMergeProjects(host.room as never, db, deleteNova);
    expect(host.deleted).toEqual([]);
    expect(host.hidden).toEqual(["proj_nova"]);
  });

  it("moves the hidden GM chat as well before it deletes, so no chat goes with the project", async () => {
    const db = mergeDb();
    db.updateProjectProfile({ projectId: "proj_nova", projectGmOpsThreadId: "thr_ops" });
    const host = mergeHost([
      { id: "thr_a", projectId: "proj_nova", status: "idle" },
      { id: "thr_ops", projectId: "proj_nova", status: "idle" },
    ]);
    const res = await executeMergeProjects(host.room as never, db, deleteNova);
    expect(host.deleted).toEqual([{ projectId: "proj_nova", chatsStillInside: 0 }]);
    expect(host.inProject("proj_atlas").map((c) => c.id)).toEqual(["thr_a", "thr_ops"]);
    expect(res).toMatchObject({ movedThreads: 1, archivedOpsThreads: 1 });
  });

  it.each([
    ["deletes", "delete", []],
    ["hides", "hide", ["thr_ops"]],
  ] as const)("takes along the chats that the hidden GM started when it %s the source", async (_label, action, left) => {
    const db = mergeDb();
    db.updateProjectProfile({ projectId: "proj_nova", projectGmOpsThreadId: "thr_ops" });
    const host = mergeHost([
      { id: "thr_ops", projectId: "proj_nova", status: "idle" },
      { id: "thr_helper", projectId: "proj_nova", status: "idle", parentThreadId: "thr_ops" },
    ]);
    const res = await executeMergeProjects(host.room as never, db, {
      ...deleteNova,
      afterMergeSourceAction: action,
    });
    expect(res).toMatchObject({ movedThreads: 1, archivedOpsThreads: 1 });
    expect(host.inProject("proj_nova").map((c) => c.id)).toEqual(left);
    expect(host.deleted.map((d) => d.projectId)).toEqual(action === "delete" ? ["proj_nova"] : []);
  });

  it("asks for the source project's name again on the server before it moves anything", async () => {
    const db = mergeDb();
    const host = mergeHost(manyChats(2));
    for (const confirmSourceNames of [undefined, { proj_nova: "Atlas" }]) {
      await expect(
        executeMergeProjects(host.room as never, db, { ...deleteNova, confirmSourceNames }),
      ).rejects.toThrow(/Type the name/);
    }
    expect(host.room.sdk.threads.move).not.toHaveBeenCalled();
    expect(host.deleted).toEqual([]);
    expect(db.getProject("proj_nova")).toMatchObject({ hidden: false, pausedByOwner: false });
  });

  it("stops the source's agents first and queues their tasks in the target without the old workspace", async () => {
    const db = mergeDb();
    db.updateProjectProfile({ projectId: "proj_nova", autonomyMode: "full_autonomous" });
    const running = db.createTask({ projectId: "proj_nova", title: "Build login", ownerKind: "agent" });
    db.updateTask(
      running.id,
      {
        stage: "doing",
        currentStepIndex: 1,
        activeThreadId: "thr_worker",
        environmentId: "env_nova",
        branchName: "cc/build-login",
      },
      "owner",
    );
    const host = mergeHost([{ id: "thr_worker", projectId: "proj_nova", status: "active" }]);
    const stoppedBeforeMove: string[][] = [];
    host.room.sdk.threads.move.mockImplementationOnce(async () => {
      stoppedBeforeMove.push([...host.stopped]);
      host.inProject("proj_nova")[0]!.projectId = "proj_atlas";
      return { moved: true, previousPath: null };
    });

    const res = await executeMergeProjects(host.room as never, db, deleteNova);

    expect(stoppedBeforeMove).toEqual([["thr_worker"]]);
    expect(db.getTask(running.id)).toMatchObject({
      projectId: "proj_atlas",
      stage: "backlog",
      currentStepIndex: 0,
      activeThreadId: null,
      environmentId: null,
      branchName: null,
    });
    // The next worker is told where the unfinished work is.
    expect(db.getTask(running.id)!.handoffPackets!.at(-1)!.summary).toContain("cc/build-login");
    // Its changes exist only in Nova's workspace, so Nova must survive.
    expect(host.deleted).toEqual([]);
    expect(res.sourceOutcomes[0]!.outcome).toBe("hidden");
    expect(res.stoppedAgents).toBe(1);
    expect(res.warnings.join("\n")).toMatch(/unfinished changes/);
  });

  it("closes the source's takeover cards and moves their tasks like any other running task", async () => {
    const db = mergeDb();
    const held = db.createTask({ projectId: "proj_nova", title: "Sign in", ownerKind: "agent" });
    db.updateTask(
      held.id,
      { stage: "doing", currentStepIndex: 1, activeThreadId: "thr_held", environmentId: "env_nova" },
      "owner",
    );
    const card = db.createTakeoverSession({
      taskId: held.id,
      projectId: "proj_nova",
      threadId: "thr_held",
      kind: "browser_auth",
      status: "human_active",
      summary: "Sign in to the test store",
      instructionsAr: "",
      instructionsEn: "",
      originalVisibility: "hidden",
    });
    expect(db.holdForHandBack(held.id, "Use the staging account.")).toBe(true);
    const host = mergeHost([{ id: "thr_held", projectId: "proj_nova", status: "idle" }]);

    await executeMergeProjects(host.room as never, db, deleteNova);

    expect(db.listTakeoverSessions(null, true)).toEqual([]);
    expect(db.getTask(held.id)).toMatchObject({
      projectId: "proj_atlas",
      stage: "backlog",
      currentStepIndex: 0,
      environmentId: null,
    });
    expect(db.getTaskStartState(held.id).feedback.map((f) => f.text)).toEqual(["Use the staging account."]);
    expect(db.getTask(held.id)!.handoffPackets!.at(-1)!.summary).toContain("The owner was working");
  });

  it("gives the source its old state back when it is kept, and when the merge fails half way", async () => {
    const db = mergeDb();
    const host = mergeHost(manyChats(1));
    await executeMergeProjects(host.room as never, db, {
      ...deleteNova,
      afterMergeSourceAction: "keep",
    });
    expect(db.getProject("proj_nova")).toMatchObject({ hidden: false, pausedByOwner: false });

    const broken = vi.spyOn(db, "mergeProjects").mockImplementation(() => {
      throw new Error("database is locked");
    });
    await expect(executeMergeProjects(host.room as never, db, deleteNova)).rejects.toThrow();
    broken.mockRestore();
    expect(host.deleted).toEqual([]);
    expect(db.getProject("proj_nova")).toMatchObject({ hidden: false, pausedByOwner: false });
  });

  it("moves the owner's orders with the tasks, but not the orders about the old project as a whole", async () => {
    const db = mergeDb();
    const order = (actionKind: "decision_answer" | "resume_project", summary: string) =>
      db.recordOwnerDirective({ projectId: "proj_nova", sourceKind: "ui", actionKind, summary });
    order("decision_answer", "Use Arabic first");
    order("resume_project", "Owner resumed project");

    await executeMergeProjects(mergeHost([]).room as never, db, deleteNova);

    expect(db.listOwnerDirectives({ projectId: "proj_atlas" }).map((d) => d.summary)).toEqual([
      "Use Arabic first",
    ]);
    expect(db.listOwnerDirectives({ projectId: "proj_nova" })).toEqual([]);
  });
});
