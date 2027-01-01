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
import { detectFirstWordDir, shownTextDir } from "./text-dir";
import type { PressedSetting } from "./common-choice";
import type { HeldAction, PostponedMatter } from "./held-action";
import type { OwnerOrderCard } from "./owner-order";
import type { OwnerAnswerIntent } from "./owner-answer-intent";
import type { HisPress } from "./owner-meaning";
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
  plainTitle,
  taskName,
  isBudgetPause,
  type AutonomousDeadlockKind,
  type AutonomousDeadlockStatus,
  type BlockedHandlingMode,
  type BlockedKind,
  type ConfirmedMatter,
  type ExecutiveReviewResolution,
  type OwnerGateCategory,
  type ReviewLane,
} from "./governance-policy";
import type { FinishedTaskRow } from "./live-board";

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
  plainTitle,
  taskName,
  isBudgetPause,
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

/**
 * Why a project is paused: the owner paused its work or stopped all projects at once, it was hidden or
 * deleted in Cloudroom, or its daily budget is used up.
 */
export const PROJECT_PAUSE_REASONS = ["owner", "all", "hidden", "removed", "budget"] as const;
export type ProjectPauseReason = (typeof PROJECT_PAUSE_REASONS)[number];

export function pausedProjectLabel(project: Parameters<typeof isBudgetPause>[0], ar: boolean): string {
  if (isBudgetPause(project)) return ar ? arabic`متوقف: نفدت ميزانية اليوم` : "Paused: today's budget is used up";
  return ar ? arabic`متوقف مؤقتاً` : "Paused";
}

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
  "hold_task",
  "undo_decision",
  "steer",
  "delegate_to_gm",
  "reopen_task",
  "set_autonomy",
  "prompt_answer",
  "give_order",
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
  /** The project it was said in, when that has become part of this one since. */
  cameFrom?: string;
  /** Only for a comparison with it (`forComparison`): all that he said, where `summary` keeps the start of it. */
  hisWords?: string;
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
  /** Local edits are in the way; `lastError` says whose. */
  "waiting",
  "verifying",
  "merging",
  "conflict",
  "resolving_conflict",
  "merged",
  "failed",
] as const;
export type MergeQueueStatus = (typeof MERGE_QUEUE_STATUSES)[number];

/**
 * What a task says about its merge. `none`: it has not come to one, or nobody knows. `no_changes`: it was
 * finished and brought nothing to merge. `on_branch`: this project's branches are merged by hand.
 */
export const TASK_MERGE_STATUSES = [...MERGE_QUEUE_STATUSES, "no_changes", "on_branch", "none"] as const;
export type TaskMergeStatus = (typeof TASK_MERGE_STATUSES)[number];

/** The merge goes on by itself, so whatever builds on it is better off waiting for it. */
export function isMergeUnderWay(status: TaskMergeStatus | undefined): boolean {
  return (
    status === "queued" ||
    status === "merging" ||
    status === "verifying" ||
    status === "resolving_conflict"
  );
}

/** The merge stopped until something in its way goes away or somebody decides about it. */
export function isMergeStuck(status: TaskMergeStatus | undefined): boolean {
  return status === "waiting" || status === "conflict" || status === "failed";
}

export function mergeStatusLabel(status: Exclude<TaskMergeStatus, "none">, ar: boolean): string {
  switch (status) {
    case "queued":
      return ar ? arabic`ينتظر دوره ليدخل المشروع` : "Waiting to go into the project";
    case "waiting":
      return ar ? arabic`شيء يمنع دخوله المشروع` : "Something keeps it out of the project";
    case "merging":
      return ar ? arabic`يدخل المشروع الآن` : "Going into the project now";
    case "verifying":
      return ar ? arabic`دخل المشروع ويُفحص الآن` : "In the project, being checked";
    case "conflict":
      return ar ? arabic`يتعارض مع عمل آخر` : "Clashes with other work";
    case "resolving_conflict":
      return ar ? arabic`وكيل يحل تعارضه مع عمل آخر` : "An agent solves its clash with other work";
    case "merged":
      return ar ? arabic`دخل المشروع` : "In the project";
    case "failed":
      return ar ? arabic`لم يدخل المشروع` : "Did not go into the project";
    case "no_changes":
      return ar ? arabic`لم يغيّر شيئاً في المشروع` : "Changed nothing in the project";
    case "on_branch":
      return ar ? arabic`جاهز، ولم يدخل المشروع بعد` : "Ready, not in the project yet";
  }
}

/** Why the folder of a finished task stays. */
export const FOLDER_KEPT_REASONS = ["at_work", "owner", "unmerged", "only_copy", "files", "cloudroom", "error"] as const;
export type FolderKeptReason = (typeof FOLDER_KEPT_REASONS)[number];

/** Folders of finished or deleted tasks that do not go by themselves, and the owner's clean-up of them. */
export type WorkFolders = {
  old: number;
  cleanUp: {
    status: "running" | "stopped" | "done";
    total: number;
    waiting: number;
    removed: number;
    kept: Array<{ reason: FolderKeptReason; count: number }>;
    endedAt: number | null;
  } | null;
};

export const LESSON_TRIGGER_KINDS = [
  "critic_revise",
  "owner_revision",
  "escalation",
  "loop_guard",
  "harness_fail",
  "manual",
] as const;
export type LessonTriggerKind = (typeof LESSON_TRIGGER_KINDS)[number];

/** What went wrong in the work that a rule of the team comes from. */
export const LESSON_RULE_KINDS = [
  "proof",
  "unfinished",
  "untried",
  "failure_path",
  "broke_other",
  "scope",
  "mixed_up",
  "look",
  "stuck",
] as const;
export type LessonRuleKind = (typeof LESSON_RULE_KINDS)[number];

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

/** Whether the checks of a task were those of its project. Otherwise the server chose them from the files of the task. */
export function areProjectChecks(receipt: Pick<ExecutionReceipt, "commands">, projectChecks: readonly string[]): boolean {
  return projectChecks.length > 0 && receipt.commands.every((c) => c.source !== "harness" || projectChecks.includes(c.command));
}

/** What the checks that the server ran say about a task, in the owner's words. */
export function describeCheckResult(
  receipt: Pick<ExecutionReceipt, "commands" | "harnessPassed">,
  projectHasChecks: boolean,
  ar: boolean,
): string {
  const checks = receipt.commands.filter((c) => c.source === "harness");
  const last = checks[checks.length - 1];
  if (receipt.harnessPassed && !projectHasChecks) {
    const passed = checks.filter((c) => c.exitCode === 0).length;
    return ar ? arabic`نجحت الفحوص التي أجرتها اللوحة على هذا العمل: ${passed}.` : `The checks that the board ran on this work passed: ${passed}.`;
  }
  if (receipt.harnessPassed) {
    return ar ? arabic`نجحت كل فحوص المشروع: ${checks.length}.` : `All checks of the project passed: ${checks.length}.`;
  }
  if (last && receipt.harnessPassed === false) {
    return ar ? arabic`لم ينجح هذا الفحص: ${last.command}` : `This check did not pass: ${last.command}`;
  }
  if (last?.exitCode) {
    return ar
      ? arabic`لا ينجح هذا الفحص في المشروع حتى من دون هذا العمل: ${last.command}`
      : `This check does not pass in the project without this work either: ${last.command}`;
  }
  if (last) {
    return ar
      ? arabic`لم يكتمل هذا الفحص، فلا نتيجة له بعد: ${last.command}`
      : `This check could not finish, so it has no result yet: ${last.command}`;
  }
  if (projectHasChecks) {
    return ar ? arabic`لم تُشغَّل فحوص المشروع على هذا العمل بعد.` : "The project's checks have not run on this work yet.";
  }
  return ar ? arabic`لا توجد فحوص تلقائية لهذا المشروع.` : "This project has no automatic checks.";
}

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
  /** Only on a rule that was made of several notes: then `antiPattern` tells the owner what went wrong, and `fixPattern` is the rule. */
  rule?: LessonRuleKind;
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
  "local_call",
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

/** The built-in seats, and everybody who is hired for the same role. */
const CORE_ROLES: Readonly<Record<string, SeatRoleIconKey>> = {
  seat_architect: "architect",
  "plan & system design": "architect",
  seat_builder: "builder",
  "implementation engineer": "builder",
  seat_qa: "qa",
  "tests & evidence": "qa",
  seat_reviewer: "reviewer",
  "code & quality reviewer": "reviewer",
  seat_researcher: "researcher",
  "discovery & specs": "researcher",
};

export function resolveSeatRoleKey(
  seat: Pick<AgentSeat, "id" | "isGm" | "name" | "role" | "specialty">,
): SeatRoleIconKey {
  if (seat.isGm) return "gm_exec";
  const core =
    CORE_ROLES[seat.id.toLowerCase()] ??
    CORE_ROLES[seat.role.trim().toLowerCase().replace(/\s+\d+$/, "")];
  if (core) return core;
  // The role itself says more than the specialty, which also names what the role only deals with.
  const own = roleKeyFromText(`${seat.name} ${seat.role}`);
  return own === "builder" || own === "specialist"
    ? roleKeyFromText(`${seat.name} ${seat.role} ${seat.specialty}`)
    : own;
}

function roleKeyFromText(value: string): SeatRoleIconKey {
  const text = value.toLowerCase();
  if (/\b(arch|architect|system\s+design|planner?)\b|معمار|تخطيط/.test(text)) {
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
  if (/\b(qa|test|verif|e2e|quality|automation)\b|اختبار|فحص|جودة/.test(text)) {
    return "qa";
  }
  if (/\b(review|reviewer|audit|auditor|critic)\b|مراجع|تدقيق|ناقد/.test(text)) {
    return "reviewer";
  }
  if (/\b(research|discover|investigat|spec|analyst)\b|بحث|تحليل|استكشاف/.test(text)) {
    return "researcher";
  }
  if (/\b(build|engineer|dev|developer|implement|cod|frontend|fullstack)\b|مطوّر|مطور|برمجة|تنفيذ|بناء/.test(text)) {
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
  /** What choosing it does with the task; older solutions have none. */
  intent?: OwnerAnswerIntent;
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
} from "./generative-ui-model";
import { arabic } from "./arabic";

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
  /** Since when its manager writes it again, because the owner could not understand it. */
  sentBackAt?: number | null;
  /** Which of his 5 decisions it is; "none": somebody has read it and found that it is none. Missing: only its words tell. */
  ownerGate?: OwnerGateCategory;
  /** Answers after which its work rests until he comes back to it. Missing: nobody has marked them. */
  stopsWork?: string[];
  /** Answers that mean nothing until he adds words, a time or a file. Missing: nobody has looked. */
  needsWords?: string[];
  /** What he pressed when he was asked what his own words mean. It belongs to this answer only. Missing: he was not asked. */
  pressed?: HisPress;
  levelEnteredAt: number;
  createdAt: number;
  updatedAt: number;
};

export type ProviderWindowQuota = {
  label: string;
  /** The model family ("opus", "3p") that alone uses it; missing when every model does. */
  model?: string;
  usedPercent: number;
  remainingPct: number;
  resetsAtMs: number | null;
  windowDurationMs: number | null;
  daysLeft: number | null;
  hoursLeft: number | null;
  /** When a chat reported it; missing for numbers that were read from the provider. */
  reportedAtMs?: number;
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
  /** No allowed model can run now, so automatic work waits. `effective*` then names the next one. */
  noModelAvailable?: boolean;
  /** When the first allowed model returns; null when that is unknown or needs the owner. */
  nextModelAvailableAt?: number | null;
  /** Why nothing can run and what the owner can do; set while `noModelAvailable`. */
  noModelMessage?: { ar: string; en: string } | null;
  /** "My selected models only" is on, but the list allows no model for ordinary work. */
  exclusiveListEmpty?: boolean;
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

export const AUTO_MODEL_PLAN_MODES = ["strict_allowlist", "auto_all"] as const;
export type AutoModelPlanMode = (typeof AUTO_MODEL_PLAN_MODES)[number];

export type AutoModelPlanEntry = {
  providerId: string;
  model: string;
  displayName?: string;
  reasoningEffort: string;
  enabled: boolean;
};

/**
 * What a provider's own answer says about a model. "existing_only": it still runs where it is already
 * chosen, but is not offered for new choices. "unconfirmed": the provider has not answered yet, so the
 * entry comes from a built-in list.
 */
export const MODEL_OFFERS = ["offered", "existing_only", "unconfirmed"] as const;
export type ModelOffer = (typeof MODEL_OFFERS)[number];

/** Why the last look at a provider's model list failed. */
export const MODEL_LIST_PROBLEMS = [
  "unavailable",
  "not_installed",
  "outdated",
  "sign_in",
  "timeout",
  "offline",
  "unreadable",
] as const;
export type ModelListProblem = (typeof MODEL_LIST_PROBLEMS)[number];

/** The most models that one provider's group in the settings holds. OpenCode lists several hundred. */
export const MAX_CATALOG_MODELS = 2_000;

export type ProviderCatalogModelItem = {
  providerId: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedEfforts: string[];
  creditsPer1M: { input: number; output: number } | null;
  contextWindow: number | null;
  tier: "economy" | "standard" | "frontier";
  isUncensored: boolean;
  localOnly: boolean;
  isFreeUnlimited: boolean;
  isCloudCreditsBilled: boolean;
  /** Missing means offered. */
  offer?: ModelOffer;
};

export type ProviderCatalogGroup = {
  providerId: string;
  displayName: string;
  ready: boolean;
  enabledInCloudroom: boolean;
  pickerOrder: number | null;
  status: ProviderHealthStatus;
  remainingPct: number | null;
  hoursLeft: number | null;
  daysLeft: number | null;
  pacingRegime: ProviderPacingRegime;
  loadError: ModelListProblem | null;
  models: ProviderCatalogModelItem[];
};

/** How the owner's list stands: as he put it, or sorted by one of three rules. */
export const MODEL_ORDERS = ["own", "strongest", "balanced", "free"] as const;
export type ModelOrder = (typeof MODEL_ORDERS)[number];

/** The place of a model in a saved order. */
export function modelKey(entry: { providerId: string; model: string }): string {
  return `${entry.providerId}::${entry.model}`;
}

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
  autoModelPlanMode: AutoModelPlanMode;
  autoModelPlan: AutoModelPlanEntry[];
  /** Counts for a list in the owner's own order; the other orders settle it themselves (`balancesByDifficulty`). */
  allowSmartRerankWithinPlan: boolean;
  /** Easy work starts with less effort than the list says, and gets all of it once it came back. */
  lighterEasyWork: boolean;
  modelOrder: ModelOrder;
  /** His own order, by `modelKey`, while the list is sorted by a rule. */
  ownOrder: string[];
  uncensoredModelPlan: AutoModelPlanEntry[];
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
  // What costs credits, or changes Cloudroom outside of the board, begins with his own press.
  allowCloudCreditsForUncensored: false,
  syncCloudroomDefaultProvider: false,
  priorityOrder: [],
  autoModelPlanMode: "auto_all",
  autoModelPlan: [],
  allowSmartRerankWithinPlan: true,
  lighterEasyWork: false,
  modelOrder: "own",
  ownOrder: [],
  uncensoredModelPlan: [],
};

export function sanitizeAutoModelPlan(raw: unknown, maxItems = 60): AutoModelPlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AutoModelPlanEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const providerId = String(obj.providerId ?? "").trim();
    const model = String(obj.model ?? "").trim();
    if (!providerId || !model) continue;
    // A shortened name would be another model.
    if (providerId.length > MODEL_CHOICE_MAX.providerId || model.length > MODEL_CHOICE_MAX.model) continue;
    const key = `${providerId}::${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawEffort = typeof obj.reasoningEffort === "string" ? obj.reasoningEffort.trim().toLowerCase() : "";
    const reasoningEffort = rawEffort ? rawEffort.slice(0, 32) : "auto";
    const displayName =
      typeof obj.displayName === "string" && obj.displayName.trim()
        ? obj.displayName.trim().slice(0, MODEL_CHOICE_MAX.model)
        : undefined;
    out.push({
      providerId,
      model,
      ...(displayName ? { displayName } : {}),
      reasoningEffort,
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function getEnabledAutoModelPlan(
  policy: Pick<SmartHarnessPolicy, "autoModelPlanMode" | "autoModelPlan">,
): AutoModelPlanEntry[] {
  if (policy.autoModelPlanMode !== "strict_allowlist") return [];
  return policy.autoModelPlan.filter((e) => e.enabled !== false);
}

/**
 * How an agent starts a helper. Without a model Cloudroom takes the last one used in the project, which can be
 * one that the owner's list does not allow.
 */
export function helperChatCommand(
  policy: Pick<SmartHarnessPolicy, "autoModelPlanMode" | "autoModelPlan"> | undefined,
): string {
  const first = policy ? getEnabledAutoModelPlan(policy)[0] : undefined;
  const model = first ? ` --provider ${first.providerId} --model "${first.model}"` : "";
  return `room-cli thread spawn --parent-self${model} --project "$ROOM_PROJECT_ID" --environment "$ROOM_ENVIRONMENT_ID" --prompt-file PATH`;
}

/** "My selected models only" is on. An empty or fully paused list then allows no model at all. */
export function isStrictModelAllowlistActive(
  policy: Pick<SmartHarnessPolicy, "autoModelPlanMode">,
): boolean {
  return policy.autoModelPlanMode === "strict_allowlist";
}

/** Whether easy work may go to a lighter model of the list, and hard work to a stronger one. */
export function balancesByDifficulty(
  policy: Pick<SmartHarnessPolicy, "modelOrder" | "allowSmartRerankWithinPlan">,
): boolean {
  return policy.modelOrder === "own" ? policy.allowSmartRerankWithinPlan : policy.modelOrder === "balanced";
}

/** Cloudroom may report "claude-opus-5-5" for a chat that was started as "claude-opus-5-5[1m]". */
export function isSameModel(a: string, b: string): boolean {
  const baseName = (model: string) => model.trim().replace(/\[[^[\]]*\]$/, "");
  return baseName(a) === baseName(b);
}

/** Whether a running thread's model is in the owner's list; true for every model without a list. */
export function isModelInStrictAllowlist(
  policy: Pick<SmartHarnessPolicy, "autoModelPlanMode" | "autoModelPlan">,
  providerId: string,
  model?: string | null,
): boolean {
  if (!isStrictModelAllowlistActive(policy)) return true;
  const cleanPid = providerId.trim();
  return getEnabledAutoModelPlan(policy).some(
    (e) => e.providerId === cleanPid && (!model?.trim() || isSameModel(e.model, model)),
  );
}

/** Cloudroom Uncensored models. They run only after a safety refusal, never ordinary work. */
export function isUncensoredModel(providerId: string, model?: string | null): boolean {
  return providerId === "uncensored" || /uncensored|abliterated/i.test(model ?? "");
}

type CreditPrice = { input: number; output: number } | null | undefined;

/** Models paid with Cloudroom credits instead of the owner's own subscriptions. */
export function isCloudCreditsBilledModel(
  providerId: string,
  model: string,
  creditsPer1M?: CreditPrice,
): boolean {
  if (providerId === "cloudroom-agent" || providerId === "uncensored") return true;
  if (/^(cloudroom|nearai|cloudroom-credits)\//i.test(model)) return true;
  if (/cloudroom-credits/i.test(model)) return true;
  return creditsPer1M != null && (creditsPer1M.input > 0 || creditsPer1M.output > 0);
}

/**
 * The part of the owner's list that may do ordinary work, in the owner's order: no uncensored
 * models, and models paid with Cloudroom credits only when allowed, and then last.
 */
export function getStandardTaskPlan(
  policy: Pick<
    SmartHarnessPolicy,
    "autoModelPlanMode" | "autoModelPlan" | "allowCloudCreditsForStandardTasks"
  >,
  creditPriceOf?: (entry: AutoModelPlanEntry) => CreditPrice,
): AutoModelPlanEntry[] {
  const plan = getEnabledAutoModelPlan(policy).filter(
    (e) => !isUncensoredModel(e.providerId, e.model),
  );
  const paid = (e: AutoModelPlanEntry) =>
    isCloudCreditsBilledModel(e.providerId, e.model, creditPriceOf?.(e));
  return [
    ...plan.filter((e) => !paid(e)),
    ...(policy.allowCloudCreditsForStandardTasks ? plan.filter(paid) : []),
  ];
}

export type ModelExclusionReason =
  | "list_empty"
  | "not_in_list"
  | "uncensored_only_after_refusal"
  | "cloudroom_credits_off"
  | "no_longer_offered";

/** An own model of a seat or GM that was not used, and why. */
export type IgnoredModelChoice = {
  providerId: string;
  model: string;
  reason: ModelExclusionReason;
};

/** Whether work that the other models refuse may go to one that costs credits. The settings turn all three together. */
export const mayPayForRefused = (
  policy: Partial<Pick<SmartHarnessPolicy, "allowCloudCreditsForUncensored" | "safetyRefusalFallback" | "uncensoredEscalationEnabled">>,
): boolean => ![policy.allowCloudCreditsForUncensored, policy.safetyRefusalFallback, policy.uncensoredEscalationEnabled].includes(false);

/** Why the owner's settings keep a seat's or GM's own model out of ordinary work; null if they allow it. */
export function getModelExclusionReason(
  policy: Pick<SmartHarnessPolicy, "autoModelPlanMode" | "autoModelPlan" | "allowCloudCreditsForStandardTasks"> & Parameters<typeof mayPayForRefused>[0],
  providerId: string,
  model: string,
  creditsPer1M?: CreditPrice,
): ModelExclusionReason | null {
  if (isUncensoredModel(providerId, model)) {
    const paid = isCloudCreditsBilledModel(providerId, model, creditsPer1M);
    return paid && !mayPayForRefused(policy) ? "cloudroom_credits_off" : "uncensored_only_after_refusal";
  }
  if (
    !policy.allowCloudCreditsForStandardTasks &&
    isCloudCreditsBilledModel(providerId, model, creditsPer1M)
  ) {
    return "cloudroom_credits_off";
  }
  if (!isStrictModelAllowlistActive(policy)) return null;
  const plan = getEnabledAutoModelPlan(policy);
  if (plan.length === 0) return "list_empty";
  return plan.some((e) => e.providerId === providerId && e.model === model) ? null : "not_in_list";
}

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

/** Room for every provider Cloudroom can show (40), the second Antigravity slot and the credits. */
export const PRIORITY_ORDER_MAX = 50;

export function sanitizePriorityOrderList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const norm = normalizePrioritySlotId(item);
    if (!norm || norm.length > MODEL_CHOICE_MAX.providerId || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= PRIORITY_ORDER_MAX) break;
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
    return ar ? arabic`opencode (مجاني غير محدود)` : "opencode (Unlimited Free)";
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
    autoModelPlanMode:
      obj.autoModelPlanMode === "strict_allowlist" || obj.autoModelPlanMode === "auto_all"
        ? obj.autoModelPlanMode
        : base.autoModelPlanMode,
    autoModelPlan:
      obj.autoModelPlan !== undefined
        ? sanitizeAutoModelPlan(obj.autoModelPlan, 60)
        : base.autoModelPlan.map((e) => ({ ...e })),
    allowSmartRerankWithinPlan:
      typeof obj.allowSmartRerankWithinPlan === "boolean"
        ? obj.allowSmartRerankWithinPlan
        : base.allowSmartRerankWithinPlan,
    lighterEasyWork: typeof obj.lighterEasyWork === "boolean" ? obj.lighterEasyWork : base.lighterEasyWork,
    modelOrder: MODEL_ORDERS.find((order) => order === obj.modelOrder) ?? base.modelOrder,
    ownOrder: Array.isArray(obj.ownOrder)
      ? obj.ownOrder.filter((key): key is string => typeof key === "string" && key.length <= MODEL_KEY_MAX).slice(0, 60)
      : [...base.ownOrder],
    uncensoredModelPlan:
      obj.uncensoredModelPlan !== undefined
        ? sanitizeAutoModelPlan(obj.uncensoredModelPlan, 20)
        : base.uncensoredModelPlan.map((e) => ({ ...e })),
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
  const modelPool = Array.isArray(obj.modelPool) ? sanitizeModelPool(obj.modelPool) : base.modelPool;
  const permissionMode =
    obj.permissionMode === null
      ? null
      : typeof obj.permissionMode === "string" &&
          obj.permissionMode.trim() &&
          obj.permissionMode.trim().length <= MODEL_CHOICE_MAX.permissionMode
        ? obj.permissionMode.trim()
        : base.permissionMode;
  return { mode, modelPool, poolStrategy, permissionMode };
}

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

/** The schema of a model choice and everything that saves one use these limits. */
export const MODEL_CHOICE_MAX = { providerId: 80, model: 160, reasoningLevel: 40, permissionMode: 40 } as const;
/** Provider and model of a `modelKey`. */
export const MODEL_KEY_MAX = MODEL_CHOICE_MAX.providerId + MODEL_CHOICE_MAX.model + 2;

/** Reads a list of model choices. A shortened name would be another model, so a choice that is too long is left out. */
export function sanitizeModelPool(raw: unknown): ModelChoiceEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
    .map((e) => ({
      providerId: String(e.providerId ?? "").trim(),
      model: String(e.model ?? "").trim(),
      reasoningLevel: String(e.reasoningLevel ?? "").trim() || "high",
      permissionMode: (typeof e.permissionMode === "string" && e.permissionMode.trim()) || null,
    }))
    .filter(
      (e) =>
        e.providerId &&
        e.model &&
        e.providerId.length <= MODEL_CHOICE_MAX.providerId &&
        e.model.length <= MODEL_CHOICE_MAX.model &&
        e.reasoningLevel.length <= MODEL_CHOICE_MAX.reasoningLevel &&
        (e.permissionMode?.length ?? 0) <= MODEL_CHOICE_MAX.permissionMode,
    )
    .slice(0, 8);
}

export type ProjectSeatOverride = {
  projectId: string;
  seatId: string;
  modelMode: ProjectSeatMode;
  modelPool: ModelChoiceEntry[];
  poolStrategy: PoolStrategy;
  permissionMode: string | null;
  updatedAt: number;
};

/** `unconfirmed`: Cloudroom did not say who can open the page. `not_private`: everyone can, though the owner wanted it private. */
export const PAGE_PROBLEMS = ["unconfirmed", "not_private"] as const;

/** The board's page on *.cloudroom.page, as Cloudroom reports it. */
export type PublishedSiteInfo = {
  url: string;
  slug: string;
  isPublic: boolean;
  publishedAt: number;
  problem?: (typeof PAGE_PROBLEMS)[number];
};

export const SUBTASK_STATUS_LABELS_EN: Record<SubtaskStatus, string> = {
  todo: "Not started",
  doing: "In progress",
  blocked: "Stopped",
  review: "In review",
  done: "Finished",
};

export const SUBTASK_STATUS_LABELS_AR: Record<SubtaskStatus, string> = {
  todo: arabic`لم تبدأ`,
  doing: arabic`قيد العمل`,
  blocked: arabic`متوقفة`,
  review: arabic`قيد المراجعة`,
  done: arabic`أُنجزت`,
};

/** What everybody in one project works with, unless he chose something else for one of them there. Off: like all projects. */
export type ProjectModels = { on: boolean; pool: ModelChoiceEntry[] };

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
  ownModels?: ProjectModels | null;
  gmThreadId: string | null;
  autopilotEnabled: boolean;
  useSwarmByDefault: boolean;
  /** The team chooses between designs. Off: the owner does, before they are built. */
  designAutopilot: boolean;
  hasDesignReference: boolean;
  intakeStatus: IntakeStatus;
  autonomyMode: AutonomyMode;
  autoApproveMaxRisk: AutoApproveRiskCap;
  maxConcurrentSwarms: number;
  maxAutoRevisions: number;
  pausedByOwner: boolean;
  pauseReason?: ProjectPauseReason;
  autoPublishSiteOnMilestone: boolean;
  projectGmOpsThreadId: string | null;
  autoResearchBeforeHuman: boolean;
  verifyCommands?: string[];
  mergePolicy?: MergePolicy;
  bestOfTwoEnabled?: boolean;
  autoCompactPct?: number;
  capabilityPolicy?: ExecutionCapabilityPolicy;
  /** The permission the owner saved for this project. Without one the agents keep their own. */
  ownPermissionMode?: CapabilityPermissionMode;
  /** What he has set differently here than for the others. A choice for all projects leaves it alone. */
  ownSettings?: PressedSetting[];
  budgetPolicy?: ProjectBudgetPolicy;
  scheduledQaIntervalHours?: number;
  lastScheduledQaAt?: number | null;
  pinned?: boolean;
  pinOrder?: number | null;
  lastActivityAt?: number;
  hidden?: boolean;
  /** Branches with work that the project's main branch does not have, and nobody has decided about yet. */
  leftOverBranches?: number;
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
  /** What the owner reads in its place: what he gets, in everyday words. Use `taskName`. */
  ownerTitle?: string;
  /** What people get from this work, in one or two everyday sentences. Written by the AI that names it. */
  ownerAbout?: string;
  /** What it waits for while a manager has put it off. It completes "Waits for …" and "ينتظر …". */
  ownerWait?: string;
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
  mergeStatus?: TaskMergeStatus;
  tournamentState?: TaskTournamentState | null;
  startWait?: TaskStartWait | null;
  /** When it became done. Null while it is not. `updatedAt` also moves when something is noted on it later. */
  finishedAt?: number | null;
  createdAt: number;
  updatedAt: number;
};

export const TASK_START_WAIT_CODES = [
  "held",
  "owner_session",
  "paused",
  /** He is asked before every task here, and has not said yes to this one. */
  "owner_start",
  "waiting_tasks",
  "path_busy",
  "no_slot",
  "starting",
  "start_failed",
  "provider_wait",
] as const;

export type TaskStartWaitCode = (typeof TASK_START_WAIT_CODES)[number];

/** Why a task has no agent yet, in words the owner can read. */
export type TaskStartWait = {
  code: TaskStartWaitCode;
  ar: string;
  en: string;
  /** The tasks it waits for: unfinished dependencies, or the task that works on the same files. */
  taskIds: string[];
  /** The declared path both tasks claim (only for `path_busy`). */
  path?: string;
  /** Earliest next attempt (epoch ms); null when it starts as soon as the reason is gone. */
  retryAt: number | null;
  /** The question to the owner whose answer the task waits for (only for `held`). */
  questionId?: string;
  /** True once somebody asked for this start: it then starts by itself even where the queue is off. */
  asked: boolean;
};

/** Stands before the reason of a manager who puts a task off. */
export const PUT_OFF_BY_MANAGER = { ar: "أجّلها مدير المشروع: ", en: "Put off by the project manager: " } as const;

/** What a manager wrote about work that he lets rest: mostly notes among the team. Empty for all other work. */
export function managersReason(task: Pick<TaskItem, "stage" | "startWait" | "blockedKind" | "blockedReason">): string {
  if (task.stage === "blocked" && task.blockedKind === "gm_dependency_hold") return task.blockedReason.trim();
  const wait = task.stage === "backlog" ? task.startWait : null;
  if (wait?.code !== "held" || wait.questionId || !wait.en.startsWith(PUT_OFF_BY_MANAGER.en)) return "";
  return wait.en.slice(PUT_OFF_BY_MANAGER.en.length).trim();
}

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
  /** What is different now for somebody who uses the product, written for the owner. */
  forOwner?: string;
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
  /** What a specialist needs to know. The card keeps it folded. */
  details?: string;
  /** Since when its manager writes this question again, because the owner could not understand it. */
  sentBackAt?: number | null;
  /** The board wrote it, so there is no manager who could write it again. */
  askedByBoard?: boolean;
  /** Which of his 5 decisions it is. "none": the team settles it. Missing: nobody has judged it. */
  ownerGate?: OwnerGateCategory;
  /** Answers after which its work rests until he comes back to it. Missing: nobody has marked them. */
  stopsWork?: string[];
  /** Answers that mean nothing until he adds words, a time or a file. Missing: nobody has looked. */
  needsWords?: string[];
  /** What he pressed when he was asked what his own words mean. It belongs to this answer only. Missing: he was not asked. */
  pressed?: HisPress;
  /** Of a choice between designs: the first question about the same screen or part. Missing: this one is it. */
  lookOf?: string;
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

/** If its manager has not written a question again by then, the owner gets the old one back. */
export const REWRITE_TAKES_AT_MOST_MS = 30 * 60_000;

/** Its manager is writing this question again: until then there is nothing for the owner to answer. */
export function isBeingRewritten(
  asked: Pick<DecisionCard, "status" | "sentBackAt"> | Pick<EscalationItem, "level" | "sentBackAt">,
): boolean {
  const isOpen = "level" in asked ? asked.level === "human" : asked.status === "open";
  return isOpen && Boolean(asked.sentBackAt) && Date.now() - asked.sentBackAt! < REWRITE_TAKES_AT_MOST_MS;
}

/** An obstacle that is with the owner now. */
export function obstacleWaitsForOwner(esc: Pick<EscalationItem, "level" | "sentBackAt">): boolean {
  return esc.level === "human" && !isBeingRewritten(esc);
}

/** An open question he sees now. */
export function isAskedNow(d: Pick<DecisionCard, "status" | "sentBackAt">): boolean {
  return d.status === "open" && !isBeingRewritten(d);
}

/** An open question that needs him. Of these, only a `requirements` question holds the whole project. */
export function decisionWaitsForOwner(d: Pick<DecisionCard, "status" | "blocking" | "sentBackAt">): boolean {
  return isAskedNow(d) && d.blocking;
}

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
  /** Where this project's safety points go. Absent until the first attempt. */
  safetyStore?: SafetyStore;
  /** Why the last attempt to save a safety point failed; absent when it worked. */
  safetyProblem?: SafetyProblem;
  /** The folder is too large for a whole copy: one a day holds its source, and this is what it leaves out. */
  safetyGaps?: SourceGaps;
};

/** What a copy of a folder that is too large for a whole one does not hold. */
export type SourceGaps = {
  /** Folders of results, finished builds and the like, the ones nearest to the top first. */
  folders: string[];
  /** Files for which no room was left, the largest pictures, sounds and videos. */
  noRoom: number;
  /** Files that are too large by themselves. */
  tooLarge: number;
};

/** The project's own Git repository, or the plugin's private folder when it has none. */
export const SAFETY_STORES = ["git", "private"] as const;
export type SafetyStore = (typeof SAFETY_STORES)[number];

export const SAFETY_PROBLEMS = [
  "no_folder",
  "empty_folder",
  "git_missing",
  "too_large",
  "timeout",
  "still_saving",
  "nothing_saved",
  "failed",
] as const;
export type SafetyProblem = (typeof SAFETY_PROBLEMS)[number];

const SAFETY_PROBLEM_TEXT: Record<SafetyProblem, readonly [ar: string, en: string]> = {
  no_folder: [
    arabic`مجلد المشروع غير موجود على الكمبيوتر.`,
    "The project folder is not on your computer.",
  ],
  empty_folder: [
    arabic`المجلد فارغ حتى الآن، فلا يوجد ما يُحفظ.`,
    "The folder is still empty, so there is nothing to save.",
  ],
  git_missing: [
    arabic`برنامج Git غير مثبّت على الكمبيوتر، وبدونه لا يمكن حفظ نسخة أمان.`,
    "Git is not installed on your computer, and safety copies need it.",
  ],
  too_large: [
    arabic`في المجلد ملفات أكثر مما تتسع له نسخة أمان.`,
    "The folder holds more files than a safety copy can take.",
  ],
  timeout: [
    arabic`استغرق حفظ النسخة وقتًا أطول من المسموح فتوقّف.`,
    "Saving the copy took too long and was stopped.",
  ],
  still_saving: [
    arabic`المجلد كبير، فيستمر الحفظ في الخلفية بضع دقائق. تظهر النسخة هنا عندما تكتمل.`,
    "The folder is large, so saving goes on in the background for some minutes. The copy shows up here when it is complete.",
  ],
  nothing_saved: [
    arabic`لم يُنسخ شيء: كل ما في المجلد ملفات أسرار أو ملفات كبيرة جدًا أو مقفلة.`,
    "Nothing was copied: the folder holds only secret, very large or locked files.",
  ],
  failed: [arabic`تعذّر حفظ النسخة.`, "The copy could not be saved."],
};

export function safetyProblemText(problem: SafetyProblem, ar: boolean): string {
  return SAFETY_PROBLEM_TEXT[problem][ar ? 0 : 1];
}

/** One earlier state of a project's files that can be brought back. */
export type SafetyPoint = { id: string; store: SafetyStore; createdAt: number; reason: string };

/** A coming moment as the owner reads it: the time, and the day when that is not today. */
export function ownerTime(ts: number, now: number, locale: "ar" | "en"): string {
  const sameDay = new Date(ts).toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn" : "en-US", {
    ...(sameDay ? {} : { weekday: "long", month: "long", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  }).format(ts);
}

/** Like `ownerTime`, and the next day is called by its short name. For a line of its own, not after "at". */
export function nearTime(ts: number, now: number, locale: "ar" | "en"): string {
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (new Date(ts).toDateString() !== tomorrow.toDateString()) return ownerTime(ts, now, locale);
  const clock = ownerTime(ts, ts, locale);
  return locale === "ar" ? arabic`غداً في ${clock}` : `tomorrow at ${clock}`;
}

export function safetyPointTime(createdAt: number, ar: boolean): string {
  return new Intl.DateTimeFormat(ar ? "ar-AE-u-nu-latn-ca-gregory" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(createdAt);
}

const SAFETY_REASON_TEXT: Record<string, readonly [ar: string, en: string]> = {
  owner_manual: [arabic`بطلب منك`, "at your request"],
  daily: [arabic`النسخة اليومية`, "the copy of the day"],
  autopilot_start: [arabic`قبل بدء الفريق`, "before the team started"],
  pre_overnight: [arabic`قبل عمل الليل`, "before the night"],
  pre_dispatch: [arabic`قبل بدء وكيل`, "before an agent started"],
  worktree_fallback: [arabic`قبل عمل وكيل داخل مجلد المشروع`, "before an agent worked in the project folder"],
  pre_merge_train: [arabic`قبل أن يدخل عمل جديد المشروع`, "before new work went into the project"],
  before_restore: [arabic`قبل استرجاع سابق`, "before an earlier restore"],
};

/** What a safety point was made for, in the owner's words. */
export function safetyReasonText(reason: string, ar: boolean): string {
  return (SAFETY_REASON_TEXT[reason] ?? [arabic`تلقائيًا`, "automatic"])[ar ? 0 : 1];
}

/** What was finished on one of the owner's days ("2026-12-28"), and how many questions reached them. */
export type QualityDay = { day: string; done: number; firstAttempt: number; questions: number };

export type BoardSnapshot = {
  schemaVersion: 2;
  locale: BoardLocale;
  gmThreadId: string | null;
  executiveOpsThreadId?: string | null;
  /** The project the owner chose last, in any window. Only the start value of the next window. */
  focusedProjectId: string | null;
  /** Merged project -> the project it went into. */
  mergedProjects?: Record<string, string>;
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
  /** What the owner pressed and is not carried out yet, the oldest first. */
  heldActions?: HeldAction[];
  /** What the managers propose to him, and what he has ordered, the newest first. */
  orders?: OwnerOrderCard[];
  /** The matters he wants to see again later. */
  postponed?: PostponedMatter[];
  signIns?: SignInNeeded[];
  /**
   * Where he stopped the work and somebody is still at it: a project, or null for those who serve all of them.
   * `left` is how many, null until somebody has looked; `stuck` how many of them did not stop after several tries.
   */
  stopping?: Array<{ projectId: string | null; left: number | null; stuck: number }>;
  phonePushSettings?: PhonePushSettings;
  overnightMission?: OvernightMissionState | null;
  morningHandover?: MorningHandoverReport | null;
  costSummary?: CostSummary;
  costSummaryByProject?: Record<string, CostSummary>;
  /** The last days, newest first. */
  qualityDays?: QualityDay[];
  /** When the board's own data was last copied. */
  boardCopyAt?: number;
  tasteProfile: TastePreference[];
  providerHealth: ProviderHealthEntry[];
  smartHarnessPolicy?: SmartHarnessPolicy;
  unifiedModelController?: UnifiedModelControllerState;
  /** Saved models that their provider has stopped offering; automatic work skips them. */
  noLongerOfferedModels?: Array<{ providerId: string; model: string }>;
  /** Models of the owner's lists whose quota is used up now, also while others of the provider run. */
  usedUpModels?: Array<{ providerId: string; model: string }>;
  /** Every model that may work stands at its highest effort. */
  modelsAtFullEffort?: boolean;
  allProjectsGmDefault?: AllProjectsGmDefaultConfig;
  chosenForAll?: ChoiceForAll;
  providerTelemetryUpdatedAt?: number | null;
  escalations: EscalationItem[];
  activity: ActivityEntry[];
  /** On the way to a window only: older finished tasks in short form. `openBoard` turns them into tasks. */
  finishedTasks?: FinishedTaskRow[];
  /** Sections that the answer to a click does not carry; the window keeps its own copy of them. */
  leftOut?: string[];
  /** Which state of the board this is: "<start of the plugin>.<number of the change>". */
  version?: string;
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
    heldActions: [],
    orders: [],
    postponed: [],
    signIns: [],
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
    escalations: [],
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

const BUILT_IN_NAMES_AR: Record<string, string> = {
  Plan: arabic`تخطيط`,
  Implement: arabic`تنفيذ`,
  Verify: arabic`فحص`,
  "Owner Review": arabic`مراجعة المالك`,
  "Executive GM": arabic`المدير التنفيذي`,
  Architect: arabic`المخطّط`,
  Builder: arabic`المنفّذ`,
  "QA Verifier": arabic`مدقّق الجودة`,
  Reviewer: arabic`المراجع`,
  Researcher: arabic`الباحث`,
  "مصمم UI/UX": arabic`مصمم الواجهات`,
  "مهندس DevOps": arabic`مهندس التشغيل`,
};

/** The names that steps and agents come with, in the owner's language. A name somebody gave stays as it is. */
export function ownName(name: string, ar: boolean): string {
  return (ar && BUILT_IN_NAMES_AR[name]) || name;
}

/** What the plugin itself writes about an agent. The agents read these texts as they stand here on the left. */
const BUILT_IN_WORK: Record<string, { ar: string; en: string }> = {
  "Plan & System Design": { ar: arabic`يخطّط العمل`, en: "Plans the work" },
  "Produces minimal, concrete plans, identifies risks, and splits tasks into testable subtasks.": {
    ar: arabic`يضع خططاً قصيرة، وينبّه إلى الأخطار، ويقسّم العمل إلى خطوات يمكن تجربتها.`,
    en: "Makes short plans, points out what could go wrong, and splits the work into steps that can be tried.",
  },
  "Implementation Engineer": { ar: arabic`يبني المطلوب`, en: "Builds what is asked for" },
  "Implements scoped changes cleanly in isolated git worktrees without touching unrelated code.": {
    ar: arabic`يغيّر المطلوب وحده في نسخة منفصلة، ولا يمسّ غيره.`,
    en: "Changes only what is asked for, in a copy of its own, and touches nothing else.",
  },
  "Tests & Evidence": { ar: arabic`يجرّب العمل`, en: "Tries out the work" },
  "Runs builds, tests, and checks; collects factual evidence and reports blockers honestly.": {
    ar: arabic`يشغّل العمل ويجرّبه، ويقول بصدق ما نجح وما لم ينجح.`,
    en: "Runs the work, tries it, and says honestly what works and what does not.",
  },
  "Code & Quality Reviewer": { ar: arabic`يراجع العمل قبل أن يصلك`, en: "Looks through the work before it reaches you" },
  "Audits diffs for correctness, regressions, security boundaries, and maintainability before owner approval.": {
    ar: arabic`يبحث في كل تغيير عن الأخطاء وعمّا يضرّ الأمان أو يعطّل ما كان يعمل.`,
    en: "Looks in every change for mistakes, for risks, and for things that worked before.",
  },
  "Discovery & Specs": { ar: arabic`يجمع المعلومات`, en: "Gathers what the team needs to know" },
  "Reads docs and repositories, summarizes findings concisely, and maps dependencies accurately.": {
    ar: arabic`يقرأ الشروح وملفات المشروع، ويلخّص ما يحتاجه الفريق.`,
    en: "Reads guides and the files of the project, and sums up what the team needs.",
  },
  "UI/UX Designer": { ar: arabic`يصمم الشاشات`, en: "Designs the screens" },
  "Interfaces, design systems, RTL/LTR layout, accessibility": {
    ar: arabic`شاشات واضحة بالعربية والإنجليزية، سهلة على كل الناس`,
    en: "Clear screens in Arabic and English that everybody can use",
  },
  "Mobile & Game Engineer": { ar: arabic`يبني تطبيقات الهاتف والألعاب`, en: "Builds phone apps and games" },
  "Android, iOS, Flutter, Unity, packaging, device verification": {
    ar: arabic`تطبيقات Android وiPhone والألعاب، وتجربتها على الأجهزة`,
    en: "Apps for Android and iPhone, games, and trying them on devices",
  },
  "Security Auditor": { ar: arabic`يفحص الأمان`, en: "Checks that it is safe" },
  "Auth isolation, IAM/OIDC, vulnerability audits, secret hygiene": {
    ar: arabic`تسجيل الدخول، وحماية البيانات وكلمات السر، والبحث عن الثغرات`,
    en: "Signing in, keeping data and passwords safe, and looking for weak spots",
  },
  "DevOps Engineer": { ar: arabic`يشغّل نسخ التجربة`, en: "Runs the versions for testing" },
  "Staging/preview deploys, CI/CD pipelines, reliability & ops": {
    ar: arabic`نسخ للتجربة، وفحص تلقائي، وتشغيل لا ينقطع`,
    en: "Versions for testing, automatic checks, and keeping things running",
  },
  "Idle after completing all assigned tasks.": { ar: arabic`أنهى كل أعماله.`, en: "It finished all its work." },
  "أنهى كل أعماله.": { ar: arabic`أنهى كل أعماله.`, en: "It finished all its work." },
};

/** The job of an agent, what it is good at or why it has left, in everyday words. What somebody else wrote stays as it is. */
export function ownWork(text: string, ar: boolean): string {
  const lane = /^Parallel .+ lane #(\d+) \(non-overlapping ownedPaths\)$/.exec(text)?.[1];
  if (lane) return ar ? arabic`رقم ${lane} في هذا العمل، وله ملفات غير ملفات زملائه` : `Number ${lane} for this job, with other files than the others`;
  return BUILT_IN_WORK[text]?.[ar ? "ar" : "en"] ?? text;
}

export { detectFirstWordDir };

/** How a text that the board shows runs. */
export const resolveTextDir = (text: string, locale: BoardLocale): "rtl" | "ltr" => shownTextDir(text, locale === "ar" ? "rtl" : "ltr");

/** How the words that he types run, and what is said in a chat: like the first of them. */
export const typedTextDir = (text: string, locale: BoardLocale): "rtl" | "ltr" => detectFirstWordDir(text, locale === "ar" ? "rtl" : "ltr");

/** The projects he works on: pinned, with a goal or with tasks. The first page keeps the others apart. */
export function startedProjects(
  projects: readonly ProjectProfile[],
  tasks: readonly { projectId: string | null }[],
): ProjectProfile[] {
  const withTasks = new Set(tasks.map((t) => t.projectId));
  return projects.filter((p) => p.pinned || p.ultimateGoal.trim() || withTasks.has(p.projectId));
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
  if (diffSec < 60) return locale === "ar" ? arabic`الآن` : "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return locale === "ar" ? arabic`${mins}د` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === "ar" ? arabic`${hours}س` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return locale === "ar" ? arabic`${days}ي` : `${days}d`;
  const months = Math.floor(days / 30);
  return locale === "ar" ? arabic`${months}ش` : `${months}mo`;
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
  return firstOverlappingPath(pathsA, pathsB) !== null;
}

function firstOverlappingPath(
  pathsA: readonly string[],
  pathsB: readonly string[],
): string | null {
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (pathCovers(a, b)) return a;
    }
  }
  return null;
}

const WRITING_STEP_RE =
  /\b(?:implement|build|code|coding|fix|develop|write|writing|refactor)|تنفيذ|بناء|برمجة|إصلاح|تطوير|كتابة/i;
const READING_STEP_RE =
  /\b(?:plan|verif|review|audit|test|qa\b|research|inspect)|تخطيط|خطة|تحقق|مراجعة|تدقيق|فحص|اختبار|بحث/i;

/** Planning and checking only read the project; any other step may change files. */
export function isWritingStep(step: Pick<PipelineStep, "name"> | null | undefined): boolean {
  const name = step?.name ?? "";
  return WRITING_STEP_RE.test(name) || !READING_STEP_RE.test(name);
}

export type PathClaim = { ownedPaths: readonly string[]; writes: boolean };

/**
 * Whether two tasks would touch the same files. `sharedFolder` = the project has no Git worktrees, so
 * all its agents work in one folder: a writing step that names no files then owns the whole folder
 * (`path` is null in that case).
 */
export function findPathClaimConflict(
  a: PathClaim,
  b: PathClaim,
  sharedFolder: boolean,
): { path: string | null } | null {
  const path = firstOverlappingPath(a.ownedPaths, b.ownedPaths);
  if (path !== null) return { path };
  const undeclared = a.ownedPaths.length === 0 || b.ownedPaths.length === 0;
  return sharedFolder && a.writes && b.writes && undeclared ? { path: null } : null;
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

type DependencyState = Pick<TaskItem, "id" | "stage" | "mergeStatus">;

/** Finished, and its work is where the next task starts from, or will not get there by itself. */
function isDependencyMet(dep: DependencyState): boolean {
  return dep.stage === "done" && !isMergeUnderWay(dep.mergeStatus);
}

export function getUnmetDependencies(
  task: Pick<TaskItem, "dependsOn">,
  taskById: ReadonlyMap<string, DependencyState>,
): string[] {
  const deps = task.dependsOn ?? [];
  if (deps.length === 0) return [];
  const unmet: string[] = [];
  for (const depId of deps) {
    const depTask = taskById.get(depId);
    if (depTask && !isDependencyMet(depTask)) {
      unmet.push(depId);
    }
  }
  return unmet;
}

export function isTaskWaitingOnDependencies(
  task: Pick<TaskItem, "stage" | "dependsOn">,
  allTasks: readonly DependencyState[],
): boolean {
  if (task.stage !== "backlog") return false;
  const deps = task.dependsOn ?? [];
  if (deps.length === 0) return false;
  const map = new Map<string, DependencyState>();
  for (const t of allTasks) map.set(t.id, t);
  return getUnmetDependencies(task, map).length > 0;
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
    // The queue on the board holds only the latest merges.
    mergedCount: tasks.filter((t) => t.mergeStatus === "merged").length,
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

/** What he has chosen for all projects at once. A project that comes later begins with it. */
export type ChoiceForAll = {
  autonomyMode?: AutonomyMode;
  designAutopilot?: boolean;
  policy?: Partial<ExecutionCapabilityPolicy>;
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
    autoAnswerRoutineQuestions: true,
    autoContinuePrematureIdle: isFull,
    neverEscalateCodeBugsToHuman: true,
    allowStagingDeploys: isFull,
  };
}

/**
 * Who settles what is none of the owner's own decisions: the team, in every mode, unless he has said that
 * he wants to be asked about everything.
 */
export function teamDecides(project: Pick<ProjectProfile, "capabilityPolicy"> | null | undefined): boolean {
  return project?.capabilityPolicy?.autoAnswerRoutineQuestions !== false;
}

/** In full autonomy nobody asks him for his computer, unless he has said that he wants to see every permission. */
export function goesOnWithoutComputer(
  project: Pick<ProjectProfile, "autonomyMode" | "capabilityPolicy"> | null | undefined,
): boolean {
  return project?.autonomyMode === "full_autonomous" && project.capabilityPolicy?.autoApproveSafeInteractions !== false;
}

const STRICTEST_FIRST = ["accept-edits", "auto", "full"] as const;

export type GrantedPermission = (typeof STRICTEST_FIRST)[number];

/** The strictest of these permissions. Empty values and "inherit" say nothing. */
export function strictestPermission(
  ...modes: ReadonlyArray<string | null | undefined>
): GrantedPermission | undefined {
  return STRICTEST_FIRST.find((mode) => modes.includes(mode));
}

/** What an agent may really do without asking: the strictest of its seat, the project's own setting and the computer. */
export function permissionInUse(
  seat: string | null | undefined,
  project: Pick<ProjectProfile, "autonomyMode" | "capabilityPolicy" | "ownPermissionMode"> | null | undefined,
  computer: string | null | undefined,
): GrantedPermission | undefined {
  const policy = project && (project.capabilityPolicy ?? defaultCapabilityPolicyForMode(project.autonomyMode));
  // A name that is not known here, such as the older "workspace-write", counts as the strictest.
  const own = seat && seat !== "inherit" ? (strictestPermission(seat) ?? "accept-edits") : undefined;
  const asked = own ?? strictestPermission(policy?.defaultPermissionMode);
  return asked && strictestPermission(asked, project?.ownPermissionMode, computer);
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
  /** Error that ended the agent's turn while this card was open. */
  agentError?: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
};

/** A sign-in that only the owner can do, because a provider or service that his teams use has signed him out. */
export type SignInNeeded = {
  /** The same as long as he is signed out. */
  id: string;
  kind: "provider" | "service";
  /** What the sign-in is asked for with: the id of the provider, or the name of the service in Cloudroom. */
  ref: string;
  name: string;
  since: number;
  /** For a provider: no other model of his can work now, so everything that needs one waits for this. */
  stopsAll: boolean;
  /** For a service: the tasks that wait for it. */
  taskIds: string[];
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
  /** Only he may allow this, so his yes is asked for twice. */
  ownerGate?: ConfirmedMatter;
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
  onMergeConflict: false,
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

/** The settings of a project that a night may change. */
export type NightProjectSettings = Partial<
  Pick<
    ProjectProfile,
    | "autonomyMode"
    | "status"
    | "autoAdvancePipeline"
    | "autopilotEnabled"
    | "autoResearchBeforeHuman"
    | "verifyCommands"
    | "scheduledQaIntervalHours"
  >
>;

export type NightQuietHours = {
  quietHoursEnabled: boolean;
  quietStartHour: number;
  quietEndHour: number;
};

/** What a night changed and has not put back yet. A value comes back only while it is still the night's. */
export type NightChanges = {
  phone: { before: NightQuietHours; night: NightQuietHours } | null;
  projects: { projectId: string; before: NightProjectSettings; night: NightProjectSettings }[];
  /** True for a setting of Cloudroom itself that was off and that the night turned on. */
  autoCompact: boolean;
  keepAwake: boolean;
};

export type OvernightMissionState = {
  active: boolean;
  /** Only on the board: the owner has stopped the work, and the night goes on when he resumes it. */
  stopped?: boolean;
  /** Also tells one night from another. */
  startedAt: number | null;
  endedAt: number | null;
  /** When the night ends by itself. */
  wakeAt?: number;
  changed?: NightChanges | null;
  /** What the owner should know about the start or the end; shown until he has read it. */
  warnings?: string[];
  wakeUpHour: number;
  keepAwakeStatus: string;
  /** Whether the owner wanted it for this night. `warnings` says when it could not be turned on. */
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

/** The final checks of a project: it has none, they wait for their turn, they run, or they are over. */
export const MORNING_CHECK_STATES = ["none", "waiting", "running", "done"] as const;
export type MorningCheckState = (typeof MORNING_CHECK_STATES)[number];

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
  checks?: MorningCheckState;
  checkpointSha: string | null;
  checkpointRef: string | null;
  canRollback: boolean;
  tokensToday: number;
  estimatedCreditsToday: number;
  quarantinedTasks: MorningHandoverIssueItem[];
  humanWalls: MorningHandoverIssueItem[];
  /** All open issues; the two lists hold at most 40 each. */
  openIssueCount?: number;
};

export type MorningHandoverReport = {
  generatedAt: number;
  /** When the owner opened it. Empty again as soon as there is something new in it. */
  readAt?: number | null;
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
  /** The day on which the owner resumed the project although its budget was used up. */
  resumedOn?: string;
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

/** Tokens here are new ones: without what a model read again from its cache. The day is the owner's (local-day.ts). */
export type CostSummary = {
  todayTokens: number;
  todayCredits?: number;
  totalTokens: number;
  /** With what the models read again from their cache. Information only: neither budget nor cost use it. */
  allTokens?: number;
  estimatedCredits: number;
  dailyLimit: number | null;
  budgetUsedPct: number | null;
  /** A day of work here at the median. Absent until there are 2 earlier ones. */
  usualDayTokens?: number;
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

/**
 * Display-only: turns a Markdown goal into one line of plain text for compact
 * cards. Strips headings, quotes, list markers, links, inline code and
 * emphasis markers. Leaves `#` and `*` inside words alone (C#, 5*3).
 * Never use it to rewrite the stored goal.
 */
export function markdownToPlainText(text: string): string {
  const L = "\\p{L}\\p{N}";
  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^(?:>\s?)+/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/\s+#+\s*$/, "")
        .replace(/^(?:[-*+]|\d+[.)])\s+/, ""),
    )
    .filter((line) => line && !/^(?:[-*_]\s*){3,}$/.test(line))
    .join(" ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]+?)`+/g, "$1")
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "$1")
    .replace(new RegExp(`(^|[^${L}_])__(?=\\S)(.*?\\S)__(?![${L}_])`, "gu"), "$1$2")
    .replace(new RegExp(`(^|[^${L}*])\\*(?=\\S)([^*]*?\\S)\\*(?![${L}*])`, "gu"), "$1$2")
    .replace(new RegExp(`(^|[^${L}_])_(?=\\S)([^_]*?\\S)_(?![${L}_])`, "gu"), "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}
