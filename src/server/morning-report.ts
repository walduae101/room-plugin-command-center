import fs from "node:fs";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { morningHandoverReportSchema } from "../shared/model";
import {
  computeProjectProgress,
  type BoardSnapshot,
  type MorningHandoverIssueItem,
  type MorningHandoverProjectSummary,
  type MorningHandoverReport,
  type OvernightMissionState,
  type ProjectProfile,
} from "../shared/ui-model";
import { ownerQueue } from "../shared/owner-queue";
import { tasksInQuestion } from "../shared/owner-waits";
import { sayInBoardLanguage } from "./board-language";
import { lateLine } from "./day-message";
import type { ExecutiveCenterDb } from "./db";
import { fitToSchema } from "./fit-to-schema";
import { runChecksAfterMerges } from "./merge-train";
import { publishSnapshot } from "./orchestrator";
import { holdPhoneAlert } from "./phone-push";
import { sendScreenNotice } from "./screen-notice";
import { detectProjectVerifyCommands, type HarnessRunResult } from "./verification-harness";

const SHA40_RE = /^[0-9a-f]{40}$/i;

type FinalChecks = Pick<
  MorningHandoverProjectSummary,
  "checks" | "verificationPassed" | "verificationSummary"
>;

const hasFolder = (project: ProjectProfile): project is ProjectProfile & { sourcePath: string } =>
  Boolean(project.sourcePath && fs.existsSync(project.sourcePath));

function listCheckCommands(project: ProjectProfile): string[] {
  if (!hasFolder(project)) return [];
  return project.verifyCommands?.length
    ? project.verifyCommands
    : detectProjectVerifyCommands(project.sourcePath);
}

/**
 * The report of the last night, or of the last 12 hours when there was none. It only counts, so it is
 * there at once. `checks` asks for the final checks of those projects as well whose work changed since
 * their last ones. They run in the background and add their results to the stored report.
 */
export function buildMorningHandoverReport(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: { checks?: boolean; now?: number } = {},
): MorningHandoverReport {
  const now = opts.now ?? Date.now();
  const snap = db.getSnapshot();
  const mission = db.getOvernightMission();
  const night = mission?.startedAt ?? null;
  const stored = db.getMorningHandover();
  const last = stored?.missionStartedAt === night ? stored : null;
  // What is finished by day is not the work of the night.
  const isCounted = Boolean(mission?.endedAt && !mission.active && last && last.generatedAt >= mission.endedAt);

  let isNews = !last;
  const projects = snap.projects
    .filter((p) =>
      mission?.projectIds.length
        ? mission.projectIds.includes(p.projectId)
        : p.status === "active" && p.autonomyMode === "full_autonomous",
    )
    .map((project): MorningHandoverProjectSummary => {
      const before = last?.projects.find((p) => p.projectId === project.projectId);
      const summary = summarizeProject(db, snap, project, mission, night ?? now - 12 * 3_600_000, now);
      if (isCounted && before) {
        summary.completedOvernight = before.completedOvernight;
        summary.mergedBranches = before.mergedBranches;
        summary.rolledBackAndReopened = before.rolledBackAndReopened;
      }
      const hasNewWork =
        before?.completedOvernight !== summary.completedOvernight ||
        before.mergedBranches !== summary.mergedBranches ||
        before.rolledBackAndReopened !== summary.rolledBackAndReopened;
      isNews ||= hasNewWork || before.openIssueCount !== summary.openIssueCount;
      return { ...summary, ...planChecks(project, before, hasNewWork, opts.checks ?? false) };
    });

  const total = (pick: (project: MorningHandoverProjectSummary) => number) =>
    projects.reduce((sum, project) => sum + pick(project), 0);
  const report: MorningHandoverReport = fitToSchema(morningHandoverReportSchema, {
    generatedAt: now,
    readAt: isNews ? null : (last?.readAt ?? null),
    missionStartedAt: night,
    missionActive: Boolean(mission?.active),
    totalCompletedOvernight: total((p) => p.completedOvernight),
    totalMergedOvernight: total((p) => p.mergedBranches),
    totalTokensToday: total((p) => p.tokensToday),
    totalCreditsToday: Number(total((p) => p.estimatedCreditsToday).toFixed(4)),
    providerFailovers: mission?.providerFailovers ?? 0,
    projects,
  });
  db.setMorningHandover(report);
  continueMorningChecks(room, db);
  return report;
}

/** Tasks that stand still until he does something, as his page counts them. */
function tasksOnlyHeCanFree(snap: BoardSnapshot, projectId: string, now: number): Set<string> {
  return new Set(
    ownerQueue(snap, projectId, now).waiting.flatMap((matter) => {
      switch (matter.kind) {
        case "sign_in":
          return matter.signIn.taskIds;
        case "takeover":
        case "escalation":
        case "blocked":
          return [matter.taskId!];
        default:
          return [];
      }
    }),
  );
}

function summarizeProject(
  db: ExecutiveCenterDb,
  snap: BoardSnapshot,
  project: ProjectProfile,
  mission: OvernightMissionState | null,
  since: number,
  now: number,
): MorningHandoverProjectSummary {
  const pid = project.projectId;
  const prog = computeProjectProgress(pid, snap.tasks, snap.subtasks);
  const cp = mission?.checkpoints.find((c) => c.projectId === pid) ?? null;
  const memory = db.getProjectMemory(pid);
  const checkpointSha = cp?.checkpointSha ?? memory?.checkpointSha ?? null;
  const projTasks = snap.tasks.filter((t) => t.projectId === pid);
  const merges = db.countMergesSince(pid, since);

  const quarantinedTasks: MorningHandoverIssueItem[] = [];
  const humanWalls: MorningHandoverIssueItem[] = [];
  // The question about it stands on his page by itself.
  const inQuestion = tasksInQuestion(snap.decisions, snap.tasks);
  const onlyHe = tasksOnlyHeCanFree(snap, pid, now);
  for (const t of projTasks) {
    if (t.stage === "done") continue;
    const esc =
      snap.escalations.find((e) => e.taskId === t.id && e.level === "human") ??
      snap.escalations.find((e) => e.taskId === t.id) ??
      null;
    const hasSolutions = Boolean(esc?.researchSolutions?.length);
    if (t.stage === "blocked" && t.blockedKind === "morning_quarantine" && !inQuestion.has(t.id)) {
      quarantinedTasks.push({
        taskId: t.id,
        title: t.title,
        reason: (t.blockedReason || t.lastError || "").slice(0, 300),
        escalationId: esc?.id ?? null,
        hasSolutions,
      });
    } else if (onlyHe.has(t.id)) {
      humanWalls.push({
        taskId: t.id,
        title: t.title,
        reason: (esc?.plainSummary || t.blockedReason || t.criticSummary || "").slice(0, 300),
        escalationId: esc?.id ?? null,
        hasSolutions,
      });
    }
  }

  const cost = snap.costSummaryByProject?.[pid];
  /** By when it was finished, as the board lists it. The number of finished tasks can stay the same while one is opened again. */
  const until = mission?.endedAt ?? now;
  const finishedAt = projTasks.flatMap((t) => (t.stage === "done" ? [t.finishedAt ?? t.updatedAt] : []));
  return {
    projectId: pid,
    projectName: project.name,
    completedOvernight: finishedAt.filter((at) => at >= since && at <= until).length,
    totalDone: prog.doneTasks,
    totalTasks: prog.totalTasks,
    verifiedPct: prog.verifiedPct,
    mergedBranches: merges.merged,
    rolledBackAndReopened: merges.sentBack,
    verificationPassed: null,
    verificationSummary: "",
    checkpointSha,
    checkpointRef: cp?.checkpointRef ?? memory?.checkpointRef ?? null,
    canRollback: hasFolder(project) && (cp?.checkpointSha == null ? cp?.checkpointRef != null : SHA40_RE.test(cp.checkpointSha)),
    tokensToday: cost?.todayTokens ?? 0,
    estimatedCreditsToday: cost?.todayCredits ?? 0,
    quarantinedTasks,
    humanWalls,
    openIssueCount: quarantinedTasks.length + humanWalls.length,
  };
}

/** What a new report says about the final checks of a project. */
function planChecks(
  project: ProjectProfile,
  before: MorningHandoverProjectSummary | undefined,
  hasNewWork: boolean,
  wanted: boolean,
): FinalChecks {
  const without = (checks: FinalChecks["checks"]): FinalChecks => ({
    ...(checks ? { checks } : {}),
    verificationPassed: null,
    verificationSummary: "",
  });
  if (listCheckCommands(project).length === 0) return without("none");
  if (before?.checks === "waiting" || before?.checks === "running") return without(before.checks);
  const isKnown = before?.checks === "done" && !hasNewWork;
  if (wanted && !isKnown) return without("waiting");
  return isKnown
    ? {
        checks: "done",
        verificationPassed: before.verificationPassed,
        verificationSummary: before.verificationSummary,
      }
    : without(undefined);
}

let checksUnderWay: Promise<void> | null = null;

export function clearMorningReportState(): void {
  checksUnderWay = null;
}

function findNextCheck(db: ExecutiveCenterDb): { night: number | null; projectId: string } | null {
  const report = db.getMorningHandover();
  // One that "runs" while nobody runs any was cut off by a restart.
  const next = report?.projects.find((p) => p.checks === "running" || p.checks === "waiting");
  return report && next ? { night: report.missionStartedAt, projectId: next.projectId } : null;
}

/**
 * Runs the final checks that the stored report still waits for: one project at a time, so that the
 * computer stays usable, and in the background, because a test suite can take many minutes. Every look
 * of the watchdog calls this too, which continues after a restart or a merge that needed the folder.
 */
export function continueMorningChecks(room: RoomPluginApi, db: ExecutiveCenterDb): void {
  if (checksUnderWay || !findNextCheck(db)) return;
  const run = runMorningChecks(room, db)
    .catch(() => undefined)
    .finally(() => {
      if (checksUnderWay === run) checksUnderWay = null;
    });
  checksUnderWay = run;
}

async function runMorningChecks(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<void> {
  for (let next = findNextCheck(db); next; next = findNextCheck(db)) {
    const { night, projectId } = next;
    const show = (checks: FinalChecks) => {
      saveChecks(db, night, projectId, checks);
      publishSnapshot(room, db);
    };
    const project = db.getProject(projectId);
    const commands = project ? listCheckCommands(project) : [];
    if (!project?.sourcePath || commands.length === 0) {
      show({ checks: "none", verificationPassed: null, verificationSummary: "" });
      continue;
    }
    show({ checks: "running", verificationPassed: null, verificationSummary: "" });
    const result = await runChecksAfterMerges(projectId, project.sourcePath, commands).catch(() => null);
    if (result?.stopped) {
      show({ checks: "waiting", verificationPassed: null, verificationSummary: "" });
      return;
    }
    show({
      checks: "done",
      verificationPassed: result?.ran ? result.passed : null,
      verificationSummary: describeChecks(db, result),
    });
  }
}

/** Only into the report of that night, and only for this project: the owner may have asked for a new one meanwhile. */
function saveChecks(
  db: ExecutiveCenterDb,
  night: number | null,
  projectId: string,
  checks: FinalChecks,
): void {
  const report = db.getMorningHandover();
  if (!report || report.missionStartedAt !== night) return;
  db.setMorningHandover({
    ...report,
    ...(checks.verificationPassed === false ? { readAt: null } : {}),
    projects: report.projects.map((p) => (p.projectId === projectId ? { ...p, ...checks } : p)),
  });
}

function describeChecks(db: ExecutiveCenterDb, result: HarnessRunResult | null): string {
  const say = sayInBoardLanguage(db);
  const command = result?.results.at(-1)?.command.slice(0, 160) ?? "";
  if (!result || !command) return say("تعذّر تشغيل الفحوص.", "The checks could not be started.");
  if (!result.ran) return say(`لم يكتمل هذا الفحص: ${command}`, `This check did not finish: ${command}`);
  return result.passed
    ? say(`الفحوص الناجحة: ${result.results.length}`, `Checks passed: ${result.results.length}`)
    : say(`فشل هذا الفحص: ${command}`, `This check failed: ${command}`);
}

/**
 * Tells the owner once that there is a report: on the board, and on his phone, there at the latest when his quiet
 * hours end. What waits for him then is counted then.
 */
export function announceMorningReport(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  report: MorningHandoverReport,
  why: "all_done" | "wake_up_hour",
): void {
  const say = sayInBoardLanguage(db);
  const title =
    why === "wake_up_hour"
      ? say("تقرير الصباح جاهز", "The morning report is ready")
      : report.totalCompletedOvernight > 0
        ? say("أنهت فرقك عمل الليلة", "Your teams finished tonight's work")
        : say("لا يوجد عمل تستطيعه فرقك الليلة", "There is nothing your teams can do tonight");
  // His phone adds how much waits for him, so these are the three lines of an ordinary morning too.
  const text = [
    say(`المهام المنجزة: ${report.totalCompletedOvernight}.`, `Tasks done: ${report.totalCompletedOvernight}.`),
    lateLine(db, report.generatedAt),
  ]
    .filter(Boolean)
    .join("\n");
  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: null,
    kind: "morning_handover_ready",
    summary: `${title}. ${text}`,
  });
  sendScreenNotice(room, {
    key: null,
    kind: "milestone",
    projectId: null,
    projectName: say("تقرير الصباح", "Morning report"),
    taskId: null,
    title,
    reason: text,
    opens: "morning_report",
    createdAt: report.generatedAt,
  });
  holdPhoneAlert(db, {
    category: "morning_handover",
    about: { kind: "report", id: String(report.missionStartedAt) },
    // An alert opens a chat. Without the owner's own, that is the one with the manager of a project.
    threadId:
      db.getGmThreadId() ?? report.projects.map((p) => db.getProject(p.projectId)?.gmThreadId).find(Boolean) ?? null,
    title,
    text,
  });
}
