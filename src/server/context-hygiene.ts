import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CommandCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { formatProjectMemoryCompact } from "../shared/model";

const COMPACTION_COOLDOWN_MS = 10 * 60 * 1000;
const lastCompactedAtByThread = new BoundedMap<string, number>(500);
const inFlightCompactions = new Set<string>();

export function resetContextCompactionCooldownForTest(): void {
  lastCompactedAtByThread.clear();
  inFlightCompactions.clear();
}

/**
 * Monitors a thread's context window utilization via `room.sdk.threads.context` and
 * triggers `room.sdk.threads.compact` automatically when utilization crosses `thresholdPct`
 * (default 75%), re-pinning Project Memory and owner rules.
 */
export async function maybeCompactThreadContext(
  room: RoomPluginApi,
  db: CommandCenterDb,
  args: {
    threadId: string | null | undefined;
    projectId: string | null;
    role: "gm" | "project_gm" | "seat_agent" | "worker";
    thresholdPct?: number;
    now?: number;
  },
): Promise<{ compacted: boolean; usedPct: number | null }> {
  const threadId = args.threadId?.trim();
  if (!threadId) return { compacted: false, usedPct: null };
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

    const threshold = Math.max(50, Math.min(95, args.thresholdPct ?? 75));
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

    const memory = args.projectId ? db.getProjectMemory(args.projectId) : null;
    const memorySummary = formatProjectMemoryCompact(memory, 420);
    const continuation = [
      `[CONTEXT COMPACTED at ${usedPct}%] Role: ${args.role}.`,
      memorySummary,
      "Continue from the live Command Center board state and preserve all achieved work, user preferences, and pinned owner rules.",
    ]
      .filter(Boolean)
      .join(" ");

    try {
      await room.sdk.threads.compact({ threadId, then: continuation });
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
