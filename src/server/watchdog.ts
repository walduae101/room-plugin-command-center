import { setImmediate as nextTurn } from "node:timers/promises";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isolated } from "../shared/isolated";
import { putOffByManager, sayInBoardLanguage, stoodStill } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import {
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  clearProviderHealthRotationCooldowns,
  describeUnmergedWork,
  ensureProjectGmThread,
  healFullAutonomousProjects,
  isComparing,
  isExplicitlyStoppedTask,
  isTaskAtWork,
  kickAutoSwarmQueue,
  isPlanWaiting,
  planProjectWithoutPlan,
  publishSnapshot,
  reconcileActiveWorkersWithModelController,
  resolveStaleExecutiveReviews,
  reviewWaitingWork,
  rotateStaleGmThreadsIfIdle,
  settleLostStarts,
  settleTournament,
  startOrQueueTask,
  verifyGoalCompletionOrContinue,
} from "./orchestrator";
import { startingTaskIds } from "./task-start";
import { syncUnifiedModelController } from "./unified-model-controller";
import { raiseWorkerObstacle, sweepTimedOutEscalations } from "./escalations";
import { maybeCompactThreadContext } from "./context-hygiene";
import { findSilentStall, handleLoopGuardIntervention, noteLoopGuardSweep } from "./loop-guard";
import { MISSED_TURN_AFTER_MS, checkWorker } from "./missed-turns";
import { followFinalApproval } from "./final-approval";
import { goOnWithDesigns } from "./design-choice";
import { judgeOpenQuestions, sendBackConfusingQuestions } from "./owner-question";
import { isStillWanted } from "./team-orchestrator";
import { goOnWithoutTestDevice } from "./test-devices";
import { retryQuarantinedTasks } from "./quarantine";
import {
  hydrateTaskEnvironmentFromThread,
  recoverStaleConflictResolvers,
  runChecksAfterMerges,
  startMergeTrain,
} from "./merge-train";
import { endBudgetPause, extractAndRecordSupportThreadTokenUsage, stopForBudget } from "./cost-governor";
import { tickOvernightMissionLifecycle } from "./overnight-mission";
import { classifyBlockedTaskHandling, isMergeUnderWay, type TaskItem } from "../shared/model";
import { refreshProjectMemoryFromBoard } from "./project-memory";
import { repairLimit } from "./review-rounds";
import { refreshBoardSite } from "./site-publisher";
import { discoverHostCapabilities } from "./capability-registry";
import { refreshProviderTelemetry } from "./provider-telemetry";
import {
  autoResolveAutonomousInteractions,
  syncAllActivePendingInteractions,
} from "./interaction-bridge";
import { sendDayMessage } from "./day-message";
import { sendHeldPhoneAlerts, sendPhonePushAlert } from "./phone-push";
import { settleStandingWork } from "./standing-work";
import { repeatStops } from "./project-stop";
import { bringBackPutOff, tellManagersOfPutOff } from "./put-off";
import { redactSensitiveText } from "./redaction";
import { endRestingSessions } from "./resting-agents";
import { sendScreenNotice } from "./screen-notice";
import { readThreadOverview } from "./thread-overview";
import { detectProjectVerifyCommands } from "./verification-harness";

export const STALE_WORKER_MS = 15 * 60 * 1000;
/** A task may be marked as running without an agent this long, e.g. while a seat's chat works on it. */
const NO_AGENT_MS = 5 * 60_000;
/** Starting and merging work can take minutes: after this long the list of chats is read again. */
const MAX_CHAT_LIST_AGE_MS = 20_000;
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
  db: ExecutiveCenterDb,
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
    const allDone = tasks.every((t) => t.stage === "done" && !isMergeUnderWay(t.mergeStatus));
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
    const say = sayInBoardLanguage(db);
    const title = say(`اكتملت مرحلة: ${ms.title}`, `A stage is finished: ${ms.title}`);
    const reason = say(`أُنجزت كل أعمالها: ${tasks.length}`, `All of its work is done: ${tasks.length}`);
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "milestone_completed",
      summary: title,
    });
    sendScreenNotice(room, {
      key: null,
      kind: "milestone",
      projectId,
      projectName: project.name,
      taskId: null,
      title,
      reason,
      createdAt: Date.now(),
    });
    void sendPhonePushAlert(room, db, {
      category: "milestone",
      threadId: project.gmThreadId ?? db.getGmThreadId(),
      title,
      text: `${project.name}. ${reason}`,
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
          reason: title,
          retiredBy: "watchdog",
        });
        sendScreenNotice(room, {
          key: null,
          kind: "team",
          projectId,
          projectName: project.name,
          taskId: null,
          title: say(`غادر ${isolated(retired.name)} الفريق`, `${isolated(retired.name)} left the team`),
          reason: retired.retireReason,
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
        `Milestone completed: ${ms.title} (tasks done: ${tasks.length}).`,
        describeUnmergedWork(tasks),
        project.ultimateGoal ? `Ultimate goal: ${project.ultimateGoal}` : "",
        remainingMs.length > 0
          ? `Remaining milestones: ${remainingMs.map((m) => m.title).join(", ")}. Verify deliverables, dynamically refine remaining backlog tasks/subtasks via hq_replan_project_scope if needed (never alter done tasks), and advance queued work.`
          : "All milestones appear complete. Verify the ultimate goal against factual evidence. Create tasks for what is missing; if nothing is missing and all tasks are done, call hq_set_project_goal with status='completed' and completionSummary to ask the owner for his final approval (never mark critical/external launches done without owner confirmation).",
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
  }

  if (closed.length > 0) {
    publishSnapshot(room, db);
    if (project.autoPublishSiteOnMilestone) {
      // Not awaited: an upload can take a minute, and the schedules of all plugins wait for each other.
      void refreshBoardSite(room, db).catch((err) => {
        room.log.warn(`The board page could not be updated after a milestone: ${redactSensitiveText(String(err)).slice(0, 200)}`);
      });
    }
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

/** Nobody works on it although it is marked as running, so it blocks a work slot for nothing. */
function hasNoAgent(db: ExecutiveCenterDb, task: TaskItem, now: number): boolean {
  return (
    task.stage === "doing" &&
    task.ownerKind === "agent" &&
    !task.activeThreadId &&
    !isComparing(task) &&
    !startingTaskIds.has(task.id) &&
    now - Math.max(task.updatedAt, task.lastHeartbeatAt ?? 0) >= NO_AGENT_MS &&
    !db.findOpenTakeoverByTask(task.id) &&
    !db.findOpenEscalationByTask(task.id)
  );
}

/**
 * Periodic watchdog sweep:
 * 1. Recovers stale/inactive workers (respects maxAutoRevisions & pausedByOwner).
 * 2. Kicks queued Swarm tasks when slots or rate-limited providers recover.
 * 3. Runs autonomous milestone closure audits.
 */
export async function runWatchdogSweep(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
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
  const say = sayInBoardLanguage(db);
  noteLoopGuardSweep(now);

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
  let chats = await readThreadOverview(room);
  const chatsReadAt = Date.now();
  // Not awaited: ending an agent takes up to two minutes, and everything else goes on meanwhile.
  void repeatStops(room, db, chats).catch((err) => {
    if (!isDisposed()) room.log.warn(`Not everybody could be stopped: ${redactSensitiveText(String(err)).slice(0, 240)}`);
  });
  await reconcileActiveWorkersWithModelController(room, db, now, chats).catch(() => []);

  // 0c. Rotate any idle GM/Ops/seat threads whose tool fingerprint is outdated, provider is unhealthy,
  //     or a higher-priority provider has recovered / been reordered by the owner.
  const rotatedGmThreads = await rotateStaleGmThreadsIfIdle(room, db, chats);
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

  // Agents whose start got lost in a reload, also in projects the loop below skips.
  await settleLostStarts(room, db);

  const snap = db.getSnapshot();
  const recoveredTasks: string[] = [];
  const kickedTasks: string[] = [];
  const auditedMilestones: string[] = [];
  const retiredSeats: string[] = [];
  const autoResolvedReviews: string[] = [];
  const deadlockBrokenProjects: string[] = [];
  const deadlockEscalatedToHuman: string[] = [];

  // All of Cloudroom stands still while this check computes, so it lets others in between its steps.
  for (const project of snap.projects) {
    await nextTurn();
    if (isDisposed()) break;
    refreshProjectMemoryFromBoard(db, project.projectId);
    if (project.pausedByOwner) {
      if (!endBudgetPause(room, db, project.projectId, now)) continue;
      project.pausedByOwner = false;
    } else if (!project.hidden && (await stopForBudget(room, db, project.projectId, { now }))) {
      continue;
    }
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

    if (isPlanWaiting(db, project.projectId) || !snap.tasks.some((t) => t.projectId === project.projectId)) {
      planProjectWithoutPlan(room, db, project, now, isDisposed);
    }

    // 1. Stale worker recovery
    const doing = db
      .listProjectTasks(project.projectId)
      .filter((t) => t.stage === "doing" && t.ownerKind === "agent");

    for (const { id } of doing) {
      if (isDisposed()) break;
      // Earlier tasks can take minutes here, so look at this one as it is now.
      const task = db.getTask(id);
      if (!task || db.findOpenTakeoverByTask(id)) continue;
      if (isComparing(task)) {
        // In the background: its checks can take minutes, and the sweep holds up the schedules of every plugin.
        void settleTournament(room, db, task).catch((err) =>
          room.log.warn(`Comparing two agents failed for ${id}: ${redactSensitiveText(String(err)).slice(0, 240)}`),
        );
        continue;
      }
      if (hasNoAgent(db, task, now)) {
        db.updateTask(id, { stage: "backlog" }, "owner");
        db.logActivity({
          projectId: project.projectId,
          taskId: id,
          actorSeatId: task.assignedSeatId,
          kind: "watchdog_requeued",
          summary: say(
            `لم يكن أحد يعمل على هذا، فعاد ينتظر دوره: ${task.title.slice(0, 80)}`,
            `Nobody was working on this, so it waits for its turn again: ${task.title.slice(0, 80)}`,
          ),
        });
        continue;
      }
      if (task.stage !== "doing" || !task.activeThreadId) continue;
      if (!task.environmentId || !task.branchName) {
        await hydrateTaskEnvironmentFromThread(room, db, task.id, task.activeThreadId).catch(
          () => undefined,
        );
      }
      const lastSeen = task.lastHeartbeatAt ?? task.updatedAt;
      if (project.autonomyMode !== "supervised") {
        const stall = await findSilentStall(room, task.activeThreadId, lastSeen, now);
        if (stall) {
          await handleLoopGuardIntervention(room, db, task, stall, {
            onEscalateOrRetry: async (tid, reason, details) => {
              await raiseWorkerObstacle(room, db, {
                taskId: tid,
                summary: reason,
                details,
                source: "watchdog",
              });
            },
          });
          continue;
        }
      }
      if (now - lastSeen < Math.min(staleMs, MISSED_TURN_AFTER_MS)) continue;

      const worker = await checkWorker(room, db, task, now);
      if (worker === "missed") {
        recoveredTasks.push(task.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: task.id,
          actorSeatId: task.assignedSeatId,
          kind: "watchdog_recovered",
          summary: say(`أنهى الوكيل عمله ولم ينتبه أحد، ويكمل الفريق الآن: ${task.title}`, `The agent was done and nobody had noticed. The team goes on now: ${task.title}`),
        });
        continue;
      }
      if (worker === "working" || worker === "unknown") continue;
      // An open question goes on with its answer: asking it again would only use up the managers' attempts.
      if (db.findOpenEscalationByTask(task.id)) continue;
      // The normal flow gets its time after the end of a turn.
      if (worker === "ended" && now - lastSeen < staleMs) continue;
      const fresh = db.getTask(id);
      if (fresh?.stage !== "doing" || fresh.activeThreadId !== task.activeThreadId) continue;
      // The owner may have stepped in while the host answered.
      if (db.findOpenTakeoverByTask(id)) continue;

      if (
        project.autonomyMode !== "supervised" &&
        task.autoRevisionCount < repairLimit(project)
      ) {
        db.updateTask(task.id, { autoRevisionCount: task.autoRevisionCount + 1 }, "owner");
        try {
          const result = await startOrQueueTask(room, db, task.id, {
            force: true,
            respectExplicitStop: true,
            feedback:
              "Watchdog recovery: previous worker became inactive before finishing. Verify state and submit factual evidence.",
          });
          if (!isTaskAtWork(result)) {
            // It waits in the queue: nothing was recovered, and no attempt was used.
            db.updateTask(task.id, { autoRevisionCount: task.autoRevisionCount }, "owner");
            continue;
          }
          recoveredTasks.push(task.id);
          db.logActivity({
            projectId: project.projectId,
            taskId: task.id,
            actorSeatId: task.assignedSeatId,
            kind: "watchdog_recovered",
            summary: say(`توقف الوكيل عن العمل، فبدأ وكيل من جديد: ${task.title}`, `The agent had stopped working, so an agent started again: ${task.title}`),
          });
        } catch (err) {
          room.log.warn(`No new start for the silent work ${task.id}: ${redactSensitiveText(String(err)).slice(0, 260)}`);
          db.updateTask(
            task.id,
            { stage: "blocked", lastError: say("توقف الوكيل عن العمل، وتعذّر تشغيله من جديد.", "The agent stopped working and could not be started again.") },
            "owner",
          );
        }
      } else if (project.autonomyMode !== "supervised") {
        await raiseWorkerObstacle(room, db, {
          taskId: task.id,
          summary: say(
            "لم يعطِ الوكيل أي إشارة منذ مدة، ولم ينفع تشغيله من جديد.",
            "The agent gave no sign of life for a long time, and starting it again did not help.",
          ),
          source: "watchdog",
        });
      } else {
        db.updateTask(
          task.id,
          {
            stage: "blocked",
            lastError: say("توقف الوكيل عن العمل قبل أن يكمله.", "The agent stopped working before it was finished."),
          },
          "owner",
        );
        db.logActivity({
          projectId: project.projectId,
          taskId: task.id,
          actorSeatId: task.assignedSeatId,
          kind: "watchdog_blocked",
          summary: say(`توقف الوكيل عن العمل قبل أن يكمله: ${task.title}`, `The agent stopped working before it was finished: ${task.title}`),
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
        // Explicitly stopped (owner `owner_hold` or GM stop): only an explicit redispatch resumes it.
        if (isExplicitlyStoppedTask(blocked)) continue;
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
                  latestEsc?.resolutionSummary?.trim() || putOffByManager(say)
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
              stoodStill(say, blocked.title),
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

    // 2b. Tasks whose repairs did not work: one new attempt when there is news, otherwise one a day.
    if (project.autonomyMode !== "supervised") {
      kickedTasks.push(...(await retryQuarantinedTasks(room, db, project.projectId, now)));
    }

    // 3. Kick queued Swarms (and single-agent backlog tasks in autonomous modes)
    const kicked = await kickAutoSwarmQueue(room, db, project.projectId);
    kickedTasks.push(...kicked);

    await nextTurn();
    if (isDisposed()) break;

    // 4. Autonomous milestone closure audit
    const closed = await checkAndCloseCompletedMilestones(room, db, project.projectId);
    auditedMilestones.push(...closed);
    if (followFinalApproval(room, db, project.projectId, now)) publishSnapshot(room, db);

    // 5. Start the reviews that nobody started or that could not be done yet, without waiting for them,
    //    and bring the ones that wait for a GM to a decision.
    if (project.autonomyMode === "autopilot_gated" || project.autonomyMode === "full_autonomous") {
      reviewWaitingWork(room, db, project.projectId, now);

      if (project.autonomyMode === "full_autonomous") {
        await nextTurn();
        if (isDisposed()) break;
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

      await nextTurn();
      if (isDisposed()) break;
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
        // A stuck project hears about its tasks on hold from the deadlock breaker.
        if (dl.action === "none") {
          await checkGmWaitingHoldsForProject(room, db, project.projectId, "Hourly reminder", { hourly: true, now });
          await settleStandingWork(room, db, project.projectId, now);
        }
      } catch (err) {
        // After shutdown the DB is closed; this is expected, not a warning.
        if (isDisposed() || /database connection is not open/i.test(String(err))) {
          room.log.debug(
            `Autonomous deadlock breaker skipped after shutdown for ${project.projectId}: ${String(err)}`,
          );
          break;
        }
        room.log.warn(
          `Autonomous deadlock breaker failed for ${project.projectId}: ${String(err)}`,
        );
      }
    }

    // 6. Auto-retire idle dynamic GM-hired project seats (never owner-created seats)
    const idleDynamicSeats = db.findIdleAutoRetirableSeats(project.projectId, now);
    const team = idleDynamicSeats.length > 0 ? db.getSnapshot() : null;
    for (const seat of idleDynamicSeats) {
      if (team && isStillWanted(project, team.tasks, team.seats, seat)) continue;
      try {
        const retired = db.retireProjectAgent({
          seatId: seat.id,
          reason: say("أنهى كل أعماله.", "It finished all its work."),
          retiredBy: "watchdog",
        });
        retiredSeats.push(retired.id);
        sendScreenNotice(room, {
          key: null,
          kind: "team",
          projectId: project.projectId,
          projectName: project.name,
          taskId: null,
          title: say(`غادر ${isolated(retired.name)} الفريق`, `${isolated(retired.name)} left the team`),
          reason: retired.retireReason,
          createdAt: now,
        });
      } catch {
        // Active task guard prevented retirement.
      }
    }
  }

  // 6. Promote timed-out L1 -> L2 -> L3 escalations
  const escSweep = isDisposed()
    ? { escalatedToL2: [], escalatedToHuman: [] }
    : await sweepTimedOutEscalations(room, db, now);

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
  if (Date.now() - chatsReadAt > MAX_CHAT_LIST_AGE_MS) chats = await readThreadOverview(room);
  void endRestingSessions(room, db, chats).catch(() => undefined);
  // Not awaited: an AI reads the questions, up to 40 seconds each, and the agents have to be looked after meanwhile.
  void judgeOpenQuestions(room, db)
    .then(() => sendBackConfusingQuestions(room, db))
    .catch(() => undefined);
  await goOnWithDesigns(room, db).catch(() => 0);
  await goOnWithoutTestDevice(room, db).catch(() => undefined);
  await syncAllActivePendingInteractions(room, db, chats).catch(() => undefined);
  await autoResolveAutonomousInteractions(room, db).catch(() => undefined);
  await maybeCompactThreadContext(room, db, {
    threadId: db.getGmThreadId(),
    projectId: null,
    role: "gm",
    thresholdPct: 75,
    now,
    chats,
  });
  await maybeCompactThreadContext(room, db, {
    threadId: db.getExecutiveOpsThreadId(),
    projectId: null,
    role: "gm",
    thresholdPct: 75,
    now,
    chats,
  });
  const freshSnap = db.getSnapshot();
  // Also in a completed project: its last work may still be on the way into the folder.
  for (const project of freshSnap.projects) {
    if (project.pausedByOwner || project.status === "paused") continue;
    await nextTurn();
    await recoverStaleConflictResolvers(room, db, project.projectId, now).catch(() => undefined);
    startMergeTrain(room, db, project.projectId);
  }
  for (const project of freshSnap.projects) {
    if (project.pausedByOwner || project.status !== "active") continue;
    await nextTurn();
    if (project.gmThreadId) {
      await maybeCompactThreadContext(room, db, {
        threadId: project.gmThreadId,
        projectId: project.projectId,
        role: "project_gm",
        thresholdPct: project.autoCompactPct ?? 75,
        now,
        chats,
      });
      await extractAndRecordSupportThreadTokenUsage(room, db, {
        projectId: project.projectId,
        threadId: project.gmThreadId,
        modelKey: "project_gm",
        now,
        activityAt: chats?.get(project.gmThreadId)?.lastActivityAt,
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
        chats,
      });
      await extractAndRecordSupportThreadTokenUsage(room, db, {
        projectId: project.projectId,
        threadId: st.threadId,
        modelKey: "seat_agent",
        now,
        activityAt: chats?.get(st.threadId)?.lastActivityAt,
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
        chats,
      });
    }
    const qaHours = project.scheduledQaIntervalHours ?? 0;
    if (
      qaHours > 0 &&
      project.sourcePath &&
      // One project at a time: test suites of several projects together would starve the PC.
      qaInFlightByProject.size === 0 &&
      now - (project.lastScheduledQaAt ?? 0) >= qaHours * 3_600_000
    ) {
      const qaCommands =
        project.verifyCommands && project.verifyCommands.length > 0
          ? project.verifyCommands
          : detectProjectVerifyCommands(project.sourcePath);
      db.updateProjectProfile({
        projectId: project.projectId,
        lastScheduledQaAt: now,
      });
      if (qaCommands.length === 0) {
        db.logActivity({
          projectId: project.projectId,
          taskId: null,
          actorSeatId: "seat_qa",
          kind: "scheduled_qa_skipped",
          summary: say("لم يجرِ الفحص الدوري لأن هذا المشروع بلا فحوص.", "The regular check did not run, because this project has no checks."),
        });
      } else {
        qaInFlightByProject.add(project.projectId);
        const qaProjId = project.projectId;
        const qaProjName = project.name;
        const qaSourcePath = project.sourcePath;
        const qaAutonomy = project.autonomyMode;
        // Detach Scheduled QA so long npm/flutter tests never block watchdog recovery loops.
        void runChecksAfterMerges(qaProjId, qaSourcePath, qaCommands)
          .then(async (harness) => {
            if (isDisposed()) return;
            if (!harness.ran || harness.passed) {
              db.logActivity({
                projectId: qaProjId,
                taskId: null,
                actorSeatId: "seat_qa",
                kind: harness.ran ? "scheduled_qa_passed" : "scheduled_qa_inconclusive",
                summary: harness.ran
                  ? say("نجح الفحص الدوري.", "The regular check passed.")
                  : say("لم يعطِ الفحص الدوري نتيجة.", "The regular check gave no result."),
              });
              publishSnapshot(room, db);
              return;
            }
            {
              room.log.warn(`The scheduled checks of ${qaProjId} failed: ${harness.summary.slice(0, 240)}`);
              const command = isolated(redactSensitiveText(harness.failedCommand ?? qaCommands.join(", ")).slice(0, 80));
              db.logActivity({
                projectId: qaProjId,
                taskId: null,
                actorSeatId: "seat_qa",
                kind: "scheduled_qa_failed",
                summary: say(`لم ينجح الفحص الدوري: ${command}`, `The regular check did not pass: ${command}`),
              });
              if (qaAutonomy === "full_autonomous") {
                const titles = {
                  ar: `إصلاح ما وجده الفحص الدوري في ${qaProjName}`,
                  en: `Put right what the regular check of ${qaProjName} found`,
                };
                const existingFix = db
                  .getSnapshot()
                  .tasks.find(
                    (t) =>
                      t.projectId === qaProjId &&
                      t.stage !== "done" &&
                      (t.title.startsWith("[Auto QA Fix]") || Object.values(titles).includes(t.title)),
                  );
                if (!existingFix) {
                  const fixTask = db.createTask({
                    projectId: qaProjId,
                    title: say(titles.ar, titles.en),
                    targetOutcome: "Restore passing project verification checks.",
                    description: `Scheduled QA verification failed:\n${harness.summary}\n${harness.failureOutput}`.slice(0, 2_200),
                    assignedSeatId: "seat_builder",
                    ownerKind: "agent",
                    priority: 1,
                    useSwarm: false,
                    riskLevel: "low",
                  });
                  await startOrQueueTask(room, db, fixTask.id).catch(() => undefined);
                  db.logActivity({
                    projectId: qaProjId,
                    taskId: fixTask.id,
                    actorSeatId: "seat_qa",
                    kind: "scheduled_qa_fix_dispatched",
                    summary: say("أضاف الفريق هذا العمل لأن الفحص الدوري لم ينجح.", "The team added this work because the regular check did not pass."),
                  });
                }
              }
              // In full autonomy the team is already fixing it, so the owner is not interrupted.
              if (qaAutonomy !== "full_autonomous") {
                sendScreenNotice(room, {
                  key: null,
                  kind: "escalation",
                  projectId: qaProjId,
                  projectName: qaProjName,
                  taskId: null,
                  title: say(`لم ينجح الفحص الدوري: ${qaProjName}`, `The regular check did not pass: ${qaProjName}`),
                  reason: say(`الفحص الذي لم ينجح: ${command}`, `The check that did not pass: ${command}`),
                  createdAt: Date.now(),
                });
              }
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
  bringBackPutOff(room, db, now);
  sendDayMessage(room, db, now);
  // After the end of the night, so that its report is in the same message as everything else that waited.
  void sendHeldPhoneAlerts(room, db, now).catch(() => undefined);
  await tellManagersOfPutOff(room, db, now);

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
