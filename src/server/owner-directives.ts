import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  OwnerDirective,
  OwnerDirectiveActionKind,
} from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { enqueueSerializedThreadSend } from "./team-orchestrator";

export const OWNER_DIRECTIVE_GUARD_WINDOW_MS = 24 * 60 * 60 * 1000;

const RESUMING_ACTION_KINDS = new Set<OwnerDirectiveActionKind>([
  "escalation_choice",
  "resume_execution",
  "takeover_resume",
  "manual_dispatch",
  "resume_project",
  "request_changes",
]);

const BUSY_THREAD_STATUSES = new Set([
  "running",
  "starting",
  "busy",
  "streaming",
  "waiting",
]);

export function isResumingOwnerDirective(d: OwnerDirective): boolean {
  return RESUMING_ACTION_KINDS.has(d.actionKind);
}

/**
 * Records an authoritative owner UI click in `owner_directives`, clears stale
 * hold flags on resuming task actions, and live-steers ONLY currently busy GM
 * threads (never wakes idle GM threads or wastes tokens).
 */
export async function recordAndSyncOwnerDirective(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    projectId?: string | null;
    taskId?: string | null;
    sourceKind: string;
    sourceId?: string | null;
    actionKind: OwnerDirectiveActionKind;
    summary: string;
    details?: string;
    supersedesPrior?: boolean;
    steerBusyGms?: boolean;
  },
): Promise<OwnerDirective> {
  const directive = db.recordOwnerDirective(input);

  if (input.taskId && isResumingOwnerDirective(directive)) {
    const task = db.getTask(input.taskId);
    if (task && task.stage !== "done") {
      db.updateTask(
        task.id,
        {
          blockedKind: "none",
          blockedReason: "",
          lastError: null,
        },
        "owner",
      );
    }
  }

  if (input.steerBusyGms !== false && typeof room.sdk?.threads?.get === "function") {
    const gmThreadIds = new Set<string>();
    const execGmId = db.getGmThreadId();
    const execOpsId = db.getExecutiveOpsThreadId();
    const projGmId = input.projectId ? db.getProject(input.projectId)?.gmThreadId ?? null : null;
    if (execGmId) gmThreadIds.add(execGmId);
    if (execOpsId) gmThreadIds.add(execOpsId);
    if (projGmId) gmThreadIds.add(projGmId);

    if (gmThreadIds.size > 0) {
      const projectName = input.projectId
        ? db.getProject(input.projectId)?.name ?? input.projectId
        : "Portfolio";
      const taskTitle = input.taskId ? db.getTask(input.taskId)?.title ?? input.taskId : null;
      const wireText = [
        `[AUTHORITATIVE OWNER DIRECTIVE ${directive.id}] Project: ${projectName}${taskTitle ? ` | Task: ${taskTitle} (${input.taskId})` : ""}`,
        `Action: ${directive.actionKind} — ${directive.summary}`,
        "Rule: Latest owner UI click ALWAYS supersedes older pauses, holds, or earlier decision cards. Do NOT stop/defer this worker or escalate a conflict over an earlier pause.",
      ].join("\n");

      for (const tid of gmThreadIds) {
        try {
          const th = (await room.sdk.threads.get({ threadId: tid })) as {
            status?: string | null;
            archivedAt?: number | null;
            deletedAt?: number | null;
          } | null;
          if (!th || th.archivedAt != null || th.deletedAt != null) continue;
          const status = String(th.status ?? "").toLowerCase();
          if (!BUSY_THREAD_STATUSES.has(status)) continue;
          await enqueueSerializedThreadSend(room, tid, wireText, "steer");
        } catch {
          // Best-effort live steer; authoritative row is already persisted in SQLite.
        }
      }
    }
  }

  return directive;
}

/**
 * Formats recent authoritative owner directives compactly for GM system prompts
 * (always Western digits 0-9, bounded strictly to `maxChars`).
 */
export function formatOwnerDirectivesForPrompt(
  db: CommandCenterDb,
  opts?: {
    projectId?: string | null;
    limit?: number;
    maxChars?: number;
    now?: number;
  },
): string {
  const directives = db.listOwnerDirectives({
    projectId: opts?.projectId ?? null,
    limit: opts?.limit ?? 5,
    includeUndone: false,
  });
  if (directives.length === 0) return "";
  const now = opts?.now ?? Date.now();
  const maxChars = opts?.maxChars ?? 340;
  const lines = directives.map((d) => {
    const mins = Math.max(0, Math.round((now - d.createdAt) / 60_000));
    const age = mins >= 60 ? `${Math.round(mins / 60)}h ago` : `${mins}m ago`;
    const scope = d.taskId ? `task=${d.taskId}` : d.projectId ? `proj=${d.projectId}` : "global";
    return `- [${d.id}] ${d.actionKind} (${scope}, ${age}): ${d.summary.slice(0, 80)}`;
  });
  const text = `Recent Owner Directives (authoritative, newest first):\n${lines.join("\n")}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

const OWNER_CONFLICT_RE =
  /تعارض|إشارتان|إشارتين|لم يعرف بضغط|قرارين منك|conflicting\s+signals|contradictory\s+owner|earlier\s+pause|previous\s+pause/i;

/**
 * Hard anti-override guard: prevents GM tools from blindly stopping, deferring,
 * or re-escalating a task that the owner recently resumed via an explicit UI click,
 * unless the caller explicitly acknowledges that directive ID for a genuinely NEW blocker
 * (or escalates a genuinely new post-directive human-only wall).
 */
export function checkOwnerDirectiveStopGuard(
  db: CommandCenterDb,
  input: {
    taskId: string;
    acknowledgedOwnerDirectiveId?: string | null;
    contextKind?: "stop_or_defer" | "escalate_human";
    escalationId?: string | null;
    escalationCreatedAt?: number | null;
    escalationText?: string | null;
    isGenuineHumanWall?: boolean;
    now?: number;
  },
):
  | { blocked: false; latestDirective: OwnerDirective | null }
  | { blocked: true; directive: OwnerDirective; errorMessage: string } {
  const now = input.now ?? Date.now();
  const task = db.getTask(input.taskId);
  const latest = db.getLatestActiveOwnerDirectiveForTask(
    input.taskId,
    task?.projectId ?? null,
  );
  if (
    !latest ||
    !isResumingOwnerDirective(latest) ||
    now - latest.createdAt > OWNER_DIRECTIVE_GUARD_WINDOW_MS
  ) {
    return { blocked: false, latestDirective: latest };
  }
  if (input.contextKind === "escalate_human") {
    if (input.escalationText && OWNER_CONFLICT_RE.test(input.escalationText)) {
      return {
        blocked: true,
        directive: latest,
        errorMessage: `OWNER_DIRECTIVE_SUPERSEDES: The owner explicitly issued directive ${latest.id} (${latest.actionKind}) at ${new Date(latest.createdAt).toISOString()}: "${latest.summary}". The owner's latest UI click ALWAYS supersedes earlier pauses, holds, or older decisions. Do NOT re-escalate a "conflict" between owner clicks.`,
      };
    }
    if (
      input.escalationCreatedAt != null &&
      input.escalationCreatedAt >= latest.createdAt &&
      input.escalationId !== latest.sourceId &&
      input.isGenuineHumanWall === true
    ) {
      return { blocked: false, latestDirective: latest };
    }
  }
  if (
    input.acknowledgedOwnerDirectiveId &&
    input.acknowledgedOwnerDirectiveId.trim() === latest.id
  ) {
    return { blocked: false, latestDirective: latest };
  }
  return {
    blocked: true,
    directive: latest,
    errorMessage: `OWNER_DIRECTIVE_SUPERSEDES: The owner explicitly issued directive ${latest.id} (${latest.actionKind}) at ${new Date(latest.createdAt).toISOString()}: "${latest.summary}". The owner's latest UI click ALWAYS supersedes earlier pauses, holds, or older decisions. Do NOT stop/defer this worker or re-escalate a "conflict" back to the owner. Only if a genuinely NEW external blocker happened AFTER ${latest.id}, retry with acknowledgedOwnerDirectiveId="${latest.id}".`,
  };
}
