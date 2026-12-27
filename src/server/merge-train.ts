import { execFile } from "node:child_process";
import fs from "node:fs";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { MergeQueueItem } from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { createProjectSafetyCheckpoint } from "./project-memory";
import { captureLessonFromFailure } from "./project-playbook";
import { runProjectVerificationHarness } from "./verification-harness";
import { sendPhonePushAlert } from "./phone-push";

const activeProjectMerges = new Set<string>();
const CONFLICT_RESOLVER_STALE_MS = 15 * 60 * 1000;
const MAX_MERGE_ATTEMPTS = 2;

type MergeReopenHandler = (
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  feedback: string,
) => Promise<void>;

let mergeReopenHandler: MergeReopenHandler | null = null;

export function registerMergeReopenHandler(handler: MergeReopenHandler | null): void {
  mergeReopenHandler = handler;
}

export function clearMergeTrainState(): void {
  activeProjectMerges.clear();
  // Keep `mergeReopenHandler` registered across in-process plugin reloads so post-merge regression reopening stays active.
}

/**
 * Called when any thread becomes idle: if it was a Merge Train Conflict Resolver,
 * re-queue its merge item and kick `processMergeQueueForProject` automatically.
 */
export async function handleConflictResolverIdle(
  room: RoomPluginApi,
  db: CommandCenterDb,
  threadId: string,
): Promise<boolean> {
  if (!threadId) return false;
  const projects = db.getSnapshot().projects;
  for (const project of projects) {
    const resolving = db
      .listMergeQueue(project.projectId)
      .find((m) => m.status === "resolving_conflict" && m.resolverThreadId === threadId);
    if (!resolving) continue;
    db.updateMergeItem(resolving.id, {
      status: "queued",
      resolverThreadId: null,
      lastError: "Conflict resolver finished; re-queued for verification and merge.",
    });
    db.logActivity({
      projectId: resolving.projectId,
      taskId: resolving.taskId,
      actorSeatId: "seat_builder",
      kind: "merge_conflict_requeued",
      summary: `Conflict resolver finished for ${resolving.branchName}; re-queued merge.`,
    });
    await processMergeQueueForProject(room, db, resolving.projectId).catch(() => undefined);
    return true;
  }
  return false;
}

/**
 * Watchdog helper: recovers merge items stuck in `resolving_conflict` beyond 15m
 * if their resolver thread is idle, stopped, or missing.
 */
export async function recoverStaleConflictResolvers(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  now = Date.now(),
): Promise<string[]> {
  const stuck = db
    .listMergeQueue(projectId)
    .filter(
      (m) =>
        m.status === "resolving_conflict" &&
        now - m.updatedAt >= CONFLICT_RESOLVER_STALE_MS,
    );
  const recovered: string[] = [];
  for (const item of stuck) {
    let stillLive = false;
    if (item.resolverThreadId && typeof room.sdk?.threads?.get === "function") {
      try {
        const th = await room.sdk.threads.get({ threadId: item.resolverThreadId });
        const status = (th as unknown as { status?: string } | null)?.status;
        stillLive =
          Boolean(th) &&
          th.archivedAt == null &&
          th.deletedAt == null &&
          (status === "active" || status === "starting");
      } catch {
        stillLive = false;
      }
    }
    if (stillLive) continue;
    if (item.attempts < MAX_MERGE_ATTEMPTS) {
      db.updateMergeItem(item.id, {
        status: "queued",
        resolverThreadId: null,
        lastError: "Recovered stale conflict resolver (>15m); re-queued.",
      });
    } else {
      db.updateMergeItem(item.id, {
        status: "conflict",
        resolverThreadId: null,
        lastError: "Conflict resolver stalled past max attempts; manual merge needed.",
      });
    }
    recovered.push(item.id);
  }
  if (recovered.length > 0) {
    await processMergeQueueForProject(room, db, projectId).catch(() => undefined);
  }
  return recovered;
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: String(stdout ?? "").trim(), stderr: String(stderr ?? "").trim(), code: 0 });
          return;
        }
        const rawCode = (err as { code?: unknown }).code;
        resolve({
          ok: false,
          stdout: String(stdout ?? "").trim(),
          stderr: String(stderr ?? err.message ?? "").trim(),
          code: typeof rawCode === "number" ? rawCode : 1,
        });
      },
    );
  });
}

/**
 * Hydrates `environmentId` and `branchName` onto a task from its Cloudroom thread
 * (fixing async `managed-worktree` provisioning where `spawn()` initially returns null).
 */
export async function hydrateTaskEnvironmentFromThread(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  threadId?: string | null,
): Promise<{ environmentId: string | null; branchName: string | null }> {
  const task = db.getTask(taskId);
  if (!task) return { environmentId: null, branchName: null };
  const targetThreadId = threadId ?? task.activeThreadId;
  let envId = task.environmentId;
  let branchName = task.branchName;

  if ((!envId || !branchName) && targetThreadId && typeof room.sdk?.threads?.get === "function") {
    try {
      const th = (await room.sdk.threads.get({ threadId: targetThreadId })) as {
        environmentId?: string | null;
        environmentBranchName?: string | null;
      } | null;
      if (!envId && th?.environmentId) envId = th.environmentId;
      if (!branchName && th?.environmentBranchName) branchName = th.environmentBranchName;
    } catch {
      // Optional in minimal test doubles.
    }
  }

  if (envId && !branchName && typeof room.sdk?.environments?.get === "function") {
    try {
      const env = (await room.sdk.environments.get({ environmentId: envId })) as {
        branchName?: string | null;
      } | null;
      if (env?.branchName) branchName = env.branchName;
    } catch {
      // Ignore unavailable environment metadata.
    }
  }

  if (envId !== task.environmentId || branchName !== task.branchName) {
    db.updateTask(
      task.id,
      {
        ...(envId ? { environmentId: envId } : {}),
        ...(branchName ? { branchName } : {}),
      },
      "owner",
    );
  }
  return { environmentId: envId ?? null, branchName: branchName ?? null };
}

/**
 * Enqueues a completed isolated worktree task into the project's Merge Train.
 */
export async function enqueueTaskForMergeTrain(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
): Promise<MergeQueueItem | null> {
  const task = db.getTask(taskId);
  if (!task) return null;
  const project = db.getProject(task.projectId);
  if (!project?.sourcePath || !fs.existsSync(project.sourcePath)) return null;

  const hydrated = await hydrateTaskEnvironmentFromThread(room, db, task.id, task.activeThreadId);
  if (!hydrated.environmentId || !hydrated.branchName) return null;

  const headBranch = await runGit(project.sourcePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const targetBranch = headBranch.ok && headBranch.stdout ? headBranch.stdout : "main";
  if (hydrated.branchName === targetBranch) {
    return null;
  }

  const item = db.enqueueMergeItem({
    projectId: task.projectId,
    taskId: task.id,
    environmentId: hydrated.environmentId,
    branchName: hydrated.branchName,
    targetBranch,
  });

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: "seat_gm",
    kind: "merge_train_queued",
    summary: `Queued branch ${hydrated.branchName} -> ${targetBranch} in Merge Train.`,
  });

  await processMergeQueueForProject(room, db, task.projectId);
  return db.getMergeItem(item.id);
}

/**
 * Serially processes queued merges for a project:
 * - Saves a non-destructive Git safety checkpoint before merging.
 * - Never clobbers uncommitted edits in the main working tree.
 * - Aborts cleanly on conflicts and dispatches at most 1 Conflict Resolver worker.
 * - Runs configured verification harness after merge and rolls back on failure.
 */
export async function processMergeQueueForProject(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
): Promise<{ merged: string[]; conflicted: string[]; failed: string[] }> {
  if (activeProjectMerges.has(projectId)) {
    return { merged: [], conflicted: [], failed: [] };
  }
  const project = db.getProject(projectId);
  if (!project?.sourcePath || !fs.existsSync(project.sourcePath)) {
    return { merged: [], conflicted: [], failed: [] };
  }

  const queued = db
    .listMergeQueue(projectId)
    .filter((m) => m.status === "queued")
    .sort((a, b) => a.createdAt - b.createdAt);
  if (queued.length === 0) {
    return { merged: [], conflicted: [], failed: [] };
  }

  activeProjectMerges.add(projectId);
  const merged: string[] = [];
  const conflicted: string[] = [];
  const failed: string[] = [];
  const mergePolicy = project.mergePolicy ?? "auto_local";

  try {
    for (const item of queued) {
      // Commit any uncommitted changes in the task's isolated worktree first.
      if (typeof room.sdk?.environments?.commit === "function") {
        try {
          await room.sdk.environments.commit({ environmentId: item.environmentId });
        } catch {
          // Worktree may already be clean or commit unsupported in test double.
        }
      }

      if (mergePolicy === "branch_only") {
        db.updateMergeItem(item.id, { status: "merged", lastError: "" });
        merged.push(item.id);
        db.logActivity({
          projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "merge_train_branch_ready",
          summary: `Branch ${item.branchName} committed and ready for manual merge.`,
        });
        continue;
      }

      // Check main repo working tree cleanliness — NEVER overwrite user edits!
      const statusRes = await runGit(project.sourcePath, ["status", "--porcelain"]);
      if (!statusRes.ok) {
        db.updateMergeItem(item.id, {
          status: "failed",
          lastError: statusRes.stderr.slice(0, 400) || "Could not inspect repository status.",
        });
        failed.push(item.id);
        continue;
      }
      if (statusRes.stdout.length > 0) {
        db.updateMergeItem(item.id, {
          status: "queued",
          lastError: "Waiting: main working tree has uncommitted edits.",
        });
        continue;
      }

      const safeBranch = item.branchName.trim();
      if (
        !safeBranch ||
        safeBranch.startsWith("-") ||
        !/^[A-Za-z0-9._/-]+$/.test(safeBranch) ||
        safeBranch.includes("..")
      ) {
        db.updateMergeItem(item.id, {
          status: "failed",
          lastError: `Unsafe branch name rejected: ${safeBranch.slice(0, 120)}`,
        });
        failed.push(item.id);
        continue;
      }
      const refCheck = await runGit(project.sourcePath, ["check-ref-format", "--branch", safeBranch]);
      if (!refCheck.ok) {
        db.updateMergeItem(item.id, {
          status: "failed",
          lastError: `Invalid git branch ref: ${safeBranch.slice(0, 120)}`,
        });
        failed.push(item.id);
        continue;
      }

      const cp = await createProjectSafetyCheckpoint(room, db, projectId, "pre_merge_train").catch(
        () => ({ ok: false, checkpointSha: null as string | null }),
      );
      const headShaRes = await runGit(project.sourcePath, ["rev-parse", "HEAD"]);
      const rawHeadSha = headShaRes.ok ? headShaRes.stdout.trim() : null;
      const preMergeHeadSha =
        rawHeadSha && /^[0-9a-f]{40}$/i.test(rawHeadSha) ? rawHeadSha : null;
      const curBranchRes = await runGit(project.sourcePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const targetBranch = curBranchRes.ok && curBranchRes.stdout ? curBranchRes.stdout : item.targetBranch;

      db.updateMergeItem(item.id, {
        status: "merging",
        targetBranch,
        checkpointSha: cp.checkpointSha ?? preMergeHeadSha,
        lastError: "",
      });

      const mergeRes = await runGit(project.sourcePath, [
        "merge",
        "--no-ff",
        "--no-edit",
        safeBranch,
      ]);

      if (!mergeRes.ok) {
        const unmerged = await runGit(project.sourcePath, ["diff", "--name-only", "--diff-filter=U"]);
        const conflictFiles = unmerged.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 60);
        await runGit(project.sourcePath, ["merge", "--abort"]);

        if (
          conflictFiles.length > 0 &&
          item.attempts < 1 &&
          project.autonomyMode !== "supervised" &&
          typeof room.sdk?.threads?.spawn === "function"
        ) {
          try {
            const { selectAdaptiveModelCandidates } = await import("./adaptive-router");
            const { spawnWithSmartFailover } = await import("./orchestrator");
            const execSpec = selectAdaptiveModelCandidates(db, {
              seatId: "seat_builder",
              projectId,
              riskLevel: "high",
              attemptIndex: item.attempts,
              stageName: "merge",
            });
            const { spawned: resolver } = await spawnWithSmartFailover({
              room,
              db,
              baseArgs: {
                projectId,
                environment: { type: "reuse", environmentId: item.environmentId },
                title: `[Conflict Resolver] ${item.branchName}`,
                visibility: "hidden",
                pluginMetadata: {
                  boardRole: "worker",
                  taskId: item.taskId,
                  projectId,
                  mergeQueueItemId: item.id,
                },
                prompt: [
                  `Merge Train detected git conflicts merging ${item.branchName} into ${targetBranch}.`,
                  `Conflicting files: ${conflictFiles.join(", ")}`,
                  `Run \`git merge ${targetBranch}\` inside this worktree, resolve conflicts carefully without breaking either feature, run verification checks, and finish cleanly.`,
                ].join("\n"),
              },
              candidates: execSpec.candidates,
              fallbackPerm: execSpec.permissionMode,
              actorSeatId: "seat_builder",
              projectIdForLog: projectId,
              taskId: item.taskId,
              label: `Conflict Resolver ${item.branchName}`,
            });
            db.updateMergeItem(item.id, {
              status: "resolving_conflict",
              conflictFiles,
              resolverThreadId: resolver.id,
              attempts: item.attempts + 1,
              lastError: `Conflict resolver dispatched (${conflictFiles.length} file(s)).`,
            });
            db.logActivity({
              projectId,
              taskId: item.taskId,
              actorSeatId: "seat_builder",
              kind: "merge_conflict_resolving",
              summary: `Dispatched Conflict Resolver for ${item.branchName} (${conflictFiles.length} file(s)).`,
            });
            conflicted.push(item.id);
            continue;
          } catch {
            // Fall through to conflict status below.
          }
        }

        db.updateMergeItem(item.id, {
          status: "conflict",
          conflictFiles,
          lastError: (mergeRes.stderr || mergeRes.stdout || "Merge conflict").slice(0, 400),
        });
        captureLessonFromFailure(db, {
          projectId,
          scopePaths: conflictFiles,
          triggerKind: "escalation",
          antiPattern: `Merge conflict merging ${item.branchName} into ${targetBranch}`,
          fixPattern: `Rebase or coordinate ownedPaths before editing ${conflictFiles.slice(0, 4).join(", ") || "shared files"}.`,
        });
        db.logActivity({
          projectId,
          taskId: item.taskId,
          actorSeatId: "seat_gm",
          kind: "merge_train_conflict",
          summary: `Merge conflict in ${item.branchName} (${conflictFiles.length} file(s)). Aborted cleanly.`,
        });
        const ar = db.getLocale() === "ar";
        room.realtime.publish("owner-attention", {
          kind: "escalation",
          projectId,
          projectName: project.name,
          taskId: item.taskId,
          title: ar ? `تعارض دمج: ${item.branchName}` : `Merge conflict: ${item.branchName}`,
          reason: conflictFiles.slice(0, 3).join(", "),
          createdAt: Date.now(),
        });
        void sendPhonePushAlert(room, db, {
          category: "merge_conflict",
          threadId: db.getTask(item.taskId)?.activeThreadId ?? project.gmThreadId ?? null,
          title: ar ? `تعارض دمج: ${item.branchName}` : `Merge conflict: ${item.branchName}`,
          text: conflictFiles.slice(0, 3).join(", "),
        }).catch(() => undefined);
        conflicted.push(item.id);
        continue;
      }

      // Post-merge deterministic verification gate.
      const verifyCommands = project.verifyCommands ?? [];
      if (verifyCommands.length > 0) {
        db.updateMergeItem(item.id, { status: "verifying" });
        const check = await runProjectVerificationHarness(project.sourcePath, verifyCommands);
        if (check.ran && !check.passed) {
          let rollbackNote = "";
          if (preMergeHeadSha) {
            const postMergeDirty = await runGit(project.sourcePath, ["status", "--porcelain"]);
            if (postMergeDirty.ok && postMergeDirty.stdout.length === 0) {
              await runGit(project.sourcePath, ["reset", "--hard", preMergeHeadSha]);
              rollbackNote = `Rolled back ${safeBranch}`;
            } else {
              const stashRef = await runGit(project.sourcePath, ["stash", "create", "command-center-pre-rollback"]);
              rollbackNote = `Skipped reset --hard (new uncommitted edits detected${stashRef.ok && stashRef.stdout ? `; saved ref ${stashRef.stdout.slice(0, 12)}` : ""})`;
            }
          }
          db.updateMergeItem(item.id, {
            status: "failed",
            attempts: item.attempts + 1,
            lastError: `${rollbackNote ? `${rollbackNote}: ` : ""}${check.summary}`.slice(0, 400),
          });
          captureLessonFromFailure(db, {
            projectId,
            triggerKind: "harness_fail",
            antiPattern: `Post-merge verification failed for ${item.branchName}: ${check.summary}`,
            fixPattern: "Run project verification commands after rebasing onto the latest target branch before finalizing.",
          });
          db.logActivity({
            projectId,
            taskId: item.taskId,
            actorSeatId: "seat_qa",
            kind: "merge_train_rolled_back",
            summary: `Rolled back ${item.branchName}: ${check.summary}`,
          });
          // Decision 1. ب: Never leave a rolled-back task silently marked `done`!
          const task = db.getTask(item.taskId);
          if (
            task &&
            task.ownerKind === "agent" &&
            !project.pausedByOwner &&
            project.autonomyMode !== "supervised" &&
            item.attempts < MAX_MERGE_ATTEMPTS
          ) {
            const failNote = `Post-merge verification failed and branch ${safeBranch} was rolled back: ${check.summary}`.slice(0, 380);
            db.updateTask(
              task.id,
              {
                stage: "doing",
                progressPct: 80,
                mergeStatus: "failed",
                lastError: failNote,
              },
              "owner",
            );
            db.logActivity({
              projectId,
              taskId: task.id,
              actorSeatId: "seat_builder",
              kind: "merge_train_reopened_for_fix",
              summary: `Re-opened task for post-merge regression fix: ${task.title}`,
            });
            if (mergeReopenHandler) {
              await mergeReopenHandler(
                room,
                db,
                task.id,
                `[POST-MERGE REGRESSION FIX] ${failNote}\nInspect the failing verification output, fix the integration issue cleanly, run verification checks, and resubmit evidence.`,
              ).catch(() => undefined);
            }
          }
          failed.push(item.id);
          continue;
        }
      }

      db.updateMergeItem(item.id, {
        status: "merged",
        conflictFiles: [],
        lastError: "",
      });
      merged.push(item.id);
      db.logActivity({
        projectId,
        taskId: item.taskId,
        actorSeatId: "seat_gm",
        kind: "merge_train_merged",
        summary: `Merged ${item.branchName} into ${targetBranch} safely.`,
      });

      if (typeof room.sdk?.environments?.delete === "function") {
        try {
          await room.sdk.environments.delete({ environmentId: item.environmentId });
        } catch {
          // Worktree cleanup is best-effort.
        }
      }
    }
  } finally {
    activeProjectMerges.delete(projectId);
  }

  return { merged, conflicted, failed };
}
