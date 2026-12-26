import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  AUTONOMY_MODES,
  AUTO_APPROVE_RISK_CAPS,
  AVATAR_KINDS,
  BOARD_LOCALES,
  DECISION_CATEGORIES,
  EVIDENCE_ATTACHMENT_KINDS,
  EVIDENCE_KINDS,
  HAT_KINDS,
  HUMAN_ONLY_REASONS,
  INTAKE_STATUSES,
  MILESTONE_STATUSES,
  MODEL_MODES,
  OWNER_KINDS,
  POOL_STRATEGIES,
  PROJECT_SEAT_MODES,
  PROJECT_STATUSES,
  RISK_LEVELS,
  SEAT_HIRERS,
  SEAT_LIFECYCLE_STATUSES,
  SEAT_SCOPES,
  SELECTION_MODES,
  SUBTASK_STATUSES,
  TASK_STAGES,
  THREAD_VISIBILITIES,
  approvalPackageSchema,
  auditSnapshotHumanItems,
  boardSnapshotSchema,
  classifyOwnerBusinessGate,
  computeProjectProgress,
  designOptionSchema,
  detectHoldOrIncompleteEvidence,
  evaluateHumanOnlyClaim,
  evidenceAttachmentSchema,
  executiveBriefSchema,
  formatGmInstructions,
  formatProjectGmInstructions,
  formatResearchAdvisorInstructions,
  formatWorkerInstructions,
  humanizeTechnicalText,
  modelChoiceEntrySchema,
  normalizeProposedTaskRisk,
  projectReferenceImageSchema,
  providerHealthSchema,
  researchSolutionSchema,
} from "./src/shared/model";
import { CommandCenterDb } from "./src/server/db";
import { generateExecutiveBrief } from "./src/server/critic";
import {
  applyHumanEscalationChoice,
  cancelAllEscalationTimers,
  escalateToExecutiveGm,
  escalateToHuman,
  raiseWorkerObstacle,
  resolveEscalation,
  submitResearchOptions,
  triggerResearchForEscalation,
  undoEscalationChoice,
} from "./src/server/escalations";
import {
  GM_TOOL_NAMES,
  PROJECT_GM_TOOL_NAMES,
  RESEARCH_ADVISOR_TOOL_NAMES,
  WORKER_TOOL_NAMES,
  approveTask,
  approveTasksBatch,
  cancelAllAutoSwarmTimers,
  checkGmWaitingHoldsForProject,
  delegateTaskToExecutiveGm,
  dispatchTaskStep,
  ensureExecutiveGmThread,
  ensureProjectGmThread,
  getLiveDeskSnapshot,
  handleThreadEvent,
  kickAutoSwarmQueue,
  kickProjectQueueExplicit,
  pauseOrResumeProject,
  proposeDesignOptions,
  publishSnapshot,
  reopenAutoApprovedTask,
  requestTaskChanges,
  retriageFullAutonomousReviews,
  scheduleAutoSwarmKick,
  startGoalAutopilot,
  stopTaskAgent,
  submitDecisionAnswersAndResume,
  toggleTaskThreadVisibility,
  triageAutonomousBlockedTasks,
} from "./src/server/orchestrator";
import {
  checkAndCloseCompletedMilestones,
  runWatchdogSweep,
} from "./src/server/watchdog";
import {
  enableSitesPlugin,
  getSitesPluginStatus,
  publishBoardSite,
} from "./src/server/site-publisher";
import {
  applySelfUpdateResultSchema,
  createSelfUpdater,
  selfUpdateStatusSchema,
} from "./src/server/self-update";
import {
  ProjectIconCache,
  findProjectIcon,
  type ProjectIconAsset,
} from "./src/server/project-icons";
import {
  buildEvidenceMediaResponse,
  buildEvidenceTextResponse,
  isPathWithinPolicy,
  openOrRevealLocalAsset,
  type EvidencePathPolicy,
} from "./src/server/evidence-media";
import {
  buildTaskApprovalPackage,
  extractAttachmentsFromText,
  extractHighlightsAndCaveats,
  mergeAttachments,
} from "./src/server/evidence-extractor";

const snapshotOutputSchema = z
  .object({
    snapshot: boardSnapshotSchema,
  })
  .strict();

const diffFileEntrySchema = z
  .object({
    path: z.string(),
    additions: z.number(),
    deletions: z.number(),
    changeKind: z.string(),
    patch: z.string().nullable(),
    truncated: z.boolean(),
  })
  .strict();

export const rpcContract = defineRpcContract({
  getBoardSnapshot: {
    input: z.null(),
    output: snapshotOutputSchema,
  },
  syncCloudroomProjects: {
    input: z.null(),
    output: z
      .object({
        syncedCount: z.number().int().min(0),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  setLocale: {
    input: z.object({ locale: z.enum(BOARD_LOCALES) }).strict(),
    output: snapshotOutputSchema,
  },
  getSelfUpdateStatus: {
    input: z.null(),
    output: selfUpdateStatusSchema,
  },
  checkSelfUpdateNow: {
    input: z.null(),
    output: selfUpdateStatusSchema,
  },
  applySelfUpdate: {
    input: z.null(),
    output: applySelfUpdateResultSchema,
  },
  dismissSelfUpdate: {
    input: z.object({ version: z.string().max(120).optional() }).strict().optional(),
    output: selfUpdateStatusSchema,
  },
  ensureGmThread: {
    input: z
      .object({
        forceRecreate: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        created: z.boolean(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  ensureProjectGmThread: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        forceRecreate: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        created: z.boolean(),
        scope: z.enum(["executive", "project"]),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  startGoalAutopilot: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        threadId: z.string(),
        status: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  submitDecisionAnswers: {
    input: z
      .object({
        answers: z
          .array(
            z
              .object({
                id: z.string().min(1).max(120),
                selectedChoices: z.array(z.string().max(160)).max(8),
                manualAnswer: z.string().max(1000).nullable().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(20),
      })
      .strict(),
    output: z
      .object({
        resumedProjects: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  getSitesHostingStatus: {
    input: z.null(),
    output: z
      .object({
        installed: z.boolean(),
        enabled: z.boolean(),
        status: z.string(),
      })
      .strict(),
  },
  enableSitesPlugin: {
    input: z.null(),
    output: z
      .object({
        ok: z.boolean(),
        enabled: z.boolean(),
        status: z.string(),
      })
      .strict(),
  },
  publishBoardSite: {
    input: z
      .object({
        slug: z.string().max(64).optional(),
        isPublic: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        requiresSitesPlugin: z.boolean().optional(),
        url: z.string().optional(),
        slug: z.string().optional(),
        isPublic: z.boolean().optional(),
        error: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  focusGmProject: {
    input: z.object({ projectId: z.string().max(160).nullable() }).strict(),
    output: snapshotOutputSchema,
  },
  updateProjectProfile: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        ultimateGoal: z.string().max(1000).optional(),
        status: z.enum(PROJECT_STATUSES).optional(),
        defaultPipelineTemplateId: z.string().min(1).max(120).optional(),
        autoAdvancePipeline: z.boolean().optional(),
        gmMode: z.enum(MODEL_MODES).optional(),
        gmProviderId: z.string().max(80).nullable().optional(),
        gmModel: z.string().max(160).nullable().optional(),
        gmReasoningLevel: z.string().max(40).nullable().optional(),
        gmPermissionMode: z.string().max(40).nullable().optional(),
        autopilotEnabled: z.boolean().optional(),
        useSwarmByDefault: z.boolean().optional(),
        designAutopilot: z.boolean().optional(),
        hasDesignReference: z.boolean().optional(),
        intakeStatus: z.enum(INTAKE_STATUSES).optional(),
        autonomyMode: z.enum(AUTONOMY_MODES).optional(),
        autoApproveMaxRisk: z.enum(AUTO_APPROVE_RISK_CAPS).optional(),
        maxConcurrentSwarms: z.number().int().min(1).max(4).optional(),
        maxAutoRevisions: z.number().int().min(0).max(3).optional(),
        pausedByOwner: z.boolean().optional(),
        autoPublishSiteOnMilestone: z.boolean().optional(),
        autoResearchBeforeHuman: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  getLiveDeskSnapshot: {
    input: z.object({ projectId: z.string().max(160).nullable().optional() }).strict(),
    output: z
      .object({
        activeSwarms: z.array(
          z
            .object({
              taskId: z.string(),
              projectId: z.string(),
              projectName: z.string(),
              title: z.string(),
              seatName: z.string(),
              stage: z.enum(TASK_STAGES),
              stepLabel: z.string(),
              useSwarm: z.boolean(),
              swarmMaxAgents: z.number().int(),
              activeThreadId: z.string().nullable(),
              descendantCount: z.number().int().min(0),
              descendantIds: z.array(z.string()),
              elapsedSec: z.number().int().min(0),
              lastHeartbeatAt: z.number().nullable(),
              riskLevel: z.enum(RISK_LEVELS),
            })
            .strict(),
        ),
        providerHealth: z.array(providerHealthSchema),
        latestBrief: executiveBriefSchema.nullable(),
        lastWatchdogRunAt: z.number().nullable(),
      })
      .strict(),
  },
  setProjectAutonomy: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        autonomyMode: z.enum(AUTONOMY_MODES).optional(),
        autoApproveMaxRisk: z.enum(AUTO_APPROVE_RISK_CAPS).optional(),
        maxConcurrentSwarms: z.number().int().min(1).max(4).optional(),
        maxAutoRevisions: z.number().int().min(0).max(3).optional(),
        autoPublishSiteOnMilestone: z.boolean().optional(),
        autoResearchBeforeHuman: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  requestEscalationResearch: {
    input: z.object({ escalationId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  applyEscalationChoice: {
    input: z
      .object({
        escalationId: z.string().min(1).max(120),
        solutionRank: z.number().int().min(1).max(3).optional(),
        choice: z.string().max(160).optional(),
        manualGuidance: z.string().max(1200).optional(),
        delayDispatchMs: z.number().int().min(0).max(30000).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  undoEscalationChoice: {
    input: z.object({ escalationId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  dismissEscalation: {
    input: z.object({ escalationId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  pauseOrResumeProject: {
    input: z
      .object({
        projectId: z.string().max(160).nullable(),
        paused: z.boolean(),
        stopActive: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  steerRunningTask: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        message: z.string().trim().min(1).max(2000),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), snapshot: boardSnapshotSchema }).strict(),
  },
  reopenAutoApprovedTask: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        reason: z.string().max(400).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  generateExecutiveBrief: {
    input: z.object({ projectId: z.string().max(160).nullable().optional() }).strict(),
    output: z
      .object({
        brief: executiveBriefSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  runWatchdogNow: {
    input: z.null(),
    output: z
      .object({
        recoveredTasks: z.array(z.string()),
        kickedTasks: z.array(z.string()),
        auditedMilestones: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  upsertMilestone: {
    input: z
      .object({
        id: z.string().min(1).max(120).optional(),
        projectId: z.string().min(1).max(160),
        title: z.string().trim().min(1).max(200),
        description: z.string().max(1000).optional(),
        orderIndex: z.number().int().min(0).optional(),
        targetDate: z.string().max(32).nullable().optional(),
        status: z.enum(MILESTONE_STATUSES).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteMilestone: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  upsertAgentSeat: {
    input: z
      .object({
        id: z.string().min(1).max(120).optional(),
        name: z.string().trim().min(1).max(80),
        role: z.string().trim().min(1).max(120),
        specialty: z.string().max(400).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        avatarKind: z.enum(AVATAR_KINDS).optional(),
        hat: z.enum(HAT_KINDS).optional(),
        providerId: z.string().max(80).nullable().optional(),
        model: z.string().max(160).nullable().optional(),
        reasoningLevel: z.string().max(40).nullable().optional(),
        permissionMode: z.string().max(40).nullable().optional(),
        modelMode: z.enum(MODEL_MODES).optional(),
        modelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        scope: z.enum(SEAT_SCOPES).optional(),
        projectId: z.string().max(160).nullable().optional(),
        lifecycleStatus: z.enum(SEAT_LIFECYCLE_STATUSES).optional(),
        hiredBy: z.enum(SEAT_HIRERS).optional(),
        hireReason: z.string().max(300).optional(),
        retireReason: z.string().max(300).optional(),
        autoRetireWhenIdle: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  archiveAgentSeat: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  retireAgentSeat: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        reason: z.string().max(300).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  reactivateAgentSeat: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  upsertProjectSeatOverride: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        seatId: z.string().min(1).max(120),
        modelMode: z.enum(PROJECT_SEAT_MODES).optional(),
        modelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        permissionMode: z.string().max(40).nullable().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  resetProjectSeatOverrides: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        seatId: z.string().min(1).max(120).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  createTask: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        milestoneId: z.string().max(120).nullable().optional(),
        title: z.string().trim().min(1).max(200),
        targetOutcome: z.string().max(500).optional(),
        description: z.string().max(4000).optional(),
        assignedSeatId: z.string().max(120).nullable().optional(),
        ownerKind: z.enum(OWNER_KINDS).optional(),
        priority: z.number().int().min(1).max(3).optional(),
        pipelineTemplateId: z.string().min(1).max(120).optional(),
        threadVisibility: z.enum(THREAD_VISIBILITIES).optional(),
        useSwarm: z.boolean().optional(),
        swarmMaxAgents: z.number().int().min(2).max(6).optional(),
        riskLevel: z.enum(RISK_LEVELS).optional(),
        humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
        humanOnlyJustification: z.string().max(400).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  updateTask: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        milestoneId: z.string().max(120).nullable().optional(),
        title: z.string().trim().min(1).max(200).optional(),
        targetOutcome: z.string().max(500).optional(),
        description: z.string().max(4000).optional(),
        assignedSeatId: z.string().max(120).nullable().optional(),
        ownerKind: z.enum(OWNER_KINDS).optional(),
        stage: z.enum(TASK_STAGES).optional(),
        priority: z.number().int().min(1).max(3).optional(),
        progressPct: z.number().int().min(0).max(100).optional(),
        pipelineTemplateId: z.string().min(1).max(120).optional(),
        currentStepIndex: z.number().int().min(0).max(12).optional(),
        threadVisibility: z.enum(THREAD_VISIBILITIES).optional(),
        useSwarm: z.boolean().optional(),
        swarmMaxAgents: z.number().int().min(2).max(6).optional(),
        riskLevel: z.enum(RISK_LEVELS).optional(),
        humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
        humanOnlyJustification: z.string().max(400).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteTask: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  dispatchTask: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        stepIndex: z.number().int().min(0).max(12).optional(),
        force: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  stopTaskAgent: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  toggleTaskThreadVisibility: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        visibility: z.enum(THREAD_VISIBILITIES),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  createSubtask: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        title: z.string().trim().min(1).max(240),
        ownerKind: z.enum(OWNER_KINDS).optional(),
        assignedSeatId: z.string().max(120).nullable().optional(),
        humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
        humanOnlyJustification: z.string().max(400).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  updateSubtask: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        title: z.string().trim().min(1).max(240).optional(),
        ownerKind: z.enum(OWNER_KINDS).optional(),
        assignedSeatId: z.string().max(120).nullable().optional(),
        status: z.enum(SUBTASK_STATUSES).optional(),
        progressPct: z.number().int().min(0).max(100).optional(),
        evidenceSummary: z.string().max(1000).optional(),
        humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
        humanOnlyJustification: z.string().max(400).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  handoffTaskToAgent: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        convertSubtasks: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  handoffSubtaskToAgent: {
    input: z
      .object({
        subtaskId: z.string().min(1).max(120),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  auditAndConvertHumanTasks: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
        apply: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        convertibleTasks: z.number().int().min(0),
        convertibleSubtasks: z.number().int().min(0),
        confirmedHuman: z.number().int().min(0),
        convertedTasks: z.number().int().min(0),
        convertedSubtasks: z.number().int().min(0),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  deleteSubtask: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  submitEvidence: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        subtaskId: z.string().max(120).nullable().optional(),
        kind: z.enum(EVIDENCE_KINDS).optional(),
        summary: z.string().trim().min(1).max(500),
        details: z.string().max(8000).optional(),
        attachments: z.array(evidenceAttachmentSchema).max(16).optional(),
        highlights: z.array(z.string().max(320)).max(8).optional(),
        caveats: z.array(z.string().max(320)).max(6).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  getTaskApprovalPackage: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z.object({ package: approvalPackageSchema }).strict(),
  },
  openEvidenceAsset: {
    input: z
      .object({
        path: z.string().min(1).max(1000),
        reveal: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        action: z.enum(["open", "reveal"]),
        error: z.string().optional(),
      })
      .strict(),
  },
  approveTask: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        note: z.string().max(1000).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  requestTaskChanges: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        feedback: z.string().trim().min(1).max(2000),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  getTaskDiffFiles: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        outcome: z.enum(["available", "no_environment", "not_applicable", "error"]),
        environmentId: z.string().nullable(),
        files: z.array(diffFileEntrySchema),
        message: z.string().nullable(),
      })
      .strict(),
  },
  getTaskDiffFile: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        path: z.string().min(1).max(1024),
      })
      .strict(),
    output: z
      .object({
        patch: z.string().nullable(),
        truncated: z.boolean(),
        error: z.string().nullable(),
      })
      .strict(),
  },
  askDecision: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
        taskId: z.string().max(120).nullable().optional(),
        prompt: z.string().trim().min(1).max(600),
        choices: z.array(z.string().trim().min(1).max(160)).min(1).max(8),
        recommendedChoices: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
        recommendation: z.string().max(600).optional(),
        selectionMode: z.enum(SELECTION_MODES).optional(),
        allowManual: z.boolean().optional(),
        category: z.enum(DECISION_CATEGORIES).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  answerDecision: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        answer: z.string().max(600).default(""),
        selectedChoices: z.array(z.string().max(160)).max(8).optional(),
        manualAnswer: z.string().max(1000).nullable().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteDecision: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  upsertTastePreference: {
    input: z
      .object({
        id: z.string().min(1).max(120).optional(),
        projectId: z.string().max(160).nullable().optional(),
        trait: z.string().trim().min(1).max(80),
        category: z.string().max(40).optional(),
        weight: z.number().int().min(-3).max(20).optional(),
        evidence: z.string().max(240).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteTastePreference: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  uploadProjectReferenceImage: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        label: z.string().trim().min(1).max(160),
        mimeType: z.enum([
          "image/png",
          "image/jpeg",
          "image/webp",
          "image/gif",
          "image/svg+xml",
        ]),
        dataBase64: z.string().min(1).max(8_500_000),
      })
      .strict(),
    output: z
      .object({
        image: projectReferenceImageSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  deleteProjectReferenceImage: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  approveTasksBatch: {
    input: z
      .object({
        taskIds: z.array(z.string().min(1).max(120)).min(1).max(30),
        note: z.string().max(1000).optional(),
      })
      .strict(),
    output: z
      .object({
        approvedIds: z.array(z.string()),
        failedIds: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  delegateTaskToGm: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        note: z.string().max(600).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  retriagePendingReviews: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        autoApprovedIds: z.array(z.string()),
        routedToGmIds: z.array(z.string()),
        keptForOwnerIds: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  requestGmBlockedTriage: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        parkedHoldIds: z.array(z.string()),
        escalatedRecoverIds: z.array(z.string()),
        notifiedProjects: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  applySeatPoolToAll: {
    input: z
      .object({
        scope: z.enum(["global", "project"]),
        projectId: z.string().min(1).max(160).optional(),
        modelMode: z.enum(PROJECT_SEAT_MODES),
        modelPool: z.array(modelChoiceEntrySchema).max(8),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        permissionMode: z.string().max(40).nullable().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  applyProjectGmToAll: {
    input: z
      .object({
        gmMode: z.enum(MODEL_MODES),
        gmProviderId: z.string().max(80).nullable().optional(),
        gmModel: z.string().max(160).nullable().optional(),
        gmReasoningLevel: z.string().max(40).nullable().optional(),
        gmPermissionMode: z.string().max(40).nullable().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  copyProjectModels: {
    input: z
      .object({
        fromProjectId: z.string().min(1).max(160),
        toProjectId: z.string().min(1).max(160),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  pruneWeakTastePreferences: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        removedCount: z.number().int().min(0),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  kickProjectQueue: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        startedIds: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
});

const MAX_REF_UPLOAD_BYTES = 6 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 15 * 1024 * 1024;
const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
};
const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

function safePathSlug(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "project";
}

function resolveReferencesRoot(db: CommandCenterDb): string {
  const dbPath = db.getDbFilePath();
  const baseDir =
    dbPath && dbPath !== ":memory:"
      ? path.dirname(path.resolve(dbPath))
      : path.join(os.tmpdir(), "cloudroom-command-center-refs");
  return path.join(baseDir, "references");
}

function buildAllowedEvidencePolicy(db: CommandCenterDb): EvidencePathPolicy {
  const snap = db.getSnapshot();
  const allowedRoots: string[] = [resolveReferencesRoot(db)];
  const dbPath = db.getDbFilePath();
  if (dbPath && dbPath !== ":memory:") {
    allowedRoots.push(path.dirname(path.resolve(dbPath)));
  }
  for (const proj of snap.projects) {
    if (proj.sourcePath && proj.sourcePath.trim()) {
      allowedRoots.push(proj.sourcePath.trim());
    }
  }
  const allowedExactFiles: string[] = [];
  for (const ev of snap.evidence) {
    for (const att of ev.attachments ?? []) {
      if (att.path && att.path.trim()) allowedExactFiles.push(att.path.trim());
    }
  }
  for (const ref of snap.projectReferenceImages ?? []) {
    if (ref.filePath && ref.filePath.trim()) allowedExactFiles.push(ref.filePath.trim());
  }
  return { allowedRoots, allowedExactFiles };
}

function boundOutput(value: unknown, maxLen = 8000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

function toolError(message: string) {
  return { isError: true as const, content: [{ type: "text" as const, text: message }] };
}

export default async function plugin(room: RoomPluginApi) {
  const db = new CommandCenterDb(room.storage.database());
  await db.migrateLegacyKvIfNeeded(room.storage.kv);

  let projectsSyncedOnce = false;
  const syncProjectsSafe = async (): Promise<number> => {
    try {
      const list = await room.sdk.projects.list();
      const count = db.syncProjects(list);
      projectsSyncedOnce = true;
      return count;
    } catch {
      return 0;
    }
  };

  // Initial best-effort sync when SDK is already bound.
  await syncProjectsSafe();

  // One-time Executive Shield v5.3 triage (Decision 2. أ):
  // Clears verified critic=pass tasks and shields HOLD/internal technical items under GM.
  if (db.getMeta("executive_shield_v53_triaged") !== "1") {
    try {
      await retriageFullAutonomousReviews(room, db, { notifyGm: true });
      db.setMeta("executive_shield_v53_triaged", "1");
    } catch (err) {
      room.log.warn(`Executive Shield startup triage failed: ${String(err)}`);
    }
  }

  // One-time Blocked Shield v5.4 triage (Decisions 1. أ & 2. أ):
  // Parks intentional GM dependency holds out of owner badge and escalates real failures to GM.
  if (db.getMeta("blocked_shield_v54_triaged") !== "1") {
    try {
      await triageAutonomousBlockedTasks(room, db);
      db.setMeta("blocked_shield_v54_triaged", "1");
    } catch (err) {
      room.log.warn(`Blocked Shield v5.4 startup triage failed: ${String(err)}`);
    }
  }

  const ensureProjectsSynced = async () => {
    if (!projectsSyncedOnce) {
      await syncProjectsSafe();
    }
  };

  // Role-scoped tool & dynamic instruction selection (no double registration with contributeInstructions).
  room.agents.configure((context) => {
    const role = context.pluginMetadata.boardRole;
    const snapshot = db.getSnapshot();

    if (role === "gm") {
      return {
        tools: [...GM_TOOL_NAMES],
        skills: [],
        instructions: formatGmInstructions(snapshot),
      };
    }

    if (role === "project_gm") {
      const pid =
        typeof context.pluginMetadata.projectId === "string"
          ? context.pluginMetadata.projectId
          : null;
      const project = pid ? db.getProject(pid) : null;
      return {
        tools: [...PROJECT_GM_TOOL_NAMES],
        skills: [],
        instructions: formatProjectGmInstructions(snapshot, project),
      };
    }

    if (role === "research_advisor") {
      const escId =
        typeof context.pluginMetadata.escalationId === "string"
          ? context.pluginMetadata.escalationId
          : null;
      const esc = escId ? db.getEscalation(escId) : null;
      return {
        tools: [...RESEARCH_ADVISOR_TOOL_NAMES],
        skills: [],
        instructions: formatResearchAdvisorInstructions(snapshot, esc),
      };
    }

    if (role === "worker") {
      const taskId =
        typeof context.pluginMetadata.taskId === "string"
          ? context.pluginMetadata.taskId
          : null;
      const seatId =
        typeof context.pluginMetadata.seatId === "string"
          ? context.pluginMetadata.seatId
          : null;
      const stepIndex =
        typeof context.pluginMetadata.stepIndex === "number"
          ? context.pluginMetadata.stepIndex
          : 0;
      const task = taskId ? db.getTask(taskId) : null;
      const seat = seatId ? db.getSeat(seatId) : null;
      const pipeline = task ? db.getPipeline(task.pipelineTemplateId) : null;
      const step = pipeline?.steps[stepIndex] ?? null;
      return {
        tools: [...WORKER_TOOL_NAMES],
        skills: [],
        ...(task
          ? { instructions: formatWorkerInstructions(snapshot, task, seat, step) }
          : {}),
      };
    }

    return { tools: [], skills: [] };
  });

  /* ── 11 Executive GM Tools ────────────────────────────────────────────── */

  room.agents.registerTool({
    name: "hq_portfolio_overview",
    description:
      "Return all projects, ultimate goals, honest progress percentages, active agent seats, open tasks, and pending owner decisions.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: ["string", "null"] },
      },
    },
    async execute(params) {
      const parsed = z
        .object({ projectId: z.string().max(160).nullable().optional() })
        .strict()
        .safeParse(params ?? {});
      if (!parsed.success) return toolError("Invalid parameters.");
      await ensureProjectsSynced();
      const snap = db.getSnapshot();
      const filterId = parsed.data.projectId ?? null;
      const projects = snap.projects
        .filter((p) => !filterId || p.projectId === filterId)
        .map((p) => ({
          ...p,
          customAgentSeatsCount: snap.projectSeatOverrides.filter(
            (ov) =>
              ov.projectId === p.projectId &&
              (ov.modelMode === "auto" ||
                (ov.modelMode === "custom" && ov.modelPool.length > 0)),
          ).length,
          progress: computeProjectProgress(p.projectId, snap.tasks, snap.subtasks),
        }));
      return boundOutput({
        focusedProjectId: snap.focusedProjectId,
        projects,
        openDecisions: snap.decisions.filter((d) => d.status === "open"),
        seats: snap.seats.filter((s) => !s.archived),
        tasks: snap.tasks
          .filter((t) => !filterId || t.projectId === filterId)
          .slice(0, 60),
      });
    },
  });

  room.agents.registerTool({
    name: "hq_set_project_goal",
    description: "Set or update a project's ultimate goal, status, pipeline auto-advance policy, or default Swarm toggle.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string" },
        ultimateGoal: { type: "string" },
        status: { type: "string", enum: ["active", "paused", "completed"] },
        autoAdvancePipeline: { type: "boolean" },
        useSwarmByDefault: { type: "boolean" },
      },
      required: ["projectId"],
    },
    async execute(params) {
      const parsed = z
        .object({
          projectId: z.string().min(1).max(160),
          ultimateGoal: z.string().max(1000).optional(),
          status: z.enum(PROJECT_STATUSES).optional(),
          autoAdvancePipeline: z.boolean().optional(),
          useSwarmByDefault: z.boolean().optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const updated = db.updateProjectProfile(parsed.data);
      db.logActivity({
        projectId: updated.projectId,
        taskId: null,
        actorSeatId: "seat_gm",
        kind: "goal_updated",
        summary: `Updated ultimate goal for ${updated.name}.`,
      });
      publishSnapshot(room, db);
      return boundOutput({ ok: true, project: updated });
    },
  });

  room.agents.registerTool({
    name: "hq_manage_milestones",
    description: "Create, update, or delete milestones for a project.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["upsert", "delete"] },
        id: { type: "string" },
        projectId: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        status: { type: "string", enum: ["planned", "active", "done"] },
      },
      required: ["action"],
    },
    async execute(params) {
      const parsed = z
        .object({
          action: z.enum(["upsert", "delete"]),
          id: z.string().min(1).max(120).optional(),
          projectId: z.string().min(1).max(160).optional(),
          title: z.string().trim().min(1).max(200).optional(),
          description: z.string().max(1000).optional(),
          status: z.enum(MILESTONE_STATUSES).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const d = parsed.data;
      if (d.action === "delete") {
        if (!d.id) return toolError("id is required.");
        db.deleteMilestone(d.id);
        publishSnapshot(room, db);
        return boundOutput({ ok: true });
      }
      if (!d.projectId || !d.title) {
        return toolError("projectId and title are required.");
      }
      const ms = db.upsertMilestone({
        id: d.id,
        projectId: d.projectId,
        title: d.title,
        description: d.description,
        status: d.status,
      });
      publishSnapshot(room, db);
      return boundOutput({ ok: true, milestone: ms });
    },
  });

  room.agents.registerTool({
    name: "hq_create_task",
    description:
      "Create a task under a project/milestone and assign it to an agent seat or human owner. Human-only tasks strictly require humanOnlyReason + humanOnlyJustification proving AI cannot do it.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string" },
        milestoneId: { type: ["string", "null"] },
        title: { type: "string" },
        targetOutcome: { type: "string" },
        description: { type: "string" },
        assignedSeatId: { type: ["string", "null"] },
        ownerKind: { type: "string", enum: ["agent", "human"] },
        priority: { type: "integer", minimum: 1, maximum: 3 },
        pipelineTemplateId: { type: "string" },
        useSwarm: { type: "boolean" },
        swarmMaxAgents: { type: "integer", minimum: 2, maximum: 6 },
        riskLevel: { type: "string", enum: [...RISK_LEVELS] },
        humanOnlyReason: { type: "string", enum: [...HUMAN_ONLY_REASONS] },
        humanOnlyJustification: { type: "string" },
      },
      required: ["projectId", "title"],
    },
    async execute(params) {
      const parsed = z
        .object({
          projectId: z.string().min(1).max(160),
          milestoneId: z.string().max(120).nullable().optional(),
          title: z.string().trim().min(1).max(200),
          targetOutcome: z.string().max(500).optional(),
          description: z.string().max(4000).optional(),
          assignedSeatId: z.string().max(120).nullable().optional(),
          ownerKind: z.enum(OWNER_KINDS).optional(),
          priority: z.number().int().min(1).max(3).optional(),
          pipelineTemplateId: z.string().min(1).max(120).optional(),
          useSwarm: z.boolean().optional(),
          swarmMaxAgents: z.number().int().min(2).max(6).optional(),
          riskLevel: z.enum(RISK_LEVELS).optional(),
          humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
          humanOnlyJustification: z.string().max(400).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      if (parsed.data.ownerKind === "human") {
        const evalRes = evaluateHumanOnlyClaim({
          title: parsed.data.title,
          targetOutcome: parsed.data.targetOutcome,
          description: parsed.data.description,
          humanOnlyReason: parsed.data.humanOnlyReason ?? null,
          humanOnlyJustification: parsed.data.humanOnlyJustification ?? "",
          requireJustification: true,
        });
        if (!evalRes.allowed) {
          return toolError(
            `HUMAN_ONLY_REJECTED (${evalRes.verdict}): ${evalRes.explanationEn} Use ownerKind="agent" or split out ONLY the irreducible human-only step with humanOnlyReason + humanOnlyJustification.`,
          );
        }
      }
      const normalizedRisk = normalizeProposedTaskRisk(
        parsed.data.riskLevel,
        parsed.data.title,
        parsed.data.targetOutcome,
        parsed.data.description,
      );
      const task = db.createTask({ ...parsed.data, riskLevel: normalizedRisk });
      publishSnapshot(room, db);
      const proj = db.getProject(task.projectId);
      if (
        task.ownerKind === "agent" &&
        (task.useSwarm || (proj && proj.autonomyMode !== "supervised"))
      ) {
        scheduleAutoSwarmKick(room, db, task.projectId, 1500);
      }
      return boundOutput({ ok: true, task });
    },
  });

  room.agents.registerTool({
    name: "hq_manage_subtasks",
    description:
      "Add, update, or delete subtasks under a task. Setting ownerKind='human' strictly requires humanOnlyReason + humanOnlyJustification proving AI cannot do it.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["add", "update", "delete"] },
        id: { type: "string" },
        taskId: { type: "string" },
        title: { type: "string" },
        ownerKind: { type: "string", enum: ["agent", "human"] },
        status: { type: "string", enum: ["todo", "doing", "blocked", "review", "done"] },
        progressPct: { type: "integer", minimum: 0, maximum: 100 },
        humanOnlyReason: { type: "string", enum: [...HUMAN_ONLY_REASONS] },
        humanOnlyJustification: { type: "string" },
      },
      required: ["action"],
    },
    async execute(params) {
      const parsed = z
        .object({
          action: z.enum(["add", "update", "delete"]),
          id: z.string().min(1).max(120).optional(),
          taskId: z.string().min(1).max(120).optional(),
          title: z.string().trim().min(1).max(240).optional(),
          ownerKind: z.enum(OWNER_KINDS).optional(),
          status: z.enum(SUBTASK_STATUSES).optional(),
          progressPct: z.number().int().min(0).max(100).optional(),
          humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().optional(),
          humanOnlyJustification: z.string().max(400).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const d = parsed.data;
      try {
        if (d.action === "delete") {
          if (!d.id) return toolError("id is required.");
          db.deleteSubtask(d.id);
          publishSnapshot(room, db);
          return boundOutput({ ok: true });
        }
        if (d.action === "add") {
          if (!d.taskId || !d.title) return toolError("taskId and title required.");
          if (d.ownerKind === "human") {
            const evalRes = evaluateHumanOnlyClaim({
              title: d.title,
              humanOnlyReason: d.humanOnlyReason ?? null,
              humanOnlyJustification: d.humanOnlyJustification ?? "",
              requireJustification: true,
            });
            if (!evalRes.allowed) {
              return toolError(
                `HUMAN_ONLY_REJECTED (${evalRes.verdict}): ${evalRes.explanationEn} Use ownerKind="agent" or split out ONLY the irreducible human-only step with humanOnlyReason + humanOnlyJustification.`,
              );
            }
          }
          const sub = db.createSubtask({
            taskId: d.taskId,
            title: d.title,
            ownerKind: d.ownerKind,
            humanOnlyReason: d.humanOnlyReason,
            humanOnlyJustification: d.humanOnlyJustification,
          });
          const parent = db.getTask(d.taskId);
          if (parent && parent.stage === "backlog" && parent.ownerKind === "agent" && parent.useSwarm) {
            scheduleAutoSwarmKick(room, db, parent.projectId, 1500);
          }
          publishSnapshot(room, db);
          return boundOutput({ ok: true, subtask: sub });
        }
        if (!d.id) return toolError("id is required.");
        if (d.ownerKind === "human") {
          const existing = db.getSubtask(d.id);
          const effectiveTitle = d.title ?? existing?.title ?? "";
          const evalRes = evaluateHumanOnlyClaim({
            title: effectiveTitle,
            humanOnlyReason: d.humanOnlyReason ?? existing?.humanOnlyReason ?? null,
            humanOnlyJustification:
              d.humanOnlyJustification ?? existing?.humanOnlyJustification ?? "",
            requireJustification: true,
          });
          if (!evalRes.allowed) {
            return toolError(
              `HUMAN_ONLY_REJECTED (${evalRes.verdict}): ${evalRes.explanationEn} Keep ownerKind="agent" unless human action is strictly required.`,
            );
          }
        }
        const sub = db.updateSubtask(d.id, {
          title: d.title,
          ownerKind: d.ownerKind,
          status: d.status,
          progressPct: d.progressPct,
          humanOnlyReason: d.humanOnlyReason,
          humanOnlyJustification: d.humanOnlyJustification,
        });
        publishSnapshot(room, db);
        return boundOutput({ ok: true, subtask: sub });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_audit_human_tasks",
    description:
      "Audit open human-assigned tasks and subtasks. When apply=true, converts AI-doable or mixed items to ownerKind='agent' (keeping genuinely confirmed human-only steps) and schedules Swarm.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: ["string", "null"] },
        apply: { type: "boolean" },
      },
    },
    async execute(params) {
      const parsed = z
        .object({
          projectId: z.string().max(160).nullable().optional(),
          apply: z.boolean().optional(),
        })
        .strict()
        .safeParse(params ?? {});
      if (!parsed.success) return toolError("Invalid parameters.");
      const snap = db.getSnapshot();
      const audit = auditSnapshotHumanItems(snap, parsed.data.projectId ?? null);
      let convertedTasks = 0;
      let convertedSubtasks = 0;
      const touchedProjects = new Set<string>();
      if (parsed.data.apply) {
        for (const subId of audit.convertibleSubtaskIds) {
          const sub = db.getSubtask(subId);
          if (!sub) continue;
          db.updateSubtask(subId, { ownerKind: "agent" });
          convertedSubtasks += 1;
          const parent = db.getTask(sub.taskId);
          if (parent) touchedProjects.add(parent.projectId);
        }
        for (const taskId of audit.convertibleTaskIds) {
          const task = db.getTask(taskId);
          if (!task) continue;
          const proj = db.getProject(task.projectId);
          db.updateTask(
            taskId,
            {
              ownerKind: "agent",
              assignedSeatId: task.assignedSeatId ?? "seat_builder",
              useSwarm: proj?.useSwarmByDefault ?? true,
              humanOnlyReason: null,
              humanOnlyJustification: "",
            },
            "owner",
          );
          convertedTasks += 1;
          touchedProjects.add(task.projectId);
        }
        if (convertedTasks > 0 || convertedSubtasks > 0) {
          db.logActivity({
            projectId: parsed.data.projectId ?? null,
            taskId: null,
            actorSeatId: "seat_gm",
            kind: "human_audit_converted",
            summary: `Audit converted ${convertedTasks} task(s) and ${convertedSubtasks} subtask(s) to AI agents.`,
          });
          publishSnapshot(room, db);
          for (const pid of touchedProjects) {
            scheduleAutoSwarmKick(room, db, pid, 1500);
          }
        }
      }
      return boundOutput({
        ok: true,
        convertibleTasks: audit.convertibleTaskIds.length,
        convertibleSubtasks: audit.convertibleSubtaskIds.length,
        confirmedHumanTasks: audit.confirmedHumanTasks,
        confirmedHumanSubtasks: audit.confirmedHumanSubtasks,
        convertedTasks,
        convertedSubtasks,
      });
    },
  });

  room.agents.registerTool({
    name: "hq_dispatch_task",
    description:
      "Start or advance a task's pipeline step in a hidden worker thread with an isolated git worktree.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string" },
        stepIndex: { type: "integer", minimum: 0, maximum: 12 },
      },
      required: ["taskId"],
    },
    async execute(params) {
      const parsed = z
        .object({
          taskId: z.string().min(1).max(120),
          stepIndex: z.number().int().min(0).max(12).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const task = await dispatchTaskStep(room, db, parsed.data.taskId, {
          stepIndex: parsed.data.stepIndex,
        });
        return boundOutput({ ok: true, task });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_steer_or_stop_agent",
    description:
      "Stop an active worker thread or send steering instructions to it. Cannot approve tasks as done.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["stop", "steer"] },
        taskId: { type: "string" },
        message: { type: "string" },
      },
      required: ["action", "taskId"],
    },
    async execute(params) {
      const parsed = z
        .object({
          action: z.enum(["stop", "steer"]),
          taskId: z.string().min(1).max(120),
          message: z.string().trim().min(1).max(2000).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        if (parsed.data.action === "stop") {
          const task = await stopTaskAgent(room, db, parsed.data.taskId);
          return boundOutput({ ok: true, task });
        }
        const task = db.getTask(parsed.data.taskId);
        if (!task?.activeThreadId) return toolError("Task has no active worker thread.");
        if (!parsed.data.message) return toolError("message is required for steer.");
        await room.sdk.threads.send({
          threadId: task.activeThreadId,
          mode: "auto",
          input: [{ type: "text", text: parsed.data.message, mentions: [] }],
        });
        return boundOutput({ ok: true, threadId: task.activeThreadId });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_ask_owner_decision",
    description:
      "Post a single- or multi-select clarification/decision card for the owner with recommended choices and optional manual answer.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: ["string", "null"] },
        taskId: { type: ["string", "null"] },
        prompt: { type: "string" },
        choices: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 },
        recommendedChoices: { type: "array", items: { type: "string" }, maxItems: 8 },
        recommendation: { type: "string" },
        selectionMode: { type: "string", enum: ["single", "multi"] },
        allowManual: { type: "boolean" },
        category: { type: "string", enum: ["requirements", "architecture", "scope", "design", "approval"] },
      },
      required: ["prompt", "choices"],
    },
    async execute(params) {
      const parsed = z
        .object({
          projectId: z.string().max(160).nullable().optional(),
          taskId: z.string().max(120).nullable().optional(),
          prompt: z.string().trim().min(1).max(600),
          choices: z.array(z.string().trim().min(1).max(160)).min(1).max(8),
          recommendedChoices: z.array(z.string().trim().min(1).max(160)).max(8).optional(),
          recommendation: z.string().max(600).optional(),
          selectionMode: z.enum(SELECTION_MODES).optional(),
          allowManual: z.boolean().optional(),
          category: z.enum(DECISION_CATEGORIES).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const card = db.askDecision(parsed.data);
      publishSnapshot(room, db);
      return boundOutput({ ok: true, decision: card });
    },
  });

  room.agents.registerTool({
    name: "hq_propose_design_options",
    description:
      "Post 3-5 non-blocking UI/UX design options (palette, layout, tradeoffs, tags). Always include previewPath (local mockup image path) or compact previewSvg wireframe for each option. Automatically proceeds using learned adaptive taste (if designAutopilot is ON) or the recommended option without stopping development.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string" },
        taskId: { type: ["string", "null"] },
        prompt: { type: "string" },
        options: {
          type: "array",
          minItems: 3,
          maxItems: 5,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              concept: { type: "string" },
              layout: { type: "string" },
              palette: { type: "array", items: { type: "string" }, maxItems: 4 },
              uxStrengths: { type: "string" },
              tradeoffs: { type: "string" },
              tags: { type: "array", items: { type: "string" }, maxItems: 6 },
              recommended: { type: "boolean" },
              previewPath: { type: "string" },
              previewSvg: { type: "string" },
            },
            required: ["id", "title", "concept"],
          },
        },
      },
      required: ["projectId", "prompt", "options"],
    },
    async execute(params) {
      const parsed = z
        .object({
          projectId: z.string().min(1).max(160),
          taskId: z.string().max(120).nullable().optional(),
          prompt: z.string().trim().min(1).max(600),
          options: z.array(designOptionSchema).min(3).max(5),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid design options payload (3-5 options required).");
      const res = await proposeDesignOptions(room, db, parsed.data);
      return boundOutput(res);
    },
  });

  room.agents.registerTool({
    name: "hq_publish_board_site",
    description:
      "Publish a static snapshot of Command Center to *.cloudroom.page (requires user to activate Sites & files plugin first). Never use thread-pages instead.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        slug: { type: "string" },
        isPublic: { type: "boolean" },
      },
    },
    async execute(params) {
      const parsed = z
        .object({
          slug: z.string().max(64).optional(),
          isPublic: z.boolean().optional(),
        })
        .strict()
        .safeParse(params ?? {});
      if (!parsed.success) return toolError("Invalid parameters.");
      const result = await publishBoardSite(room, db, parsed.data);
      if (result.ok) publishSnapshot(room, db);
      return boundOutput(result);
    },
  });

  room.agents.registerTool({
    name: "hq_manage_agent_seats",
    description:
      "List, create, rename/update, retire, or reactivate global or project-scoped agent seats.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "upsert", "retire", "reactivate"] },
        id: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
        specialty: { type: "string" },
        scope: { type: "string", enum: ["global", "project"] },
        projectId: { type: "string" },
        reason: { type: "string" },
        autoRetireWhenIdle: { type: "boolean" },
      },
      required: ["action"],
    },
    async execute(params) {
      const parsed = z
        .object({
          action: z.enum(["list", "upsert", "retire", "reactivate"]),
          id: z.string().min(1).max(120).optional(),
          name: z.string().trim().min(1).max(80).optional(),
          role: z.string().trim().min(1).max(120).optional(),
          specialty: z.string().max(400).optional(),
          scope: z.enum(SEAT_SCOPES).optional(),
          projectId: z.string().min(1).max(160).optional(),
          reason: z.string().max(300).optional(),
          autoRetireWhenIdle: z.boolean().optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      if (parsed.data.action === "list") {
        return boundOutput({
          seats: db.getSnapshot().seats.filter((s) => !s.archived),
        });
      }
      if (parsed.data.action === "retire") {
        if (!parsed.data.id) return toolError("id is required to retire.");
        try {
          const seat = db.retireProjectAgent({
            seatId: parsed.data.id,
            reason: parsed.data.reason ?? "Retired by GM.",
            retiredBy: "gm",
          });
          const proj = seat.projectId ? db.getProject(seat.projectId) : null;
          const ar = db.getLocale() === "ar";
          room.realtime.publish("owner-attention", {
            kind: "team",
            projectId: seat.projectId,
            projectName: proj?.name ?? seat.projectId ?? "Command Center",
            taskId: null,
            title: ar ? `تقاعد وكيل: ${seat.name}` : `Agent retired: ${seat.name}`,
            reason: seat.retireReason || (ar ? "اكتملت مهامه" : "Tasks completed"),
            createdAt: Date.now(),
          });
          publishSnapshot(room, db);
          return boundOutput({ ok: true, seat });
        } catch (err) {
          return toolError(String(err instanceof Error ? err.message : err));
        }
      }
      if (parsed.data.action === "reactivate") {
        if (!parsed.data.id) return toolError("id is required to reactivate.");
        try {
          const seat = db.reactivateProjectAgent(parsed.data.id);
          publishSnapshot(room, db);
          return boundOutput({ ok: true, seat });
        } catch (err) {
          return toolError(String(err instanceof Error ? err.message : err));
        }
      }
      if (!parsed.data.name || !parsed.data.role) {
        return toolError("name and role are required.");
      }
      try {
        const seat = db.upsertSeat({
          id: parsed.data.id,
          name: parsed.data.name,
          role: parsed.data.role,
          specialty: parsed.data.specialty,
          scope: parsed.data.scope,
          projectId: parsed.data.projectId,
          autoRetireWhenIdle: parsed.data.autoRetireWhenIdle,
        });
        publishSnapshot(room, db);
        return boundOutput({ ok: true, seat });
      } catch (err) {
        return toolError(String(err instanceof Error ? err.message : err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_hire_project_agent",
    description:
      "Dynamically hire a specialized project-scoped agent seat (idempotent, inherits project models, auto-retires when idle after milestone/tasks finish).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        projectId: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
        specialty: { type: "string" },
        color: { type: "string" },
        hireReason: { type: "string" },
        autoRetireWhenIdle: { type: "boolean" },
        modelInheritFromSeatId: { type: "string" },
      },
      required: ["projectId", "name", "role", "hireReason"],
    },
    async execute(params, context) {
      const parsed = z
        .object({
          projectId: z.string().min(1).max(160),
          name: z.string().trim().min(1).max(80),
          role: z.string().trim().min(1).max(120),
          specialty: z.string().max(400).optional(),
          color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
          hireReason: z.string().trim().min(1).max(300),
          autoRetireWhenIdle: z.boolean().optional(),
          modelInheritFromSeatId: z.string().min(1).max(120).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const roleMeta = (context as { thread?: { pluginMetadata?: { role?: string } } })
        ?.thread?.pluginMetadata?.role;
      const hiredBy: "gm" | "executive_gm" =
        roleMeta === "project_gm" ? "gm" : "executive_gm";
      try {
        const result = db.hireProjectAgent({
          projectId: parsed.data.projectId,
          name: parsed.data.name,
          role: parsed.data.role,
          specialty: parsed.data.specialty,
          color: parsed.data.color,
          hireReason: parsed.data.hireReason,
          hiredBy,
          autoRetireWhenIdle: parsed.data.autoRetireWhenIdle,
          modelInheritFromSeatId: parsed.data.modelInheritFromSeatId,
        });
        if (result.action === "hired" || result.action === "reactivated") {
          const proj = db.getProject(parsed.data.projectId);
          const ar = db.getLocale() === "ar";
          room.realtime.publish("owner-attention", {
            kind: "team",
            projectId: parsed.data.projectId,
            projectName: proj?.name ?? parsed.data.projectId,
            taskId: null,
            title:
              result.action === "hired"
                ? ar
                  ? `توظيف وكيل جديد: ${result.seat.name}`
                  : `New agent hired: ${result.seat.name}`
                : ar
                  ? `إعادة تفعيل وكيل: ${result.seat.name}`
                  : `Agent reactivated: ${result.seat.name}`,
            reason: `${result.seat.role} — ${parsed.data.hireReason}`,
            createdAt: Date.now(),
          });
        }
        publishSnapshot(room, db);
        return boundOutput({ ok: true, action: result.action, seat: result.seat });
      } catch (err) {
        return toolError(String(err instanceof Error ? err.message : err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_retire_project_agent",
    description:
      "Retire an idle project-scoped agent seat once its tasks or milestone are complete (refuses if active doing/review tasks remain).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        seatId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["seatId", "reason"],
    },
    async execute(params, context) {
      const parsed = z
        .object({
          seatId: z.string().min(1).max(120),
          reason: z.string().trim().min(1).max(300),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const roleMeta = (context as { thread?: { pluginMetadata?: { role?: string } } })
        ?.thread?.pluginMetadata?.role;
      const retiredBy: "gm" | "executive_gm" =
        roleMeta === "project_gm" ? "gm" : "executive_gm";
      try {
        const seat = db.retireProjectAgent({
          seatId: parsed.data.seatId,
          reason: parsed.data.reason,
          retiredBy,
        });
        const proj = seat.projectId ? db.getProject(seat.projectId) : null;
        const ar = db.getLocale() === "ar";
        room.realtime.publish("owner-attention", {
          kind: "team",
          projectId: seat.projectId,
          projectName: proj?.name ?? seat.projectId ?? "Command Center",
          taskId: null,
          title: ar ? `تقاعد وكيل: ${seat.name}` : `Agent retired: ${seat.name}`,
          reason: seat.retireReason || parsed.data.reason,
          createdAt: Date.now(),
        });
        publishSnapshot(room, db);
        return boundOutput({ ok: true, seat });
      } catch (err) {
        return toolError(String(err instanceof Error ? err.message : err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_gm_review_task",
    description:
      "Executive/Project GM technical review gate in full_autonomous projects: approve verified internal work, request revision for HOLD/gaps, defer blocked dependencies, or escalate genuine owner business gates in plain language.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string" },
        action: {
          type: "string",
          enum: [
            "approve_technical",
            "request_revision",
            "defer_waiting",
            "escalate_owner_decision",
          ],
        },
        auditNote: { type: "string" },
        revisionGuidance: { type: "string" },
        waitReason: { type: "string" },
        ownerPlainSummary: { type: "string" },
        ownerWhyNeeded: { type: "string" },
        ownerChoices: { type: "array", items: { type: "string" }, maxItems: 5 },
      },
      required: ["taskId", "action", "auditNote"],
    },
    async execute(params, context) {
      const parsed = z
        .object({
          taskId: z.string().min(1).max(120),
          action: z.enum([
            "approve_technical",
            "request_revision",
            "defer_waiting",
            "escalate_owner_decision",
          ]),
          auditNote: z.string().trim().min(1).max(600),
          revisionGuidance: z.string().max(1500).optional(),
          waitReason: z.string().max(500).optional(),
          ownerPlainSummary: z.string().max(500).optional(),
          ownerWhyNeeded: z.string().max(400).optional(),
          ownerChoices: z.array(z.string().max(160)).max(5).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");

      const task = db.getTask(parsed.data.taskId);
      if (!task) return toolError("Task not found.");
      const project = db.getProject(task.projectId);
      if (!project) return toolError("Project not found.");

      const meta = (
        context as {
          thread?: { pluginMetadata?: { boardRole?: string; role?: string } };
        }
      )?.thread?.pluginMetadata;
      const isProjectGm =
        meta?.boardRole === "project_gm" || meta?.role === "project_gm";

      if (parsed.data.action === "approve_technical") {
        if (project.autonomyMode !== "full_autonomous") {
          return toolError(
            "approve_technical is allowed only when project autonomyMode is full_autonomous.",
          );
        }
        const gate = classifyOwnerBusinessGate(task);
        if (gate.requiresOwner) {
          return toolError(
            `OWNER_GATE_PROTECTED (${gate.category}): ${gate.reason} Use escalate_owner_decision instead.`,
          );
        }
        const ev = db.listEvidenceForTask(task.id);
        const holdInfo = detectHoldOrIncompleteEvidence({
          title: task.title,
          criticSummary: task.criticSummary,
          criticVerdict: task.criticVerdict,
          evidenceSummaries: ev.map((e) => e.summary),
          caveats: ev.flatMap((e) => e.caveats),
        });
        if (holdInfo.isHold) {
          return toolError(
            `HOLD_OR_INCOMPLETE_BLOCKED: ${holdInfo.reason} Use request_revision or defer_waiting instead.`,
          );
        }
        if (isProjectGm && (task.riskLevel === "critical" || task.riskLevel === "high")) {
          const promoted = db.updateTask(
            task.id,
            {
              stage: "review",
              reviewLane: "executive_review",
              reviewLaneEnteredAt: Date.now(),
              approvalAuditNote: parsed.data.auditNote,
            },
            "owner",
          );
          db.logActivity({
            projectId: task.projectId,
            taskId: task.id,
            actorSeatId: "seat_gm",
            kind: "routed_to_gm_review",
            summary: `Project GM promoted high/critical review to Executive GM: ${task.title}`,
          });
          publishSnapshot(room, db);
          return boundOutput({
            ok: true,
            promotedTo: "executive_review",
            task: promoted,
          });
        }

        const updated = db.updateTask(
          task.id,
          {
            stage: "done",
            progressPct: 100,
            approvalSource: isProjectGm ? "gm_project" : "gm_executive",
            reviewLane: "owner",
            approvedBySeatId: "seat_gm",
            approvalAuditNote: parsed.data.auditNote,
            reviewLaneEnteredAt: null,
            lastError: null,
          },
          "owner",
        );
        db.logActivity({
          projectId: task.projectId,
          taskId: task.id,
          actorSeatId: "seat_gm",
          kind: "task_gm_approved",
          summary: `${isProjectGm ? "Project GM" : "Executive GM"} approved internal task: ${task.title}`,
        });
        publishSnapshot(room, db);
        await checkAndCloseCompletedMilestones(room, db, task.projectId);
        await checkGmWaitingHoldsForProject(
          room,
          db,
          task.projectId,
          `GM approved technical task: ${task.title}`,
        );
        await kickAutoSwarmQueue(room, db, task.projectId);
        return boundOutput({ ok: true, approved: true, task: updated });
      }

      if (parsed.data.action === "request_revision") {
        await requestTaskChanges(
          room,
          db,
          task.id,
          parsed.data.revisionGuidance || parsed.data.auditNote,
        );
        return boundOutput({ ok: true, action: "request_revision" });
      }

      if (parsed.data.action === "defer_waiting") {
        const updated = db.updateTask(
          task.id,
          {
            stage: "blocked",
            blockedKind: "gm_dependency_hold",
            blockedReason: humanizeTechnicalText(
              parsed.data.waitReason || parsed.data.auditNote,
              true,
            ).plain.slice(0, 400),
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
          summary: `GM deferred task pending dependencies: ${task.title}`,
        });
        publishSnapshot(room, db);
        return boundOutput({ ok: true, action: "defer_waiting", task: updated });
      }

      // escalate_owner_decision (plain non-technical summary + Top-3 research)
      const isAr = db.getLocale() === "ar";
      const plainSummary = humanizeTechnicalText(
        parsed.data.ownerPlainSummary || parsed.data.auditNote,
        isAr,
      ).plain;
      const whyNeeded = humanizeTechnicalText(
        parsed.data.ownerWhyNeeded ||
          (isAr
            ? "هذا القرار يتطلب موافقة المالك مباشرةً."
            : "This decision requires direct owner approval."),
        isAr,
      ).plain;
      let esc = db.findOpenEscalationByTask(task.id);
      if (!esc) {
        esc = db.createEscalation({
          projectId: task.projectId,
          taskId: task.id,
          workerThreadId: task.activeThreadId,
          level: "executive_gm",
          obstacleSummary: parsed.data.auditNote,
          rawDetails: parsed.data.ownerPlainSummary || parsed.data.auditNote,
          choices: parsed.data.ownerChoices ?? [],
        });
      }
      await escalateToHuman(room, db, {
        escalationId: esc.id,
        plainSummary,
        whyHumanNeeded: whyNeeded,
        choices: parsed.data.ownerChoices ?? [],
      });
      db.updateTask(
        task.id,
        { reviewLane: "owner", reviewLaneEnteredAt: Date.now() },
        "owner",
      );
      publishSnapshot(room, db);
      return boundOutput({ ok: true, action: "escalate_owner_decision", escalationId: esc.id });
    },
  });

  /* ── Escalation Ladder & Top-3 Research Tools ─────────────────────────── */

  room.agents.registerTool({
    name: "hq_resolve_escalation",
    description:
      "Resolve a worker obstacle escalation (as L1 Project GM or L2 Executive GM) and resume or defer the worker automatically.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        escalationId: { type: "string" },
        resolutionSummary: { type: "string" },
        workerGuidance: { type: "string" },
        action: { type: "string", enum: ["steer", "redispatch", "defer_backlog"] },
      },
      required: ["escalationId", "resolutionSummary", "workerGuidance"],
    },
    async execute(params, context) {
      const parsed = z
        .object({
          escalationId: z.string().min(1).max(120),
          resolutionSummary: z.string().trim().min(1).max(600),
          workerGuidance: z.string().trim().min(1).max(2000),
          action: z.enum(["steer", "redispatch", "defer_backlog"]).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const metaRole = (context as unknown as { pluginMetadata?: { boardRole?: string } })
          ?.pluginMetadata?.boardRole;
        const esc = db.getEscalation(parsed.data.escalationId);
        const resolverLevel =
          metaRole === "project_gm" || esc?.level === "project_gm"
            ? "project_gm"
            : "executive_gm";
        const resolved = await resolveEscalation(room, db, {
          ...parsed.data,
          resolverLevel,
        });
        return boundOutput({ ok: true, escalation: resolved });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_escalate_to_executive",
    description:
      "Escalate an unresolved L1 obstacle from Project GM to Executive GM (L2) with what you tried.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        escalationId: { type: "string" },
        l1Summary: { type: "string" },
        whatWasTried: { type: "string" },
      },
      required: ["escalationId", "l1Summary", "whatWasTried"],
    },
    async execute(params) {
      const parsed = z
        .object({
          escalationId: z.string().min(1).max(120),
          l1Summary: z.string().trim().min(1).max(500),
          whatWasTried: z.string().trim().min(1).max(1200),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const esc = await escalateToExecutiveGm(room, db, parsed.data);
        return boundOutput({ ok: true, escalation: esc });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_escalate_to_human",
    description:
      "Executive GM (L2) ONLY: escalate an unresolvable obstacle to the human owner in plain non-technical language. Auto-triggers Research Advisor for top 3 solutions when enabled.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        escalationId: { type: "string" },
        plainSummary: { type: "string" },
        whyHumanNeeded: { type: "string" },
        recommendedAction: { type: "string" },
        choices: { type: "array", items: { type: "string" }, maxItems: 5 },
      },
      required: ["escalationId", "plainSummary", "whyHumanNeeded"],
    },
    async execute(params) {
      const parsed = z
        .object({
          escalationId: z.string().min(1).max(120),
          plainSummary: z.string().trim().min(1).max(600),
          whyHumanNeeded: z.string().trim().min(1).max(400),
          recommendedAction: z.string().max(300).optional(),
          choices: z.array(z.string().trim().min(1).max(160)).max(5).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const esc = await escalateToHuman(room, db, parsed.data);
        return boundOutput({ ok: true, escalation: esc });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_submit_research_options",
    description:
      "Research Advisor (L3.5): submit EXACTLY 3 ranked solutions in plain language (rank 1 = recommended=true) for a human-escalated obstacle.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        escalationId: { type: "string" },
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
            required: ["rank", "title", "plainSummary", "executionPlan"],
          },
        },
      },
      required: ["escalationId", "solutions"],
    },
    async execute(params) {
      const parsed = z
        .object({
          escalationId: z.string().min(1).max(120),
          solutions: z.array(researchSolutionSchema).min(3).max(3),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid solutions payload (exactly 3 ranked solutions required).");
      try {
        const esc = await submitResearchOptions(room, db, parsed.data.escalationId, parsed.data.solutions);
        return boundOutput({ ok: true, escalation: esc });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  /* ── 4 Worker Tools (strictly no done approval) ────────────────────────── */

  room.agents.registerTool({
    name: "hq_worker_progress",
    description:
      "Report honest progress (0-95) or raise an obstacle (`stage=blocked`) to Project GM. Cannot set stage=done.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string" },
        progressPct: { type: "integer", minimum: 0, maximum: 95 },
        stage: { type: "string", enum: ["doing", "blocked", "review"] },
        note: { type: "string" },
      },
      required: ["taskId"],
    },
    async execute(params) {
      const parsed = z
        .object({
          taskId: z.string().min(1).max(120),
          progressPct: z.number().int().min(0).max(95).optional(),
          stage: z.enum(["doing", "blocked", "review"]).optional(),
          note: z.string().max(600).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        if (parsed.data.stage === "blocked") {
          const esc = await raiseWorkerObstacle(room, db, {
            taskId: parsed.data.taskId,
            summary: parsed.data.note?.trim() || "Worker flagged a blocker.",
            details: parsed.data.note?.trim() ?? "",
            source: "worker_blocked",
          });
          const task = db.getTask(parsed.data.taskId);
          return boundOutput({ ok: true, task, escalation: esc, routedTo: esc.level });
        }
        const task = db.updateTask(
          parsed.data.taskId,
          {
            progressPct: parsed.data.progressPct,
            stage: parsed.data.stage,
            lastError: null,
          },
          "worker",
        );
        if (parsed.data.note) {
          db.logActivity({
            projectId: task.projectId,
            taskId: task.id,
            actorSeatId: task.assignedSeatId,
            kind: "worker_progress",
            summary: parsed.data.note.slice(0, 240),
          });
        }
        publishSnapshot(room, db);
        return boundOutput({ ok: true, task });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_worker_subtask_done",
    description: "Update a subtask status with concise evidence summary.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        subtaskId: { type: "string" },
        status: { type: "string", enum: ["doing", "blocked", "review", "done"] },
        evidenceSummary: { type: "string" },
      },
      required: ["subtaskId", "status"],
    },
    async execute(params) {
      const parsed = z
        .object({
          subtaskId: z.string().min(1).max(120),
          status: z.enum(["doing", "blocked", "review", "done"]),
          evidenceSummary: z.string().max(1000).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const sub = db.updateSubtask(parsed.data.subtaskId, {
          status: parsed.data.status,
          evidenceSummary: parsed.data.evidenceSummary,
        });
        publishSnapshot(room, db);
        return boundOutput({ ok: true, subtask: sub });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_worker_submit_evidence",
    description:
      "Attach factual evidence (test output, report, diff summary, link) plus structured attachments (images, videos, build files, reports), highlights, and caveats for owner review.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string" },
        kind: { type: "string", enum: ["report", "test_output", "diff_snapshot", "link"] },
        summary: { type: "string" },
        details: { type: "string" },
        attachments: {
          type: "array",
          maxItems: 16,
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              id: { type: "string" },
              kind: { type: "string", enum: [...EVIDENCE_ATTACHMENT_KINDS] },
              label: { type: "string" },
              path: { type: ["string", "null"] },
              url: { type: ["string", "null"] },
              mimeType: { type: ["string", "null"] },
              sizeBytes: { type: ["integer", "null"] },
              caption: { type: "string" },
            },
            required: ["kind", "label"],
          },
        },
        highlights: { type: "array", items: { type: "string" }, maxItems: 8 },
        caveats: { type: "array", items: { type: "string" }, maxItems: 6 },
      },
      required: ["taskId", "summary"],
    },
    async execute(params) {
      const parsed = z
        .object({
          taskId: z.string().min(1).max(120),
          kind: z.enum(EVIDENCE_KINDS).optional(),
          summary: z.string().trim().min(1).max(500),
          details: z.string().max(8000).optional(),
          attachments: z
            .array(
              z
                .object({
                  id: z.string().min(1).max(160).optional(),
                  kind: z.enum(EVIDENCE_ATTACHMENT_KINDS),
                  label: z.string().trim().min(1).max(180),
                  path: z.string().max(800).nullable().optional(),
                  url: z.string().max(1000).nullable().optional(),
                  mimeType: z.string().max(100).nullable().optional(),
                  sizeBytes: z.number().int().min(0).nullable().optional(),
                  caption: z.string().max(320).optional(),
                })
                .strict(),
            )
            .max(16)
            .optional(),
          highlights: z.array(z.string().max(320)).max(8).optional(),
          caveats: z.array(z.string().max(320)).max(6).optional(),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      try {
        const currentTask = db.getTask(parsed.data.taskId);
        if (!currentTask) return toolError("Task not found.");
        const proj = db.getProject(currentTask.projectId);
        const rawText = `${parsed.data.summary}\n${parsed.data.details ?? ""}`;
        const extractedAtts = extractAttachmentsFromText(rawText, {
          projectRoot: proj?.sourcePath ?? null,
        });
        const explicitAtts = (parsed.data.attachments ?? []).map((a, idx) => ({
          id: a.id ?? `att_w_${Date.now().toString(36)}_${idx}`,
          kind: a.kind,
          label: a.label,
          path: a.path ?? null,
          url: a.url ?? null,
          mimeType: a.mimeType ?? null,
          sizeBytes: a.sizeBytes ?? null,
          caption: a.caption ?? "",
        }));
        const autoNotes = extractHighlightsAndCaveats(parsed.data.details ?? parsed.data.summary);
        const mergedAtts = mergeAttachments(explicitAtts, extractedAtts).slice(0, 16);
        const mergedHighlights = [
          ...new Set([...(parsed.data.highlights ?? []), ...autoNotes.highlights]),
        ].slice(0, 8);
        const mergedCaveats = [
          ...new Set([...(parsed.data.caveats ?? []), ...autoNotes.caveats]),
        ].slice(0, 6);

        const ev = db.addEvidence({
          taskId: parsed.data.taskId,
          kind: parsed.data.kind ?? "report",
          summary: parsed.data.summary,
          details: parsed.data.details,
          attachments: mergedAtts,
          highlights: mergedHighlights,
          caveats: mergedCaveats,
        });
        const pipeline =
          db.getPipeline(currentTask.pipelineTemplateId) ??
          db.getPipeline("pipe_standard");
        const steps = pipeline?.steps ?? [];
        const nextStep = steps[currentTask.currentStepIndex + 1] ?? null;
        const hasNextAuto = Boolean(nextStep && nextStep.gate === "auto");
        const stepPct =
          steps.length > 0
            ? Math.min(
                85,
                Math.round(((currentTask.currentStepIndex + 1) / steps.length) * 100),
              )
            : 50;

        const hasActiveWorker =
          currentTask.stage === "doing" && Boolean(currentTask.activeThreadId);
        const task = hasNextAuto
          ? db.updateTask(
              parsed.data.taskId,
              {
                stage: currentTask.stage === "review" ? "doing" : currentTask.stage,
                progressPct: Math.max(currentTask.progressPct, stepPct),
                lastError: null,
              },
              "worker",
            )
          : hasActiveWorker
            ? db.updateTask(
                parsed.data.taskId,
                {
                  progressPct: Math.max(currentTask.progressPct, 90),
                  lastError: null,
                },
                "worker",
              )
            : db.updateTask(
                parsed.data.taskId,
                { stage: "review", progressPct: 90, lastError: null },
                "worker",
              );
        db.logActivity({
          projectId: task.projectId,
          taskId: task.id,
          actorSeatId: task.assignedSeatId,
          kind: "evidence_submitted",
          summary: hasNextAuto
            ? `Step evidence recorded (auto-advancing to ${nextStep!.name}): ${parsed.data.summary.slice(0, 140)}`
            : `Evidence submitted: ${parsed.data.summary.slice(0, 140)}`,
        });
        publishSnapshot(room, db);
        return boundOutput({
          ok: true,
          evidence: ev,
          task,
          autoAdvancesTo: hasNextAuto ? nextStep!.name : null,
        });
      } catch (err) {
        return toolError(String(err));
      }
    },
  });

  room.agents.registerTool({
    name: "hq_worker_request_help",
    description:
      "Raise a task obstacle to Project GM (L1) first — NOT directly to the human owner. Project GM resolves it or escalates to Executive GM.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: { type: "string" },
        prompt: { type: "string" },
        choices: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
      },
      required: ["taskId", "prompt", "choices"],
    },
    async execute(params) {
      const parsed = z
        .object({
          taskId: z.string().min(1).max(120),
          prompt: z.string().trim().min(1).max(600),
          choices: z.array(z.string().trim().min(1).max(160)).min(1).max(6),
        })
        .strict()
        .safeParse(params);
      if (!parsed.success) return toolError("Invalid parameters.");
      const task = db.getTask(parsed.data.taskId);
      if (!task) return toolError("Task not found.");
      const esc = await raiseWorkerObstacle(room, db, {
        taskId: task.id,
        summary: parsed.data.prompt,
        details: parsed.data.prompt,
        choices: parsed.data.choices,
        source: "worker_help",
      });
      return boundOutput({ ok: true, escalation: esc, routedTo: esc.level });
    },
  });

  /* ── RPC Handlers ──────────────────────────────────────────────────────── */

  const selfUpdater = createSelfUpdater(room);
  selfUpdater.start();

  room.rpc.register(rpcContract, {
    async getBoardSnapshot() {
      await ensureProjectsSynced();
      return { snapshot: db.getSnapshot() };
    },
    async syncCloudroomProjects() {
      const syncedCount = await syncProjectsSafe();
      const snapshot = publishSnapshot(room, db);
      return { syncedCount, snapshot };
    },
    async setLocale({ locale }) {
      db.setLocale(locale);
      return { snapshot: publishSnapshot(room, db) };
    },
    async getSelfUpdateStatus() {
      return selfUpdater.getStatus();
    },
    async checkSelfUpdateNow() {
      return selfUpdater.checkNow();
    },
    async applySelfUpdate() {
      return selfUpdater.applySelfUpdate();
    },
    async dismissSelfUpdate(input) {
      return selfUpdater.dismiss(input?.version);
    },
    async ensureGmThread({ forceRecreate }) {
      const res = await ensureExecutiveGmThread(room, db, { forceRecreate });
      return { ...res, snapshot: db.getSnapshot() };
    },
    async ensureProjectGmThread({ projectId, forceRecreate }) {
      const res = await ensureProjectGmThread(room, db, projectId, { forceRecreate });
      return { ...res, snapshot: db.getSnapshot() };
    },
    async startGoalAutopilot({ projectId }) {
      const res = await startGoalAutopilot(room, db, projectId);
      return { ...res, snapshot: db.getSnapshot() };
    },
    async submitDecisionAnswers({ answers }) {
      const res = await submitDecisionAnswersAndResume(room, db, answers);
      return { ...res, snapshot: db.getSnapshot() };
    },
    async getSitesHostingStatus() {
      return getSitesPluginStatus(room);
    },
    async enableSitesPlugin() {
      return enableSitesPlugin(room);
    },
    async publishBoardSite(input) {
      const res = await publishBoardSite(room, db, input);
      return { ...res, snapshot: publishSnapshot(room, db) };
    },
    async focusGmProject({ projectId }) {
      db.setFocusedProjectId(projectId);
      return { snapshot: publishSnapshot(room, db) };
    },
    async updateProjectProfile(input) {
      db.updateProjectProfile(input);
      db.logActivity({
        projectId: input.projectId,
        taskId: null,
        actorSeatId: null,
        kind: "project_updated",
        summary: "Updated project goal/pipeline settings.",
      });
      publishSnapshot(room, db);
      if (
        input.useSwarmByDefault === true ||
        input.autopilotEnabled === true ||
        input.autoAdvancePipeline === true
      ) {
        await kickAutoSwarmQueue(room, db, input.projectId);
      }
      return { snapshot: db.getSnapshot() };
    },
    async upsertMilestone(input) {
      db.upsertMilestone(input);
      return { snapshot: publishSnapshot(room, db) };
    },
    async deleteMilestone({ id }) {
      db.deleteMilestone(id);
      return { snapshot: publishSnapshot(room, db) };
    },
    async upsertAgentSeat(input) {
      db.upsertSeat(input);
      return { snapshot: publishSnapshot(room, db) };
    },
    async archiveAgentSeat({ id }) {
      db.archiveSeat(id);
      return { snapshot: publishSnapshot(room, db) };
    },
    async retireAgentSeat({ id, reason }) {
      const seat = db.retireProjectAgent({
        seatId: id,
        reason: reason ?? "Retired by owner.",
        retiredBy: "owner",
      });
      const proj = seat.projectId ? db.getProject(seat.projectId) : null;
      const ar = db.getLocale() === "ar";
      room.realtime.publish("owner-attention", {
        kind: "team",
        projectId: seat.projectId,
        projectName: proj?.name ?? seat.projectId ?? "Command Center",
        taskId: null,
        title: ar ? `تقاعد وكيل: ${seat.name}` : `Agent retired: ${seat.name}`,
        reason: seat.retireReason || (ar ? "تقاعد بقرار المالك" : "Retired by owner"),
        createdAt: Date.now(),
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async reactivateAgentSeat({ id }) {
      const seat = db.reactivateProjectAgent(id);
      const proj = seat.projectId ? db.getProject(seat.projectId) : null;
      const ar = db.getLocale() === "ar";
      room.realtime.publish("owner-attention", {
        kind: "team",
        projectId: seat.projectId,
        projectName: proj?.name ?? seat.projectId ?? "Command Center",
        taskId: null,
        title: ar ? `إعادة تفعيل وكيل: ${seat.name}` : `Agent reactivated: ${seat.name}`,
        reason: seat.role,
        createdAt: Date.now(),
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async upsertProjectSeatOverride(input) {
      db.upsertProjectSeatOverride(input);
      db.logActivity({
        projectId: input.projectId,
        taskId: null,
        actorSeatId: input.seatId,
        kind: "project_seat_model_updated",
        summary: `Updated project agent model override for ${input.seatId} (${input.modelMode ?? "unchanged"}).`,
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async resetProjectSeatOverrides({ projectId, seatId }) {
      db.resetProjectSeatOverrides(projectId, seatId);
      db.logActivity({
        projectId,
        taskId: null,
        actorSeatId: seatId ?? null,
        kind: "project_seat_model_reset",
        summary: seatId
          ? `Reset ${seatId} model override to global default.`
          : "Reset all project agent model overrides to global defaults.",
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async createTask(input) {
      const task = db.createTask(input);
      publishSnapshot(room, db);
      const proj = db.getProject(task.projectId);
      if (
        task.ownerKind === "agent" &&
        (task.useSwarm || (proj && proj.autonomyMode !== "supervised"))
      ) {
        await kickAutoSwarmQueue(room, db, task.projectId);
      }
      return { snapshot: db.getSnapshot() };
    },
    async updateTask({ id, ...patch }) {
      const updated = db.updateTask(id, patch, "owner");
      publishSnapshot(room, db);
      const proj = db.getProject(updated.projectId);
      if (
        updated.stage === "backlog" &&
        updated.ownerKind === "agent" &&
        (updated.useSwarm || (proj && proj.autonomyMode !== "supervised"))
      ) {
        await kickAutoSwarmQueue(room, db, updated.projectId);
      }
      return { snapshot: db.getSnapshot() };
    },
    async deleteTask({ id }) {
      const existing = db.getTask(id);
      db.deleteTask(id);
      publishSnapshot(room, db);
      if (existing?.stage === "doing") {
        await kickAutoSwarmQueue(room, db, existing.projectId);
      }
      return { snapshot: db.getSnapshot() };
    },
    async dispatchTask({ taskId, stepIndex, force }) {
      await dispatchTaskStep(room, db, taskId, { stepIndex, force });
      return { snapshot: db.getSnapshot() };
    },
    async stopTaskAgent({ taskId }) {
      await stopTaskAgent(room, db, taskId);
      return { snapshot: db.getSnapshot() };
    },
    async toggleTaskThreadVisibility({ taskId, visibility }) {
      await toggleTaskThreadVisibility(room, db, taskId, visibility);
      return { snapshot: db.getSnapshot() };
    },
    async createSubtask(input) {
      db.createSubtask(input);
      return { snapshot: publishSnapshot(room, db) };
    },
    async updateSubtask({ id, ...patch }) {
      db.updateSubtask(id, patch);
      return { snapshot: publishSnapshot(room, db) };
    },
    async deleteSubtask({ id }) {
      db.deleteSubtask(id);
      return { snapshot: publishSnapshot(room, db) };
    },
    async handoffTaskToAgent({ taskId, convertSubtasks }) {
      const task = db.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      const proj = db.getProject(task.projectId);
      if (convertSubtasks !== false) {
        const snap = db.getSnapshot();
        for (const sub of snap.subtasks.filter((s) => s.taskId === taskId)) {
          if (sub.ownerKind !== "human" || sub.status === "done") continue;
          const ev = evaluateHumanOnlyClaim({
            title: sub.title,
            humanOnlyReason: sub.humanOnlyReason,
            humanOnlyJustification: sub.humanOnlyJustification,
            requireJustification: false,
          });
          if (!ev.allowed) {
            db.updateSubtask(sub.id, {
              ownerKind: "agent",
              humanOnlyReason: null,
              humanOnlyJustification: "",
            });
          }
        }
      }
      db.updateTask(
        taskId,
        {
          ownerKind: "agent",
          assignedSeatId: task.assignedSeatId ?? "seat_builder",
          useSwarm: proj?.useSwarmByDefault ?? true,
          humanOnlyReason: null,
          humanOnlyJustification: "",
        },
        "owner",
      );
      db.logActivity({
        projectId: task.projectId,
        taskId,
        actorSeatId: null,
        kind: "human_handed_off_to_ai",
        summary: `Handed task over to AI agent: ${task.title.slice(0, 120)}`,
      });
      publishSnapshot(room, db);
      await kickAutoSwarmQueue(room, db, task.projectId);
      return { snapshot: db.getSnapshot() };
    },
    async handoffSubtaskToAgent({ subtaskId }) {
      const sub = db.getSubtask(subtaskId);
      if (!sub) throw new Error(`Subtask not found: ${subtaskId}`);
      db.updateSubtask(subtaskId, {
        ownerKind: "agent",
        humanOnlyReason: null,
        humanOnlyJustification: "",
      });
      const parent = db.getTask(sub.taskId);
      db.logActivity({
        projectId: parent?.projectId ?? null,
        taskId: sub.taskId,
        actorSeatId: null,
        kind: "human_handed_off_to_ai",
        summary: `Handed subtask over to AI agent: ${sub.title.slice(0, 120)}`,
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async auditAndConvertHumanTasks({ projectId, apply }) {
      const snap = db.getSnapshot();
      const audit = auditSnapshotHumanItems(snap, projectId ?? null);
      let convertedTasks = 0;
      let convertedSubtasks = 0;
      const touchedProjects = new Set<string>();
      if (apply) {
        for (const subId of audit.convertibleSubtaskIds) {
          const sub = db.getSubtask(subId);
          if (!sub) continue;
          db.updateSubtask(subId, {
            ownerKind: "agent",
            humanOnlyReason: null,
            humanOnlyJustification: "",
          });
          convertedSubtasks += 1;
          const parent = db.getTask(sub.taskId);
          if (parent) touchedProjects.add(parent.projectId);
        }
        for (const taskId of audit.convertibleTaskIds) {
          const task = db.getTask(taskId);
          if (!task) continue;
          const proj = db.getProject(task.projectId);
          db.updateTask(
            taskId,
            {
              ownerKind: "agent",
              assignedSeatId: task.assignedSeatId ?? "seat_builder",
              useSwarm: proj?.useSwarmByDefault ?? true,
              humanOnlyReason: null,
              humanOnlyJustification: "",
            },
            "owner",
          );
          convertedTasks += 1;
          touchedProjects.add(task.projectId);
        }
        if (convertedTasks > 0 || convertedSubtasks > 0) {
          db.logActivity({
            projectId: projectId ?? null,
            taskId: null,
            actorSeatId: null,
            kind: "human_audit_converted",
            summary: `Converted ${convertedTasks} task(s) and ${convertedSubtasks} subtask(s) from human to AI agents.`,
          });
          publishSnapshot(room, db);
          for (const pid of touchedProjects) {
            await kickAutoSwarmQueue(room, db, pid);
          }
        }
      }
      return {
        convertibleTasks: audit.convertibleTaskIds.length,
        convertibleSubtasks: audit.convertibleSubtaskIds.length,
        confirmedHuman: audit.confirmedHumanTasks + audit.confirmedHumanSubtasks,
        convertedTasks,
        convertedSubtasks,
        snapshot: db.getSnapshot(),
      };
    },
    async submitEvidence(input) {
      const task = db.getTask(input.taskId);
      const proj = task ? db.getProject(task.projectId) : null;
      const extractedAtts = extractAttachmentsFromText(
        `${input.summary}\n${input.details ?? ""}`,
        { projectRoot: proj?.sourcePath ?? null },
      );
      const autoNotes = extractHighlightsAndCaveats(input.details ?? input.summary);
      db.addEvidence({
        taskId: input.taskId,
        subtaskId: input.subtaskId ?? null,
        authorSeatId: null,
        kind: input.kind ?? "report",
        summary: input.summary,
        details: input.details ?? "",
        attachments: mergeAttachments(input.attachments ?? [], extractedAtts).slice(0, 16),
        highlights: [...new Set([...(input.highlights ?? []), ...autoNotes.highlights])].slice(0, 8),
        caveats: [...new Set([...(input.caveats ?? []), ...autoNotes.caveats])].slice(0, 6),
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async getTaskApprovalPackage({ taskId }) {
      const pkg = await buildTaskApprovalPackage(room, db, taskId);
      return { package: pkg };
    },
    async openEvidenceAsset({ path: targetPath, reveal }) {
      try {
        return await openOrRevealLocalAsset(
          targetPath,
          reveal === true,
          process.platform,
          buildAllowedEvidencePolicy(db),
        );
      } catch (err) {
        return {
          ok: false,
          action: "reveal" as const,
          error: String(err).slice(0, 200),
        };
      }
    },
    async approveTask({ taskId, note }) {
      await approveTask(room, db, taskId, note);
      return { snapshot: db.getSnapshot() };
    },
    async requestTaskChanges({ taskId, feedback }) {
      await requestTaskChanges(room, db, taskId, feedback);
      return { snapshot: db.getSnapshot() };
    },
    async getTaskDiffFiles({ taskId }) {
      const task = db.getTask(taskId);
      if (!task || !task.environmentId) {
        return {
          outcome: "no_environment" as const,
          environmentId: null,
          files: [],
          message: "No isolated worktree environment linked to this task yet.",
        };
      }
      try {
        const res = await room.sdk.environments.diffFiles({
          environmentId: task.environmentId,
          target: "uncommitted",
        });
        if (!("files" in res)) {
          return {
            outcome: "not_applicable" as const,
            environmentId: task.environmentId,
            files: [],
            message: "Environment does not have a git diff available.",
          };
        }
        const patchMap = new Map<string, { patch: string; truncated: boolean }>();
        for (const p of res.initialPatches ?? []) {
          patchMap.set(p.path, { patch: p.patch, truncated: p.truncated });
        }
        return {
          outcome: "available" as const,
          environmentId: task.environmentId,
          files: res.files.map((f) => ({
            path: f.path,
            additions: f.additions,
            deletions: f.deletions,
            changeKind: f.changeKind,
            patch: patchMap.get(f.path)?.patch ?? null,
            truncated: patchMap.get(f.path)?.truncated ?? false,
          })),
          message: null,
        };
      } catch (err) {
        return {
          outcome: "error" as const,
          environmentId: task.environmentId,
          files: [],
          message: String(err).slice(0, 240),
        };
      }
    },
    async getTaskDiffFile({ taskId, path }) {
      const task = db.getTask(taskId);
      if (!task?.environmentId) {
        return { patch: null, truncated: false, error: "No environment linked." };
      }
      try {
        const res = await room.sdk.environments.diffPatch({
          environmentId: task.environmentId,
          paths: [path],
          target: { type: "uncommitted" },
        });
        if ("patches" in res && res.patches[0]) {
          return {
            patch: res.patches[0].patch,
            truncated: res.patches[0].truncated,
            error: res.patches[0].error ?? null,
          };
        }
        return { patch: null, truncated: false, error: "Patch unavailable." };
      } catch (err) {
        return { patch: null, truncated: false, error: String(err).slice(0, 240) };
      }
    },
    async askDecision(input) {
      db.askDecision(input);
      return { snapshot: publishSnapshot(room, db) };
    },
    async answerDecision({ id, answer, selectedChoices, manualAnswer }) {
      db.answerDecision(id, answer, { selectedChoices, manualAnswer });
      return { snapshot: publishSnapshot(room, db) };
    },
    async deleteDecision({ id }) {
      db.deleteDecision(id);
      return { snapshot: publishSnapshot(room, db) };
    },
    async upsertTastePreference(input) {
      db.upsertTastePreference(input);
      return { snapshot: publishSnapshot(room, db) };
    },
    async deleteTastePreference({ id }) {
      db.deleteTastePreference(id);
      return { snapshot: publishSnapshot(room, db) };
    },
    async uploadProjectReferenceImage({ projectId, label, mimeType, dataBase64 }) {
      const ext = MIME_TO_EXT[mimeType];
      if (!ext) throw new Error("Unsupported image MIME type.");
      const cleanedB64 = dataBase64.replace(/^data:[^;]+;base64,/i, "").trim();
      const buf = Buffer.from(cleanedB64, "base64");
      if (buf.length === 0 || buf.length > MAX_REF_UPLOAD_BYTES) {
        throw new Error("Reference image must be between 1 byte and 6 MiB.");
      }
      if (mimeType === "image/svg+xml") {
        const text = buf.toString("utf8");
        if (/<script\b|<foreignObject\b|\bon[a-z]+\s*=|javascript:/i.test(text)) {
          throw new Error("SVG contains disallowed active content.");
        }
      }
      const refsRoot = resolveReferencesRoot(db);
      const projDir = path.join(refsRoot, safePathSlug(projectId));
      fs.mkdirSync(projDir, { recursive: true });
      const fileId = `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const targetPath = path.join(projDir, `${fileId}${ext}`);
      fs.writeFileSync(targetPath, buf);
      const image = db.addProjectReferenceImage({
        id: fileId,
        projectId,
        label,
        filePath: targetPath,
        mimeType,
      });
      db.logActivity({
        projectId,
        taskId: null,
        actorSeatId: null,
        kind: "reference_image_added",
        summary: `Added design reference image: ${label}`,
      });
      return { image, snapshot: publishSnapshot(room, db) };
    },
    async deleteProjectReferenceImage({ id }) {
      const removed = db.deleteProjectReferenceImage(id);
      if (removed) {
        try {
          const refsRoot = path.resolve(resolveReferencesRoot(db));
          const resolvedFile = path.resolve(removed.filePath);
          if (
            resolvedFile.startsWith(`${refsRoot}${path.sep}`) &&
            fs.existsSync(resolvedFile)
          ) {
            fs.unlinkSync(resolvedFile);
          }
        } catch (err) {
          room.log.warn(`Could not remove reference file ${removed.filePath}: ${String(err)}`);
        }
        db.logActivity({
          projectId: removed.projectId,
          taskId: null,
          actorSeatId: null,
          kind: "reference_image_deleted",
          summary: `Removed design reference image: ${removed.label}`,
        });
      }
      return { snapshot: publishSnapshot(room, db) };
    },
    async getLiveDeskSnapshot({ projectId }) {
      return getLiveDeskSnapshot(room, db, projectId);
    },
    async setProjectAutonomy(input) {
      db.updateProjectProfile(input);
      db.logActivity({
        projectId: input.projectId,
        taskId: null,
        actorSeatId: null,
        kind: "autonomy_updated",
        summary: `Autonomy updated (${input.autonomyMode ?? "keep"}, maxSwarms=${input.maxConcurrentSwarms ?? "keep"}).`,
      });
      publishSnapshot(room, db);
      if (input.autonomyMode === "full_autonomous") {
        await retriageFullAutonomousReviews(room, db, {
          projectId: input.projectId,
          notifyGm: true,
        });
      }
      if (input.autonomyMode && input.autonomyMode !== "supervised") {
        await triageAutonomousBlockedTasks(room, db, {
          projectId: input.projectId,
        });
        await kickAutoSwarmQueue(room, db, input.projectId);
      }
      return { snapshot: db.getSnapshot() };
    },
    async pauseOrResumeProject({ projectId, paused, stopActive }) {
      await pauseOrResumeProject(room, db, projectId, paused, stopActive);
      return { snapshot: db.getSnapshot() };
    },
    async steerRunningTask({ taskId, message }) {
      const task = db.getTask(taskId);
      if (!task?.activeThreadId) {
        throw new Error("Task has no active worker thread to steer.");
      }
      await room.sdk.threads.send({
        threadId: task.activeThreadId,
        mode: "auto",
        input: [{ type: "text", text: message, mentions: [] }],
      });
      db.logActivity({
        projectId: task.projectId,
        taskId: task.id,
        actorSeatId: null,
        kind: "owner_steer",
        summary: `Owner steered running task: ${message.slice(0, 120)}`,
      });
      return { ok: true, snapshot: publishSnapshot(room, db) };
    },
    async reopenAutoApprovedTask({ taskId, reason }) {
      await reopenAutoApprovedTask(room, db, taskId, reason);
      return { snapshot: db.getSnapshot() };
    },
    async generateExecutiveBrief({ projectId }) {
      const brief = await generateExecutiveBrief(room, db, projectId);
      return { brief, snapshot: publishSnapshot(room, db) };
    },
    async runWatchdogNow() {
      const res = await runWatchdogSweep(room, db);
      return {
        recoveredTasks: res.recoveredTasks,
        kickedTasks: res.kickedTasks,
        auditedMilestones: res.auditedMilestones,
        snapshot: db.getSnapshot(),
      };
    },
    async requestEscalationResearch({ escalationId }) {
      await triggerResearchForEscalation(room, db, escalationId);
      return { snapshot: db.getSnapshot() };
    },
    async applyEscalationChoice(input) {
      await applyHumanEscalationChoice(room, db, input);
      return { snapshot: db.getSnapshot() };
    },
    async undoEscalationChoice({ escalationId }) {
      await undoEscalationChoice(room, db, escalationId);
      return { snapshot: db.getSnapshot() };
    },
    async dismissEscalation({ escalationId }) {
      db.deleteEscalation(escalationId);
      return { snapshot: publishSnapshot(room, db) };
    },
    async approveTasksBatch({ taskIds, note }) {
      const res = await approveTasksBatch(room, db, taskIds, note);
      return { ...res, snapshot: db.getSnapshot() };
    },
    async delegateTaskToGm({ taskId, note }) {
      await delegateTaskToExecutiveGm(room, db, taskId, note);
      return { snapshot: db.getSnapshot() };
    },
    async retriagePendingReviews({ projectId }) {
      const res = await retriageFullAutonomousReviews(room, db, {
        projectId: projectId ?? null,
        notifyGm: true,
      });
      return { ...res, snapshot: db.getSnapshot() };
    },
    async requestGmBlockedTriage({ projectId }) {
      const targetId = projectId ?? null;
      const triage = await triageAutonomousBlockedTasks(room, db, {
        projectId: targetId,
      });
      const snap = db.getSnapshot();
      const targetProjects = targetId
        ? snap.projects.filter((p) => p.projectId === targetId)
        : snap.projects;
      const notifiedProjects: string[] = [];
      for (const proj of targetProjects) {
        if (proj.pausedByOwner || proj.autonomyMode === "supervised") continue;
        const checked = await checkGmWaitingHoldsForProject(
          room,
          db,
          proj.projectId,
          "Manual GM blocked-task review requested",
          { force: true },
        );
        if (checked.notified) notifiedProjects.push(proj.projectId);
      }
      return {
        parkedHoldIds: triage.parkedHoldIds,
        escalatedRecoverIds: triage.escalatedRecoverIds,
        notifiedProjects,
        snapshot: db.getSnapshot(),
      };
    },
    async applySeatPoolToAll({ scope, projectId, modelMode, modelPool, poolStrategy, permissionMode }) {
      const allActive = db
        .getSnapshot()
        .seats.filter((s) => !s.archived && !s.isGm && s.lifecycleStatus === "active");
      if (scope === "global") {
        const seats = allActive.filter((s) => s.scope === "global");
        const globalMode = modelMode === "custom" ? "custom" : "auto";
        for (const s of seats) {
          db.upsertSeat({
            id: s.id,
            name: s.name,
            role: s.role,
            modelMode: globalMode,
            modelPool: modelPool.map((m) => ({ ...m })),
            ...(poolStrategy ? { poolStrategy } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
          });
        }
        db.logActivity({
          projectId: null,
          taskId: null,
          actorSeatId: null,
          kind: "seats_bulk_updated",
          summary: `Applied model config (${globalMode}) to ${seats.length} global default seats.`,
        });
      } else {
        if (!projectId) throw new Error("projectId is required for project scope.");
        const seats = allActive.filter(
          (s) => s.scope === "global" || s.projectId === projectId,
        );
        for (const s of seats) {
          db.upsertProjectSeatOverride({
            projectId,
            seatId: s.id,
            modelMode,
            modelPool: modelPool.map((m) => ({ ...m })),
            ...(poolStrategy ? { poolStrategy } : {}),
            ...(permissionMode !== undefined ? { permissionMode } : {}),
          });
        }
        db.logActivity({
          projectId,
          taskId: null,
          actorSeatId: null,
          kind: "project_seats_bulk_updated",
          summary: `Applied model config (${modelMode}) to ${seats.length} seats in project.`,
        });
      }
      return { snapshot: publishSnapshot(room, db) };
    },
    async applyProjectGmToAll(input) {
      const projects = db.getSnapshot().projects;
      for (const p of projects) {
        db.updateProjectProfile({
          projectId: p.projectId,
          gmMode: input.gmMode,
          ...(input.gmProviderId !== undefined ? { gmProviderId: input.gmProviderId } : {}),
          ...(input.gmModel !== undefined ? { gmModel: input.gmModel } : {}),
          ...(input.gmReasoningLevel !== undefined ? { gmReasoningLevel: input.gmReasoningLevel } : {}),
          ...(input.gmPermissionMode !== undefined ? { gmPermissionMode: input.gmPermissionMode } : {}),
        });
      }
      db.logActivity({
        projectId: null,
        taskId: null,
        actorSeatId: null,
        kind: "project_gm_bulk_updated",
        summary: `Applied GM config (${input.gmMode}) to ${projects.length} projects.`,
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async copyProjectModels({ fromProjectId, toProjectId }) {
      db.copyProjectModelConfig(fromProjectId, toProjectId);
      db.logActivity({
        projectId: toProjectId,
        taskId: null,
        actorSeatId: null,
        kind: "project_models_copied",
        summary: `Copied GM & agent seat overrides from ${fromProjectId}.`,
      });
      return { snapshot: publishSnapshot(room, db) };
    },
    async pruneWeakTastePreferences({ projectId }) {
      const removedCount = db.pruneWeakTastePreferences(projectId);
      return { removedCount, snapshot: publishSnapshot(room, db) };
    },
    async kickProjectQueue({ projectId }) {
      const startedIds = await kickProjectQueueExplicit(room, db, projectId ?? null);
      return { startedIds, snapshot: db.getSnapshot() };
    },
  });

  /* ── Local Project Icon, Reference Preview & Evidence Media Routes ─────── */

  const iconCache = new ProjectIconCache<ProjectIconAsset>((projectId, signal) =>
    findProjectIcon(
      {
        listFiles: (args) => room.sdk.projects.files(args),
        readFile: (args) => room.sdk.projects.fileContent(args),
        getSourcePath: (pid) => db.getProject(pid)?.sourcePath ?? null,
      },
      projectId,
      signal,
    ),
  );

  if (typeof room.http?.route === "function") {
    room.http.route(
      "GET",
      "/project-icon",
      async (c) => {
        const projectId = c.req.query("projectId")?.trim() ?? "";
        if (!projectId) return new Response(null, { status: 400 });
        try {
          const icon = await iconCache.get(projectId);
          if (!icon) {
            return new Response(null, {
              status: 404,
              headers: { "Cache-Control": "private, max-age=60" },
            });
          }
          return new Response(icon.bytes, {
            status: 200,
            headers: {
              "Content-Type": icon.mimeType,
              "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, max-age=300",
            },
          });
        } catch (err) {
          room.log.debug(`project-icon failed for ${projectId}: ${String(err)}`);
          return new Response(null, {
            status: 404,
            headers: { "Cache-Control": "private, max-age=60" },
          });
        }
      },
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/evidence-media",
      async (c) =>
        buildEvidenceMediaResponse(
          c.req.raw,
          c.req.query("path"),
          buildAllowedEvidencePolicy(db),
        ),
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/evidence-text",
      async (c) =>
        buildEvidenceTextResponse(
          c.req.query("path"),
          buildAllowedEvidencePolicy(db),
        ),
      { auth: "local" },
    );

    room.http.route(
      "GET",
      "/preview-image",
      async (c) => {
        const rawPath = c.req.query("path")?.trim() ?? "";
        if (
          !rawPath ||
          rawPath.includes("\0") ||
          rawPath.startsWith("\\\\") ||
          rawPath.startsWith("//") ||
          !path.isAbsolute(rawPath)
        ) {
          return c.json({ ok: false, error: "Absolute image path required" }, 400);
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(rawPath);
        } catch {
          return c.json({ ok: false, error: "Image not found" }, 404);
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(realTarget);
        } catch {
          return c.json({ ok: false, error: "Image not accessible" }, 404);
        }
        if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) {
          return c.json({ ok: false, error: "Invalid image file or exceeds 15 MiB" }, 400);
        }
        if (!isPathWithinPolicy(realTarget, buildAllowedEvidencePolicy(db))) {
          return c.json({ ok: false, error: "Path outside allowed project roots" }, 403);
        }
        const ext = path.extname(realTarget).toLowerCase();
        const mime = EXT_TO_MIME[ext];
        if (!mime) {
          return c.json({ ok: false, error: "Unsupported image extension" }, 400);
        }
        const bytes = fs.readFileSync(realTarget);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": mime,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, max-age=60",
          },
        });
      },
      { auth: "local" },
    );
  }

  /* ── Background Watchdog & Thread Lifecycle Hooks ──────────────────────── */

  if (typeof room.background?.schedule === "function") {
    room.background.schedule("command-center-watchdog", "*/3 * * * *", async () => {
      await runWatchdogSweep(room, db);
      await selfUpdater.maybeCheck();
    });
  }

  const lastHeartbeatWrite = new Map<string, number>();

  room.events.on("experimental_thread.events", (event) => {
    const raw = event as unknown as { thread?: { id?: string } };
    const threadId = raw.thread?.id;
    if (!threadId) return undefined;
    const now = Date.now();
    const prev = lastHeartbeatWrite.get(threadId) ?? 0;
    if (now - prev < 15_000) return undefined;
    const task = db.findTaskByThreadId(threadId);
    if (task) {
      lastHeartbeatWrite.set(threadId, now);
      db.touchTaskHeartbeat(task.id, now);
    }
    return undefined;
  });

  room.events.on("experimental_provider.rateLimits", (event) => {
    const raw = event as unknown as {
      rateLimits?: {
        providerId?: string;
        status?: "allowed" | "warning" | "blocked" | "unknown";
        reachedReason?: string | null;
        windows?: Array<{ usedPercent?: number; resetsAtMs?: number | null }>;
      };
      observedAtMs?: number;
    };
    const rl = raw.rateLimits;
    if (!rl?.providerId) return undefined;
    const windows = Array.isArray(rl.windows) ? rl.windows : [];
    const usedPercents = windows
      .map((w) => w.usedPercent)
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    const maxUsed = usedPercents.length > 0 ? Math.max(...usedPercents) : null;
    const resets = windows
      .map((w) => w.resetsAtMs)
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    const nearestReset = resets.length > 0 ? Math.min(...resets) : null;
    db.upsertProviderHealth({
      providerId: rl.providerId,
      status: rl.status ?? "unknown",
      usedPercent: maxUsed,
      resetsAtMs: nearestReset,
      reason: rl.reachedReason ?? "",
      updatedAt: raw.observedAtMs ?? Date.now(),
    });
    publishSnapshot(room, db);
    return undefined;
  });

  room.events.on("thread.idle", (event) => {
    const raw = event as unknown as { thread?: { id?: string } };
    if (raw.thread?.id) {
      return handleThreadEvent(room, db, "idle", raw.thread.id);
    }
    return undefined;
  });

  room.events.on("thread.failed", (event) => {
    const raw = event as unknown as {
      thread?: { id?: string };
      error?: string;
    };
    if (raw.thread?.id) {
      return handleThreadEvent(room, db, "failed", raw.thread.id, raw.error);
    }
    return undefined;
  });

  room.events.on("interaction.pending", (event) => {
    const raw = event as unknown as { thread?: { id?: string } };
    if (raw.thread?.id) {
      return handleThreadEvent(room, db, "attention", raw.thread.id);
    }
    return undefined;
  });

  /* ── CLI Registration ──────────────────────────────────────────────────── */

  room.cli.register({
    name: "command-center",
    summary:
      "Inspect and control Executive Board projects, goals, pipelines, agents, decisions, and GM.",
    commands: [
      { name: "status", usage: "room-cli command-center status", summary: "Summary counts." },
      { name: "portfolio", usage: "room-cli command-center portfolio", summary: "List all projects and honest progress." },
      { name: "tasks", usage: "room-cli command-center tasks [projectId]", summary: "List tasks and stages." },
      { name: "agents", usage: "room-cli command-center agents", summary: "List agent seats." },
      { name: "decisions", usage: "room-cli command-center decisions", summary: "List Captain's Calls." },
      { name: "gm", usage: "room-cli command-center gm", summary: "Show Executive GM thread id." },
      { name: "audit-human", usage: "room-cli command-center audit-human [projectId]", summary: "Audit human-assigned tasks and subtasks." },
      { name: "defaults", usage: "room-cli command-center defaults", summary: "Print portable locale and global agent seat defaults as JSON." },
      { name: "apply-defaults", usage: "room-cli command-center apply-defaults --file <path>", summary: "Apply portable locale and global agent seat defaults from JSON." },
    ],
    async run(argv) {
      await ensureProjectsSynced();
      const sub = argv[0] ?? "status";
      const snap = db.getSnapshot();
      if (sub === "status") {
        return {
          exitCode: 0,
          stdout: boundOutput({
            projects: snap.projects.length,
            gmThreadId: snap.gmThreadId,
            activeSeats: snap.seats.filter((s) => !s.archived).length,
            totalTasks: snap.tasks.length,
            reviewTasks: snap.tasks.filter((t) => t.stage === "review").length,
            blockedTasks: snap.tasks.filter((t) => t.stage === "blocked").length,
            doneTasks: snap.tasks.filter((t) => t.stage === "done").length,
            openDecisions: snap.decisions.filter((d) => d.status === "open").length,
          }),
        };
      }
      if (sub === "portfolio") {
        const rows = snap.projects.map((p) => ({
          projectId: p.projectId,
          name: p.name,
          status: p.status,
          ultimateGoal: p.ultimateGoal,
          progress: computeProjectProgress(p.projectId, snap.tasks, snap.subtasks),
        }));
        return { exitCode: 0, stdout: boundOutput({ projects: rows }) };
      }
      if (sub === "tasks") {
        const filterId = argv[1] ?? null;
        const tasks = snap.tasks
          .filter((t) => !filterId || t.projectId === filterId)
          .slice(0, 80);
        return { exitCode: 0, stdout: boundOutput({ tasks }) };
      }
      if (sub === "agents") {
        return {
          exitCode: 0,
          stdout: boundOutput({ seats: snap.seats.filter((s) => !s.archived) }),
        };
      }
      if (sub === "decisions") {
        return {
          exitCode: 0,
          stdout: boundOutput({ decisions: snap.decisions.slice(0, 60) }),
        };
      }
      if (sub === "gm") {
        return {
          exitCode: 0,
          stdout: boundOutput({
            gmThreadId: snap.gmThreadId,
            focusedProjectId: snap.focusedProjectId,
          }),
        };
      }
      if (sub === "audit-human") {
        const filterId = argv[1] ?? null;
        const audit = auditSnapshotHumanItems(snap, filterId);
        return {
          exitCode: 0,
          stdout: boundOutput(
            {
              confirmedHumanTasks: audit.confirmedHumanTasks,
              confirmedHumanSubtasks: audit.confirmedHumanSubtasks,
              convertibleTaskIds: audit.convertibleTaskIds,
              convertibleSubtaskIds: audit.convertibleSubtaskIds,
              tasks: audit.taskFindings.map((f) => ({
                id: f.task.id,
                title: f.task.title,
                verdict: f.evaluation.verdict,
                allowed: f.evaluation.allowed,
                aiSignals: f.evaluation.aiSignals,
                humanSignals: f.evaluation.humanSignals,
              })),
              subtasks: audit.subtaskFindings.map((f) => ({
                id: f.subtask.id,
                taskId: f.task.id,
                title: f.subtask.title,
                verdict: f.evaluation.verdict,
                allowed: f.evaluation.allowed,
                aiSignals: f.evaluation.aiSignals,
                humanSignals: f.evaluation.humanSignals,
              })),
            },
            16000,
          ),
        };
      }
      if (sub === "defaults") {
        const globalSeats = snap.seats
          .filter((s) => !s.archived && s.scope === "global")
          .map((s) => ({
            id: s.id,
            name: s.name,
            role: s.role,
            modelMode: s.modelMode,
            modelPool: s.modelPool,
            poolStrategy: s.poolStrategy,
            permissionMode: s.permissionMode,
          }));
        return {
          exitCode: 0,
          stdout: boundOutput({ locale: snap.locale, globalSeats }, 16000),
        };
      }
      if (sub === "apply-defaults") {
        const fileFlagIdx = argv.indexOf("--file");
        const filePath = fileFlagIdx >= 0 ? argv[fileFlagIdx + 1] : null;
        if (!filePath || !fs.existsSync(filePath)) {
          return {
            exitCode: 1,
            stderr: "Usage: room-cli command-center apply-defaults --file <path>",
          };
        }
        try {
          const parsedPayload = z
            .object({
              locale: z.enum(BOARD_LOCALES).optional(),
              globalSeats: z
                .array(
                  z.object({
                    id: z.string().min(1).max(120),
                    name: z.string().min(1).max(80).optional(),
                    role: z.string().min(1).max(120).optional(),
                    modelMode: z.enum(MODEL_MODES).optional(),
                    modelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
                    poolStrategy: z.enum(POOL_STRATEGIES).optional(),
                    permissionMode: z.string().max(40).nullable().optional(),
                  }),
                )
                .optional(),
            })
            .safeParse(JSON.parse(fs.readFileSync(filePath, "utf8")));
          if (!parsedPayload.success) {
            return { exitCode: 1, stderr: "Invalid defaults JSON payload." };
          }
          if (parsedPayload.data.locale) {
            db.setLocale(parsedPayload.data.locale);
          }
          const updatedSeats: string[] = [];
          for (const gs of parsedPayload.data.globalSeats ?? []) {
            const existing = db.getSeat(gs.id);
            if (!existing || existing.scope !== "global") continue;
            db.upsertSeat({
              id: existing.id,
              name: gs.name ?? existing.name,
              role: gs.role ?? existing.role,
              modelMode: gs.modelMode ?? existing.modelMode,
              modelPool: gs.modelPool ?? existing.modelPool,
              poolStrategy: gs.poolStrategy ?? existing.poolStrategy,
              permissionMode:
                gs.permissionMode !== undefined
                  ? gs.permissionMode
                  : existing.permissionMode,
              scope: "global",
            });
            updatedSeats.push(existing.id);
          }
          publishSnapshot(room, db);
          return {
            exitCode: 0,
            stdout: boundOutput({
              ok: true,
              locale: db.getLocale(),
              updatedSeats,
            }),
          };
        } catch (err) {
          return {
            exitCode: 1,
            stderr: `Failed to apply defaults: ${String(err).slice(0, 200)}`,
          };
        }
      }
      return {
        exitCode: 1,
        stderr: `Unknown subcommand: ${sub}. Expected status, portfolio, tasks, agents, decisions, gm, audit-human, defaults, or apply-defaults.`,
      };
    },
  });

  room.log.info("command-center v2 (Executive Board + Single GM + SQLite) loaded");
  room.onDispose(() => {
    selfUpdater.dispose();
    iconCache.dispose();
    cancelAllAutoSwarmTimers();
    cancelAllEscalationTimers();
    room.log.info("command-center disposed");
  });
}
