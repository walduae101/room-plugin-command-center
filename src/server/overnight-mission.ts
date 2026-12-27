import { execFile } from "node:child_process";
import fs from "node:fs";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  DEFAULT_PHONE_PUSH_SETTINGS,
  computeProjectProgress,
  type MorningHandoverIssueItem,
  type MorningHandoverProjectSummary,
  type MorningHandoverReport,
  type OvernightMissionState,
  type OvernightProjectCheckpoint,
} from "../shared/ui-model";
import { isGenuineHumanWallText } from "./escalations";
import type { CommandCenterDb } from "./db";
import {
  healFullAutonomousProjects,
  publishSnapshot,
} from "./orchestrator";
import { sendPhonePushAlert } from "./phone-push";
import { createProjectSafetyCheckpoint } from "./project-memory";
import { keepTeamActiveAndCollaborating } from "./team-orchestrator";
import {
  detectProjectVerifyCommands,
  runProjectVerificationHarness,
} from "./verification-harness";

const MIN_WAKEUP_DELAY_MS = 30 * 60 * 1000;
const SHA40_RE = /^[0-9a-f]{40}$/i;

const lastVerificationByProject = new Map<
  string,
  { passed: boolean | null; summary: string; at: number }
>();

export function clearOvernightMissionState(): void {
  lastVerificationByProject.clear();
}

function runCmdBestEffort(
  bin: string,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const isWinCmdShim = process.platform === "win32" && /\.cmd$/i.test(bin);
      const execBin = isWinCmdShim ? "cmd.exe" : bin;
      const execArgs = isWinCmdShim ? ["/d", "/s", "/c", bin, ...args] : [...args];
      execFile(
        execBin,
        execArgs,
        {
          cwd: opts?.cwd,
          timeout: opts?.timeoutMs ?? 5000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            stdout: String(stdout ?? "").trim(),
            stderr: String(stderr ?? err?.message ?? "").trim(),
          });
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: String(err) });
    }
  });
}

function roomCliBin(): string {
  return process.platform === "win32" ? "room-cli.cmd" : "room-cli";
}

function formatStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

export async function checkHostKeepAwakeStatus(): Promise<
  "always" | "working" | "off" | "unknown"
> {
  if (process.env.VITEST) return "working";
  const res = await runCmdBestEffort(roomCliBin(), ["keep-awake", "status", "--json"], {
    timeoutMs: 4000,
  });
  if (!res.ok || !res.stdout) return "unknown";
  try {
    const parsed = JSON.parse(res.stdout) as { level?: string };
    const lvl = String(parsed.level ?? "").toLowerCase();
    if (lvl === "always" || lvl === "working" || lvl === "off") return lvl;
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function ensureHostKeepAwakeWorking(): Promise<
  "always" | "working" | "off" | "unknown"
> {
  const current = await checkHostKeepAwakeStatus();
  if (current === "always" || current === "working" || current === "unknown") {
    return current;
  }
  const res = await runCmdBestEffort(
    roomCliBin(),
    ["keep-awake", "level", "working", "--json"],
    { timeoutMs: 4000 },
  );
  return res.ok ? "working" : "off";
}

export async function enableHostAutoCompact(): Promise<boolean> {
  if (process.env.VITEST) return true;
  const res = await runCmdBestEffort(roomCliBin(), ["auto-compact", "on"], {
    timeoutMs: 4000,
  });
  return res.ok;
}

/**
 * Starts Overnight Mission Mode (Decision 1. ب direct merges + safety checkpoints,
 * Decision 2. ب full speed with no global cap or forced model downgrade):
 * - Checks host keep-awake & optionally turns on auto-compact.
 * - Saves a private `pre_overnight` Git checkpoint ref for every enrolled project.
 * - Auto-discovers & enables verification commands and 2h scheduled QA when unset.
 * - Configures Quiet Hours & pre-research on human walls, then heals and launches teams.
 */
export async function startOvernightMission(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: {
    projectIds?: string[];
    wakeUpHour?: number;
    quietHoursEnabled?: boolean;
    quietStartHour?: number;
    quietEndHour?: number;
    enableAutoCompact?: boolean;
    now?: number;
  },
): Promise<{ mission: OvernightMissionState; preflightWarnings: string[] }> {
  const now = opts?.now ?? Date.now();
  const snap = db.getSnapshot();
  const preflightWarnings: string[] = [];

  const targets =
    opts?.projectIds && opts.projectIds.length > 0
      ? snap.projects.filter(
          (p) => opts.projectIds!.includes(p.projectId) && !p.pausedByOwner && !p.hidden,
        )
      : snap.projects.filter(
          (p) =>
            p.status === "active" &&
            !p.pausedByOwner &&
            !p.hidden &&
            p.autonomyMode === "full_autonomous",
        );

  const keepAwakeStatus = await ensureHostKeepAwakeWorking();
  if (keepAwakeStatus === "off") {
    preflightWarnings.push(
      snap.locale === "ar"
        ? "تعذّر تفعيل منع النوم تلقائياً — شغّل `room-cli keep-awake level working` قبل النوم."
        : "Could not enable keep-awake automatically — run `room-cli keep-awake level working` before sleep.",
    );
  }

  let autoCompactEnabled = false;
  if (opts?.enableAutoCompact !== false) {
    autoCompactEnabled = await enableHostAutoCompact();
    if (!autoCompactEnabled) {
      preflightWarnings.push(
        snap.locale === "ar"
          ? "ضغط السياق المضيف (auto-compact) غير مؤكّد — سيواصل المراقب ضغط الخيوط يدوياً عند 75%."
          : "Host auto-compact could not be confirmed — watchdog will still compact threads at 75%.",
      );
    }
  }

  const pushPrev = db.getPhonePushSettings();
  const quietHoursEnabled = opts?.quietHoursEnabled ?? true;
  const quietStartHour = Math.max(
    0,
    Math.min(
      23,
      Math.round(
        opts?.quietStartHour ??
          pushPrev.quietStartHour ??
          DEFAULT_PHONE_PUSH_SETTINGS.quietStartHour ??
          23,
      ),
    ),
  );
  const quietEndHour = Math.max(
    0,
    Math.min(
      23,
      Math.round(
        opts?.quietEndHour ??
          pushPrev.quietEndHour ??
          DEFAULT_PHONE_PUSH_SETTINGS.quietEndHour ??
          7,
      ),
    ),
  );
  const wakeUpHour = Math.max(
    0,
    Math.min(23, Math.round(opts?.wakeUpHour ?? quietEndHour)),
  );

  db.setPhonePushSettings({
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
    onMorningHandover: true,
  });

  const checkpoints: OvernightProjectCheckpoint[] = [];
  for (const proj of targets) {
    const prog = computeProjectProgress(proj.projectId, snap.tasks, snap.subtasks);
    const cp = await createProjectSafetyCheckpoint(
      room,
      db,
      proj.projectId,
      "pre_overnight",
    ).catch(() => ({
      ok: false,
      checkpointRef: null as string | null,
      checkpointSha: null as string | null,
      dirtyCheckpointRef: null as string | null,
      dirtyFileCount: 0,
      error: "checkpoint_unavailable",
    }));

    if (!cp.ok) {
      preflightWarnings.push(
        snap.locale === "ar"
          ? `${proj.name}: تعذّر حفظ نقطة أمان Git (${cp.error ?? "غير متاح"}).`
          : `${proj.name}: Git safety checkpoint skipped (${cp.error ?? "unavailable"}).`,
      );
    }

    let verifyBootstrapped: string[] = [];
    const needsVerify =
      !proj.verifyCommands || proj.verifyCommands.length === 0;
    if (needsVerify && proj.sourcePath) {
      verifyBootstrapped = detectProjectVerifyCommands(proj.sourcePath);
    }

    db.updateProjectProfile({
      projectId: proj.projectId,
      status: "active",
      autonomyMode: "full_autonomous",
      autoAdvancePipeline: true,
      autopilotEnabled: true,
      autoResearchBeforeHuman: true,
      ...(verifyBootstrapped.length > 0
        ? { verifyCommands: verifyBootstrapped }
        : {}),
      ...(proj.scheduledQaIntervalHours === 0
        ? { scheduledQaIntervalHours: 2 }
        : {}),
    });

    checkpoints.push({
      projectId: proj.projectId,
      projectName: proj.name,
      checkpointRef: cp.checkpointRef,
      checkpointSha: cp.checkpointSha,
      dirtyCheckpointRef: cp.dirtyCheckpointRef,
      verifyCommandsBootstrapped: verifyBootstrapped,
      startedDoneCount: prog.doneTasks,
      startedTotalCount: prog.totalTasks,
    });
  }

  const mission: OvernightMissionState = {
    active: true,
    startedAt: now,
    endedAt: null,
    wakeUpHour,
    keepAwakeStatus,
    autoCompactEnabled,
    quietHoursEnabled,
    quietStartHour,
    quietEndHour,
    projectIds: targets.map((p) => p.projectId),
    checkpoints,
    providerFailovers: 0,
    autoDecomposedTasks: 0,
    morningPushSentAt: null,
  };
  db.setOvernightMission(mission);

  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "overnight_mission_started",
    summary: `Started Overnight Mission across ${targets.length} project(s) (wake ${wakeUpHour}:00, quiet ${quietStartHour}:00-${quietEndHour}:00, keep-awake=${keepAwakeStatus}).`,
  });

  // Immediately heal & awaken all enrolled teams so progress starts before the owner leaves.
  for (const proj of targets) {
    await healFullAutonomousProjects(room, db, {
      projectId: proj.projectId,
      now,
    }).catch(() => undefined);
    await keepTeamActiveAndCollaborating(room, db, proj.projectId, {
      now,
    }).catch(() => undefined);
  }

  publishSnapshot(room, db);
  return { mission, preflightWarnings };
}

/**
 * Generates (and optionally executes final verification harnesses for) the Morning Handover Report.
 */
export async function buildMorningHandoverReport(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: { runFinalVerify?: boolean; now?: number },
): Promise<MorningHandoverReport> {
  const now = opts?.now ?? Date.now();
  const snap = db.getSnapshot();
  const mission = db.getOvernightMission();
  const since = mission?.startedAt ?? now - 12 * 3600 * 1000;
  const projectIds =
    mission && mission.projectIds.length > 0
      ? mission.projectIds
      : snap.projects
          .filter((p) => p.status === "active" && p.autonomyMode === "full_autonomous")
          .map((p) => p.projectId);

  const projects: MorningHandoverProjectSummary[] = [];
  let totalCompletedOvernight = 0;
  let totalMergedOvernight = 0;
  let totalTokensToday = 0;
  let totalCreditsToday = 0;

  for (const pid of projectIds) {
    const project = snap.projects.find((p) => p.projectId === pid);
    if (!project) continue;
    const prog = computeProjectProgress(pid, snap.tasks, snap.subtasks);
    const cp = mission?.checkpoints.find((c) => c.projectId === pid) ?? null;
    const memory = db.getProjectMemory(pid);
    const checkpointSha = cp?.checkpointSha ?? memory?.checkpointSha ?? null;
    const checkpointRef = cp?.checkpointRef ?? memory?.checkpointRef ?? null;

    const projTasks = snap.tasks.filter((t) => t.projectId === pid);
    const completedOvernight = Math.max(
      0,
      cp ? prog.doneTasks - cp.startedDoneCount : projTasks.filter((t) => t.stage === "done" && t.updatedAt >= since).length,
    );
    const projActivities = snap.activity.filter(
      (a) => a.projectId === pid && a.createdAt >= since,
    );
    const mergedBranches = projActivities.filter(
      (a) => a.kind === "merge_train_merged",
    ).length;
    const rolledBackAndReopened = projActivities.filter(
      (a) => a.kind === "merge_train_reopened_for_fix" || a.kind === "merge_train_rolled_back",
    ).length;

    let verificationPassed: boolean | null =
      lastVerificationByProject.get(pid)?.passed ?? null;
    let verificationSummary =
      lastVerificationByProject.get(pid)?.summary ?? "";

    if (opts?.runFinalVerify && project.sourcePath && fs.existsSync(project.sourcePath)) {
      const cmds =
        project.verifyCommands && project.verifyCommands.length > 0
          ? project.verifyCommands
          : detectProjectVerifyCommands(project.sourcePath);
      if (cmds.length > 0) {
        const harness = await runProjectVerificationHarness(project.sourcePath, cmds).catch(
          () => null,
        );
        if (harness && harness.ran) {
          verificationPassed = harness.passed;
          verificationSummary = harness.summary.slice(0, 400);
          lastVerificationByProject.set(pid, {
            passed: verificationPassed,
            summary: verificationSummary,
            at: now,
          });
        }
      }
    }

    const quarantinedTasks: MorningHandoverIssueItem[] = [];
    const humanWalls: MorningHandoverIssueItem[] = [];
    for (const t of projTasks) {
      if (t.stage === "done") continue;
      const esc =
        snap.escalations.find((e) => e.taskId === t.id && e.level === "human") ??
        snap.escalations.find((e) => e.taskId === t.id) ??
        null;
      const hasSolutions = Boolean(
        esc && esc.researchSolutions && esc.researchSolutions.length > 0,
      );
      if (t.stage === "blocked" && t.blockedKind === "morning_quarantine") {
        quarantinedTasks.push({
          taskId: t.id,
          title: t.title,
          reason: (t.blockedReason || t.lastError || "").slice(0, 300),
          escalationId: esc?.id ?? null,
          hasSolutions,
        });
      } else if (
        (esc && esc.level === "human") ||
        (t.stage === "blocked" &&
          isGenuineHumanWallText(`${t.title}\n${t.blockedReason}\n${t.criticSummary}`))
      ) {
        humanWalls.push({
          taskId: t.id,
          title: t.title,
          reason: (
            esc?.plainSummary ||
            t.blockedReason ||
            t.criticSummary ||
            ""
          ).slice(0, 300),
          escalationId: esc?.id ?? null,
          hasSolutions,
        });
      }
    }

    const cost = snap.costSummaryByProject?.[pid];
    const tokensToday = cost?.todayTokens ?? 0;
    const estimatedCreditsToday = Number((cost?.estimatedCredits ?? 0).toFixed(4));

    totalCompletedOvernight += completedOvernight;
    totalMergedOvernight += mergedBranches;
    totalTokensToday += tokensToday;
    totalCreditsToday += estimatedCreditsToday;

    projects.push({
      projectId: pid,
      projectName: project.name,
      completedOvernight,
      totalDone: prog.doneTasks,
      totalTasks: prog.totalTasks,
      verifiedPct: prog.verifiedPct,
      mergedBranches,
      rolledBackAndReopened,
      verificationPassed,
      verificationSummary,
      checkpointSha,
      checkpointRef,
      canRollback: Boolean(
        checkpointSha &&
          SHA40_RE.test(checkpointSha) &&
          project.sourcePath &&
          fs.existsSync(project.sourcePath),
      ),
      tokensToday,
      estimatedCreditsToday,
      quarantinedTasks,
      humanWalls,
    });
  }

  const report: MorningHandoverReport = {
    generatedAt: now,
    missionStartedAt: mission?.startedAt ?? null,
    missionActive: Boolean(mission?.active),
    totalCompletedOvernight,
    totalMergedOvernight,
    totalTokensToday,
    totalCreditsToday: Number(totalCreditsToday.toFixed(4)),
    providerFailovers: mission?.providerFailovers ?? 0,
    projects,
  };
  db.setMorningHandover(report);
  return report;
}

export async function stopOvernightMission(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: { generateHandover?: boolean; now?: number },
): Promise<{
  mission: OvernightMissionState | null;
  handover: MorningHandoverReport | null;
}> {
  const now = opts?.now ?? Date.now();
  const prev = db.getOvernightMission();
  let nextMission: OvernightMissionState | null = null;
  if (prev) {
    nextMission = { ...prev, active: false, endedAt: now };
    db.setOvernightMission(nextMission);
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "overnight_mission_stopped",
      summary: "Ended Overnight Mission mode.",
    });
  }
  const handover =
    opts?.generateHandover !== false
      ? await buildMorningHandoverReport(room, db, { runFinalVerify: true, now })
      : db.getMorningHandover();
  publishSnapshot(room, db);
  return { mission: nextMission, handover };
}

/**
 * Periodic watchdog tick: generates the consolidated Morning Handover report
 * and fires ONE push notification when all enrolled AI tasks finish OR wake-up hour arrives.
 */
export async function tickOvernightMissionLifecycle(
  room: RoomPluginApi,
  db: CommandCenterDb,
  now = Date.now(),
): Promise<{ handoverTriggered: boolean; reason?: "all_done" | "wake_up_hour" }> {
  const mission = db.getOvernightMission();
  if (!mission || !mission.active || mission.morningPushSentAt) {
    return { handoverTriggered: false };
  }
  const snap = db.getSnapshot();
  const enrolledTasks = snap.tasks.filter(
    (t) => mission.projectIds.includes(t.projectId) && t.ownerKind === "agent",
  );
  const remainingRunnable = enrolledTasks.filter((t) => {
    if (t.stage === "done") return false;
    if (
      t.stage === "blocked" &&
      (t.blockedKind === "morning_quarantine" ||
        isGenuineHumanWallText(`${t.title}\n${t.blockedReason}\n${t.criticSummary}`))
    ) {
      return false;
    }
    return true;
  });

  const allDone = enrolledTasks.length > 0 && remainingRunnable.length === 0;
  const elapsedMs = mission.startedAt ? now - mission.startedAt : 0;
  const curHour = new Date(now).getHours();
  const reachedWakeHour =
    elapsedMs >= MIN_WAKEUP_DELAY_MS && curHour === mission.wakeUpHour;

  if (!allDone && !reachedWakeHour) {
    return { handoverTriggered: false };
  }

  const reason: "all_done" | "wake_up_hour" = allDone ? "all_done" : "wake_up_hour";
  const report = await buildMorningHandoverReport(room, db, {
    runFinalVerify: true,
    now,
  });
  db.setOvernightMission({
    ...mission,
    morningPushSentAt: now,
  });

  const ar = snap.locale === "ar";
  const title = ar
    ? `تقرير الصباح جاهز: أُنجزت ${report.totalCompletedOvernight} مهمة`
    : `Morning Handover ready: ${report.totalCompletedOvernight} task(s) done`;
  const text = ar
    ? `تم دمج ${report.totalMergedOvernight} فرعاً عبر ${report.projects.length} مشاريع (تحويلات تلقائية: ${report.providerFailovers}).`
    : `Merged ${report.totalMergedOvernight} branch(es) across ${report.projects.length} project(s) (failovers: ${report.providerFailovers}).`;

  room.realtime.publish("owner-attention", {
    kind: "milestone",
    projectId: null,
    projectName: ar ? "تقرير الصباح" : "Morning Handover",
    taskId: null,
    title,
    reason: text,
    createdAt: now,
  });
  await sendPhonePushAlert(room, db, {
    category: "morning_handover",
    threadId: db.getGmThreadId(),
    title,
    text,
    now,
    bypassQuietHours: true,
  }).catch(() => undefined);

  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "morning_handover_ready",
    summary: `Morning Handover generated (${reason}): ${report.totalCompletedOvernight} completed, ${report.totalMergedOvernight} merged.`,
  });
  publishSnapshot(room, db);
  return { handoverTriggered: true, reason };
}

/**
 * Safely rolls back a project's Git working tree to its saved `pre_overnight` checkpoint SHA.
 * NEVER permanently drops uncommitted edits: if dirty, saves a private stash ref first.
 */
export async function rollbackProjectToOvernightCheckpoint(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
): Promise<{
  ok: boolean;
  restoredSha: string | null;
  stashedRef: string | null;
  message: string;
}> {
  const ar = db.getLocale() === "ar";
  const project = db.getProject(projectId);
  if (!project?.sourcePath || !fs.existsSync(project.sourcePath)) {
    return {
      ok: false,
      restoredSha: null,
      stashedRef: null,
      message: ar ? "لا يوجد مجلد محلي صالح لهذا المشروع." : "No accessible local repository.",
    };
  }
  const mission = db.getOvernightMission();
  const cp = mission?.checkpoints.find((c) => c.projectId === projectId) ?? null;
  const targetSha =
    cp?.checkpointSha ?? db.getProjectMemory(projectId)?.checkpointSha ?? null;
  if (!targetSha || !SHA40_RE.test(targetSha)) {
    return {
      ok: false,
      restoredSha: null,
      stashedRef: null,
      message: ar
        ? "لا توجد نقطة أمان Git صالحة للتراجع إليها."
        : "No valid pre-overnight Git checkpoint SHA found.",
    };
  }

  const cwd = project.sourcePath;
  const inside = await runCmdBestEffort("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
  if (!inside.ok || inside.stdout !== "true") {
    return {
      ok: false,
      restoredSha: null,
      stashedRef: null,
      message: ar ? "المجلد ليس مستودع Git." : "Project directory is not a Git repo.",
    };
  }

  let stashedRef: string | null = null;
  const dirty = await runCmdBestEffort("git", ["status", "--porcelain", "-u"], { cwd });
  if (dirty.ok && dirty.stdout.length > 0) {
    const hasUntracked = dirty.stdout.split(/\r?\n/).some((line) => line.startsWith("?? "));
    if (hasUntracked) {
      const refName = `refs/command-center/pre-rollback/${formatStamp()}`;
      const stashPush = await runCmdBestEffort(
        "git",
        ["stash", "push", "-u", "-m", "command-center-pre-overnight-rollback"],
        { cwd },
      );
      if (!stashPush.ok) {
        return {
          ok: false,
          restoredSha: null,
          stashedRef: null,
          message: ar
            ? "تعذّر حفظ الملفات غير المتتبّعة قبل التراجع؛ تم إلغاء العملية لحماية ملفاتك."
            : "Could not stash untracked files safely; rollback aborted.",
        };
      }
      await runCmdBestEffort("git", ["update-ref", refName, "stash@{0}"], { cwd });
      stashedRef = refName;
    } else {
      const stash = await runCmdBestEffort(
        "git",
        ["stash", "create", "command-center-pre-overnight-rollback"],
        { cwd },
      );
      if (!stash.ok || !stash.stdout) {
        return {
          ok: false,
          restoredSha: null,
          stashedRef: null,
          message: ar
            ? "تعذّر حفظ التعديلات غير الملتزمة قبل التراجع؛ تم إلغاء العملية لحماية ملفاتك."
            : "Could not stash uncommitted edits safely; rollback aborted.",
        };
      }
      const refName = `refs/command-center/pre-rollback/${formatStamp()}`;
      const upd = await runCmdBestEffort("git", ["update-ref", refName, stash.stdout], { cwd });
      if (!upd.ok) {
        return {
          ok: false,
          restoredSha: null,
          stashedRef: null,
          message: ar
            ? "تعذّر تثبيت نسخة الاحتياط للتعديلات المحلية؛ تم إلغاء التراجع."
            : "Could not pin pre-rollback stash ref; rollback aborted.",
        };
      }
      stashedRef = refName;
    }
  }

  const reset = await runCmdBestEffort("git", ["reset", "--hard", targetSha], { cwd });
  if (!reset.ok) {
    return {
      ok: false,
      restoredSha: null,
      stashedRef,
      message: reset.stderr.slice(0, 200) || (ar ? "فشل التراجع في Git." : "Git reset failed."),
    };
  }

  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: null,
    kind: "overnight_checkpoint_rolled_back",
    summary: `Rolled back ${project.name} to checkpoint ${targetSha.slice(0, 8)}${stashedRef ? ` (stashed dirty tree to ${stashedRef})` : ""}.`,
  });
  publishSnapshot(room, db);
  return {
    ok: true,
    restoredSha: targetSha,
    stashedRef,
    message: ar
      ? `تم التراجع إلى النقطة ${targetSha.slice(0, 8)}${stashedRef ? " وحُفظت تعديلاتك المحلية في مرجع أمان." : "."}`
      : `Rolled back to ${targetSha.slice(0, 8)}${stashedRef ? ` (dirty tree saved to ${stashedRef}).` : "."}`,
  };
}
