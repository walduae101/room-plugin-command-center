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

export const MILESTONE_STATUSES = ["planned", "active", "done"] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const THREAD_VISIBILITIES = ["hidden", "visible"] as const;
export type ThreadVisibility = (typeof THREAD_VISIBILITIES)[number];

export const MODEL_MODES = ["auto", "custom"] as const;
export type ModelMode = (typeof MODEL_MODES)[number];

export const PROJECT_SEAT_MODES = ["inherit", "auto", "custom"] as const;
export type ProjectSeatMode = (typeof PROJECT_SEAT_MODES)[number];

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
  levelEnteredAt: number;
  createdAt: number;
  updatedAt: number;
};

export type ProviderHealthEntry = {
  providerId: string;
  status: ProviderHealthStatus;
  usedPercent: number | null;
  resetsAtMs: number | null;
  reason: string;
  updatedAt: number;
};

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
  gmMode: ModelMode;
  gmProviderId: string | null;
  gmModel: string | null;
  gmReasoningLevel: string | null;
  gmPermissionMode: string | null;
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

export type BoardSnapshot = {
  schemaVersion: 2;
  locale: BoardLocale;
  gmThreadId: string | null;
  gmToolsUpgradePending?: boolean;
  focusedProjectId: string | null;
  publishedSite: PublishedSiteInfo | null;
  projects: ProjectProfile[];
  milestones: MilestoneItem[];
  seats: AgentSeat[];
  projectSeatOverrides: ProjectSeatOverride[];
  pipelines: PipelineTemplate[];
  tasks: TaskItem[];
  subtasks: SubtaskItem[];
  evidence: EvidenceItem[];
  decisions: DecisionCard[];
  projectReferenceImages: ProjectReferenceImage[];
  tasteProfile: TastePreference[];
  providerHealth: ProviderHealthEntry[];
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
    tasteProfile: [],
    providerHealth: [],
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

export function resolveTextDir(
  text: string,
  locale: BoardLocale,
): "rtl" | "ltr" {
  if (/[\u0600-\u06FF]/.test(text)) return "rtl";
  if (/[A-Za-z]/.test(text)) return "ltr";
  return locale === "ar" ? "rtl" : "ltr";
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
