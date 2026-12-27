import { z } from "zod";
import {
  HUMAN_ONLY_REASONS,
  type HumanOnlyReason,
} from "./human-policy";
import {
  AGENT_MESSAGE_KINDS,
  ALL_PROJECTS_GM_MODES,
  APPROVAL_SOURCES,
  AUTO_APPROVE_RISK_CAPS,
  AUTONOMY_MODES,
  AVATAR_KINDS,
  BLOCKED_KINDS,
  BOARD_LOCALES,
  CAPABILITY_PERMISSION_MODES,
  CRITIC_VERDICTS,
  DECISION_CATEGORIES,
  DECISION_STATUSES,
  DEFAULT_ALL_PROJECTS_GM_DEFAULT,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  DEFAULT_SMART_HARNESS_POLICY,
  MAX_CONCURRENT_SWARMS_CAP,
  ESCALATION_LEVELS,
  ESCALATION_RESOLVERS,
  EVIDENCE_ATTACHMENT_KINDS,
  EVIDENCE_KINDS,
  HAT_KINDS,
  INTAKE_STATUSES,
  LESSON_TRIGGER_KINDS,
  MERGE_POLICIES,
  MERGE_QUEUE_STATUSES,
  MILESTONE_STATUSES,
  MODEL_MODES,
  OWNER_DIRECTIVE_ACTION_KINDS,
  OWNER_KINDS,
  PENDING_INTERACTION_CATEGORIES,
  POOL_STRATEGIES,
  PROJECT_GM_MODES,
  PROJECT_REFERENCE_KINDS,
  PROJECT_SEAT_MODES,
  PROJECT_STATUSES,
  PROVIDER_HEALTH_STATUSES,
  PROVIDER_PACING_REGIMES,
  RESEARCH_STATUSES,
  REVIEW_LANES,
  RISK_LEVELS,
  SEAT_HIRERS,
  SEAT_LIFECYCLE_STATUSES,
  SEAT_SCOPES,
  SELECTION_MODES,
  SUBTASK_STATUSES,
  TAKEOVER_KINDS,
  TAKEOVER_STATUSES,
  TASK_STAGES,
  THREAD_VISIBILITIES,
  computeProjectProgress,
  type AgentSeat,
  type BoardSnapshot,
  type EscalationItem,
  type HandoffPacket,
  type PipelineStep,
  type ProjectLesson,
  type ProjectMemory,
  type ProjectProfile,
  type RiskLevel,
  type TaskItem,
} from "./ui-model";

export * from "./ui-model";

export const researchSolutionSchema = z
  .object({
    rank: z.number().int().min(1).max(3),
    title: z.string().min(1).max(120),
    plainSummary: z.string().min(1).max(320),
    pros: z.string().max(260).default(""),
    cons: z.string().max(260).default(""),
    effort: z.string().max(80).default(""),
    risk: z.enum(RISK_LEVELS).default("medium"),
    confidence: z.number().int().min(0).max(100).default(80),
    executionPlan: z.string().min(1).max(1200),
    recommended: z.boolean().default(false),
  })
  .strict();

export const escalationAttemptSchema = z
  .object({
    level: z.enum(["project_gm", "executive_gm", "research_advisor", "owner"]),
    summary: z.string().max(500),
    action: z.string().max(240).default(""),
    createdAt: z.number().finite(),
  })
  .strict();

export const ownerDirectiveSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable().default(null),
    taskId: z.string().max(120).nullable().default(null),
    sourceKind: z.string().min(1).max(60),
    sourceId: z.string().max(160).nullable().default(null),
    actionKind: z.enum(OWNER_DIRECTIVE_ACTION_KINDS),
    summary: z.string().max(300),
    details: z.string().max(1200).default(""),
    supersedesPrior: z.boolean().default(true),
    undone: z.boolean().default(false),
    createdAt: z.number().finite(),
  })
  .strict();

import {
  INTERACTION_ARCHETYPES,
  hasAnySecretFieldHint,
  isSafeUiUrl,
  type InteractionResponsePayload,
  type InteractionUiBlock,
  type InteractionUiSpec,
} from "./generative-ui-model";

export const interactionResponsePayloadSchema = z
  .object({
    selectedOptionId: z.string().max(120).optional(),
    checklist: z
      .record(z.string().max(120), z.boolean())
      .refine((o) => Object.keys(o).length <= 24, "Too many checklist entries")
      .optional(),
    parameters: z
      .record(z.string().max(120), z.union([z.number().finite(), z.boolean(), z.string().max(240)]))
      .refine((o) => Object.keys(o).length <= 16, "Too many parameter entries")
      .optional(),
    formValues: z
      .record(z.string().max(120), z.union([z.string().max(1000), z.array(z.string().max(200)).max(16)]))
      .refine((o) => Object.keys(o).length <= 16, "Too many form entries")
      .optional(),
    quickReply: z.string().max(600).optional(),
    customNote: z.string().max(1200).optional(),
  })
  .strict();

const safeUiUrlString = z
  .string()
  .max(1000)
  .refine((u) => isSafeUiUrl(u), { message: "Unsafe URL scheme" });

const interactionUiBlockSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("summary_header"),
      title: z.string().min(1).max(200),
      subtitle: z.string().max(600).optional(),
      badge: z.string().max(60).optional(),
      severity: z.enum(["info", "warn", "critical"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("metric_strip"),
      items: z
        .array(
          z
            .object({
              label: z.string().min(1).max(80),
              value: z.string().min(1).max(80),
              tone: z.enum(["neutral", "good", "warn", "danger"]).optional(),
              hint: z.string().max(160).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(6),
    })
    .strict(),
  z
    .object({
      type: z.literal("comparison_matrix"),
      options: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              rank: z.number().int().min(1).max(4).optional(),
              title: z.string().min(1).max(160),
              summary: z.string().min(1).max(500),
              pros: z.array(z.string().max(160)).max(4).optional(),
              cons: z.array(z.string().max(160)).max(4).optional(),
              risk: z.enum(["low", "medium", "high", "critical"]).optional(),
              effort: z.string().max(80).optional(),
              recommended: z.boolean().optional(),
              ctaLabel: z.string().max(80).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(4),
    })
    .strict(),
  z
    .object({
      type: z.literal("visual_compare"),
      mode: z.enum(["before_after", "gallery"]),
      items: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              label: z.string().min(1).max(120),
              imagePath: z.string().max(600).optional(),
              previewUrl: safeUiUrlString.optional(),
              caption: z.string().max(240).optional(),
              recommended: z.boolean().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(6),
    })
    .strict(),
  z
    .object({
      type: z.literal("checklist_gate"),
      id: z.string().min(1).max(80),
      title: z.string().min(1).max(160),
      requireAll: z.boolean().optional(),
      items: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              label: z.string().min(1).max(200),
              detail: z.string().max(300).optional(),
              checkedByDefault: z.boolean().optional(),
              required: z.boolean().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  z
    .object({
      type: z.literal("parameter_controls"),
      id: z.string().min(1).max(80),
      title: z.string().max(160).optional(),
      controls: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              kind: z.enum(["slider", "toggle", "segmented", "number"]),
              label: z.string().min(1).max(140),
              unit: z.string().max(20).optional(),
              min: z.number().finite().optional(),
              max: z.number().finite().optional(),
              step: z.number().finite().positive().optional(),
              defaultValue: z.union([z.number().finite(), z.boolean(), z.string().max(120)]),
              options: z
                .array(
                  z
                    .object({
                      value: z.string().min(1).max(60),
                      label: z.string().min(1).max(80),
                    })
                    .strict(),
                )
                .max(6)
                .optional(),
            })
            .strict(),
        )
        .min(1)
        .max(8),
    })
    .strict(),
  z
    .object({
      type: z.literal("structured_form"),
      id: z.string().min(1).max(80),
      title: z.string().max(160).optional(),
      fields: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              kind: z.enum(["text", "textarea", "select", "multiselect", "date"]),
              label: z.string().min(1).max(140),
              placeholder: z.string().max(160).optional(),
              required: z.boolean().optional(),
              options: z.array(z.string().max(120)).max(12).optional(),
              defaultValue: z.union([z.string().max(400), z.array(z.string().max(120)).max(8)]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(8),
    })
    .strict(),
  z
    .object({
      type: z.literal("secure_handoff_action"),
      kind: z.enum(["credentials", "login_2fa", "payment", "hardware_device", "store_release"]),
      title: z.string().min(1).max(160),
      instructions: z.array(z.string().min(1).max(260)).min(1).max(6),
      targetUrl: safeUiUrlString.optional(),
      takeoverKind: z.string().max(60).optional(),
      resumeLabel: z.string().max(80).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("diff_or_code_preview"),
      title: z.string().min(1).max(160),
      filePath: z.string().max(400).optional(),
      language: z.string().max(40).optional(),
      snippet: z.string().min(1).max(2400),
      truncated: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("step_timeline"),
      title: z.string().max(140).optional(),
      steps: z
        .array(
          z
            .object({
              actor: z.string().min(1).max(80),
              summary: z.string().min(1).max(260),
              outcome: z.enum(["tried", "failed", "passed", "escalated"]),
            })
            .strict(),
        )
        .min(1)
        .max(8),
    })
    .strict(),
  z
    .object({
      type: z.literal("callout_banner"),
      tone: z.enum(["info", "warn", "danger", "success"]),
      title: z.string().min(1).max(160),
      body: z.string().min(1).max(500),
    })
    .strict(),
  z
    .object({
      type: z.literal("quick_reply_chips"),
      prompt: z.string().max(140).optional(),
      chips: z
        .array(
          z
            .object({
              id: z.string().min(1).max(80),
              label: z.string().min(1).max(80),
              value: z.string().min(1).max(400),
              tone: z.enum(["primary", "neutral"]).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(6),
    })
    .strict(),
]);

export const interactionUiSpecSchema = z
  .object({
    version: z.literal(1),
    archetype: z.enum(INTERACTION_ARCHETYPES),
    generatedBy: z.enum(["deterministic", "ai_enriched", "agent_supplied"]),
    headline: z.string().max(200).optional(),
    blocks: z.array(interactionUiBlockSchema).min(1).max(12),
    generatedAt: z.number().finite(),
  })
  .strict()
  .refine(
    (spec) => {
      const jsonLen = JSON.stringify(spec).length;
      if (jsonLen > 32_768) return false;
      let totalItems = 0;
      for (const b of spec.blocks) {
        if ("items" in b) totalItems += b.items.length;
        else if ("options" in b) totalItems += b.options.length;
        else if ("controls" in b) totalItems += b.controls.length;
        else if ("fields" in b) totalItems += b.fields.length;
        else if ("steps" in b) totalItems += b.steps.length;
        else if ("chips" in b) totalItems += b.chips.length;
        else if ("instructions" in b) totalItems += b.instructions.length;
      }
      return totalItems <= 50;
    },
    { message: "InteractionUiSpec exceeds size or item limits (32 KiB / 50 items)." },
  );

export const smartHarnessStatsSchema = z
  .object({
    conserveDowngrades: z.number().int().min(0),
    redeemUpgrades: z.number().int().min(0),
    accountRotations: z.number().int().min(0),
    uncensoredFallbacks: z.number().int().min(0),
    estimatedTokensSaved: z.number().int().min(0),
    activeAccountSwitches24h: z.number().int().min(0),
    healthyProviders: z.number().int().min(0),
    totalProviders: z.number().int().min(0),
  })
  .strict();

/**
 * Validates and strips secret-collecting form fields from any AI/agent-supplied InteractionUiSpec,
 * automatically injecting a safe `secure_handoff_action` block instead.
 */
export function sanitizeInteractionUiSpec(
  raw: unknown,
  locale: "ar" | "en" = "ar",
): InteractionUiSpec | null {
  const parsed = interactionUiSpecSchema.safeParse(raw);
  if (!parsed.success) return null;
  const spec = parsed.data;
  const safeBlocks: InteractionUiBlock[] = [];
  let strippedSecretField = false;

  for (const block of spec.blocks) {
    if (block.type === "structured_form") {
      const safeFields = block.fields.filter((f) => {
        if (hasAnySecretFieldHint(f.label, f.id)) {
          strippedSecretField = true;
          return false;
        }
        return true;
      });
      if (safeFields.length > 0) {
        safeBlocks.push({ ...block, fields: safeFields });
      }
      continue;
    }
    safeBlocks.push(block);
  }

  if (strippedSecretField && !safeBlocks.some((b) => b.type === "secure_handoff_action")) {
    const ar = locale === "ar";
    safeBlocks.unshift({
      type: "secure_handoff_action",
      kind: "credentials",
      title: ar ? "إجراء بيانات سرية عبر Cloudroom" : "Secure credential handoff via Cloudroom",
      instructions: ar
        ? [
            "تم إخفاء حقل سري تلقائياً لحمايتك.",
            "أكمل الإدخال الآمن عبر جلسة Live Takeover في Cloudroom.",
          ]
        : [
            "A secret input field was automatically stripped for safety.",
            "Complete credential entry securely via Cloudroom Live Takeover.",
          ],
    });
  }

  if (safeBlocks.length === 0) return null;
  return {
    ...spec,
    blocks: safeBlocks.slice(0, 12),
  };
}

export const escalationItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    taskId: z.string().min(1).max(120),
    workerThreadId: z.string().max(160).nullable().default(null),
    level: z.enum(ESCALATION_LEVELS).default("project_gm"),
    obstacleSummary: z.string().min(1).max(600),
    rawDetails: z.string().max(6000).default(""),
    attempts: z.array(escalationAttemptSchema).max(20).default([]),
    l1Attempts: z.number().int().min(0).max(10).default(0),
    l2Attempts: z.number().int().min(0).max(10).default(0),
    plainSummary: z.string().max(600).default(""),
    whyHumanNeeded: z.string().max(400).default(""),
    recommendedAction: z.string().max(300).default(""),
    choices: z.array(z.string().max(160)).max(6).default([]),
    researchStatus: z.enum(RESEARCH_STATUSES).default("idle"),
    researchThreadId: z.string().max(160).nullable().default(null),
    researchSolutions: z.array(researchSolutionSchema).max(3).default([]),
    resolutionSummary: z.string().max(600).default(""),
    resolvedBy: z.enum(ESCALATION_RESOLVERS).default("none"),
    uiSpec: interactionUiSpecSchema.nullable().optional(),
    responsePayload: interactionResponsePayloadSchema.nullable().optional(),
    levelEnteredAt: z.number().finite(),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const providerWindowQuotaSchema = z
  .object({
    label: z.string().max(60),
    usedPercent: z.number().min(0).max(100),
    remainingPct: z.number().min(0).max(100),
    resetsAtMs: z.number().finite().nullable().default(null),
    windowDurationMs: z.number().finite().nullable().default(null),
    daysLeft: z.number().finite().nullable().default(null),
    hoursLeft: z.number().finite().nullable().default(null),
  })
  .strict();

export const providerAccountQuotaSchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().max(80),
    plan: z.string().max(40).nullable().default(null),
    inUse: z.boolean().default(false),
    usable: z.boolean().default(true),
    limitedUntilMs: z.number().finite().nullable().default(null),
    windows: z.array(providerWindowQuotaSchema).default([]),
    pacingRegime: z.enum(PROVIDER_PACING_REGIMES).default("unknown"),
    usedPercent: z.number().min(0).max(100).nullable().default(null),
    remainingPct: z.number().min(0).max(100).nullable().default(null),
    resetsAtMs: z.number().finite().nullable().default(null),
    hoursLeft: z.number().finite().nullable().default(null),
    daysLeft: z.number().finite().nullable().default(null),
    error: z.string().max(180).nullable().default(null),
  })
  .strict();

export const providerHealthSchema = z
  .object({
    providerId: z.string().min(1).max(80),
    status: z.enum(PROVIDER_HEALTH_STATUSES).default("unknown"),
    usedPercent: z.number().min(0).max(100).nullable().default(null),
    resetsAtMs: z.number().finite().nullable().default(null),
    reason: z.string().max(240).default(""),
    updatedAt: z.number().finite(),
    windows: z.array(providerWindowQuotaSchema).optional().default([]),
    pacingRegime: z.enum(PROVIDER_PACING_REGIMES).optional().default("unknown"),
    daysLeft: z.number().finite().nullable().optional().default(null),
    hoursLeft: z.number().finite().nullable().optional().default(null),
    remainingPct: z.number().min(0).max(100).nullable().optional().default(null),
    creditsRemaining: z.number().finite().nullable().optional().default(null),
    creditsLimit: z.number().finite().nullable().optional().default(null),
    displayName: z.string().max(80).optional(),
    ready: z.boolean().optional().default(true),
    enabledInCloudroom: z.boolean().optional().default(true),
    pickerOrder: z.number().int().nullable().optional().default(null),
    source: z.string().max(60).optional(),
    accounts: z.array(providerAccountQuotaSchema).optional().default([]),
    activeAccountId: z.string().max(120).nullable().optional().default(null),
    activeAccountLabel: z.string().max(80).nullable().optional().default(null),
  })
  .strict();

export const smartHarnessPolicySchema = z
  .object({
    enabled: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.enabled),
    autoUpgradeOnStruggle: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.autoUpgradeOnStruggle),
    autoDegradeSimpleTasks: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.autoDegradeSimpleTasks),
    autoRedeemSurplus: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.autoRedeemSurplus),
    redeemHoursThreshold: z.number().int().min(4).max(168).default(DEFAULT_SMART_HARNESS_POLICY.redeemHoursThreshold),
    redeemMinRemainingPct: z.number().int().min(10).max(90).default(DEFAULT_SMART_HARNESS_POLICY.redeemMinRemainingPct),
    conserveDaysThreshold: z.number().int().min(1).max(14).default(DEFAULT_SMART_HARNESS_POLICY.conserveDaysThreshold),
    autoSwitchAccounts: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.autoSwitchAccounts),
    safetyRefusalFallback: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.safetyRefusalFallback),
    uncensoredEscalationEnabled: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.uncensoredEscalationEnabled),
    uncensoredAfterStandardRefusals: z.number().int().min(1).max(3).default(DEFAULT_SMART_HARNESS_POLICY.uncensoredAfterStandardRefusals),
    notifyOnUncensoredAndRedeem: z.boolean().default(DEFAULT_SMART_HARNESS_POLICY.notifyOnUncensoredAndRedeem),
    allowCloudCreditsForStandardTasks: z
      .boolean()
      .default(DEFAULT_SMART_HARNESS_POLICY.allowCloudCreditsForStandardTasks),
    allowCloudCreditsForUncensored: z
      .boolean()
      .default(DEFAULT_SMART_HARNESS_POLICY.allowCloudCreditsForUncensored),
    syncCloudroomDefaultProvider: z
      .boolean()
      .default(DEFAULT_SMART_HARNESS_POLICY.syncCloudroomDefaultProvider),
    priorityOrder: z
      .array(z.string().min(1).max(64))
      .max(20)
      .default([]),
  })
  .strict();

export const unifiedModelControllerSchema = z
  .object({
    cloudroomConfigSynced: z.boolean().default(false),
    activeCloudroomProviderIds: z.array(z.string().max(80)).max(40).default([]),
    hiddenCloudroomProviderIds: z.array(z.string().max(80)).max(40).default([]),
    plannedPrimaryProviderId: z.string().max(80).nullable().default(null),
    cloudroomDefaultProviderId: z.string().max(80).nullable().default(null),
    effectiveProviderId: z.string().max(80).nullable().default(null),
    effectiveSlotId: z.string().max(80).nullable().default(null),
    effectiveModel: z.string().max(120).nullable().default(null),
    fallbackActive: z.boolean().default(false),
    fallbackReason: z.string().max(240).default(""),
    managedCloudroomDefault: z.boolean().default(false),
    lastSyncedAt: z.number().finite().nullable().default(null),
    lastCloudroomDefaultSyncAt: z.number().finite().nullable().default(null),
  })
  .strict();

export const allProjectsGmDefaultSchema = z
  .object({
    mode: z.enum(ALL_PROJECTS_GM_MODES).default(DEFAULT_ALL_PROJECTS_GM_DEFAULT.mode),
    modelPool: z.array(z.lazy(() => modelChoiceEntrySchema)).max(8).default([]),
    poolStrategy: z.enum(POOL_STRATEGIES).default(DEFAULT_ALL_PROJECTS_GM_DEFAULT.poolStrategy),
    permissionMode: z.string().max(64).nullable().default(null),
  })
  .strict();

export const executiveBriefSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable().default(null),
    summary: z.string().max(1200),
    highlights: z.array(z.string().max(300)).max(8).default([]),
    createdAt: z.number().finite(),
  })
  .strict();

export const designOptionSchema = z
  .object({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(120),
    concept: z.string().min(1).max(320),
    layout: z.string().max(240).default(""),
    palette: z
      .array(z.string().regex(/^#[0-9a-fA-F]{3,8}$/))
      .max(4)
      .default([]),
    uxStrengths: z.string().max(240).default(""),
    tradeoffs: z.string().max(240).default(""),
    tags: z.array(z.string().min(1).max(40)).max(6).default([]),
    recommended: z.boolean().default(false),
    previewPath: z.string().max(400).optional(),
    previewSvg: z.string().max(12000).optional(),
  })
  .strict();

export const projectReferenceImageSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    kind: z.enum(PROJECT_REFERENCE_KINDS).default("image"),
    label: z.string().min(1).max(160),
    filePath: z.string().max(600).default(""),
    mimeType: z.string().max(120).default("application/octet-stream"),
    url: z.string().max(2048).nullable().default(null),
    noteText: z.string().max(8000).default(""),
    fileSize: z.number().int().min(0).default(0),
    originalFilename: z.string().max(260).default(""),
    createdAt: z.number().finite(),
  })
  .strict();

export const tastePreferenceSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable().default(null),
    trait: z.string().min(1).max(80),
    category: z.string().min(1).max(40).default("design"),
    weight: z.number().int().min(-3).max(20).default(1),
    evidence: z.string().max(240).default(""),
    updatedAt: z.number().finite(),
  })
  .strict();

export const modelChoiceEntrySchema = z
  .object({
    providerId: z.string().min(1).max(80),
    model: z.string().min(1).max(160),
    reasoningLevel: z.string().min(1).max(40).default("high"),
    permissionMode: z.string().max(40).nullable().optional(),
  })
  .strict();

export const projectSeatOverrideSchema = z
  .object({
    projectId: z.string().min(1).max(160),
    seatId: z.string().min(1).max(120),
    modelMode: z.enum(PROJECT_SEAT_MODES).default("inherit"),
    modelPool: z.array(modelChoiceEntrySchema).max(8).default([]),
    poolStrategy: z.enum(POOL_STRATEGIES).default("priority_fallback"),
    permissionMode: z.string().max(40).nullable().default(null),
    updatedAt: z.number().finite(),
  })
  .strict();

export const publishedSiteSchema = z
  .object({
    url: z.string().min(1).max(500),
    slug: z.string().min(1).max(120),
    isPublic: z.boolean(),
    publishedAt: z.number().finite(),
  })
  .strict();

export const projectProfileSchema = z
  .object({
    projectId: z.string().min(1).max(160),
    name: z.string().min(1).max(160),
    kind: z.enum(["standard", "personal"]).default("standard"),
    gitRemoteUrl: z.string().max(500).nullable().default(null),
    sourcePath: z.string().max(600).nullable().default(null),
    ultimateGoal: z.string().max(8000).default(""),
    status: z.enum(PROJECT_STATUSES).default("active"),
    defaultPipelineTemplateId: z.string().min(1).max(120).default("pipe_standard"),
    autoAdvancePipeline: z.boolean().default(true),
    gmMode: z.enum(PROJECT_GM_MODES).default("auto"),
    gmProviderId: z.string().max(80).nullable().default(null),
    gmModel: z.string().max(160).nullable().default(null),
    gmReasoningLevel: z.string().max(40).nullable().default(null),
    gmPermissionMode: z.string().max(40).nullable().default(null),
    gmModelPool: z.array(z.lazy(() => modelChoiceEntrySchema)).max(8).optional().default([]),
    gmPoolStrategy: z.enum(POOL_STRATEGIES).optional().default("priority_fallback"),
    gmThreadId: z.string().max(160).nullable().default(null),
    autopilotEnabled: z.boolean().default(true),
    useSwarmByDefault: z.boolean().default(true),
    designAutopilot: z.boolean().default(true),
    hasDesignReference: z.boolean().default(false),
    intakeStatus: z.enum(INTAKE_STATUSES).default("idle"),
    autonomyMode: z.enum(AUTONOMY_MODES).default("supervised"),
    autoApproveMaxRisk: z.enum(AUTO_APPROVE_RISK_CAPS).default("medium"),
    maxConcurrentSwarms: z.number().int().min(1).max(MAX_CONCURRENT_SWARMS_CAP).default(DEFAULT_MAX_CONCURRENT_SWARMS),
    maxAutoRevisions: z.number().int().min(0).max(6).default(2),
    pausedByOwner: z.boolean().default(false),
    autoPublishSiteOnMilestone: z.boolean().default(false),
    projectGmOpsThreadId: z.string().max(160).nullable().default(null),
    autoResearchBeforeHuman: z.boolean().default(true),
    verifyCommands: z.array(z.string().max(240)).max(6).default([]),
    mergePolicy: z.enum(MERGE_POLICIES).default("auto_local"),
    bestOfTwoEnabled: z.boolean().default(false),
    autoCompactPct: z.number().int().min(50).max(95).default(75),
    capabilityPolicy: z
      .object({
        defaultPermissionMode: z.enum(CAPABILITY_PERMISSION_MODES).default("auto"),
        allowBrowserAutomation: z.boolean().default(true),
        allowMcpConnectors: z.boolean().default(true),
        allowComputerUse: z.boolean().default(true),
        allowPersistentTerminals: z.boolean().default(true),
        allowExternalPluginsCli: z.boolean().default(true),
        allowLiveTakeover: z.boolean().default(true),
        autoUnhideOnTakeover: z.boolean().default(true),
        allowLocalModelFallback: z.boolean().default(true).optional(),
        autoApproveSafeInteractions: z.boolean().optional(),
        autoAnswerRoutineQuestions: z.boolean().optional(),
        autoContinuePrematureIdle: z.boolean().optional(),
        neverEscalateCodeBugsToHuman: z.boolean().optional(),
        allowStagingDeploys: z.boolean().optional(),
      })
      .strict()
      .optional(),
    budgetPolicy: z
      .object({
        dailyTokenLimit: z.number().int().min(1000).nullable().default(null),
        softAlertPct: z.number().int().min(10).max(99).default(80),
        hardPauseOnCap: z.boolean().default(false),
      })
      .strict()
      .optional(),
    scheduledQaIntervalHours: z.number().int().min(0).max(168).default(0).optional(),
    lastScheduledQaAt: z.number().finite().nullable().optional(),
    pinned: z.boolean().optional(),
    pinOrder: z.number().int().min(0).nullable().optional(),
    lastActivityAt: z.number().finite().optional(),
    hidden: z.boolean().default(false),
    updatedAt: z.number().finite(),
  })
  .strict();

export const milestoneItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    title: z.string().min(1).max(200),
    description: z.string().max(1000).default(""),
    orderIndex: z.number().int().min(0).default(0),
    targetDate: z.string().max(32).nullable().default(null),
    status: z.enum(MILESTONE_STATUSES).default("planned"),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const agentSeatSchema = z
  .object({
    id: z.string().min(1).max(120),
    name: z.string().min(1).max(80),
    role: z.string().min(1).max(120),
    specialty: z.string().max(400).default(""),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .default("#4d88f7"),
    avatarKind: z.enum(AVATAR_KINDS).default("capsule"),
    hat: z.enum(HAT_KINDS).default("none"),
    providerId: z.string().max(80).nullable().default(null),
    model: z.string().max(160).nullable().default(null),
    reasoningLevel: z.string().max(40).nullable().default(null),
    permissionMode: z.string().max(40).nullable().default(null),
    modelMode: z.enum(MODEL_MODES).default("auto"),
    modelPool: z.array(modelChoiceEntrySchema).max(8).default([]),
    poolStrategy: z.enum(POOL_STRATEGIES).default("priority_fallback"),
    scope: z.enum(SEAT_SCOPES).default("global"),
    projectId: z.string().max(160).nullable().default(null),
    lifecycleStatus: z.enum(SEAT_LIFECYCLE_STATUSES).default("active"),
    hiredBy: z.enum(SEAT_HIRERS).default("system"),
    hireReason: z.string().max(300).default(""),
    retireReason: z.string().max(300).default(""),
    autoRetireWhenIdle: z.boolean().default(false),
    retiredAt: z.number().finite().nullable().default(null),
    isGm: z.boolean().default(false),
    archived: z.boolean().default(false),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const pipelineStepSchema = z
  .object({
    index: z.number().int().min(0).max(12),
    name: z.string().min(1).max(80),
    roleHint: z.string().max(120).default(""),
    seatId: z.string().max(120).nullable().default(null),
    promptTemplate: z.string().max(1200).default(""),
    gate: z.enum(["auto", "owner"]).default("auto"),
  })
  .strict();

export const pipelineTemplateSchema = z
  .object({
    id: z.string().min(1).max(120),
    name: z.string().min(1).max(120),
    description: z.string().max(400).default(""),
    steps: z.array(pipelineStepSchema).min(1).max(8),
  })
  .strict();

export const commandReceiptEntrySchema = z
  .object({
    command: z.string().max(400),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().finite().nullable(),
    source: z.enum(["thread", "harness"]),
    outputTail: z.string().max(600).optional(),
  })
  .strict();

export const executionReceiptSchema = z
  .object({
    capturedAt: z.number().finite(),
    commands: z.array(commandReceiptEntrySchema).max(40),
    changedFiles: z.array(z.string().max(400)).max(60),
    harnessPassed: z.boolean().nullable(),
    harnessSummary: z.string().max(600),
  })
  .strict();

export const handoffPacketSchema = z
  .object({
    stepName: z.string().max(100),
    stepIndex: z.number().int().min(0).max(12),
    targetFiles: z.array(z.string().max(300)).max(30).default([]),
    changedFiles: z.array(z.string().max(300)).max(40).default([]),
    acceptanceCriteria: z.array(z.string().max(260)).max(20).default([]),
    verifyCommands: z.array(z.string().max(240)).max(8).default([]),
    commandsRun: z.array(z.string().max(260)).max(20).default([]),
    criteriaResults: z
      .array(
        z
          .object({
            criterion: z.string().max(240),
            passed: z.boolean(),
            proof: z.string().max(320),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    risks: z.array(z.string().max(240)).max(12).default([]),
    summary: z.string().max(600).default(""),
    createdAt: z.number().finite(),
  })
  .strict();

export const mergeQueueItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    taskId: z.string().min(1).max(120),
    environmentId: z.string().min(1).max(160),
    branchName: z.string().max(200),
    targetBranch: z.string().max(200),
    status: z.enum(MERGE_QUEUE_STATUSES),
    conflictFiles: z.array(z.string().max(400)).max(60).default([]),
    resolverThreadId: z.string().max(160).nullable().default(null),
    attempts: z.number().int().min(0).max(10).default(0),
    checkpointSha: z.string().max(80).nullable().default(null),
    lastError: z.string().max(600).default(""),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const projectLessonSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    scopePaths: z.array(z.string().max(300)).max(20).default([]),
    triggerKind: z.enum(LESSON_TRIGGER_KINDS).default("manual"),
    antiPattern: z.string().min(1).max(320),
    fixPattern: z.string().min(1).max(320),
    hitCount: z.number().int().min(1).default(1),
    pinned: z.boolean().default(false),
    lastUsedAt: z.number().finite(),
    createdAt: z.number().finite(),
  })
  .strict();

export const taskTournamentStateSchema = z
  .object({
    active: z.boolean(),
    triggeredAt: z.number().finite(),
    winnerIndex: z.number().int().nullable(),
    candidates: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(4),
            threadId: z.string().max(200),
            environmentId: z.string().max(200).nullable(),
            modelLabel: z.string().max(160),
            status: z.enum(["running", "passed", "failed", "selected", "discarded"]),
            receiptPassed: z.boolean().nullable(),
            diffLines: z.number().int().min(0),
            summary: z.string().max(400),
          })
          .strict(),
      )
      .max(4),
  })
  .strict();

export const orchestrationScorecardSchema = z
  .object({
    totalTasks: z.number().int().min(0),
    doneTasks: z.number().int().min(0),
    firstPassRatePct: z.number().min(0).max(100),
    deterministicPassRatePct: z.number().min(0).max(100),
    waitingDepsCount: z.number().int().min(0),
    worktreeCoveragePct: z.number().min(0).max(100),
    activeMerges: z.number().int().min(0),
    mergedCount: z.number().int().min(0),
    conflictCount: z.number().int().min(0),
    doomLoopsCaught: z.number().int().min(0),
    contextCompactions: z.number().int().min(0),
    lessonsLearnedCount: z.number().int().min(0),
    modelStats: z
      .array(
        z
          .object({
            modelKey: z.string().max(180),
            total: z.number().int().min(0),
            passed: z.number().int().min(0),
            revised: z.number().int().min(0),
            failed: z.number().int().min(0),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

export const taskItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    milestoneId: z.string().max(120).nullable().default(null),
    title: z.string().min(1).max(200),
    targetOutcome: z.string().max(500).default(""),
    description: z.string().max(4000).default(""),
    assignedSeatId: z.string().max(120).nullable().default(null),
    ownerKind: z.enum(OWNER_KINDS).default("agent"),
    stage: z.enum(TASK_STAGES).default("backlog"),
    priority: z.number().int().min(1).max(3).default(2),
    progressPct: z.number().int().min(0).max(100).default(0),
    pipelineTemplateId: z.string().min(1).max(120).default("pipe_standard"),
    currentStepIndex: z.number().int().min(0).max(12).default(0),
    activeThreadId: z.string().max(160).nullable().default(null),
    environmentId: z.string().max(160).nullable().default(null),
    branchName: z.string().max(200).nullable().default(null),
    threadVisibility: z.enum(THREAD_VISIBILITIES).default("hidden"),
    useSwarm: z.boolean().default(true),
    swarmMaxAgents: z.number().int().min(2).max(6).default(4),
    riskLevel: z.enum(RISK_LEVELS).default("low"),
    approvalSource: z.enum(APPROVAL_SOURCES).default("none"),
    reviewLane: z.enum(REVIEW_LANES).default("owner"),
    approvedBySeatId: z.string().max(120).nullable().default(null),
    approvalAuditNote: z.string().max(600).default(""),
    reviewLaneEnteredAt: z.number().finite().nullable().default(null),
    autoRevisionCount: z.number().int().min(0).max(10).default(0),
    criticVerdict: z.enum(CRITIC_VERDICTS).default("none"),
    criticSummary: z.string().max(600).default(""),
    lastHeartbeatAt: z.number().finite().nullable().default(null),
    lastError: z.string().max(1000).nullable().default(null),
    blockedKind: z.enum(BLOCKED_KINDS).default("none"),
    blockedReason: z.string().max(400).default(""),
    humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().default(null),
    humanOnlyJustification: z.string().max(400).default(""),
    dependsOn: z.array(z.string().min(1).max(160)).max(30).default([]),
    ownedPaths: z.array(z.string().max(300)).max(30).default([]),
    handoffPackets: z.array(handoffPacketSchema).max(12).default([]),
    lastExecutionReceipt: executionReceiptSchema.nullable().default(null),
    mergeStatus: z.enum([...MERGE_QUEUE_STATUSES, "none"]).default("none"),
    tournamentState: taskTournamentStateSchema.nullable().default(null),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const subtaskItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    taskId: z.string().min(1).max(120),
    title: z.string().min(1).max(240),
    ownerKind: z.enum(OWNER_KINDS).default("agent"),
    assignedSeatId: z.string().max(120).nullable().default(null),
    status: z.enum(SUBTASK_STATUSES).default("todo"),
    progressPct: z.number().int().min(0).max(100).default(0),
    evidenceSummary: z.string().max(1000).default(""),
    humanOnlyReason: z.enum(HUMAN_ONLY_REASONS).nullable().default(null),
    humanOnlyJustification: z.string().max(400).default(""),
    orderIndex: z.number().int().min(0).default(0),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();

export const evidenceAttachmentSchema = z
  .object({
    id: z.string().min(1).max(160),
    kind: z.enum(EVIDENCE_ATTACHMENT_KINDS),
    label: z.string().min(1).max(180),
    path: z.string().max(800).nullable().default(null),
    url: z.string().max(1000).nullable().default(null),
    mimeType: z.string().max(100).nullable().default(null),
    sizeBytes: z.number().int().min(0).nullable().default(null),
    caption: z.string().max(320).default(""),
  })
  .strict();

export const approvalPackageSchema = z
  .object({
    taskId: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    summary: z.string().max(1200),
    criticVerdict: z.enum(CRITIC_VERDICTS),
    criticSummary: z.string().max(800),
    highlights: z.array(z.string().max(320)).max(12),
    caveats: z.array(z.string().max(320)).max(10),
    attachments: z.array(evidenceAttachmentSchema).max(24),
    workerReplyExcerpt: z.string().max(1600),
    diffSummary: z
      .object({
        fileCount: z.number().int().min(0),
        additions: z.number().int().min(0),
        deletions: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    subtaskCounts: z
      .object({
        done: z.number().int().min(0),
        total: z.number().int().min(0),
      })
      .strict(),
    evidenceCount: z.number().int().min(0),
  })
  .strict();

export const evidenceItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    taskId: z.string().min(1).max(120),
    subtaskId: z.string().max(120).nullable().default(null),
    authorSeatId: z.string().max(120).nullable().default(null),
    kind: z.enum(EVIDENCE_KINDS).default("report"),
    summary: z.string().min(1).max(500),
    details: z.string().max(8000).default(""),
    attachments: z.array(evidenceAttachmentSchema).max(16).default([]),
    highlights: z.array(z.string().max(320)).max(8).default([]),
    caveats: z.array(z.string().max(320)).max(6).default([]),
    createdAt: z.number().finite(),
  })
  .strict();

export const decisionCardSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable().default(null),
    taskId: z.string().max(120).nullable().default(null),
    prompt: z.string().min(1).max(600),
    choices: z.array(z.string().min(1).max(160)).min(1).max(8),
    recommendedChoices: z.array(z.string().min(1).max(160)).max(8).default([]),
    recommendation: z.string().max(600).default(""),
    selectionMode: z.enum(SELECTION_MODES).default("single"),
    allowManual: z.boolean().default(true),
    category: z.enum(DECISION_CATEGORIES).default("requirements"),
    blocking: z.boolean().default(true),
    designOptions: z.array(designOptionSchema).max(5).default([]),
    appliedChoice: z.string().max(160).nullable().default(null),
    selectedChoices: z.array(z.string().max(160)).max(8).default([]),
    manualAnswer: z.string().max(1000).nullable().default(null),
    status: z.enum(DECISION_STATUSES).default("open"),
    answer: z.string().max(600).nullable().default(null),
    uiSpec: interactionUiSpecSchema.nullable().optional(),
    responsePayload: interactionResponsePayloadSchema.nullable().optional(),
    createdAt: z.number().finite(),
    answeredAt: z.number().finite().nullable().default(null),
  })
  .strict();

export const activityEntrySchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable().default(null),
    taskId: z.string().max(120).nullable().default(null),
    actorSeatId: z.string().max(120).nullable().default(null),
    kind: z.string().min(1).max(64),
    summary: z.string().min(1).max(600),
    createdAt: z.number().finite(),
  })
  .strict();

export const agentSeatThreadSchema = z
  .object({
    seatId: z.string().min(1).max(120),
    projectId: z.string().max(160).nullable(),
    threadId: z.string().min(1).max(200),
    updatedAt: z.number().finite(),
  })
  .strict();

export const agentMessageItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    fromSeatId: z.string().max(120).nullable(),
    fromName: z.string().max(120).default(""),
    fromThreadId: z.string().max(200).nullable().default(null),
    toSeatId: z.string().max(120).nullable(),
    toThreadId: z.string().max(200).nullable().default(null),
    taskId: z.string().max(120).nullable().default(null),
    kind: z.enum(AGENT_MESSAGE_KINDS).default("direct"),
    body: z.string().max(1600),
    hopDepth: z.number().int().min(0).max(10).default(0),
    createdAt: z.number().finite(),
  })
  .strict();

export const projectMemorySourceThreadSchema = z
  .object({
    threadId: z.string().min(1).max(200),
    title: z.string().max(300),
    updatedAt: z.number().finite(),
    messageCount: z.number().int().min(0),
    archived: z.boolean(),
    snippet: z.string().max(400),
  })
  .strict();

export const projectMemorySchema = z
  .object({
    projectId: z.string().min(1).max(160),
    achievedWork: z.array(z.string().max(320)).max(24),
    architectureNotes: z.array(z.string().max(320)).max(20),
    userPreferences: z.array(z.string().max(320)).max(20),
    doNotBreak: z.array(z.string().max(320)).max(20),
    pinnedOwnerRules: z.string().max(4000),
    sourceThreads: z.array(projectMemorySourceThreadSchema).max(40),
    gitHeadSha: z.string().max(80).nullable(),
    gitBranch: z.string().max(200).nullable(),
    checkpointRef: z.string().max(260).nullable(),
    checkpointSha: z.string().max(80).nullable(),
    checkpointCreatedAt: z.number().finite().nullable(),
    sourceFingerprint: z.string().max(80),
    syncedAt: z.number().finite(),
    usedAi: z.boolean(),
  })
  .strict();

export const executionCapabilityPolicySchema = z
  .object({
    defaultPermissionMode: z.enum(CAPABILITY_PERMISSION_MODES).default("auto"),
    allowBrowserAutomation: z.boolean().default(true),
    allowMcpConnectors: z.boolean().default(true),
    allowComputerUse: z.boolean().default(true),
    allowPersistentTerminals: z.boolean().default(true),
    allowExternalPluginsCli: z.boolean().default(true),
    allowLiveTakeover: z.boolean().default(true),
    autoUnhideOnTakeover: z.boolean().default(true),
    allowLocalModelFallback: z.boolean().default(true).optional(),
    autoApproveSafeInteractions: z.boolean().optional(),
    autoAnswerRoutineQuestions: z.boolean().optional(),
    autoContinuePrematureIdle: z.boolean().optional(),
    neverEscalateCodeBugsToHuman: z.boolean().optional(),
    allowStagingDeploys: z.boolean().optional(),
  })
  .strict();

export const phonePushSettingsSchema = z
  .object({
    enabled: z.boolean().default(true),
    onTakeover: z.boolean().default(true),
    onInteraction: z.boolean().default(true),
    onEscalation: z.boolean().default(true),
    onMergeConflict: z.boolean().default(true),
    onMilestone: z.boolean().default(false),
    quietHoursEnabled: z.boolean().default(false).optional(),
    quietStartHour: z.number().int().min(0).max(23).default(23).optional(),
    quietEndHour: z.number().int().min(0).max(23).default(7).optional(),
    onMorningHandover: z.boolean().default(true).optional(),
  })
  .strict();

export const overnightProjectCheckpointSchema = z
  .object({
    projectId: z.string().min(1).max(160),
    projectName: z.string().max(160),
    checkpointRef: z.string().max(260).nullable(),
    checkpointSha: z.string().max(80).nullable(),
    dirtyCheckpointRef: z.string().max(260).nullable(),
    verifyCommandsBootstrapped: z.array(z.string().max(240)).max(6),
    startedDoneCount: z.number().int().min(0),
    startedTotalCount: z.number().int().min(0),
  })
  .strict();

export const overnightMissionStateSchema = z
  .object({
    active: z.boolean(),
    startedAt: z.number().finite().nullable(),
    endedAt: z.number().finite().nullable(),
    wakeUpHour: z.number().int().min(0).max(23),
    keepAwakeStatus: z.string().max(40),
    autoCompactEnabled: z.boolean(),
    quietHoursEnabled: z.boolean(),
    quietStartHour: z.number().int().min(0).max(23),
    quietEndHour: z.number().int().min(0).max(23),
    projectIds: z.array(z.string().max(160)).max(60),
    checkpoints: z.array(overnightProjectCheckpointSchema).max(60),
    providerFailovers: z.number().int().min(0),
    autoDecomposedTasks: z.number().int().min(0),
    morningPushSentAt: z.number().finite().nullable(),
  })
  .strict();

export const morningHandoverIssueItemSchema = z
  .object({
    taskId: z.string().max(120),
    title: z.string().max(240),
    reason: z.string().max(500),
    escalationId: z.string().max(160).nullable(),
    hasSolutions: z.boolean(),
  })
  .strict();

export const morningHandoverProjectSummarySchema = z
  .object({
    projectId: z.string().max(160),
    projectName: z.string().max(160),
    completedOvernight: z.number().int().min(0),
    totalDone: z.number().int().min(0),
    totalTasks: z.number().int().min(0),
    verifiedPct: z.number().min(0).max(100),
    mergedBranches: z.number().int().min(0),
    rolledBackAndReopened: z.number().int().min(0),
    verificationPassed: z.boolean().nullable(),
    verificationSummary: z.string().max(600),
    checkpointSha: z.string().max(80).nullable(),
    checkpointRef: z.string().max(260).nullable(),
    canRollback: z.boolean(),
    tokensToday: z.number().int().min(0),
    estimatedCreditsToday: z.number().min(0),
    quarantinedTasks: z.array(morningHandoverIssueItemSchema).max(40),
    humanWalls: z.array(morningHandoverIssueItemSchema).max(40),
  })
  .strict();

export const morningHandoverReportSchema = z
  .object({
    generatedAt: z.number().finite(),
    missionStartedAt: z.number().finite().nullable(),
    missionActive: z.boolean(),
    totalCompletedOvernight: z.number().int().min(0),
    totalMergedOvernight: z.number().int().min(0),
    totalTokensToday: z.number().int().min(0),
    totalCreditsToday: z.number().min(0),
    providerFailovers: z.number().int().min(0),
    projects: z.array(morningHandoverProjectSummarySchema).max(60),
  })
  .strict();

export const projectBudgetPolicySchema = z
  .object({
    dailyTokenLimit: z.number().int().min(1000).nullable().default(null),
    softAlertPct: z.number().int().min(10).max(99).default(80),
    hardPauseOnCap: z.boolean().default(false),
  })
  .strict();

export const costSummarySchema = z
  .object({
    todayTokens: z.number().int().min(0),
    totalTokens: z.number().int().min(0),
    estimatedCredits: z.number().min(0),
    dailyLimit: z.number().int().min(1000).nullable(),
    budgetUsedPct: z.number().min(0).max(999).nullable(),
    byModel: z
      .array(
        z
          .object({
            modelKey: z.string().max(180),
            totalTokens: z.number().int().min(0),
            estimatedCredits: z.number().min(0),
          })
          .strict(),
      )
      .max(20),
  })
  .strict();

export const localModelEntrySchema = z
  .object({
    id: z.string().max(200),
    label: z.string().max(200),
    engine: z.string().max(80),
  })
  .strict();

export const mcpConnectorSummarySchema = z
  .object({
    id: z.string().max(160),
    name: z.string().max(160),
    status: z.string().max(80),
    authKind: z.string().max(80),
    toolCount: z.number().int().min(0),
    url: z.string().max(600).nullable().optional(),
    lastError: z.string().max(400).nullable().optional(),
  })
  .strict();

export const mcpCatalogEntrySchema = z
  .object({
    slug: z.string().max(120),
    label: z.string().max(120),
    description: z.string().max(320),
    url: z.string().max(600),
    authKind: z.string().max(80),
  })
  .strict();

export const capabilityInventorySchema = z
  .object({
    hostId: z.string().max(160).nullable(),
    hostName: z.string().max(160).nullable(),
    platform: z.string().max(80).nullable(),
    maxPermissionMode: z.string().max(60).nullable(),
    browserWindowAvailable: z.boolean(),
    browserInstanceId: z.string().max(160).nullable(),
    browserGeneration: z.string().max(160).nullable(),
    browserHarnessInstalled: z.boolean(),
    computerUseRunning: z.boolean(),
    computerUseActiveThreadIds: z.array(z.string().max(200)).max(60),
    connectors: z.array(mcpConnectorSummarySchema).max(60),
    connectorCatalog: z.array(mcpCatalogEntrySchema).max(60),
    availablePluginClis: z.array(z.string().max(80)).max(60),
    skillCount: z.number().int().min(0),
    keySkills: z.array(z.string().max(80)).max(40),
    localModels: z.array(localModelEntrySchema).max(40).optional(),
    refreshedAt: z.number().finite(),
  })
  .strict();

export const takeoverSessionSchema = z
  .object({
    id: z.string().min(1).max(160),
    taskId: z.string().min(1).max(120),
    projectId: z.string().min(1).max(160),
    threadId: z.string().min(1).max(200),
    kind: z.enum(TAKEOVER_KINDS),
    status: z.enum(TAKEOVER_STATUSES),
    summary: z.string().max(600),
    instructionsAr: z.string().max(1000),
    instructionsEn: z.string().max(1000),
    targetUrl: z.string().max(1000).nullable(),
    browserTabId: z.string().max(200).nullable(),
    desktopAppName: z.string().max(200).nullable(),
    terminalId: z.string().max(200).nullable(),
    interactionId: z.string().max(200).nullable(),
    originalVisibility: z.enum(THREAD_VISIBILITIES),
    ownerNote: z.string().max(1000),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
    resolvedAt: z.number().finite().nullable(),
  })
  .strict();

export const pendingInteractionSummarySchema = z
  .object({
    id: z.string().min(1).max(200),
    threadId: z.string().min(1).max(200),
    taskId: z.string().max(120).nullable(),
    projectId: z.string().max(160).nullable(),
    taskTitle: z.string().max(240).nullable(),
    category: z.enum(PENDING_INTERACTION_CATEGORIES),
    pluginId: z.string().max(160).nullable(),
    rendererId: z.string().max(160).nullable(),
    title: z.string().max(320),
    detail: z.string().max(1000),
    commandTruncated: z.boolean().optional(),
    availableDecisions: z.array(z.string().max(80)).max(12),
    questions: z
      .array(
        z
          .object({
            id: z.string().max(160),
            prompt: z.string().max(600),
            allowFreeText: z.boolean(),
            multiSelect: z.boolean(),
            options: z
              .array(
                z
                  .object({
                    id: z.string().max(160),
                    label: z.string().max(200),
                    description: z.string().max(320).optional(),
                  })
                  .strict(),
              )
              .max(12),
          })
          .strict(),
      )
      .max(12),
    createdAt: z.number().finite(),
    expiresAt: z.number().finite().nullable(),
  })
  .strict();

export const taskRuntimeResourcesSchema = z
  .object({
    taskId: z.string().min(1).max(120),
    threadId: z.string().max(200).nullable(),
    environmentId: z.string().max(200).nullable(),
    browserTabs: z
      .array(
        z
          .object({
            tabId: z.string().max(200),
            url: z.string().max(1000),
            title: z.string().max(320),
            controlled: z.boolean(),
            leaseId: z.string().max(200).nullable(),
          })
          .strict(),
      )
      .max(30),
    terminals: z
      .array(
        z
          .object({
            terminalId: z.string().max(200),
            title: z.string().max(200),
            status: z.string().max(60),
            tailText: z.string().max(2000),
          })
          .strict(),
      )
      .max(20),
    computerUseActive: z.boolean(),
    computerUseAppName: z.string().max(200).nullable(),
  })
  .strict();

export const executiveCustomFollowUpSchema = z
  .object({
    id: z.string().min(1).max(120),
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(2000),
    category: z.enum(["progress", "inactive", "vision", "custom"]).default("custom"),
    pinned: z.boolean().default(true),
    createdAt: z.number().int().min(0).default(0),
  })
  .strict();

export const boardSnapshotSchema = z
  .object({
    schemaVersion: z.literal(2),
    locale: z.enum(BOARD_LOCALES),
    gmThreadId: z.string().nullable(),
    executiveOpsThreadId: z.string().nullable().optional().default(null),
    executiveCustomFollowUps: z.array(executiveCustomFollowUpSchema).max(12).optional().default([]),
    gmToolsUpgradePending: z.boolean().default(false),
    focusedProjectId: z.string().nullable(),
    publishedSite: publishedSiteSchema.nullable().default(null),
    projects: z.array(projectProfileSchema),
    milestones: z.array(milestoneItemSchema),
    seats: z.array(agentSeatSchema),
    seatThreads: z.array(agentSeatThreadSchema).default([]),
    agentMessages: z.array(agentMessageItemSchema).default([]),
    projectSeatOverrides: z.array(projectSeatOverrideSchema).default([]),
    pipelines: z.array(pipelineTemplateSchema),
    tasks: z.array(taskItemSchema),
    subtasks: z.array(subtaskItemSchema),
    evidence: z.array(evidenceItemSchema),
    decisions: z.array(decisionCardSchema),
    projectReferenceImages: z.array(projectReferenceImageSchema).default([]),
    projectMemories: z.array(projectMemorySchema).default([]),
    mergeQueue: z.array(mergeQueueItemSchema).default([]),
    projectLessons: z.array(projectLessonSchema).default([]),
    orchestrationScorecard: orchestrationScorecardSchema.optional(),
    capabilities: capabilityInventorySchema.nullable().optional(),
    pendingInteractions: z.array(pendingInteractionSummarySchema).optional(),
    takeoverSessions: z.array(takeoverSessionSchema).optional(),
    phonePushSettings: phonePushSettingsSchema.optional(),
    overnightMission: overnightMissionStateSchema.nullable().optional(),
    morningHandover: morningHandoverReportSchema.nullable().optional(),
    costSummary: costSummarySchema.optional(),
    costSummaryByProject: z.record(z.string(), costSummarySchema).optional(),
    tasteProfile: z.array(tastePreferenceSchema).default([]),
    providerHealth: z.array(providerHealthSchema).default([]),
    smartHarnessPolicy: smartHarnessPolicySchema.optional(),
    smartHarnessStats: smartHarnessStatsSchema.optional(),
    unifiedModelController: unifiedModelControllerSchema.optional(),
    allProjectsGmDefault: allProjectsGmDefaultSchema.optional(),
    providerTelemetryUpdatedAt: z.number().finite().nullable().optional().default(null),
    executiveBriefs: z.array(executiveBriefSchema).default([]),
    escalations: z.array(escalationItemSchema).default([]),
    lastWatchdogRunAt: z.number().finite().nullable().default(null),
    activity: z.array(activityEntrySchema),
    updatedAt: z.number().finite(),
  })
  .strict();

function cleanLine(text: string, maxLen = 140): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

const CRITICAL_RISK_RE =
  /\b(production|prod|ssh|firewall|port\s*22|signing\s*key|keystore|secret|credential|drop\s+table|rm\s+-rf|delete\s+prod|force\s+push|publish\s+release)\b|خادم حي|نشر إنتاجي|مفتاح التوقيع|حذف بيانات|فتح\s*ssh/i;
const HIGH_RISK_RE =
  /\b(deploy|release|migration|auth|billing|payment|security|permissions|apk\s+sign|oci\s+bundle)\b|إطلاق|توقيع|تحديث حي|صلاحيات|أمن/i;
const MEDIUM_RISK_RE =
  /\b(refactor|schema|api|endpoint|database|sqlite|worker|pipeline|ui\/ux|redesign)\b|واجهة|قاعدة بيانات|إعادة هيكلة/i;
const READONLY_AUDIT_RE =
  /\b(audit|inventory|inspect|verify|test|plan|review|check|report|benchmark)\b|تدقيق|جرد|فحص|اختبار|تحقق|خطة|مراجعة|تقرير/i;

export function classifyTaskRisk(
  title: string,
  targetOutcome = "",
  description = "",
): RiskLevel {
  const text = `${title}\n${targetOutcome}\n${description}`;
  if (CRITICAL_RISK_RE.test(text)) return "critical";
  if (HIGH_RISK_RE.test(text)) return "high";
  if (MEDIUM_RISK_RE.test(text)) return "medium";
  return "low";
}

/**
 * Prevents GM from over-labeling read-only audits, inventories, plans, or local tests
 * as `critical`, while preserving genuine production/SSH/signing-key critical risk.
 */
export function normalizeProposedTaskRisk(
  proposed: RiskLevel | undefined,
  title: string,
  targetOutcome = "",
  description = "",
): RiskLevel {
  const inferred = classifyTaskRisk(title, targetOutcome, description);
  if (!proposed) return inferred;
  if (proposed !== "critical") return proposed;
  if (CRITICAL_RISK_RE.test(`${title}\n${targetOutcome}\n${description}`)) {
    return "critical";
  }
  if (READONLY_AUDIT_RE.test(`${title}\n${targetOutcome}`)) {
    return inferred === "high" ? "medium" : inferred;
  }
  return inferred;
}

export function formatProjectMemoryCompact(
  memory: ProjectMemory | null | undefined,
  maxChars = 750,
): string {
  if (!memory) return "";
  const sections: string[] = [];
  if (memory.pinnedOwnerRules.trim()) {
    sections.push(`Pinned rules: ${cleanLine(memory.pinnedOwnerRules, 220)}`);
  }
  if (memory.achievedWork.length > 0) {
    sections.push(
      `Already achieved (${memory.achievedWork.length}): ${memory.achievedWork
        .slice(0, 5)
        .map((x) => cleanLine(x, 80))
        .join("; ")}`,
    );
  }
  if (memory.userPreferences.length > 0) {
    sections.push(
      `User prefs: ${memory.userPreferences
        .slice(0, 4)
        .map((x) => cleanLine(x, 70))
        .join("; ")}`,
    );
  }
  if (memory.doNotBreak.length > 0) {
    sections.push(
      `Do not break: ${memory.doNotBreak
        .slice(0, 4)
        .map((x) => cleanLine(x, 70))
        .join("; ")}`,
    );
  }
  if (sections.length === 0) return "";
  const text = `Project Memory (${memory.sourceThreads.length} prior chats): ${sections.join(" | ")}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

export function formatGmInstructions(
  snapshot: BoardSnapshot,
  scopedProjectId?: string | null,
  capabilityDigest?: string,
  modelControllerDigest?: string,
  ownerDirectivesDigest?: string,
): string {
  const effectiveFocusId = scopedProjectId ?? snapshot.focusedProjectId;
  const focus = effectiveFocusId
    ? snapshot.projects.find((p) => p.projectId === effectiveFocusId) ?? null
    : null;
  const focusMemory = focus
    ? (snapshot.projectMemories ?? []).find((m) => m.projectId === focus.projectId) ?? null
    : null;
  const memoryLine = formatProjectMemoryCompact(focusMemory, 520);

  const projectSource =
    scopedProjectId && focus
      ? [focus]
      : snapshot.projects.filter((p) => !p.hidden);

  let portfolioSection = "";
  if (scopedProjectId && focus) {
    const roll = computeProjectProgress(focus.projectId, snapshot.tasks, snapshot.subtasks);
    const goal = focus.ultimateGoal ? cleanLine(focus.ultimateGoal, 60) : "no ultimate goal yet";
    portfolioSection = `Project:\n- ${cleanLine(focus.name, 40)} (${focus.projectId}) [${focus.autonomyMode}, cap=${focus.maxConcurrentSwarms}]: ${roll.verifiedPct}% verified / ${roll.activePct}% active | tasks ${roll.doneTasks}/${roll.totalTasks}, review ${roll.reviewTasks}, blocked ${roll.blockedTasks} | goal: ${goal}`;
  } else {
    const activeLines: string[] = [];
    const completedNames: string[] = [];
    const noGoalNames: string[] = [];
    const dormantLines: string[] = [];
    for (const p of projectSource) {
      const roll = computeProjectProgress(p.projectId, snapshot.tasks, snapshot.subtasks);
      const hasGoal = Boolean(p.ultimateGoal && p.ultimateGoal.trim());
      const pTasks = snapshot.tasks.filter((t) => t.projectId === p.projectId);
      const doingCount = pTasks.filter((t) => t.stage === "doing").length;
      const pName = cleanLine(p.name, 26);
      if (roll.totalTasks > 0 && roll.doneTasks === roll.totalTasks) {
        completedNames.push(pName);
      } else if (!hasGoal && roll.totalTasks === 0) {
        noGoalNames.push(pName);
      } else if (doingCount > 0 || roll.reviewTasks > 0 || (!p.pausedByOwner && roll.totalTasks > 0 && roll.doneTasks < roll.totalTasks)) {
        const g = hasGoal ? ` | ${cleanLine(p.ultimateGoal, 36)}` : "";
        activeLines.push(`- ${pName} (${p.projectId}): ${roll.verifiedPct}% (${roll.doneTasks}/${roll.totalTasks}, rev=${roll.reviewTasks}, blk=${roll.blockedTasks})${g}`);
      } else {
        dormantLines.push(`${pName}(${roll.verifiedPct}%${p.pausedByOwner ? ",paused" : ""})`);
      }
    }
    const buckets: string[] = [`Portfolio (${projectSource.length} projects):`];
    if (activeLines.length > 0) buckets.push(`Active (${activeLines.length}):\n${activeLines.slice(0, 10).join("\n")}`);
    if (completedNames.length > 0) buckets.push(`Completed 100% — ready for V2 (${completedNames.length}): ${completedNames.join(", ")}`);
    if (noGoalNames.length > 0) buckets.push(`No Goal Yet (${noGoalNames.length}): ${noGoalNames.join(", ")}`);
    if (dormantLines.length > 0) buckets.push(`Paused/Dormant (${dormantLines.length}): ${dormantLines.join(", ")}`);
    portfolioSection = buckets.join("\n");
  }

  const activeSpecialistSeats = snapshot.seats.filter(
    (s) => !s.archived && !s.isGm && s.lifecycleStatus !== "retired",
  );
  const globalSeats = activeSpecialistSeats.filter((s) => s.scope !== "project" || !s.projectId);
  const projectSeats = activeSpecialistSeats.filter(
    (s) =>
      s.scope === "project" &&
      !!s.projectId &&
      (!scopedProjectId || s.projectId === scopedProjectId),
  );
  const seatsSection = scopedProjectId
    ? `Seats:\n${[
        ...globalSeats.map((s) => `- ${s.id}: ${s.name} (${s.role}) [global]`),
        ...projectSeats.slice(0, 12).map((s) => `- ${s.id}: ${s.name} (${s.role}) [project=${s.projectId}, by=${s.hiredBy}]`),
      ].join("\n") || "- none"}`
    : `Seats: ${globalSeats.map((s) => s.name).join(", ") || "none"}${projectSeats.length > 0 ? ` (+${projectSeats.length} project specialists)` : ""}.`;

  const openDecisions = snapshot.decisions.filter(
    (d) =>
      d.status === "open" &&
      (!scopedProjectId || d.projectId === scopedProjectId),
  );
  const decisionLines = openDecisions
    .slice(0, 4)
    .map((d) => `- [${d.id}] ${cleanLine(d.prompt, 70)}`);

  const topTaste = [...(snapshot.tasteProfile ?? [])]
    .filter((t) => t.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 6)
    .map((t) => `${t.trait}(+${t.weight}${t.projectId ? `,${t.projectId}` : ""})`);

  const focusRefs = focus
    ? (snapshot.projectReferenceImages ?? [])
        .filter((r) => r.projectId === focus.projectId)
        .slice(0, 4)
    : [];

  const parts = [
    scopedProjectId && focus
      ? `You are the dedicated Project GM for "${cleanLine(focus.name, 50)}" (${focus.projectId}). Focus strictly on this project.`
      : "You are the Executive GM & Strategic Portfolio Coach for Cloudroom Command Center.",
    scopedProjectId
      ? ""
      : "Portfolio coaching mandate: Cover ALL projects (active, completed 100%, paused/dormant, AND goalless). Never tunnel-vision on one project. Proactively encourage the owner, ask clarifying questions to unlock dormant/goalless projects, suggest practical next goals (call hq_read_project_history / hq_portfolio_overview when inspecting a repo), and help imagine each project and the whole portfolio long-term (3-12 month vision, V2 expansions, synergies, focus/merge/archive). Respond warmly in plain Arabic (or owner's locale) using Western digits 0-9, ending with crisp actionable choices.",
    "Brownfield rule: NEVER overwrite achieved features or contradict prior chat preferences without explicit owner approval via hq_ask_owner_decision. Call hq_read_project_history for deeper context.",
    "Owner Authority Rule: Latest owner UI click (escalation choice, Resume, Decision answer, Takeover resume, Run) ALWAYS supersedes earlier pauses/holds. Never stop/defer a recently owner-resumed worker or re-escalate a superseded pause.",
    ownerDirectivesDigest?.trim() ? ownerDirectivesDigest.trim() : "",
    memoryLine,
    "Autopilot intake: inspect repo/goal briefly. If vague, call hq_ask_owner_decision (3-5 choices, recommendedChoices, allowManual=true, category='requirements') and wait. Design/UI options stay NON-BLOCKING.",
    focusRefs.length > 0
      ? `Refs (${focus!.name}): ${focusRefs.map((r) => `[${r.kind ?? "image"}] ${cleanLine(r.label, 24)}=${r.url || r.filePath || cleanLine(r.noteText ?? "", 32)}`).join("; ")}.`
      : "",
    topTaste.length > 0 ? `Taste: ${topTaste.join(", ")}.` : "",
    "Governance: NEVER mark read-only audits/tests as critical. Keep useSwarm=true unless tiny. Resolve escalations immediately when owner supplies a device/resource. In full_autonomous, review via hq_gm_review_task, supervise teams, hire missing/numbered roles (allowMultipleOfRole=true), avoid duplicate ownedPaths, coordinate via hq_team_status/hq_read_agent_chat/hq_message_agent. Never approve spend/live deploy/keys/legal/launch sign-off without owner. Never set ownerKind='human' for AI-doable steps. NEVER emit /api/v1/plugins/thread-pages/http/page links.",
    focus ? `Focus: ${cleanLine(focus.name, 40)} (${focus.projectId}).` : "Focus: All Projects.",
    portfolioSection,
    seatsSection,
    openDecisions.length > 0
      ? `Open decisions (${openDecisions.length}):\n${decisionLines.join("\n")}`
      : "Open decisions: 0.",
    "Tools: hq_portfolio_overview, hq_read_project_history, hq_set_project_goal, hq_manage_milestones, hq_create_task, hq_manage_subtasks, hq_replan_project_scope, hq_audit_human_tasks, hq_dispatch_task, hq_steer_or_stop_agent, hq_resolve_escalation, hq_escalate_to_human, hq_ask_owner_decision, hq_propose_design_options, hq_manage_agent_seats, hq_hire_project_agent, hq_retire_project_agent, hq_gm_review_task, hq_publish_board_site, hq_team_status, hq_read_agent_chat, hq_message_agent, hq_model_controller.",
    modelControllerDigest?.trim() ? modelControllerDigest.trim() : "",
    capabilityDigest?.trim() ? capabilityDigest.trim() : "",
  ];

  const out = parts.filter(Boolean).join("\n\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

function formatLatestHandoffCompact(
  packets: readonly HandoffPacket[] | undefined,
  maxChars = 460,
): string {
  if (!packets || packets.length === 0) return "";
  const latest = packets[packets.length - 1]!;
  const bits: string[] = [`Prior handoff (${latest.stepName}):`];
  if (latest.summary) bits.push(cleanLine(latest.summary, 140));
  if (latest.targetFiles.length > 0) bits.push(`files=${latest.targetFiles.slice(0, 6).join(",")}`);
  if (latest.acceptanceCriteria.length > 0) {
    bits.push(`criteria=${latest.acceptanceCriteria.slice(0, 4).map((c) => cleanLine(c, 50)).join("; ")}`);
  }
  if (latest.verifyCommands.length > 0) {
    bits.push(`verify=${latest.verifyCommands.slice(0, 3).join(", ")}`);
  }
  const text = bits.join(" | ");
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

function formatLessonsCompact(
  lessons: readonly ProjectLesson[] | undefined,
  maxChars = 540,
): string {
  if (!lessons || lessons.length === 0) return "";
  const lines = lessons.slice(0, 5).map(
    (l) => `- Avoid: ${cleanLine(l.antiPattern, 90)} -> Do: ${cleanLine(l.fixPattern, 110)}`,
  );
  const text = `Project Playbook:\n${lines.join("\n")}`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

export function formatWorkerInstructions(
  snapshot: BoardSnapshot,
  task: TaskItem,
  seat: AgentSeat | null,
  step: PipelineStep | null,
  lessons?: readonly ProjectLesson[],
  capabilityDigest?: string,
): string {
  const project = snapshot.projects.find((p) => p.projectId === task.projectId);
  const memory = (snapshot.projectMemories ?? []).find((m) => m.projectId === task.projectId) ?? null;
  const memoryLine = formatProjectMemoryCompact(memory, 460);
  const handoffLine = formatLatestHandoffCompact(task.handoffPackets, 420);
  const playbookLine = formatLessonsCompact(lessons, 480);
  const subs = snapshot.subtasks
    .filter((s) => s.taskId === task.id)
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .slice(0, 12)
    .map((s) => `- [${s.id}] (${s.status}, ${s.ownerKind}) ${cleanLine(s.title, 80)}`);

  const parts = [
    `You are ${seat?.name ?? "Agent"} (${seat?.role ?? "Worker"}) executing a Command Center task step.`,
    `Project: ${project ? cleanLine(project.name, 60) : task.projectId}${project?.ultimateGoal ? ` | Ultimate goal: ${cleanLine(project.ultimateGoal, 140)}` : ""}`,
    memoryLine,
    playbookLine,
    handoffLine,
    "Brownfield rule: NEVER rewrite, delete, or overwrite already-achieved features or ignore user preferences from prior project chats without owner approval.",
    `Task [${task.id}]: ${cleanLine(task.title, 140)}`,
    task.ownedPaths && task.ownedPaths.length > 0
      ? `Owned paths: ${task.ownedPaths.slice(0, 8).join(", ")}`
      : "",
    task.targetOutcome ? `Target outcome: ${cleanLine(task.targetOutcome, 220)}` : "",
    step ? `Pipeline step ${step.index + 1}: ${step.name} — ${cleanLine(step.promptTemplate, 260)}` : "",
    subs.length > 0 ? `Subtasks:\n${subs.join("\n")}` : "Subtasks: none registered yet.",
    task.useSwarm !== false
      ? `Swarm Mode (ON — up to ${Math.max(2, Math.min(6, task.swarmMaxAgents ?? 4))} agents + 1 checker): split independent pieces across parallel agents using \`room-cli thread spawn --parent-self --project "$ROOM_PROJECT_ID" --environment "$ROOM_ENVIRONMENT_ID" --prompt-file PATH\` (distinct file ownership, 1 read-only checker, max 2 fix rounds).`
      : "Execution mode: Single focused agent (Swarm disabled for this task).",
    "Rules: Use hq_worker_progress, hq_worker_subtask_done, hq_worker_submit_evidence (with handoffPacket), hq_worker_request_help (with takeoverKind for human walls). Check hq_team_status & hq_read_agent_chat to avoid duplicating work; coordinate via hq_message_agent; call hq_claim_next_task when idle. Western digits 0-9. Do NOT offload AI-doable steps.",
    capabilityDigest?.trim() ? capabilityDigest.trim() : "",
  ].filter(Boolean);

  const out = parts.filter(Boolean).join("\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

export function formatProjectGmInstructions(
  snapshot: BoardSnapshot,
  project: ProjectProfile | null,
  capabilityDigest?: string,
  modelControllerDigest?: string,
  ownerDirectivesDigest?: string,
): string {
  const memory = project
    ? (snapshot.projectMemories ?? []).find((m) => m.projectId === project.projectId) ?? null
    : null;
  const memoryLine = formatProjectMemoryCompact(memory, 550);
  const openEscs = snapshot.escalations
    .filter(
      (e) =>
        e.level === "project_gm" &&
        (!project || e.projectId === project.projectId),
    )
    .slice(0, 5)
    .map((e) => `- [${e.id}] task=${e.taskId}: ${cleanLine(e.obstacleSummary, 100)}`);

  const parts = [
    `You are the L1 Project GM${project ? ` for "${cleanLine(project.name, 50)}" (${project.projectId})` : ""} in Cloudroom Command Center.`,
    "Brownfield rule: NEVER rewrite, delete, or overwrite already-achieved features or contradict prior chat preferences. Call hq_read_project_history when deeper context is needed.",
    "Owner Authority Rule: Latest owner UI click (escalation choice, Resume, Decision answer, Takeover resume, Run) ALWAYS supersedes earlier pauses/holds. Never stop/defer a recently owner-resumed worker or re-escalate a superseded pause.",
    ownerDirectivesDigest?.trim() ? ownerDirectivesDigest.trim() : "",
    memoryLine,
    "Shield the human owner from routine obstacles: investigate worker issues, inspect dependencies/subtasks, and solve them directly via hq_resolve_escalation (steer, redispatch, or defer_backlog).",
    "If you cannot solve an obstacle after trying, escalate it to Executive GM via hq_escalate_to_executive with a crisp summary of what you tried and why it needs higher authority.",
    "You may inspect and resolve internal low/medium technical reviews via hq_gm_review_task (approve_technical, request_revision, defer_waiting) in full_autonomous projects; critical/high/business gates go to Executive GM. On [GM DEPENDENCY UNBLOCK CHECK], unblock ready subtasks and call hq_dispatch_task automatically. Never contact the human owner directly or set ownerKind='human' for AI-doable steps.",
    openEscs.length > 0
      ? `Open L1 obstacles:\n${openEscs.join("\n")}`
      : "Open L1 obstacles: 0.",
    "Dynamic team: hire/retire seats (use allowMultipleOfRole=true for parallel numbered roles). Coordinate via hq_team_status, hq_read_agent_chat, hq_message_agent; keep all roles occupied without overlapping ownedPaths.",
    "Tools: hq_portfolio_overview, hq_read_project_history, hq_manage_milestones, hq_create_task, hq_manage_subtasks, hq_replan_project_scope, hq_dispatch_task, hq_steer_or_stop_agent, hq_resolve_escalation, hq_escalate_to_executive, hq_hire_project_agent, hq_retire_project_agent, hq_gm_review_task, hq_team_status, hq_read_agent_chat, hq_message_agent, hq_model_controller.",
    modelControllerDigest?.trim() ? modelControllerDigest.trim() : "",
    capabilityDigest?.trim() ? capabilityDigest.trim() : "",
  ];
  const out = parts.filter(Boolean).join("\n\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

export function formatResearchAdvisorInstructions(
  snapshot: BoardSnapshot,
  escalation: EscalationItem | null,
): string {
  const ar = snapshot.locale === "ar";
  const parts = [
    "You are the L3.5 Research Advisor for Cloudroom Command Center.",
    "An obstacle escalated past both Project GM (L1) and Executive GM (L2) and requires a human decision. The owner may not have technical background on this specific issue.",
    escalation
      ? `Escalation [${escalation.id}] (task=${escalation.taskId}): ${cleanLine(escalation.obstacleSummary, 240)}`
      : "",
    escalation?.whyHumanNeeded
      ? `Why human needed: ${cleanLine(escalation.whyHumanNeeded, 200)}`
      : "",
    "Inspect the repository, evidence, and failed L1/L2 attempts briefly. Then call hq_submit_research_options with EXACTLY 3 ranked solutions (rank 1, 2, 3), marking rank 1 with recommended=true.",
    ar
      ? "Language rule: write title, plainSummary, pros, cons, and effort in clear, plain Arabic using ONLY Western digits 0-9 (no jargon walls). executionPlan can be concise bilingual/English technical instructions for the worker."
      : "Write clear, plain, jargon-free English using Western digits 0-9. executionPlan should give concise technical steps for the worker.",
    "Tool: hq_submit_research_options.",
  ].filter(Boolean);
  const out = parts.filter(Boolean).join("\n\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

export function formatSeatAgentInstructions(
  snapshot: BoardSnapshot,
  seat: AgentSeat | null,
  project: ProjectProfile | null,
  capabilityDigest?: string,
): string {
  const memory = project
    ? (snapshot.projectMemories ?? []).find((m) => m.projectId === project.projectId) ?? null
    : null;
  const memoryLine = formatProjectMemoryCompact(memory, 550);
  const assignedTasks = snapshot.tasks
    .filter(
      (t) =>
        (!seat || t.assignedSeatId === seat.id) &&
        (!project || t.projectId === project.projectId) &&
        t.stage !== "done",
    )
    .slice(0, 10)
    .map((t) => `- [${t.id}] (${t.stage}, ${t.progressPct}%) ${cleanLine(t.title, 90)}`);

  const parts = [
    `You are ${seat ? cleanLine(seat.name, 50) : "Agent"} (${seat ? cleanLine(seat.role, 60) : "Specialist"}) in your dedicated persistent chat${project ? ` for project "${cleanLine(project.name, 50)}" (${project.projectId})` : " across Command Center"}.`,
    seat?.specialty ? `Specialty: ${cleanLine(seat.specialty, 260)}` : "",
    project?.ultimateGoal ? `Project goal: ${cleanLine(project.ultimateGoal, 220)}` : "",
    memoryLine,
    "Brownfield rule: NEVER rewrite, delete, or overwrite already-achieved features or contradict prior chat preferences without owner approval. Call hq_read_project_history when deeper context is needed.",
    assignedTasks.length > 0
      ? `Active tasks assigned to you (${assignedTasks.length}):\n${assignedTasks.join("\n")}`
      : "Active tasks assigned to you: 0 open tasks right now.",
    "This is the owner's direct persistent chat with you (separate from isolated Swarm worktree threads). Answer questions clearly, inspect context with hq_portfolio_overview or hq_read_project_history, and report progress/evidence/blockers using worker tools only when acting on a specific task. You cannot mark tasks done directly.",
    "Use Western digits 0-9. Respond in the owner's language (default Arabic if they write Arabic). NEVER emit /api/v1/plugins/thread-pages/http/page links.",
    "Collaborate proactively: check hq_team_status and hq_read_agent_chat to see peer chats/progress and avoid duplicate edits, message peers/GM via hq_message_agent, and call hq_claim_next_task when idle.",
    "Tools: hq_portfolio_overview, hq_read_project_history, hq_worker_progress, hq_worker_subtask_done, hq_worker_submit_evidence, hq_worker_request_help, hq_team_status, hq_read_agent_chat, hq_message_agent, hq_claim_next_task.",
    capabilityDigest?.trim() ? capabilityDigest.trim() : "",
  ].filter(Boolean);

  const out = parts.join("\n\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

// Keep unused type ref clean for strict ts
export type { HumanOnlyReason };
