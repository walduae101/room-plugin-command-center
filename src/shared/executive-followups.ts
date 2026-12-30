/**
 * How the Executive GM sees all projects: what runs, what waits, what is finished, and the short live
 * pulse of it that goes along with a message.
 * Strictly uses Western numerals 0-9.
 */

import {
  computeProjectProgress,
  type BoardLocale,
  type BoardSnapshot,
  type ProjectProfile,
} from "./ui-model";
import { ownerQueue, type OwnerQueueKind } from "./owner-queue";

export type ExecutiveProjectBucketEntry = {
  project: ProjectProfile;
  verifiedPct: number;
  activePct: number;
  doneTasks: number;
  totalTasks: number;
  doingTasks: number;
  reviewTasks: number;
  blockedTasks: number;
  openDecisions: number;
  openEscalations: number;
  hasGoal: boolean;
  /** Whole days since the last real work, or null when there was none yet. */
  idleDays: number | null;
};

export type ExecutivePortfolioSummary = {
  totalProjects: number;
  activeProjects: ExecutiveProjectBucketEntry[];
  needsYouProjects: ExecutiveProjectBucketEntry[];
  completedProjects: ExecutiveProjectBucketEntry[];
  noGoalProjects: ExecutiveProjectBucketEntry[];
  inactiveProjects: ExecutiveProjectBucketEntry[];
  dormantProjects: ExecutiveProjectBucketEntry[];
  /** Everything that waits for the owner, as his first page counts it. */
  totalWaiting: number;
  totalDoingTasks: number;
  totalBlockedTasks: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function buildExecutivePortfolioSummary(
  snapshot: BoardSnapshot,
  projectActivityById?: ReadonlyMap<string, number>,
  now = Date.now(),
): ExecutivePortfolioSummary {
  const visible = snapshot.projects.filter((p) => !p.hidden);
  const activeProjects: ExecutiveProjectBucketEntry[] = [];
  const needsYouProjects: ExecutiveProjectBucketEntry[] = [];
  const completedProjects: ExecutiveProjectBucketEntry[] = [];
  const noGoalProjects: ExecutiveProjectBucketEntry[] = [];
  const inactiveProjects: ExecutiveProjectBucketEntry[] = [];
  const dormantProjects: ExecutiveProjectBucketEntry[] = [];
  const { waiting } = ownerQueue(snapshot, null, now);

  let totalDoingTasks = 0;
  let totalBlockedTasks = 0;

  for (const project of visible) {
    const roll = computeProjectProgress(project.projectId, snapshot.tasks, snapshot.subtasks);
    const pTasks = snapshot.tasks.filter((t) => t.projectId === project.projectId);
    const doingTasks = pTasks.filter((t) => t.stage === "doing").length;
    const his = waiting.filter((matter) => matter.projectId === project.projectId);
    const countHis = (kind: OwnerQueueKind) => his.filter((matter) => matter.kind === kind).length;
    const hasGoal = Boolean(project.ultimateGoal && project.ultimateGoal.trim());
    const lastTs = Math.max(
      project.lastActivityAt ?? 0,
      projectActivityById?.get(project.projectId) ?? 0,
    );
    const idleDays = lastTs > 0 ? Math.max(0, Math.floor((now - lastTs) / DAY_MS)) : null;

    const entry: ExecutiveProjectBucketEntry = {
      project,
      verifiedPct: roll.verifiedPct,
      activePct: roll.activePct,
      doneTasks: roll.doneTasks,
      totalTasks: roll.totalTasks,
      doingTasks,
      reviewTasks: roll.reviewTasks,
      blockedTasks: roll.blockedTasks,
      openDecisions: countHis("decision"),
      openEscalations: countHis("escalation"),
      hasGoal,
      idleDays,
    };

    totalDoingTasks += doingTasks;
    totalBlockedTasks += roll.blockedTasks;

    if (his.length > 0) {
      needsYouProjects.push(entry);
    }

    if (roll.totalTasks > 0 && roll.doneTasks === roll.totalTasks) {
      completedProjects.push(entry);
    } else if (!hasGoal && roll.totalTasks === 0) {
      noGoalProjects.push(entry);
      dormantProjects.push(entry);
    } else if (
      doingTasks > 0 ||
      roll.reviewTasks > 0 ||
      (!project.pausedByOwner && roll.totalTasks > 0 && roll.doneTasks < roll.totalTasks && (idleDays ?? 0) <= 1)
    ) {
      activeProjects.push(entry);
    } else {
      inactiveProjects.push(entry);
      dormantProjects.push(entry);
    }
  }

  activeProjects.sort((a, b) => b.doingTasks - a.doingTasks || b.verifiedPct - a.verifiedPct);
  const longestIdleFirst = (a: ExecutiveProjectBucketEntry, b: ExecutiveProjectBucketEntry) => {
    const [idleA, idleB] = [a.idleDays ?? Infinity, b.idleDays ?? Infinity];
    return idleA === idleB ? a.project.name.localeCompare(b.project.name) : idleB - idleA;
  };
  noGoalProjects.sort(longestIdleFirst);
  inactiveProjects.sort(longestIdleFirst);
  dormantProjects.sort(longestIdleFirst);

  return {
    totalProjects: visible.length,
    activeProjects,
    needsYouProjects,
    completedProjects,
    noGoalProjects,
    inactiveProjects,
    dormantProjects,
    totalWaiting: waiting.length,
    totalDoingTasks,
    totalBlockedTasks,
  };
}

/**
 * Compact factual portfolio pulse appended server-side when sending Executive GM
 * follow-ups so the agent always reasons against live progress across ALL projects.
 */
export function formatLivePortfolioPulseForPrompt(
  snapshot: BoardSnapshot,
  locale: BoardLocale,
): string {
  const s = buildExecutivePortfolioSummary(snapshot);
  const lines: string[] = [
    locale === "ar"
      ? `[نبض المحفظة الحيّ: المشاريع ${s.totalProjects} | نشط ${s.activeProjects.length} | مكتمل ${s.completedProjects.length} | بلا هدف ${s.noGoalProjects.length} | خامل ${s.inactiveProjects.length} | ينتظر المالك ${s.totalWaiting}]`
      : `[Live Portfolio Pulse: projects ${s.totalProjects} | active ${s.activeProjects.length} | done ${s.completedProjects.length} | no goal ${s.noGoalProjects.length} | inactive ${s.inactiveProjects.length} | waiting for the owner ${s.totalWaiting}]`,
  ];
  const cleanName = (raw: string) => raw.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  if (s.activeProjects.length > 0) {
    lines.push(
      `Active: ${s.activeProjects.slice(0, 6).map((e) => `${cleanName(e.project.name)} ${e.verifiedPct}% (${e.doneTasks}/${e.totalTasks}, doing=${e.doingTasks}, blk=${e.blockedTasks})`).join(" | ")}`,
    );
  }
  if (s.completedProjects.length > 0) {
    lines.push(`Completed 100%: ${s.completedProjects.map((e) => cleanName(e.project.name)).join(", ")}`);
  }
  if (s.noGoalProjects.length > 0) {
    lines.push(`No goal yet: ${s.noGoalProjects.map((e) => cleanName(e.project.name)).join(", ")}`);
  }
  if (s.inactiveProjects.length > 0) {
    lines.push(
      `Paused/Dormant: ${s.inactiveProjects.map((e) => `${cleanName(e.project.name)}(${e.verifiedPct}%)`).join(", ")}`,
    );
  }
  const joined = lines.join("\n");
  return joined.length > 900 ? `${joined.slice(0, 897)}...` : joined;
}
