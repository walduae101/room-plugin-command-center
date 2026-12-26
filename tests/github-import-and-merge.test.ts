// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCenterDb } from "../src/server/db";
import {
  importGithubRepos,
  parseGithubRepoSpec,
  scanGithubAccountRepos,
  type CommandRunner,
} from "../src/server/github-import";
import {
  executeMergeProjects,
  previewMergeProjects,
} from "../src/server/project-merge";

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
    expect(parseGithubRepoSpec("barq-labs/core")).toEqual({
      owner: "barq-labs",
      name: "core",
      fullName: "barq-labs/core",
      cloneUrl: "https://github.com/barq-labs/core.git",
    });
    expect(() => parseGithubRepoSpec("../evil/repo")).toThrow();
    expect(() => parseGithubRepoSpec("https://gitlab.com/org/repo")).toThrow();
  });

  it("scans GitHub repos with pagination/dedupe and imports/links/skips safely", async () => {
    const parentDir = await mkdtemp(path.join(os.tmpdir(), "cc-gh-"));
    tempDirs.push(parentDir);

    const db = new CommandCenterDb(new Database(":memory:"));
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
    await mkdir(matchingDir, { recursive: true });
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
      if (file === "gh" && args[0] === "repo" && args[1] === "clone") {
        clonedCalls.push(args);
        await mkdir(args[3]!, { recursive: true });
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
    // Disambiguated duplicate repo names inside the same batch
    expect(clonedCalls.some((c) => c[3]?.endsWith("org-a-shared"))).toBe(true);
    expect(clonedCalls.some((c) => c[3]?.endsWith("org-b-shared"))).toBe(true);
    expect(existsSync(path.join(conflictDir, "keep.txt"))).toBe(true);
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

    const db = new CommandCenterDb(new Database(":memory:"));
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
    expect(preview.totals.threads).toBe(2);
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
    expect(res.movedThreads).toBe(2);
    expect(res.archivedOpsThreads).toBe(1);
    expect(res.copiedFiles).toBe(2);
    expect(res.movedTasks).toBe(1);
    expect(res.movedMilestones).toBe(1);
    expect(res.movedReferences).toBe(1);
    expect(archivedThreads).toEqual(["thr_nova_ops"]);
    expect(movedThreads.map((m) => m.threadId).sort()).toEqual(["thr_nova_arch", "thr_nova_vis"]);
    expect(existsSync(path.join(targetDir, "merged", "nova", "feature.ts"))).toBe(true);
    expect(existsSync(path.join(targetDir, "merged", "nova", ".git"))).toBe(false);
    expect(existsSync(path.join(targetDir, "merged", "nova", "node_modules"))).toBe(false);
    // Original source dir untouched on disk!
    expect(existsSync(path.join(sourceDir, "feature.ts"))).toBe(true);
    expect(db.getProject("proj_atlas")?.ultimateGoal).toContain("Nova sub goal");
    expect(db.getProject("proj_nova")?.hidden).toBe(true);
    expect(updatedProjects).toContainEqual({ projectId: "proj_nova", hidden: true });

    // 3. Test root-mode conflict renaming + excludeHeavyDirs: false
    const src2Dir = path.join(root, "barq");
    await mkdir(path.join(src2Dir, "node_modules"), { recursive: true });
    await writeFile(path.join(src2Dir, "README.md"), "# Barq README", "utf8");
    await writeFile(path.join(src2Dir, "node_modules", "dep.js"), "ok", "utf8");
    db.syncProjects([{ id: "proj_barq", name: "Barq" }]);
    db.updateProjectProfile({ projectId: "proj_barq", sourcePath: src2Dir });

    const rootRes = await executeMergeProjects(room as never, db, {
      sourceProjectIds: ["proj_barq"],
      targetProjectId: "proj_atlas",
      fileMode: "root",
      excludeHeavyDirs: false,
      afterMergeSourceAction: "keep",
    });
    expect(rootRes.renamedConflicts).toContain("README.from-barq.md");
    expect(await readFile(path.join(targetDir, "README.md"), "utf8")).toBe("# Atlas Target");
    expect(await readFile(path.join(targetDir, "README.from-barq.md"), "utf8")).toBe("# Barq README");
    expect(existsSync(path.join(targetDir, "node_modules", "dep.js"))).toBe(true);
  });
});
