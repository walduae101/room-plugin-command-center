import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CommandCenterDb } from "./db";
import {
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  clearProviderHealthRotationCooldowns,
  dispatchTaskStep,
  ensureProjectGmThread,
  evaluateAndRouteReviewTask,
  healFullAutonomousProjects,
  kickAutoSwarmQueue,
  publishSnapshot,
  reconcileActiveWorkersWithModelController,
  resolveStaleExecutiveReviews,
  rotateStaleGmThreadsIfIdle,
  verifyGoalCompletionOrContinue,
} from "./orchestrator";
import { syncUnifiedModelController } from "./unified-model-controller";
import { raiseWorkerObstacle, sweepTimedOutEscalations } from "./escalations";
import { maybeCompactThreadContext } from "./context-hygiene";
import { checkSilentStall, handleLoopGuardIntervention } from "./loop-guard";
import {
  hydrateTaskEnvironmentFromThread,
  processMergeQueueForProject,
  recoverStaleConflictResolvers,
} from "./merge-train";
import { extractAndRecordSupportThreadTokenUsage } from "./cost-governor";
import { tickOvernightMissionLifecycle } from "./overnight-mission";
import { classifyBlockedTaskHandling } from "../shared/model";
import { publishBoardSite } from "./site-publisher";
import { discoverHostCapabilities } from "./capability-registry";
import { refreshProviderTelemetry } from "./provider-telemetry";
import {
  autoResolveAutonomousInteractions,
  syncAllActivePendingInteractions,
} from "./interaction-bridge";
import { sendPhonePushAlert } from "./phone-push";
import {
  detectProjectVerifyCommands,
  runProjectVerificationHarness,
} from "./verification-harness";

export const STALE_WORKER_MS = 15 * 60 * 1000;
const qaInFlightByProject = new Set<string>();

export function clearWatchdogState(): void {
  qaInFlightByProject.clear();
}

/**
 * Checks whether any milestone in `projectId` now has all tasks completed and,
 * in autonomous modes, marks it done, notifies GM for Goal Closure Audit, and
 * optionally refreshes the hosted *.cloudroom.page snapshot.
 */
export async function checkAndCloseCompletedMilestones(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
): Promise<string[]> {
  const project = db.getProject(projectId);
  if (!project || project.pausedByOwner || project.autonomyMode === "supervised") {
    return [];
  }

  const snap = db.getSnapshot();
  const milestones = snap.milestones.filter(
    (m) => m.projectId === projectId && m.status !== "done",
  );
  const closed: string[] = [];

  for (const ms of milestones) {
    const tasks = snap.tasks.filter((t) => t.milestoneId === ms.id);
    if (tasks.length === 0) continue;
    const allDone = tasks.every((t) => t.stage === "done");
    if (!allDone) continue;

    db.upsertMilestone({
      id: ms.id,
      projectId,
      title: ms.title,
      description: ms.description,
      orderIndex: ms.orderIndex,
      targetDate: ms.targetDate,
      status: "done",
    });
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "milestone_completed",
      summary: `Milestone closed autonomously: ${ms.title}`,
    });
    const ar = db.getLocale() === "ar";
    room.realtime.publish("owner-attention", {
      kind: "milestone",
      projectId,
      projectName: project.name,
      taskId: null,
      title: ar ? `اكتمل المعلم: ${ms.title}` : `Milestone completed: ${ms.title}`,
      reason: ar
        ? `تم إنهاء جميع المهام (${tasks.length})`
        : `All tasks finished (${tasks.length})`,
      createdAt: Date.now(),
    });
    void sendPhonePushAlert(room, db, {
      category: "milestone",
      threadId: project.gmThreadId ?? db.getGmThreadId(),
      title: ar ? `اكتمل المعلم: ${ms.title}` : `Milestone completed: ${ms.title}`,
      text: `${project.name} (${tasks.length} tasks done)`,
    }).catch(() => undefined);
    closed.push(ms.id);

    // Decision 3. أ: quietly auto-retire dynamic GM-hired agents tied to this completed milestone.
    const milestoneRetirable = db.findIdleAutoRetirableSeats(projectId, Date.now(), {
      milestoneId: ms.id,
    });
    for (const seat of milestoneRetirable) {
      try {
        const retired = db.retireProjectAgent({
          seatId: seat.id,
          reason: `Milestone completed: ${ms.title}`,
          retiredBy: "watchdog",
        });
        const ar = db.getLocale() === "ar";
        room.realtime.publish("owner-attention", {
          kind: "team",
          projectId,
          projectName: project.name,
          taskId: null,
          title: ar
            ? `تقاعد تلقائي لوكيل: ${retired.name}`
            : `Agent auto-retired: ${retired.name}`,
          reason: ar ? `اكتمل المعلم: ${ms.title}` : `Milestone completed: ${ms.title}`,
          createdAt: Date.now(),
        });
      } catch {
        // Active tasks guard protected this seat.
      }
    }

    try {
      const gm = await ensureProjectGmThread(room, db, projectId);
      const remainingMs = db
        .getSnapshot()
        .milestones.filter((m) => m.projectId === projectId && m.status !== "done");
      const msg = [
        `[AUTONOMOUS MILESTONE AUDIT] Project: ${project.name} (${projectId})`,
        `Milestone completed: ${ms.title} (${tasks.length} tasks done).`,
        project.ultimateGoal ? `Ultimate goal: ${project.ultimateGoal}` : "",
        remainingMs.length > 0
          ? `Remaining milestones: ${remainingMs.map((m) => m.title).join(", ")}. Verify deliverables, dynamically refine remaining backlog tasks/subtasks via hq_replan_project_scope if needed (never alter done tasks), and advance queued work.`
          : "All milestones appear complete. Verify the ultimate goal against factual evidence and prepare Final Owner Sign-Off (never mark critical/external launches done without owner confirmation).",
      ]
        .filter(Boolean)
        .join("\n");
      await room.sdk.threads.send({
        threadId: gm.threadId,
        mode: "auto",
        input: [{ type: "text", text: msg, mentions: [] }],
      });
    } catch (err) {
      room.log.warn(`Could not send milestone audit to GM for ${projectId}: ${String(err)}`);
    }

    if (project.autoPublishSiteOnMilestone) {
      try {
        const existingSite = db.getPublishedSite();
        await publishBoardSite(room, db, {
          slug: existingSite?.slug,
          isPublic: existingSite?.isPublic ?? false,
        });
      } catch (err) {
        room.log.warn(`Auto-publish site failed after milestone ${ms.id}: ${String(err)}`);
      }
    }
  }

  if (closed.length > 0) {
    publishSnapshot(room, db);
    const lastClosedTitle =
      milestones.find((m) => m.id === closed[closed.length - 1])?.title ?? closed[0]!;
    try {
      await checkGmWaitingHoldsForProject(
        room,
        db,
        projectId,
        `Milestone completed: ${lastClosedTitle}`,
      );
    } catch (err) {
      room.log.warn(
        `Dependency unblock check failed after milestone close in ${projectId}: ${String(err)}`,
      );
    }
  }
  return closed;
}

/**
 * Periodic watchdog sweep:
 * 1. Recovers stale/inactive workers (respects maxAutoRevisions & pausedByOwner).
 * 2. Kicks queued Swarm tasks when slots or rate-limited providers recover.
 * 3. Runs autonomous milestone closure audits.
 */
export async function runWatchdogSweep(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: { now?: number; staleThresholdMs?: number; isDisposed?: () => boolean },
): Promise<{
  recoveredTasks: string[];
  kickedTasks: string[];
  auditedMilestones: string[];
  retiredSeats: string[];
  escalatedToL2: string[];
  escalatedToHuman: string[];
  autoResolvedReviews: string[];
  deadlockBrokenProjects: string[];
  rotatedGmThreads: string[];
}> {
  const isDisposed = opts?.isDisposed ?? (() => false);
  const now = opts?.now ?? Date.now();
  const staleMs = opts?.staleThresholdMs ?? STALE_WORKER_MS;
  if (isDisposed()) {
    return {
      recoveredTasks: [],
      kickedTasks: [],
      auditedMilestones: [],
      retiredSeats: [],
      escalatedToL2: [],
      escalatedToHuman: [],
      autoResolvedReviews: [],
      deadlockBrokenProjects: [],
      rotatedGmThreads: [],
    };
  }
  db.setLastWatchdogRunAt(now);

  // 0a. Clear expired provider rate-limit blocks FIRST so elapsed cooldowns never mask live telemetry.
  const clearedProviders = db.clearExpiredProviderBlocks(now);
  if (clearedProviders.length > 0) {
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "provider_block_expired",
      summary: `Cleared expired provider block(s): ${clearedProviders.join(", ")}`,
    });
  }

  // 0b. Refresh provider telemetry (actively probes blocked providers with check="manual" every 5 min
  //     to detect early free resets before due date).
  const tel = await refreshProviderTelemetry(room, db, { now }).catch(() => null);
  if (isDisposed()) {
    return {
      recoveredTasks: [],
      kickedTasks: [],
      auditedMilestones: [],
      retiredSeats: [],
      escalatedToL2: [],
      escalatedToHuman: [],
      autoResolvedReviews: [],
      deadlockBrokenProjects: [],
      rotatedGmThreads: [],
    };
  }

  const allRecovered = [
    ...new Set([...clearedProviders, ...(tel?.recoveredProviderIds ?? [])]),
  ];
  if (allRecovered.length > 0) {
    clearProviderHealthRotationCooldowns();
    try {
      (room as unknown as { experimental_hooks?: { recheck?: (name: string) => void } })
        .experimental_hooks?.recheck?.("message.dispatch");
    } catch {
      // Optional in older SDKs / test doubles.
    }
  }

  // 0b2. Keep Cloudroom + New Thread default provider & active worker models synced with Unified Model Controller.
  await syncUnifiedModelController(room, db, { now }).catch(() => undefined);
  await reconcileActiveWorkersWithModelController(room, db, now).catch(() => []);

  // 0c. Rotate any idle GM/Ops/seat threads whose tool fingerprint is outdated, provider is unhealthy,
  //     or a higher-priority provider has recovered / been reordered by the owner.
  const rotatedGmThreads = await rotateStaleGmThreadsIfIdle(room, db);
  if (isDisposed()) {
    return {
      recoveredTasks: [],
      kickedTasks: [],
      auditedMilestones: [],
      retiredSeats: [],
      escalatedToL2: [],
      escalatedToHuman: [],
      autoResolvedReviews: [],
      deadlockBrokenProjects: [],
      rotatedGmThreads,
    };
  }

  const snap = db.getSnapshot();
  const recoveredTasks: string[] = [];
  const kickedTasks: string[] = [];
  const auditedMilestones: string[] = [];
  const retiredSeats: string[] = [];
  const autoResolvedReviews: string[] = [];
  const deadlockBrokenProjects: string[] = [];
  const deadlockEscalatedToHuman: string[] = [];

  for (const project of snap.projects) {
    if (project.pausedByOwner) continue;
    if (project.status === "paused" && project.autonomyMode === "full_autonomous") {
      db.updateProjectProfile({
        projectId: project.projectId,
        status: "active",
        autoAdvancePipeline: true,
        autopilotEnabled: true,
      });
      db.logActivity({
        projectId: project.projectId,
        taskId: null,
        actorSeatId: "seat_gm",
        kind: "autonomous_project_auto_healed",
        summary: `Watchdog restored silently paused full_autonomous project: ${project.name}`,
      });
      deadlockBrokenProjects.push(project.projectId);
      project.status = "active";
      project.autoAdvancePipeline = true;
    }
    if (project.status !== "active") continue;

    // 1. Stale worker recovery
    const activeTasks = snap.tasks.filter(
      (t) =>
        t.projectId === project.projectId &&
        t.stage === "doing" &&
        t.ownerKind === "agent" &&
        t.activeThreadId !== null,
    );

    for (const task of activeTasks) {
      if (db.findOpenTakeoverByTask(task.id)) continue;
      if (!task.environmentId && task.activeThreadId) {
        await hydrateTaskEnvironmentFromThread(room, db, task.id, task.activeThreadId).catch(
          () => undefined,
        );
      }
      const lastSeen = task.lastHeartbeatAt ?? task.updatedAt;
      if (now - lastSeen < staleMs) {
        if (project.autonomyMode !== "supervised" && task.activeThreadId) {
          const stall = checkSilentStall(task.activeThreadId, lastSeen, now);
          if (stall) {
            await handleLoopGuardIntervention(room, db, task, stall, {
              onEscalateOrRetry: async (tid, reason) => {
                await raiseWorkerObstacle(room, db, {
                  taskId: tid,
                  summary: reason,
                  source: "watchdog",
                });
              },
            });
          }
        }
        continue;
      }

      let inactive = false;
      try {
        const thread = await room.sdk.threads.get({ threadId: task.activeThreadId! });
        const status = (thread as unknown as { status?: string }).status;
        if (
          !thread ||
          thread.archivedAt != null ||
          thread.deletedAt != null ||
          status === "idle" ||
          status === "error" ||
          status === "stopped"
        ) {
          inactive = true;
        }
      } catch {
        inactive = true;
      }

      if (!inactive) continue;

      if (
        project.autonomyMode !== "supervised" &&
        task.autoRevisionCount < project.maxAutoRevisions
      ) {
        db.updateTask(
          task.id,
          { autoRevisionCount: task.autoRevisionCount + 1 },
          "owner",
        );
        try {
          await dispatchTaskStep(room, db, task.id, {
            force: true,
            feedback:
              "Watchdog recovery: previous worker became inactive before finishing. Verify state and submit factual evidence.",
          });
          recoveredTasks.push(task.id);
          db.logActivity({
            projectId: project.projectId,
            taskId: task.id,
            actorSeatId: task.assignedSeatId,
            kind: "watchdog_recovered",
            summary: `Watchdog recovered inactive worker: ${task.title}`,
          });
        } catch (err) {
          db.updateTask(
            task.id,
            { stage: "blocked", lastError: `Watchdog recovery failed: ${String(err).slice(0, 260)}` },
            "owner",
          );
        }
      } else if (project.autonomyMode !== "supervised") {
        await raiseWorkerObstacle(room, db, {
          taskId: task.id,
          summary: "Worker became inactive past stale threshold after automatic retries.",
          source: "watchdog",
        });
      } else {
        db.updateTask(
          task.id,
          {
            stage: "blocked",
            lastError: "Worker became inactive past stale threshold. Owner review or retry needed.",
          },
          "owner",
        );
        db.logActivity({
          projectId: project.projectId,
          taskId: task.id,
          actorSeatId: task.assignedSeatId,
          kind: "watchdog_blocked",
          summary: `Watchdog flagged stale worker as blocked: ${task.title}`,
        });
      }
    }

    // 2. Escalate orphaned blocked tasks in autonomous modes (never leave silently stuck)
    if (project.autonomyMode !== "supervised") {
      const orphanedBlocked = snap.tasks.filter(
        (t) =>
          t.projectId === project.projectId &&
          t.stage === "blocked" &&
          t.ownerKind === "agent" &&
          !db.findOpenEscalationByTask(t.id),
      );
      for (const blocked of orphanedBlocked) {
        const mode = classifyBlockedTaskHandling({
          task: blocked,
          project,
          subtasks: snap.subtasks,
        });
        if (mode === "gm_waiting_hold") {
          if (blocked.blockedKind === "none") {
            const latestEsc = db.getLatestResolvedEscalationForTask(blocked.id);
            db.updateTask(
              blocked.id,
              {
                blockedKind: "gm_dependency_hold",
                blockedReason: (
                  latestEsc?.resolutionSummary?.trim() ||
                  (db.getLocale() === "ar"
                    ? "مؤجلة بانتظار اكتمال المتطلبات بإشراف GM"
                    : "Deferred pending prerequisites under GM watch")
                ).slice(0, 400),
              },
              "owner",
            );
          }
          continue;
        }
        try {
          if (blocked.blockedKind !== "gm_recovering") {
            db.updateTask(blocked.id, { blockedKind: "gm_recovering" }, "owner");
          }
          await raiseWorkerObstacle(room, db, {
            taskId: blocked.id,
            summary:
              blocked.lastError?.trim() ||
              `Blocked task needs recovery: ${blocked.title}`,
            details: blocked.lastError ?? "",
            source: "watchdog",
          });
        } catch (err) {
          room.log.warn(
            `Watchdog could not escalate orphaned blocked task ${blocked.id}: ${String(err)}`,
          );
        }
      }
    }

    // 3. Kick queued Swarms (and single-agent backlog tasks in autonomous modes)
    const kicked = await kickAutoSwarmQueue(room, db, project.projectId);
    kickedTasks.push(...kicked);

    // 4. Autonomous milestone closure audit
    const closed = await checkAndCloseCompletedMilestones(room, db, project.projectId);
    auditedMilestones.push(...closed);

    // 5. Auto-evaluate unreviewed tasks in autonomous modes (fixes critic=none bypass)
    //    and escalate stale gm_review tasks (> 4m) to executive_review.
    if (project.autonomyMode === "autopilot_gated" || project.autonomyMode === "full_autonomous") {
      const reviewQueue = db
        .getSnapshot()
        .tasks.filter((t) => t.projectId === project.projectId && t.stage === "review");
      for (const rev of reviewQueue) {
        if (rev.criticVerdict === "none") {
          try {
            await evaluateAndRouteReviewTask(room, db, rev.id);
          } catch (err) {
            room.log.warn(`Watchdog critic evaluation failed for ${rev.id}: ${String(err)}`);
          }
          continue;
        }
        if (
          rev.reviewLane === "gm_review" &&
          rev.reviewLaneEnteredAt !== null &&
          now - rev.reviewLaneEnteredAt >= 4 * 60 * 1000
        ) {
          db.updateTask(
            rev.id,
            { reviewLane: "executive_review", reviewLaneEnteredAt: now },
            "owner",
          );
          db.logActivity({
            projectId: project.projectId,
            taskId: rev.id,
            actorSeatId: "seat_gm",
            kind: "routed_to_gm_review",
            summary: `Escalated stale gm_review to executive_review: ${rev.title}`,
          });
          try {
            const gm = await ensureProjectGmThread(room, db, project.projectId);
            await room.sdk.threads.send({
              threadId: gm.threadId,
              mode: "auto",
              input: [
                {
                  type: "text",
                  text: `[PROJECT GM TECHNICAL REVIEW] Review ${rev.id} (${rev.title}) stalled in gm_review over 4m. Call hq_gm_review_task (approve_technical / request_revision / defer_waiting / escalate_owner_decision).`,
                  mentions: [],
                },
              ],
            });
          } catch (err) {
            room.log.warn(`Could not escalate gm_review ${rev.id} to Project GM: ${String(err)}`);
          }
        }
      }

      if (project.autonomyMode === "full_autonomous") {
        const healed = await healFullAutonomousProjects(room, db, {
          projectId: project.projectId,
          now,
        }).catch((err) => {
          room.log.warn(
            `Full autonomous heal failed for ${project.projectId}: ${String(err)}`,
          );
          return null;
        });
        if (healed) {
          kickedTasks.push(...healed.kickedTaskIds);
          autoResolvedReviews.push(...healed.autoResolvedIds, ...healed.approvedHeldTaskIds);
        }
        await verifyGoalCompletionOrContinue(room, db, project.projectId, now).catch(
          () => undefined,
        );
      } else {
        try {
          const autoRes = await resolveStaleExecutiveReviews(
            room,
            db,
            project.projectId,
            { now },
          );
          autoResolvedReviews.push(
            ...autoRes.autoApprovedIds,
            ...autoRes.autoDeferredIds,
            ...autoRes.autoEscalatedIds,
            ...autoRes.autoRevisedIds,
          );
        } catch (err) {
          room.log.warn(
            `Autonomous review resolution failed for ${project.projectId}: ${String(err)}`,
          );
        }
      }

      try {
        const dl = await breakAutonomousProjectDeadlock(room, db, project.projectId, {
          now,
        });
        if (
          dl.action === "restored_and_kicked" ||
          dl.action === "woke_executive_gm" ||
          dl.action === "escalated_human_fallback"
        ) {
          deadlockBrokenProjects.push(project.projectId);
        }
        if (dl.startedIds.length > 0) kickedTasks.push(...dl.startedIds);
        if (dl.escalatedTaskId) deadlockEscalatedToHuman.push(dl.escalatedTaskId);
      } catch (err) {
        room.log.warn(
          `Autonomous deadlock breaker failed for ${project.projectId}: ${String(err)}`,
        );
      }
    }

    // 6. Auto-retire idle dynamic GM-hired project seats (never owner-created seats)
    const idleDynamicSeats = db.findIdleAutoRetirableSeats(project.projectId, now);
    for (const seat of idleDynamicSeats) {
      try {
        const retired = db.retireProjectAgent({
          seatId: seat.id,
          reason: "Idle after completing all assigned tasks.",
          retiredBy: "watchdog",
        });
        retiredSeats.push(retired.id);
        const ar = db.getLocale() === "ar";
        room.realtime.publish("owner-attention", {
          kind: "team",
          projectId: project.projectId,
          projectName: project.name,
          taskId: null,
          title: ar
            ? `تقاعد تلقائي لوكيل: ${retired.name}`
            : `Agent auto-retired: ${retired.name}`,
          reason: ar
            ? "أنهى جميع مهامه الموكلة"
            : "Completed all assigned tasks",
          createdAt: now,
        });
      } catch {
        // Active task guard prevented retirement.
      }
    }
  }

  // 6. Promote timed-out L1 -> L2 -> L3 escalations
  const escSweep = await sweepTimedOutEscalations(room, db, now);

  // 7. Process Merge Train queues + Context Hygiene + Capabilities & Interactions sync
  if (isDisposed()) {
    return {
      recoveredTasks,
      kickedTasks,
      auditedMilestones,
      retiredSeats,
      escalatedToL2: escSweep.escalatedToL2,
      escalatedToHuman: escSweep.escalatedToHuman,
      autoResolvedReviews,
      deadlockBrokenProjects,
      rotatedGmThreads,
    };
  }
  await discoverHostCapabilities(room).catch(() => undefined);
  await syncAllActivePendingInteractions(room, db).catch(() => undefined);
  await autoResolveAutonomousInteractions(room, db).catch(() => undefined);
  await maybeCompactThreadContext(room, db, {
    threadId: db.getGmThreadId(),
    projectId: null,
    role: "gm",
    thresholdPct: 75,
    now,
  });
  await maybeCompactThreadContext(room, db, {
    threadId: db.getExecutiveOpsThreadId(),
    projectId: null,
    role: "gm",
    thresholdPct: 75,
    now,
  });
  const freshSnap = db.getSnapshot();
  for (const project of freshSnap.projects) {
    if (project.pausedByOwner || project.status !== "active") continue;
    if (project.gmThreadId) {
      await maybeCompactThreadContext(room, db, {
        threadId: project.gmThreadId,
        projectId: project.projectId,
        role: "project_gm",
        thresholdPct: project.autoCompactPct ?? 75,
        now,
      });
      await extractAndRecordSupportThreadTokenUsage(room, db, {
        projectId: project.projectId,
        threadId: project.gmThreadId,
        modelKey: "project_gm",
        now,
      }).catch(() => undefined);
    }
    // Expand context compaction & token visibility to persistent seat threads + long-running workers
    const projSeatThreads = (freshSnap.seatThreads ?? []).filter(
      (st) => st.projectId === project.projectId,
    );
    for (const st of projSeatThreads) {
      await maybeCompactThreadContext(room, db, {
        threadId: st.threadId,
        projectId: project.projectId,
        role: "seat_agent",
        thresholdPct: project.autoCompactPct ?? 75,
        now,
      });
      await extractAndRecordSupportThreadTokenUsage(room, db, {
        projectId: project.projectId,
        threadId: st.threadId,
        modelKey: "seat_agent",
        now,
      }).catch(() => undefined);
    }
    const longWorkers = freshSnap.tasks.filter(
      (t) =>
        t.projectId === project.projectId &&
        t.stage === "doing" &&
        t.ownerKind === "agent" &&
        Boolean(t.activeThreadId) &&
        now - t.createdAt >= 15 * 60 * 1000,
    );
    for (const lw of longWorkers) {
      await maybeCompactThreadContext(room, db, {
        threadId: lw.activeThreadId,
        projectId: project.projectId,
        role: "worker",
        thresholdPct: project.autoCompactPct ?? 75,
        now,
      });
    }
    await recoverStaleConflictResolvers(room, db, project.projectId, now).catch(() => undefined);
    await processMergeQueueForProject(room, db, project.projectId).catch((err) =>
      room.log.warn(`Merge train sweep failed for ${project.projectId}: ${String(err)}`),
    );
    const qaHours = project.scheduledQaIntervalHours ?? 0;
    if (
      qaHours > 0 &&
      project.sourcePath &&
      !qaInFlightByProject.has(project.projectId) &&
      now - (project.lastScheduledQaAt ?? 0) >= qaHours * 3_600_000
    ) {
      const qaCommands =
        project.verifyCommands && project.verifyCommands.length > 0
          ? project.verifyCommands
          : detectProjectVerifyCommands(project.sourcePath);
      if (qaCommands.length > 0) {
        db.updateProjectProfile({
          projectId: project.projectId,
          lastScheduledQaAt: now,
        });
        qaInFlightByProject.add(project.projectId);
        const qaProjId = project.projectId;
        const qaProjName = project.name;
        const qaSourcePath = project.sourcePath;
        const qaAutonomy = project.autonomyMode;
        // Detach Scheduled QA so long npm/flutter tests never block watchdog recovery loops.
        void runProjectVerificationHarness(qaSourcePath, qaCommands)
          .then(async (harness) => {
            if (isDisposed()) return;
            if (harness && harness.ran && !harness.passed) {
              db.logActivity({
                projectId: qaProjId,
                taskId: null,
                actorSeatId: "seat_qa",
                kind: "scheduled_qa_failed",
                summary: `Scheduled QA failed: ${harness.summary.slice(0, 240)}`,
              });
              if (qaAutonomy === "full_autonomous") {
                const existingFix = db
                  .getSnapshot()
                  .tasks.find(
                    (t) =>
                      t.projectId === qaProjId &&
                      t.stage !== "done" &&
                      t.title.startsWith("[Auto QA Fix]"),
                  );
                if (!existingFix) {
                  const fixTask = db.createTask({
                    projectId: qaProjId,
                    title: `[Auto QA Fix] ${qaProjName}`,
                    targetOutcome: "Restore passing project verification checks.",
                    description: `Scheduled QA verification failed:\n${harness.summary.slice(0, 1200)}`,
                    assignedSeatId: "seat_builder",
                    ownerKind: "agent",
                    priority: 1,
                    useSwarm: false,
                    riskLevel: "low",
                  });
                  await dispatchTaskStep(room, db, fixTask.id, { force: true }).catch(() => undefined);
                  db.logActivity({
                    projectId: qaProjId,
                    taskId: fixTask.id,
                    actorSeatId: "seat_qa",
                    kind: "scheduled_qa_fix_dispatched",
                    summary: `Created & dispatched P0 [Auto QA Fix] for ${qaProjName}.`,
                  });
                }
              }
              const ar = db.getLocale() === "ar";
              room.realtime.publish("owner-attention", {
                kind: "escalation",
                projectId: qaProjId,
                projectName: qaProjName,
                taskId: null,
                title: ar ? `فشل الفحص الدوري لـ ${qaProjName}` : `Scheduled QA failed: ${qaProjName}`,
                reason: harness.summary.slice(0, 220),
                createdAt: Date.now(),
              });
              publishSnapshot(room, db);
            }
          })
          .catch((err) => {
            room.log.warn(`Scheduled QA background run failed for ${qaProjId}: ${String(err)}`);
          })
          .finally(() => {
            qaInFlightByProject.delete(qaProjId);
          });
      }
    }
  }

  await tickOvernightMissionLifecycle(room, db, now).catch((err) =>
    room.log.warn(`Overnight mission lifecycle tick failed: ${String(err)}`),
  );

  const lastPruneAt = Number(db.getMeta("last_retention_prune_at") ?? "0");
  if (!Number.isFinite(lastPruneAt) || now - lastPruneAt >= 60 * 60_000) {
    db.pruneOldOperationalRecords();
    db.setMeta("last_retention_prune_at", String(now));
  }
  publishSnapshot(room, db);
  return {
    recoveredTasks,
    kickedTasks,
    auditedMilestones,
    retiredSeats,
    escalatedToL2: escSweep.escalatedToL2,
    escalatedToHuman: [...escSweep.escalatedToHuman, ...deadlockEscalatedToHuman],
    autoResolvedReviews,
    deadlockBrokenProjects,
    rotatedGmThreads,
  };
}
