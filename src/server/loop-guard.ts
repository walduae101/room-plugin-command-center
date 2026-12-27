import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TaskItem } from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { stopThreadTree } from "./orchestrator";
import { captureLessonFromFailure } from "./project-playbook";

export const LOOP_WINDOW_MS = 10 * 60 * 1000;
export const TASK_LOOP_WINDOW_MS = 30 * 60 * 1000;
export const SILENT_STALL_MS = 5 * 60 * 1000;

export type LoopDetection = {
  kind: "repeated_command_failure" | "file_oscillation" | "silent_stall";
  detail: string;
  target: string;
};

type ThreadLoopWindow = {
  failedCommands: Array<{ sig: string; exitCode: number; at: number }>;
  fileEdits: Array<{ path: string; at: number }>;
  lastPassingAt: number;
  lastMeaningfulEventAt: number;
  interventions: number;
  lastInterventionAt: number;
};

const windows = new BoundedMap<string, ThreadLoopWindow>(500);
const taskInterventions = new BoundedMap<string, { count: number; lastAt: number }>(500);

function getOrCreateWindow(threadId: string, now: number): ThreadLoopWindow {
  let w = windows.get(threadId);
  if (!w) {
    w = {
      failedCommands: [],
      fileEdits: [],
      lastPassingAt: 0,
      lastMeaningfulEventAt: now,
      interventions: 0,
      lastInterventionAt: 0,
    };
    windows.set(threadId, w);
  }
  return w;
}

function normalizeCommandSig(command: string): string {
  return command.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 140);
}

/**
 * Feeds a live `experimental_thread.events` record into the sliding-window Doom-Loop
 * detector. Triggers on:
 * - >= 3 identical failed commands within 10 minutes
 * - >= 4 edits to the same file within 10 minutes without a passing command
 */
export function observeThreadEventForLoopGuard(
  threadId: string,
  event: unknown,
  now = Date.now(),
): LoopDetection | null {
  if (!threadId || !event || typeof event !== "object") return null;
  const ev = event as Record<string, unknown>;
  const type = typeof ev.type === "string" ? ev.type : "";
  const w = getOrCreateWindow(threadId, now);
  const cutoff = now - LOOP_WINDOW_MS;
  w.failedCommands = w.failedCommands.filter((c) => c.at >= cutoff);
  w.fileEdits = w.fileEdits.filter((f) => f.at >= cutoff);

  const data =
    ev.data && typeof ev.data === "object"
      ? (ev.data as Record<string, unknown>)
      : ev;

  if (type === "item/completed") {
    w.lastMeaningfulEventAt = now;
    const item =
      data.item && typeof data.item === "object"
        ? (data.item as Record<string, unknown>)
        : null;
    if (!item) return null;

    if (item.type === "commandExecution" && typeof item.command === "string") {
      const exitCode =
        typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
          ? Math.round(item.exitCode)
          : item.status === "failed"
            ? 1
            : item.status === "completed"
              ? 0
              : null;
      if (exitCode === 0) {
        w.lastPassingAt = now;
        w.fileEdits = [];
        return null;
      }
      if (exitCode !== null && exitCode !== 0) {
        const sig = normalizeCommandSig(item.command);
        w.failedCommands.push({ sig, exitCode, at: now });
        const count = w.failedCommands.filter(
          (c) => c.sig === sig && c.exitCode === exitCode,
        ).length;
        if (count >= 3 && now - w.lastInterventionAt > 45_000) {
          return {
            kind: "repeated_command_failure",
            target: item.command.slice(0, 140),
            detail: `Command failed ${count} times with exit code ${exitCode}: ${item.command.slice(0, 120)}`,
          };
        }
      }
    } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch && typeof ch === "object" && typeof (ch as { path?: unknown }).path === "string") {
          const filePath = String((ch as { path: string }).path).replaceAll("\\", "/").slice(0, 260);
          w.fileEdits.push({ path: filePath, at: now });
          const count = w.fileEdits.filter(
            (e) => e.path === filePath && e.at >= w.lastPassingAt,
          ).length;
          if (count >= 4 && now - w.lastInterventionAt > 45_000) {
            return {
              kind: "file_oscillation",
              target: filePath,
              detail: `File edited ${count} times without passing verification: ${filePath}`,
            };
          }
        }
      }
    }
  } else if (type === "item/started" || type === "turn/started") {
    w.lastMeaningfulEventAt = now;
  }

  return null;
}

export function checkSilentStall(
  threadId: string,
  fallbackLastSeenAt: number,
  now = Date.now(),
  thresholdMs = SILENT_STALL_MS,
): LoopDetection | null {
  const w = windows.get(threadId);
  const lastSeen = w ? Math.max(w.lastMeaningfulEventAt, fallbackLastSeenAt) : fallbackLastSeenAt;
  if (now - lastSeen < thresholdMs) return null;
  if (w && now - w.lastInterventionAt < thresholdMs) return null;
  return {
    kind: "silent_stall",
    target: threadId,
    detail: `No meaningful tool events for ${Math.round((now - lastSeen) / 60_000)}m.`,
  };
}

export function clearLoopGuardThread(threadId: string | null | undefined): void {
  if (threadId) windows.delete(threadId);
}

export function clearLoopGuardTask(taskId: string | null | undefined): void {
  if (!taskId) return;
  const prefix = `${taskId}::`;
  for (const key of taskInterventions.keys()) {
    if (key.startsWith(prefix)) taskInterventions.delete(key);
  }
}

export function clearAllLoopGuardState(): void {
  windows.clear();
  taskInterventions.clear();
}

/**
 * Escalating intervention:
 * - Intervention 1: steer the live worker thread to break the loop with a root-cause pivot.
 * - Intervention 2+: stop the thread cleanly so the caller can retry on a promoted model tier or escalate.
 */
export async function handleLoopGuardIntervention(
  room: RoomPluginApi,
  db: CommandCenterDb,
  task: TaskItem,
  detection: LoopDetection,
  deps: {
    onEscalateOrRetry: (taskId: string, reason: string) => Promise<void>;
  },
): Promise<"steered" | "stopped"> {
  const threadId = task.activeThreadId;
  if (!threadId) return "stopped";
  const now = Date.now();
  const w = getOrCreateWindow(threadId, now);
  w.interventions += 1;
  w.lastInterventionAt = now;

  const taskKey = `${task.id}::${detection.kind}::${normalizeCommandSig(detection.target)}`;
  const prevTask = taskInterventions.get(taskKey);
  const taskCount =
    prevTask && now - prevTask.lastAt <= TASK_LOOP_WINDOW_MS
      ? prevTask.count + 1
      : 1;
  taskInterventions.set(taskKey, { count: taskCount, lastAt: now });
  const effectiveInterventions = Math.max(w.interventions, taskCount);

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "doom_loop_caught",
    summary: `Loop guard (${detection.kind}, #${effectiveInterventions}): ${detection.detail}`.slice(0, 500),
  });

  captureLessonFromFailure(db, {
    projectId: task.projectId,
    ownedPaths: task.ownedPaths ?? [],
    triggerKind: "loop_guard",
    antiPattern: detection.detail,
    fixPattern:
      detection.kind === "repeated_command_failure"
        ? "Stop retrying the same command unchanged; inspect the exact root error and fix prerequisites before re-running."
        : detection.kind === "file_oscillation"
          ? "Pause edits on this file, re-read failing test output, and verify assumptions before modifying again."
          : "Break long silent operations into smaller verified steps with progress heartbeats.",
  });

  if (effectiveInterventions === 1) {
    try {
      await room.sdk.threads.send({
        threadId,
        mode: "steer",
        input: [
          {
            type: "text",
            text: `[LOOP GUARD] ${detection.detail}\nStop repeating the same failing cycle. Summarize the root cause, pivot to a minimal alternative fix, and run one focused verification before reporting.`,
            mentions: [],
          },
        ],
      });
      return "steered";
    } catch {
      // Fall through to clean stop & escalation.
    }
  }

  await stopThreadTree(room, threadId);
  clearLoopGuardThread(threadId);
  await deps.onEscalateOrRetry(task.id, `[LOOP GUARD] ${detection.detail}`);
  return "stopped";
}
