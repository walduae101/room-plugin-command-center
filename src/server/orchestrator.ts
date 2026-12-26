import { createHash } from "node:crypto";
import type {
  PluginProviderPermissionMode,
  PluginProviderReasoningLevel,
  RoomPluginApi,
} from "@cloudroom-dev/plugin-sdk";
import {
  DEFAULT_MAX_CONCURRENT_SWARMS,
  classifyBlockedTaskHandling,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  humanizeTechnicalText,
  isRiskWithinAutoCap,
  rankDesignOptionsByTaste,
  type AgentSeat,
  type DesignOption,
  type ModelChoiceEntry,
  type PipelineStep,
  type ReviewLane,
  type TaskItem,
  type ThreadVisibility,
} from "../shared/model";
import type { CommandCenterDb } from "./db";
import { evaluateTaskWithCritic } from "./critic";
import {
  ensureOperationalProjectGmThread,
  escalateToHuman,
  handleEscalationAgentIdle,
  raiseWorkerObstacle,
} from "./escalations";
import {
  extractAttachmentsFromText,
  extractHighlightsAndCaveats,
  mergeAttachments,
} from "./evidence-extractor";
import {
  bootstrapGoalPlan,
  enhanceGoalWithAi,
  formatProjectReferencesForPrompt,
} from "./goal-planner";
import { checkAndCloseCompletedMilestones } from "./watchdog";

export const GM_TOOL_NAMES = [
  "hq_portfolio_overview",
  "hq_set_project_goal",
  "hq_manage_milestones",
  "hq_create_task",
  "hq_manage_subtasks",
  "hq_replan_project_scope",
  "hq_audit_human_tasks",
  "hq_dispatch_task",
  "hq_steer_or_stop_agent",
  "hq_resolve_escalation",
  "hq_escalate_to_human",
  "hq_ask_owner_decision",
  "hq_propose_design_options",
  "hq_manage_agent_seats",
  "hq_hire_project_agent",
  "hq_retire_project_agent",
  "hq_gm_review_task",
  "hq_publish_board_site",
] as const;

export const PROJECT_GM_TOOL_NAMES = [
  "hq_portfolio_overview",
  "hq_manage_milestones",
  "hq_create_task",
  "hq_manage_subtasks",
  "hq_replan_project_scope",
  "hq_dispatch_task",
  "hq_steer_or_stop_agent",
  "hq_resolve_escalation",
  "hq_escalate_to_executive",
  "hq_hire_project_agent",
  "hq_retire_project_agent",
  "hq_gm_review_task",
] as const;

export const RESEARCH_ADVISOR_TOOL_NAMES = [
  "hq_submit_research_options",
] as const;

export const WORKER_TOOL_NAMES = [
  "hq_worker_progress",
  "hq_worker_subtask_done",
  "hq_worker_submit_evidence",
  "hq_worker_request_help",
] as const;

export function computeToolsFingerprint(role: string, toolNames: readonly string[]): string {
  const sorted = [...toolNames].sort().join(",");
  return createHash("sha256").update(`${role}:${sorted}`).digest("hex").slice(0, 16);
}

export const GM_TOOLS_FINGERPRINT = computeToolsFingerprint("gm", GM_TOOL_NAMES);
export const PROJECT_GM_TOOLS_FINGERPRINT = computeToolsFingerprint(
  "project_gm",
  PROJECT_GM_TOOL_NAMES,
);

export function isGmToolsUpgradePending(db: CommandCenterDb): boolean {
  const existingId = db.getGmThreadId();
  if (!existingId) return false;
  return db.getGmThreadToolsFingerprint() !== GM_TOOLS_FINGERPRINT;
}

async function buildGmContinuityHandoff(
  room: RoomPluginApi,
  db: CommandCenterDb,
  oldThreadId: string | null,
  projectId: string | null,
): Promise<string> {
  const parts: string[] = [];
  if (oldThreadId && typeof room.sdk.threads.output === "function") {
    try {
      const out = await room.sdk.threads.output({ threadId: oldThreadId });
      const text = (out?.output ?? "").trim();
      if (text) {
        const tail = text.length > 1600 ? `...${text.slice(-1600)}` : text;
        parts.push(`Previous GM session tail (from ${oldThreadId}):\n${tail}`);
      }
    } catch {
      // Ignore unavailable output from legacy thread.
    }
  }
  const snap = db.getSnapshot();
  const projects = projectId
    ? snap.projects.filter((p) => p.projectId === projectId)
    : snap.projects.filter((p) => !p.hidden);
  const projectLines = projects
    .filter((p) => p.ultimateGoal.trim() || snap.tasks.some((t) => t.projectId === p.projectId))
    .slice(0, 12)
    .map((p) => {
      const tasks = snap.tasks.filter((t) => t.projectId === p.projectId);
      const doing = tasks.filter((t) => t.stage === "doing").length;
      const gmRev = tasks.filter((t) => t.stage === "review" && t.reviewLane === "executive_review").length;
      const ownerRev = tasks.filter((t) => t.stage === "review" && t.reviewLane !== "executive_review").length;
      const blocked = tasks.filter((t) => t.stage === "blocked").length;
      const done = tasks.filter((t) => t.stage === "done").length;
      return `- ${p.name} (${p.projectId}, ${p.autonomyMode}): ${done}/${tasks.length} done, ${doing} doing, ${gmRev} GM review, ${ownerRev} owner review, ${blocked} blocked`;
    });
  if (projectLines.length > 0) {
    parts.push(`Live board summary:\n${projectLines.join("\n")}`);
  }
  const openDecs = snap.decisions.filter(
    (d) => d.status === "open" && (!projectId || d.projectId === projectId),
  ).length;
  if (openDecs > 0) {
    parts.push(`Open owner decisions: ${openDecs}.`);
  }
  return parts.join("\n\n");
}

function isThreadCurrentlyBusy(threadObj: unknown): boolean {
  const status = (threadObj as { status?: string } | null)?.status;
  return status === "active" || status === "starting";
}

export const MAX_CONCURRENT_SWARMS_PER_PROJECT = DEFAULT_MAX_CONCURRENT_SWARMS;

const dispatchingTaskIds = new Set<string>();
const scheduledKickTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function cancelAllAutoSwarmTimers(): void {
  for (const timer of scheduledKickTimers.values()) {
    clearTimeout(timer);
  }
  scheduledKickTimers.clear();
}

export function scheduleAutoSwarmKick(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  delayMs = 1500,
): void {
  const existing = scheduledKickTimers.get(projectId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    scheduledKickTimers.delete(projectId);
    void kickAutoSwarmQueue(room, db, projectId).catch((err) => {
      room.log.warn(`Auto-swarm kick failed for ${projectId}: ${String(err)}`);
    });
  }, delayMs);
  scheduledKickTimers.set(projectId, timer);
}

async function isThreadLive(
  room: RoomPluginApi,
  threadId: string | null,
): Promise<boolean> {
  if (!threadId) return false;
  if (typeof room.sdk.threads.get !== "function") return false;
  try {
    const th = await room.sdk.threads.get({ threadId });
    if (!th || th.archivedAt != null || th.deletedAt != null) return false;
    const status = (th as unknown as { status?: string }).status;
    return status === "active" || status === "starting";
  } catch {
    return false;
  }
}

/**
 * Automatically dispatches eligible queued Swarm tasks (`useSwarm === true`)
 * without user clicks, respecting concurrency caps and blocking requirements.
 */
export async function kickAutoSwarmQueue(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId?: string | null,
): Promise<string[]> {
  const snap = db.getSnapshot();
  const targets = projectId
    ? [snap.projects.find((p) => p.projectId === projectId) ?? null]
    : snap.projects;
  const started: string[] = [];

  for (const project of targets) {
    if (
      !project ||
      project.status !== "active" ||
      project.pausedByOwner ||
      project.autopilotEnabled === false ||
      project.autoAdvancePipeline === false
    ) {
      continue;
    }

    const hasBlockingReq = snap.decisions.some(
      (d) =>
        d.projectId === project.projectId &&
        d.status === "open" &&
        d.blocking &&
        d.category === "requirements",
    );
    if (hasBlockingReq) continue;

    const projectTasks = snap.tasks.filter((t) => t.projectId === project.projectId);
    const doingCount = projectTasks.filter(
      (t) => t.stage === "doing" && t.ownerKind === "agent",
    ).length;
    const cap = Math.max(1, Math.min(4, project.maxConcurrentSwarms || DEFAULT_MAX_CONCURRENT_SWARMS));
    const slots = cap - doingCount;
    if (slots <= 0) continue;

    const isAutonomous =
      project.autonomyMode === "autopilot_gated" ||
      project.autonomyMode === "full_autonomous";
    const candidates = projectTasks
      .filter(
        (t) =>
          t.stage === "backlog" &&
          t.ownerKind === "agent" &&
          (t.useSwarm === true || isAutonomous) &&
          !dispatchingTaskIds.has(t.id),
      )
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

    const eligible: TaskItem[] = [];
    for (const candidate of candidates) {
      if (eligible.length >= slots) break;
      if (candidate.activeThreadId) {
        if (await isThreadLive(room, candidate.activeThreadId)) {
          continue;
        }
        db.updateTask(candidate.id, { activeThreadId: null }, "owner");
      }
      eligible.push(candidate);
    }

    for (const candidate of eligible) {
      try {
        await dispatchTaskStep(room, db, candidate.id);
        started.push(candidate.id);
        db.logActivity({
          projectId: project.projectId,
          taskId: candidate.id,
          actorSeatId: candidate.assignedSeatId,
          kind: "swarm_auto_started",
          summary: `Auto-started Swarm for task: ${candidate.title}`,
        });
      } catch (err) {
        room.log.warn(`Auto-start Swarm failed for ${candidate.id}: ${String(err)}`);
        try {
          db.updateTask(
            candidate.id,
            { lastError: String(err).slice(0, 500) },
            "owner",
          );
        } catch {
          // Task may have been removed concurrently.
        }
      }
    }
  }

  if (started.length > 0) {
    publishSnapshot(room, db);
  }
  return started;
}

export function publishSnapshot(room: RoomPluginApi, db: CommandCenterDb) {
  const snapshot = db.getSnapshot();
  room.realtime.publish("state-changed", snapshot);
  return snapshot;
}

type ExecutionOptions = {
  providerId?: string;
  model?: string;
  reasoningLevel?: PluginProviderReasoningLevel;
  permissionMode?: PluginProviderPermissionMode;
};

function entryExecutionOptions(
  entry: ModelChoiceEntry | null,
  fallbackPerm?: string | null,
): ExecutionOptions {
  if (!entry) return fallbackPerm ? { permissionMode: fallbackPerm as PluginProviderPermissionMode } : {};
  return {
    providerId: entry.providerId,
    model: entry.model,
    reasoningLevel: entry.reasoningLevel as PluginProviderReasoningLevel,
    ...((entry.permissionMode ?? fallbackPerm)
      ? { permissionMode: (entry.permissionMode ?? fallbackPerm) as PluginProviderPermissionMode }
      : {}),
  };
}

function seatExecutionOptions(seat: AgentSeat | null): ExecutionOptions {
  if (!seat || seat.modelMode === "auto") return {};
  const first = seat.modelPool[0];
  if (first) return entryExecutionOptions(first, seat.permissionMode);
  return {
    ...(seat.providerId ? { providerId: seat.providerId } : {}),
    ...(seat.model ? { model: seat.model } : {}),
    ...(seat.reasoningLevel
      ? { reasoningLevel: seat.reasoningLevel as PluginProviderReasoningLevel }
      : {}),
    ...(seat.permissionMode
      ? { permissionMode: seat.permissionMode as PluginProviderPermissionMode }
      : {}),
  };
}

/**
 * Ensures exactly one active Executive GM thread exists across all projects.
 * Idempotent when valid and up to date; safely rotates stale idle threads whose
 * registered tool manifest changed (e.g. Codex sessions missing newly added tools).
 */
export async function ensureExecutiveGmThread(
  room: RoomPluginApi,
  db: CommandCenterDb,
  options?: { forceRecreate?: boolean; reason?: string },
): Promise<{
  threadId: string;
  created: boolean;
  staleToolsPending?: boolean;
  rotatedFromThreadId?: string;
}> {
  const gmSeat = db.getGmSeat();
  const execOpts = seatExecutionOptions(gmSeat);
  const existingId = db.getGmThreadId();
  let rotateFromId: string | null = null;
  let rotateReason = options?.reason ?? "";

  if (existingId && !options?.forceRecreate) {
    try {
      const existing = await room.sdk.threads.get({ threadId: existingId });
      if (existing && existing.archivedAt == null && existing.deletedAt == null) {
        const storedFp = db.getGmThreadToolsFingerprint();
        if (storedFp === GM_TOOLS_FINGERPRINT) {
          if (gmSeat.modelMode === "custom" && (execOpts.model || execOpts.reasoningLevel)) {
            await room.sdk.threads
              .update({
                threadId: existing.id,
                ...(execOpts.model ? { model: execOpts.model } : {}),
                ...(execOpts.reasoningLevel ? { reasoningLevel: execOpts.reasoningLevel } : {}),
              })
              .catch(() => undefined);
          }
          return { threadId: existing.id, created: false };
        }
        // Stored fingerprint is stale or missing -> Codex/provider can't inject new tools into existing thread.
        if (isThreadCurrentlyBusy(existing)) {
          return {
            threadId: existing.id,
            created: false,
            staleToolsPending: true,
          };
        }
        rotateFromId = existing.id;
        rotateReason =
          rotateReason ||
          "Previous session predates updated Command Center GM tools (including hq_gm_review_task, hq_hire_project_agent, hq_retire_project_agent, hq_replan_project_scope).";
      }
    } catch {
      // Missing or inaccessible; recreate below.
    }
  } else if (existingId && options?.forceRecreate) {
    rotateFromId = existingId;
    rotateReason = rotateReason || "Manual GM session refresh requested.";
  }

  const projects = await room.sdk.projects.list({ includePersonal: true });
  db.syncProjects(projects);
  const personal =
    projects.find((p) => p.kind === "personal") ?? projects[0] ?? null;
  if (!personal) {
    throw new Error("No Cloudroom project available to host the Executive GM thread.");
  }

  const handoff = rotateFromId
    ? await buildGmContinuityHandoff(room, db, rotateFromId, null)
    : "";

  const spawned = await room.sdk.threads.spawn({
    projectId: personal.id,
    environment: { type: "project-default" },
    title: "Executive GM — Command Center",
    visibility: "visible",
    ...execOpts,
    pluginMetadata: {
      boardRole: "gm",
      version: 3,
      toolsFingerprint: GM_TOOLS_FINGERPRINT,
    },
    prompt: [
      "You are the Executive GM for Cloudroom Command Center.",
      rotateReason ? `[SESSION ROTATED] ${rotateReason}` : "",
      handoff,
      "Call hq_portfolio_overview to inspect all projects, ultimate goals, open tasks, agent seats, and pending decisions, then report readiness concisely.",
      "Never emit thread-pages links.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  });

  db.setGmThreadId(spawned.id);
  db.setGmThreadToolsFingerprint(GM_TOOLS_FINGERPRINT);

  if (rotateFromId && rotateFromId !== spawned.id) {
    await room.sdk.threads.archive?.({ threadId: rotateFromId }).catch(() => undefined);
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: gmSeat.id,
      kind: "gm_thread_rotated_for_tools",
      summary: `Rotated Executive GM thread ${rotateFromId} -> ${spawned.id} to activate updated GM tools.`,
    });
  } else {
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: gmSeat.id,
      kind: "gm_ready",
      summary: `Executive GM thread initialized (${spawned.id}).`,
    });
  }
  publishSnapshot(room, db);
  return {
    threadId: spawned.id,
    created: true,
    ...(rotateFromId ? { rotatedFromThreadId: rotateFromId } : {}),
  };
}

/**
 * Ensures the GM thread for a specific project:
 * - When `gmMode === "auto"`, reuses the single Executive GM and focuses the project.
 * - When `gmMode === "custom"`, spawns/reuses a dedicated project GM with the chosen model/effort.
 */
export async function ensureProjectGmThread(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  options?: { forceRecreate?: boolean; reason?: string },
): Promise<{
  threadId: string;
  created: boolean;
  scope: "executive" | "project";
  staleToolsPending?: boolean;
  rotatedFromThreadId?: string;
}> {
  const project = db.getProject(projectId);
  if (!project || project.gmMode !== "custom") {
    db.setFocusedProjectId(projectId);
    const exec = await ensureExecutiveGmThread(room, db, options);
    return { ...exec, scope: "executive" };
  }

  const execOpts = {
    ...(project.gmProviderId ? { providerId: project.gmProviderId } : {}),
    ...(project.gmModel ? { model: project.gmModel } : {}),
    ...(project.gmReasoningLevel
      ? { reasoningLevel: project.gmReasoningLevel as PluginProviderReasoningLevel }
      : {}),
    ...(project.gmPermissionMode
      ? { permissionMode: project.gmPermissionMode as PluginProviderPermissionMode }
      : {}),
  };

  let rotateFromId: string | null = null;
  let rotateReason = options?.reason ?? "";

  if (project.gmThreadId && !options?.forceRecreate) {
    try {
      const existing = await room.sdk.threads.get({ threadId: project.gmThreadId });
      if (existing && existing.archivedAt == null && existing.deletedAt == null) {
        const storedFp = db.getProjectGmToolsFingerprint(project.projectId, "custom");
        if (storedFp === GM_TOOLS_FINGERPRINT) {
          if (execOpts.model || execOpts.reasoningLevel) {
            await room.sdk.threads
              .update({
                threadId: existing.id,
                ...(execOpts.model ? { model: execOpts.model } : {}),
                ...(execOpts.reasoningLevel ? { reasoningLevel: execOpts.reasoningLevel } : {}),
              })
              .catch(() => undefined);
          }
          return { threadId: existing.id, created: false, scope: "project" };
        }
        if (isThreadCurrentlyBusy(existing)) {
          return {
            threadId: existing.id,
            created: false,
            scope: "project",
            staleToolsPending: true,
          };
        }
        rotateFromId = existing.id;
        rotateReason =
          rotateReason ||
          "Previous Project GM session predates updated Command Center GM tools.";
      }
    } catch {
      // Recreate below.
    }
  } else if (project.gmThreadId && options?.forceRecreate) {
    rotateFromId = project.gmThreadId;
    rotateReason = rotateReason || "Manual Project GM session refresh requested.";
  }

  const handoff = rotateFromId
    ? await buildGmContinuityHandoff(room, db, rotateFromId, project.projectId)
    : "";

  const spawned = await room.sdk.threads.spawn({
    projectId: project.projectId,
    environment: { type: "project-default" },
    title: `GM — ${project.name.slice(0, 60)}`,
    visibility: "visible",
    ...execOpts,
    pluginMetadata: {
      boardRole: "gm",
      projectId: project.projectId,
      version: 3,
      toolsFingerprint: GM_TOOLS_FINGERPRINT,
    },
    prompt: [
      `You are the dedicated Project GM for "${project.name}" (${project.projectId}).`,
      rotateReason ? `[SESSION ROTATED] ${rotateReason}` : "",
      handoff,
      project.ultimateGoal ? `Ultimate goal: ${project.ultimateGoal}` : "No ultimate goal set yet.",
      "Follow Autopilot rules: clarify vague requirements with hq_ask_owner_decision (single/multi + recommendedChoices + allowManual=true), and never emit thread-pages links.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  });

  db.updateProjectProfile({ projectId: project.projectId, gmThreadId: spawned.id });
  db.setProjectGmToolsFingerprint(project.projectId, "custom", GM_TOOLS_FINGERPRINT);
  if (rotateFromId && rotateFromId !== spawned.id) {
    await room.sdk.threads.archive?.({ threadId: rotateFromId }).catch(() => undefined);
    db.logActivity({
      projectId: project.projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "gm_thread_rotated_for_tools",
      summary: `Rotated Project GM thread ${rotateFromId} -> ${spawned.id} for ${project.name}.`,
    });
  }
  publishSnapshot(room, db);
  return {
    threadId: spawned.id,
    created: true,
    scope: "project",
    ...(rotateFromId ? { rotatedFromThreadId: rotateFromId } : {}),
  };
}

/**
 * Rotates any idle Executive GM, custom Project GM, or operational L1 Project GM
 * thread whose stored tool-manifest fingerprint no longer matches the current code.
 */
export async function rotateStaleGmThreadsIfIdle(
  room: RoomPluginApi,
  db: CommandCenterDb,
): Promise<string[]> {
  const rotated: string[] = [];

  const execId = db.getGmThreadId();
  if (execId && db.getGmThreadToolsFingerprint() !== GM_TOOLS_FINGERPRINT) {
    try {
      const res = await ensureExecutiveGmThread(room, db, {
        reason: "Automatic upgrade to activate the latest GM tools.",
      });
      if (res.rotatedFromThreadId) rotated.push(res.threadId);
    } catch (err) {
      room.log.warn(`Could not rotate Executive GM thread: ${String(err)}`);
    }
  }

  const projects = db.getSnapshot().projects;
  for (const project of projects) {
    if (project.hidden) continue;
    if (
      project.gmMode === "custom" &&
      project.gmThreadId &&
      db.getProjectGmToolsFingerprint(project.projectId, "custom") !== GM_TOOLS_FINGERPRINT
    ) {
      try {
        const res = await ensureProjectGmThread(room, db, project.projectId, {
          reason: "Automatic upgrade to activate the latest GM tools.",
        });
        if (res.rotatedFromThreadId) rotated.push(res.threadId);
      } catch (err) {
        room.log.warn(`Could not rotate custom GM thread for ${project.projectId}: ${String(err)}`);
      }
    }
    if (
      project.projectGmOpsThreadId &&
      db.getProjectGmToolsFingerprint(project.projectId, "ops") !== PROJECT_GM_TOOLS_FINGERPRINT
    ) {
      try {
        const res = await ensureOperationalProjectGmThread(room, db, project.projectId);
        if (res.created) rotated.push(res.threadId);
      } catch (err) {
        room.log.warn(`Could not rotate ops Project GM thread for ${project.projectId}: ${String(err)}`);
      }
    }
  }

  return rotated;
}

/**
 * Triggers Autopilot intake for a project's ultimate goal.
 * GM studies requirements, asks single/multi-select questions with recommendations if vague,
 * or breaks down and dispatches immediately when clear.
 */
export async function notifyDynamicPlanSync(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  reason: string,
): Promise<boolean> {
  const project = db.getProject(projectId);
  if (!project || project.pausedByOwner || project.intakeStatus === "idle") {
    return false;
  }
  const hasExistingGm =
    project.gmMode === "custom" ? Boolean(project.gmThreadId) : Boolean(db.getGmThreadId());
  if (!hasExistingGm) return false;
  try {
    const gm = await ensureProjectGmThread(room, db, projectId);
    const refs = db.listProjectReferenceImages(projectId);
    const refSummary = formatProjectReferencesForPrompt(refs);
    const msg = [
      `[DYNAMIC PLAN SYNC] Project: ${project.name} (${projectId})`,
      `Change: ${reason}`,
      project.ultimateGoal ? `Current goal:\n${project.ultimateGoal.slice(0, 1200)}` : "",
      refSummary ? `Current references:\n${refSummary.slice(0, 1200)}` : "",
      "Call hq_replan_project_scope to adjust remaining backlog tasks and subtasks dynamically if needed. Never alter or remove completed (done) tasks.",
    ]
      .filter(Boolean)
      .join("\n");
    await room.sdk.threads.send({
      threadId: gm.threadId,
      mode: "auto",
      input: [{ type: "text", text: msg, mentions: [] }],
    });
    return true;
  } catch (err) {
    room.log.warn(`Dynamic plan sync notify failed for ${projectId}: ${String(err)}`);
    return false;
  }
}

export async function startGoalAutopilot(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  opts?: { autoEnhance?: boolean; autoBreakdown?: boolean },
): Promise<{
  threadId: string;
  status: string;
  enhancedGoal: string;
  planSummary: {
    createdMilestones: number;
    createdTasks: number;
    createdSubtasks: number;
    updatedTasks: number;
    usedAi: boolean;
  } | null;
}> {
  const project = db.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  if (!project.ultimateGoal.trim()) {
    throw new Error("Please enter an ultimate goal first.");
  }

  let currentGoal = project.ultimateGoal.trim();
  const existingUnfinished = db
    .getSnapshot()
    .tasks.some((t) => t.projectId === projectId && t.stage !== "done");

  if (opts?.autoEnhance !== false) {
    const enhanced = await enhanceGoalWithAi(room, db, {
      projectId,
      rawGoal: currentGoal,
    });
    if (enhanced.usedAi && enhanced.enhancedGoal.trim() && enhanced.enhancedGoal !== currentGoal) {
      db.logActivity({
        projectId,
        taskId: null,
        actorSeatId: "seat_gm",
        kind: "goal_enhanced",
        summary: `Auto-enhanced goal for ${project.name} (original: ${currentGoal.slice(0, 120)}).`,
      });
      currentGoal = enhanced.enhancedGoal.trim();
      db.updateProjectProfile({ projectId, ultimateGoal: currentGoal });
    }
  }

  let planSummary: {
    createdMilestones: number;
    createdTasks: number;
    createdSubtasks: number;
    updatedTasks: number;
    usedAi: boolean;
  } | null = null;
  if (opts?.autoBreakdown !== false) {
    planSummary = await bootstrapGoalPlan(room, db, {
      projectId,
      goal: currentGoal,
      reconcileExisting: existingUnfinished,
    });
  }

  db.updateProjectProfile({ projectId, intakeStatus: "studying" });
  publishSnapshot(room, db);

  const refs = db.listProjectReferenceImages(projectId);
  const refBlock = formatProjectReferencesForPrompt(refs, { includeTextExcerpts: true });
  const projTasks = db
    .getSnapshot()
    .tasks.filter((t) => t.projectId === projectId)
    .slice(0, 20);
  const gm = await ensureProjectGmThread(room, db, projectId);
  const intakePrompt = [
    `[AUTOPILOT] ${project.name} (${project.projectId}) — Goal:\n${currentGoal}`,
    refBlock ? `Project references attached by owner:\n${refBlock}` : "",
    projTasks.length > 0
      ? `Current plan tasks (${projTasks.length}):\n${projTasks.map((t) => `- [${t.id}] (${t.stage}) ${t.title}`).join("\n")}`
      : "",
    "1. Inspect the repo, references, and generated plan briefly.",
    "2. If anything is vague, call hq_ask_owner_decision (single/multi, 3-5 choices, recommendedChoices, allowManual=true, category='requirements') and wait.",
    "3. Dynamically refine backlog tasks/subtasks via hq_replan_project_scope as progress and requirements evolve (never modify done tasks).",
    "4. Dispatch the first ready step automatically (Swarm is ON by default). Never emit thread-pages URLs and never mark tasks done.",
  ].filter(Boolean).join("\n\n");

  await room.sdk.threads.send({
    threadId: gm.threadId,
    mode: "auto",
    input: [{ type: "text", text: intakePrompt, mentions: [] }],
  });

  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "autopilot_started",
    summary: `Autopilot studying requirements for ${project.name}.`,
  });
  publishSnapshot(room, db);

  const latestProj = db.getProject(projectId);
  const hasBlockingReq = db
    .getSnapshot()
    .decisions.some(
      (d) =>
        d.projectId === projectId &&
        d.status === "open" &&
        d.blocking &&
        d.category === "requirements",
    );
  if (
    latestProj &&
    !latestProj.pausedByOwner &&
    !hasBlockingReq &&
    (latestProj.autonomyMode === "autopilot_gated" ||
      latestProj.autonomyMode === "full_autonomous")
  ) {
    scheduleAutoSwarmKick(room, db, projectId, 1500);
  }

  return {
    threadId: gm.threadId,
    status: "studying",
    enhancedGoal: currentGoal,
    planSummary,
  };
}

/**
 * Posts 3-5 non-blocking UI/UX design options, selects the best match via adaptive
 * taste learning (when designAutopilot is ON) or the recommended option, and lets
 * development continue immediately without waiting for the owner.
 */
export async function proposeDesignOptions(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    projectId: string;
    taskId?: string | null;
    prompt: string;
    options: DesignOption[];
  },
): Promise<{
  decision: ReturnType<CommandCenterDb["askDecision"]>;
  proceedWith: string;
  matchedTraits: string[];
  nonBlocking: true;
}> {
  const project = db.getProject(input.projectId);
  const taste = db.listTastePreferences();
  const { ranked, bestOption, matchedTraits } = rankDesignOptionsByTaste(
    input.options,
    taste,
    input.projectId,
  );
  const rec =
    project?.designAutopilot !== false && bestOption
      ? bestOption
      : input.options.find((o) => o.recommended) ?? input.options[0]!;
  const orderedOptions = ranked.map((r) => r.option);
  const proceedWith = rec.title;

  const isAr = db.getLocale() === "ar";
  const decision = db.askDecision({
    projectId: input.projectId,
    taskId: input.taskId ?? null,
    prompt: input.prompt,
    choices: orderedOptions.map((o) => o.title),
    recommendedChoices: [proceedWith],
    recommendation:
      matchedTraits.length > 0
        ? isAr
          ? `تم الاختيار تلقائياً حسب ذوقك المتعلّم (${matchedTraits.slice(0, 4).join("، ")}) — يستمر التطوير مباشرة ويمكنك تغييره في أي وقت.`
          : `Auto-selected via learned taste (${matchedTraits.slice(0, 4).join(", ")}). Development continues immediately.`
        : isAr
          ? "يتابع الفريق بالخيار الموصى به حالياً مع إبقاء هذه البطاقة مفتوحة لتغيير رأيك في أي وقت."
          : "Proceeding with recommended option while leaving this card open for changes.",
    selectionMode: "single",
    allowManual: true,
    category: "design",
    blocking: false,
    designOptions: orderedOptions,
    appliedChoice: proceedWith,
  });

  db.logActivity({
    projectId: input.projectId,
    taskId: input.taskId ?? null,
    actorSeatId: "seat_gm",
    kind: "design_proposed",
    summary: `Proposed ${orderedOptions.length} design options (non-blocking); proceeding with "${proceedWith}".`,
  });
  publishSnapshot(room, db);
  return { decision, proceedWith, matchedTraits, nonBlocking: true };
}

/**
 * Persists owner answers for one or more clarification/decision cards (single, multi, manual),
 * updates adaptive taste weights, notifies GM/workers on design changes, and automatically
 * resumes Autopilot on each project once its blocking requirements questions are answered.
 */
export async function submitDecisionAnswersAndResume(
  room: RoomPluginApi,
  db: CommandCenterDb,
  answers: Array<{ id: string; selectedChoices: string[]; manualAnswer?: string | null }>,
): Promise<{ resumedProjects: string[] }> {
  const byProject = new Map<string, string[]>();
  const designUpdates: Array<{ projectId: string; taskId: string | null; prompt: string; summary: string }> = [];

  for (const item of answers) {
    const selected = item.selectedChoices.map((s) => s.trim()).filter(Boolean);
    const manual = item.manualAnswer?.trim() || null;
    if (selected.length === 0 && !manual) continue;
    const summary = [
      ...selected,
      ...(manual ? [`Manual: ${manual}`] : []),
    ].join(", ");
    const card = db.answerDecision(item.id, summary, {
      selectedChoices: selected,
      manualAnswer: manual,
    });
    db.recordTasteFromDecision(card, selected, manual);

    if (card.projectId && (card.category === "design" || !card.blocking)) {
      const changed =
        Boolean(manual) ||
        (card.appliedChoice !== null &&
          selected.length > 0 &&
          !selected.includes(card.appliedChoice));
      if (changed) {
        designUpdates.push({
          projectId: card.projectId,
          taskId: card.taskId,
          prompt: card.prompt,
          summary,
        });
      }
      continue;
    }

    if (card.projectId) {
      const list = byProject.get(card.projectId) ?? [];
      list.push(`- ${card.prompt}\n  Answer: ${summary}`);
      byProject.set(card.projectId, list);
    }
  }

  const resumedProjects: string[] = [];
  const snap = db.getSnapshot();

  for (const upd of designUpdates) {
    const msg = [
      `[DESIGN CHOICE & TASTE UPDATE] Project: ${upd.projectId}`,
      `Question: ${upd.prompt}`,
      `Owner selection: ${upd.summary}`,
      "Update the active UI/UX direction smoothly to match this choice and remember the updated adaptive taste profile.",
    ].join("\n");
    try {
      const gm = await ensureProjectGmThread(room, db, upd.projectId);
      await room.sdk.threads.send({
        threadId: gm.threadId,
        mode: "auto",
        input: [{ type: "text", text: msg, mentions: [] }],
      });
      resumedProjects.push(upd.projectId);
    } catch (err) {
      room.log.warn(`Could not send design update to GM for ${upd.projectId}: ${String(err)}`);
    }
    if (upd.taskId) {
      const task = db.getTask(upd.taskId);
      if (task?.activeThreadId) {
        await room.sdk.threads
          .send({
            threadId: task.activeThreadId,
            mode: "auto",
            input: [{ type: "text", text: msg, mentions: [] }],
          })
          .catch(() => undefined);
      }
    }
  }

  for (const [projectId, lines] of byProject) {
    const stillOpenReq = snap.decisions.some(
      (d) =>
        d.projectId === projectId &&
        d.status === "open" &&
        d.blocking &&
        d.category === "requirements",
    );
    if (stillOpenReq) continue;
    const proj = db.getProject(projectId);
    if (!proj) continue;
    db.updateProjectProfile({ projectId, intakeStatus: "running" });
    try {
      const gm = await ensureProjectGmThread(room, db, projectId);
      const msg = [
        `[AUTOPILOT OWNER ANSWERS & DYNAMIC PLAN SYNC] ${proj.name} (${projectId}):`,
        ...lines,
        "Proceed now: update pending backlog tasks/subtasks dynamically via hq_replan_project_scope (never alter done tasks), create any missing tasks, and dispatch ready steps.",
      ].join("\n");
      await room.sdk.threads.send({
        threadId: gm.threadId,
        mode: "auto",
        input: [{ type: "text", text: msg, mentions: [] }],
      });
      if (!resumedProjects.includes(projectId)) resumedProjects.push(projectId);
    } catch (err) {
      room.log.warn(`Could not auto-resume GM for ${projectId}: ${String(err)}`);
    }
    await kickAutoSwarmQueue(room, db, projectId);
  }

  publishSnapshot(room, db);
  return { resumedProjects };
}

function buildStepPrompt(
  db: CommandCenterDb,
  task: TaskItem,
  step: PipelineStep | null,
  seat: AgentSeat | null,
  feedback?: string,
): string {
  const snapshot = db.getSnapshot();
  const project = snapshot.projects.find((p) => p.projectId === task.projectId);
  const refs = db.listProjectReferenceImages(task.projectId);
  const refBlock = formatProjectReferencesForPrompt(refs);
  const subtasks = snapshot.subtasks
    .filter((s) => s.taskId === task.id)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const pipeline =
    db.getPipeline(task.pipelineTemplateId) ?? db.getPipeline("pipe_standard");
  const nextStep = step ? pipeline?.steps[step.index + 1] ?? null : null;
  const isIntermediateAuto = Boolean(nextStep && nextStep.gate === "auto");
  const lines = [
    `# Task: ${task.title}`,
    `Project: ${project?.name ?? task.projectId} (${task.projectId})`,
    project?.ultimateGoal ? `Ultimate Goal:\n${project.ultimateGoal}` : "",
    refBlock ? `## Project References\n${refBlock}` : "",
    task.targetOutcome ? `Target Outcome: ${task.targetOutcome}` : "",
    task.description ? `Details:\n${task.description}` : "",
    step
      ? `\n## Pipeline Step ${step.index + 1}: ${step.name} (${seat?.name ?? step.roleHint})\n${step.promptTemplate}`
      : "",
    subtasks.length > 0
      ? `\n## Subtasks\n${subtasks.map((s) => `- [${s.id}] (${s.status}, ${s.ownerKind}) ${s.title}`).join("\n")}`
      : "",
    task.useSwarm !== false
      ? `\n## Swarm Mode (Default ON — up to ${Math.max(2, Math.min(6, task.swarmMaxAgents ?? 4))} agents + 1 checker)\nSplit independent pieces across parallel agents using:\n\`room-cli thread spawn --parent-self --project "$ROOM_PROJECT_ID" --environment "$ROOM_ENVIRONMENT_ID" --prompt-file PATH\`\nRules: distinct file ownership (no two agents on one file), 1 read-only checker verifying tests/requirements, max 2 fix rounds. On Windows, put each worker prompt in a file and pass \`--prompt-file PATH\`. If the step is tiny, handle it directly and state why.`
      : "",
    feedback ? `\n## Owner Revision Feedback\n${feedback}` : "",
    isIntermediateAuto
      ? `\nWhen finished with this step, record your factual summary via hq_worker_submit_evidence or hq_worker_progress — the pipeline will automatically advance to the next step (${nextStep!.name}). Do NOT mark the task done.`
      : "\nWhen finished, call hq_worker_submit_evidence with factual results/checks AND structured approval evidence: attachments (image screenshots for UI/visual changes, video recording if interactive, file/report paths for APKs/builds/reports), highlights (concise checks using Western digits 0-9), and caveats (any HOLD, simulation-only, or untested limits). Do NOT mark the task done — owner/critic review runs next.",
  ].filter(Boolean);
  return lines.join("\n");
}

/**
 * Dispatches one pipeline step for a task inside an isolated worktree (with safe fallback)
 * and hidden worker visibility by default.
 */
export async function dispatchTaskStep(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  opts?: { stepIndex?: number; feedback?: string; force?: boolean },
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.ownerKind === "human") {
    throw new Error("Human-owned tasks cannot be dispatched to an agent.");
  }

  const pipeline =
    db.getPipeline(task.pipelineTemplateId) ?? db.getPipeline("pipe_standard");
  const steps = pipeline?.steps ?? [];
  const stepIndex = Math.max(0, opts?.stepIndex ?? task.currentStepIndex);
  const step = steps[stepIndex] ?? null;

  if (dispatchingTaskIds.has(task.id)) {
    return task;
  }
  if (
    !opts?.feedback &&
    !opts?.force &&
    task.stage === "doing" &&
    task.activeThreadId &&
    stepIndex === task.currentStepIndex
  ) {
    return task;
  }

  if (step && step.gate === "owner") {
    const evCount = db.countEvidenceForTask(task.id);
    if (evCount === 0) {
      db.addEvidence({
        taskId: task.id,
        authorSeatId: task.assignedSeatId,
        kind: "report",
        summary: "Pipeline reached Owner Review gate.",
      });
    }
    const updated = db.updateTask(
      task.id,
      { stage: "review", currentStepIndex: stepIndex, lastError: null },
      "owner",
    );
    db.logActivity({
      projectId: task.projectId,
      taskId: task.id,
      actorSeatId: task.assignedSeatId,
      kind: "gate_review",
      summary: `Task moved to Review gate: ${task.title}`,
    });
    const project = db.getProject(task.projectId);
    if (
      project &&
      !project.pausedByOwner &&
      (project.autonomyMode === "autopilot_gated" ||
        project.autonomyMode === "full_autonomous")
    ) {
      await evaluateAndRouteReviewTask(room, db, task.id);
      return db.getTask(task.id) ?? updated;
    }
    publishSnapshot(room, db);
    return updated;
  }

  dispatchingTaskIds.add(task.id);
  try {
    const assignedSeat = task.assignedSeatId ? db.getSeat(task.assignedSeatId) : null;
    const stepSeat = step?.seatId ? db.getSeat(step.seatId) : null;
    const isProjectSpecialist =
      assignedSeat &&
      assignedSeat.scope === "project" &&
      !assignedSeat.archived &&
      assignedSeat.lifecycleStatus === "active";
    const specialistMatchesGate =
      isProjectSpecialist &&
      /\b(qa|test|verif|review|audit|security)\b|جودة|فحص|مراجع|تدقيق|أمان/i.test(
        `${assignedSeat.role} ${assignedSeat.specialty}`,
      );
    const useAssignedProjectSeat =
      isProjectSpecialist &&
      ((step?.seatId !== "seat_qa" && step?.seatId !== "seat_reviewer") ||
        specialistMatchesGate);
    const seat = useAssignedProjectSeat
      ? assignedSeat
      : (stepSeat ?? assignedSeat ?? db.getSeat("seat_builder"));

    const prompt = buildStepPrompt(db, task, step, seat, opts?.feedback);
    const execSpec = seat
      ? db.resolveSeatExecutionSpec(seat.id, task.projectId)
      : { choices: [] as ModelChoiceEntry[], permissionMode: null, source: "seat_auto" as const };
    const rawCandidates = execSpec.choices;
    const now = Date.now();
    const healthy = rawCandidates.filter((c) => db.isProviderHealthy(c.providerId, now));
    const unhealthy = rawCandidates.filter((c) => !db.isProviderHealthy(c.providerId, now));
    const candidates = healthy.length > 0 ? [...healthy, ...unhealthy] : rawCandidates;
    const sourceSuffix =
      execSpec.source === "project_custom"
        ? " [project override]"
        : execSpec.source === "project_auto"
          ? " [project auto]"
          : "";

    const attemptSpawn = async (
      environment:
        | { type: "reuse"; environmentId: string }
        | { type: "project-default" }
        | {
            type: "host";
            workspace: {
              type: "managed-worktree";
              baseBranch: { kind: "default" };
            };
          },
    ) => {
      if (candidates.length === 0) {
        const spawned = await room.sdk.threads.spawn({
          projectId: task.projectId,
          environment,
          title: `${step ? `[${step.name}] ` : ""}${task.title.slice(0, 80)}`,
          visibility: task.threadVisibility,
          ...(execSpec.permissionMode
            ? { permissionMode: execSpec.permissionMode as PluginProviderPermissionMode }
            : {}),
          pluginMetadata: {
            boardRole: "worker",
            taskId: task.id,
            projectId: task.projectId,
            seatId: seat?.id ?? "seat_builder",
            stepIndex,
            useSwarm: task.useSwarm,
            swarmMaxAgents: task.swarmMaxAgents,
          },
          prompt,
        });
        return { spawned, usedLabel: `auto${sourceSuffix}` };
      }

      let lastErr: unknown = null;
      for (const choice of candidates) {
        try {
          const spawned = await room.sdk.threads.spawn({
            projectId: task.projectId,
            environment,
            title: `${step ? `[${step.name}] ` : ""}${task.title.slice(0, 80)}`,
            visibility: task.threadVisibility,
            ...entryExecutionOptions(choice, execSpec.permissionMode),
            pluginMetadata: {
              boardRole: "worker",
              taskId: task.id,
              projectId: task.projectId,
              seatId: seat?.id ?? "seat_builder",
              stepIndex,
              useSwarm: task.useSwarm,
              swarmMaxAgents: task.swarmMaxAgents,
            },
            prompt,
          });
          return {
            spawned,
            usedLabel: `${choice.providerId}/${choice.model} (${choice.reasoningLevel})${sourceSuffix}`,
          };
        } catch (err) {
          lastErr = err;
          room.log.warn(
            `Model ${choice.providerId}/${choice.model} failed for ${seat?.id}, trying next pool fallback: ${String(err)}`,
          );
        }
      }
      throw lastErr ?? new Error("All models in seat pool failed to spawn.");
    };

    let spawnedResult;
    if (task.environmentId) {
      spawnedResult = await attemptSpawn({
        type: "reuse",
        environmentId: task.environmentId,
      });
    } else {
      try {
        spawnedResult = await attemptSpawn({
          type: "host",
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "default" },
          },
        });
      } catch (err) {
        room.log.warn(
          `managed-worktree unavailable for ${task.projectId}, falling back to project-default: ${String(err)}`,
        );
        spawnedResult = await attemptSpawn({ type: "project-default" });
      }
    }
    const spawned = spawnedResult.spawned;
    const usedModelLabel = spawnedResult.usedLabel;

    const updated = db.updateTask(
      task.id,
      {
        stage: "doing",
        assignedSeatId: seat?.id ?? task.assignedSeatId,
        currentStepIndex: stepIndex,
        activeThreadId: spawned.id,
        environmentId: spawned.environmentId ?? task.environmentId,
        lastError: null,
      },
      "owner",
    );

    db.logActivity({
      projectId: task.projectId,
      taskId: task.id,
      actorSeatId: seat?.id ?? null,
      kind: "step_dispatched",
      summary: `Dispatched ${step?.name ?? `step ${stepIndex + 1}`} (${seat?.name ?? "agent"}, ${usedModelLabel}, ${task.useSwarm ? `Swarm x${task.swarmMaxAgents}` : "Single agent"}, ${task.threadVisibility}).`,
    });
    publishSnapshot(room, db);
    return updated;
  } finally {
    dispatchingTaskIds.delete(task.id);
  }
}

export async function stopTaskAgent(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.activeThreadId) {
    try {
      await room.sdk.threads.stop({ threadId: task.activeThreadId });
    } catch (err) {
      room.log.warn(`threads.stop failed for ${task.activeThreadId}: ${String(err)}`);
    }
  }
  const updated = db.updateTask(task.id, { stage: "blocked" }, "owner");
  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "agent_stopped",
    summary: `Stopped active agent for task: ${task.title}`,
  });
  publishSnapshot(room, db);
  return updated;
}

export async function toggleTaskThreadVisibility(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  visibility: ThreadVisibility,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.activeThreadId) {
    await room.sdk.threads.update({ threadId: task.activeThreadId, visibility });
  }
  const updated = db.updateTask(task.id, { threadVisibility: visibility }, "owner");
  publishSnapshot(room, db);
  return updated;
}

/**
 * Owner-only approval gate: moves a task from review (or doing) to done (100%).
 * Requires at least one evidence entry or explicit owner approval note.
 */
export async function approveTask(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  note?: string,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const evCount = db.countEvidenceForTask(task.id);
  const trimmedNote = note?.trim() ?? "";

  if (evCount === 0 && !trimmedNote) {
    let hasLiveDiff = false;
    if (task.environmentId) {
      try {
        const diff = await room.sdk.environments.diffFiles({
          environmentId: task.environmentId,
          target: "uncommitted",
        });
        hasLiveDiff = "files" in diff && Array.isArray(diff.files) && diff.files.length > 0;
      } catch {
        hasLiveDiff = false;
      }
    }
    if (!hasLiveDiff) {
      throw new Error("EVIDENCE_REQUIRED");
    }
  }

  if (trimmedNote) {
    db.addEvidence({
      taskId: task.id,
      authorSeatId: null,
      kind: "report",
      summary: `Owner approved: ${trimmedNote.slice(0, 200)}`,
      details: trimmedNote,
    });
  }

  if (task.activeThreadId && task.threadVisibility === "hidden") {
    try {
      await room.sdk.threads.stop({ threadId: task.activeThreadId });
    } catch {
      // Already stopped.
    }
  }

  const updated = db.updateTask(
    task.id,
    { stage: "done", progressPct: 100, approvalSource: "owner", lastError: null },
    "owner",
  );
  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: null,
    kind: "task_approved",
    summary: `Owner approved task: ${task.title}`,
  });
  publishSnapshot(room, db);
  await checkAndCloseCompletedMilestones(room, db, updated.projectId);
  await checkGmWaitingHoldsForProject(
    room,
    db,
    updated.projectId,
    `Task completed: ${updated.title}`,
  );
  await kickAutoSwarmQueue(room, db, updated.projectId);
  return updated;
}

export async function pauseOrResumeProject(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string | null,
  paused: boolean,
  stopActive = false,
): Promise<void> {
  const snap = db.getSnapshot();
  const targets = projectId
    ? snap.projects.filter((p) => p.projectId === projectId)
    : snap.projects;
  for (const proj of targets) {
    const restoreAutoAdvance =
      !paused &&
      proj.autonomyMode !== "supervised" &&
      !proj.autoAdvancePipeline;
    db.updateProjectProfile({
      projectId: proj.projectId,
      pausedByOwner: paused,
      ...(restoreAutoAdvance ? { autoAdvancePipeline: true } : {}),
    });
    if (paused) {
      const timer = scheduledKickTimers.get(proj.projectId);
      if (timer) {
        clearTimeout(timer);
        scheduledKickTimers.delete(proj.projectId);
      }
      if (stopActive) {
        const running = snap.tasks.filter(
          (t) => t.projectId === proj.projectId && t.stage === "doing" && t.activeThreadId,
        );
        for (const t of running) {
          await room.sdk.threads.stop({ threadId: t.activeThreadId! }).catch(() => undefined);
        }
      }
    }
    db.logActivity({
      projectId: proj.projectId,
      taskId: null,
      actorSeatId: null,
      kind: paused ? "project_paused" : "project_resumed",
      summary: paused
        ? `Owner paused autonomous work on ${proj.name}.`
        : `Owner resumed autonomous work on ${proj.name}.`,
    });
  }
  publishSnapshot(room, db);
  if (!paused) {
    await kickAutoSwarmQueue(room, db, projectId);
  }
}

export async function reopenAutoApprovedTask(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  reason?: string,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const updated = db.updateTask(
    task.id,
    {
      stage: "review",
      progressPct: 90,
      approvalSource: "none",
      criticVerdict: "escalate_owner",
      criticSummary: reason?.trim() || "Reopened by owner from auto-approval.",
    },
    "owner",
  );
  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: null,
    kind: "task_reopened",
    summary: `Owner reopened auto-approved task: ${task.title}`,
  });
  publishSnapshot(room, db);
  return updated;
}

export async function getLiveDeskSnapshot(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId?: string | null,
) {
  const snap = db.getSnapshot();
  const activeTasks = snap.tasks.filter(
    (t) =>
      t.stage === "doing" &&
      t.ownerKind === "agent" &&
      (!projectId || t.projectId === projectId),
  );
  const threadIds = activeTasks
    .map((t) => t.activeThreadId)
    .filter((id): id is string => Boolean(id));
  const descendantsByThread = new Map<string, string[]>();
  if (threadIds.length > 0 && typeof room.sdk.threads.experimental_listDescendants === "function") {
    try {
      const desc = await room.sdk.threads.experimental_listDescendants({
        threadIds,
        includeHidden: true,
      });
      for (const row of desc.threads ?? []) {
        descendantsByThread.set(row.threadId, row.descendantIds ?? []);
      }
    } catch {
      // Fallback gracefully if host method unavailable.
    }
  }

  const now = Date.now();
  const threadStartById = new Map<string, number>();
  if (threadIds.length > 0 && typeof room.sdk.threads.get === "function") {
    const settled = await Promise.allSettled(
      threadIds.map((threadId) => room.sdk.threads.get({ threadId })),
    );
    settled.forEach((res, idx) => {
      if (res.status !== "fulfilled" || !res.value) return;
      const rawCreated = (res.value as unknown as { createdAt?: unknown }).createdAt;
      let ms: number | null = null;
      if (typeof rawCreated === "number" && Number.isFinite(rawCreated)) {
        ms = rawCreated;
      } else if (typeof rawCreated === "string") {
        const parsed = Date.parse(rawCreated);
        if (Number.isFinite(parsed)) ms = parsed;
      }
      if (ms !== null && ms > 0) {
        threadStartById.set(threadIds[idx]!, ms);
      }
    });
  }
  const seatById = new Map(snap.seats.map((s) => [s.id, s]));
  const pipeById = new Map(snap.pipelines.map((p) => [p.id, p]));
  const projectById = new Map(snap.projects.map((p) => [p.projectId, p]));

  const activeSwarms = activeTasks.map((t) => {
    const seat = t.assignedSeatId ? seatById.get(t.assignedSeatId) : null;
    const pipe = pipeById.get(t.pipelineTemplateId);
    const step = pipe?.steps[t.currentStepIndex];
    const descendantIds = t.activeThreadId ? descendantsByThread.get(t.activeThreadId) ?? [] : [];
    const startedAt =
      (t.activeThreadId ? threadStartById.get(t.activeThreadId) : undefined) ??
      t.updatedAt;
    return {
      taskId: t.id,
      projectId: t.projectId,
      projectName: projectById.get(t.projectId)?.name ?? t.projectId,
      title: t.title,
      seatName: seat?.name ?? t.ownerKind,
      stage: t.stage,
      stepLabel: step
        ? `${step.name} ${t.currentStepIndex + 1}/${pipe?.steps.length ?? 1}`
        : `${t.currentStepIndex + 1}/${pipe?.steps.length ?? 1}`,
      useSwarm: t.useSwarm,
      swarmMaxAgents: t.swarmMaxAgents,
      activeThreadId: t.activeThreadId,
      descendantCount: descendantIds.length,
      descendantIds,
      elapsedSec: Math.max(0, Math.round((now - startedAt) / 1000)),
      lastHeartbeatAt: t.lastHeartbeatAt,
      riskLevel: t.riskLevel,
    };
  });

  const latestBrief = projectId
    ? snap.executiveBriefs.find((b) => b.projectId === projectId) ?? null
    : snap.executiveBriefs.find((b) => b.projectId === null) ?? null;

  return {
    activeSwarms,
    providerHealth: snap.providerHealth,
    latestBrief,
    lastWatchdogRunAt: snap.lastWatchdogRunAt,
  };
}

/**
 * Approves multiple review/doing tasks in one batch click, collecting successes & failures cleanly.
 */
export async function approveTasksBatch(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskIds: readonly string[],
  note?: string,
): Promise<{ approvedIds: string[]; failedIds: string[] }> {
  const approvedIds: string[] = [];
  const failedIds: string[] = [];
  for (const id of taskIds) {
    try {
      await approveTask(room, db, id, note);
      approvedIds.push(id);
    } catch (err) {
      room.log.warn(`Batch approve failed for ${id}: ${String(err)}`);
      failedIds.push(id);
    }
  }
  return { approvedIds, failedIds };
}

/**
 * Dispatches eligible backlog agent tasks on explicit owner request (`تشغيل المتبقي`),
 * respecting maxConcurrentSwarms caps.
 */
export async function kickProjectQueueExplicit(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId?: string | null,
): Promise<string[]> {
  const snap = db.getSnapshot();
  const targets = projectId
    ? snap.projects.filter((p) => p.projectId === projectId)
    : snap.projects;
  const startedIds: string[] = [];

  for (const project of targets) {
    if (project.pausedByOwner) continue;
    if (project.autonomyMode !== "supervised" && !project.autoAdvancePipeline) {
      db.updateProjectProfile({
        projectId: project.projectId,
        autoAdvancePipeline: true,
      });
    }
    const projectTasks = snap.tasks.filter((t) => t.projectId === project.projectId);
    const doingCount = projectTasks.filter(
      (t) => t.stage === "doing" && t.ownerKind === "agent",
    ).length;
    const cap = Math.max(1, Math.min(4, project.maxConcurrentSwarms || DEFAULT_MAX_CONCURRENT_SWARMS));
    const slots = cap - doingCount;
    if (slots <= 0) continue;

    const candidates = projectTasks
      .filter(
        (t) =>
          t.stage === "backlog" &&
          t.ownerKind === "agent" &&
          !dispatchingTaskIds.has(t.id),
      )
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

    const eligible: TaskItem[] = [];
    for (const candidate of candidates) {
      if (eligible.length >= slots) break;
      if (candidate.activeThreadId) {
        if (await isThreadLive(room, candidate.activeThreadId)) {
          continue;
        }
        db.updateTask(candidate.id, { activeThreadId: null }, "owner");
      }
      eligible.push(candidate);
    }

    for (const candidate of eligible) {
      try {
        await dispatchTaskStep(room, db, candidate.id);
        startedIds.push(candidate.id);
      } catch (err) {
        room.log.warn(`Explicit queue kick failed for ${candidate.id}: ${String(err)}`);
      }
    }
  }

  if (startedIds.length > 0) publishSnapshot(room, db);
  return startedIds;
}

export async function requestTaskChanges(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  feedback: string,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const cleanFeedback = feedback.trim();
  if (!cleanFeedback) throw new Error("Revision feedback is required.");

  db.addEvidence({
    taskId: task.id,
    authorSeatId: null,
    kind: "report",
    summary: `Owner requested changes: ${cleanFeedback.slice(0, 200)}`,
    details: cleanFeedback,
  });

  const pipeline =
    db.getPipeline(task.pipelineTemplateId) ?? db.getPipeline("pipe_standard");
  const steps = pipeline?.steps ?? [];
  const implIdx = steps.findIndex(
    (s) => s.gate !== "owner" && /implement|build/i.test(s.name),
  );
  const targetStepIdx = implIdx >= 0 ? implIdx : 0;

  return dispatchTaskStep(room, db, task.id, {
    stepIndex: targetStepIdx,
    feedback: cleanFeedback,
  });
}

/**
 * Handles Cloudroom thread lifecycle events for worker threads owned by Command Center.
 * Always stops finished hidden workers to prevent resource leaks.
 */
export async function handleThreadEvent(
  room: RoomPluginApi,
  db: CommandCenterDb,
  kind: "idle" | "failed" | "attention",
  threadId: string,
  errorText?: string,
): Promise<void> {
  const task = db.findTaskByThreadId(threadId);
  if (!task) {
    if (kind === "idle") {
      await handleEscalationAgentIdle(room, db, threadId);
      const execGmId = db.getGmThreadId();
      if (execGmId && threadId === execGmId) {
        if (db.getGmThreadToolsFingerprint() !== GM_TOOLS_FINGERPRINT) {
          await rotateStaleGmThreadsIfIdle(room, db);
        }
        for (const timer of scheduledKickTimers.values()) clearTimeout(timer);
        scheduledKickTimers.clear();
        await kickAutoSwarmQueue(room, db, null);
        return;
      }
      const proj = db.getSnapshot().projects.find((p) => p.gmThreadId === threadId);
      if (proj) {
        if (
          proj.gmMode === "custom" &&
          db.getProjectGmToolsFingerprint(proj.projectId, "custom") !== GM_TOOLS_FINGERPRINT
        ) {
          await rotateStaleGmThreadsIfIdle(room, db);
        }
        const timer = scheduledKickTimers.get(proj.projectId);
        if (timer) {
          clearTimeout(timer);
          scheduledKickTimers.delete(proj.projectId);
        }
        await kickAutoSwarmQueue(room, db, proj.projectId);
      }
    }
    return;
  }

  if (kind === "attention") {
    const project = db.getProject(task.projectId);
    if (project?.pausedByOwner) {
      db.logActivity({
        projectId: task.projectId,
        taskId: task.id,
        actorSeatId: task.assignedSeatId,
        kind: "waiting_input",
        summary: `Agent needs input on: ${task.title}`,
      });
      publishSnapshot(room, db);
      return;
    }
    await raiseWorkerObstacle(room, db, {
      taskId: task.id,
      summary: `Agent requested input on: ${task.title}`,
      source: "waiting_input",
    });
    return;
  }

  if (kind === "failed") {
    if (task.threadVisibility === "hidden") {
      try {
        await room.sdk.threads.stop({ threadId });
      } catch {
        // Ignore stop errors.
      }
    }
    const project = db.getProject(task.projectId);
    const errMsg = (errorText ?? "Worker turn failed.").slice(0, 1000);
    if (project?.pausedByOwner) {
      db.updateTask(
        task.id,
        { stage: "blocked", lastError: errMsg },
        "owner",
      );
      publishSnapshot(room, db);
      return;
    }
    await raiseWorkerObstacle(room, db, {
      taskId: task.id,
      summary: errMsg.slice(0, 300),
      details: errMsg,
      source: "thread_failed",
    });
    await kickAutoSwarmQueue(room, db, task.projectId);
    return;
  }

  // kind === "idle"
  let outputText = "";
  try {
    const out = await room.sdk.threads.output({ threadId });
    outputText = (out?.output ?? "").trim();
  } catch {
    outputText = "";
  } finally {
    if (task.threadVisibility === "hidden") {
      try {
        await room.sdk.threads.stop({ threadId });
      } catch {
        // Ignore stop errors on already-idle hidden worker.
      }
    }
  }

  const freshTask = db.getTask(task.id);
  if (!freshTask || freshTask.stage === "done" || freshTask.stage === "blocked") {
    publishSnapshot(room, db);
    return;
  }

  if (outputText) {
    const freshProject = db.getProject(freshTask.projectId);
    const extractedAtts = extractAttachmentsFromText(outputText, {
      projectRoot: freshProject?.sourcePath ?? null,
    });
    const extractedNotes = extractHighlightsAndCaveats(outputText);
    const existingEv = db.listEvidenceForTask(freshTask.id);
    if (existingEv.length === 0) {
      db.addEvidence({
        taskId: freshTask.id,
        authorSeatId: freshTask.assignedSeatId,
        kind: "report",
        summary: outputText.slice(0, 220),
        details: outputText.slice(0, 7500),
        attachments: extractedAtts,
        highlights: extractedNotes.highlights,
        caveats: extractedNotes.caveats,
      });
    } else if (
      extractedAtts.length > 0 ||
      extractedNotes.highlights.length > 0 ||
      extractedNotes.caveats.length > 0
    ) {
      const latest = existingEv[0]!;
      db.enrichEvidence(latest.id, {
        attachments: mergeAttachments(latest.attachments, extractedAtts),
        highlights: [...new Set([...latest.highlights, ...extractedNotes.highlights])].slice(0, 8),
        caveats: [...new Set([...latest.caveats, ...extractedNotes.caveats])].slice(0, 6),
      });
    }
  }

  const project = db.getProject(freshTask.projectId);
  const pipeline =
    db.getPipeline(freshTask.pipelineTemplateId) ?? db.getPipeline("pipe_standard");
  const steps = pipeline?.steps ?? [];
  const nextIndex = freshTask.currentStepIndex + 1;
  const nextStep = steps[nextIndex] ?? null;

  if (
    freshTask.stage === "doing" &&
    project?.autoAdvancePipeline !== false &&
    nextStep &&
    nextStep.gate === "auto"
  ) {
    await dispatchTaskStep(room, db, freshTask.id, { stepIndex: nextIndex });
    return;
  }

  if (freshTask.stage === "doing") {
    if (db.countEvidenceForTask(freshTask.id) === 0) {
      db.addEvidence({
        taskId: freshTask.id,
        authorSeatId: freshTask.assignedSeatId,
        kind: "report",
        summary: "Worker completed step; awaiting owner review.",
      });
    }
    db.updateTask(
      freshTask.id,
      {
        stage: "review",
        currentStepIndex: nextStep ? nextIndex : freshTask.currentStepIndex,
        progressPct: Math.max(freshTask.progressPct, 90),
      },
      "owner",
    );

    const canRunCritic =
      project &&
      !project.pausedByOwner &&
      (project.autonomyMode === "autopilot_gated" ||
        project.autonomyMode === "full_autonomous");

    if (canRunCritic) {
      await evaluateAndRouteReviewTask(room, db, freshTask.id);
      return;
    }

    db.updateTask(
      freshTask.id,
      { reviewLane: "owner", reviewLaneEnteredAt: Date.now() },
      "owner",
    );
    db.logActivity({
      projectId: freshTask.projectId,
      taskId: freshTask.id,
      actorSeatId: freshTask.assignedSeatId,
      kind: "ready_for_review",
      summary: `Ready for owner review: ${freshTask.title}`,
    });
    const reviewProject = db.getProject(freshTask.projectId);
    room.realtime.publish("owner-attention", {
      kind: "approval",
      projectId: freshTask.projectId,
      projectName: reviewProject?.name ?? freshTask.projectId,
      taskId: freshTask.id,
      title: freshTask.title,
      reason: db.getLocale() === "ar" ? "جاهزة لاعتمادك" : "Ready for your approval",
      createdAt: Date.now(),
    });
    publishSnapshot(room, db);
    await kickAutoSwarmQueue(room, db, freshTask.projectId);
    return;
  }

  publishSnapshot(room, db);
}

/* ── Executive Governance & Zero-Blame Review Router (v5.3) ──────────────── */

async function notifyGmReviewTask(
  room: RoomPluginApi,
  db: CommandCenterDb,
  task: TaskItem,
  lane: "gm_review" | "executive_review",
  reason: string,
  ownerNote?: string,
): Promise<void> {
  const project = db.getProject(task.projectId);
  const tag =
    lane === "executive_review"
      ? "[EXECUTIVE GM TECHNICAL REVIEW]"
      : "[GM TECHNICAL REVIEW]";
  const msg = [
    `${tag} Project: ${project?.name ?? task.projectId} (${task.projectId})`,
    `Task: ${task.id} — ${task.title} (risk=${task.riskLevel})`,
    `Reason routed to you: ${reason}`,
    task.criticSummary ? `Critic summary: ${task.criticSummary}` : "",
    ownerNote ? `Owner note: ${ownerNote}` : "",
    "Inspect factual evidence and call hq_gm_review_task with one of: approve_technical (verified internal work ONLY; never real spend/live deploy/hardware-keys/legal/HOLD failure), request_revision (to fix HOLD/gaps), defer_waiting (blocked on dependencies), or escalate_owner_decision (ONLY for genuine owner categories in plain non-technical Arabic with 3 clear choices).",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const target =
      lane === "executive_review"
        ? await ensureExecutiveGmThread(room, db)
        : await ensureProjectGmThread(room, db, task.projectId);
    await room.sdk.threads.send({
      threadId: target.threadId,
      mode: "auto",
      input: [{ type: "text", text: msg, mentions: [] }],
    });
  } catch (err) {
    room.log.warn(`Could not notify ${lane} for ${task.id}: ${String(err)}`);
  }
}

export async function evaluateAndRouteReviewTask(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  opts?: { skipGmNotify?: boolean },
): Promise<{
  outcome: "auto_approved" | "revision" | "gm_review" | "executive_review" | "owner_review";
}> {
  const latestTask = db.getTask(taskId);
  if (!latestTask || latestTask.stage !== "review") {
    return { outcome: "owner_review" };
  }
  const isAr = db.getLocale() === "ar";
  const project = db.getProject(latestTask.projectId);
  if (!project || project.pausedByOwner || project.autonomyMode === "supervised") {
    db.updateTask(
      latestTask.id,
      { reviewLane: "owner", reviewLaneEnteredAt: Date.now() },
      "owner",
    );
    room.realtime.publish("owner-attention", {
      kind: "approval",
      projectId: latestTask.projectId,
      projectName: project?.name ?? latestTask.projectId,
      taskId: latestTask.id,
      title: latestTask.title,
      reason: isAr ? "جاهزة لاعتمادك" : "Ready for your approval",
      createdAt: Date.now(),
    });
    publishSnapshot(room, db);
    return { outcome: "owner_review" };
  }

  const evidence = db.listEvidenceForTask(latestTask.id);
  const gate = classifyOwnerBusinessGate({ ...latestTask, ar: isAr });
  const verdict = await evaluateTaskWithCritic(room, db, latestTask);
  db.updateTask(
    latestTask.id,
    {
      criticVerdict: verdict.verdict,
      criticSummary: verdict.summary,
    },
    "owner",
  );

  const holdInfo = detectHoldOrIncompleteEvidence({
    title: latestTask.title,
    criticSummary: verdict.summary,
    criticVerdict: verdict.verdict,
    evidenceSummaries: evidence.map((e) => e.summary),
    caveats: evidence.flatMap((e) => e.caveats),
    ar: isAr,
  });

  // Case A: Safe automatic approval (strictly internal, non-HOLD, verified pass).
  const allowAutoApprove =
    !gate.requiresOwner &&
    !holdInfo.isHold &&
    (project.autonomyMode === "autopilot_gated"
      ? verdict.verdict === "pass" &&
        verdict.confidence >= 80 &&
        isRiskWithinAutoCap(latestTask.riskLevel, project.autoApproveMaxRisk)
      : verdict.verdict === "pass" &&
        verdict.confidence >= 75 &&
        latestTask.riskLevel !== "critical");

  if (allowAutoApprove) {
    db.updateTask(
      latestTask.id,
      {
        stage: "done",
        progressPct: 100,
        approvalSource: "auto_critic",
        reviewLane: "owner",
        approvedBySeatId: "seat_reviewer",
        approvalAuditNote: verdict.summary.slice(0, 600),
        reviewLaneEnteredAt: null,
        lastError: null,
      },
      "owner",
    );
    db.logActivity({
      projectId: latestTask.projectId,
      taskId: latestTask.id,
      actorSeatId: "seat_reviewer",
      kind: "task_auto_approved",
      summary: `AI Critic auto-approved (${verdict.confidence}%, ${latestTask.riskLevel}): ${latestTask.title}`,
    });
    publishSnapshot(room, db);
    await checkAndCloseCompletedMilestones(room, db, latestTask.projectId);
    await checkGmWaitingHoldsForProject(
      room,
      db,
      latestTask.projectId,
      `Task auto-approved: ${latestTask.title}`,
    );
    await kickAutoSwarmQueue(room, db, latestTask.projectId);
    return { outcome: "auto_approved" };
  }

  // Case B: Bounded self-revision when Critic finds fixable gaps.
  if (
    verdict.verdict === "revise" &&
    latestTask.autoRevisionCount < project.maxAutoRevisions
  ) {
    const nextRev = latestTask.autoRevisionCount + 1;
    db.updateTask(
      latestTask.id,
      { autoRevisionCount: nextRev, reviewLane: "owner", reviewLaneEnteredAt: null },
      "owner",
    );
    db.logActivity({
      projectId: latestTask.projectId,
      taskId: latestTask.id,
      actorSeatId: "seat_reviewer",
      kind: "critic_revision",
      summary: `AI Critic requested self-revision (${nextRev}/${project.maxAutoRevisions}): ${latestTask.title}`,
    });
    await requestTaskChanges(
      room,
      db,
      latestTask.id,
      `AI Critic revision (${nextRev}/${project.maxAutoRevisions}): ${verdict.gaps.join("; ") || verdict.summary}`,
    );
    return { outcome: "revision" };
  }

  // Case C: Executive Technical Shield (full_autonomous ONLY).
  // Internal technical work OR HOLD/incomplete tasks NEVER burden the human owner.
  if (
    project.autonomyMode === "full_autonomous" &&
    (!gate.requiresOwner || holdInfo.isHold)
  ) {
    const lane: "gm_review" | "executive_review" =
      latestTask.riskLevel === "critical" ||
      latestTask.riskLevel === "high" ||
      holdInfo.isHold
        ? "executive_review"
        : "gm_review";
    const reason = holdInfo.isHold
      ? holdInfo.reason
      : verdict.summary ||
        (isAr
          ? "مراجعة تقنية داخلية في وضع الاستقلالية الكاملة."
          : "Internal technical review in full autonomous mode.");
    db.updateTask(
      latestTask.id,
      {
        stage: "review",
        reviewLane: lane,
        reviewLaneEnteredAt: Date.now(),
        lastError: holdInfo.isHold ? holdInfo.reason : latestTask.lastError,
      },
      "owner",
    );
    db.logActivity({
      projectId: latestTask.projectId,
      taskId: latestTask.id,
      actorSeatId: "seat_gm",
      kind: "routed_to_gm_review",
      summary: `Shielded owner — routed to ${lane}: ${latestTask.title}`,
    });
    publishSnapshot(room, db);
    if (!opts?.skipGmNotify) {
      await notifyGmReviewTask(room, db, db.getTask(latestTask.id)!, lane, reason);
    }
    await kickAutoSwarmQueue(room, db, latestTask.projectId);
    return { outcome: lane };
  }

  // Case D: Genuine Owner Gate (autopilot_gated above cap, or ready exclusive owner gate).
  db.updateTask(
    latestTask.id,
    {
      stage: "review",
      reviewLane: "owner",
      reviewLaneEnteredAt: Date.now(),
    },
    "owner",
  );
  db.logActivity({
    projectId: latestTask.projectId,
    taskId: latestTask.id,
    actorSeatId: latestTask.assignedSeatId,
    kind: "owner_gate",
    summary: `Escalated to Owner Gate (${latestTask.riskLevel}): ${latestTask.title}`,
  });
  const plainReason = humanizeTechnicalText(
    gate.requiresOwner ? gate.reason : verdict.summary,
    isAr,
  ).plain;
  room.realtime.publish("owner-attention", {
    kind: "approval",
    projectId: latestTask.projectId,
    projectName: project.name,
    taskId: latestTask.id,
    title: latestTask.title,
    reason: plainReason || (isAr ? "جاهزة لاعتمادك" : "Ready for your approval"),
    createdAt: Date.now(),
  });
  publishSnapshot(room, db);
  await kickAutoSwarmQueue(room, db, latestTask.projectId);
  return { outcome: "owner_review" };
}

export async function delegateTaskToExecutiveGm(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
  ownerNote?: string,
): Promise<TaskItem> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const updated = db.updateTask(
    task.id,
    {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: Date.now(),
    },
    "owner",
  );
  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: "seat_gm",
    kind: "delegated_to_executive_gm",
    summary: `Owner delegated technical review to Executive GM: ${task.title}`,
  });
  publishSnapshot(room, db);
  await notifyGmReviewTask(
    room,
    db,
    updated,
    "executive_review",
    "فوّض المالك هذه البطاقة التقنية إليك لتحمّل المراجعة والقرار.",
    ownerNote,
  );
  return updated;
}

/**
 * One-time / on-demand Executive Shield sweep (Decision 2. أ):
 * - Auto-approves verified internal `critic=pass` tasks without HOLD/failures.
 * - Routes technical or HOLD review tasks in `full_autonomous` projects to GM/Executive GM.
 * - Sends ONE consolidated digest per project to Executive GM (zero prompt spam).
 * - Sanitizes jargon from any open L3 human escalations while keeping `rawDetails`.
 */
export async function retriageFullAutonomousReviews(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: { projectId?: string | null; notifyGm?: boolean },
): Promise<{
  autoApprovedIds: string[];
  routedToGmIds: string[];
  keptForOwnerIds: string[];
}> {
  const autoApprovedIds: string[] = [];
  const routedToGmIds: string[] = [];
  const keptForOwnerIds: string[] = [];
  const batchByProject = new Map<string, TaskItem[]>();

  const snap = db.getSnapshot();
  const isAr = snap.locale === "ar";
  const reviewTasks = snap.tasks.filter(
    (t) => t.stage === "review" && (!opts?.projectId || t.projectId === opts.projectId),
  );

  for (const task of reviewTasks) {
    const project = db.getProject(task.projectId);
    if (!project || project.pausedByOwner || project.autonomyMode !== "full_autonomous") {
      keptForOwnerIds.push(task.id);
      continue;
    }

    const evidence = db.listEvidenceForTask(task.id);
    const gate = classifyOwnerBusinessGate(task);
    const holdInfo = detectHoldOrIncompleteEvidence({
      title: task.title,
      criticSummary: task.criticSummary,
      criticVerdict: task.criticVerdict,
      evidenceSummaries: evidence.map((e) => e.summary),
      caveats: evidence.flatMap((e) => e.caveats),
    });
    const siblings = snap.tasks.filter((s) => s.projectId === task.projectId);
    const resolution = classifyExecutiveReviewResolution({
      task,
      project,
      evidenceSummaries: evidence.map((e) => e.summary),
      caveats: evidence.flatMap((e) => e.caveats),
      siblingTasks: siblings,
      ar: isAr,
    });

    if (resolution.action === "auto_approve") {
      db.updateTask(
        task.id,
        {
          stage: "done",
          progressPct: 100,
          approvalSource: "auto_critic",
          reviewLane: "owner",
          approvedBySeatId: "seat_reviewer",
          approvalAuditNote:
            task.criticSummary || resolution.reason || "Auto-approved verified internal task via Executive Shield triage.",
          reviewLaneEnteredAt: null,
          lastError: null,
        },
        "owner",
      );
      db.logActivity({
        projectId: task.projectId,
        taskId: task.id,
        actorSeatId: "seat_reviewer",
        kind: "task_auto_approved",
        summary: `Executive Shield auto-approved verified task: ${task.title}`,
      });
      autoApprovedIds.push(task.id);
      continue;
    }

    if (resolution.action === "auto_defer_dependency") {
      db.updateTask(
        task.id,
        {
          stage: "blocked",
          blockedKind: "gm_dependency_hold",
          blockedReason: resolution.reason.slice(0, 400),
          reviewLane: "owner",
          reviewLaneEnteredAt: null,
          lastError: null,
        },
        "owner",
      );
      db.logActivity({
        projectId: task.projectId,
        taskId: task.id,
        actorSeatId: "seat_gm",
        kind: "task_deferred",
        summary: `Executive Shield deferred dependency wait: ${task.title}`,
      });
      routedToGmIds.push(task.id);
      continue;
    }

    // Preserve ready non-HOLD owner gates in keptForOwnerIds (e.g. A4.2 ready to submit),
    // while auto-escalating physical hardware/Mac blockers when there are zero open software bugs.
    if (resolution.action === "auto_escalate_human" && holdInfo.isHold) {
      let esc = db.findOpenEscalationByTask(task.id);
      if (!esc) {
        esc = db.createEscalation({
          projectId: task.projectId,
          taskId: task.id,
          workerThreadId: task.activeThreadId,
          level: "executive_gm",
          obstacleSummary: resolution.plainSummary,
          rawDetails: task.criticSummary || resolution.plainSummary,
          choices: resolution.choices,
        });
      }
      if (esc.level !== "human") {
        await escalateToHuman(room, db, {
          escalationId: esc.id,
          plainSummary: resolution.plainSummary,
          whyHumanNeeded: resolution.whyHumanNeeded,
          recommendedAction: resolution.choices[0],
          choices: resolution.choices,
        });
      }
      db.updateTask(
        task.id,
        { reviewLane: "owner", reviewLaneEnteredAt: Date.now() },
        "owner",
      );
      keptForOwnerIds.push(task.id);
      continue;
    }

    if (!gate.requiresOwner || holdInfo.isHold) {
      const lane: ReviewLane =
        task.riskLevel === "critical" ||
        task.riskLevel === "high" ||
        holdInfo.isHold
          ? "executive_review"
          : "gm_review";
      const updated = db.updateTask(
        task.id,
        {
          reviewLane: lane,
          reviewLaneEnteredAt: Date.now(),
          lastError: holdInfo.isHold ? holdInfo.reason : task.lastError,
        },
        "owner",
      );
      db.logActivity({
        projectId: task.projectId,
        taskId: task.id,
        actorSeatId: "seat_gm",
        kind: "routed_to_gm_review",
        summary: `Executive Shield routed to ${lane}: ${task.title}`,
      });
      routedToGmIds.push(task.id);
      const list = batchByProject.get(task.projectId) ?? [];
      list.push(updated);
      batchByProject.set(task.projectId, list);
      continue;
    }

    keptForOwnerIds.push(task.id);
  }

  // Humanize jargon in open human escalations while preserving rawDetails.
  for (const esc of snap.escalations) {
    if (esc.level !== "human") continue;
    const cleaned = humanizeTechnicalText(esc.plainSummary || esc.obstacleSummary, true);
    if (cleaned.hadJargon && cleaned.plain !== esc.plainSummary) {
      db.updateEscalation(esc.id, {
        plainSummary: cleaned.plain,
        rawDetails: esc.rawDetails || esc.obstacleSummary,
      });
    }
  }

  // Close completed milestones if auto-approvals finished any milestone.
  const touchedProjects = new Set(
    autoApprovedIds
      .map((id) => db.getTask(id)?.projectId)
      .filter((pid): pid is string => Boolean(pid)),
  );
  for (const pid of touchedProjects) {
    await checkAndCloseCompletedMilestones(room, db, pid);
  }

  publishSnapshot(room, db);

  if (opts?.notifyGm !== false && batchByProject.size > 0) {
    const lines: string[] = [
      "[EXECUTIVE GM TECHNICAL REVIEW BATCH] The owner enabled Executive Shield on full_autonomous projects. Handle these internal/HOLD items without bothering the owner unless one genuinely falls into real spend, live public release, physical hardware/keys, legal decision, or final launch sign-off.",
    ];
    for (const [pid, tasks] of batchByProject) {
      const p = db.getProject(pid);
      lines.push(`\nProject: ${p?.name ?? pid} (${pid}) — ${tasks.length} task(s):`);
      for (const t of tasks) {
        lines.push(`- ${t.id} [${t.riskLevel}, ${t.reviewLane}] ${t.title}`);
      }
    }
    lines.push(
      "\nCall hq_gm_review_task for each task (approve_technical / request_revision / defer_waiting / escalate_owner_decision).",
    );
    try {
      const exec = await ensureExecutiveGmThread(room, db);
      await room.sdk.threads.send({
        threadId: exec.threadId,
        mode: "auto",
        input: [{ type: "text", text: lines.join("\n"), mentions: [] }],
      });
    } catch (err) {
      room.log.warn(`Could not send Executive Shield batch to GM: ${String(err)}`);
    }
  }

  return { autoApprovedIds, routedToGmIds, keptForOwnerIds };
}

export const EXECUTIVE_REVIEW_NUDGE_COOLDOWN_MS = 10 * 60 * 1000;
const executiveReviewNudgeState = new Map<string, { lastNudgeAt: number; count: number }>();

export function resetExecutiveReviewCooldownForTest(): void {
  executiveReviewNudgeState.clear();
}

/**
 * Continuously resolves stale `gm_review` / `executive_review` tasks without letting
 * them freeze forever when Executive GM goes idle:
 * - auto_approve: verified internal low/medium work (full_autonomous)
 * - auto_defer_dependency: tasks waiting on unfinished siblings/signed packages
 * - auto_escalate_human: genuine hardware/Mac/device/signing blockers & ready owner gates
 * - re_prompt_gm: nudges idle Executive GM once (10m cooldown) and auto-revises fixable gaps on repeat
 */
export async function resolveStaleExecutiveReviews(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  opts?: { now?: number; force?: boolean },
): Promise<{
  autoApprovedIds: string[];
  autoDeferredIds: string[];
  autoEscalatedIds: string[];
  autoRevisedIds: string[];
  nudgedIds: string[];
}> {
  const now = opts?.now ?? Date.now();
  const project = db.getProject(projectId);
  const empty = {
    autoApprovedIds: [] as string[],
    autoDeferredIds: [] as string[],
    autoEscalatedIds: [] as string[],
    autoRevisedIds: [] as string[],
    nudgedIds: [] as string[],
  };
  if (
    !project ||
    project.status !== "active" ||
    project.pausedByOwner ||
    (project.autonomyMode !== "full_autonomous" &&
      project.autonomyMode !== "autopilot_gated")
  ) {
    return empty;
  }

  const snap = db.getSnapshot();
  const isAr = snap.locale === "ar";
  const projectTasks = snap.tasks.filter((t) => t.projectId === projectId);
  const staleReviews = projectTasks.filter(
    (t) =>
      t.stage === "review" &&
      (t.reviewLane === "gm_review" || t.reviewLane === "executive_review"),
  );
  if (staleReviews.length === 0) return empty;

  const autoApprovedIds: string[] = [];
  const autoDeferredIds: string[] = [];
  const autoEscalatedIds: string[] = [];
  const autoRevisedIds: string[] = [];
  const nudgedIds: string[] = [];
  const pendingNudgeTasks: Array<{ task: TaskItem; reason: string }> = [];
  let changed = false;

  // Check Executive GM runtime status once before sending any nudges.
  let execGmBusy = false;
  const execGmThreadId = db.getGmThreadId();
  if (execGmThreadId && typeof room.sdk.threads.get === "function") {
    try {
      const gmThread = await room.sdk.threads.get({ threadId: execGmThreadId });
      const status = (gmThread as unknown as { status?: string } | null)?.status;
      if (status === "active" || status === "starting") {
        execGmBusy = true;
      }
    } catch {
      execGmBusy = false;
    }
  }

  for (const task of staleReviews) {
    const ev = db.listEvidenceForTask(task.id);
    const res = classifyExecutiveReviewResolution({
      task,
      project,
      evidenceSummaries: ev.map((e) => e.summary),
      caveats: ev.flatMap((e) => e.caveats),
      siblingTasks: projectTasks,
      ar: isAr,
    });

    if (res.action === "auto_approve") {
      db.updateTask(
        task.id,
        {
          stage: "done",
          progressPct: 100,
          approvalSource: "gm_executive",
          reviewLane: "owner",
          approvedBySeatId: "seat_gm",
          approvalAuditNote: res.reason.slice(0, 600),
          reviewLaneEnteredAt: null,
          lastError: null,
        },
        "owner",
      );
      db.logActivity({
        projectId,
        taskId: task.id,
        actorSeatId: "seat_gm",
        kind: "task_gm_approved",
        summary: `Auto-resolved verified review: ${task.title}`,
      });
      executiveReviewNudgeState.delete(task.id);
      autoApprovedIds.push(task.id);
      changed = true;
      continue;
    }

    if (res.action === "auto_defer_dependency") {
      db.updateTask(
        task.id,
        {
          stage: "blocked",
          blockedKind: "gm_dependency_hold",
          blockedReason: res.reason.slice(0, 400),
          reviewLane: "owner",
          reviewLaneEnteredAt: null,
          lastError: null,
        },
        "owner",
      );
      db.logActivity({
        projectId,
        taskId: task.id,
        actorSeatId: "seat_gm",
        kind: "task_deferred",
        summary: `Auto-deferred dependency hold: ${task.title}`,
      });
      executiveReviewNudgeState.delete(task.id);
      autoDeferredIds.push(task.id);
      changed = true;
      continue;
    }

    if (res.action === "auto_escalate_human") {
      let esc = db.findOpenEscalationByTask(task.id);
      if (!esc) {
        esc = db.createEscalation({
          projectId,
          taskId: task.id,
          workerThreadId: task.activeThreadId,
          level: "executive_gm",
          obstacleSummary: res.plainSummary,
          rawDetails: task.criticSummary || res.plainSummary,
          choices: res.choices,
        });
      }
      if (esc.level !== "human") {
        await escalateToHuman(room, db, {
          escalationId: esc.id,
          plainSummary: res.plainSummary,
          whyHumanNeeded: res.whyHumanNeeded,
          recommendedAction: res.choices[0],
          choices: res.choices,
        });
      }
      db.updateTask(
        task.id,
        { reviewLane: "owner", reviewLaneEnteredAt: now },
        "owner",
      );
      executiveReviewNudgeState.delete(task.id);
      autoEscalatedIds.push(task.id);
      changed = true;
      continue;
    }

    // res.action === "re_prompt_gm"
    const prior = executiveReviewNudgeState.get(task.id);
    if (!opts?.force) {
      if (
        !prior &&
        task.reviewLaneEnteredAt !== null &&
        now - task.reviewLaneEnteredAt < EXECUTIVE_REVIEW_NUDGE_COOLDOWN_MS
      ) {
        continue;
      }
      if (prior && now - prior.lastNudgeAt < EXECUTIVE_REVIEW_NUDGE_COOLDOWN_MS) {
        continue;
      }
    }
    if (execGmBusy && !opts?.force) {
      continue;
    }

    const shouldSelfRevise =
      res.canAutoRevise &&
      task.autoRevisionCount < project.maxAutoRevisions &&
      ((prior && prior.count >= 1) ||
        (task.reviewLaneEnteredAt !== null &&
          now - task.reviewLaneEnteredAt >= 20 * 60 * 1000));

    if (shouldSelfRevise) {
      db.updateTask(
        task.id,
        {
          autoRevisionCount: task.autoRevisionCount + 1,
          reviewLane: "owner",
          reviewLaneEnteredAt: null,
        },
        "owner",
      );
      executiveReviewNudgeState.delete(task.id);
      try {
        await requestTaskChanges(
          room,
          db,
          task.id,
          `Autonomous Watchdog revision (${task.autoRevisionCount + 1}/${project.maxAutoRevisions}): ${res.reason}`,
        );
        autoRevisedIds.push(task.id);
        changed = true;
      } catch (err) {
        room.log.warn(`Auto-revision failed for ${task.id}: ${String(err)}`);
      }
      continue;
    }

    pendingNudgeTasks.push({ task, reason: res.reason });
    executiveReviewNudgeState.set(task.id, {
      lastNudgeAt: now,
      count: (prior?.count ?? 0) + 1,
    });
    nudgedIds.push(task.id);
  }

  if (pendingNudgeTasks.length > 0) {
    const lines = [
      `[EXECUTIVE GM AUTO-RESOLUTION FOLLOW-UP] Project: ${project.name} (${projectId})`,
      `The following ${pendingNudgeTasks.length} technical/HOLD review task(s) remain unresolved:`,
      ...pendingNudgeTasks.map(
        ({ task, reason }) => `- ${task.id} [${task.riskLevel}] ${task.title}: ${reason}`,
      ),
      "Call hq_gm_review_task for each task explicitly (approve_technical / request_revision / defer_waiting / escalate_owner_decision).",
    ];
    try {
      const exec = await ensureExecutiveGmThread(room, db);
      await room.sdk.threads.send({
        threadId: exec.threadId,
        mode: "auto",
        input: [{ type: "text", text: lines.join("\n"), mentions: [] }],
      });
    } catch (err) {
      room.log.warn(`Could not send stale executive_review nudge for ${projectId}: ${String(err)}`);
    }
  }

  if (changed) {
    publishSnapshot(room, db);
  }
  if (autoApprovedIds.length > 0) {
    await checkAndCloseCompletedMilestones(room, db, projectId);
    await checkGmWaitingHoldsForProject(
      room,
      db,
      projectId,
      `Auto-resolved ${autoApprovedIds.length} verified task(s)`,
    );
    await kickAutoSwarmQueue(room, db, projectId);
  }

  return {
    autoApprovedIds,
    autoDeferredIds,
    autoEscalatedIds,
    autoRevisedIds,
    nudgedIds,
  };
}

export const WAITING_HOLD_CHECK_COOLDOWN_MS = 5 * 60 * 1000;
const waitingHoldCheckCooldown = new Map<string, number>();

export function resetBlockedHoldCooldownForTest(): void {
  waitingHoldCheckCooldown.clear();
}

/**
 * Classifies `stage === "blocked"` tasks without open escalations across autonomous projects:
 * - `gm_waiting_hold`: parks silently with `blockedKind: "gm_dependency_hold"` & humanized reason.
 * - `gm_recovering`: escalates automatically to L1 Project GM -> L2 Executive GM (capped per sweep).
 * - `owner_manual`: leaves untouched for manual owner retry (`supervised`, `pausedByOwner`, or human tasks).
 */
export async function triageAutonomousBlockedTasks(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: { projectId?: string | null; maxRecoveries?: number },
): Promise<{
  parkedHoldIds: string[];
  escalatedRecoverIds: string[];
  manualOwnerIds: string[];
}> {
  const snap = db.getSnapshot();
  const projectById = new Map(snap.projects.map((p) => [p.projectId, p]));
  const maxRecoveries = opts?.maxRecoveries ?? 4;
  const parkedHoldIds: string[] = [];
  const escalatedRecoverIds: string[] = [];
  const manualOwnerIds: string[] = [];
  let changed = false;

  for (const task of snap.tasks) {
    if (task.stage !== "blocked") continue;
    if (opts?.projectId && task.projectId !== opts.projectId) continue;
    if (db.findOpenEscalationByTask(task.id)) continue;

    const project = projectById.get(task.projectId);
    const mode = classifyBlockedTaskHandling({
      task,
      project,
      subtasks: snap.subtasks,
    });

    if (mode === "owner_manual") {
      manualOwnerIds.push(task.id);
      continue;
    }

    if (mode === "gm_waiting_hold") {
      const needsKind = task.blockedKind !== "gm_dependency_hold";
      const needsReason = !task.blockedReason.trim();
      if (needsKind || needsReason) {
        const latestEsc = db.getLatestResolvedEscalationForTask(task.id);
        const derived = latestEsc?.resolutionSummary?.trim()
          ? humanizeTechnicalText(latestEsc.resolutionSummary, true).plain
          : "مؤجلة بانتظار اكتمال المتطلبات بإشراف GM";
        db.updateTask(
          task.id,
          {
            blockedKind: "gm_dependency_hold",
            blockedReason: (task.blockedReason.trim() || derived).slice(0, 400),
          },
          "owner",
        );
        changed = true;
      }
      parkedHoldIds.push(task.id);
      continue;
    }

    // mode === "gm_recovering"
    if (task.blockedKind !== "gm_recovering") {
      db.updateTask(
        task.id,
        { blockedKind: "gm_recovering" },
        "owner",
      );
      changed = true;
    }
    if (escalatedRecoverIds.length < maxRecoveries) {
      try {
        await raiseWorkerObstacle(room, db, {
          taskId: task.id,
          summary:
            task.lastError?.trim() ||
            `Blocked task needs automatic GM recovery: ${task.title}`,
          details: task.lastError ?? "",
          source: "watchdog",
        });
        escalatedRecoverIds.push(task.id);
      } catch (err) {
        room.log.warn(
          `Blocked Shield could not escalate ${task.id} to GM: ${String(err)}`,
        );
      }
    }
  }

  if (changed) {
    publishSnapshot(room, db);
  }
  return { parkedHoldIds, escalatedRecoverIds, manualOwnerIds };
}

/**
 * Sends one concise consolidated dependency-unblock check to Project GM (or Executive GM)
 * whenever a sibling task or milestone completes in an autonomous project.
 * Guarded by a 5-minute per-project cooldown unless `opts.force` is true.
 */
export async function checkGmWaitingHoldsForProject(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  triggerSummary: string,
  opts?: { force?: boolean; now?: number },
): Promise<{ notified: boolean; waitingTaskIds: string[] }> {
  const project = db.getProject(projectId);
  if (
    !project ||
    project.status !== "active" ||
    project.pausedByOwner ||
    (project.autonomyMode !== "autopilot_gated" &&
      project.autonomyMode !== "full_autonomous")
  ) {
    return { notified: false, waitingTaskIds: [] };
  }

  const snap = db.getSnapshot();
  const waitingTasks = snap.tasks.filter(
    (t) =>
      t.projectId === projectId &&
      t.stage === "blocked" &&
      !db.findOpenEscalationByTask(t.id) &&
      classifyBlockedTaskHandling({
        task: t,
        project,
        subtasks: snap.subtasks,
      }) === "gm_waiting_hold",
  );
  const waitingTaskIds = waitingTasks.map((t) => t.id);
  if (waitingTasks.length === 0) {
    return { notified: false, waitingTaskIds: [] };
  }

  const now = opts?.now ?? Date.now();
  const prev = waitingHoldCheckCooldown.get(projectId) ?? 0;
  if (!opts?.force && now - prev < WAITING_HOLD_CHECK_COOLDOWN_MS) {
    return { notified: false, waitingTaskIds };
  }
  waitingHoldCheckCooldown.set(projectId, now);

  const noActiveWork = !snap.tasks.some(
    (t) =>
      t.projectId === projectId &&
      (t.stage === "doing" || t.stage === "review"),
  );

  const lines = [
    `[GM DEPENDENCY UNBLOCK CHECK] Project: ${project.name} (${projectId})`,
    `Trigger: ${triggerSummary}`,
    `Parked waiting tasks (${waitingTasks.length}):`,
    ...waitingTasks.map(
      (t) =>
        `- [${t.id}] ${t.title}${t.blockedReason ? ` (reason: ${t.blockedReason.slice(0, 140)})` : ""}`,
    ),
    noActiveWork
      ? "WARNING: ZERO tasks are currently running or in review in this project. Leaving all tasks parked will permanently deadlock this autonomous project. Either create/dispatch an AI task immediately to resolve the missing prerequisite, OR call hq_ask_owner_decision / hq_escalate_to_human if a genuine owner-only blocker (rights, signing certificate, live deploy console, physical device) prevents progress."
      : "Check if prerequisites are now satisfied. For any ready task: unblock subtasks via hq_manage_subtasks and restart via hq_dispatch_task (or escalate ONLY if a genuine exclusive owner gate is ready). If still waiting, leave parked without interrupting the owner.",
  ];

  try {
    let targetThreadId: string;
    if (noActiveWork) {
      const exec = await ensureExecutiveGmThread(room, db);
      targetThreadId = exec.threadId;
    } else {
      try {
        const gm =
          project.gmMode === "custom"
            ? await ensureProjectGmThread(room, db, projectId)
            : await ensureOperationalProjectGmThread(room, db, projectId);
        targetThreadId = gm.threadId;
      } catch {
        const exec = await ensureExecutiveGmThread(room, db);
        targetThreadId = exec.threadId;
      }
    }
    await room.sdk.threads.send({
      threadId: targetThreadId,
      mode: "auto",
      input: [{ type: "text", text: lines.join("\n"), mentions: [] }],
    });
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "gm_waiting_check",
      summary: `Sent dependency unblock check for ${waitingTasks.length} waiting task(s).`,
    });
    return { notified: true, waitingTaskIds };
  } catch (err) {
    room.log.warn(
      `Could not send dependency unblock check for ${projectId}: ${String(err)}`,
    );
    return { notified: false, waitingTaskIds };
  }
}

export const DEADLOCK_INITIAL_GRACE_MS = 10 * 60 * 1000;
export const DEADLOCK_BREAK_COOLDOWN_MS = 15 * 60 * 1000;
type DeadlockWakeRecord = { lastWakeAt: number; attempts: number };
const deadlockBreakStates = new WeakMap<
  CommandCenterDb,
  Map<string, DeadlockWakeRecord>
>();

function getDeadlockStateMap(
  db: CommandCenterDb,
): Map<string, DeadlockWakeRecord> {
  let map = deadlockBreakStates.get(db);
  if (!map) {
    map = new Map();
    deadlockBreakStates.set(db, map);
  }
  return map;
}

export function resetDeadlockBreakCooldownForTest(db?: CommandCenterDb): void {
  if (db) deadlockBreakStates.delete(db);
}

/**
 * Breaks silent deadlocks on active, unpaused autonomous projects that still have
 * unfinished tasks but 0 running, 0 review, and 0 open owner escalations/decisions:
 * 1. Self-heals `autoAdvancePipeline = false` and kicks stalled `backlog` tasks.
 * 2. Wakes Executive GM with `[AUTONOMOUS DEADLOCK BREAKER]` (10m initial grace, 15m cooldown).
 * 3. After 2 unaddressed wakes, escalates the highest-priority parked task to `human`
 *    with plain non-technical language so a project can never stay silently deadlocked.
 */
export async function breakAutonomousProjectDeadlock(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
  opts?: { now?: number; force?: boolean },
): Promise<{
  deadlocked: boolean;
  action:
    | "none"
    | "restored_and_kicked"
    | "woke_executive_gm"
    | "escalated_human_fallback"
    | "cooldown_or_busy";
  startedIds: string[];
  escalatedTaskId: string | null;
}> {
  const now = opts?.now ?? Date.now();
  const snap = db.getSnapshot();
  const isAr = snap.locale === "ar";
  const project = snap.projects.find((p) => p.projectId === projectId) ?? null;
  const stateMap = getDeadlockStateMap(db);

  const status = detectAutonomousProjectDeadlock({
    project,
    tasks: snap.tasks,
    escalations: snap.escalations,
    decisions: snap.decisions,
    subtasks: snap.subtasks,
    ar: isAr,
  });

  if (!project || !status.deadlocked) {
    stateMap.delete(projectId);
    return {
      deadlocked: false,
      action: "none",
      startedIds: [],
      escalatedTaskId: null,
    };
  }

  // Step A: Self-heal autoAdvancePipeline and kick stalled backlog tasks.
  if (!project.autoAdvancePipeline) {
    db.updateProjectProfile({
      projectId: project.projectId,
      autoAdvancePipeline: true,
    });
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "auto_advance_restored",
      summary: `Restored autoAdvancePipeline on autonomous project: ${project.name}`,
    });
  }
  if (status.backlogAgentIds.length > 0) {
    const startedIds = await kickAutoSwarmQueue(room, db, projectId);
    if (startedIds.length > 0) {
      stateMap.delete(projectId);
      publishSnapshot(room, db);
      return {
        deadlocked: true,
        action: "restored_and_kicked",
        startedIds,
        escalatedTaskId: null,
      };
    }
  }

  // Step B: All remaining tasks are parked in gm_dependency_hold (or backlog could not start).
  const projectTasks = snap.tasks.filter((t) => t.projectId === projectId);
  const prior = stateMap.get(projectId);
  if (!opts?.force) {
    const lastTaskUpdate = projectTasks.reduce(
      (m, t) => Math.max(m, t.updatedAt),
      0,
    );
    const lastEscUpdate = snap.escalations
      .filter((e) => e.projectId === projectId)
      .reduce((m, e) => Math.max(m, e.updatedAt), 0);
    const lastProjectActivityAt = Math.max(lastTaskUpdate, lastEscUpdate);
    if (
      !prior &&
      lastProjectActivityAt > 0 &&
      now - lastProjectActivityAt < DEADLOCK_INITIAL_GRACE_MS
    ) {
      return {
        deadlocked: true,
        action: "cooldown_or_busy",
        startedIds: [],
        escalatedTaskId: null,
      };
    }
    if (prior && now - prior.lastWakeAt < DEADLOCK_BREAK_COOLDOWN_MS) {
      return {
        deadlocked: true,
        action: "cooldown_or_busy",
        startedIds: [],
        escalatedTaskId: null,
      };
    }
    if (await isThreadLive(room, db.getGmThreadId())) {
      return {
        deadlocked: true,
        action: "cooldown_or_busy",
        startedIds: [],
        escalatedTaskId: null,
      };
    }
  }

  const doneCount = projectTasks.filter((t) => t.stage === "done").length;

  // Fallback safety net after 2 unaddressed wakes: escalate highest-priority parked task to human.
  if (prior && prior.attempts >= 2 && status.dependencyHoldIds.length > 0) {
    const holdSet = new Set(status.dependencyHoldIds);
    const topTask = projectTasks
      .filter((t) => holdSet.has(t.id))
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt)[0]!;

    const rawReason = topTask.blockedReason || topTask.criticSummary || topTask.title;
    const humanized = humanizeTechnicalText(rawReason, isAr).plain;
    const plainSummary = isAr
      ? `توقف مشروع ${project.name} مؤقتاً عند ${doneCount}/${projectTasks.length} دون أي مهام تعمل حالياً لأن ${status.dependencyHoldIds.length} مهام متبقية تنتظر متطلبات خارجية: ${humanized}`
      : `Project ${project.name} stalled at ${doneCount}/${projectTasks.length} with 0 active tasks because ${status.dependencyHoldIds.length} remaining task(s) are waiting on external prerequisites: ${humanized}`;
    const whyHumanNeeded = isAr
      ? "حاول المدير التنفيذي فكّ الجمود مرتين تلقائياً دون تقدّم، وقد يتطلب الأمر صلاحية أو قراراً حصرياً منك."
      : "Executive GM was woken twice automatically with no progress; an exclusive owner decision or access may be needed.";
    const choices = isAr
      ? [
          "توفير المتطلب أو الصلاحية الناقصة لمتابعة التنفيذ",
          "تأجيل الجزء المحجوب مؤقتاً واستكمال باقي المشروع",
          "فتح محادثة المدير التنفيذي لمراجعة العائق",
        ]
      : [
          "Provide the missing requirement or access to resume",
          "Defer the blocked part and finish the rest",
          "Open GM Chat to inspect the blocker",
        ];

    let esc = db.findOpenEscalationByTask(topTask.id);
    if (!esc) {
      esc = db.createEscalation({
        projectId,
        taskId: topTask.id,
        workerThreadId: topTask.activeThreadId,
        level: "executive_gm",
        obstacleSummary: plainSummary,
        rawDetails: rawReason,
        choices,
      });
    }
    if (esc.level !== "human") {
      await escalateToHuman(room, db, {
        escalationId: esc.id,
        plainSummary,
        whyHumanNeeded,
        recommendedAction: choices[0],
        choices,
      });
    }
    stateMap.set(projectId, { lastWakeAt: now, attempts: prior.attempts + 1 });
    db.logActivity({
      projectId,
      taskId: topTask.id,
      actorSeatId: "seat_gm",
      kind: "deadlock_escalated_human",
      summary: `Escalated persistent autonomous deadlock after ${prior.attempts} GM wakes: ${topTask.title}`,
    });
    publishSnapshot(room, db);
    return {
      deadlocked: true,
      action: "escalated_human_fallback",
      startedIds: [],
      escalatedTaskId: topTask.id,
    };
  }

  // Primary deadlock wake: send strict directive to Executive GM.
  const holdSet = new Set(status.dependencyHoldIds);
  const parkedTasks = projectTasks.filter((t) => holdSet.has(t.id));
  const lines = [
    `[AUTONOMOUS DEADLOCK BREAKER] Project: ${project.name} (${projectId})`,
    project.ultimateGoal ? `Ultimate goal: ${project.ultimateGoal}` : "",
    `Progress: ${doneCount}/${projectTasks.length} done | 0 running | 0 in review | 0 open owner escalations/decisions.`,
    `Deadlock kind: ${status.kind}`,
    parkedTasks.length > 0 ? `Parked tasks (${parkedTasks.length}):` : "",
    ...parkedTasks.map(
      (t) =>
        `- [${t.id}] ${t.title}${t.blockedReason ? ` — reason: ${t.blockedReason.slice(0, 180)}` : ""}`,
    ),
    "Required actions:",
    "1. Identify the root blocker (including any prerequisite marked done without its required output or receipt).",
    "2. Create, unblock, or dispatch AI tasks immediately for everything AI can resolve autonomously.",
    isAr
      ? "3. Call hq_ask_owner_decision (category='requirements', blocking=true) or hq_escalate_to_human in plain Arabic (Western digits 0-9) for any genuine owner-only blocker (rights, signing keys/certificates, live deploy console, physical hardware)."
      : "3. Call hq_ask_owner_decision (category='requirements', blocking=true) or hq_escalate_to_human in plain English (Western digits 0-9) for any genuine owner-only blocker (rights, signing keys/certificates, live deploy console, physical hardware).",
    "4. Do NOT disable autoAdvancePipeline and do NOT leave this autonomous project with 0 active tasks and 0 owner prompts.",
  ].filter(Boolean);

  try {
    const exec = await ensureExecutiveGmThread(room, db);
    await room.sdk.threads.send({
      threadId: exec.threadId,
      mode: "auto",
      input: [{ type: "text", text: lines.join("\n"), mentions: [] }],
    });
    stateMap.set(projectId, {
      lastWakeAt: now,
      attempts: (prior?.attempts ?? 0) + 1,
    });
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "deadlock_breaker_sent",
      summary: `Woke Executive GM to break autonomous deadlock (${status.kind}, ${parkedTasks.length} parked).`,
    });
    publishSnapshot(room, db);
    return {
      deadlocked: true,
      action: "woke_executive_gm",
      startedIds: [],
      escalatedTaskId: null,
    };
  } catch (err) {
    room.log.warn(`Deadlock breaker failed to wake Executive GM for ${projectId}: ${String(err)}`);
    return {
      deadlocked: true,
      action: "cooldown_or_busy",
      startedIds: [],
      escalatedTaskId: null,
    };
  }
}
