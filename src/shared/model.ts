import { z } from "zod";
import {
  HUMAN_ONLY_REASONS,
  type HumanOnlyReason,
} from "./human-policy";
import {
  APPROVAL_SOURCES,
  AUTO_APPROVE_RISK_CAPS,
  AUTONOMY_MODES,
  AVATAR_KINDS,
  BLOCKED_KINDS,
  BOARD_LOCALES,
  CRITIC_VERDICTS,
  DECISION_CATEGORIES,
  DECISION_STATUSES,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  ESCALATION_LEVELS,
  ESCALATION_RESOLVERS,
  EVIDENCE_ATTACHMENT_KINDS,
  EVIDENCE_KINDS,
  HAT_KINDS,
  INTAKE_STATUSES,
  MILESTONE_STATUSES,
  MODEL_MODES,
  OWNER_KINDS,
  POOL_STRATEGIES,
  PROJECT_REFERENCE_KINDS,
  PROJECT_SEAT_MODES,
  PROJECT_STATUSES,
  PROVIDER_HEALTH_STATUSES,
  RESEARCH_STATUSES,
  REVIEW_LANES,
  RISK_LEVELS,
  SEAT_HIRERS,
  SEAT_LIFECYCLE_STATUSES,
  SEAT_SCOPES,
  SELECTION_MODES,
  SUBTASK_STATUSES,
  TASK_STAGES,
  THREAD_VISIBILITIES,
  computeProjectProgress,
  type AgentSeat,
  type BoardSnapshot,
  type EscalationItem,
  type PipelineStep,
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
    levelEnteredAt: z.number().finite(),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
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
    gmMode: z.enum(MODEL_MODES).default("auto"),
    gmProviderId: z.string().max(80).nullable().default(null),
    gmModel: z.string().max(160).nullable().default(null),
    gmReasoningLevel: z.string().max(40).nullable().default(null),
    gmPermissionMode: z.string().max(40).nullable().default(null),
    gmThreadId: z.string().max(160).nullable().default(null),
    autopilotEnabled: z.boolean().default(true),
    useSwarmByDefault: z.boolean().default(true),
    designAutopilot: z.boolean().default(true),
    hasDesignReference: z.boolean().default(false),
    intakeStatus: z.enum(INTAKE_STATUSES).default("idle"),
    autonomyMode: z.enum(AUTONOMY_MODES).default("supervised"),
    autoApproveMaxRisk: z.enum(AUTO_APPROVE_RISK_CAPS).default("medium"),
    maxConcurrentSwarms: z.number().int().min(1).max(4).default(DEFAULT_MAX_CONCURRENT_SWARMS),
    maxAutoRevisions: z.number().int().min(0).max(3).default(2),
    pausedByOwner: z.boolean().default(false),
    autoPublishSiteOnMilestone: z.boolean().default(false),
    projectGmOpsThreadId: z.string().max(160).nullable().default(null),
    autoResearchBeforeHuman: z.boolean().default(true),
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

export const boardSnapshotSchema = z
  .object({
    schemaVersion: z.literal(2),
    locale: z.enum(BOARD_LOCALES),
    gmThreadId: z.string().nullable(),
    gmToolsUpgradePending: z.boolean().default(false),
    focusedProjectId: z.string().nullable(),
    publishedSite: publishedSiteSchema.nullable().default(null),
    projects: z.array(projectProfileSchema),
    milestones: z.array(milestoneItemSchema),
    seats: z.array(agentSeatSchema),
    projectSeatOverrides: z.array(projectSeatOverrideSchema).default([]),
    pipelines: z.array(pipelineTemplateSchema),
    tasks: z.array(taskItemSchema),
    subtasks: z.array(subtaskItemSchema),
    evidence: z.array(evidenceItemSchema),
    decisions: z.array(decisionCardSchema),
    projectReferenceImages: z.array(projectReferenceImageSchema).default([]),
    tasteProfile: z.array(tastePreferenceSchema).default([]),
    providerHealth: z.array(providerHealthSchema).default([]),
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

export function formatGmInstructions(snapshot: BoardSnapshot): string {
  const focus = snapshot.focusedProjectId
    ? snapshot.projects.find((p) => p.projectId === snapshot.focusedProjectId) ?? null
    : null;

  const projectLines = snapshot.projects.slice(0, 20).map((p) => {
    const roll = computeProjectProgress(p.projectId, snapshot.tasks, snapshot.subtasks);
    const goal = p.ultimateGoal ? cleanLine(p.ultimateGoal, 60) : "no ultimate goal yet";
    return `- ${cleanLine(p.name, 40)} (${p.projectId}) [${p.autonomyMode}, cap=${p.maxConcurrentSwarms}]: ${roll.verifiedPct}% verified / ${roll.activePct}% active | tasks ${roll.doneTasks}/${roll.totalTasks}, review ${roll.reviewTasks}, blocked ${roll.blockedTasks} | goal: ${goal}`;
  });

  const activeSpecialistSeats = snapshot.seats.filter(
    (s) => !s.archived && !s.isGm && s.lifecycleStatus !== "retired",
  );
  const globalSeatLines = activeSpecialistSeats
    .filter((s) => s.scope !== "project" || !s.projectId)
    .map((s) => `- ${s.id}: ${s.name} (${s.role}) [global]`);
  const projectSeatLines = activeSpecialistSeats
    .filter((s) => s.scope === "project" && !!s.projectId)
    .slice(0, 12)
    .map((s) => `- ${s.id}: ${s.name} (${s.role}) [project=${s.projectId}, by=${s.hiredBy}]`);
  const seatLines = [...globalSeatLines, ...projectSeatLines];

  const openDecisions = snapshot.decisions.filter((d) => d.status === "open");
  const decisionLines = openDecisions
    .slice(0, 5)
    .map((d) => `- [${d.id}] ${cleanLine(d.prompt, 80)}`);

  const topTaste = [...(snapshot.tasteProfile ?? [])]
    .filter((t) => t.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 8)
    .map((t) => `${t.trait}(+${t.weight}${t.projectId ? `,${t.projectId}` : ""})`);

  const focusRefs = focus
    ? (snapshot.projectReferenceImages ?? [])
        .filter((r) => r.projectId === focus.projectId)
        .slice(0, 5)
    : [];

  const parts = [
    "You are the Executive GM for Cloudroom Command Center.",
    "Autopilot intake: inspect the repo/goal briefly. If vague, call hq_ask_owner_decision (single/multi, 3-5 choices, recommendedChoices, allowManual=true, category='requirements') and wait. Once clear, create milestones/tasks/subtasks and dispatch.",
    "Design/UI/UX (NON-BLOCKING): Without a reference, call hq_propose_design_options (3-5 options with previewPath or compact previewSvg) and continue immediately with the returned recommended option.",
    focusRefs.length > 0
      ? `Attached Project References (${focus!.name}): ${focusRefs.map((r) => `[${r.kind ?? "image"}] ${cleanLine(r.label, 30)}=${r.url || r.filePath || cleanLine(r.noteText ?? "", 40)}`).join("; ")}.`
      : "",
    topTaste.length > 0
      ? `Learned User Taste: ${topTaste.join(", ")}.`
      : "Learned User Taste: none recorded yet.",
    "Risk & Swarm discipline: NEVER label read-only audits, inventories, local tests, or plans as riskLevel='critical' (reserve critical for prod deploys, SSH/firewall changes, DB deletes, signing keys, or store submissions). Keep useSwarm=true by default unless the task is tiny.",
    "Escalation (L2): Routine obstacles hit L1 Project GM first. Resolve [L2 EXECUTIVE GM ESCALATION] via hq_resolve_escalation; call hq_escalate_to_human ONLY when autonomous fix is impossible.",
    "Executive Technical Governance: In full_autonomous projects, internal/HOLD review tasks route to you (hq_gm_review_task: approve_technical, request_revision, defer_waiting, or escalate_owner_decision). Never approve real spend, live public/store deploys, physical hardware/keys, legal gates, or final launch sign-off without owner confirmation. Write owner escalations in plain Arabic (no SHA/file/error jargon).",
    "Blocked/Waiting Tasks: On [GM DEPENDENCY UNBLOCK CHECK], unblock ready subtasks via hq_manage_subtasks and call hq_dispatch_task automatically; never ask the owner to click Restart.",
    "Strict Human-Only Gate: NEVER set ownerKind='human' for AI-doable steps (CLI, scripts, builds, uploads, HTTP checks, local runs, docs); split only physical-hardware/2FA/legal/missing-permission gates with justification.",
    "NEVER emit /api/v1/plugins/thread-pages/http/page links or run room-cli pages init. Only call hq_publish_board_site when asked.",
    focus
      ? `Current UI focus: ${cleanLine(focus.name, 50)} (${focus.projectId}).`
      : "Current UI focus: All Projects.",
    `Projects (${snapshot.projects.length}):\n${projectLines.join("\n") || "- none synced"}`,
    `Agent seats:\n${seatLines.join("\n") || "- none"}`,
    openDecisions.length > 0
      ? `Open Captain's Calls (${openDecisions.length}):\n${decisionLines.join("\n")}`
      : "Open Captain's Calls: 0.",
    "Dynamic team hiring: Use hq_hire_project_agent (projectId, hireReason, modelInheritFromSeatId) for specialized tasks and hq_retire_project_agent when done.",
    "Tools: hq_portfolio_overview, hq_set_project_goal, hq_manage_milestones, hq_create_task, hq_manage_subtasks, hq_replan_project_scope, hq_audit_human_tasks, hq_dispatch_task, hq_steer_or_stop_agent, hq_resolve_escalation, hq_escalate_to_human, hq_ask_owner_decision, hq_propose_design_options, hq_manage_agent_seats, hq_hire_project_agent, hq_retire_project_agent, hq_gm_review_task, hq_publish_board_site.",
  ];

  const out = parts.filter(Boolean).join("\n\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

export function formatWorkerInstructions(
  snapshot: BoardSnapshot,
  task: TaskItem,
  seat: AgentSeat | null,
  step: PipelineStep | null,
): string {
  const project = snapshot.projects.find((p) => p.projectId === task.projectId);
  const subs = snapshot.subtasks
    .filter((s) => s.taskId === task.id)
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .slice(0, 12)
    .map((s) => `- [${s.id}] (${s.status}, ${s.ownerKind}) ${cleanLine(s.title, 80)}`);

  const parts = [
    `You are ${seat?.name ?? "Agent"} (${seat?.role ?? "Worker"}) executing a Command Center task step.`,
    `Project: ${project ? cleanLine(project.name, 60) : task.projectId}${project?.ultimateGoal ? ` | Ultimate goal: ${cleanLine(project.ultimateGoal, 160)}` : ""}`,
    `Task [${task.id}]: ${cleanLine(task.title, 140)}`,
    task.targetOutcome ? `Target outcome: ${cleanLine(task.targetOutcome, 240)}` : "",
    step ? `Pipeline step ${step.index + 1}: ${step.name} — ${cleanLine(step.promptTemplate, 300)}` : "",
    subs.length > 0 ? `Subtasks:\n${subs.join("\n")}` : "Subtasks: none registered yet.",
    task.useSwarm !== false
      ? `Swarm Mode (ON — up to ${Math.max(2, Math.min(6, task.swarmMaxAgents ?? 4))} agents + 1 checker): split independent pieces across parallel agents using \`room-cli thread spawn --parent-self --project "$ROOM_PROJECT_ID" --environment "$ROOM_ENVIRONMENT_ID" --prompt-file PATH\` (distinct file ownership, 1 read-only checker, max 2 fix rounds). If the step is tiny, execute directly and note why.`
      : "Execution mode: Single focused agent (Swarm disabled for this task).",
    "Rules: Use hq_worker_progress, hq_worker_subtask_done, hq_worker_submit_evidence, and hq_worker_request_help. Before Owner Review, always attach structured evidence via hq_worker_submit_evidence: attachments (image screenshots for UI/design changes, video recording if interactive, file/report paths for APKs/zips/builds/reports), highlights (concise checks using Western digits 0-9), and caveats (any HOLD, simulation-only, or untested gaps). Do NOT offload AI-doable steps to the human owner. Raise real blockers via hq_worker_request_help (to Project GM). Recording evidence on intermediate steps advances the pipeline automatically; you cannot mark a task done.",
  ].filter(Boolean);

  const out = parts.filter(Boolean).join("\n");
  return out.length > 3500 ? `${out.slice(0, 3497)}...` : out;
}

export function formatProjectGmInstructions(
  snapshot: BoardSnapshot,
  project: ProjectProfile | null,
): string {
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
    "Shield the human owner from routine obstacles: investigate worker issues, inspect dependencies/subtasks, and solve them directly via hq_resolve_escalation (steer, redispatch, or defer_backlog).",
    "If you cannot solve an obstacle after trying, escalate it to Executive GM via hq_escalate_to_executive with a crisp summary of what you tried and why it needs higher authority.",
    "You may inspect and resolve internal low/medium technical reviews via hq_gm_review_task (approve_technical, request_revision, defer_waiting) in full_autonomous projects; critical/high/business gates go to Executive GM. On [GM DEPENDENCY UNBLOCK CHECK], unblock ready subtasks and call hq_dispatch_task automatically without asking the owner to restart. Never contact the human owner directly or set ownerKind='human' for AI-doable steps.",
    openEscs.length > 0
      ? `Open L1 obstacles:\n${openEscs.join("\n")}`
      : "Open L1 obstacles: 0.",
    "Dynamic project team: You may hire specialized project-scoped agents via hq_hire_project_agent (inherits project models) and retire them via hq_retire_project_agent once their tasks/milestone complete.",
    "Tools: hq_portfolio_overview, hq_manage_milestones, hq_create_task, hq_manage_subtasks, hq_replan_project_scope, hq_dispatch_task, hq_steer_or_stop_agent, hq_resolve_escalation, hq_escalate_to_executive, hq_hire_project_agent, hq_retire_project_agent, hq_gm_review_task.",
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

// Keep unused type ref clean for strict ts
export type { HumanOnlyReason };
