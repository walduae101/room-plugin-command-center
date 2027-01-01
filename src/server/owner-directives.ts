import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  OwnerDirective,
  OwnerDirectiveActionKind,
  ProjectProfile,
} from "../shared/ui-model";
import { formatProjectMemoryCompact } from "../shared/model";
import type { ExecutiveCenterDb } from "./db";
import { probeThreadLiveness } from "./orchestrator";
import { redactSensitiveText } from "./redaction";
import {
  enqueueSerializedThreadSendDetailed,
  type SerializedSendResult,
} from "./team-orchestrator";

export const OWNER_DIRECTIVE_GUARD_WINDOW_MS = 24 * 60 * 60 * 1000;

const RESUMING_ACTION_KINDS = new Set<OwnerDirectiveActionKind>([
  "escalation_choice",
  "resume_execution",
  "takeover_resume",
  "manual_dispatch",
  "resume_project",
  "request_changes",
  "give_order",
]);

export function isResumingOwnerDirective(d: OwnerDirective): boolean {
  return RESUMING_ACTION_KINDS.has(d.actionKind);
}

/** What a GM must do with the click. A stop must never read like a resume. */
function ownerDirectiveRule(kind: OwnerDirectiveActionKind): string {
  switch (kind) {
    case "stop_agent":
    case "pause_project":
      return "Rule: this stop holds until the owner himself resumes. Do NOT restart, redispatch, reassign or replace the stopped work, and do not ask him to confirm it.";
    case "hold_task":
      return "Rule: the owner put this on hold himself. Do NOT start, replace, copy or escalate it and do not ask him to confirm; he starts it again himself. Go on with everything else.";
    case "undo_decision":
      return "Rule: the owner took his earlier choice back. Do NOT act on it any more; wait for his new choice.";
    case "decision_answer":
      return "Rule: this answer is final and replaces earlier ones. Apply it and do not ask the same question again.";
    case "approve_task":
      return "Rule: the owner accepted this task. Do not reopen it or send it back.";
    case "steer":
      return "Rule: the owner told this to the agent at work himself, and it holds for the whole task. Plan with it and never tell an agent the opposite. It changes nothing about whether the task runs.";
    case "delegate_to_gm":
      return "Rule: the owner leaves this task to you. Decide it yourself and do not send it back to him, unless it is about money, a public release, his accounts, passwords or login codes, a lost or replaced signing key, legal terms or the final launch.";
    case "reopen_task":
      return "Rule: the owner does not accept this result yet. It is not done until what he named is settled and checked again.";
    case "set_autonomy":
      return "Rule: from now on the project works this way.";
    case "give_order":
      return "Rule: the owner gave this order, and Executive Center has already created its tasks and starts them. Do not create or start them again and do not ask him to confirm. Lead them to the result, and solve what holds them up.";
    case "prompt_answer":
      return "Rule: the owner answered this request of an agent's program himself. Do not work around a refusal.";
    default:
      return "Rule: What the owner did last ALWAYS supersedes older pauses, holds, or earlier decision cards. Do NOT stop/defer this worker or escalate a conflict over an earlier pause.";
  }
}

type GmRoomState = "working" | "idle" | "unknown" | "gone";

async function readGmRoomState(room: RoomPluginApi, threadId: string): Promise<GmRoomState> {
  const { state, status } = await probeThreadLiveness(room, threadId);
  if (state === "unknown") return "unknown";
  if (status === null) return "gone";
  return status === "active" || status === "starting" ? "working" : "idle";
}

function sendToGmRoom(
  room: RoomPluginApi,
  threadId: string,
  text: string,
  state: GmRoomState,
): Promise<SerializedSendResult> {
  // A steer also starts a turn when none is running, so it is right when the state is unknown.
  const mode = state === "working" || state === "unknown" ? "steer" : "auto";
  return enqueueSerializedThreadSendDetailed(room, threadId, text, mode, true);
}

/**
 * Sends the owner's own words to a GM room: into the running turn, or as an ordinary message when
 * the GM is idle. Never repeat a failed send: after a timeout the message may have arrived.
 */
export async function sendOwnerWords(
  room: RoomPluginApi,
  threadId: string,
  text: string,
): Promise<SerializedSendResult> {
  return sendToGmRoom(room, threadId, text, await readGmRoomState(room, threadId));
}

/**
 * Tells the Project GM's open room that the owner changed the pinned rules, without holding up the
 * click. A room that is opened later has them in its start message.
 */
export function passOnPinnedRules(room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string): void {
  const project = db.getProject(projectId);
  if (!project?.gmThreadId) return;
  const rules = db.getProjectMemory(projectId)?.pinnedOwnerRules.trim() ?? "";
  const text = [
    `[OWNER RULES CHANGED] Project: ${project.name} (${projectId})`,
    rules
      ? `The owner saved new pinned rules. They replace all earlier pinned rules and hold from now on, for you and for every agent:\n${rules}`
      : "The owner removed all pinned rules. Earlier pinned rules no longer hold.",
    "Agents that start later get this on their own. Use hq_message_agent to tell an agent that is already working only if his current work is affected. If nothing in your plan changes, no reply is needed.",
  ].join("\n");
  const warn = (reason: string) =>
    room.log.warn(
      `The new pinned rules of ${projectId} are saved but may not have reached GM room ${project.gmThreadId}: ${reason}`,
    );
  void sendOwnerWords(room, project.gmThreadId, text).then(
    (sent) => (sent.ok ? undefined : warn(sent.error ?? "unknown error")),
    (err) => warn(redactSensitiveText(String(err)).slice(0, 200)),
  );
}

/**
 * Brings one owner click to the GMs without holding it up. Every GM room that is in the middle of
 * a turn is steered at once. If the responsible GM (the Project GM, or the Executive GM when the
 * project has no usable room or the click covers several projects) is not working, it gets one
 * ordinary message. Other idle rooms are not woken; they read the ledger in their next task. Nobody
 * is woken for a project that rests, and with `stopsNow` only the Executive GM hears of it: a message to
 * a turn that is being ended would start the next one.
 */
export function deliverOwnerDirective(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  directive: OwnerDirective,
  projects: readonly ProjectProfile[],
  opts?: { projectGmIsTold?: boolean; stopsNow?: boolean },
): void {
  if (typeof room.sdk?.threads?.get !== "function") return;
  const project = projects.length === 1 ? projects[0]! : null;
  const rests = project !== null && db.getProject(project.projectId)?.pausedByOwner === true;
  const execGmId = db.getGmThreadId();
  const steered = opts?.stopsNow ? [] : projects;
  const rooms = new Set(
    [
      ...(opts?.projectGmIsTold ? [] : steered.map((p) => p.gmThreadId)),
      ...steered.map((p) => p.projectGmOpsThreadId),
      execGmId,
      opts?.stopsNow ? null : db.getExecutiveOpsThreadId(),
    ].filter((id): id is string => Boolean(id)),
  );
  const responsible = opts?.projectGmIsTold || rests ? [] : [project?.gmThreadId, execGmId];
  const scope = project?.name ?? (projects.length > 1 ? "all projects" : "Portfolio");
  const taskTitle = directive.taskId
    ? (db.getTask(directive.taskId)?.title ?? directive.taskId)
    : null;
  const text = [
    `[AUTHORITATIVE OWNER DIRECTIVE ${directive.id}] Project: ${scope}${taskTitle ? ` | Task: ${taskTitle} (${directive.taskId})` : ""}`,
    `Action: ${directive.actionKind} — ${directive.summary}`,
    directive.details && directive.details !== directive.summary
      ? `Details: ${directive.details.slice(0, 600)}`
      : "",
    ownerDirectiveRule(directive.actionKind),
    "If this changes nothing in your plan, no reply is needed.",
  ]
    .filter(Boolean)
    .join("\n");

  const tell = async (threadId: string, state: GmRoomState) => {
    const sent = await sendToGmRoom(room, threadId, text, state);
    if (!sent.ok) {
      room.log.warn(
        `Owner directive ${directive.id} is saved but may not have reached GM room ${threadId}: ${sent.error ?? "unknown error"}`,
      );
    }
  };
  const run = async () => {
    const states = new Map<string, Promise<GmRoomState>>();
    for (const threadId of rooms) states.set(threadId, readGmRoomState(room, threadId));
    const steering = [...states].map(async ([threadId, reading]) => {
      if ((await reading) === "working") await tell(threadId, "working");
    });
    for (const threadId of responsible) {
      const state = threadId ? await states.get(threadId) : undefined;
      if (!state || state === "gone") continue;
      if (state !== "working") await tell(threadId!, state);
      break;
    }
    await Promise.all(steering);
  };
  void run().catch((err) => {
    room.log.warn(
      `Owner directive ${directive.id} is saved but was not passed on: ${redactSensitiveText(String(err)).slice(0, 200)}`,
    );
  });
}

/**
 * Records what the owner did on the board in `owner_directives`, clears stale hold flags on
 * resuming task actions, and tells the GMs without holding up the owner's click.
 */
export async function recordAndSyncOwnerDirective(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    projectId?: string | null;
    taskId?: string | null;
    sourceKind: string;
    sourceId?: string | null;
    actionKind: OwnerDirectiveActionKind;
    summary: string;
    details?: string;
    hisWords?: string;
    supersedesPrior?: boolean;
    /** The caller sends the Project GM a fuller message about the same click. */
    projectGmIsTold?: boolean;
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

  const project = directive.projectId ? db.getProject(directive.projectId) : null;
  deliverOwnerDirective(room, db, directive, project ? [project] : [], {
    projectGmIsTold: input.projectGmIsTold,
  });

  return directive;
}

/**
 * Formats recent authoritative owner directives compactly for GM system prompts
 * (always Western digits 0-9, bounded strictly to `maxChars`).
 */
export function formatOwnerDirectivesForPrompt(
  db: ExecutiveCenterDb,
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
    const question = /^Question: (.+)/.exec(d.details)?.[1];
    const what = `${question ? `${question.slice(0, 80)} -> ` : ""}${d.summary.slice(0, 80)}`;
    return `- [${d.id}] ${d.actionKind} (${scope}, ${age}): ${what}`;
  });
  let text = "Recent Owner Directives (authoritative, newest first):";
  for (const [i, line] of lines.entries()) {
    // Half a line tells nothing, and the room is short. The newest one always has its place.
    if (i > 0 && text.length + 1 + line.length > maxChars) break;
    text += `\n${line}`;
  }
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

/** The owner's rules and latest clicks for a GM that decides about a project it does not live in. */
export function formatProjectRulesForPrompt(db: ExecutiveCenterDb, projectId: string): string {
  return [
    formatProjectMemoryCompact(db.getProjectMemory(projectId), 900),
    formatOwnerDirectivesForPrompt(db, { projectId, maxChars: 700 }),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * He handed this task to the managers: why a question about it does not go back to him. It counts until
 * he says something new about this task; pausing and resuming the project changes nothing about it.
 */
export function delegationRefusal(db: ExecutiveCenterDb, taskId: string): string | null {
  const latest = db.getLatestActiveOwnerDirectiveForTask(taskId);
  if (latest?.actionKind !== "delegate_to_gm") return null;
  return `OWNER_DELEGATED: The owner left this task to you (directive ${latest.id}, ${new Date(latest.createdAt).toISOString()}): "${latest.summary}". Decide it yourself; nothing was sent to him. Only money, a public release, his accounts, passwords or login codes, a lost or replaced signing key, legal terms and the final launch go back to him: then name it in ownerGate.`;
}

const OWNER_CONFLICT_RE =
  /تعارض|إشارتان|إشارتين|لم يعرف بضغط|قرارين منك|conflicting\s+signals|contradictory\s+owner|earlier\s+pause|previous\s+pause/i;

/**
 * Hard anti-override guard: prevents GM tools from blindly stopping, deferring,
 * or re-escalating a task that the owner recently resumed himself,
 * unless the caller explicitly acknowledges that directive ID for a genuinely NEW blocker
 * (or escalates a genuinely new post-directive human-only wall).
 */
export function checkOwnerDirectiveStopGuard(
  db: ExecutiveCenterDb,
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
  const delegated =
    latest && input.contextKind === "escalate_human" && !input.isGenuineHumanWall
      ? delegationRefusal(db, input.taskId)
      : null;
  if (delegated) return { blocked: true, directive: latest!, errorMessage: delegated };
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
        errorMessage: `OWNER_DIRECTIVE_SUPERSEDES: The owner explicitly issued directive ${latest.id} (${latest.actionKind}) at ${new Date(latest.createdAt).toISOString()}: "${latest.summary}". What the owner did last ALWAYS supersedes earlier pauses, holds, or older decisions. Do NOT re-escalate a "conflict" between two things he did.`,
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
    errorMessage: `OWNER_DIRECTIVE_SUPERSEDES: The owner explicitly issued directive ${latest.id} (${latest.actionKind}) at ${new Date(latest.createdAt).toISOString()}: "${latest.summary}". What the owner did last ALWAYS supersedes earlier pauses, holds, or older decisions. Do NOT stop/defer this worker or re-escalate a "conflict" back to the owner. Only if a genuinely NEW external blocker happened AFTER ${latest.id}, retry with acknowledgedOwnerDirectiveId="${latest.id}".`,
  };
}
