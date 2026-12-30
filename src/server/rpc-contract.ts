import { defineRpcContract } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import { PUBLIC_SKILLS } from "../shared/agent-skills";
import {
  ALL_PROJECTS_GM_MODES,
  AUTONOMY_MODES,
  AUTO_APPROVE_RISK_CAPS,
  AVATAR_KINDS,
  BOARD_LOCALES,
  EVIDENCE_KINDS,
  FOLDER_KEPT_REASONS,
  HAT_KINDS,
  HUMAN_ONLY_REASONS,
  INTAKE_STATUSES,
  MERGE_POLICIES,
  MERGE_QUEUE_STATUSES,
  MODEL_CHOICE_MAX,
  MODEL_MODES,
  MODEL_ORDERS,
  OWNER_KINDS,
  PENDING_INTERACTION_CATEGORIES,
  POOL_STRATEGIES,
  PROJECT_GM_MODES,
  PROJECT_SEAT_MODES,
  PROJECT_STATUSES,
  RISK_LEVELS,
  SAFETY_PROBLEMS,
  SAFETY_STORES,
  SEAT_HIRERS,
  SEAT_LIFECYCLE_STATUSES,
  SEAT_SCOPES,
  SUBTASK_STATUSES,
  TASK_STAGES,
  THREAD_VISIBILITIES,
  approvalPackageSchema,
  boardChangesSchema,
  boardSnapshotSchema,
  capabilityInventorySchema,
  choiceForAllSchema,
  hisPressSchema,
  interactionResponsePayloadSchema,
  evidenceAttachmentSchema,
  evidenceItemSchema,
  executionCapabilityPolicySchema,
  modelChoiceEntrySchema,
  projectModelsSchema,
  projectProfileSchema,
  projectSeatOverrideSchema,
  morningHandoverReportSchema,
  nightProjectChangeSchema,
  overnightMissionStateSchema,
  phonePushSettingsSchema,
  projectBudgetPolicySchema,
  projectMemorySchema,
  projectReferenceImageSchema,
  providerCatalogGroupSchema,
  providerHealthSchema,
  settingsPatchSchema,
  smartHarnessPolicySchema,
  agentSeatSchema,
  allProjectsGmDefaultSchema,
  takeoverSessionSchema,
  subtaskItemSchema,
  taskItemSchema,
} from "../shared/model";
import { isValueOf, PRESSED_SETTINGS } from "../shared/common-choice";
import { FIELD_LIMITS } from "../shared/field-limits";
import {
  applySelfUpdateResultSchema,
  selfUpdateStatusSchema,
} from "./self-update";

const emptyRpcInputSchema = z.union([z.null(), z.object({}).passthrough()]).optional();

const actId = z.string().min(1).max(160);
const answerPayload = interactionResponsePayloadSchema.nullable().optional();
/** What he pressed when he was asked what his words mean. Left out: he was not asked. */
const pressed = hisPressSchema.optional();

/** One press of the owner that he can take back for some seconds, with everything it needs later. */
export const ownerActSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("answer"),
      id: actId,
      selectedChoices: z.array(z.string().max(160)).max(8),
      manualAnswer: z.string().max(FIELD_LIMITS.decisionAnswer).nullable().optional(),
      pressed,
      responsePayload: answerPayload,
    })
    .strict(),
  z
    .object({
      kind: z.literal("solution"),
      id: actId,
      solutionRank: z.number().int().min(1).max(3).optional(),
      choice: z.string().max(160).optional(),
      manualGuidance: z.string().max(FIELD_LIMITS.escalationAnswer).optional(),
      pressed,
      responsePayload: answerPayload,
    })
    .strict(),
  z.object({ kind: z.literal("approve"), id: actId, note: z.string().max(FIELD_LIMITS.approvalNote).optional() }).strict(),
  z
    .object({ kind: z.literal("changes"), id: actId, feedback: z.string().trim().min(1).max(FIELD_LIMITS.changeRequest) })
    .strict(),
  z.object({ kind: z.enum(["done", "step_done", "to_manager", "delete_task", "give_order"]), id: actId }).strict(),
  /** `all`: he says himself that the team can do what looks like his alone. */
  z.object({ kind: z.literal("hand_over"), id: actId, all: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("hand_back"), id: actId, note: z.string().max(FIELD_LIMITS.handBackNote).optional() }).strict(),
  z
    .object({
      kind: z.literal("new_project"),
      /** What he typed: an idea, a folder or a link to GitHub. */
      text: z.string().trim().min(1).max(FIELD_LIMITS.projectGoal),
      /** Only when he chose them himself. */
      name: z.string().trim().max(160).optional(),
      parentFolder: z.string().trim().max(600).optional(),
      /** The same for every try of one press: its answer may get lost on the way. */
      press: z.string().max(60).optional(),
    })
    .strict(),
]);

const workFoldersSchema = z
  .object({
    old: z.number().int().min(0),
    cleanUp: z
      .object({
        status: z.enum(["running", "stopped", "done"]),
        total: z.number().int().min(0),
        waiting: z.number().int().min(0),
        removed: z.number().int().min(0),
        kept: z.array(z.object({ reason: z.enum(FOLDER_KEPT_REASONS), count: z.number().int().min(1) }).strict()),
        endedAt: z.number().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const snapshotOutputSchema = z
  .object({
    snapshot: boardSnapshotSchema,
  })
  .strict();

const policyPatchSchema = settingsPatchSchema(executionCapabilityPolicySchema);
const budgetChange = {
  budgetPolicy: settingsPatchSchema(projectBudgetPolicySchema).optional(),
  scheduledQaIntervalHours: z.number().int().min(0).max(168).optional(),
};
/** What one press has changed about the daily limit, as it was before. Each part goes back only while it is as in `ifStill`. */
const budgetBefore = { ...budgetChange, ifStill: z.object(budgetChange).strict().optional() };

const pressedValueSchema = z.union([z.string().max(40), z.boolean(), z.null()]);
const settingChangeSchema = z
  .object({
    setting: z.enum(PRESSED_SETTINGS),
    now: pressedValueSchema,
    was: z
      .object({
        value: pressedValueSchema,
        coming: z.object({ value: pressedValueSchema, press: z.string().max(80), dueAt: z.number().int() }).strict().optional(),
        isOwn: z.literal(true).optional(),
      })
      .strict(),
    waits: z.literal(true).optional(),
  })
  .strict()
  .refine(({ setting, now, was }) => [now, was.value, was.coming?.value ?? null].every((v) => v === null || isValueOf(setting, v)), {
    message: "Not a value of this setting.",
  });
/** What one press has changed, as it stood there before. `setAllProjectsAutonomy` puts it back. */
const settingsBeforeSchema = z
  .object({
    press: z.string().max(80).optional(),
    projects: z
      .array(
        z
          .object({
            /** Empty for the projects that come later. */
            projectId: z.string().max(160),
            changes: z.array(settingChangeSchema).max(PRESSED_SETTINGS.length),
            mode: z
              .object({
                worked: z.enum(AUTONOMY_MODES),
                switches: z.object({ autoAdvancePipeline: z.boolean(), autopilotEnabled: z.boolean() }).strict().partial(),
                tonight: nightProjectChangeSchema.optional(),
                setAside: policyPatchSchema.optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(1001),
  })
  .strict();

const settingsChangedSchema = z.object({ before: settingsBeforeSchema, snapshot: boardSnapshotSchema }).strict();

/** Which press of the owner a setting comes from. `registerFittedRpc` refuses one that his newer press has overtaken. */
const press = z
  .object({
    window: z.string().min(1).max(60),
    n: z.number().int().min(1),
    touches: z.array(z.string().max(400).nullable()).min(1).max(3),
  })
  .strict()
  .optional();

const seatKey = { projectId: z.string().min(1).max(160), seatId: z.string().min(1).max(120) };
const agentHereSchema = projectSeatOverrideSchema.pick({ modelMode: true, modelPool: true, poolStrategy: true, permissionMode: true });
const agentSchema = agentSeatSchema.pick({
  modelMode: true, modelPool: true, poolStrategy: true, permissionMode: true, providerId: true, model: true, reasoningLevel: true,
});
const projectWithManagerSchema = projectProfileSchema.pick({
  gmMode: true, gmProviderId: true, gmModel: true, gmReasoningLevel: true, gmPermissionMode: true, gmModelPool: true, gmPoolStrategy: true, ownModels: true,
});

/** What one press has changed about the models, before and after. `changeModels` puts it back where it still stands. */
const modelsChangeSchema = z
  .object({
    seats: z.array(z.object({ id: seatKey.seatId, was: agentSchema, now: agentSchema }).strict()).max(2000),
    /** Null: nothing of its own in this project. */
    overrides: z.array(z.object({ ...seatKey, was: agentHereSchema.nullable(), now: agentHereSchema.nullable() }).strict()).max(5000),
    projects: z.array(z.object({ projectId: seatKey.projectId, was: projectWithManagerSchema, now: projectWithManagerSchema }).strict()).max(1000),
    managers: z.object({ was: allProjectsGmDefaultSchema, now: allProjectsGmDefaultSchema }).strict().nullable(),
  })
  .strict();
export type ModelsChange = z.infer<typeof modelsChangeSchema>;
const modelsChangedSchema = z.object({ change: modelsChangeSchema, snapshot: boardSnapshotSchema }).strict();

/** What a button did, in the board's language. */
const actionOutputSchema = z
  .object({
    ok: z.boolean(),
    message: z.string(),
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

const machineLimitStatusSchema = z
  .object({
    percent: z.number().int(),
    supported: z.boolean(),
    cores: z.number().int(),
    totalCores: z.number().int(),
    processorPercent: z.number().nullable(),
    memoryPercent: z.number().nullable(),
    holding: z.boolean(),
    failed: z.boolean(),
  })
  .strict();

export const rpcContract = defineRpcContract({
  getBoardSnapshot: {
    input: emptyRpcInputSchema,
    output: snapshotOutputSchema,
  },
  /** What changed since the `version` of the board a window has; everything when it is not known here. */
  getBoardChanges: {
    input: z.object({ since: z.string().max(60).nullable() }).strict(),
    output: boardChangesSchema,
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
        prompt: z.string().min(1).max(FIELD_LIMITS.ownerMessage),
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
  /** His own words to the manager of one project. The answer comes in that chat. */
  tellProjectManager: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        text: z.string().trim().min(1).max(FIELD_LIMITS.ownerMessage),
      })
      .strict(),
    output: z
      .object({
        threadId: z.string(),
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
        slug: z.string().max(FIELD_LIMITS.siteName).optional(),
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
  checkBoardSite: { input: emptyRpcInputSchema, output: actionOutputSchema },
  makeBoardSitePrivate: { input: emptyRpcInputSchema, output: actionOutputSchema },
  deleteBoardSite: { input: emptyRpcInputSchema, output: actionOutputSchema },
  focusGmProject: {
    input: z.object({ projectId: z.string().max(160).nullable() }).strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  updateProjectProfile: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        ultimateGoal: z.string().max(FIELD_LIMITS.projectGoal).optional(),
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
        ownModels: projectModelsSchema.nullable().optional(),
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
        press,
      })
      .strict(),
    output: settingsChangedSchema,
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
        press,
      })
      .strict(),
    output: settingsChangedSchema,
  },
  setAllProjectsAutonomy: {
    input: choiceForAllSchema
      .extend({
        /** Also the projects that he has set differently from most. */
        exceptionsToo: z.boolean().optional(),
        /** What an earlier call has answered as `before`, also one about a single project. */
        back: settingsBeforeSchema.optional(),
        press,
      })
      .strict(),
    /** `hadCounted`: what went back had counted already, so work may have gone on with it. */
    output: settingsChangedSchema.extend({ hadCounted: z.literal(true).optional() }),
  },
  requestEscalationResearch: {
    input: z.object({ escalationId: z.string().min(1).max(120) }).strict(),
    output: snapshotOutputSchema,
  },
  holdOwnerAction: {
    input: ownerActSchema,
    output: z
      .object({
        /**
         * `held`: it is carried out in some seconds. `taken`: an earlier press on the same matter counts.
         * `settled`: nothing is left to do there. `no_proof`: work without proof is approved only with a word of his.
         */
        outcome: z.enum(["held", "taken", "settled", "no_proof"]),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  /** Puts an order out of sight. What it has begun goes on. */
  closeOrder: {
    input: z.object({ id: actId }).strict(),
    output: snapshotOutputSchema,
  },
  /** His words about an order go to the manager who proposed it. */
  changeOrder: {
    input: z.object({ id: actId, words: z.string().trim().min(1).max(FIELD_LIMITS.changeRequest) }).strict(),
    output: snapshotOutputSchema,
  },
  undoOwnerAction: {
    input: z.object({ key: z.string().min(1).max(240) }).strict(),
    /** `undone` is false when it had already begun. */
    output: z.object({ undone: z.boolean(), snapshot: boardSnapshotSchema }).strict(),
  },
  repeatOwnerAction: {
    input: z.object({ key: z.string().min(1).max(240) }).strict(),
    output: snapshotOutputSchema,
  },
  remindMeLater: {
    /** `key`: of the card in the owner's queue. `until`: when it comes back, null for now. */
    input: z.object({ key: z.string().min(1).max(240), until: z.number().finite().nullable() }).strict(),
    output: snapshotOutputSchema,
  },
  pauseOrResumeProject: {
    input: z
      .object({
        projectId: z.string().min(1).max(160).nullable(),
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
        message: z.string().trim().min(1).max(FIELD_LIMITS.steering),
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
  upsertAgentSeat: {
    input: z
      .object({
        /** With it only what is named here changes. A new agent needs a name and a role. */
        id: z.string().min(1).max(120).optional(),
        name: z.string().trim().min(1).max(80).optional(),
        role: z.string().trim().min(1).max(120).optional(),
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
        /** Takes back `archiveAgentSeat`. */
        archived: z.literal(false).optional(),
        press,
      })
      .strict()
      .refine((seat) => seat.id || (seat.name && seat.role)),
    output: snapshotOutputSchema,
  },
  archiveAgentSeat: {
    input: z.object({ id: z.string().min(1).max(120), press }).strict(),
    output: snapshotOutputSchema,
  },
  retireAgentSeat: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        reason: z.string().max(300).optional(),
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  reactivateAgentSeat: {
    input: z.object({ id: z.string().min(1).max(120), press }).strict(),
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
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  resetProjectSeatOverrides: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        seatId: z.string().min(1).max(120).optional(),
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  updateTask: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        milestoneId: z.string().max(120).nullable().optional(),
        title: z.string().trim().min(1).max(FIELD_LIMITS.taskTitle).optional(),
        targetOutcome: z.string().max(FIELD_LIMITS.taskTarget).optional(),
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
  updateSubtask: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        title: z.string().trim().min(1).max(FIELD_LIMITS.subtaskTitle).optional(),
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
  handoffSubtaskToAgent: {
    input: z
      .object({
        subtaskId: z.string().min(1).max(120),
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  submitEvidence: {
    input: z
      .object({
        taskId: z.string().min(1).max(120),
        subtaskId: z.string().max(120).nullable().optional(),
        kind: z.enum(EVIDENCE_KINDS).optional(),
        summary: z.string().trim().min(1).max(FIELD_LIMITS.evidenceSummary),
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
  explainDecision: {
    input: z.object({ id: z.string().min(1).max(120) }).strict(),
    output: z.object({ ok: z.boolean(), snapshot: boardSnapshotSchema }).strict(),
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
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteTastePreference: {
    input: z.object({ id: z.string().min(1).max(120), press }).strict(),
    output: snapshotOutputSchema,
  },
  deleteProjectReferenceImage: {
    input: z.object({ id: z.string().min(1).max(120), press }).strict(),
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
        label: z.string().trim().max(FIELD_LIMITS.referenceTitle).optional(),
        url: z.string().trim().min(1).max(FIELD_LIMITS.referenceLink),
        noteText: z.string().max(8000).optional(),
        press,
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
        label: z.string().trim().min(1).max(FIELD_LIMITS.referenceTitle),
        noteText: z.string().trim().min(1).max(FIELD_LIMITS.referenceNote),
        press,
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
        pinnedOwnerRules: z.string().max(FIELD_LIMITS.projectRules),
        press,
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
        store: z.enum(SAFETY_STORES).optional(),
        leftOutFileCount: z.number().int().min(0).optional(),
        unchanged: z.boolean().optional(),
        problem: z.enum(SAFETY_PROBLEMS).optional(),
        message: z.string(),
        error: z.string().optional(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  listProjectSafetyPoints: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z
      .object({
        points: z.array(
          z
            .object({
              id: z.string().max(80),
              store: z.enum(SAFETY_STORES),
              createdAt: z.number().finite(),
              reason: z.string().max(40),
            })
            .strict(),
        ),
        error: z.string().optional(),
      })
      .strict(),
  },
  createProjectGitRepository: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: actionOutputSchema,
  },
  restoreProjectSafetyPoint: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        store: z.enum(SAFETY_STORES),
        pointId: z.string().min(1).max(80),
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
        message: z.string(),
        restoredFileCount: z.number().int().min(0),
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
        /** A file outside the projects: it is only shown in its folder. */
        revealOnly: z.boolean().optional(),
        /** The computer the file is on, when Cloudroom's own file preview can show it. */
        previewHostId: z.string().optional(),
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
  updateProjectOrchestrationConfig: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        verifyCommands: z.array(z.string().max(240)).max(6).optional(),
        mergePolicy: z.enum(MERGE_POLICIES).optional(),
        bestOfTwoEnabled: z.boolean().optional(),
        autoCompactPct: z.number().int().min(50).max(95).optional(),
        press,
      })
      .strict(),
    output: settingsChangedSchema,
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
  sendLeftOverWork: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z.object({ sent: z.number().int().min(0), snapshot: boardSnapshotSchema }).strict(),
  },
  getWorkFolders: { input: emptyRpcInputSchema, output: workFoldersSchema },
  startFolderCleanUp: { input: emptyRpcInputSchema, output: workFoldersSchema },
  stopFolderCleanUp: { input: emptyRpcInputSchema, output: workFoldersSchema },
  addProjectLesson: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        scopePaths: z.array(z.string().max(300)).max(20).optional(),
        antiPattern: z.string().trim().min(1).max(FIELD_LIMITS.lessonText),
        fixPattern: z.string().trim().min(1).max(FIELD_LIMITS.lessonText),
        pinned: z.boolean().optional(),
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  toggleProjectLessonPin: {
    input: z
      .object({
        id: z.string().min(1).max(120),
        pinned: z.boolean(),
        press,
      })
      .strict(),
    output: snapshotOutputSchema,
  },
  deleteProjectLesson: {
    input: z.object({ id: z.string().min(1).max(120), press }).strict(),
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
    output: z.object({ capabilities: capabilityInventorySchema }).strict(),
  },
  /** Which of the public skills are missing here. Null: Cloudroom did not say. */
  getAgentSkills: {
    input: z.object({}).strict().optional(),
    output: z.object({ missing: z.array(z.enum(PUBLIC_SKILLS)).nullable() }).strict(),
  },
  /** One at a time, so that he sees how far it is. */
  installAgentSkill: {
    input: z.object({ id: z.enum(PUBLIC_SKILLS) }).strict(),
    output: z.object({ ok: z.boolean() }).strict(),
  },
  updateProjectCapabilityPolicy: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        policy: policyPatchSchema,
        press,
      })
      .strict(),
    output: settingsChangedSchema,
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
  /** He may just have signed in somewhere: asks Cloudroom about the sign-ins that wait for him. */
  checkSignIns: {
    input: z.null(),
    output: snapshotOutputSchema,
  },
  /** Whoever waits for the service of this sign-in goes on without it. */
  goOnWithoutSignIn: {
    input: z.object({ id: z.string().min(1).max(200) }).strict(),
    output: snapshotOutputSchema,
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
                freeText: z.string().max(FIELD_LIMITS.agentAnswer).optional(),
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
  takeOverTaskLive: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        session: takeoverSessionSchema,
        threadId: z.string().nullable(),
        stopUnconfirmed: z.boolean(),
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
        stopUnconfirmed: z.boolean(),
        snapshot: boardSnapshotSchema,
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
    output: snapshotOutputSchema.extend({
      /** Only when the call hid the project: how many of its agents were really stopped. */
      stoppedAgents: z.number().int().min(0).optional(),
    }),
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
        parentDirectory: z.string().trim().min(1).max(600).optional(),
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
                  chatListComplete: z.boolean(),
                  canBeDeleted: z.boolean(),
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
        confirmSourceNames: z.record(z.string().max(160), z.string().max(200)).optional(),
      })
      .strict(),
    output: z
      .object({
        result: z
          .object({
            targetProjectId: z.string(),
            stoppedAgents: z.number().int().min(0),
            sourceOutcomes: z.array(
              z
                .object({
                  projectId: z.string(),
                  name: z.string(),
                  outcome: z.enum(["hidden", "deleted", "kept"]),
                  chatsLeft: z.number().int().min(0).nullable(),
                })
                .strict(),
            ),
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
  applySeatPoolToAll: {
    input: z
      .object({
        scope: z.enum(["global", "project"]),
        projectId: z.string().min(1).max(160).optional(),
        modelMode: z.enum(PROJECT_SEAT_MODES),
        modelPool: z.array(modelChoiceEntrySchema).max(8),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        press,
      })
      .strict(),
    output: modelsChangedSchema,
  },
  applyProjectGmToAll: {
    input: z
      .object({
        gmMode: z.enum(PROJECT_GM_MODES),
        gmProviderId: z.string().max(80).nullable().optional(),
        gmModel: z.string().max(160).nullable().optional(),
        gmReasoningLevel: z.string().max(40).nullable().optional(),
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
        press,
      })
      .strict(),
    output: modelsChangedSchema,
  },
  /** The models of several agents or managers with one press: all of them or none. */
  changeModels: {
    input: z
      .object({
        /** The manager and every agent of this project work like the project itself. */
        likeProject: seatKey.projectId.optional(),
        /** These follow his list. Their own models stay saved. */
        toHisList: z
          .object({
            seats: z.array(seatKey.seatId).max(2000),
            overrides: z.array(z.object(seatKey).strict()).max(5000),
            managers: z.array(seatKey.projectId).max(1000),
            projects: z.array(seatKey.projectId).max(1000),
            allManagers: z.boolean(),
          })
          .strict()
          .optional(),
        /** What an earlier call has answered as `change`. */
        back: modelsChangeSchema.optional(),
        press,
      })
      .strict(),
    output: modelsChangedSchema,
  },
  getTaskEvidenceDetails: {
    input: z.object({ taskId: z.string().min(1).max(120) }).strict(),
    output: z
      .object({
        evidence: z.array(evidenceItemSchema),
        /** With the long texts that the board leaves out. */
        task: taskItemSchema.nullable(),
        subtasks: z.array(subtaskItemSchema),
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
        status: z.enum([...MERGE_QUEUE_STATUSES, "skipped"]),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  getMachineLimit: {
    input: emptyRpcInputSchema,
    output: z.object({ limit: machineLimitStatusSchema }).strict(),
  },
  setMachineLimit: {
    input: z.object({ percent: z.union([z.literal(25), z.literal(50), z.literal(75), z.literal(100)]), press }).strict(),
    output: z.object({ limit: machineLimitStatusSchema }).strict(),
  },
  updatePhonePushSettings: {
    input: z.object({ settings: settingsPatchSchema(phonePushSettingsSchema), press }).strict(),
    output: z
      .object({
        settings: phonePushSettingsSchema,
        /** What stood there, for the undo. */
        before: phonePushSettingsSchema.partial(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  updateProjectBudgetPolicy: {
    input: z
      .object({
        projectId: z.string().min(1).max(160),
        ...budgetBefore,
        press,
      })
      .strict(),
    output: z.object({ before: z.object(budgetBefore).strict(), snapshot: boardSnapshotSchema }).strict(),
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
  startOvernightMission: {
    input: z
      .object({
        projectIds: z.array(z.string().min(1).max(160)).max(500).optional(),
        includeOthers: z.boolean().optional(),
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
  markOvernightRead: {
    input: z.object({ what: z.enum(["warnings", "report"]) }).strict(),
    output: z.object({ snapshot: boardSnapshotSchema }).strict(),
  },
  /** Read before he decides about the way back. */
  previewOvernightRollback: {
    input: z.object({ projectId: z.string().min(1).max(160) }).strict(),
    output: z.object({ changedFiles: z.number().int().min(0).nullable(), newFilesStay: z.boolean() }).strict(),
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
        previousHeadRef: z.string().nullable().optional(),
        message: z.string(),
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  /** Whether a night could start nothing before the owner does something. */
  runPreflightCheck: {
    input: z.object({}).strict().optional(),
    output: z.object({ needsOwner: z.boolean() }).strict(),
  },
  updateSmartHarnessPolicy: {
    input: z
      .object({
        policy: settingsPatchSchema(smartHarnessPolicySchema),
        press,
      })
      .strict(),
    output: z
      .object({
        policy: smartHarnessPolicySchema,
        snapshot: boardSnapshotSchema,
      })
      .strict(),
  },
  setModelOrder: {
    input: z.object({ order: z.enum(MODEL_ORDERS), press }).strict(),
    output: z.object({ policy: smartHarnessPolicySchema, snapshot: boardSnapshotSchema }).strict(),
  },
  setModelEffort: {
    input: z.object({ all: z.enum(["full", "auto"]), press }).strict(),
    output: z.object({ policy: smartHarnessPolicySchema, snapshot: boardSnapshotSchema }).strict(),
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
  getProviderModelCatalog: {
    input: z
      .object({
        force: z.boolean().optional(),
        providerId: z.string().trim().min(1).max(80).optional(),
        restartDiscovery: z.boolean().optional(),
        /** Answer at once with the lists read before; asks no provider. */
        known: z.boolean().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        updatedAt: z.number().finite(),
        providers: z.array(providerCatalogGroupSchema),
      })
      .strict(),
  },
  switchProviderAccount: {
    input: z
      .object({
        providerId: z.enum(["codex", "claude-code", "acp-antigravity", "acp-cursor"]),
        accountId: z.string().min(1).max(120),
        press,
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
        mode: z.enum(ALL_PROJECTS_GM_MODES).optional(),
        modelPool: z.array(modelChoiceEntrySchema).max(8).optional(),
        poolStrategy: z.enum(POOL_STRATEGIES).optional(),
        permissionMode: z.string().max(MODEL_CHOICE_MAX.permissionMode).nullable().optional(),
        press,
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

/**
 * What another plugin may call: questions only. All they may store are this plugin's own caches and
 * measurements.
 */
export const READ_RPCS = [
  "getBoardSnapshot", "getBoardChanges", "getSelfUpdateStatus", "getSitesHostingStatus",
  "checkBoardSite", "getMachineLimit", "getLiveDeskSnapshot", "getTaskApprovalPackage",
  "getTaskDiffFiles", "getTaskDiffFile", "getCapabilitiesAndPolicies", "getAgentSkills", "listHiddenCloudroomProjects",
  "scanGithubRepos", "previewMergeProjects", "getTaskEvidenceDetails", "runPreflightCheck",
  "previewOvernightRollback", "getProviderModelCatalog", "listProjectSafetyPoints", "getWorkFolders",
] as const satisfies readonly (keyof typeof rpcContract)[];

/**
 * Reserved for the owner: these change or open something, start an agent or speak in his name.
 * `registerFittedRpc` refuses them to every other plugin.
 */
export const OWNER_RPCS = [
  "setMachineLimit", "syncCloudroomProjects", "setLocale", "applySelfUpdate", "dismissSelfUpdate",
  "ensureGmThread", "sendExecutiveGmFollowUp", "tellProjectManager", "ensureProjectGmThread",
  "ensureAgentSeatThread", "startGoalAutopilot", "enableSitesPlugin", "publishBoardSite",
  "makeBoardSitePrivate", "deleteBoardSite", "focusGmProject", "updateProjectProfile",
  "setProjectAutonomy", "setAllProjectsAutonomy", "requestEscalationResearch", "holdOwnerAction",
  "undoOwnerAction", "repeatOwnerAction", "closeOrder", "changeOrder", "remindMeLater",
  "pauseOrResumeProject", "steerRunningTask",
  "reopenAutoApprovedTask", "upsertAgentSeat", "archiveAgentSeat", "retireAgentSeat",
  "reactivateAgentSeat", "upsertProjectSeatOverride", "resetProjectSeatOverrides", "updateTask",
  "dispatchTask", "stopTaskAgent", "toggleTaskThreadVisibility", "updateSubtask",
  "handoffSubtaskToAgent", "submitEvidence", "openEvidenceAsset", "explainDecision",
  "upsertTastePreference", "deleteTastePreference", "deleteProjectReferenceImage",
  "addProjectReferenceFile", "addProjectReferenceLink", "addProjectReferenceNote",
  "openProjectReference", "syncProjectMemory", "updateProjectMemoryRules",
  "createProjectSafetyCheckpoint", "createProjectGitRepository", "restoreProjectSafetyPoint",
  "openExternalUrl", "resolveAndPreviewChatFile", "openLocalChatFile",
  "updateProjectOrchestrationConfig", "detectProjectVerifyCommands", "retryMergeQueueItem",
  "dismissMergeQueueItem", "addProjectLesson", "toggleProjectLessonPin", "deleteProjectLesson",
  "updateProjectCapabilityPolicy", "installAgentSkill", "connectMcpConnector", "refreshMcpConnector", "checkSignIns",
  "goOnWithoutSignIn", "revokeComputerUseGrant", "respondPendingInteraction",
  "revealOrReleaseTaskBrowser", "takeOverTaskLive", "markTakeoverHumanActive",
  "pickProjectFolder", "manageCloudroomProject", "deleteCloudroomProject", "openProjectDirectory",
  "importGithubProjects", "mergeCloudroomProjects", "applySeatPoolToAll", "applyProjectGmToAll",
  "copyProjectModels", "changeModels", "runTaskVerificationNow", "triggerTaskMergeNow", "updatePhonePushSettings",
  "updateProjectBudgetPolicy", "updateProjectPinOrder", "startOvernightMission", "stopOvernightMission",
  "markOvernightRead", "rollbackProjectToOvernightCheckpoint", "updateSmartHarnessPolicy",
  "setModelOrder", "setModelEffort", "refreshProviderTelemetry", "switchProviderAccount",
  "updateAllProjectsGmDefault", "sendLeftOverWork", "startFolderCleanUp", "stopFolderCleanUp",
] as const satisfies readonly (keyof typeof rpcContract)[];
