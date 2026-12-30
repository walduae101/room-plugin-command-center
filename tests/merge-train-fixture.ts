import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type { ExecutiveCenterDb } from "../src/server/db";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

/** `main` with one commit, and the branches `feat/x` (adds x.txt) and `feat/y` (adds y.txt). */
export function makeMergeRepoTemplate(): string {
  const template = fs.mkdtempSync(path.join(os.tmpdir(), "cc-merge-tpl-"));
  git(template, "init", "-q", "--template=", "-b", "main");
  fs.appendFileSync(
    path.join(template, ".git", "config"),
    "[user]\n\temail = test@local.test\n\tname = Test\n[core]\n\tautocrlf = false\n",
  );
  fs.writeFileSync(path.join(template, "README.md"), "# start\n");
  fs.writeFileSync(path.join(template, "app.txt"), "one\n");
  git(template, "add", ".");
  git(template, "commit", "-q", "-m", "start");
  git(template, "checkout", "-q", "-b", "feat/x");
  fs.writeFileSync(path.join(template, "x.txt"), "feature\n");
  git(template, "add", "x.txt");
  git(template, "commit", "-q", "-m", "feature x");
  git(template, "checkout", "-q", "-b", "feat/y", "main");
  fs.writeFileSync(path.join(template, "y.txt"), "second feature\n");
  git(template, "add", "y.txt");
  git(template, "commit", "-q", "-m", "feature y");
  git(template, "checkout", "-q", "main");
  return template;
}

/** A project that merges by itself, with one finished task whose branch `feat/x` is queued. */
export function setUpMergeProject(db: ExecutiveCenterDb, sourcePath: string): { taskId: string; itemId: string } {
  db.syncProjects([{ id: "proj_m", name: "Merge", kind: "standard" }]);
  db.updateProjectProfile({
    projectId: "proj_m",
    sourcePath,
    status: "active",
    autonomyMode: "full_autonomous",
    mergePolicy: "auto_local",
    verifyCommands: ["npm test"],
  });
  const task = db.createTask({ projectId: "proj_m", title: "Feature X" });
  db.updateTask(task.id, { stage: "done", activeThreadId: "thr_x" }, "owner");
  const item = db.enqueueMergeItem({
    projectId: "proj_m",
    taskId: task.id,
    environmentId: "env_x",
    branchName: "feat/x",
    targetBranch: "main",
  });
  return { taskId: task.id, itemId: item.id };
}

type WorktreeState = "clean" | "dirty" | "unreadable";

export function makeMergeRoom(opts: { worktree?: WorktreeState; commitFails?: boolean } = {}) {
  const worktree = opts.worktree ?? "clean";
  return {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      threads: {
        get: vi.fn(async () => ({ id: "t", status: "idle" })),
        spawn: vi.fn(async (_args: { title?: string; prompt?: string }) => ({ id: "thr_gm" })),
        send: vi.fn(async (_args: { input: Array<{ text?: string }> }) => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
      },
      environments: {
        ...(worktree === "unreadable"
          ? {
              get: vi.fn(async () => {
                throw new Error("Room request timed out");
              }),
            }
          : {}),
        commit: vi.fn(async () => {
          if (opts.commitFails) throw new Error("pre-commit hook failed");
          return { ok: true };
        }),
        status: vi.fn(async () => {
          if (worktree === "unreadable") throw new Error("Room request timed out");
          const files = worktree === "dirty" ? [{ path: "lib.ts", status: "M", insertions: 3, deletions: 0 }] : [];
          return {
            outcome: "available",
            workspace: {
              workingTree: {
                files,
                hasUncommittedChanges: worktree === "dirty",
                state: worktree === "dirty" ? "dirty_uncommitted" : "clean",
              },
            },
          };
        }),
        delete: vi.fn(async () => ({ ok: true })),
      },
    },
  };
}
