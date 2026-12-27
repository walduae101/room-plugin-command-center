import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CommandCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { sendPhonePushAlert } from "./phone-push";

const softAlertedDays = new BoundedMap<string, string>(500);
const supportUsageScannedAt = new BoundedMap<string, number>(500);
const SUPPORT_USAGE_SCAN_COOLDOWN_MS = 5 * 60 * 1000;

export function clearCostGovernorState(): void {
  softAlertedDays.clear();
  supportUsageScannedAt.clear();
}

function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Records cumulative thread token usage in SQLite and enforces per-project daily
 * budget soft alerts (default 80%) and optional hard auto-pause (100%).
 */
export async function recordThreadUsageAndCheckBudget(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    projectId: string;
    taskId?: string | null;
    threadId: string;
    modelKey?: string;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    totalTokens: number;
    now?: number;
  },
  deps?: {
    onHardPause?: (projectId: string) => Promise<void>;
  },
): Promise<{ softAlerted: boolean; hardPaused: boolean; budgetUsedPct: number | null }> {
  const now = input.now ?? Date.now();
  db.upsertThreadTokenUsage({
    ...input,
    updatedAt: now,
  });

  const project = db.getProject(input.projectId);
  const policy = project?.budgetPolicy;
  if (!project || !policy?.dailyTokenLimit || policy.dailyTokenLimit <= 0) {
    return { softAlerted: false, hardPaused: false, budgetUsedPct: null };
  }

  const summary = db.getCostSummary(project.projectId, now);
  const pct = summary.budgetUsedPct ?? 0;
  const ar = db.getLocale() === "ar";
  let softAlerted = false;
  let hardPaused = false;

  if (pct >= 100 && policy.hardPauseOnCap && !project.pausedByOwner) {
    db.updateProjectProfile({
      projectId: project.projectId,
      pausedByOwner: true,
    });
    if (deps?.onHardPause) {
      await deps.onHardPause(project.projectId).catch(() => undefined);
    }
    db.logActivity({
      projectId: project.projectId,
      taskId: input.taskId ?? null,
      actorSeatId: null,
      kind: "budget_cap_reached",
      summary: `Daily token cap reached (${summary.todayTokens}/${policy.dailyTokenLimit}, ${pct}%) — project paused automatically.`,
    });
    room.realtime.publish("owner-attention", {
      kind: "escalation",
      projectId: project.projectId,
      projectName: project.name,
      taskId: input.taskId ?? null,
      title: ar
        ? `تم بلوغ سقف الميزانية (${pct}%) وإيقاف المشروع تلقائياً`
        : `Daily budget cap reached (${pct}%) — project paused`,
      reason: ar
        ? `الاستهلاك اليومي: ${summary.todayTokens} / ${policy.dailyTokenLimit} رمز`
        : `Today: ${summary.todayTokens} / ${policy.dailyTokenLimit} tokens`,
      createdAt: now,
    });
    await sendPhonePushAlert(room, db, {
      category: "escalation",
      threadId: input.threadId,
      title: ar
        ? `توقف ${project.name}: بلغ سقف الميزانية (${pct}%)`
        : `${project.name} paused at ${pct}% budget`,
      text: `${summary.todayTokens} / ${policy.dailyTokenLimit} tokens`,
      now,
    });
    hardPaused = true;
  } else if (pct >= policy.softAlertPct) {
    const dayKey = utcDayKey(now);
    const alertKey = `${project.projectId}:${dayKey}`;
    if (!softAlertedDays.has(alertKey)) {
      softAlertedDays.set(alertKey, dayKey);
      softAlerted = true;
      room.realtime.publish("owner-attention", {
        kind: "escalation",
        projectId: project.projectId,
        projectName: project.name,
        taskId: input.taskId ?? null,
        title: ar
          ? `تنبيه ميزانية: ${pct}% من الحد اليومي`
          : `Budget alert: ${pct}% of daily limit`,
        reason: ar
          ? `الاستهلاك اليومي: ${summary.todayTokens} / ${policy.dailyTokenLimit} رمز`
          : `Today: ${summary.todayTokens} / ${policy.dailyTokenLimit} tokens`,
        createdAt: now,
      });
      await sendPhonePushAlert(room, db, {
        category: "escalation",
        threadId: input.threadId,
        title: ar
          ? `تنبيه ميزانية ${project.name} (${pct}%)`
          : `${project.name} budget alert (${pct}%)`,
        text: `${summary.todayTokens} / ${policy.dailyTokenLimit} tokens`,
        now,
      });
    }
  }

  return { softAlerted, hardPaused, budgetUsedPct: pct };
}

/**
 * Extracts the latest `thread/tokenUsage/updated` event from a thread log and records it.
 */
export async function extractAndRecordThreadTokenUsage(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  threadId: string,
  deps?: {
    modelKey?: string;
    onHardPause?: (projectId: string) => Promise<void>;
  },
): Promise<boolean> {
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return false;
  }
  const task = db.getTask(taskId);
  if (!task) return false;
  try {
    const rows = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "10",
      types: ["thread/tokenUsage/updated"],
    });
    const list = Array.isArray(rows) ? rows : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const data = ((raw as { data?: unknown }).data ?? raw) as Record<string, unknown>;
      const usage = (data.tokenUsage ?? data) as Record<string, unknown>;
      const total = (usage.total ?? usage) as Record<string, unknown>;
      const totalTokens = Number(total.totalTokens ?? 0);
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        await recordThreadUsageAndCheckBudget(
          room,
          db,
          {
            projectId: task.projectId,
            taskId: task.id,
            threadId,
            modelKey: deps?.modelKey ?? "auto",
            inputTokens: Number(total.inputTokens ?? 0),
            outputTokens: Number(total.outputTokens ?? 0),
            reasoningTokens: Number(total.reasoningOutputTokens ?? 0),
            cachedTokens: Number(total.cachedInputTokens ?? 0),
            totalTokens,
          },
          { onHardPause: deps?.onHardPause },
        );
        return true;
      }
    }
  } catch {
    // Non-fatal in minimal test doubles.
  }
  return false;
}

/**
 * Tracks cumulative token usage on Project GM and persistent seat threads (rate-limited to 5m/thread)
 * so overnight cost visibility covers coordination overhead as well as worker threads.
 */
export async function extractAndRecordSupportThreadTokenUsage(
  room: RoomPluginApi,
  db: CommandCenterDb,
  args: {
    projectId: string;
    threadId: string | null | undefined;
    modelKey?: string;
    now?: number;
    onHardPause?: (projectId: string) => Promise<void>;
  },
): Promise<boolean> {
  const threadId = args.threadId?.trim();
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return false;
  }
  const now = args.now ?? Date.now();
  const prev = supportUsageScannedAt.get(threadId) ?? 0;
  if (now - prev < SUPPORT_USAGE_SCAN_COOLDOWN_MS) return false;
  supportUsageScannedAt.set(threadId, now);
  try {
    const rows = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "6",
      types: ["thread/tokenUsage/updated"],
    });
    const list = Array.isArray(rows) ? rows : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const data = ((raw as { data?: unknown }).data ?? raw) as Record<string, unknown>;
      const usage = (data.tokenUsage ?? data) as Record<string, unknown>;
      const total = (usage.total ?? usage) as Record<string, unknown>;
      const totalTokens = Number(total.totalTokens ?? 0);
      if (Number.isFinite(totalTokens) && totalTokens > 0) {
        await recordThreadUsageAndCheckBudget(
          room,
          db,
          {
            projectId: args.projectId,
            taskId: null,
            threadId,
            modelKey: args.modelKey ?? "support_thread",
            inputTokens: Number(total.inputTokens ?? 0),
            outputTokens: Number(total.outputTokens ?? 0),
            reasoningTokens: Number(total.reasoningOutputTokens ?? 0),
            cachedTokens: Number(total.cachedInputTokens ?? 0),
            totalTokens,
            now,
          },
          { onHardPause: args.onHardPause },
        );
        return true;
      }
    }
  } catch {
    // Non-fatal.
  }
  return false;
}
