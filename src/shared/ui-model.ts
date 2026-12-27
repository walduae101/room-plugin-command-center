import {
  HUMAN_ONLY_REASONS,
  HUMAN_ONLY_REASON_LABELS_AR,
  HUMAN_ONLY_REASON_LABELS_EN,
  auditSnapshotHumanItems,
  evaluateHumanOnlyClaim,
  type HumanOnlyReason,
  type HumanPolicyEvaluation,
  type HumanPolicyVerdict,
} from "./human-policy";
import {
  BLOCKED_KINDS,
  OWNER_GATE_CATEGORIES,
  OWNER_GATE_LABELS_AR,
  OWNER_GATE_LABELS_EN,
  REVIEW_LANES,
  classifyBlockedTaskHandling,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  hasOnlyBlockedRemainingSteps,
  humanizeTechnicalText,
  type AutonomousDeadlockKind,
  type AutonomousDeadlockStatus,
  type BlockedHandlingMode,
  type BlockedKind,
  type ExecutiveReviewResolution,
  type OwnerGateCategory,
  type ReviewLane,
} from "./governance-policy";

export {
  BLOCKED_KINDS,
  HUMAN_ONLY_REASONS,
  HUMAN_ONLY_REASON_LABELS_AR,
  HUMAN_ONLY_REASON_LABELS_EN,
  OWNER_GATE_CATEGORIES,
  OWNER_GATE_LABELS_AR,
  OWNER_GATE_LABELS_EN,
  REVIEW_LANES,
  auditSnapshotHumanItems,
  classifyBlockedTaskHandling,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  evaluateHumanOnlyClaim,
  hasOnlyBlockedRemainingSteps,
  humanizeTechnicalText,
  type AutonomousDeadlockKind,
  type AutonomousDeadlockStatus,
  type BlockedHandlingMode,
  type BlockedKind,
  type ExecutiveReviewResolution,
  type HumanOnlyReason,
  type HumanPolicyEvaluation,
  type HumanPolicyVerdict,
  type OwnerGateCategory,
  type ReviewLane,
};

export const BOARD_LOCALES = ["en", "ar"] as const;
export type BoardLocale = (typeof BOARD_LOCALES)[number];

export const PROJECT_STATUSES = ["active", "paused", "completed"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const TASK_STAGES = [
  "backlog",
  "doing",
  "blocked",
  "review",
  "done",
] as const;
export type TaskStage = (typeof TASK_STAGES)[number];

export const SUBTASK_STATUSES = [
  "todo",
  "doing",
  "blocked",
  "review",
  "done",
] as const;
export type SubtaskStatus = (typeof SUBTASK_STATUSES)[number];

export const OWNER_KINDS = ["agent", "human"] as const;
export type OwnerKind = (typeof OWNER_KINDS)[number];

export const AVATAR_KINDS = ["cube", "capsule", "orb", "visor"] as const;
export type AvatarKind = (typeof AVATAR_KINDS)[number];

export const HAT_KINDS = [
  "none",
  "crown",
  "headset",
  "hardhat",
  "cap",
  "visor",
] as const;
export type HatKind = (typeof HAT_KINDS)[number];

export const SEAT_LIVE_STATUSES = [
  "WORKING",
  "THINKING",
  "REVIEW",
  "BLOCKED",
  "WAITING_INPUT",
  "IDLE",
] as const;
export type SeatLiveStatus = (typeof SEAT_LIVE_STATUSES)[number];

export const EVIDENCE_KINDS = [
  "report",
  "test_output",
  "diff_snapshot",
  "link",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_ATTACHMENT_KINDS = [
  "image",
  "video",
  "file",
  "report",
  "link",
] as const;
export type EvidenceAttachmentKind = (typeof EVIDENCE_ATTACHMENT_KINDS)[number];

export type EvidenceAttachment = {
  id: string;
  kind: EvidenceAttachmentKind;
  label: string;
  path: string | null;
  url: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  caption: string;
};

export type ApprovalPackage = {
  taskId: string;
  projectId: string;
  summary: string;
  criticVerdict: CriticVerdict;
  criticSummary: string;
  highlights: string[];
  caveats: string[];
  attachments: EvidenceAttachment[];
  workerReplyExcerpt: string;
  diffSummary: { fileCount: number; additions: number; deletions: number } | null;
  subtaskCounts: { done: number; total: number };
  evidenceCount: number;
};

export const DECISION_STATUSES = ["open", "answered"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const OWNER_DIRECTIVE_ACTION_KINDS = [
  "escalation_choice",
  "resume_execution",
  "decision_answer",
  "takeover_resume",
  "manual_dispatch",
  "approve_task",
  "request_changes",
  "pause_project",
  "resume_project",
  "stop_agent",
  "undo_decision",
] as const;
export type OwnerDirectiveActionKind = (typeof OWNER_DIRECTIVE_ACTION_KINDS)[number];

export type OwnerDirective = {
  id: string;
  projectId: string | null;
  taskId: string | null;
  sourceKind: string;
  sourceId: string | null;
  actionKind: OwnerDirectiveActionKind;
  summary: string;
  details: string;
  supersedesPrior: boolean;
  undone: boolean;
  createdAt: number;
};

export const MILESTONE_STATUSES = ["planned", "active", "done"] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const THREAD_VISIBILITIES = ["hidden", "visible"] as const;
export type ThreadVisibility = (typeof THREAD_VISIBILITIES)[number];

export const MODEL_MODES = ["auto", "custom"] as const;
export type ModelMode = (typeof MODEL_MODES)[number];

export const PROJECT_SEAT_MODES = ["inherit", "auto", "custom"] as const;
export type ProjectSeatMode = (typeof PROJECT_SEAT_MODES)[number];

export const PROJECT_GM_MODES = ["inherit", "auto", "custom"] as const;
export type ProjectGmMode = (typeof PROJECT_GM_MODES)[number];

export const ALL_PROJECTS_GM_MODES = ["auto", "inherit_exec", "custom"] as const;
export type AllProjectsGmMode = (typeof ALL_PROJECTS_GM_MODES)[number];

export const PROVIDER_PACING_REGIMES = [
  "blocked",
  "conserve",
  "balanced",
  "redeem_surplus",
  "unknown",
] as const;
export type ProviderPacingRegime = (typeof PROVIDER_PACING_REGIMES)[number];

export const POOL_STRATEGIES = ["priority_fallback", "round_robin"] as const;
export type PoolStrategy = (typeof POOL_STRATEGIES)[number];

export const INTAKE_STATUSES = [
  "idle",
  "studying",
  "awaiting_answers",
  "running",
  "completed",
] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];

export const SELECTION_MODES = ["single", "multi"] as const;
export type SelectionMode = (typeof SELECTION_MODES)[number];

export const DECISION_CATEGORIES = [
  "requirements",
  "architecture",
  "scope",
  "design",
  "approval",
] as const;
export type DecisionCategory = (typeof DECISION_CATEGORIES)[number];

export const AUTONOMY_MODES = [
  "supervised",
  "autopilot_gated",
  "full_autonomous",
] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

export const MERGE_POLICIES = ["auto_local", "branch_only"] as const;
export type MergePolicy = (typeof MERGE_POLICIES)[number];

export const MERGE_QUEUE_STATUSES = [
  "queued",
  "verifying",
  "merging",
  "conflict",
  "resolving_conflict",
  "merged",
  "failed",
] as const;
export type MergeQueueStatus = (typeof MERGE_QUEUE_STATUSES)[number];

export const LESSON_TRIGGER_KINDS = [
  "critic_revise",
  "owner_revision",
  "escalation",
  "loop_guard",
  "harness_fail",
  "manual",
] as const;
export type LessonTriggerKind = (typeof LESSON_TRIGGER_KINDS)[number];

export type CommandReceiptEntry = {
  command: string;
  exitCode: number | null;
  durationMs: number | null;
  source: "thread" | "harness";
  outputTail?: string;
};

export type ExecutionReceipt = {
  capturedAt: number;
  commands: CommandReceiptEntry[];
  changedFiles: string[];
  harnessPassed: boolean | null;
  harnessSummary: string;
};

export type HandoffCriterionResult = {
  criterion: string;
  passed: boolean;
  proof: string;
};

export type HandoffPacket = {
  stepName: string;
  stepIndex: number;
  targetFiles: string[];
  changedFiles: string[];
  acceptanceCriteria: string[];
  verifyCommands: string[];
  commandsRun: string[];
  criteriaResults: HandoffCriterionResult[];
  risks: string[];
  summary: string;
  createdAt: number;
};

export type MergeQueueItem = {
  id: string;
  projectId: string;
  taskId: string;
  environmentId: string;
  branchName: string;
  targetBranch: string;
  status: MergeQueueStatus;
  conflictFiles: string[];
  resolverThreadId: string | null;
  attempts: number;
  checkpointSha: string | null;
  lastError: string;
  createdAt: number;
  updatedAt: number;
};

export type ProjectLesson = {
  id: string;
  projectId: string;
  scopePaths: string[];
  triggerKind: LessonTriggerKind;
  antiPattern: string;
  fixPattern: string;
  hitCount: number;
  pinned: boolean;
  lastUsedAt: number;
  createdAt: number;
};

export type TournamentCandidate = {
  index: number;
  threadId: string;
  environmentId: string | null;
  modelLabel: string;
  status: "running" | "passed" | "failed" | "selected" | "discarded";
  receiptPassed: boolean | null;
  diffLines: number;
  summary: string;
};

export type TaskTournamentState = {
  active: boolean;
  triggeredAt: number;
  winnerIndex: number | null;
  candidates: TournamentCandidate[];
};

export type ModelOutcomeStat = {
  modelKey: string;
  total: number;
  passed: number;
  revised: number;
  failed: number;
};

export type OrchestrationScorecard = {
  totalTasks: number;
  doneTasks: number;
  firstPassRatePct: number;
  deterministicPassRatePct: number;
  waitingDepsCount: number;
  worktreeCoveragePct: number;
  activeMerges: number;
  mergedCount: number;
  conflictCount: number;
  doomLoopsCaught: number;
  contextCompactions: number;
  lessonsLearnedCount: number;
  modelStats: ModelOutcomeStat[];
};

export const RISK_LEVELS = ["low", "medium", "high", "critical"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const AUTO_APPROVE_RISK_CAPS = ["none", "low", "medium"] as const;
export type AutoApproveRiskCap = (typeof AUTO_APPROVE_RISK_CAPS)[number];

export const APPROVAL_SOURCES = [
  "none",
  "auto_critic",
  "gm_project",
  "gm_executive",
  "owner",
] as const;
export type ApprovalSource = (typeof APPROVAL_SOURCES)[number];

export const CRITIC_VERDICTS = [
  "none",
  "pass",
  "revise",
  "escalate_owner",
] as const;
export type CriticVerdict = (typeof CRITIC_VERDICTS)[number];

export const PROVIDER_HEALTH_STATUSES = [
  "allowed",
  "warning",
  "blocked",
  "unknown",
] as const;
export type ProviderHealthStatus = (typeof PROVIDER_HEALTH_STATUSES)[number];

export const ESCALATION_LEVELS = [
  "project_gm",
  "executive_gm",
  "human",
  "resolved",
] as const;
export type EscalationLevel = (typeof ESCALATION_LEVELS)[number];

export const RESEARCH_STATUSES = [
  "idle",
  "researching",
  "ready",
  "failed",
] as const;
export type ResearchStatus = (typeof RESEARCH_STATUSES)[number];

export const ESCALATION_RESOLVERS = [
  "none",
  "project_gm",
  "executive_gm",
  "owner",
] as const;
export type EscalationResolver = (typeof ESCALATION_RESOLVERS)[number];

export const DEFAULT_MAX_CONCURRENT_SWARMS = 3;
export const MAX_CONCURRENT_SWARMS_CAP = 8;

export const AGENT_MESSAGE_KINDS = [
  "direct",
  "broadcast",
  "handoff",
  "review_note",
  "progress_check",
] as const;
export type AgentMessageKind = (typeof AGENT_MESSAGE_KINDS)[number];

export type AgentMessageItem = {
  id: string;
  projectId: string;
  fromSeatId: string | null;
  fromName: string;
  fromThreadId: string | null;
  toSeatId: string | null;
  toThreadId: string | null;
  taskId: string | null;
  kind: AgentMessageKind;
  body: string;
  hopDepth: number;
  createdAt: number;
};

export const SEAT_ROLE_ICON_KEYS = [
  "gm_exec",
  "gm_project",
  "architect",
  "builder",
  "qa",
  "reviewer",
  "researcher",
  "designer",
  "mobile",
  "security",
  "devops",
  "specialist",
] as const;
export type SeatRoleIconKey = (typeof SEAT_ROLE_ICON_KEYS)[number];

export function resolveSeatRoleKey(
  seat: Pick<AgentSeat, "id" | "isGm" | "name" | "role" | "specialty">,
): SeatRoleIconKey {
  if (seat.isGm) return "gm_exec";
  const id = seat.id.toLowerCase();
  const text = `${seat.name} ${seat.role} ${seat.specialty}`.toLowerCase();
  if (id === "seat_architect" || /\b(arch|architect|system\s+design|planner?)\b|معمار|تخطيط/.test(text)) {
    return "architect";
  }
  if (/\b(ui|ux|design|figma|visual|accessib|a11y)\b|مصمم|تصميم|تجربة|واجهة/.test(text)) {
    return "designer";
  }
  if (/\b(security|secops|pentest|iam|auth|vuln|privacy)\b|أمان|حماية|خصوصية|ثغرات/.test(text)) {
    return "security";
  }
  if (/\b(mobile|android|ios|iphone|flutter|react\s*native|swift|kotlin|unity|game)\b|هاتف|ألعاب|جوال|موبايل/.test(text)) {
    return "mobile";
  }
  if (/\b(devops|infra|ci|cd|deploy|release|cloud|docker|k8s|sre|backend|data|sql)\b|بنية|نشر|خادم|سحابة|بيانات/.test(text)) {
    return "devops";
  }
  if (id === "seat_qa" || /\b(qa|test|verif|e2e|quality|automation)\b|اختبار|فحص|جودة/.test(text)) {
    return "qa";
  }
  if (id === "seat_reviewer" || /\b(review|audit|critic)\b|مراجع|تدقيق|ناقد/.test(text)) {
    return "reviewer";
  }
  if (id === "seat_researcher" || /\b(research|discover|investigat|spec|analyst)\b|بحث|تحليل|استكشاف/.test(text)) {
    return "researcher";
  }
  if (id === "seat_builder" || /\b(build|engineer|dev|developer|implement|cod|frontend|fullstack)\b|مطوّر|مطور|برمجة|تنفيذ|بناء/.test(text)) {
    return "builder";
  }
  return "specialist";
}

export function normalizeRoleGroupKey(
  seat: Pick<AgentSeat, "id" | "isGm" | "name" | "role" | "specialty">,
): string {
  const iconKey = resolveSeatRoleKey(seat);
  if (iconKey !== "specialist") return iconKey;
  const cleaned = seat.role
    .trim()
    .toLowerCase()
    .replace(/\s+\d+$/g, "")
    .replace(/\s+/g, " ");
  return cleaned || "specialist";
}

export type NumberedAgentTabItem = {
  seat: AgentSeat;
  roleKey: SeatRoleIconKey;
  roleIndex: number | null;
  roleTotal: number;
  displayName: string;
  roleLabel: string;
  activeDoingCount: number;
  activeReviewCount: number;
  liveState: "working" | "reviewing" | "ready" | "idle";
  activeTaskId: string | null;
  activeTaskTitle: string | null;
  activeTaskThreadId: string | null;
  seatThreadId: string | null;
  recentMessagesCount: number;
};

export function buildNumberedAgentTabs(input: {
  seats: readonly AgentSeat[];
  tasks: readonly TaskItem[];
  seatThreads: readonly AgentSeatThread[];
  agentMessages?: readonly AgentMessageItem[];
  projectId: string | null;
  locale: BoardLocale;
  now?: number;
}): NumberedAgentTabItem[] {
  const now = input.now ?? Date.now();
  const recentCutoff = now - 30 * 60 * 1000;
  const visible = input.seats
    .filter((s) => !s.isGm && isSeatVisibleInProject(s, input.projectId))
    .sort((a, b) => {
      const scopeA = a.scope === "global" ? 0 : 1;
      const scopeB = b.scope === "global" ? 0 : 1;
      if (scopeA !== scopeB) return scopeA - scopeB;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });

  const groupCounts = new Map<string, number>();
  for (const s of visible) {
    const gk = normalizeRoleGroupKey(s);
    groupCounts.set(gk, (groupCounts.get(gk) ?? 0) + 1);
  }
  const groupCursor = new Map<string, number>();

  const projectTasks = input.projectId
    ? input.tasks.filter((t) => t.projectId === input.projectId)
    : input.tasks;
  const messages = (input.agentMessages ?? []).filter(
    (m) =>
      m.createdAt >= recentCutoff &&
      (!input.projectId || m.projectId === input.projectId),
  );

  return visible.map((seat) => {
    const roleKey = resolveSeatRoleKey(seat);
    const gk = normalizeRoleGroupKey(seat);
    const roleTotal = groupCounts.get(gk) ?? 1;
    const idx = (groupCursor.get(gk) ?? 0) + 1;
    groupCursor.set(gk, idx);
    const roleIndex = roleTotal > 1 ? idx : null;

    const baseName = seat.name.trim();
    const alreadyNumbered = new RegExp(`(?:^|\\s)${idx}$`).test(baseName);
    const displayName =
      roleIndex !== null && !alreadyNumbered ? `${baseName} ${roleIndex}` : baseName;

    const seatTasks = projectTasks.filter(
      (t) => t.assignedSeatId === seat.id && t.stage !== "done",
    );
    const doingTasks = seatTasks.filter((t) => t.stage === "doing");
    const reviewTasks = seatTasks.filter((t) => t.stage === "review");
    const primaryTask = doingTasks[0] ?? reviewTasks[0] ?? seatTasks[0] ?? null;

    const targetProjectScope =
      seat.scope === "project" && seat.projectId ? seat.projectId : input.projectId;
    const threadRec =
      input.seatThreads.find(
        (st) =>
          st.seatId === seat.id && (st.projectId ?? null) === (targetProjectScope ?? null),
      ) ?? null;
    const seatThreadId = threadRec?.threadId ?? null;

    const liveState: NumberedAgentTabItem["liveState"] =
      doingTasks.length > 0
        ? "working"
        : reviewTasks.length > 0
          ? "reviewing"
          : seatThreadId
            ? "ready"
            : "idle";

    const recentMessagesCount = messages.filter(
      (m) =>
        m.toSeatId === seat.id ||
        m.fromSeatId === seat.id ||
        (m.kind === "broadcast" && (!input.projectId || m.projectId === input.projectId)),
    ).length;

    const shortRole =
      roleIndex !== null
        ? `${seat.role} ${roleIndex}`
        : seat.role;

    return {
      seat,
      roleKey,
      roleIndex,
      roleTotal,
      displayName,
      roleLabel: shortRole,
      activeDoingCount: doingTasks.length,
      activeReviewCount: reviewTasks.length,
      liveState,
      activeTaskId: primaryTask?.id ?? null,
      activeTaskTitle: primaryTask?.title ?? null,
      activeTaskThreadId: primaryTask?.activeThreadId ?? null,
      seatThreadId,
      recentMessagesCount,
    };
  });
}

export type ResearchSolution = {
  rank: number;
  title: string;
  plainSummary: string;
  pros: string;
  cons: string;
  effort: string;
  risk: RiskLevel;
  confidence: number;
  executionPlan: string;
  recommended: boolean;
};

export type EscalationAttempt = {
  level: "project_gm" | "executive_gm" | "research_advisor" | "owner";
  summary: string;
  action: string;
  createdAt: number;
};

export * from "./generative-ui-model";
import type {
  InteractionResponsePayload,
  InteractionUiSpec,
  SmartHarnessStats,
} from "./generative-ui-model";

export type EscalationItem = {
  id: string;
  projectId: string;
  taskId: string;
  workerThreadId: string | null;
  level: EscalationLevel;
  obstacleSummary: string;
  rawDetails: string;
  attempts: EscalationAttempt[];
  l1Attempts: number;
  l2Attempts: number;
  plainSummary: string;
  whyHumanNeeded: string;
  recommendedAction: string;
  choices: string[];
  researchStatus: ResearchStatus;
  researchThreadId: string | null;
  researchSolutions: ResearchSolution[];
  resolutionSummary: string;
  resolvedBy: EscalationResolver;
  uiSpec?: InteractionUiSpec | null;
  responsePayload?: InteractionResponsePayload | null;
  levelEnteredAt: number;
  createdAt: number;
  updatedAt: number;
};

export type ProviderWindowQuota = {
  label: string;
  usedPercent: number;
  remainingPct: number;
  resetsAtMs: number | null;
  windowDurationMs: number | null;
  daysLeft: number | null;
  hoursLeft: number | null;
};

export type ProviderAccountQuota = {
  id: string;
  label: string;
  plan: string | null;
  inUse: boolean;
  usable: boolean;
  limitedUntilMs: number | null;
  windows: ProviderWindowQuota[];
  pacingRegime: ProviderPacingRegime;
  usedPercent: number | null;
  remainingPct: number | null;
  resetsAtMs: number | null;
  hoursLeft: number | null;
  daysLeft: number | null;
  error: string | null;
};

export type ProviderHealthEntry = {
  providerId: string;
  status: ProviderHealthStatus;
  usedPercent: number | null;
  resetsAtMs: number | null;
  reason: string;
  updatedAt: number;
  windows?: ProviderWindowQuota[];
  pacingRegime?: ProviderPacingRegime;
  daysLeft?: number | null;
  hoursLeft?: number | null;
  remainingPct?: number | null;
  creditsRemaining?: number | null;
  creditsLimit?: number | null;
  displayName?: string;
  ready?: boolean;
  enabledInCloudroom?: boolean;
  pickerOrder?: number | null;
  source?: string;
  accounts?: ProviderAccountQuota[];
  activeAccountId?: string | null;
  activeAccountLabel?: string | null;
};

export type UnifiedModelControllerState = {
  cloudroomConfigSynced: boolean;
  activeCloudroomProviderIds: string[];
  hiddenCloudroomProviderIds: string[];
  plannedPrimaryProviderId: string | null;
  cloudroomDefaultProviderId: string | null;
  effectiveProviderId: string | null;
  effectiveSlotId: string | null;
  effectiveModel: string | null;
  fallbackActive: boolean;
  fallbackReason: string;
  managedCloudroomDefault: boolean;
  lastSyncedAt: number | null;
  lastCloudroomDefaultSyncAt: number | null;
};

export const DEFAULT_UNIFIED_MODEL_CONTROLLER_STATE: UnifiedModelControllerState = {
  cloudroomConfigSynced: false,
  activeCloudroomProviderIds: [],
  hiddenCloudroomProviderIds: [],
  plannedPrimaryProviderId: null,
  cloudroomDefaultProviderId: null,
  effectiveProviderId: null,
  effectiveSlotId: null,
  effectiveModel: null,
  fallbackActive: false,
  fallbackReason: "",
  managedCloudroomDefault: false,
  lastSyncedAt: null,
  lastCloudroomDefaultSyncAt: null,
};

export type SmartHarnessPrioritySlot = {
  id: "chatgpt" | "claude" | "antigravity" | "antigravity_opus" | "unlimited_free";
  providerId: string;
  labelEn: string;
  labelAr: string;
};

export const DEFAULT_SMART_HARNESS_PRIORITY_ORDER: readonly SmartHarnessPrioritySlot[] = [
  { id: "chatgpt", providerId: "codex", labelEn: "1. ChatGPT (Codex)", labelAr: "1. ChatGPT (Codex)" },
  { id: "claude", providerId: "claude-code", labelEn: "2. Claude (Claude Code)", labelAr: "2. Claude (Claude Code)" },
  { id: "antigravity", providerId: "acp-antigravity", labelEn: "3. Antigravity (Gemini)", labelAr: "3. Antigravity (Gemini)" },
  { id: "antigravity_opus", providerId: "acp-antigravity", labelEn: "4. Antigravity / Opus", labelAr: "4. Antigravity / Opus" },
  {
    id: "unlimited_free",
    providerId: "acp-opencode",
    labelEn: "5. Best Unlimited Free (0 Cloud Credits)",
    labelAr: "5. أقوى نموذج غير محدود مجاني (0 رصيد Cloudroom)",
  },
];

export type SmartHarnessPolicy = {
  enabled: boolean;
  autoUpgradeOnStruggle: boolean;
  autoDegradeSimpleTasks: boolean;
  autoRedeemSurplus: boolean;
  redeemHoursThreshold: number;
  redeemMinRemainingPct: number;
  conserveDaysThreshold: number;
  autoSwitchAccounts: boolean;
  safetyRefusalFallback: boolean;
  uncensoredEscalationEnabled: boolean;
  uncensoredAfterStandardRefusals: number;
  notifyOnUncensoredAndRedeem: boolean;
  allowCloudCreditsForStandardTasks: boolean;
  allowCloudCreditsForUncensored: boolean;
  syncCloudroomDefaultProvider: boolean;
  priorityOrder: string[];
};

export const DEFAULT_SMART_HARNESS_POLICY: SmartHarnessPolicy = {
  enabled: true,
  autoUpgradeOnStruggle: true,
  autoDegradeSimpleTasks: true,
  autoRedeemSurplus: true,
  redeemHoursThreshold: 36,
  redeemMinRemainingPct: 35,
  conserveDaysThreshold: 2,
  autoSwitchAccounts: true,
  safetyRefusalFallback: true,
  uncensoredEscalationEnabled: true,
  uncensoredAfterStandardRefusals: 2,
  notifyOnUncensoredAndRedeem: true,
  allowCloudCreditsForStandardTasks: false,
  allowCloudCreditsForUncensored: true,
  syncCloudroomDefaultProvider: true,
  priorityOrder: [],
};

const PRIORITY_SLOT_ALIASES: Record<string, string> = {
  chatgpt: "codex",
  claude: "claude-code",
  antigravity: "acp-antigravity:1p",
  antigravity_opus: "acp-antigravity:3p",
  unlimited_free: "acp-opencode",
  cloudroom_credits: "cloudroom-agent",
};

export function normalizePrioritySlotId(raw: string): string {
  const clean = raw.trim();
  return PRIORITY_SLOT_ALIASES[clean] ?? clean;
}

export function prioritySlotProviderId(slotId: string): string {
  const norm = normalizePrioritySlotId(slotId);
  const colon = norm.indexOf(":");
  return colon > 0 ? norm.slice(0, colon) : norm;
}

export function sanitizePriorityOrderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const norm = normalizePrioritySlotId(item).slice(0, 64);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 20) break;
  }
  return out;
}

export function formatPrioritySlotLabel(
  slotId: string,
  providerHealth: readonly ProviderHealthEntry[],
  ar: boolean,
): string {
  const norm = normalizePrioritySlotId(slotId);
  if (norm === "codex") return "ChatGPT (Codex)";
  if (norm === "claude-code") return "Claude (Claude Code)";
  if (norm === "acp-antigravity:1p") return "Antigravity (Gemini 1P)";
  if (norm === "acp-antigravity:3p") return "Antigravity / Opus (3P)";
  if (norm === "acp-opencode") {
    return ar ? "opencode (مجاني غير محدود)" : "opencode (Unlimited Free)";
  }
  if (norm === "cloudroom-agent") return "Cloudroom";
  if (norm === "uncensored") return "Uncensored";
  const pid = prioritySlotProviderId(norm);
  const found = providerHealth.find((p) => p.providerId === pid);
  return found?.displayName?.trim() || pid;
}

function expandProviderToPrioritySlots(providerId: string): string[] {
  if (providerId === "acp-antigravity") {
    return ["acp-antigravity:1p", "acp-antigravity:3p"];
  }
  return [providerId];
}

export function resolveDisplayPriorityOrder(
  policy: Pick<SmartHarnessPolicy, "priorityOrder" | "allowCloudCreditsForStandardTasks">,
  controller: Pick<
    UnifiedModelControllerState,
    "cloudroomConfigSynced" | "activeCloudroomProviderIds"
  > | null | undefined,
  providerHealth: readonly ProviderHealthEntry[],
): string[] {
  const healthMap = new Map(providerHealth.map((h) => [h.providerId, h]));
  const synced = Boolean(controller?.cloudroomConfigSynced);
  const activeSet = new Set(controller?.activeCloudroomProviderIds ?? []);

  const isAllowedInStandard = (slotId: string): boolean => {
    const pid = prioritySlotProviderId(slotId);
    if (pid === "uncensored") return false;
    if (pid === "cloudroom-agent" && !policy.allowCloudCreditsForStandardTasks) {
      return false;
    }
    const h = healthMap.get(pid);
    if (h?.ready === false) return false;
    if (pid === "cloudroom-agent" && policy.allowCloudCreditsForStandardTasks) {
      return true;
    }
    if (synced) {
      if (activeSet.size > 0) return activeSet.has(pid);
      return h ? h.enabledInCloudroom !== false : true;
    }
    return h ? h.enabledInCloudroom !== false : true;
  };

  const out: string[] = [];
  const seen = new Set<string>();
  const pushIfValid = (rawSlot: string) => {
    const slot = normalizePrioritySlotId(rawSlot);
    if (!slot || seen.has(slot) || !isAllowedInStandard(slot)) return;
    seen.add(slot);
    out.push(slot);
  };

  if (policy.priorityOrder.length > 0) {
    for (const raw of policy.priorityOrder) {
      const norm = normalizePrioritySlotId(raw);
      if (norm === "acp-antigravity") {
        pushIfValid("acp-antigravity:1p");
        pushIfValid("acp-antigravity:3p");
      } else {
        pushIfValid(norm);
      }
    }
    if (synced && (controller?.activeCloudroomProviderIds.length ?? 0) > 0) {
      for (const pid of controller!.activeCloudroomProviderIds) {
        if (pid === "uncensored") continue;
        if (pid === "cloudroom-agent" && !policy.allowCloudCreditsForStandardTasks) continue;
        for (const s of expandProviderToPrioritySlots(pid)) {
          if (s.startsWith("acp-antigravity:") && out.some((x) => x.startsWith("acp-antigravity:"))) {
            continue;
          }
          pushIfValid(s);
        }
      }
    }
  } else if (synced && (controller?.activeCloudroomProviderIds.length ?? 0) > 0) {
    for (const pid of controller!.activeCloudroomProviderIds) {
      if (pid === "uncensored") continue;
      if (pid === "cloudroom-agent" && !policy.allowCloudCreditsForStandardTasks) continue;
      for (const s of expandProviderToPrioritySlots(pid)) {
        pushIfValid(s);
      }
    }
  } else {
    for (const s of [
      "codex",
      "claude-code",
      "acp-antigravity:1p",
      "acp-antigravity:3p",
      "acp-opencode",
    ]) {
      pushIfValid(s);
    }
  }

  if (policy.allowCloudCreditsForStandardTasks && !seen.has("cloudroom-agent")) {
    const crHealth = healthMap.get("cloudroom-agent");
    if (crHealth?.ready !== false) {
      out.push("cloudroom-agent");
    }
  }
  return out;
}

export function sanitizeSmartHarnessPolicy(
  raw: unknown,
  base: SmartHarnessPolicy = DEFAULT_SMART_HARNESS_POLICY,
): SmartHarnessPolicy {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const clampNum = (v: unknown, min: number, max: number, fallback: number): number => {
    if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
    return Math.max(min, Math.min(max, Math.round(v)));
  };
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : base.enabled,
    autoUpgradeOnStruggle:
      typeof obj.autoUpgradeOnStruggle === "boolean"
        ? obj.autoUpgradeOnStruggle
        : base.autoUpgradeOnStruggle,
    autoDegradeSimpleTasks:
      typeof obj.autoDegradeSimpleTasks === "boolean"
        ? obj.autoDegradeSimpleTasks
        : base.autoDegradeSimpleTasks,
    autoRedeemSurplus:
      typeof obj.autoRedeemSurplus === "boolean"
        ? obj.autoRedeemSurplus
        : base.autoRedeemSurplus,
    redeemHoursThreshold: clampNum(
      obj.redeemHoursThreshold,
      4,
      168,
      base.redeemHoursThreshold,
    ),
    redeemMinRemainingPct: clampNum(
      obj.redeemMinRemainingPct,
      10,
      90,
      base.redeemMinRemainingPct,
    ),
    conserveDaysThreshold: clampNum(
      obj.conserveDaysThreshold,
      1,
      14,
      base.conserveDaysThreshold,
    ),
    autoSwitchAccounts:
      typeof obj.autoSwitchAccounts === "boolean"
        ? obj.autoSwitchAccounts
        : base.autoSwitchAccounts,
    safetyRefusalFallback:
      typeof obj.safetyRefusalFallback === "boolean"
        ? obj.safetyRefusalFallback
        : base.safetyRefusalFallback,
    uncensoredEscalationEnabled:
      typeof obj.uncensoredEscalationEnabled === "boolean"
        ? obj.uncensoredEscalationEnabled
        : base.uncensoredEscalationEnabled,
    uncensoredAfterStandardRefusals: clampNum(
      obj.uncensoredAfterStandardRefusals,
      1,
      3,
      base.uncensoredAfterStandardRefusals,
    ),
    notifyOnUncensoredAndRedeem:
      typeof obj.notifyOnUncensoredAndRedeem === "boolean"
        ? obj.notifyOnUncensoredAndRedeem
        : base.notifyOnUncensoredAndRedeem,
    allowCloudCreditsForStandardTasks:
      typeof obj.allowCloudCreditsForStandardTasks === "boolean"
        ? obj.allowCloudCreditsForStandardTasks
        : base.allowCloudCreditsForStandardTasks,
    allowCloudCreditsForUncensored:
      typeof obj.allowCloudCreditsForUncensored === "boolean"
        ? obj.allowCloudCreditsForUncensored
        : base.allowCloudCreditsForUncensored,
    syncCloudroomDefaultProvider:
      typeof obj.syncCloudroomDefaultProvider === "boolean"
        ? obj.syncCloudroomDefaultProvider
        : base.syncCloudroomDefaultProvider,
    priorityOrder:
      obj.priorityOrder !== undefined
        ? sanitizePriorityOrderList(obj.priorityOrder)
        : [...base.priorityOrder],
  };
}

export type AllProjectsGmDefaultConfig = {
  mode: AllProjectsGmMode;
  modelPool: ModelChoiceEntry[];
  poolStrategy: PoolStrategy;
  permissionMode: string | null;
};

export const DEFAULT_ALL_PROJECTS_GM_DEFAULT: AllProjectsGmDefaultConfig = {
  mode: "auto",
  modelPool: [],
  poolStrategy: "priority_fallback",
  permissionMode: null,
};

export function sanitizeAllProjectsGmDefault(
  raw: unknown,
  base: AllProjectsGmDefaultConfig = DEFAULT_ALL_PROJECTS_GM_DEFAULT,
): AllProjectsGmDefaultConfig {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mode: AllProjectsGmMode =
    obj.mode === "auto" || obj.mode === "inherit_exec" || obj.mode === "custom"
      ? obj.mode
      : base.mode;
  const poolStrategy: PoolStrategy =
    obj.poolStrategy === "priority_fallback" || obj.poolStrategy === "round_robin"
      ? obj.poolStrategy
      : base.poolStrategy;
  const modelPool = Array.isArray(obj.modelPool)
    ? obj.modelPool
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
        .map((e) => ({
          providerId: String(e.providerId ?? "").trim().slice(0, 80),
          model: String(e.model ?? "").trim().slice(0, 120),
          reasoningLevel: String(e.reasoningLevel ?? "high").trim().slice(0, 32) || "high",
          permissionMode:
            typeof e.permissionMode === "string" && e.permissionMode.trim()
              ? e.permissionMode.trim().slice(0, 64)
              : null,
        }))
        .filter((e) => e.providerId.length > 0 && e.model.length > 0)
        .slice(0, 8)
    : base.modelPool;
  const permissionMode =
    obj.permissionMode === null
      ? null
      : typeof obj.permissionMode === "string" && obj.permissionMode.trim()
        ? obj.permissionMode.trim().slice(0, 64)
        : base.permissionMode;
  return { mode, modelPool, poolStrategy, permissionMode };
}

export type ExecutiveBrief = {
  id: string;
  projectId: string | null;
  summary: string;
  highlights: string[];
  createdAt: number;
};

export type DesignOption = {
  id: string;
  title: string;
  concept: string;
  layout: string;
  palette: string[];
  uxStrengths: string;
  tradeoffs: string;
  tags: string[];
  recommended: boolean;
  previewPath?: string;
  previewSvg?: string;
};

export const PROJECT_REFERENCE_KINDS = [
  "image",
  "document",
  "file",
  "link",
  "note",
] as const;
export type ProjectReferenceKind = (typeof PROJECT_REFERENCE_KINDS)[number];

export type ProjectReferenceImage = {
  id: string;
  projectId: string;
  kind?: ProjectReferenceKind;
  label: string;
  filePath: string;
  mimeType: string;
  url?: string | null;
  noteText?: string;
  fileSize?: number;
  originalFilename?: string;
  createdAt: number;
};

export type ProjectReference = ProjectReferenceImage;

export type TastePreference = {
  id: string;
  projectId: string | null;
  trait: string;
  category: string;
  weight: number;
  evidence: string;
  updatedAt: number;
};

export type ModelChoiceEntry = {
  providerId: string;
  model: string;
  reasoningLevel: string;
  permissionMode?: string | null;
};

export type ProjectSeatOverride = {
  projectId: string;
  seatId: string;
  modelMode: ProjectSeatMode;
  modelPool: ModelChoiceEntry[];
  poolStrategy: PoolStrategy;
  permissionMode: string | null;
  updatedAt: number;
};

export type PublishedSiteInfo = {
  url: string;
  slug: string;
  isPublic: boolean;
  publishedAt: number;
};

export const STAGE_LABELS_EN: Record<TaskStage, string> = {
  backlog: "Backlog",
  doing: "Doing",
  blocked: "Blocked",
  review: "Review",
  done: "Done",
};

export const STAGE_LABELS_AR: Record<TaskStage, string> = {
  backlog: "قائمة الانتظار",
  doing: "قيد التنفيذ",
  blocked: "متوقفة",
  review: "بانتظار الاعتماد",
  done: "معتمدة",
};

export const SUBTASK_STATUS_LABELS_EN: Record<SubtaskStatus, string> = {
  todo: "To do",
  doing: "Running",
  blocked: "Blocked",
  review: "Review",
  done: "Done",
};

export const SUBTASK_STATUS_LABELS_AR: Record<SubtaskStatus, string> = {
  todo: "مخطط",
  doing: "قيد التنفيذ",
  blocked: "متوقف",
  review: "مراجعة",
  done: "مكتمل",
};

export const OWNER_LABELS_EN: Record<OwnerKind, string> = {
  agent: "Agent",
  human: "Human",
};

export const OWNER_LABELS_AR: Record<OwnerKind, string> = {
  agent: "وكيل",
  human: "بشري",
};

export type ProjectProfile = {
  projectId: string;
  name: string;
  kind: "standard" | "personal";
  gitRemoteUrl: string | null;
  sourcePath: string | null;
  ultimateGoal: string;
  status: ProjectStatus;
  defaultPipelineTemplateId: string;
  autoAdvancePipeline: boolean;
  gmMode: ProjectGmMode;
  gmProviderId: string | null;
  gmModel: string | null;
  gmReasoningLevel: string | null;
  gmPermissionMode: string | null;
  gmModelPool?: ModelChoiceEntry[];
  gmPoolStrategy?: PoolStrategy;
  gmThreadId: string | null;
  autopilotEnabled: boolean;
  useSwarmByDefault: boolean;
  designAutopilot: boolean;
  hasDesignReference: boolean;
  intakeStatus: IntakeStatus;
  autonomyMode: AutonomyMode;
  autoApproveMaxRisk: AutoApproveRiskCap;
  maxConcurrentSwarms: number;
  maxAutoRevisions: number;
  pausedByOwner: boolean;
  autoPublishSiteOnMilestone: boolean;
  projectGmOpsThreadId: string | null;
  autoResearchBeforeHuman: boolean;
  verifyCommands?: string[];
  mergePolicy?: MergePolicy;
  bestOfTwoEnabled?: boolean;
  autoCompactPct?: number;
  capabilityPolicy?: ExecutionCapabilityPolicy;
  budgetPolicy?: ProjectBudgetPolicy;
  scheduledQaIntervalHours?: number;
  lastScheduledQaAt?: number | null;
  pinned?: boolean;
  pinOrder?: number | null;
  lastActivityAt?: number;
  hidden?: boolean;
  updatedAt: number;
};

export type MilestoneItem = {
  id: string;
  projectId: string;
  title: string;
  description: string;
  orderIndex: number;
  targetDate: string | null;
  status: MilestoneStatus;
  createdAt: number;
  updatedAt: number;
};

export const SEAT_SCOPES = ["global", "project"] as const;
export type SeatScope = (typeof SEAT_SCOPES)[number];

export const SEAT_LIFECYCLE_STATUSES = ["active", "retired"] as const;
export type SeatLifecycleStatus = (typeof SEAT_LIFECYCLE_STATUSES)[number];

export const SEAT_HIRERS = ["system", "owner", "gm", "executive_gm"] as const;
export type SeatHirer = (typeof SEAT_HIRERS)[number];

export const MAX_ACTIVE_PROJECT_SEATS = 12;

export type AgentSeat = {
  id: string;
  name: string;
  role: string;
  specialty: string;
  color: string;
  avatarKind: AvatarKind;
  hat: HatKind;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  permissionMode: string | null;
  modelMode: ModelMode;
  modelPool: ModelChoiceEntry[];
  poolStrategy: PoolStrategy;
  scope: SeatScope;
  projectId: string | null;
  lifecycleStatus: SeatLifecycleStatus;
  hiredBy: SeatHirer;
  hireReason: string;
  retireReason: string;
  autoRetireWhenIdle: boolean;
  retiredAt: number | null;
  isGm: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
};

export function isSeatActive(seat: Pick<AgentSeat, "archived" | "lifecycleStatus">): boolean {
  return !seat.archived && seat.lifecycleStatus !== "retired";
}

export function isSeatGlobal(
  seat: Pick<AgentSeat, "isGm" | "scope" | "projectId">,
): boolean {
  return seat.isGm || seat.scope !== "project" || !seat.projectId;
}

export function isSeatVisibleInProject(
  seat: Pick<AgentSeat, "isGm" | "scope" | "projectId" | "archived" | "lifecycleStatus">,
  projectId: string | null,
): boolean {
  if (!isSeatActive(seat)) return false;
  if (!projectId) return true;
  if (isSeatGlobal(seat)) return true;
  return seat.projectId === projectId;
}

export type PipelineStep = {
  index: number;
  name: string;
  roleHint: string;
  seatId: string | null;
  promptTemplate: string;
  gate: "auto" | "owner";
};

export type PipelineTemplate = {
  id: string;
  name: string;
  description: string;
  steps: PipelineStep[];
};

export type TaskItem = {
  id: string;
  projectId: string;
  milestoneId: string | null;
  title: string;
  targetOutcome: string;
  description: string;
  assignedSeatId: string | null;
  ownerKind: OwnerKind;
  stage: TaskStage;
  priority: number;
  progressPct: number;
  pipelineTemplateId: string;
  currentStepIndex: number;
  activeThreadId: string | null;
  environmentId: string | null;
  branchName: string | null;
  threadVisibility: ThreadVisibility;
  useSwarm: boolean;
  swarmMaxAgents: number;
  riskLevel: RiskLevel;
  approvalSource: ApprovalSource;
  reviewLane: ReviewLane;
  approvedBySeatId: string | null;
  approvalAuditNote: string;
  reviewLaneEnteredAt: number | null;
  autoRevisionCount: number;
  criticVerdict: CriticVerdict;
  criticSummary: string;
  lastHeartbeatAt: number | null;
  lastError: string | null;
  blockedKind: BlockedKind;
  blockedReason: string;
  humanOnlyReason: HumanOnlyReason | null;
  humanOnlyJustification: string;
  dependsOn?: string[];
  ownedPaths?: string[];
  handoffPackets?: HandoffPacket[];
  lastExecutionReceipt?: ExecutionReceipt | null;
  mergeStatus?: MergeQueueStatus | "none";
  tournamentState?: TaskTournamentState | null;
  createdAt: number;
  updatedAt: number;
};

export type SubtaskItem = {
  id: string;
  taskId: string;
  title: string;
  ownerKind: OwnerKind;
  assignedSeatId: string | null;
  status: SubtaskStatus;
  progressPct: number;
  evidenceSummary: string;
  humanOnlyReason: HumanOnlyReason | null;
  humanOnlyJustification: string;
  orderIndex: number;
  createdAt: number;
  updatedAt: number;
};

export type EvidenceItem = {
  id: string;
  taskId: string;
  subtaskId: string | null;
  authorSeatId: string | null;
  kind: EvidenceKind;
  summary: string;
  details: string;
  attachments: EvidenceAttachment[];
  highlights: string[];
  caveats: string[];
  createdAt: number;
};

export type DecisionCard = {
  id: string;
  projectId: string | null;
  taskId: string | null;
  prompt: string;
  choices: string[];
  recommendedChoices: string[];
  recommendation: string;
  selectionMode: SelectionMode;
  allowManual: boolean;
  category: DecisionCategory;
  blocking: boolean;
  designOptions: DesignOption[];
  appliedChoice: string | null;
  selectedChoices: string[];
  manualAnswer: string | null;
  status: DecisionStatus;
  answer: string | null;
  uiSpec?: InteractionUiSpec | null;
  responsePayload?: InteractionResponsePayload | null;
  createdAt: number;
  answeredAt: number | null;
};

export type ActivityEntry = {
  id: string;
  projectId: string | null;
  taskId: string | null;
  actorSeatId: string | null;
  kind: string;
  summary: string;
  createdAt: number;
};

export type AgentSeatThread = {
  seatId: string;
  projectId: string | null;
  threadId: string;
  updatedAt: number;
};

export type ProjectMemorySourceThread = {
  threadId: string;
  title: string;
  updatedAt: number;
  messageCount: number;
  archived: boolean;
  snippet: string;
};

export type ProjectMemory = {
  projectId: string;
  achievedWork: string[];
  architectureNotes: string[];
  userPreferences: string[];
  doNotBreak: string[];
  pinnedOwnerRules: string;
  sourceThreads: ProjectMemorySourceThread[];
  gitHeadSha: string | null;
  gitBranch: string | null;
  checkpointRef: string | null;
  checkpointSha: string | null;
  checkpointCreatedAt: number | null;
  sourceFingerprint: string;
  syncedAt: number;
  usedAi: boolean;
};

export type ExecutiveFollowUpCategory =
  | "urgent"
  | "progress"
  | "inactive"
  | "vision"
  | "custom";

export type ExecutiveCustomFollowUp = {
  id: string;
  title: string;
  prompt: string;
  category: Exclude<ExecutiveFollowUpCategory, "urgent">;
  pinned: boolean;
  createdAt: number;
};

export type BoardSnapshot = {
  schemaVersion: 2;
  locale: BoardLocale;
  gmThreadId: string | null;
  executiveOpsThreadId?: string | null;
  executiveCustomFollowUps?: ExecutiveCustomFollowUp[];
  gmToolsUpgradePending?: boolean;
  focusedProjectId: string | null;
  publishedSite: PublishedSiteInfo | null;
  projects: ProjectProfile[];
  milestones: MilestoneItem[];
  seats: AgentSeat[];
  seatThreads?: AgentSeatThread[];
  agentMessages?: AgentMessageItem[];
  projectSeatOverrides: ProjectSeatOverride[];
  pipelines: PipelineTemplate[];
  tasks: TaskItem[];
  subtasks: SubtaskItem[];
  evidence: EvidenceItem[];
  decisions: DecisionCard[];
  projectReferenceImages: ProjectReferenceImage[];
  projectMemories?: ProjectMemory[];
  mergeQueue?: MergeQueueItem[];
  projectLessons?: ProjectLesson[];
  orchestrationScorecard?: OrchestrationScorecard;
  capabilities?: CapabilityInventory | null;
  pendingInteractions?: PendingInteractionSummary[];
  takeoverSessions?: TakeoverSession[];
  phonePushSettings?: PhonePushSettings;
  overnightMission?: OvernightMissionState | null;
  morningHandover?: MorningHandoverReport | null;
  costSummary?: CostSummary;
  costSummaryByProject?: Record<string, CostSummary>;
  tasteProfile: TastePreference[];
  providerHealth: ProviderHealthEntry[];
  smartHarnessPolicy?: SmartHarnessPolicy;
  smartHarnessStats?: SmartHarnessStats;
  unifiedModelController?: UnifiedModelControllerState;
  allProjectsGmDefault?: AllProjectsGmDefaultConfig;
  providerTelemetryUpdatedAt?: number | null;
  executiveBriefs: ExecutiveBrief[];
  escalations: EscalationItem[];
  lastWatchdogRunAt: number | null;
  activity: ActivityEntry[];
  updatedAt: number;
};

export const DEFAULT_AGENT_SEATS: readonly Omit<
  AgentSeat,
  "createdAt" | "updatedAt"
>[] = [
  {
    id: "seat_gm",
    name: "Executive GM",
    role: "General Manager",
    specialty:
      "Coordinates all projects from one thread, breaks ultimate goals into tasks, dispatches agents, and escalates real decisions to the owner.",
    color: "#6448a8",
    avatarKind: "orb",
    hat: "crown",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: true,
    archived: false,
  },
  {
    id: "seat_architect",
    name: "Architect",
    role: "Plan & System Design",
    specialty:
      "Produces minimal, concrete plans, identifies risks, and splits tasks into testable subtasks.",
    color: "#4d88f7",
    avatarKind: "cube",
    hat: "visor",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
  },
  {
    id: "seat_builder",
    name: "Builder",
    role: "Implementation Engineer",
    specialty:
      "Implements scoped changes cleanly in isolated git worktrees without touching unrelated code.",
    color: "#10a37f",
    avatarKind: "capsule",
    hat: "hardhat",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
  },
  {
    id: "seat_qa",
    name: "QA Verifier",
    role: "Tests & Evidence",
    specialty:
      "Runs builds, tests, and checks; collects factual evidence and reports blockers honestly.",
    color: "#d97757",
    avatarKind: "visor",
    hat: "headset",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
  },
  {
    id: "seat_reviewer",
    name: "Reviewer",
    role: "Code & Quality Reviewer",
    specialty:
      "Audits diffs for correctness, regressions, security boundaries, and maintainability before owner approval.",
    color: "#a78bfa",
    avatarKind: "cube",
    hat: "cap",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
  },
  {
    id: "seat_researcher",
    name: "Researcher",
    role: "Discovery & Specs",
    specialty:
      "Reads docs and repositories, summarizes findings concisely, and maps dependencies accurately.",
    color: "#38bdf8",
    avatarKind: "orb",
    hat: "none",
    providerId: null,
    model: null,
    reasoningLevel: null,
    permissionMode: null,
    modelMode: "auto",
    modelPool: [],
    poolStrategy: "priority_fallback",
    scope: "global",
    projectId: null,
    lifecycleStatus: "active",
    hiredBy: "system",
    hireReason: "",
    retireReason: "",
    autoRetireWhenIdle: false,
    retiredAt: null,
    isGm: false,
    archived: false,
  },
];

export const DEFAULT_PIPELINE_TEMPLATES: readonly PipelineTemplate[] = [
  {
    id: "pipe_standard",
    name: "Standard (Plan -> Implement -> Verify -> Owner Review)",
    description:
      "Four-step pipeline reusing one isolated worktree with an owner approval gate.",
    steps: [
      {
        index: 0,
        name: "Plan",
        roleHint: "Architect",
        seatId: "seat_architect",
        promptTemplate:
          "Inspect the workspace for this task, write a concise plan, and register concrete subtasks via hq_worker_subtask_done or hq_worker_progress.",
        gate: "auto",
      },
      {
        index: 1,
        name: "Implement",
        roleHint: "Builder",
        seatId: "seat_builder",
        promptTemplate:
          "Implement the scoped task changes cleanly on this branch/worktree. Update progress via hq_worker_progress.",
        gate: "auto",
      },
      {
        index: 2,
        name: "Verify",
        roleHint: "QA Verifier",
        seatId: "seat_qa",
        promptTemplate:
          "Run relevant tests and checks, verify behavior, and submit factual evidence via hq_worker_submit_evidence.",
        gate: "auto",
      },
      {
        index: 3,
        name: "Owner Review",
        roleHint: "Owner",
        seatId: null,
        promptTemplate:
          "Await owner inspection of written evidence and live git diff before marking done.",
        gate: "owner",
      },
    ],
  },
  {
    id: "pipe_quick",
    name: "Quick (Implement -> Owner Review)",
    description: "Short two-step pipeline for focused changes with mandatory owner review.",
    steps: [
      {
        index: 0,
        name: "Implement",
        roleHint: "Builder",
        seatId: "seat_builder",
        promptTemplate:
          "Complete the focused task, verify your changes, and submit factual evidence via hq_worker_submit_evidence.",
        gate: "auto",
      },
      {
        index: 1,
        name: "Owner Review",
        roleHint: "Owner",
        seatId: null,
        promptTemplate:
          "Await owner approval before counting this task toward project progress.",
        gate: "owner",
      },
    ],
  },
];

export function emptyBoardSnapshot(now = Date.now()): BoardSnapshot {
  return {
    schemaVersion: 2,
    locale: "ar",
    gmThreadId: null,
    executiveOpsThreadId: null,
    executiveCustomFollowUps: [],
    gmToolsUpgradePending: false,
    focusedProjectId: null,
    publishedSite: null,
    projects: [],
    milestones: [],
    seats: DEFAULT_AGENT_SEATS.map((s) => ({
      ...s,
      createdAt: now,
      updatedAt: now,
    })),
    seatThreads: [],
    agentMessages: [],
    projectSeatOverrides: [],
    pipelines: DEFAULT_PIPELINE_TEMPLATES.map((p) => ({
      ...p,
      steps: p.steps.map((st) => ({ ...st })),
    })),
    tasks: [],
    subtasks: [],
    evidence: [],
    decisions: [],
    projectReferenceImages: [],
    projectMemories: [],
    mergeQueue: [],
    projectLessons: [],
    capabilities: null,
    pendingInteractions: [],
    takeoverSessions: [],
    phonePushSettings: { ...DEFAULT_PHONE_PUSH_SETTINGS },
    overnightMission: null,
    morningHandover: null,
    costSummary: {
      todayTokens: 0,
      totalTokens: 0,
      estimatedCredits: 0,
      dailyLimit: null,
      budgetUsedPct: null,
      byModel: [],
    },
    tasteProfile: [],
    providerHealth: [],
    unifiedModelController: {
      ...DEFAULT_UNIFIED_MODEL_CONTROLLER_STATE,
      activeCloudroomProviderIds: [],
      hiddenCloudroomProviderIds: [],
    },
    executiveBriefs: [],
    escalations: [],
    lastWatchdogRunAt: null,
    activity: [],
    updatedAt: now,
  };
}

export function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function nextSubtaskStatus(current: SubtaskStatus): SubtaskStatus {
  const order: SubtaskStatus[] = ["todo", "doing", "review", "done"];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length] ?? "todo";
}

function subtaskEffectiveProgress(subtask: Pick<SubtaskItem, "status" | "progressPct">): number {
  if (subtask.status === "done") return 100;
  if (subtask.status === "review") return 90;
  if (subtask.status === "todo") return 0;
  return Math.max(0, Math.min(95, Math.round(subtask.progressPct)));
}

export function computeTaskProgress(
  task: Pick<TaskItem, "stage" | "progressPct">,
  subtasks: readonly Pick<SubtaskItem, "status" | "progressPct">[],
): { verifiedPct: number; activePct: number } {
  if (task.stage === "done") {
    return { verifiedPct: 100, activePct: 100 };
  }
  let raw = Math.max(0, Math.min(95, Math.round(task.progressPct)));
  if (subtasks.length > 0) {
    const sum = subtasks.reduce((acc, s) => acc + subtaskEffectiveProgress(s), 0);
    raw = Math.min(95, Math.round(sum / subtasks.length));
  }
  if (task.stage === "review") {
    raw = Math.min(95, Math.max(raw, Math.round(task.progressPct), 90));
  }
  return { verifiedPct: 0, activePct: Math.min(95, raw) };
}

export type ProgressRollup = {
  totalTasks: number;
  doneTasks: number;
  reviewTasks: number;
  ownerReviewTasks: number;
  gmReviewTasks: number;
  blockedTasks: number;
  doingTasks: number;
  backlogTasks: number;
  verifiedPct: number;
  activePct: number;
};

function computeRollupForTasks(
  subset: readonly TaskItem[],
  allSubtasks: readonly SubtaskItem[],
): ProgressRollup {
  const totalTasks = subset.length;
  if (totalTasks === 0) {
    return {
      totalTasks: 0,
      doneTasks: 0,
      reviewTasks: 0,
      ownerReviewTasks: 0,
      gmReviewTasks: 0,
      blockedTasks: 0,
      doingTasks: 0,
      backlogTasks: 0,
      verifiedPct: 0,
      activePct: 0,
    };
  }
  let doneTasks = 0;
  let reviewTasks = 0;
  let ownerReviewTasks = 0;
  let gmReviewTasks = 0;
  let blockedTasks = 0;
  let doingTasks = 0;
  let backlogTasks = 0;
  let activeSum = 0;

  for (const task of subset) {
    if (task.stage === "done") doneTasks += 1;
    else if (task.stage === "review") {
      reviewTasks += 1;
      if (task.reviewLane === "owner") ownerReviewTasks += 1;
      else gmReviewTasks += 1;
    } else if (task.stage === "blocked") blockedTasks += 1;
    else if (task.stage === "doing") doingTasks += 1;
    else backlogTasks += 1;

    const subs = allSubtasks.filter((s) => s.taskId === task.id);
    activeSum += computeTaskProgress(task, subs).activePct;
  }

  return {
    totalTasks,
    doneTasks,
    reviewTasks,
    ownerReviewTasks,
    gmReviewTasks,
    blockedTasks,
    doingTasks,
    backlogTasks,
    verifiedPct: Math.round((doneTasks / totalTasks) * 100),
    activePct: Math.round(activeSum / totalTasks),
  };
}

export function computeMilestoneProgress(
  milestoneId: string,
  tasks: readonly TaskItem[],
  subtasks: readonly SubtaskItem[],
): ProgressRollup {
  return computeRollupForTasks(
    tasks.filter((t) => t.milestoneId === milestoneId),
    subtasks,
  );
}

export function computeProjectProgress(
  projectId: string,
  tasks: readonly TaskItem[],
  subtasks: readonly SubtaskItem[],
): ProgressRollup {
  return computeRollupForTasks(
    tasks.filter((t) => t.projectId === projectId),
    subtasks,
  );
}

export type ThreadRuntimeHint = {
  id: string;
  status?: string | null;
  hasPendingInteraction?: boolean;
};

export type SeatLiveState = {
  status: SeatLiveStatus;
  activeTask: TaskItem | null;
  progressPct: number;
  openTasksCount: number;
};

export function computeSeatLiveState(
  seat: Pick<AgentSeat, "id" | "isGm">,
  tasks: readonly TaskItem[],
  subtasks: readonly SubtaskItem[],
  threadsById: ReadonlyMap<string, ThreadRuntimeHint>,
): SeatLiveState {
  const assignedOpen = tasks.filter(
    (t) => t.assignedSeatId === seat.id && t.stage !== "done",
  );
  const priorityOrder: TaskStage[] = ["blocked", "doing", "review", "backlog"];

  for (const task of assignedOpen) {
    if (task.activeThreadId) {
      const th = threadsById.get(task.activeThreadId);
      if (th?.hasPendingInteraction) {
        return {
          status: "WAITING_INPUT",
          activeTask: task,
          progressPct: computeTaskProgress(
            task,
            subtasks.filter((s) => s.taskId === task.id),
          ).activePct,
          openTasksCount: assignedOpen.length,
        };
      }
    }
  }

  let primary: TaskItem | null = null;
  for (const stage of priorityOrder) {
    const match = assignedOpen.find((t) => t.stage === stage);
    if (match) {
      primary = match;
      break;
    }
  }

  if (!primary) {
    return {
      status: "IDLE",
      activeTask: null,
      progressPct: 0,
      openTasksCount: 0,
    };
  }

  const pct = computeTaskProgress(
    primary,
    subtasks.filter((s) => s.taskId === primary.id),
  ).activePct;

  let status: SeatLiveStatus = "THINKING";
  if (primary.stage === "blocked") {
    status = "BLOCKED";
  } else if (primary.stage === "review") {
    status = "REVIEW";
  } else if (primary.stage === "doing") {
    const thread = primary.activeThreadId
      ? threadsById.get(primary.activeThreadId)
      : undefined;
    status =
      thread && (thread.status === "active" || thread.status === "starting")
        ? "WORKING"
        : "WORKING";
  }

  return {
    status,
    activeTask: primary,
    progressPct: pct,
    openTasksCount: assignedOpen.length,
  };
}

const RTL_STRONG_CHAR_RE = /[\u0590-\u065F\u066E-\u06EF\u06FA-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/;
const LTR_STRONG_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u052F]/;
const LEADING_TASK_CODE_RE = /^(?:[A-Z]{1,3}\d+(?:\.\d+)*)\s*[·•—–:\-]\s*/;

/**
 * Detects paragraph/input direction from the FIRST strong directional word/character,
 * skipping leading whitespace, BOM, Markdown markers, checkboxes, list numbers, emojis,
 * punctuation, Arabic-Indic digits, and short task-code prefixes such as `A3.2 · `.
 */
export function detectFirstWordDir(
  text: string,
  fallback: "rtl" | "ltr" = "rtl",
): "rtl" | "ltr" {
  if (!text) return fallback;
  let s = text.replace(/^\uFEFF+/, "").trimStart();
  // Strip repeated Markdown block markers, emphasis wrappers, list bullets/numbers, quotes, and checkboxes.
  for (let i = 0; i < 8; i += 1) {
    const next = s
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+•]\s+|\d+[.)]\s+|\[[ xX]\]\s*|(?:\*\*|__|~~)+|["'`*_~«»“”‘’(\[]+)/, "")
      .trimStart();
    if (next === s) break;
    s = next;
  }
  s = s.replace(LEADING_TASK_CODE_RE, "").trimStart();
  for (const ch of s) {
    if (RTL_STRONG_CHAR_RE.test(ch)) return "rtl";
    if (LTR_STRONG_CHAR_RE.test(ch)) return "ltr";
  }
  return fallback;
}

export function resolveTextDir(
  text: string,
  locale: BoardLocale,
): "rtl" | "ltr" {
  return detectFirstWordDir(text, locale === "ar" ? "rtl" : "ltr");
}

function readActivityTs(
  project: ProjectProfile,
  activityByProjectId?: ReadonlyMap<string, number> | Record<string, number>,
): number {
  const mapVal = !activityByProjectId
    ? 0
    : typeof (activityByProjectId as ReadonlyMap<string, number>).get === "function"
      ? (activityByProjectId as ReadonlyMap<string, number>).get(project.projectId) ?? 0
      : (activityByProjectId as Record<string, number>)[project.projectId] ?? 0;
  return Math.max(project.lastActivityAt ?? 0, project.updatedAt ?? 0, mapVal);
}

/**
 * Sorts projects with Pinned rows first (by ascending `pinOrder`), followed by
 * Unpinned rows ordered by newest activity timestamp descending (like chat lists).
 */
export function sortProjectsByPinAndActivity(
  projects: readonly ProjectProfile[],
  activityByProjectId?: ReadonlyMap<string, number> | Record<string, number>,
): ProjectProfile[] {
  return [...projects].sort((a, b) => {
    const ap = Boolean(a.pinned);
    const bp = Boolean(b.pinned);
    if (ap !== bp) return ap ? -1 : 1;
    if (ap && bp) {
      const ao = typeof a.pinOrder === "number" ? a.pinOrder : Number.MAX_SAFE_INTEGER;
      const bo = typeof b.pinOrder === "number" ? b.pinOrder : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
    }
    const ta = readActivityTs(a, activityByProjectId);
    const tb = readActivityTs(b, activityByProjectId);
    if (ta !== tb) return tb - ta;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

/**
 * Compact relative timestamp formatted strictly with Western numerals 0-9.
 */
export function formatCompactRelativeActivity(
  ts: number,
  locale: BoardLocale,
  now = Date.now(),
): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return locale === "ar" ? "الآن" : "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return locale === "ar" ? `${mins}د` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === "ar" ? `${hours}س` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return locale === "ar" ? `${days}ي` : `${days}d`;
  const months = Math.floor(days / 30);
  return locale === "ar" ? `${months}ش` : `${months}mo`;
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function isRiskWithinAutoCap(
  risk: RiskLevel,
  cap: AutoApproveRiskCap,
): boolean {
  if (cap === "none") return false;
  if (cap === "low") return risk === "low";
  return risk === "low" || risk === "medium";
}

export function rankDesignOptionsByTaste(
  options: readonly DesignOption[],
  tasteProfile: readonly TastePreference[],
  projectId: string | null,
): {
  ranked: Array<{ option: DesignOption; score: number; matchedTraits: string[] }>;
  bestOption: DesignOption | null;
  matchedTraits: string[];
} {
  const scored = options.map((option) => {
    let score = 0;
    const matchedTraits: string[] = [];
    const tagSet = new Set(option.tags.map((t) => t.toLowerCase().trim()));
    for (const pref of tasteProfile) {
      const trait = pref.trait.toLowerCase().trim();
      if (!trait || !tagSet.has(trait)) continue;
      const mult =
        pref.projectId && projectId && pref.projectId === projectId
          ? 2
          : pref.projectId === null
            ? 1
            : 0;
      if (mult === 0) continue;
      score += pref.weight * mult;
      if (pref.weight > 0) matchedTraits.push(pref.trait);
    }
    return { option, score, matchedTraits };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Number(b.option.recommended) - Number(a.option.recommended);
  });

  const top = scored[0] ?? null;
  const fallbackRec = options.find((o) => o.recommended) ?? options[0] ?? null;
  const bestOption = top && top.score > 0 ? top.option : fallbackRec;

  return {
    ranked: scored,
    bestOption,
    matchedTraits: top && top.score > 0 ? top.matchedTraits : [],
  };
}

/* ── Orchestration v2.0 Pure DAG, File-Lock & Scorecard Helpers ──────────── */

export function normalizeOwnedPath(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function ownedPathPrefix(normalized: string): string {
  const globIdx = normalized.search(/[*?[\]]/);
  if (globIdx === -1) return normalized;
  return normalized.slice(0, globIdx).replace(/\/+$/, "");
}

function pathCovers(patternOrPath: string, target: string): boolean {
  const p = normalizeOwnedPath(patternOrPath);
  const t = normalizeOwnedPath(target);
  if (!p || !t) return false;
  if (p === t) return true;
  if (p === "*" || p === "**" || p === ".") return true;
  const pHasGlob = /[*?[\]]/.test(p);
  const tHasGlob = /[*?[\]]/.test(t);
  const pp = ownedPathPrefix(p);
  const tp = ownedPathPrefix(t);
  if (!pp || !tp) return true;
  if (pp === tp) return true;
  if (pHasGlob && (t === pp || t.startsWith(`${pp}/`))) return true;
  if (tHasGlob && (p === tp || p.startsWith(`${tp}/`))) return true;
  if (!pHasGlob && !tHasGlob) {
    return t.startsWith(`${p}/`) || p.startsWith(`${t}/`);
  }
  return tp.startsWith(`${pp}/`) || pp.startsWith(`${tp}/`);
}

export function doOwnedPathsOverlap(
  pathsA: readonly string[],
  pathsB: readonly string[],
): boolean {
  if (pathsA.length === 0 || pathsB.length === 0) return false;
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (pathCovers(a, b)) return true;
    }
  }
  return false;
}

/**
 * Returns the cycle path if adding edges `fromTaskId -> candidateDepIds` introduces
 * a dependency cycle, or `null` if the graph remains acyclic.
 */
export function detectDependencyCycle(
  existingEdges: ReadonlyMap<string, readonly string[]>,
  fromTaskId: string,
  candidateDepIds: readonly string[],
): string[] | null {
  for (const depId of candidateDepIds) {
    if (depId === fromTaskId) return [fromTaskId, fromTaskId];
  }
  const visited = new Set<string>();
  const stack: string[] = [];

  const dfs = (nodeId: string): string[] | null => {
    if (nodeId === fromTaskId) return [...stack, fromTaskId];
    if (visited.has(nodeId)) return null;
    visited.add(nodeId);
    stack.push(nodeId);
    const deps = existingEdges.get(nodeId) ?? [];
    for (const next of deps) {
      const cycle = dfs(next);
      if (cycle) return cycle;
    }
    stack.pop();
    return null;
  };

  for (const depId of candidateDepIds) {
    const cycle = dfs(depId);
    if (cycle) return [fromTaskId, ...cycle];
  }
  return null;
}

export function getUnmetDependencies(
  task: Pick<TaskItem, "dependsOn">,
  taskById: ReadonlyMap<string, Pick<TaskItem, "id" | "stage">>,
): string[] {
  const deps = task.dependsOn ?? [];
  if (deps.length === 0) return [];
  const unmet: string[] = [];
  for (const depId of deps) {
    const depTask = taskById.get(depId);
    if (depTask && depTask.stage !== "done") {
      unmet.push(depId);
    }
  }
  return unmet;
}

export function isTaskWaitingOnDependencies(
  task: Pick<TaskItem, "stage" | "dependsOn">,
  allTasks: readonly Pick<TaskItem, "id" | "stage">[],
): boolean {
  if (task.stage !== "backlog") return false;
  const deps = task.dependsOn ?? [];
  if (deps.length === 0) return false;
  const map = new Map<string, Pick<TaskItem, "id" | "stage">>();
  for (const t of allTasks) map.set(t.id, t);
  return getUnmetDependencies(task, map).length > 0;
}

export type DagLayerResult = {
  layers: TaskItem[][];
  criticalPathIds: Set<string>;
  edges: Array<{ from: string; to: string; satisfied: boolean }>;
};

export function computeDagLayers(tasks: readonly TaskItem[]): DagLayerResult {
  const byId = new Map<string, TaskItem>();
  for (const t of tasks) byId.set(t.id, t);

  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  const edges: Array<{ from: string; to: string; satisfied: boolean }> = [];

  for (const t of tasks) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
  }

  for (const t of tasks) {
    const deps = (t.dependsOn ?? []).filter((d) => byId.has(d) && d !== t.id);
    const uniqueDeps = [...new Set(deps)];
    inDegree.set(t.id, uniqueDeps.length);
    for (const depId of uniqueDeps) {
      children.get(depId)!.push(t.id);
      edges.push({
        from: depId,
        to: t.id,
        satisfied: byId.get(depId)!.stage === "done",
      });
    }
  }

  const layers: TaskItem[][] = [];
  const depth = new Map<string, number>();
  const parentOnLongest = new Map<string, string | null>();
  const placed = new Set<string>();

  let current = tasks
    .filter((t) => (inDegree.get(t.id) ?? 0) === 0)
    .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

  for (const t of current) {
    depth.set(t.id, 1);
    parentOnLongest.set(t.id, null);
  }

  while (current.length > 0) {
    layers.push(current);
    for (const t of current) placed.add(t.id);
    const nextIds = new Set<string>();
    for (const t of current) {
      const dHere = depth.get(t.id) ?? 1;
      for (const chId of children.get(t.id) ?? []) {
        const nextDeg = (inDegree.get(chId) ?? 1) - 1;
        inDegree.set(chId, nextDeg);
        if (dHere + 1 > (depth.get(chId) ?? 0)) {
          depth.set(chId, dHere + 1);
          parentOnLongest.set(chId, t.id);
        }
        if (nextDeg === 0 && !placed.has(chId)) {
          nextIds.add(chId);
        }
      }
    }
    current = [...nextIds]
      .map((id) => byId.get(id)!)
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
  }

  const remaining = tasks.filter((t) => !placed.has(t.id));
  if (remaining.length > 0) {
    layers.push(remaining);
    for (const t of remaining) {
      if (!depth.has(t.id)) depth.set(t.id, layers.length);
    }
  }

  const criticalPathIds = new Set<string>();
  let endNode: string | null = null;
  let bestDepth = 0;
  for (const t of tasks) {
    const d = depth.get(t.id) ?? 0;
    if (d > bestDepth) {
      bestDepth = d;
      endNode = t.id;
    }
  }
  while (endNode) {
    criticalPathIds.add(endNode);
    endNode = parentOnLongest.get(endNode) ?? null;
  }

  return { layers, criticalPathIds, edges };
}

export function computeOrchestrationScorecard(
  snapshot: Pick<BoardSnapshot, "tasks" | "activity" | "mergeQueue" | "projectLessons">,
  projectId?: string | null,
  modelStats: ModelOutcomeStat[] = [],
): OrchestrationScorecard {
  const tasks = projectId
    ? snapshot.tasks.filter((t) => t.projectId === projectId)
    : snapshot.tasks;
  const activity = projectId
    ? snapshot.activity.filter((a) => a.projectId === projectId)
    : snapshot.activity;
  const merges = (snapshot.mergeQueue ?? []).filter(
    (m) => !projectId || m.projectId === projectId,
  );
  const lessons = (snapshot.projectLessons ?? []).filter(
    (l) => !projectId || l.projectId === projectId,
  );

  const totalTasks = tasks.length;
  const doneTasks = tasks.filter((t) => t.stage === "done");
  const firstPassCount = doneTasks.filter((t) => (t.autoRevisionCount ?? 0) === 0).length;
  const withReceipt = tasks.filter(
    (t) => t.lastExecutionReceipt && t.lastExecutionReceipt.harnessPassed !== null,
  );
  const receiptPassed = withReceipt.filter(
    (t) => t.lastExecutionReceipt?.harnessPassed === true,
  ).length;
  const worktreeTracked = tasks.filter((t) => Boolean(t.environmentId)).length;
  const waitingDepsCount = tasks.filter((t) =>
    isTaskWaitingOnDependencies(t, tasks),
  ).length;

  return {
    totalTasks,
    doneTasks: doneTasks.length,
    firstPassRatePct:
      doneTasks.length > 0 ? Math.round((firstPassCount / doneTasks.length) * 100) : 0,
    deterministicPassRatePct:
      withReceipt.length > 0 ? Math.round((receiptPassed / withReceipt.length) * 100) : 0,
    waitingDepsCount,
    worktreeCoveragePct:
      totalTasks > 0 ? Math.round((worktreeTracked / totalTasks) * 100) : 0,
    activeMerges: merges.filter(
      (m) =>
        m.status === "queued" ||
        m.status === "verifying" ||
        m.status === "merging" ||
        m.status === "resolving_conflict",
    ).length,
    mergedCount: merges.filter((m) => m.status === "merged").length,
    conflictCount: merges.filter((m) => m.status === "conflict").length,
    doomLoopsCaught: activity.filter((a) => a.kind === "doom_loop_caught").length,
    contextCompactions: activity.filter((a) => a.kind === "context_compacted").length,
    lessonsLearnedCount: lessons.length,
    modelStats,
  };
}

/* ── Orchestration v3.0: Full Capabilities, Interactions & Live Takeover ─── */

export const CAPABILITY_PERMISSION_MODES = [
  "inherit",
  "accept-edits",
  "auto",
  "full",
] as const;
export type CapabilityPermissionMode =
  (typeof CAPABILITY_PERMISSION_MODES)[number];

export type ExecutionCapabilityPolicy = {
  defaultPermissionMode: CapabilityPermissionMode;
  allowBrowserAutomation: boolean;
  allowMcpConnectors: boolean;
  allowComputerUse: boolean;
  allowPersistentTerminals: boolean;
  allowExternalPluginsCli: boolean;
  allowLiveTakeover: boolean;
  autoUnhideOnTakeover: boolean;
  allowLocalModelFallback?: boolean;
  autoApproveSafeInteractions?: boolean;
  autoAnswerRoutineQuestions?: boolean;
  autoContinuePrematureIdle?: boolean;
  neverEscalateCodeBugsToHuman?: boolean;
  allowStagingDeploys?: boolean;
};

export function defaultCapabilityPolicyForMode(
  autonomyMode: AutonomyMode,
): ExecutionCapabilityPolicy {
  const isFull = autonomyMode === "full_autonomous";
  return {
    defaultPermissionMode: isFull ? "full" : "auto",
    allowBrowserAutomation: true,
    allowMcpConnectors: true,
    allowComputerUse: true,
    allowPersistentTerminals: true,
    allowExternalPluginsCli: true,
    allowLiveTakeover: true,
    autoUnhideOnTakeover: true,
    allowLocalModelFallback: true,
    autoApproveSafeInteractions: isFull,
    autoAnswerRoutineQuestions: isFull,
    autoContinuePrematureIdle: isFull,
    neverEscalateCodeBugsToHuman: isFull,
    allowStagingDeploys: isFull,
  };
}

export type McpConnectorSummary = {
  id: string;
  name: string;
  status: string;
  authKind: string;
  toolCount: number;
  url?: string | null;
  lastError?: string | null;
};

export type McpCatalogEntry = {
  slug: string;
  label: string;
  description: string;
  url: string;
  authKind: string;
};

export type CapabilityInventory = {
  hostId: string | null;
  hostName: string | null;
  platform: string | null;
  maxPermissionMode: string | null;
  browserWindowAvailable: boolean;
  browserInstanceId: string | null;
  browserGeneration: string | null;
  browserHarnessInstalled: boolean;
  computerUseRunning: boolean;
  computerUseActiveThreadIds: string[];
  connectors: McpConnectorSummary[];
  connectorCatalog: McpCatalogEntry[];
  availablePluginClis: string[];
  skillCount: number;
  keySkills: string[];
  localModels?: LocalModelEntry[];
  refreshedAt: number;
};

export const TAKEOVER_KINDS = [
  "browser_auth",
  "captcha_or_2fa",
  "computer_use_grant",
  "desktop_app_uac",
  "secret_or_key",
  "payment_or_store",
  "manual_override",
] as const;
export type TakeoverKind = (typeof TAKEOVER_KINDS)[number];

export const TAKEOVER_STATUSES = [
  "waiting_human",
  "human_active",
  "resumed",
  "cancelled",
] as const;
export type TakeoverStatus = (typeof TAKEOVER_STATUSES)[number];

export const TAKEOVER_KIND_LABELS_AR: Record<TakeoverKind, string> = {
  browser_auth: "تسجيل دخول متصفح",
  captcha_or_2fa: "تحقق / 2FA / CAPTCHA",
  computer_use_grant: "إذن التحكم بسطح المكتب",
  desktop_app_uac: "صلاحية مسؤول (UAC)",
  secret_or_key: "مفتاح أو سر آمن",
  payment_or_store: "دفع أو متجر تطبيقات",
  manual_override: "تولّي مباشر",
};

export const TAKEOVER_KIND_LABELS_EN: Record<TakeoverKind, string> = {
  browser_auth: "Browser Login",
  captcha_or_2fa: "2FA / CAPTCHA",
  computer_use_grant: "Computer Use Grant",
  desktop_app_uac: "Admin / UAC Prompt",
  secret_or_key: "Secret / API Key",
  payment_or_store: "Payment / Store Gate",
  manual_override: "Live Manual Takeover",
};

export type TakeoverSession = {
  id: string;
  taskId: string;
  projectId: string;
  threadId: string;
  kind: TakeoverKind;
  status: TakeoverStatus;
  summary: string;
  instructionsAr: string;
  instructionsEn: string;
  targetUrl: string | null;
  browserTabId: string | null;
  desktopAppName: string | null;
  terminalId: string | null;
  interactionId: string | null;
  originalVisibility: ThreadVisibility;
  ownerNote: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
};

export const PENDING_INTERACTION_CATEGORIES = [
  "computer_use_approval",
  "provider_approval",
  "user_question",
  "plugin_interactive",
] as const;
export type PendingInteractionCategory =
  (typeof PENDING_INTERACTION_CATEGORIES)[number];

export type PendingInteractionOption = {
  id: string;
  label: string;
  description?: string;
};

export type PendingInteractionQuestion = {
  id: string;
  prompt: string;
  allowFreeText: boolean;
  multiSelect: boolean;
  options: PendingInteractionOption[];
};

export type PendingInteractionSummary = {
  id: string;
  threadId: string;
  taskId: string | null;
  projectId: string | null;
  taskTitle: string | null;
  category: PendingInteractionCategory;
  pluginId: string | null;
  rendererId: string | null;
  title: string;
  detail: string;
  commandTruncated?: boolean;
  availableDecisions: string[];
  questions: PendingInteractionQuestion[];
  createdAt: number;
  expiresAt: number | null;
};

export type TaskRuntimeResources = {
  taskId: string;
  threadId: string | null;
  environmentId: string | null;
  browserTabs: Array<{
    tabId: string;
    url: string;
    title: string;
    controlled: boolean;
    leaseId: string | null;
  }>;
  terminals: Array<{
    terminalId: string;
    title: string;
    status: string;
    tailText: string;
  }>;
  computerUseActive: boolean;
  computerUseAppName: string | null;
};

/* ── Orchestration v4.0: Waves A/B/C (Push, FinOps, Local Models, Swarm Tree) ─ */

export type PhonePushSettings = {
  enabled: boolean;
  onTakeover: boolean;
  onInteraction: boolean;
  onEscalation: boolean;
  onMergeConflict: boolean;
  onMilestone: boolean;
  quietHoursEnabled?: boolean;
  quietStartHour?: number;
  quietEndHour?: number;
  onMorningHandover?: boolean;
};

export const DEFAULT_PHONE_PUSH_SETTINGS: PhonePushSettings = {
  enabled: true,
  onTakeover: true,
  onInteraction: true,
  onEscalation: true,
  onMergeConflict: true,
  onMilestone: false,
  quietHoursEnabled: false,
  quietStartHour: 23,
  quietEndHour: 7,
  onMorningHandover: true,
};

/* ── Overnight Autonomy v6.0: Mission State & Morning Handover ────────────── */

export type OvernightProjectCheckpoint = {
  projectId: string;
  projectName: string;
  checkpointRef: string | null;
  checkpointSha: string | null;
  dirtyCheckpointRef: string | null;
  verifyCommandsBootstrapped: string[];
  startedDoneCount: number;
  startedTotalCount: number;
};

export type OvernightMissionState = {
  active: boolean;
  startedAt: number | null;
  endedAt: number | null;
  wakeUpHour: number;
  keepAwakeStatus: string;
  autoCompactEnabled: boolean;
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
  projectIds: string[];
  checkpoints: OvernightProjectCheckpoint[];
  providerFailovers: number;
  autoDecomposedTasks: number;
  morningPushSentAt: number | null;
};

export type MorningHandoverIssueItem = {
  taskId: string;
  title: string;
  reason: string;
  escalationId: string | null;
  hasSolutions: boolean;
};

export type MorningHandoverProjectSummary = {
  projectId: string;
  projectName: string;
  completedOvernight: number;
  totalDone: number;
  totalTasks: number;
  verifiedPct: number;
  mergedBranches: number;
  rolledBackAndReopened: number;
  verificationPassed: boolean | null;
  verificationSummary: string;
  checkpointSha: string | null;
  checkpointRef: string | null;
  canRollback: boolean;
  tokensToday: number;
  estimatedCreditsToday: number;
  quarantinedTasks: MorningHandoverIssueItem[];
  humanWalls: MorningHandoverIssueItem[];
};

export type MorningHandoverReport = {
  generatedAt: number;
  missionStartedAt: number | null;
  missionActive: boolean;
  totalCompletedOvernight: number;
  totalMergedOvernight: number;
  totalTokensToday: number;
  totalCreditsToday: number;
  providerFailovers: number;
  projects: MorningHandoverProjectSummary[];
};

export type ProjectBudgetPolicy = {
  dailyTokenLimit: number | null;
  softAlertPct: number;
  hardPauseOnCap: boolean;
};

export const DEFAULT_PROJECT_BUDGET_POLICY: ProjectBudgetPolicy = {
  dailyTokenLimit: null,
  softAlertPct: 80,
  hardPauseOnCap: false,
};

export type CostByModelEntry = {
  modelKey: string;
  totalTokens: number;
  estimatedCredits: number;
};

export type CostSummary = {
  todayTokens: number;
  totalTokens: number;
  estimatedCredits: number;
  dailyLimit: number | null;
  budgetUsedPct: number | null;
  byModel: CostByModelEntry[];
};

export type LocalModelEntry = {
  id: string;
  label: string;
  engine: string;
};

export type SwarmChildThread = {
  threadId: string;
  title: string;
  status: string;
  model: string | null;
  elapsedSec: number;
};

export type PreFlightConflict = {
  projectId: string;
  projectName: string;
  taskAId: string;
  taskATitle: string;
  taskBId: string;
  taskBTitle: string;
  overlappingPaths: string[];
};

export type PreFlightReport = {
  checkedAt: number;
  overall: "ready" | "warn" | "blocked";
  providers: Array<{
    providerId: string;
    status: "allowed" | "warning" | "blocked" | "unknown";
    reason: string;
  }>;
  gitSummary: {
    totalActiveProjects: number;
    gitReadyCount: number;
    nonGitFastCount: number;
  };
  waveForecast: {
    queuedTaskCount: number;
    waveCount: number;
    parallelizableCount: number;
    blockedByDepsCount: number;
    estimatedTokensLow: number;
    estimatedTokensHigh: number;
    conflicts: PreFlightConflict[];
  };
  storage: {
    journalMode: string;
    dbSizeMb: number;
    cacheSizeMb: number;
    orphanTmpCount: number;
  };
  warnings: string[];
  healedSummary?: string[];
};
