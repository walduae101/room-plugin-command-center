import { createHash } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TaskItem } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { stopThreadTree } from "./orchestrator";
import { captureLessonFromFailure } from "./project-playbook";
import { redactSensitiveText } from "./redaction";

export const LOOP_WINDOW_MS = 10 * 60 * 1000;
export const TASK_LOOP_WINDOW_MS = 30 * 60 * 1000;
export const SILENT_STALL_MS = 5 * 60 * 1000;
/** A step that is still running is no stall for this long: builds and downloads are quiet. */
export const RUNNING_STEP_MS = 30 * 60 * 1000;
/** A check that waits between two looks fails until the result is there; this long is normal. */
const WAITING_LOOP_MS = 25 * 60 * 1000;
/** Time a worker gets to react to a warning before the next one. */
const WARNING_GAP_MS = 45_000;
/** A worker that got ahead after a warning is warned again, but the third time it is stopped. */
const MAX_REPETITIONS = 3;

export type LoopDetection = {
  kind: "repeated_command_failure" | "file_oscillation" | "silent_stall";
  detail: string;
  /** What repeats: the whole command, the file or the thread. Warnings add up only for the same one. */
  target: string;
  /** When the worker last did something else. */
  progressAt?: number;
};

type ThreadLoopWindow = {
  failures: Array<{ command: string; label: string; exitCode: number; at: number }>;
  /** `change` is null when the host does not say what was edited. */
  edits: Array<{ path: string; change: string | null; at: number }>;
  lastPassAt: number;
  lastEditAt: number;
  lastEventAt: number;
  /** Failures and edits up to this moment were part of the last warning. */
  warnedAt: number;
};

const windows = new BoundedMap<string, ThreadLoopWindow>(500);
const warnings = new BoundedMap<string, { count: number; delivered: boolean; lastAt: number }>(500);
/** Silence counts from here: while the computer slept or the plugin was away nobody could hear anything. */
let listeningSince = Date.now();
let lastSweepAt = 0;

export function noteLoopGuardSweep(now: number): void {
  if (now - lastSweepAt > 3 * 60_000) listeningSince = now;
  lastSweepAt = now;
}

function getOrCreateWindow(threadId: string): ThreadLoopWindow {
  let w = windows.get(threadId);
  if (!w) {
    w = { failures: [], edits: [], lastPassAt: 0, lastEditAt: 0, lastEventAt: 0, warnedAt: 0 };
    windows.set(threadId, w);
  }
  return w;
}

function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** On Windows every command starts with the same long PowerShell call; only what it runs tells them apart. */
function commandInsideShell(command: string): string {
  const inner =
    /^\s*(?:"(?:[^"]*[\\/])?|(?:[^\s"]*[\\/])?)(?:powershell|pwsh|cmd|bash|zsh|sh)(?:\.exe)?"?\s+(?:(?:-\S+|\/[a-z])\s+(?:[^-/\s]\S*\s+)?)*?(?:-command|-l?c|\/c)\s+([\s\S]+)$/i.exec(
      command,
    )?.[1] ?? command;
  const text = inner.replace(/\s+/g, " ").trim();
  return /^(["'])(.*)\1$/.exec(text)?.[2] ?? text;
}

const WAITS_RE = /(?:^|[\s;&|("'])(?:sleep|start-sleep|wait-process|wait-job|timeout(?:\.exe)?\s+\/t)\s/i;
const PROSE_FILE_RE = /\.(?:md|mdx|txt)$/i;

function eventItem(event: Record<string, unknown>): Record<string, unknown> | null {
  const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : event;
  return data.item && typeof data.item === "object" ? (data.item as Record<string, unknown>) : null;
}

/** The command an item ran. Claude Code reports its PowerShell tool as a plain tool call. */
function commandOf(item: Record<string, unknown>): string | null {
  const command =
    item.type === "commandExecution"
      ? item.command
      : item.type === "toolCall" && item.tool === "PowerShell"
        ? (item.arguments as { command?: unknown } | null | undefined)?.command
        : null;
  return typeof command === "string" ? commandInsideShell(command) : null;
}

function exitCodeOf(item: Record<string, unknown>): number | null {
  if (typeof item.exitCode === "number" && Number.isFinite(item.exitCode)) return Math.round(item.exitCode);
  return item.status === "failed" ? 1 : item.status === "completed" ? 0 : null;
}

function recordItem(w: ThreadLoopWindow, item: Record<string, unknown>, at: number): void {
  // A message to the worker is no activity of the worker.
  if (item.type !== "userMessage") w.lastEventAt = Math.max(w.lastEventAt, at);
  const text = commandOf(item);
  if (text !== null) {
    const clean = redactSensitiveText(text);
    const command = clean.toLowerCase();
    const exitCode = exitCodeOf(item);
    if (exitCode === 0) {
      w.lastPassAt = at;
      w.edits = [];
      w.failures = w.failures.filter((f) => f.command !== command);
    } else if (exitCode !== null && at > w.warnedAt) {
      w.failures.push({ command, label: clean.slice(0, 120), exitCode, at });
    }
  } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
    if (item.status !== "failed") w.lastEditAt = at;
    if (at <= w.warnedAt) return;
    for (const change of item.changes as Array<{ path?: unknown; diff?: unknown } | null>) {
      if (typeof change?.path !== "string") continue;
      const path = change.path.replaceAll("\\", "/").slice(0, 260);
      // A plan or a note has no check to pass, it just grows.
      if (PROSE_FILE_RE.test(path)) continue;
      w.edits.push({ path, change: typeof change.diff === "string" ? hashOf(change.diff) : null, at });
    }
  }
}

function findLoop(w: ThreadLoopWindow, now: number): LoopDetection | null {
  w.failures = w.failures.filter((f) => f.at >= now - TASK_LOOP_WINDOW_MS).slice(-200);
  w.edits = w.edits.filter((e) => e.at >= now - LOOP_WINDOW_MS).slice(-400);
  if (now - w.warnedAt <= WARNING_GAP_MS) return null;

  const seen = new Set<string>();
  for (const last of [...w.failures].reverse()) {
    const key = `${last.exitCode} ${last.command}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const same = w.failures.filter((f) => f.command === last.command && f.exitCode === last.exitCode);
    const withoutEdit = same.filter((f) => f.at >= now - LOOP_WINDOW_MS && f.at > w.lastEditAt);
    const loops = WAITS_RE.test(last.command)
      ? now - same[0]!.at >= WAITING_LOOP_MS
      : withoutEdit.length >= 3 || same.length >= 6;
    if (!loops) continue;
    return {
      kind: "repeated_command_failure",
      target: last.command,
      detail: `Command failed ${same.length} times with exit code ${last.exitCode}: ${last.label}`,
      progressAt: Math.max(w.lastEditAt, w.lastPassAt),
    };
  }

  for (const path of new Set(w.edits.map((e) => e.path))) {
    const edits = w.edits.filter((e) => e.path === path);
    const different = new Set(edits.map((e) => e.change)).size;
    if (edits.length < 4 || different * 2 > edits.length) continue;
    return {
      kind: "file_oscillation",
      target: path,
      detail: `The same changes were made to one file ${edits.length} times without a passing check: ${path}`,
      // Without the content of the edits nobody can say that they are the same.
      progressAt: edits.some((e) => e.change === null) ? now : w.lastPassAt,
    };
  }
  return null;
}

/**
 * Feeds one stored thread event (`item/completed`) into the detector, with the time the host gave it, and
 * says whether the thread is in a loop now:
 * - the same command failed 3 times within 10 minutes with no file changed in between, or 6 times within 30
 * - the same edits went back and forth in one file 4 times within 10 minutes without a passing command
 */
export function observeThreadEventForLoopGuard(
  threadId: string,
  event: unknown,
  at = Date.now(),
): LoopDetection | null {
  if (!threadId || !event || typeof event !== "object") return null;
  const ev = event as Record<string, unknown>;
  const item = ev.type === "item/completed" ? eventItem(ev) : null;
  if (!item) return null;
  const w = getOrCreateWindow(threadId);
  recordItem(w, item, at);
  return findLoop(w, at);
}

/**
 * A worker that said nothing for 5 minutes may hang, or a build may simply be running: the host knows. A step
 * without a result is given 30 minutes. Without an answer from the host nothing is assumed.
 */
export async function findSilentStall(
  room: RoomPluginApi,
  threadId: string,
  lastSeenAt: number,
  now = Date.now(),
): Promise<LoopDetection | null> {
  const w = windows.get(threadId);
  const heardAt = Math.max(lastSeenAt, listeningSince, w?.lastEventAt ?? 0, w?.warnedAt ?? 0);
  if (now - heardAt < SILENT_STALL_MS) return null;
  if (typeof room.sdk?.threads?.events?.list !== "function") return null;
  try {
    const thread = await room.sdk.threads.get({ threadId });
    if (thread?.status !== "active") return null;
    const rows = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "50",
      types: ["item/started", "item/completed"],
    });
    const newestAt = rows[0]?.createdAt ?? 0;
    if (now - newestAt < SILENT_STALL_MS) return null;

    const finished = new Set<unknown>();
    let running: { label: string; at: number } | null = null;
    for (const row of rows) {
      const item = eventItem(row as unknown as Record<string, unknown>);
      if (!item) continue;
      if (row.type === "item/completed") {
        finished.add(item.id);
      } else if (!finished.has(item.id)) {
        const label = commandOf(item) ?? String(item.type);
        running = { label: redactSensitiveText(label).slice(0, 120), at: row.createdAt };
        break;
      }
    }
    const inBackground =
      (thread.activeBackgroundCommandCount ?? 0) +
      thread.activeBackgroundAgentCount +
      (thread.activeWorkflowCount ?? 0);
    const runningSince = running?.at ?? (inBackground > 0 ? newestAt : null);
    if (runningSince !== null && now - Math.max(runningSince, listeningSince) < RUNNING_STEP_MS) return null;

    const lastOwnEvent = rows.find(
      (row) => eventItem(row as unknown as Record<string, unknown>)?.type !== "userMessage",
    );
    return {
      kind: "silent_stall",
      target: threadId,
      detail: running
        ? `The same step has been running for ${Math.round((now - running.at) / 60_000)}m without a result: ${running.label}`
        : `No meaningful tool events for ${Math.round((now - Math.max(newestAt, lastSeenAt)) / 60_000)}m.`,
      progressAt: lastOwnEvent?.createdAt ?? 0,
    };
  } catch {
    return null;
  }
}

export function clearLoopGuardThread(threadId: string | null | undefined): void {
  if (threadId) windows.delete(threadId);
}

export function clearAllLoopGuardState(): void {
  windows.clear();
  warnings.clear();
  listeningSince = Date.now();
  lastSweepAt = 0;
}

const WARNING_ADVICE: Record<LoopDetection["kind"], string> = {
  repeated_command_failure:
    "Stop repeating the same failing cycle. Summarize the root cause, pivot to a minimal alternative fix, and run one focused verification before reporting.",
  file_oscillation:
    "Stop changing this file back and forth. Summarize the root cause, pivot to a minimal alternative fix, and run one focused verification before reporting.",
  silent_stall:
    "If a step still runs, say what you wait for and look at its output. If it hangs, stop it and go on with a smaller step, or report the obstacle.",
};

/** What the team learns each time. `team-rules.ts` knows these sentences. */
export const LOOP_LESSONS: Record<LoopDetection["kind"], string> = {
  repeated_command_failure:
    "Stop retrying the same command unchanged; inspect the exact root error and fix prerequisites before re-running.",
  file_oscillation:
    "Pause edits on this file, re-read failing test output, and verify assumptions before modifying again.",
  silent_stall: "Break long silent operations into smaller verified steps with progress heartbeats.",
};

/** The obstacle as the owner reads it on the card; the exact facts go into its details. */
function describeStop(detection: LoopDetection, ar: boolean): string {
  const split = detection.detail.indexOf(": ");
  const what = split < 0 ? detection.detail : detection.detail.slice(split + 2);
  if (detection.kind === "repeated_command_failure") {
    return ar
      ? `أُوقف الوكيل لأن الأمر نفسه ظل يفشل: ${what}`
      : `The agent was stopped because the same command kept failing: ${what}`;
  }
  if (detection.kind === "file_oscillation") {
    return ar
      ? `أُوقف الوكيل لأنه ظل يعيد التعديلات نفسها على ملف واحد: ${what}`
      : `The agent was stopped because it kept making the same changes to one file: ${what}`;
  }
  return ar
    ? "أُوقف الوكيل لأنه لم يعد يعطي أي إشارة"
    : "The agent was stopped because it gave no sign of life any more";
}

const warned = (kind: LoopDetection["kind"], ar: boolean): string =>
  kind === "repeated_command_failure"
    ? ar
      ? "ظل الأمر نفسه يفشل، فطُلب من الوكيل أن يجرّب طريقاً آخر."
      : "The same command kept failing, so the agent was told to try another way."
    : kind === "file_oscillation"
      ? ar
        ? "أعاد الوكيل التعديلات نفسها على ملف واحد، فطُلب منه أن يجرّب طريقاً آخر."
        : "The agent made the same changes to one file again and again, so it was told to try another way."
      : ar
        ? "لم يعطِ الوكيل أي إشارة منذ مدة، فذُكّر بالعمل."
        : "The agent gave no sign of life for a while, so it was reminded of the work.";

/**
 * First warns the worker. Stops it only when the same thing repeats after a warning that reached it and nothing
 * else happened in between, or at the third warning within 30 minutes of each other.
 */
export async function handleLoopGuardIntervention(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  detection: LoopDetection,
  deps: {
    onEscalateOrRetry: (taskId: string, reason: string, details: string) => Promise<void>;
  },
): Promise<"steered" | "stopped" | "not_delivered" | "outdated" | "left_to_owner"> {
  const threadId = task.activeThreadId;
  const current = db.getTask(task.id);
  if (!threadId || current?.activeThreadId !== threadId || current.stage !== "doing") return "outdated";
  if (db.findOpenTakeoverByTask(task.id)?.status === "human_active") return "left_to_owner";

  const now = Date.now();
  const w = getOrCreateWindow(threadId);
  w.failures = [];
  w.edits = [];
  w.warnedAt = now;

  const key = `${task.id}::${detection.kind}::${hashOf(detection.target)}`;
  const known = warnings.get(key);
  const before = known && now - known.lastAt <= TASK_LOOP_WINDOW_MS ? known : null;
  const count = (before?.count ?? 0) + 1;
  const nothingNew = Boolean(before?.delivered) && (detection.progressAt ?? 0) <= before!.lastAt;

  const ar = db.getLocale() === "ar";
  const record = (outcome: string, summary: string) => {
    room.log.warn(`Loop guard on ${task.id} (${detection.kind}, #${count}, ${outcome}): ${detection.detail}`.slice(0, 500));
    db.logActivity({
      projectId: task.projectId,
      taskId: task.id,
      actorSeatId: task.assignedSeatId,
      kind: "doom_loop_caught",
      summary: summary.slice(0, 500),
    });
    captureLessonFromFailure(db, {
      projectId: task.projectId,
      ownedPaths: task.ownedPaths ?? [],
      triggerKind: "loop_guard",
      antiPattern: detection.detail,
      fixPattern: LOOP_LESSONS[detection.kind],
    });
  };

  if (!nothingNew && count < MAX_REPETITIONS) {
    try {
      await room.sdk.threads.send({
        threadId,
        mode: "steer",
        input: [
          {
            type: "text",
            text: `[LOOP GUARD] ${detection.detail}\n${WARNING_ADVICE[detection.kind]}`,
            mentions: [],
          },
        ],
      });
    } catch (err) {
      // Not being reachable is no loop: the worker is judged again by what it does from here.
      warnings.set(key, { count, delivered: false, lastAt: now });
      room.log.warn(
        `Loop guard could not warn ${threadId}: ${redactSensitiveText(String(err)).slice(0, 200)}`,
      );
      return "not_delivered";
    }
    warnings.set(key, { count, delivered: true, lastAt: now });
    record("warned", warned(detection.kind, ar));
    return "steered";
  }

  const why = nothingNew
    ? `nothing new since the warning ${Math.round((now - before!.lastAt) / 60_000)}m ago`
    : before!.delivered
      ? "third warning"
      : "third time, and the warning could not be delivered";
  const stop = describeStop(detection, ar);
  record(`stopped: ${why}`, stop);
  warnings.delete(key);
  clearLoopGuardThread(threadId);
  // The obstacle is on record first: when the stopped turn ends, the worker waits for the answer instead of
  // being told to continue.
  await Promise.all([
    deps.onEscalateOrRetry(
      task.id,
      stop,
      `[LOOP GUARD] ${detection.detail}\nStopped: ${why}.`,
    ),
    stopThreadTree(room, threadId),
  ]);
  return "stopped";
}
