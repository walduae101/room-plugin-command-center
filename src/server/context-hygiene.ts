import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { findStopOf } from "./project-stop";
import type { ThreadOverview } from "./thread-overview";
import { formatOwnerRulesForPrompt, formatSafetyRule } from "../shared/model";

const COMPACTION_COOLDOWN_MS = 10 * 60 * 1000;
const lastCompactedAtByThread = new BoundedMap<string, number>(500);
const inFlightCompactions = new Set<string>();
/** How full a chat was when it was last looked at: that changes only when something happens in it. */
const lastMeasuredByThread = new BoundedMap<string, { activityAt: number; usedPct: number | null }>(1000);

export function resetContextCompactionCooldownForTest(): void {
  lastCompactedAtByThread.clear();
  lastMeasuredByThread.clear();
  inFlightCompactions.clear();
}

/**
 * Monitors a thread's context window utilization via `room.sdk.threads.context` and
 * triggers `room.sdk.threads.compact` automatically when utilization crosses `thresholdPct`
 * (default 75%). Only a worker gets a message with it: he goes on with his task, and his rules came
 * in the text that was just shortened. The owner reads the rooms of GMs and agents, so nothing is
 * written there; their standing instructions keep the rules. With `chats`, a chat at work (it cannot be
 * shortened now) and one where nothing has happened since the last look are not asked for.
 */
export async function maybeCompactThreadContext(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  args: {
    threadId: string | null | undefined;
    projectId: string | null;
    role: "gm" | "project_gm" | "seat_agent" | "worker";
    thresholdPct?: number;
    now?: number;
    chats?: ThreadOverview | null;
  },
): Promise<{ compacted: boolean; usedPct: number | null }> {
  const threadId = args.threadId?.trim();
  // Compacting starts the agent.
  if (!threadId || findStopOf(db, threadId)) return { compacted: false, usedPct: null };
  if (
    typeof room.sdk?.threads?.context !== "function" ||
    typeof room.sdk?.threads?.compact !== "function"
  ) {
    return { compacted: false, usedPct: null };
  }

  const now = args.now ?? Date.now();
  const prevAt = lastCompactedAtByThread.get(threadId) ?? 0;
  if (now - prevAt < COMPACTION_COOLDOWN_MS) {
    return { compacted: false, usedPct: null };
  }
  if (inFlightCompactions.has(threadId)) {
    return { compacted: false, usedPct: null };
  }
  const threshold = Math.max(50, Math.min(95, args.thresholdPct ?? 75));
  const chat = args.chats?.get(threadId);
  const activityAt = chat?.lastActivityAt ?? null;
  if (chat && chat.status !== "idle" && chat.status !== "error") return { compacted: false, usedPct: null };
  const measured = lastMeasuredByThread.get(threadId);
  if (activityAt !== null && measured?.activityAt === activityAt && (measured.usedPct ?? 0) < threshold) {
    return { compacted: false, usedPct: measured.usedPct };
  }
  inFlightCompactions.add(threadId);
  try {
    let usedPct: number | null = null;
    try {
      const res = await room.sdk.threads.context({ threadId });
      const usage = res?.usage;
      if (usage && usage.modelContextWindow > 0) {
        usedPct = Math.round((usage.usedTokens / usage.modelContextWindow) * 100);
      }
    } catch {
      return { compacted: false, usedPct: null };
    }

    if (activityAt !== null) lastMeasuredByThread.set(threadId, { activityAt, usedPct });
    if (usedPct === null || usedPct < threshold) {
      return { compacted: false, usedPct };
    }

    if (typeof room.sdk?.threads?.get === "function") {
      const threadInfo = await room.sdk.threads.get({ threadId }).catch(() => null);
      const status = typeof threadInfo?.status === "string" ? threadInfo.status : "";
      if (
        threadInfo &&
        (status === "active" ||
          status === "starting" ||
          threadInfo.archivedAt != null ||
          threadInfo.deletedAt != null)
      ) {
        return { compacted: false, usedPct };
      }
    }

    const continuation =
      args.role === "worker"
        ? [
            `[CONTEXT COMPACTED at ${usedPct}%]`,
            formatSafetyRule("ask for help with hq_worker_request_help"),
            formatOwnerRulesForPrompt(args.projectId ? db.getProjectMemory(args.projectId) : null),
            "Continue your task from the live Executive Center board state and keep all finished work.",
          ]
            .filter(Boolean)
            .join("\n\n")
        : null;

    // The session belongs to the owner while a takeover is open.
    const task = db.findTaskByThreadId(threadId);
    if (task && db.findOpenTakeoverByTask(task.id)) return { compacted: false, usedPct };

    try {
      await room.sdk.threads.compact({ threadId, ...(continuation ? { then: continuation } : {}) });
      lastCompactedAtByThread.set(threadId, now);
      db.logActivity({
        projectId: args.projectId,
        taskId: null,
        actorSeatId: args.role === "gm" ? "seat_gm" : null,
        kind: "context_compacted",
        summary: `Auto-compacted ${args.role} context at ${usedPct}% (${threadId}).`,
      });
      return { compacted: true, usedPct };
    } catch (err) {
      const msg = String(err);
      if (
        /\b409\b|already compacting|compaction queued|illegal-transition|ThreadLifecycleEventNotAppliedError|no transition for run\.started/i.test(
          msg,
        )
      ) {
        lastCompactedAtByThread.set(threadId, now);
        room.log.debug(`Context compaction deferred for ${threadId} (${msg.slice(0, 120)}); cooldown applied.`);
        return { compacted: false, usedPct };
      }
      room.log.warn(`Context compaction failed for ${threadId}: ${msg}`);
      return { compacted: false, usedPct };
    }
  } finally {
    inFlightCompactions.delete(threadId);
  }
}
