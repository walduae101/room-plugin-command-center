import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CommandCenterDb } from "./db";
import {
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  dispatchTaskStep,
  ensureExecutiveGmThread,
  ensureProjectGmThread,
  evaluateAndRouteReviewTask,
  kickAutoSwarmQueue,
  publishSnapshot,
  resolveStaleExecutiveReviews,
  rotateStaleGmThreadsIfIdle,
} from "./orchestrator";
import { raiseWorkerObstacle, sweepTimedOutEscalations } from "./escalations";
import { classifyBlockedTaskHandling } from "../shared/model";
import { publishBoardSite } from "./site-publisher";

export const STALE_WORKER_MS = 15 * 60 * 1000;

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
  opts?: { now?: number; staleThresholdMs?: number },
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
  const now = opts?.now ?? Date.now();
  const staleMs = opts?.staleThresholdMs ?? STALE_WORKER_MS;
  db.setLastWatchdogRunAt(now);

  // 0. Rotate any idle GM threads whose registered tool-manifest fingerprint is outdated.
  const rotatedGmThreads = await rotateStaleGmThreadsIfIdle(room, db);

  const snap = db.getSnapshot();
  const recoveredTasks: string[] = [];
  const kickedTasks: string[] = [];
  const auditedMilestones: string[] = [];
  const retiredSeats: string[] = [];
  const autoResolvedReviews: string[] = [];
  const deadlockBrokenProjects: string[] = [];
  const deadlockEscalatedToHuman: string[] = [];

  for (const project of snap.projects) {
    if (project.status !== "active" || project.pausedByOwner) continue;

    // 1. Stale worker recovery
    const activeTasks = snap.tasks.filter(
      (t) =>
        t.projectId === project.projectId &&
        t.stage === "doing" &&
        t.ownerKind === "agent" &&
        t.activeThreadId !== null,
    );

    for (const task of activeTasks) {
      const lastSeen = task.lastHeartbeatAt ?? task.updatedAt;
      if (now - lastSeen < staleMs) continue;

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
            const exec = await ensureExecutiveGmThread(room, db);
            await room.sdk.threads.send({
              threadId: exec.threadId,
              mode: "auto",
              input: [
                {
                  type: "text",
                  text: `[EXECUTIVE GM TECHNICAL REVIEW] Project GM did not resolve ${rev.id} (${rev.title}) within 4m. Call hq_gm_review_task (approve_technical / request_revision / defer_waiting / escalate_owner_decision).`,
                  mentions: [],
                },
              ],
            });
          } catch (err) {
            room.log.warn(`Could not escalate gm_review ${rev.id} to executive GM: ${String(err)}`);
          }
        }
      }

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
