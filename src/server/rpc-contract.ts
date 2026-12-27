import { defineRpcContract } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  ALL_PROJECTS_GM_MODES,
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
  MERGE_POLICIES,
  MILESTONE_STATUSES,
  MODEL_MODES,
  OWNER_KINDS,
  PENDING_INTERACTION_CATEGORIES,
  POOL_STRATEGIES,
  PROJECT_GM_MODES,
  PROJECT_SEAT_MODES,
  PROJECT_STATUSES,
  RISK_LEVELS,
  SEAT_HIRERS,
  SEAT_LIFECYCLE_STATUSES,
  SEAT_SCOPES,
  SELECTION_MODES,
  SUBTASK_STATUSES,
  TAKEOVER_KINDS,
  TASK_STAGES,
  THREAD_VISIBILITIES,
  approvalPackageSchema,
  boardSnapshotSchema,
  capabilityInventorySchema,
  interactionResponsePayloadSchema,
  designOptionSchema,
  evidenceAttachmentSchema,
  evidenceItemSchema,
  executionCapabilityPolicySchema,
  executiveBriefSchema,
  executiveCustomFollowUpSchema,
  modelChoiceEntrySchema,
  morningHandoverReportSchema,
  overnightMissionStateSchema,
  phonePushSettingsSchema,
  projectBudgetPolicySchema,
  projectMemorySchema,
  projectReferenceImageSchema,
  providerHealthSchema,
  researchSolutionSchema,
  smartHarnessPolicySchema,
  allProjectsGmDefaultSchema,
  takeoverSessionSchema,
  taskRuntimeResourcesSchema,
} from "../shared/model";
import {
  applySelfUpdateResultSchema,
  selfUpdateStatusSchema,
} from "./self-update";

const emptyRpcInputSchema = z.union([z.null(), z.object({}).passthrough()]).optional();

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
    input: emptyRpcInputSchema,
    output: snapshotOutputSchema,
  },
  syncCloudroomProjects: {
    input: emptyRpcInputSchema,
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
    input: emptyRpcInputSchema,
    output: selfUpdateStatusSchema,
  },
  checkSelfUpdateNow: {
    input: emptyRpcInputSchema,
    output: selfUpdateStatusSchema,
  },
  applySelfUpdate: {
    input: emptyRpcInputSchema,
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
        staleToolsPending: z.boolean().optional(),
        rotatedFromThreadId: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  sendExecutiveGmFollowUp: {
    input: z
      .object({
        prompt: z.string().min(1).max(2000),
        label: z.string().max(160).optional(),
        projectId: z.string().max(160).nullable().optional(),
        includeLivePulse: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        threadId: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  saveExecutiveCustomFollowUps: {
    input: z
      .object({
        items: z.array(executiveCustomFollowUpSchema).max(12),
      })
      .strict(),
    output: z
      .object({
        items: z.array(executiveCustomFollowUpSchema),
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
        staleToolsPending: z.boolean().optional(),
        rotatedFromThreadId: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  ensureAgentSeatThread: {
    input: z
      .object({
        seatId: z.string().min(1).max(120),
        projectId: z.string().max(160).nullable().optional(),
        forceRecreate: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        created: z.boolean(),
        seatId: z.string(),
        projectId: z.string().nullable(),
        scope: z.enum(["executive", "project", "global"]),
        staleToolsPending: z.boolean().optional(),
        rotatedFromThreadId: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  startGoalAutopilot: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        autoEnhance: z.boolean().optional(),
        autoBreakdown: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
        status: z.string(),
        enhancedGoal: z.string(),
        planSummary: z
          .object({
            createdMilestones: z.number().int().min(0),
            createdTasks: z.number().int().min(0),
            createdSubtasks: z.number().int().min(0),
            updatedTasks: z.number().int().min(0),
            usedAi: z.boolean(),
          })
          .nullable(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  enhanceProjectGoal: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        rawGoal: z.string().min(1).max(8000),
      })
      .strict(),
    output: z
      .object({
        enhancedGoal: z.string(),
        usedAi: z.boolean(),
        highlights: z.array(z.string()),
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
                responsePayload: interactionResponsePayloadSchema.nullable().optional(),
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
    input: emptyRpcInputSchema,
    output: z
      .object({
        installed: z.boolean(),
        enabled: z.boolean(),
        status: z.string(),
      })
      .strict(),
  },
  enableSitesPlugin: {
    input: emptyRpcInputSchema,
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
        ultimateGoal: z.string().max(8000).optional(),
        status: z.enum(PROJECT_STATUSES).optional(),
        defaultPipelineTemplateId: z.string().min(1).max(120).optional(),
        autoAdvancePipeline: z.boolean().optional(),
        gmMode: z.enum(PROJECT_GM_MODES).optional(),
        gmProviderId: z.string().max(80).nullable().optional(),
        gmModel: z.string().max(160).nullable().optional(),
        gmReasoningLevel: z.string().max(40).nullable().optional(),
        gmPermissionMode: z.string().max(40).nullable().optional(),
        gmModelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        gmPoolStrategy: z.enum(POOL_STRATEGIES).optional(),
        autopilotEnabled: z.boolean().optional(),
        useSwarmByDefault: z.boolean().optional(),
        designAutopilot: z.boolean().optional(),
        hasDesignReference: z.boolean().optional(),
        intakeStatus: z.enum(INTAKE_STATUSES).optional(),
        autonomyMode: z.enum(AUTONOMY_MODES).optional(),
        autoApproveMaxRisk: z.enum(AUTO_APPROVE_RISK_CAPS).optional(),
        maxConcurrentSwarms: z.number().int().min(1).max(8).optional(),
        maxAutoRevisions: z.number().int().min(0).max(6).optional(),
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
              descendants: z.array(
                z
                  .object({
                    threadId: z.string(),
                    title: z.string(),
                    status: z.string(),
                    model: z.string().nullable(),
                    elapsedSec: z.number().int().min(0),
                  })
                  .strict(),
              ),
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
        maxConcurrentSwarms: z.number().int().min(1).max(8).optional(),
        maxAutoRevisions: z.number().int().min(0).max(6).optional(),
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
        responsePayload: interactionResponsePayloadSchema.nullable().optional(),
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
    input: emptyRpcInputSchema,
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
        responsePayload: interactionResponsePayloadSchema.nullable().optional(),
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
  addProjectReferenceFile: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        label: z.string().trim().max(160).optional(),
        filename: z.string().trim().min(1).max(260),
        mimeType: z.string().max(120).optional(),
        dataBase64: z.string().min(1).max(21_000_000),
        noteText: z.string().max(8000).optional(),
      })
      .strict(),
    output: z
      .object({
        reference: projectReferenceImageSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  addProjectReferenceLink: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        label: z.string().trim().max(160).optional(),
        url: z.string().trim().min(1).max(2048),
        noteText: z.string().max(8000).optional(),
      })
      .strict(),
    output: z
      .object({
        reference: projectReferenceImageSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  addProjectReferenceNote: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        label: z.string().trim().min(1).max(160),
        noteText: z.string().trim().min(1).max(8000),
      })
      .strict(),
    output: z
      .object({
        reference: projectReferenceImageSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  addProjectReferenceLocalPath: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        label: z.string().trim().max(160).optional(),
        filePath: z.string().trim().min(1).max(600),
      })
      .strict(),
    output: z
      .object({
        reference: projectReferenceImageSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  openProjectReference: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        action: z.enum(["open", "reveal"]),
        error: z.string().optional(),
      })
      .strict(),
  },
  syncProjectMemory: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        force: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        memory: projectMemorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  updateProjectMemoryRules: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        pinnedOwnerRules: z.string().max(4000),
      })
      .strict(),
    output: z
      .object({
        memory: projectMemorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  createProjectSafetyCheckpoint: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        reason: z.string().max(120).optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        checkpointRef: z.string().nullable(),
        checkpointSha: z.string().nullable(),
        dirtyCheckpointRef: z.string().nullable(),
        dirtyFileCount: z.number().int().min(0),
        error: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  openExternalUrl: {
    input: z.object({ url: z.string().min(1).max(2048) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        error: z.string().optional(),
      })
      .strict(),
  },
  resolveAndPreviewChatFile: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
        threadId: z.string().max(200).nullable().optional(),
        href: z.string().max(2048),
        linkText: z.string().max(500).optional(),
        messageContext: z.string().max(1200).optional(),
        occurrenceIndex: z.number().int().min(0).max(500).optional(),
        inspectOnly: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        kind: z.enum(["markdown", "text", "image", "external", "url"]),
        resolvedPath: z.string(),
        resolvedUrl: z.string().optional(),
        isDirectory: z.boolean().optional(),
        name: z.string(),
        ext: z.string(),
        line: z.number().int().nullable(),
        text: z.string().optional(),
        truncated: z.boolean().optional(),
        mediaUrl: z.string().optional(),
        error: z.string().optional(),
      })
      .strict(),
  },
  openLocalChatFile: {
    input: z
      .object({
        path: z.string().min(1).max(1024),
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
  setTaskDependencies: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        dependsOn: z.array(z.string().min(1).max(120)).max(30),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  updateProjectOrchestrationConfig: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        verifyCommands: z.array(z.string().max(240)).max(6).optional(),
        mergePolicy: z.enum(MERGE_POLICIES).optional(),
        bestOfTwoEnabled: z.boolean().optional(),
        autoCompactPct: z.number().int().min(50).max(95).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  detectProjectVerifyCommands: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        commands: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  retryMergeQueueItem: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  dismissMergeQueueItem: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  addProjectLesson: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        scopePaths: z.array(z.string().max(300)).max(20).optional(),
        antiPattern: z.string().trim().min(1).max(320),
        fixPattern: z.string().trim().min(1).max(320),
        pinned: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  toggleProjectLessonPin: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        pinned: z.boolean(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteProjectLesson: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  triggerBestOfTwo: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  getCapabilitiesAndPolicies: {
    input: z
      .object({
        force: z.boolean().optional(),
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        capabilities: capabilityInventorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  updateProjectCapabilityPolicy: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        policy: executionCapabilityPolicySchema.partial(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  connectMcpConnector: {
    input: z
      .object({
        slugOrName: z.string().trim().min(1).max(120),
        url: z.string().max(600).optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        authUrl: z.string().max(1200).nullable().optional(),
        message: z.string().max(400).optional(),
        capabilities: capabilityInventorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  refreshMcpConnector: {
    input: z.object({ name: z.string().trim().min(1).max(120) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        capabilities: capabilityInventorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  revokeComputerUseGrant: {
    input: z.object({ threadId: z.string().min(1).max(200) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        capabilities: capabilityInventorySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  respondPendingInteraction: {
    input: z
      .object({
        threadId: z.string().min(1).max(200),
        interactionId: z.string().min(1).max(200),
        category: z.enum(PENDING_INTERACTION_CATEGORIES),
        decision: z.string().max(60).optional(),
        answers: z
          .record(
            z.string().max(120),
            z
              .object({
                selected: z.array(z.string().max(200)).max(20),
                freeText: z.string().max(1000).optional(),
              })
              .strict(),
          )
          .refine((obj) => Object.keys(obj).length <= 32, {
            message: "At most 32 answer entries allowed.",
          })
          .optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  inspectTaskRuntimeResources: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        resources: taskRuntimeResourcesSchema,
      })
      .strict(),
  },
  revealOrReleaseTaskBrowser: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        tabId: z.string().max(200).nullable().optional(),
        releaseLease: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        threadId: z.string().nullable(),
      })
      .strict(),
  },
  captureTaskBrowserEvidence: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        tabId: z.string().max(200).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        filePath: z.string().nullable(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  takeOverTaskLive: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        session: takeoverSessionSchema,
        threadId: z.string().nullable(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  markTakeoverHumanActive: {
    input: z.object({ takeoverId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        session: takeoverSessionSchema,
        threadId: z.string().nullable(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  resumeTaskFromTakeover: {
    input: z
      .object({
        takeoverId: z.string().min(1).max(160),
        ownerNote: z.string().max(800).optional(),
      })
      .strict(),
    output: z
      .object({
        session: takeoverSessionSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  listProjectHosts: {
    input: emptyRpcInputSchema,
    output: z
      .object({
        hosts: z.array(
          z
            .object({
              id: z.string(),
              name: z.string(),
              status: z.string(),
              platform: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  pickProjectFolder: {
    input: z
      .object({
        hostId: z.string().max(160).nullable().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        path: z.string().nullable(),
        hostId: z.string(),
      })
      .strict(),
  },
  createCloudroomProject: {
    input: z
      .object({
        name: z.string().trim().min(1).max(160),
        path: z.string().trim().min(1).max(600),
        hostId: z.string().max(160).nullable().optional(),
        createDirectoryIfMissing: z.boolean().optional(),
        ultimateGoal: z.string().max(8000).optional(),
        autonomyMode: z.enum(AUTONOMY_MODES).optional(),
      })
      .strict(),
    output: z
      .object({
        projectId: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  manageCloudroomProject: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        name: z.string().trim().min(1).max(160).optional(),
        gitRemoteUrl: z.string().max(500).nullable().optional(),
        directoryPath: z.string().trim().max(600).optional(),
        hostId: z.string().max(160).nullable().optional(),
        hidden: z.boolean().optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  listHiddenCloudroomProjects: {
    input: emptyRpcInputSchema,
    output: z
      .object({
        projects: z.array(
          z
            .object({
              id: z.string(),
              name: z.string(),
              sourcePath: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  deleteCloudroomProject: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        confirmName: z.string().trim().min(1).max(160),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  openProjectDirectory: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        error: z.string().optional(),
      })
      .strict(),
  },
  getGithubImportStatus: {
    input: emptyRpcInputSchema,
    output: z
      .object({
        ghInstalled: z.boolean(),
        gitInstalled: z.boolean(),
        authenticated: z.boolean(),
        login: z.string().nullable(),
        name: z.string().nullable(),
        error: z.string().nullable(),
      })
      .strict(),
  },
  scanGithubRepos: {
    input: emptyRpcInputSchema,
    output: z
      .object({
        account: z
          .object({
            ghInstalled: z.boolean(),
            gitInstalled: z.boolean(),
            authenticated: z.boolean(),
            login: z.string().nullable(),
            name: z.string().nullable(),
            error: z.string().nullable(),
          })
          .strict(),
        repos: z.array(
          z
            .object({
              fullName: z.string(),
              owner: z.string(),
              name: z.string(),
              description: z.string(),
              cloneUrl: z.string(),
              htmlUrl: z.string(),
              private: z.boolean(),
              archived: z.boolean(),
              fork: z.boolean(),
              isOrg: z.boolean(),
              language: z.string().nullable(),
              defaultBranch: z.string(),
              updatedAt: z.string(),
              alreadyImportedProjectId: z.string().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  importGithubProjects: {
    input: z
      .object({
        parentDirectory: z.string().trim().min(1).max(600),
        hostId: z.string().max(160).nullable().optional(),
        autonomyMode: z.enum(AUTONOMY_MODES).optional(),
        repos: z
          .array(
            z
              .object({
                fullName: z.string().trim().min(1).max(260),
                cloneUrl: z.string().trim().max(500).optional(),
                name: z.string().trim().max(120).optional(),
                customDirName: z.string().trim().max(120).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(200),
      })
      .strict(),
    output: z
      .object({
        results: z.array(
          z
            .object({
              fullName: z.string(),
              name: z.string(),
              targetPath: z.string(),
              status: z.enum(["imported", "linked_existing", "skipped", "failed"]),
              projectId: z.string().nullable(),
              message: z.string(),
            })
            .strict(),
        ),
        importedCount: z.number().int().min(0),
        linkedCount: z.number().int().min(0),
        skippedCount: z.number().int().min(0),
        failedCount: z.number().int().min(0),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  previewMergeProjects: {
    input: z
      .object({
        sourceProjectIds: z.array(z.string().min(1).max(160)).min(1).max(30),
        targetProjectId: z.string().min(1).max(160),
        fileMode: z.enum(["subfolder", "root"]).optional(),
        subfolderPrefix: z.string().max(64).optional(),
        excludeHeavyDirs: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        preview: z
          .object({
            targetProjectId: z.string(),
            targetName: z.string(),
            targetPath: z.string().nullable(),
            fileMode: z.enum(["subfolder", "root"]),
            subfolderPrefix: z.string(),
            excludeHeavyDirs: z.boolean(),
            sources: z.array(
              z
                .object({
                  projectId: z.string(),
                  name: z.string(),
                  sourcePath: z.string().nullable(),
                  destinationPath: z.string().nullable(),
                  threadCount: z.number().int().min(0),
                  archivedThreadCount: z.number().int().min(0),
                  activeThreadCount: z.number().int().min(0),
                  opsGmThreadCount: z.number().int().min(0),
                  fileCount: z.number().int().min(0),
                  totalBytes: z.number().int().min(0),
                  conflictCount: z.number().int().min(0),
                  milestoneCount: z.number().int().min(0),
                  taskCount: z.number().int().min(0),
                  referenceCount: z.number().int().min(0),
                  decisionCount: z.number().int().min(0),
                })
                .strict(),
            ),
            totals: z
              .object({
                threads: z.number().int().min(0),
                archivedThreads: z.number().int().min(0),
                activeThreads: z.number().int().min(0),
                files: z.number().int().min(0),
                totalBytes: z.number().int().min(0),
                conflicts: z.number().int().min(0),
                milestones: z.number().int().min(0),
                tasks: z.number().int().min(0),
                references: z.number().int().min(0),
                decisions: z.number().int().min(0),
              })
              .strict(),
            warnings: z.array(z.string()),
          })
          .strict(),
      })
      .strict(),
  },
  mergeCloudroomProjects: {
    input: z
      .object({
        sourceProjectIds: z.array(z.string().min(1).max(160)).min(1).max(30),
        targetProjectId: z.string().min(1).max(160),
        fileMode: z.enum(["subfolder", "root"]).optional(),
        subfolderPrefix: z.string().max(64).optional(),
        excludeHeavyDirs: z.boolean().optional(),
        mergeGoals: z.boolean().optional(),
        afterMergeSourceAction: z.enum(["hide", "delete", "keep"]).optional(),
      })
      .strict(),
    output: z
      .object({
        result: z
          .object({
            targetProjectId: z.string(),
            movedThreads: z.number().int().min(0),
            archivedOpsThreads: z.number().int().min(0),
            copiedFiles: z.number().int().min(0),
            copiedBytes: z.number().int().min(0),
            renamedConflicts: z.array(z.string()),
            movedMilestones: z.number().int().min(0),
            movedTasks: z.number().int().min(0),
            movedDecisions: z.number().int().min(0),
            movedEscalations: z.number().int().min(0),
            movedReferences: z.number().int().min(0),
            movedSeats: z.number().int().min(0),
            mergedOverrides: z.number().int().min(0),
            destinationDirs: z.array(
              z
                .object({
                  sourceProjectId: z.string(),
                  sourceName: z.string(),
                  destDir: z.string(),
                })
                .strict(),
            ),
            warnings: z.array(z.string()),
          })
          .strict(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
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
        gmMode: z.enum(PROJECT_GM_MODES),
        gmProviderId: z.string().max(80).nullable().optional(),
        gmModel: z.string().max(160).nullable().optional(),
        gmReasoningLevel: z.string().max(40).nullable().optional(),
        gmPermissionMode: z.string().max(40).nullable().optional(),
        gmModelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        gmPoolStrategy: z.enum(POOL_STRATEGIES).optional(),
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
  stopChildThread: {
    input: z.object({ threadId: z.string().min(1).max(200) }).strict(),
    output: z
      .object({
        ok: z.boolean(),
        stoppedIds: z.array(z.string()),
      })
      .strict(),
  },
  getTaskEvidenceDetails: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        evidence: z.array(evidenceItemSchema),
      })
      .strict(),
  },
  migrateLegacyHoldsToDag: {
    input: z
      .object({ projectId: z.string().max(160).nullable().optional() })
      .strict()
      .optional(),
    output: z
      .object({
        migratedCount: z.number().int().min(0),
        unblockedCount: z.number().int().min(0),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  runTaskVerificationNow: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        passed: z.boolean(),
        summary: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  triggerTaskMergeNow: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        status: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  getPhonePushSettings: {
    input: emptyRpcInputSchema,
    output: z.object({ settings: phonePushSettingsSchema }).strict(),
  },
  updatePhonePushSettings: {
    input: z.object({ settings: phonePushSettingsSchema.partial() }).strict(),
    output: z
      .object({
        settings: phonePushSettingsSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  updateProjectBudgetPolicy: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        budgetPolicy: projectBudgetPolicySchema.partial().optional(),
        scheduledQaIntervalHours: z.number().int().min(0).max(168).optional(),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  updateProjectPinOrder: {
    input: z
      .object({
        projectId: z.string().min(1).max(160).optional(),
        pinned: z.boolean().optional(),
        orderedPinnedIds: z.array(z.string().min(1).max(160)).max(200).optional(),
      })
      .strict()
      .refine(
        (d) =>
          (d.projectId !== undefined) === (d.pinned !== undefined) &&
          ((d.projectId !== undefined && d.pinned !== undefined) ||
            (Array.isArray(d.orderedPinnedIds) && d.orderedPinnedIds.length > 0)),
        { message: "Provide both projectId & pinned, or a non-empty orderedPinnedIds array." },
      ),
    output: snapshotOutputSchema,
  },
  triggerTeamStaffing: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        hiredSeatIds: z.array(z.string()),
        awakenedSeatIds: z.array(z.string()),
        kickedTaskIds: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  sendTeamMessage: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        toSeatId: z.string().max(120).nullable().optional(),
        body: z.string().trim().min(1).max(1200),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        messageId: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  startOvernightMission: {
    input: z
      .object({
        projectIds: z.array(z.string().min(1).max(160)).max(60).optional(),
        wakeUpHour: z.number().int().min(0).max(23).optional(),
        quietHoursEnabled: z.boolean().optional(),
        quietStartHour: z.number().int().min(0).max(23).optional(),
        quietEndHour: z.number().int().min(0).max(23).optional(),
        enableAutoCompact: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        mission: overnightMissionStateSchema,
        preflightWarnings: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  stopOvernightMission: {
    input: z
      .object({
        generateHandover: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        mission: overnightMissionStateSchema.nullable(),
        handover: morningHandoverReportSchema.nullable(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  getMorningHandover: {
    input: z
      .object({
        refresh: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        handover: morningHandoverReportSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  rollbackProjectToOvernightCheckpoint: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        restoredSha: z.string().nullable(),
        stashedRef: z.string().nullable(),
        message: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  runPreflightCheck: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        report: z
          .object({
            checkedAt: z.number(),
            overall: z.enum(["ready", "warn", "blocked"]),
            providers: z.array(
              z
                .object({
                  providerId: z.string(),
                  status: z.enum(["allowed", "warning", "blocked", "unknown"]),
                  reason: z.string(),
                })
                .strict(),
            ),
            gitSummary: z
              .object({
                totalActiveProjects: z.number(),
                gitReadyCount: z.number(),
                nonGitFastCount: z.number(),
              })
              .strict(),
            waveForecast: z
              .object({
                queuedTaskCount: z.number(),
                waveCount: z.number(),
                parallelizableCount: z.number(),
                blockedByDepsCount: z.number(),
                estimatedTokensLow: z.number(),
                estimatedTokensHigh: z.number(),
                conflicts: z.array(
                  z
                    .object({
                      projectId: z.string(),
                      projectName: z.string(),
                      taskAId: z.string(),
                      taskATitle: z.string(),
                      taskBId: z.string(),
                      taskBTitle: z.string(),
                      overlappingPaths: z.array(z.string()),
                    })
                    .strict(),
                ),
              })
              .strict(),
            storage: z
              .object({
                journalMode: z.string(),
                dbSizeMb: z.number(),
                cacheSizeMb: z.number(),
                orphanTmpCount: z.number(),
              })
              .strict(),
            warnings: z.array(z.string()),
            healedSummary: z.array(z.string()).optional(),
          })
          .strict(),
      })
      .strict(),
  },
  runPreflightSelfHeal: {
    input: z
      .object({
        projectId: z.string().max(160).nullable().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        report: z
          .object({
            checkedAt: z.number(),
            overall: z.enum(["ready", "warn", "blocked"]),
            providers: z.array(
              z
                .object({
                  providerId: z.string(),
                  status: z.enum(["allowed", "warning", "blocked", "unknown"]),
                  reason: z.string(),
                })
                .strict(),
            ),
            gitSummary: z
              .object({
                totalActiveProjects: z.number(),
                gitReadyCount: z.number(),
                nonGitFastCount: z.number(),
              })
              .strict(),
            waveForecast: z
              .object({
                queuedTaskCount: z.number(),
                waveCount: z.number(),
                parallelizableCount: z.number(),
                blockedByDepsCount: z.number(),
                estimatedTokensLow: z.number(),
                estimatedTokensHigh: z.number(),
                conflicts: z.array(
                  z
                    .object({
                      projectId: z.string(),
                      projectName: z.string(),
                      taskAId: z.string(),
                      taskATitle: z.string(),
                      taskBId: z.string(),
                      taskBTitle: z.string(),
                      overlappingPaths: z.array(z.string()),
                    })
                    .strict(),
                ),
              })
              .strict(),
            storage: z
              .object({
                journalMode: z.string(),
                dbSizeMb: z.number(),
                cacheSizeMb: z.number(),
                orphanTmpCount: z.number(),
              })
              .strict(),
            warnings: z.array(z.string()),
            healedSummary: z.array(z.string()).optional(),
          })
          .strict(),
      })
      .strict(),
  },
  quickIgniteDormantProject: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        threadId: z.string(),
        detectedStack: z.array(z.string()),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  getSmartHarnessStatus: {
    input: z.object({ refresh: z.boolean().optional() }).strict().optional(),
    output: z
      .object({
        policy: smartHarnessPolicySchema,
        allProjectsGmDefault: allProjectsGmDefaultSchema,
        providers: z.array(providerHealthSchema),
        updatedAt: z.number().finite().nullable(),
        readyProviderIds: z.array(z.string()),
      })
      .strict(),
  },
  updateSmartHarnessPolicy: {
    input: z
      .object({
        policy: smartHarnessPolicySchema.partial(),
      })
      .strict(),
    output: z
      .object({
        policy: smartHarnessPolicySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  refreshProviderTelemetry: {
    input: z.object({ force: z.boolean().optional() }).strict().optional(),
    output: z
      .object({
        providers: z.array(providerHealthSchema),
        updatedAt: z.number().finite(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  switchProviderAccount: {
    input: z
      .object({
        providerId: z.enum(["codex", "claude-code", "acp-antigravity", "acp-cursor"]),
        accountId: z.string().min(1).max(120),
      })
      .strict(),
    output: z
      .object({
        providerId: z.string(),
        accountId: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  updateAllProjectsGmDefault: {
    input: z
      .object({
        mode: z.enum(ALL_PROJECTS_GM_MODES),
        modelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        permissionMode: z.string().max(64).nullable().optional(),
      })
      .strict(),
    output: z
      .object({
        allProjectsGmDefault: allProjectsGmDefaultSchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
});
