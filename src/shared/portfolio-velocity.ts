import type { BoardSnapshot, TaskItem } from "./ui-model";

export type DailyVelocityBucket = {
  dateKey: string;
  label: string;
  completedCount: number;
};

export type MorningVisualWin = {
  taskId: string;
  projectId: string;
  projectName: string;
  title: string;
  imagePath: string;
  completedAt: number;
};

export type PortfolioVelocitySummary = {
  buckets: DailyVelocityBucket[];
  maxBucketCount: number;
  doneLast24h: number;
  doneLast7d: number;
  autoApprovedCount: number;
  totalApprovedCount: number;
  autoApprovalPct: number;
  activeSwarmsCount: number;
  trendPct: number | null;
  visualWins: MorningVisualWin[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Computes pure, zero-zod portfolio momentum metrics for the Velocity Sparkline
 * and Morning Storyboard across visible projects. All numbers stay Western 0-9.
 */
export function computePortfolioVelocity(
  snapshot: BoardSnapshot,
  now = Date.now(),
): PortfolioVelocitySummary {
  const visibleProjects = snapshot.projects.filter((p) => !p.hidden);
  const projectMap = new Map(visibleProjects.map((p) => [p.projectId, p.name]));

  const buckets: DailyVelocityBucket[] = [];
  const bucketIdxByKey = new Map<string, number>();
  for (let i = 6; i >= 0; i -= 1) {
    const ts = now - i * DAY_MS;
    const key = utcDayKey(ts);
    const label = key.slice(5); // MM-DD (Western digits)
    bucketIdxByKey.set(key, buckets.length);
    buckets.push({ dateKey: key, label, completedCount: 0 });
  }

  let doneLast24h = 0;
  let doneLast7d = 0;
  let donePrev3d = 0;
  let doneRecent3d = 0;
  let autoApprovedCount = 0;
  let totalApprovedCount = 0;
  let activeSwarmsCount = 0;

  const doneTasksWithTime: TaskItem[] = [];

  for (const task of snapshot.tasks) {
    if (!projectMap.has(task.projectId)) continue;
    if (task.stage === "doing" && task.ownerKind === "agent") {
      activeSwarmsCount += 1;
    }
    if (task.stage === "done") {
      totalApprovedCount += 1;
      if (
        task.approvalSource === "gm_project" ||
        task.approvalSource === "gm_executive"
      ) {
        autoApprovedCount += 1;
      }
      const ts = task.updatedAt || task.createdAt || 0;
      doneTasksWithTime.push(task);
      const age = now - ts;
      if (age >= 0 && age <= DAY_MS) doneLast24h += 1;
      if (age >= 0 && age <= 7 * DAY_MS) doneLast7d += 1;
      if (age >= 0 && age <= 3 * DAY_MS) doneRecent3d += 1;
      else if (age > 3 * DAY_MS && age <= 6 * DAY_MS) donePrev3d += 1;

      const bIdx = bucketIdxByKey.get(utcDayKey(ts));
      if (bIdx !== undefined) {
        buckets[bIdx]!.completedCount += 1;
      }
    }
  }

  const maxBucketCount = Math.max(
    1,
    ...buckets.map((b) => b.completedCount),
  );
  const autoApprovalPct =
    totalApprovedCount > 0
      ? Math.round((autoApprovedCount / totalApprovedCount) * 100)
      : 0;
  const trendPct =
    donePrev3d > 0
      ? Math.round(((doneRecent3d - donePrev3d) / donePrev3d) * 100)
      : doneRecent3d > 0
        ? 100
        : null;

  // Pick top 3 most recently completed tasks that have an image evidence attachment.
  const latestImageByTask = new Map<string, string>();
  const orderedEvidence = [...snapshot.evidence].sort(
    (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  );
  for (const ev of orderedEvidence) {
    if (latestImageByTask.has(ev.taskId)) continue;
    for (const att of ev.attachments ?? []) {
      if (att.kind === "image" && att.path) {
        latestImageByTask.set(ev.taskId, att.path);
        break;
      }
    }
  }

  const visualWins: MorningVisualWin[] = [];
  doneTasksWithTime.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const t of doneTasksWithTime) {
    const imgPath = latestImageByTask.get(t.id);
    if (!imgPath) continue;
    visualWins.push({
      taskId: t.id,
      projectId: t.projectId,
      projectName: projectMap.get(t.projectId) ?? t.projectId,
      title: t.title,
      imagePath: imgPath,
      completedAt: t.updatedAt ?? t.createdAt ?? now,
    });
    if (visualWins.length >= 3) break;
  }

  return {
    buckets,
    maxBucketCount,
    doneLast24h,
    doneLast7d,
    autoApprovedCount,
    totalApprovedCount,
    autoApprovalPct,
    activeSwarmsCount,
    trendPct,
    visualWins,
  };
}
