import type {
  PluginProviderPermissionMode,
  PluginProviderReasoningLevel,
  RoomPluginApi,
} from "@cloudroom-dev/plugin-sdk";
import {
  hasOnlyBlockedRemainingSteps,
  humanizeTechnicalText,
  type EscalationItem,
  type ResearchSolution,
} from "../shared/model";
import type { CommandCenterDb } from "./db";
import {
  PROJECT_GM_TOOLS_FINGERPRINT,
  dispatchTaskStep,
  ensureExecutiveGmThread,
  ensureProjectGmThread,
  publishSnapshot,
} from "./orchestrator";

export const L1_MAX_ATTEMPTS = 2;
export const L1_TIMEOUT_MS = 4 * 60 * 1000;
export const L2_MAX_ATTEMPTS = 2;
export const L2_TIMEOUT_MS = 5 * 60 * 1000;
export const OWNER_ATTENTION_COOLDOWN_MS = 30_000;

export function onlyBlockedStepsRemain(
  steps: readonly { taskId: string; status: string }[],
  taskId: string,
): boolean {
  // Reviews stay pending for the owner. A review alone is not a dependency hold.
  return hasOnlyBlockedRemainingSteps(steps, taskId);
}

const RESEARCH_FALLBACK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    solutions: {
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          rank: { type: "integer", minimum: 1, maximum: 3 },
          title: { type: "string" },
          plainSummary: { type: "string" },
          pros: { type: "string" },
          cons: { type: "string" },
          effort: { type: "string" },
          risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
          confidence: { type: "integer", minimum: 0, maximum: 100 },
          executionPlan: { type: "string" },
          recommended: { type: "boolean" },
        },
        required: [
          "rank",
          "title",
          "plainSummary",
          "pros",
          "cons",
          "effort",
          "risk",
          "confidence",
          "executionPlan",
          "recommended",
        ],
      },
    },
  },
  required: ["solutions"],
} as const;

type UndoEntry = {
  previousPlainSummary: string;
  previousWhyHumanNeeded: string;
  previousRecommendedAction: string;
  previousChoices: string[];
  previousTaskStage: string;
  previousTaskError: string | null;
  dispatched: boolean;
};

const pendingHumanDispatchTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingUndoMap = new Map<string, UndoEntry>();
const lastOwnerAttentionByProject = new Map<string, number>();

export function cancelAllEscalationTimers(): void {
  for (const timer of pendingHumanDispatchTimers.values()) {
    clearTimeout(timer);
  }
  pendingHumanDispatchTimers.clear();
  pendingUndoMap.clear();
}

function emitOwnerAttentionThrottled(
  room: RoomPluginApi,
  projectId: string,
  payload: {
    taskId: string;
    title: string;
    reason: string;
    escalationId: string;
    projectName?: string;
  },
): void {
  const now = Date.now();
  const prev = lastOwnerAttentionByProject.get(projectId) ?? 0;
  if (now - prev < OWNER_ATTENTION_COOLDOWN_MS) return;
  lastOwnerAttentionByProject.set(projectId, now);
  room.realtime.publish("owner-attention", {
    kind: "escalation",
    projectId,
    createdAt: now,
    ...payload,
  });
}

function normalizeThreeSolutions(raw: readonly ResearchSolution[]): ResearchSolution[] {
  const sorted = [...raw]
    .slice(0, 3)
    .sort((a, b) => a.rank - b.rank)
    .map((s, idx) => ({
      rank: idx + 1,
      title: s.title.trim().slice(0, 120) || `Option ${idx + 1}`,
      plainSummary: s.plainSummary.trim().slice(0, 320) || s.title.trim().slice(0, 320),
      pros: (s.pros ?? "").trim().slice(0, 260),
      cons: (s.cons ?? "").trim().slice(0, 260),
      effort: (s.effort ?? "").trim().slice(0, 80),
      risk: s.risk ?? "medium",
      confidence: Math.max(0, Math.min(100, Math.round(Number(s.confidence ?? 80)))),
      executionPlan: s.executionPlan.trim().slice(0, 1200) || s.title.trim().slice(0, 1200),
      recommended: idx === 0,
    }));
  return sorted;
}

/**
 * Ensures an operational L1 Project GM thread exists for `projectId`.
 * - If project uses a custom GM thread, reuses it.
 * - Otherwise (`gmMode === "auto"`), spawns/reuses a hidden `project_gm` thread
 *   strictly scoped to L1 tools (NO owner-interruption tools).
 */
export async function ensureOperationalProjectGmThread(
  room: RoomPluginApi,
  db: CommandCenterDb,
  projectId: string,
): Promise<{ threadId: string; created: boolean }> {
  const project = db.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);

  if (project.gmMode === "custom") {
    const custom = await ensureProjectGmThread(room, db, projectId);
    return { threadId: custom.threadId, created: custom.created };
  }

  if (project.projectGmOpsThreadId) {
    try {
      const existing = await room.sdk.threads.get({
        threadId: project.projectGmOpsThreadId,
      });
      if (existing && existing.archivedAt == null && existing.deletedAt == null) {
        const storedFp = db.getProjectGmToolsFingerprint(project.projectId, "ops");
        if (storedFp === PROJECT_GM_TOOLS_FINGERPRINT) {
          return { threadId: existing.id, created: false };
        }
        const status = (existing as unknown as { status?: string }).status;
        if (status === "active" || status === "starting") {
          return { threadId: existing.id, created: false };
        }
        await room.sdk.threads.archive?.({ threadId: existing.id }).catch(() => undefined);
      }
    } catch {
      // Recreate below.
    }
  }

  const spawned = await room.sdk.threads.spawn({
    projectId: project.projectId,
    environment: { type: "project-default" },
    title: `Project GM — ${project.name.slice(0, 60)}`,
    visibility: "hidden",
    pluginMetadata: {
      boardRole: "project_gm",
      projectId: project.projectId,
      version: 5,
      toolsFingerprint: PROJECT_GM_TOOLS_FINGERPRINT,
    },
    prompt: [
      `You are the L1 operational Project GM for "${project.name}" (${project.projectId}).`,
      "Your job is to resolve routine worker obstacles using hq_resolve_escalation, OR escalate to Executive GM via hq_escalate_to_executive with what you tried.",
      "You cannot contact or interrupt the human owner directly.",
    ].join("\n"),
  });

  db.updateProjectProfile({
    projectId: project.projectId,
    projectGmOpsThreadId: spawned.id,
  });
  db.setProjectGmToolsFingerprint(project.projectId, "ops", PROJECT_GM_TOOLS_FINGERPRINT);
  return { threadId: spawned.id, created: true };
}

/**
 * Raises a worker obstacle into L1 (Project GM) WITHOUT interrupting the owner
 * or flipping the task card red (`blocked`). Escalates to L2 automatically if L1
 * exceeds `L1_MAX_ATTEMPTS`.
 */
export async function raiseWorkerObstacle(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    taskId: string;
    summary: string;
    details?: string;
    choices?: string[];
    source?: "worker_help" | "worker_blocked" | "thread_failed" | "waiting_input" | "watchdog";
  },
): Promise<EscalationItem> {
  const task = db.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);

  const cleanSummary = input.summary.trim().slice(0, 600) || "Worker hit an obstacle.";
  const cleanDetails = (input.details ?? "").trim().slice(0, 6000);
  let esc = db.findOpenEscalationByTask(task.id);

  if (!esc) {
    esc = db.createEscalation({
      projectId: task.projectId,
      taskId: task.id,
      workerThreadId: task.activeThreadId,
      level: "project_gm",
      obstacleSummary: cleanSummary,
      rawDetails: cleanDetails,
      choices: input.choices ?? [],
    });
  } else {
    if (esc.level === "human") {
      return esc;
    }
    esc = db.updateEscalation(esc.id, {
      workerThreadId: task.activeThreadId ?? esc.workerThreadId,
      obstacleSummary: cleanSummary,
      rawDetails: cleanDetails || esc.rawDetails,
      ...(input.choices && input.choices.length > 0 ? { choices: input.choices } : {}),
    });
  }

  // Keep task out of red "blocked" state while L1/L2 handle the obstacle.
  db.updateTask(
    task.id,
    {
      stage: task.stage === "done" ? "done" : "doing",
      lastError: cleanSummary.slice(0, 300),
    },
    "owner",
  );

  if (esc.level === "executive_gm") {
    if (esc.l2Attempts >= L2_MAX_ATTEMPTS) {
      return escalateToHuman(room, db, {
        escalationId: esc.id,
        plainSummary: cleanSummary,
        whyHumanNeeded: "Executive GM reached maximum automatic attempts without resolving the obstacle.",
        choices: esc.choices,
      });
    }
    esc = db.updateEscalation(esc.id, {
      l2Attempts: esc.l2Attempts + 1,
      levelEnteredAt: Date.now(),
    });
    esc = db.appendEscalationAttempt(esc.id, {
      level: "executive_gm",
      summary: cleanSummary.slice(0, 300),
      action: input.source ?? "follow_up",
    });
    try {
      const gm = await ensureExecutiveGmThread(room, db);
      await room.sdk.threads.send({
        threadId: gm.threadId,
        mode: "auto",
        input: [
          {
            type: "text",
            text: [
              `[L2 EXECUTIVE GM FOLLOW-UP] Escalation: ${esc.id} | Task: ${task.id} (${task.title})`,
              `New obstacle report: ${cleanSummary}`,
              cleanDetails ? `Details:\n${cleanDetails.slice(0, 1200)}` : "",
              "Call hq_resolve_escalation if solvable, or hq_escalate_to_human if human intervention is strictly required.",
            ]
              .filter(Boolean)
              .join("\n"),
            mentions: [],
          },
        ],
      });
    } catch (err) {
      room.log.warn(`Failed sending L2 follow-up for ${esc.id}: ${String(err)}`);
    }
    publishSnapshot(room, db);
    return esc;
  }

  // Currently at L1 (project_gm)
  if (esc.l1Attempts >= L1_MAX_ATTEMPTS) {
    return escalateToExecutiveGm(room, db, {
      escalationId: esc.id,
      l1Summary: `Project GM reached ${L1_MAX_ATTEMPTS} attempts without resolving.`,
      whatWasTried: esc.attempts.map((a) => `${a.level}: ${a.summary}`).join(" | ") || cleanSummary,
    });
  }

  const nextL1 = esc.l1Attempts + 1;
  esc = db.updateEscalation(esc.id, {
    level: "project_gm",
    l1Attempts: nextL1,
    levelEnteredAt: Date.now(),
  });
  esc = db.appendEscalationAttempt(esc.id, {
    level: "project_gm",
    summary: cleanSummary.slice(0, 300),
    action: input.source ?? "obstacle_raised",
  });

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "obstacle_raised_l1",
    summary: `Obstacle routed to Project GM (${nextL1}/${L1_MAX_ATTEMPTS}): ${cleanSummary.slice(0, 140)}`,
  });

  try {
    const pgm = await ensureOperationalProjectGmThread(room, db, task.projectId);
    const evList = db.listEvidenceForTask(task.id).slice(0, 3);
    await room.sdk.threads.send({
      threadId: pgm.threadId,
      mode: "auto",
      input: [
        {
          type: "text",
          text: [
            `[L1 PROJECT GM OBSTACLE] Escalation: ${esc.id} | Project: ${task.projectId} | Task: ${task.id} (${task.title})`,
            `Obstacle: ${cleanSummary}`,
            cleanDetails ? `Details:\n${cleanDetails.slice(0, 1200)}` : "",
            evList.length > 0
              ? `Recent evidence:\n${evList.map((e) => `- (${e.kind}) ${e.summary}`).join("\n")}`
              : "",
            esc.choices.length > 0 ? `Suggested choices: ${esc.choices.join(" | ")}` : "",
            `Attempt ${nextL1}/${L1_MAX_ATTEMPTS}. Resolve directly using hq_resolve_escalation (action: steer | redispatch | defer_backlog), OR escalate to Executive GM via hq_escalate_to_executive with what you tried.`,
          ]
            .filter(Boolean)
            .join("\n"),
          mentions: [],
        },
      ],
    });
  } catch (err) {
    room.log.warn(`L1 Project GM dispatch failed for ${esc.id}, escalating to L2: ${String(err)}`);
    return escalateToExecutiveGm(room, db, {
      escalationId: esc.id,
      l1Summary: `Project GM thread unavailable: ${String(err).slice(0, 160)}`,
      whatWasTried: cleanSummary,
    });
  }

  publishSnapshot(room, db);
  return esc;
}

/**
 * Resolves an escalation by L1 (Project GM) or L2 (Executive GM) and resumes/defers the worker.
 */
export async function resolveEscalation(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    escalationId: string;
    resolverLevel: "project_gm" | "executive_gm";
    resolutionSummary: string;
    workerGuidance: string;
    action?: "steer" | "redispatch" | "defer_backlog";
  },
): Promise<EscalationItem> {
  const esc = db.getEscalation(input.escalationId);
  if (!esc) throw new Error(`Escalation not found: ${input.escalationId}`);
  const task = db.getTask(esc.taskId);
  const action = input.action ?? (task?.activeThreadId ? "steer" : "redispatch");

  let updated = db.updateEscalation(esc.id, {
    level: "resolved",
    resolvedBy: input.resolverLevel,
    resolutionSummary: input.resolutionSummary.trim().slice(0, 600),
    levelEnteredAt: Date.now(),
  });
  updated = db.appendEscalationAttempt(esc.id, {
    level: input.resolverLevel,
    summary: input.resolutionSummary.trim().slice(0, 300),
    action: `resolved:${action}`,
  });

  if (task && task.stage !== "done") {
    // Respect an explicit stop after a worker's help request or failure.
    // A different worker or a new error still needs normal handling.
    const source = esc.attempts[0]?.action;
    const stoppedDuringEscalation =
      task.stage === "blocked" &&
      (source === "worker_help" || source === "thread_failed") &&
      task.activeThreadId === esc.workerThreadId &&
      (!task.lastError || task.lastError === esc.obstacleSummary.slice(0, 300));
    const pendingWatchdog =
      source === "watchdog" &&
      esc.obstacleSummary === `Blocked task needs recovery: ${task.title}` &&
      task.lastError === esc.obstacleSummary.slice(0, 300);
    if (
      action === "steer" &&
      (stoppedDuringEscalation || pendingWatchdog) &&
      onlyBlockedStepsRemain(db.getSnapshot().subtasks, task.id)
    ) {
      db.updateTask(
        task.id,
        {
          stage: "blocked",
          lastError: null,
          blockedKind: "gm_dependency_hold",
          blockedReason: humanizeTechnicalText(input.resolutionSummary, true).plain.slice(0, 400),
        },
        "owner",
      );
    } else if (action === "defer_backlog") {
      db.updateTask(
        task.id,
        { stage: "backlog", activeThreadId: null, lastError: null },
        "owner",
      );
      db.addEvidence({
        taskId: task.id,
        authorSeatId: "seat_gm",
        kind: "report",
        summary: `Deferred by ${input.resolverLevel}: ${input.resolutionSummary.slice(0, 180)}`,
        details: input.workerGuidance,
      });
    } else if (action === "steer" && task.activeThreadId) {
      db.updateTask(task.id, { stage: "doing", lastError: null }, "owner");
      try {
        await room.sdk.threads.send({
          threadId: task.activeThreadId,
          mode: "auto",
          input: [
            {
              type: "text",
              text: `[${input.resolverLevel.toUpperCase()} SOLUTION]\n${input.workerGuidance}`,
              mentions: [],
            },
          ],
        });
      } catch {
        await dispatchTaskStep(room, db, task.id, {
          force: true,
          feedback: `[${input.resolverLevel.toUpperCase()} SOLUTION] ${input.workerGuidance}`,
        });
      }
    } else {
      db.updateTask(task.id, { lastError: null }, "owner");
      await dispatchTaskStep(room, db, task.id, {
        force: true,
        feedback: `[${input.resolverLevel.toUpperCase()} SOLUTION] ${input.workerGuidance}`,
      });
    }
  }

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: "seat_gm",
    kind:
      input.resolverLevel === "project_gm"
        ? "escalation_resolved_l1"
        : "escalation_resolved_l2",
    summary: `${input.resolverLevel === "project_gm" ? "Project GM" : "Executive GM"} resolved obstacle: ${input.resolutionSummary.slice(0, 140)}`,
  });

  publishSnapshot(room, db);
  return updated;
}

/**
 * Escalates an unresolved L1 obstacle up to L2 (Executive GM).
 */
export async function escalateToExecutiveGm(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    escalationId: string;
    l1Summary: string;
    whatWasTried: string;
  },
): Promise<EscalationItem> {
  const esc = db.getEscalation(input.escalationId);
  if (!esc) throw new Error(`Escalation not found: ${input.escalationId}`);
  if (esc.level === "resolved" || esc.level === "human") return esc;

  if (esc.l2Attempts >= L2_MAX_ATTEMPTS) {
    return escalateToHuman(room, db, {
      escalationId: esc.id,
      plainSummary: esc.obstacleSummary,
      whyHumanNeeded: input.l1Summary || "Both Project GM and Executive GM exhausted automatic attempts.",
      choices: esc.choices,
    });
  }

  let updated = db.updateEscalation(esc.id, {
    level: "executive_gm",
    l2Attempts: esc.l2Attempts + 1,
    levelEnteredAt: Date.now(),
  });
  updated = db.appendEscalationAttempt(esc.id, {
    level: "project_gm",
    summary: input.l1Summary.slice(0, 300),
    action: "escalated_to_executive",
  });

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: "seat_gm",
    kind: "escalated_to_executive_gm",
    summary: `Escalated to Executive GM: ${input.l1Summary.slice(0, 140)}`,
  });

  const task = db.getTask(esc.taskId);
  try {
    const exec = await ensureExecutiveGmThread(room, db);
    await room.sdk.threads.send({
      threadId: exec.threadId,
      mode: "auto",
      input: [
        {
          type: "text",
          text: [
            `[L2 EXECUTIVE GM ESCALATION] Escalation: ${esc.id} | Project: ${esc.projectId} | Task: ${esc.taskId}${task ? ` (${task.title})` : ""}`,
            `Original obstacle: ${esc.obstacleSummary}`,
            `Project GM summary: ${input.l1Summary}`,
            `What was tried: ${input.whatWasTried}`,
            "Try to resolve this using your broader authority (hq_resolve_escalation: steer, redispatch, defer_backlog, or reassign). ONLY call hq_escalate_to_human if autonomous resolution is truly impossible and human intervention is required.",
          ].join("\n"),
          mentions: [],
        },
      ],
    });
  } catch (err) {
    room.log.warn(`Executive GM unavailable for ${esc.id}, escalating to human: ${String(err)}`);
    return escalateToHuman(room, db, {
      escalationId: esc.id,
      plainSummary: esc.obstacleSummary,
      whyHumanNeeded: `Executive GM unavailable: ${String(err).slice(0, 180)}`,
      choices: esc.choices,
    });
  }

  publishSnapshot(room, db);
  return updated;
}

/**
 * Escalates an unresolvable obstacle to L3 (Human Owner), emits throttled
 * `owner-attention`, and automatically launches L3.5 Research Advisor when
 * `project.autoResearchBeforeHuman` is enabled.
 */
export async function escalateToHuman(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    escalationId: string;
    plainSummary: string;
    whyHumanNeeded: string;
    recommendedAction?: string;
    choices?: string[];
  },
): Promise<EscalationItem> {
  const esc = db.getEscalation(input.escalationId);
  if (!esc) throw new Error(`Escalation not found: ${input.escalationId}`);

  const dedupedChoices = [...new Set((input.choices ?? esc.choices).map((c) => c.trim()).filter(Boolean))].slice(0, 5);
  const humanPlain = humanizeTechnicalText(input.plainSummary, true).plain;
  const humanWhy = humanizeTechnicalText(input.whyHumanNeeded, true).plain;
  let updated = db.updateEscalation(esc.id, {
    level: "human",
    levelEnteredAt: Date.now(),
    plainSummary: (humanPlain || input.plainSummary.trim()).slice(0, 600),
    whyHumanNeeded: (humanWhy || input.whyHumanNeeded.trim()).slice(0, 400),
    rawDetails:
      esc.rawDetails ||
      [input.plainSummary.trim(), input.whyHumanNeeded.trim()]
        .filter(Boolean)
        .join("\n"),
    recommendedAction: (input.recommendedAction ?? dedupedChoices[0] ?? "").trim().slice(0, 300),
    choices: dedupedChoices,
  });
  updated = db.appendEscalationAttempt(esc.id, {
    level: "executive_gm",
    summary: input.whyHumanNeeded.trim().slice(0, 300),
    action: "escalated_to_human",
  });

  const task = db.getTask(esc.taskId);
  if (task && task.stage !== "done") {
    db.updateTask(
      task.id,
      {
        stage: "blocked",
        lastError: input.plainSummary.trim().slice(0, 300),
      },
      "owner",
    );
  }

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: "seat_gm",
    kind: "escalated_to_human",
    summary: `Human intervention needed: ${input.plainSummary.slice(0, 140)}`,
  });

  const project = db.getProject(esc.projectId);
  emitOwnerAttentionThrottled(room, esc.projectId, {
    escalationId: esc.id,
    taskId: esc.taskId,
    title: task?.title ?? esc.taskId,
    reason: (humanPlain || input.plainSummary).slice(0, 160),
    projectName: project?.name ?? esc.projectId,
  });

  publishSnapshot(room, db);

  if (project?.autoResearchBeforeHuman !== false && updated.researchStatus === "idle") {
    void triggerResearchForEscalation(room, db, esc.id).catch((err) => {
      room.log.warn(`Auto research failed for ${esc.id}: ${String(err)}`);
    });
  }

  return db.getEscalation(esc.id) ?? updated;
}

/**
 * Fallback Top-3 solution synthesis when the Research Advisor thread cannot spawn
 * or finishes idle without calling `hq_submit_research_options`.
 */
export async function synthesizeTop3Fallback(
  room: RoomPluginApi,
  db: CommandCenterDb,
  escalationId: string,
): Promise<EscalationItem> {
  const esc = db.getEscalation(escalationId);
  if (!esc) throw new Error(`Escalation not found: ${escalationId}`);
  const snap = db.getSnapshot();
  const ar = snap.locale === "ar";
  const task = db.getTask(esc.taskId);

  const aiComplete = room.experimental_aiServices?.complete;
  if (typeof aiComplete === "function") {
    try {
      const prompt = [
        `Generate EXACTLY 3 ranked practical solutions for a blocked software task in ${ar ? "clear plain Arabic using ONLY Western digits 0-9" : "plain English using Western digits 0-9"}.`,
        "Rank 1 MUST have recommended=true; ranks 2 and 3 MUST have recommended=false.",
        `Task: ${task?.title ?? esc.taskId}`,
        `Obstacle: ${esc.plainSummary || esc.obstacleSummary}`,
        `Why human needed: ${esc.whyHumanNeeded || "L1/L2 could not resolve automatically."}`,
        `Attempts: ${esc.attempts.map((a) => `${a.level}: ${a.summary}`).join("; ") || "none"}`,
      ].join("\n\n");
      const raw = await aiComplete({
        prompt,
        outputSchema: RESEARCH_FALLBACK_SCHEMA as unknown as Record<string, never>,
        reasoningEffort: "low",
        timeoutMs: 25_000,
      });
      const obj = (raw ?? {}) as { solutions?: ResearchSolution[] };
      if (Array.isArray(obj.solutions) && obj.solutions.length >= 3) {
        return submitResearchOptions(room, db, esc.id, obj.solutions);
      }
    } catch (err) {
      room.log.warn(`Research fallback AI synthesis failed for ${esc.id}: ${String(err)}`);
    }
  }

  const deterministic: ResearchSolution[] = [
    {
      rank: 1,
      title: ar ? "حل العائق المباشر واستئناف التنفيذ" : "Unblock directly and resume",
      plainSummary: ar
        ? "تنفيذ الإجراء المطلوب لمرة واحدة ثم إعادة تشغيل الوكيل لاستكمال المهمة تلقائياً."
        : "Provide the missing prerequisite once and let the agent resume automatically.",
      pros: ar ? "أسرع طريق لإنجاز المهمة كاملة دون تأجيل." : "Fastest path to complete the task.",
      cons: ar ? "يتطلب إجراءً يدوياً مختصراً منك الآن." : "Needs one brief owner action now.",
      effort: ar ? "2-5 دقائق" : "2-5 min",
      risk: "medium",
      confidence: 80,
      executionPlan: `Owner approved direct unblock for: ${esc.obstacleSummary}. Resume task cleanly and verify results.`,
      recommended: true,
    },
    {
      rank: 2,
      title: ar ? "تأجيل هذه الخطوة ومتابعة باقي المهام" : "Defer this task and continue others",
      plainSummary: ar
        ? "وضع المهمة في الانتظار مؤقتاً حتى تجهز المتطلبات، مع استمرار باقي الأسراب تلقائياً."
        : "Pause this dependency in backlog so unrelated Swarm tasks keep progressing.",
      pros: ar ? "صفر مخاطرة الآن ولا يعطّل باقي المشروع." : "Zero risk now and keeps other work moving.",
      cons: ar ? "يتأخر هذا الجزء حتى يعاد فتحه لاحقاً." : "Delays this deliverable until unblocked.",
      effort: ar ? "0 دقيقة" : "0 min",
      risk: "low",
      confidence: 75,
      executionPlan: "Defer dependent step safely, keep existing work intact, and continue independent tasks.",
      recommended: false,
    },
    {
      rank: 3,
      title: ar ? "الاعتماد على التحقق المحلي المؤقت" : "Use isolated local verification",
      plainSummary: ar
        ? "تخطي البيئة الخارجية المتعثّرة حالياً وتنفيذ اختبار بديل محلياً وتوثيق النتيجة."
        : "Bypass the blocked external resource temporarily using local validation and factual notes.",
      pros: ar ? "يكشف الأخطاء مبكراً دون لمس الأنظمة الحية." : "Finds issues early without touching live systems.",
      cons: ar ? "يظل التحقق الإنتاجي مطلوباً قبل الإطلاق." : "Production verification still needed before release.",
      effort: ar ? "10-15 دقيقة" : "10-15 min",
      risk: "low",
      confidence: 70,
      executionPlan: "Run isolated local equivalent verification, document gaps honestly, and prepare for final check once unblocked.",
      recommended: false,
    },
  ];

  return submitResearchOptions(room, db, esc.id, deterministic);
}

/**
 * Dispatches L3.5 Research Advisor thread (`seat_researcher`) to return the top 3
 * practical solutions with 1 clear recommendation.
 */
export async function triggerResearchForEscalation(
  room: RoomPluginApi,
  db: CommandCenterDb,
  escalationId: string,
): Promise<EscalationItem> {
  const esc = db.getEscalation(escalationId);
  if (!esc) throw new Error(`Escalation not found: ${escalationId}`);

  db.updateEscalation(esc.id, { researchStatus: "researching" });
  publishSnapshot(room, db);

  const task = db.getTask(esc.taskId);
  const researcher = db.getSeat("seat_researcher");
  const execSpec = researcher
    ? db.resolveSeatExecutionSpec(researcher.id, esc.projectId)
    : { choices: [], permissionMode: null, source: "seat_auto" as const };
  const firstModel = execSpec.choices[0];
  const effectivePerm = firstModel?.permissionMode ?? execSpec.permissionMode;
  const execOpts = firstModel
    ? {
        providerId: firstModel.providerId,
        model: firstModel.model,
        reasoningLevel: firstModel.reasoningLevel as PluginProviderReasoningLevel,
        ...(effectivePerm
          ? { permissionMode: effectivePerm as PluginProviderPermissionMode }
          : {}),
      }
    : execSpec.permissionMode
      ? { permissionMode: execSpec.permissionMode as PluginProviderPermissionMode }
      : {};

  try {
    const spawned = await room.sdk.threads.spawn({
      projectId: esc.projectId,
      environment: task?.environmentId
        ? { type: "reuse", environmentId: task.environmentId }
        : { type: "project-default" },
      title: `Research Top 3 — ${(task?.title ?? esc.id).slice(0, 60)}`,
      visibility: "hidden",
      ...execOpts,
      pluginMetadata: {
        boardRole: "research_advisor",
        escalationId: esc.id,
        projectId: esc.projectId,
        taskId: esc.taskId,
        version: 4,
      },
      prompt: [
        `[L3.5 RESEARCH REQUEST] Escalation: ${esc.id} | Task: ${esc.taskId}${task ? ` (${task.title})` : ""}`,
        `Obstacle: ${esc.plainSummary || esc.obstacleSummary}`,
        esc.whyHumanNeeded ? `Why human needed: ${esc.whyHumanNeeded}` : "",
        esc.attempts.length > 0
          ? `Prior attempts:\n${esc.attempts.map((a) => `- ${a.level}: ${a.summary}`).join("\n")}`
          : "",
        "Research the repository/alternatives briefly and call hq_submit_research_options with EXACTLY 3 ranked solutions (rank 1 = recommended=true).",
      ]
        .filter(Boolean)
        .join("\n"),
    });

    const updated = db.updateEscalation(esc.id, {
      researchStatus: "researching",
      researchThreadId: spawned.id,
    });
    publishSnapshot(room, db);
    return updated;
  } catch (err) {
    room.log.warn(`Research Advisor spawn failed for ${esc.id}, using fallback synthesis: ${String(err)}`);
    return synthesizeTop3Fallback(room, db, esc.id);
  }
}

/**
 * Persists exactly 3 ranked researched solutions and stops the hidden research thread.
 */
export async function submitResearchOptions(
  room: RoomPluginApi,
  db: CommandCenterDb,
  escalationId: string,
  solutions: readonly ResearchSolution[],
): Promise<EscalationItem> {
  const esc = db.getEscalation(escalationId);
  if (!esc) throw new Error(`Escalation not found: ${escalationId}`);
  const normalized = normalizeThreeSolutions(solutions);
  if (normalized.length < 3) {
    throw new Error("Exactly 3 ranked research solutions are required.");
  }

  let updated = db.updateEscalation(esc.id, {
    researchStatus: "ready",
    researchSolutions: normalized,
    recommendedAction: normalized[0]!.title,
  });
  updated = db.appendEscalationAttempt(esc.id, {
    level: "research_advisor",
    summary: `Recommended #1: ${normalized[0]!.title}`,
    action: "top3_ready",
  });

  if (esc.researchThreadId) {
    await room.sdk.threads.stop({ threadId: esc.researchThreadId }).catch(() => undefined);
  }

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: "seat_researcher",
    kind: "research_top3_ready",
    summary: `Research Advisor prepared top 3 solutions (rec: ${normalized[0]!.title}).`,
  });

  publishSnapshot(room, db);
  return updated;
}

/**
 * Applies the human owner's 1-click choice or researched solution.
 * Buffers worker dispatch by `delayDispatchMs` (default 5000ms) so `undoEscalationChoice`
 * can cleanly cancel before firing. Pass `delayDispatchMs: 0` for immediate dispatch.
 */
export async function applyHumanEscalationChoice(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    escalationId: string;
    solutionRank?: number;
    choice?: string;
    manualGuidance?: string;
    delayDispatchMs?: number;
  },
): Promise<EscalationItem> {
  const esc = db.getEscalation(input.escalationId);
  if (!esc) throw new Error(`Escalation not found: ${input.escalationId}`);
  const task = db.getTask(esc.taskId);

  const pickedSolution =
    input.solutionRank !== undefined
      ? esc.researchSolutions.find((s) => s.rank === input.solutionRank) ?? null
      : null;

  const chosenLabel =
    pickedSolution?.title ??
    input.choice?.trim() ??
    input.manualGuidance?.trim() ??
    esc.recommendedAction ??
    "Owner decision";

  const executionPlan =
    pickedSolution?.executionPlan ??
    input.manualGuidance?.trim() ??
    input.choice?.trim() ??
    chosenLabel;

  const existingTimer = pendingHumanDispatchTimers.get(esc.id);
  if (existingTimer) {
    clearTimeout(existingTimer);
    pendingHumanDispatchTimers.delete(esc.id);
  }

  pendingUndoMap.set(esc.id, {
    previousPlainSummary: esc.plainSummary,
    previousWhyHumanNeeded: esc.whyHumanNeeded,
    previousRecommendedAction: esc.recommendedAction,
    previousChoices: [...esc.choices],
    previousTaskStage: task?.stage ?? "blocked",
    previousTaskError: task?.lastError ?? null,
    dispatched: false,
  });

  let updated = db.updateEscalation(esc.id, {
    level: "resolved",
    resolvedBy: "owner",
    resolutionSummary: chosenLabel.slice(0, 600),
    levelEnteredAt: Date.now(),
  });
  updated = db.appendEscalationAttempt(esc.id, {
    level: "owner",
    summary: chosenLabel.slice(0, 300),
    action: pickedSolution ? `solution_#${pickedSolution.rank}` : "owner_choice",
  });

  if (task && task.stage !== "done") {
    db.updateTask(task.id, { stage: "doing", lastError: null }, "owner");
  }

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: null,
    kind: "human_escalation_resolved",
    summary: `Owner applied solution: ${chosenLabel.slice(0, 140)}`,
  });

  publishSnapshot(room, db);

  const runDispatch = async () => {
    const entry = pendingUndoMap.get(esc.id);
    if (entry) entry.dispatched = true;
    pendingHumanDispatchTimers.delete(esc.id);
    pendingUndoMap.delete(esc.id);
    if (!task || task.stage === "done" || task.ownerKind === "human") return;
    try {
      await dispatchTaskStep(room, db, task.id, {
        force: true,
        feedback: `[OWNER DECISION: ${chosenLabel}] ${executionPlan}`,
      });
    } catch (err) {
      room.log.warn(`Post-decision dispatch failed for ${task.id}: ${String(err)}`);
    }
  };

  const delay = input.delayDispatchMs ?? 5000;
  if (delay <= 0) {
    await runDispatch();
  } else {
    const timer = setTimeout(() => {
      void runDispatch();
    }, delay);
    pendingHumanDispatchTimers.set(esc.id, timer);
  }

  return db.getEscalation(esc.id) ?? updated;
}

/**
 * Undoes a recent human choice within the grace window (or stops the newly spawned worker).
 */
export async function undoEscalationChoice(
  room: RoomPluginApi,
  db: CommandCenterDb,
  escalationId: string,
): Promise<EscalationItem> {
  const esc = db.getEscalation(escalationId);
  if (!esc) throw new Error(`Escalation not found: ${escalationId}`);

  const timer = pendingHumanDispatchTimers.get(esc.id);
  if (timer) {
    clearTimeout(timer);
    pendingHumanDispatchTimers.delete(esc.id);
  }
  const undo = pendingUndoMap.get(esc.id);
  pendingUndoMap.delete(esc.id);

  const task = db.getTask(esc.taskId);
  if (undo?.dispatched && task?.activeThreadId) {
    await room.sdk.threads.stop({ threadId: task.activeThreadId }).catch(() => undefined);
  }

  const restored = db.updateEscalation(esc.id, {
    level: "human",
    resolvedBy: "none",
    resolutionSummary: "",
    plainSummary: undo?.previousPlainSummary ?? esc.plainSummary,
    whyHumanNeeded: undo?.previousWhyHumanNeeded ?? esc.whyHumanNeeded,
    recommendedAction: undo?.previousRecommendedAction ?? esc.recommendedAction,
    choices: undo?.previousChoices ?? esc.choices,
    levelEnteredAt: Date.now(),
  });

  if (task && task.stage !== "done") {
    db.updateTask(
      task.id,
      {
        stage: "blocked",
        lastError: undo?.previousTaskError ?? (esc.plainSummary || esc.obstacleSummary).slice(0, 300),
      },
      "owner",
    );
  }

  db.logActivity({
    projectId: esc.projectId,
    taskId: esc.taskId,
    actorSeatId: null,
    kind: "human_escalation_undone",
    summary: `Owner undid decision for escalation ${esc.id}.`,
  });

  publishSnapshot(room, db);
  return restored;
}

/**
 * Handles idle events for `research_advisor` and operational `project_gm` threads
 * so escalations never stall silently when an agent forgets to call its tool.
 */
export async function handleEscalationAgentIdle(
  room: RoomPluginApi,
  db: CommandCenterDb,
  threadId: string,
): Promise<boolean> {
  const researchEsc = db.findEscalationByResearchThread(threadId);
  if (researchEsc && researchEsc.researchStatus === "researching") {
    await room.sdk.threads.stop({ threadId }).catch(() => undefined);
    await synthesizeTop3Fallback(room, db, researchEsc.id);
    return true;
  }

  const snap = db.getSnapshot();
  const projectByOps = snap.projects.find((p) => p.projectGmOpsThreadId === threadId);
  if (projectByOps) {
    const stuckL1 = db
      .listEscalations({ projectId: projectByOps.projectId, openOnly: true })
      .filter((e) => e.level === "project_gm");
    for (const esc of stuckL1) {
      await escalateToExecutiveGm(room, db, {
        escalationId: esc.id,
        l1Summary: "Project GM finished turn without resolving the obstacle.",
        whatWasTried: esc.attempts.map((a) => `${a.level}: ${a.summary}`).join(" | ") || esc.obstacleSummary,
      });
    }
    return stuckL1.length > 0;
  }

  return false;
}

/**
 * Watchdog helper: auto-promotes timed-out L1 -> L2 and L2 -> L3 escalations.
 */
export const STUCK_RESEARCH_MS = 90 * 1000;

export async function sweepTimedOutEscalations(
  room: RoomPluginApi,
  db: CommandCenterDb,
  now = Date.now(),
): Promise<{ escalatedToL2: string[]; escalatedToHuman: string[]; recoveredResearch: string[] }> {
  const open = db.listEscalations({ openOnly: true });
  const ar = db.getLocale() === "ar";
  const escalatedToL2: string[] = [];
  const escalatedToHuman: string[] = [];
  const recoveredResearch: string[] = [];

  for (const esc of open) {
    const elapsed = now - esc.levelEnteredAt;
    if (esc.level === "project_gm" && elapsed >= L1_TIMEOUT_MS) {
      await escalateToExecutiveGm(room, db, {
        escalationId: esc.id,
        l1Summary: `L1 timeout exceeded (${Math.round(elapsed / 60000)}m).`,
        whatWasTried: esc.attempts.map((a) => a.summary).join(" | ") || esc.obstacleSummary,
      });
      escalatedToL2.push(esc.id);
    } else if (esc.level === "executive_gm" && elapsed >= L2_TIMEOUT_MS) {
      const mins = Math.max(1, Math.round(elapsed / 60000));
      await escalateToHuman(room, db, {
        escalationId: esc.id,
        plainSummary: esc.obstacleSummary,
        whyHumanNeeded: ar
          ? `تعذّر على المدير التنفيذي حسم العائق تلقائياً خلال ${mins} دقيقة فحوّله لقرارك.`
          : `Executive GM could not resolve this automatically within ${mins}m and escalated it for your call.`,
        choices: esc.choices,
      });
      escalatedToHuman.push(esc.id);
    } else if (
      esc.level === "human" &&
      esc.researchStatus === "researching" &&
      now - esc.updatedAt >= STUCK_RESEARCH_MS
    ) {
      let threadLive = false;
      if (esc.researchThreadId && typeof room.sdk.threads.get === "function") {
        try {
          const th = await room.sdk.threads.get({ threadId: esc.researchThreadId });
          const st = (th as unknown as { status?: string } | null)?.status;
          threadLive = Boolean(
            th && th.archivedAt == null && th.deletedAt == null && (st === "active" || st === "starting"),
          );
        } catch {
          threadLive = false;
        }
      }
      if (!threadLive) {
        await synthesizeTop3Fallback(room, db, esc.id);
        recoveredResearch.push(esc.id);
      }
    }
  }

  return { escalatedToL2, escalatedToHuman, recoveredResearch };
}
