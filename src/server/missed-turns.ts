import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TaskItem } from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { lastObstacleReportAt } from "./escalations";
import { handleThreadEvent, probeTaskWorker } from "./orchestrator";
import { redactSensitiveText } from "./redaction";

/** The normal handling gets this long before the end of a turn counts as missed. */
export const MISSED_TURN_AFTER_MS = 2 * 60_000;

/** threadId -> when the handling of its last ended turn began. */
const handledAt = new BoundedMap<string, number>(500);
const inProgress = new Map<string, number>();

/** For tests. The records stay true when the plugin is reloaded, so nothing else clears them. */
export function clearMissedTurnState(): void {
  handledAt.clear();
  inProgress.clear();
}

/** Runs the handling of an ended turn and keeps a record of it, unless it fails. */
export async function trackTurnEnd(threadId: string, handle: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  inProgress.set(threadId, (inProgress.get(threadId) ?? 0) + 1);
  try {
    await handle();
    handledAt.set(threadId, startedAt);
  } finally {
    const left = (inProgress.get(threadId) ?? 1) - 1;
    if (left > 0) inProgress.set(threadId, left);
    else inProgress.delete(threadId);
  }
}

async function readTurnEnd(room: RoomPluginApi, threadId: string, failed: boolean): Promise<number | null> {
  const [last] = await room.sdk.threads.events.list({
    threadId,
    order: "desc",
    limit: "1",
    // A turn that could not even start leaves only an error.
    types: failed ? ["turn/completed", "provider/error", "system/error"] : ["turn/completed"],
  });
  return last?.createdAt ?? null;
}

async function handleMissedTurn(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
  failed: boolean,
): Promise<void> {
  // On record first: if this fails too, the slower recovery takes over instead of another try.
  handledAt.set(threadId, Date.now());
  try {
    if (failed) {
      const reason = await room.sdk.threads.output({ threadId }).catch(() => null);
      await handleThreadEvent(room, db, "failed", threadId, reason?.error ?? "The agent's chat ended with an error.");
    } else {
      await handleThreadEvent(room, db, "idle", threadId);
    }
  } catch (err) {
    room.log.warn(
      `Handling the missed turn of ${threadId} failed: ${redactSensitiveText(String(err)).slice(0, 240)}`,
    );
  }
}

/** The chats whose next end moves the task on: its agent, or those of a contest that still run. */
export function listWorkingThreadIds(task: TaskItem): string[] {
  const contest = task.tournamentState?.active ? task.tournamentState.candidates : null;
  return (contest?.filter((c) => c.status === "running").map((c) => c.threadId) ?? [task.activeThreadId]).filter(
    (id): id is string => Boolean(id),
  );
}

export type WorkerState =
  /** Its turn runs, waits to run, or its end is being handled; or the owner has just stepped into its chat. */
  | "working"
  /** Nobody had handled the end of its last turn: this happens now, in the background. */
  | "missed"
  /** The end of its last turn was handled and nothing has started since, or it hangs in its start. */
  | "ended"
  /** Its chat was archived or deleted. */
  | "gone"
  /** Cloudroom did not say. */
  | "unknown";

/**
 * Compares a running task with its agent's chat. A turn whose end nobody handled, because the plugin was
 * reloading or the handling failed, goes to the normal handling once. `settleTournament` does this for two
 * agents that work side by side.
 */
export async function checkWorker(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  now: number,
): Promise<WorkerState> {
  const threadId = task.activeThreadId;
  if (!threadId) return "gone";
  if (inProgress.has(threadId)) return "working";
  const { state, status } = await probeTaskWorker(room, db, task);
  if (state === "live" || status === "stopping") return "working";
  if (state === "unknown") return status === null ? "unknown" : "ended";
  if (status === null) return "gone";

  const failed = status !== "idle";
  let endedAt: number | null;
  try {
    endedAt = await readTurnEnd(room, threadId, failed);
  } catch {
    return "unknown";
  }
  const at = endedAt ?? task.updatedAt;
  const esc = db.findOpenEscalationByTask(task.id);
  const handled = Math.max(
    handledAt.get(threadId) ?? 0,
    esc?.workerThreadId === threadId ? lastObstacleReportAt(esc) : 0,
  );
  if (handled >= at) return "ended";
  if (now - at < MISSED_TURN_AFTER_MS || inProgress.has(threadId)) return "working";
  if (db.findOpenTakeoverByTask(task.id)) return "working";
  // In the background: a review can take minutes, and the sweep holds up the schedules of every plugin.
  void handleMissedTurn(room, db, threadId, failed).catch(() => undefined);
  return "missed";
}
