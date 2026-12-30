import path from "node:path";
import type Database from "better-sqlite3";
import { isHeldByOwner, isParkedTask, OWNER_GATE_CATEGORIES, type OwnerGateCategory } from "../shared/governance-policy";
import { OWNER_ANSWER_INTENTS, type OwnerAnswerIntent } from "../shared/owner-answer-intent";
import { answerInWords, type HisPress } from "../shared/owner-meaning";
import { cutAtWord } from "../shared/cut-text";
import { AGENT_LIMITS, FIELD_LIMITS, SHOWN } from "../shared/field-limits";
import { isolated } from "../shared/isolated";
import { sayInBoardLanguage } from "./board-language";
import { cleanFreeText, redactSensitiveText } from "./redaction";
import { heldKey, HOLD_MS, type HeldAction, type HeldActionKind, type PostponedMatter } from "../shared/held-action";
import { PRESSED_SETTINGS, type PressedSetting, type PressedValue } from "../shared/common-choice";
import { keptOrders, orderCards, type OwnerOrder } from "../shared/owner-order";
import { localDayKey, nextLocalMidnight } from "../shared/local-day";
import { ownerQueue } from "../shared/owner-queue";
import {
  CHANGE_REQUEST_SEATS,
  NEW_REVIEW_STATE,
  changeRequestLabel,
  evidenceThreadKey,
  type EvidenceOrigin,
  type Submission,
  type TaskReviewState,
} from "./review-rounds";
import {
  findTaskStartWait,
  implementStepIndex,
  keepFeedback,
  loadStartBoard,
  type TaskStartState,
} from "./task-start";
import {
  MAX_PROVIDER_BLOCK_MS,
  getOrdinaryWorkExclusion,
  knownQuotaResetAt,
  getModelListsVersion,
  listNoLongerOffered,
} from "./provider-telemetry";
import { allAtFullEffort } from "./model-order";
import { quotaExhaustedUntilMs } from "./unified-model-controller";
import { IMAGE_EXTENSIONS, extractFileExtension, isSafeAbsoluteLocalPath, isSensitiveLocalFile } from "./evidence-media";
import {
  AUTONOMY_MODES,
  CAPABILITY_PERMISSION_MODES,
  DEFAULT_AGENT_SEATS,
  DEFAULT_ALL_PROJECTS_GM_DEFAULT,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  MAX_CONCURRENT_SWARMS_CAP,
  DEFAULT_PHONE_PUSH_SETTINGS,
  DEFAULT_PIPELINE_TEMPLATES,
  DEFAULT_PROJECT_BUDGET_POLICY,
  DEFAULT_SMART_HARNESS_POLICY,
  DEFAULT_UNIFIED_MODEL_CONTROLLER_STATE,
  MAX_ACTIVE_PROJECT_SEATS,
  MERGE_QUEUE_STATUSES,
  TASK_MERGE_STATUSES,
  PROJECT_PAUSE_REASONS,
  SAFETY_PROBLEMS,
  SAFETY_STORES,
  clampPct,
  classifyTaskRisk,
  computeOrchestrationScorecard,
  defaultCapabilityPolicyForMode,
  detectDependencyCycle,
  doOwnedPathsOverlap,
  hisPressSchema,
  interactionResponsePayloadSchema,
  isMergeUnderWay,
  makeId,
  resolveSeatRoleKey,
  sanitizeAllProjectsGmDefault,
  sanitizeInteractionUiSpec,
  sanitizeModelPool,
  sanitizeSmartHarnessPolicy,
  type ActivityEntry,
  type AgentMessageItem,
  type AgentMessageKind,
  type AgentSeat,
  type AgentSeatThread,
  type AllProjectsGmDefaultConfig,
  type ApprovalSource,
  type AutoApproveRiskCap,
  type AutonomyMode,
  type BlockedKind,
  type BoardLocale,
  type BoardSnapshot,
  type CostByModelEntry,
  type CostSummary,
  type CriticVerdict,
  type DecisionCard,
  type DecisionCategory,
  type InteractionResponsePayload,
  type InteractionUiSpec,
  type DesignOption,
  type EscalationAttempt,
  type EscalationItem,
  type EscalationLevel,
  type EscalationResolver,
  type EvidenceAttachment,
  type EvidenceItem,
  type EvidenceKind,
  type ChoiceForAll,
  type ExecutionCapabilityPolicy,
  type ExecutionReceipt,
  type HandoffPacket,
  type HumanOnlyReason,
  type IntakeStatus,
  type LessonTriggerKind,
  type MergePolicy,
  type MergeQueueItem,
  type MergeQueueStatus,
  type TaskMergeStatus,
  type MilestoneItem,
  type MilestoneStatus,
  type IgnoredModelChoice,
  type ModelChoiceEntry,
  type ModelMode,
  type ModelOutcomeStat,
  type MorningHandoverReport,
  type OvernightMissionState,
  type OwnerDirective,
  type OwnerDirectiveActionKind,
  type OwnerKind,
  type PhonePushSettings,
  type PipelineTemplate,
  type PoolStrategy,
  type ProjectBudgetPolicy,
  type ProjectGmMode,
  type ProjectLesson,
  type ProjectMemory,
  type ProjectMemorySourceThread,
  type ProjectModels,
  type ProjectProfile,
  type ProjectReferenceImage,
  type ProjectSeatMode,
  type ProjectSeatOverride,
  type ProjectPauseReason,
  type ProjectStatus,
  type ProviderAccountQuota,
  type ProviderHealthEntry,
  type ProviderHealthStatus,
  type ProviderPacingRegime,
  type ProviderWindowQuota,
  type PublishedSiteInfo,
  type ResearchSolution,
  type ResearchStatus,
  type ReviewLane,
  type RiskLevel,
  type SafetyProblem,
  type SafetyStore,
  type SeatHirer,
  type SeatLifecycleStatus,
  type SeatScope,
  type SelectionMode,
  type SignInNeeded,
  type SmartHarnessPolicy,
  type SubtaskItem,
  type SubtaskStatus,
  type TakeoverKind,
  type TakeoverSession,
  type TakeoverStatus,
  type TaskItem,
  type TaskStage,
  type TaskStartWait,
  type TaskTournamentState,
  type TastePreference,
  type ThreadVisibility,
  type UnifiedModelControllerState,
} from "../shared/model";

const LEGACY_KV_KEY = "state:v1";
const POSTPONED_KEY = "owner_postponed";
const SIGN_INS_KEY = "owner_sign_ins";
const OWNER_ORDERS_KEY = "owner_orders";
const USUAL_DAY_LOOKS_BACK_MS = 30 * 24 * 60 * 60_000;
/** Of one thing that he said. More of it is not kept, and whoever compares something with it hears that. */
const MOST_CHARS_HE_SAYS = 8_000;
/** So long after the board first hears a message Cloudroom may put it into the queue. */
const QUEUED_WITHIN_MS = 60_000;
/**
 * A message that is nothing but one word with digits or signs in it, or many words tied together, as he types it when an
 * agent asks for a password. Words with the marks of a sentence between them are speech: "Don't!", "لا..توقف".
 */
const isMaybeSecret = (text: string) =>
  /^\S{4,}$/u.test(text) &&
  (/[^\p{L}\p{M}\p{Extended_Pictographic}\u200d\ufe0f'’"“”«».,،;؛:!?؟…()/–—-]/u.test(text) || (text.match(/\p{L}[./–—-]+(?=\p{L})/gu) ?? []).length > 2);
const NOT_KEPT = "(One word that may be a password, a code or an amount. It is not kept: whatever depends on it is new to him.)";
const LONGEST_POSTPONED_MS = 90 * 24 * 60 * 60_000;
/** So long the board knows when a matter came back to him. */
const CAME_BACK_KEPT_MS = 24 * 60 * 60_000;
/** `told`: its manager knows when the owner answers. `back`: that time has come, and he has heard of it. */
type PostponedMark = "told" | "back";

/**
 * Entries of a project that record a saved setting or the plugin's own upkeep. Everything else is
 * work and moves the project up in lists that show the newest work first.
 */
const NOT_WORK_ACTIVITY = [
  "autonomy_updated",
  "full_permission_given",
  "gm_model_switched",
  "project_found",
  "project_hidden",
  "project_models_copied",
  "project_paused",
  "project_removed",
  "project_resumed",
  "project_seat_model_reset",
  "project_seat_model_updated",
  "project_seats_bulk_updated",
  "project_started_again",
  "project_unhidden",
  "project_updated",
  "auto_advance_restored",
  "autonomous_project_auto_healed",
  "git_safety_checkpoint",
  "gm_stray_threads_retired",
  "gm_thread_rotated_for_tools",
  "left_over_work_dropped",
  "left_over_work_reported",
  "legacy_holds_migrated",
  "night_mode_ended",
  "night_mode_given",
  "old_folders_cleaned_up",
  "project_memory_synced",
  "safety_copy_missing",
  "workspace_put_away",
];

type LegacyGoal = {
  id: string;
  title: string;
  details?: string;
  status?: string;
  priority?: number;
  order?: number;
  projectId?: string | null;
  createdAt?: number;
  updatedAt?: number;
};

type LegacyChecklistItem = {
  id: string;
  title: string;
  notes?: string;
  owner?: string;
  status?: string;
  goalId?: string | null;
  threadId?: string | null;
  projectId?: string | null;
  createdAt?: number;
  updatedAt?: number;
};

type LegacyDecision = {
  id: string;
  prompt: string;
  options?: string[];
  status?: string;
  answer?: string | null;
  threadId?: string | null;
  goalId?: string | null;
  createdAt?: number;
  answeredAt?: number | null;
};

export type CloudroomProjectRow = {
  id: string;
  name: string;
  kind?: "standard" | "personal";
  gitRemoteUrl?: string | null;
  sources?: ReadonlyArray<{ path?: string; isDefault?: boolean; type?: string }>;
};

/** Stands for the projects that come later, among the settings that are still coming. */
export const LATER_PROJECTS = "";
/** A setting that he has pressed and that does not count yet, because he can still take it back. */
export type ComingSetting = { projectId: string; setting: PressedSetting; value: PressedValue; press: string; dueAt: number };

/** Settings key of what he has chosen for all projects at once. */
const FOR_NEW_PROJECTS = "choice_for_new_projects";

/** A provider block that came without a reset time is only a guess: it ends by itself after this. */
const UNDATED_PROVIDER_BLOCK_MS = 10 * 60_000;

/** Settings key: since when the plugin checks that the work of finished tasks has arrived in the project. */
export const WORK_CHECKED_SINCE = "work_checked_since";

/** Settings key: the branches of a project with work that its main branch does not have. */
export const leftOverWorkKey = (projectId: string): string => `left_over_work:${projectId}`;
/** The owner pressed stop in a project and has not gone on since; see `project-stop.ts`. */
export const STOP_WANTED_KEY = "stop_wanted:";

/** A folder that a task has worked in, with its branch; `branchName` is empty while nobody knows it. */
export type TaskWorkspace = {
  taskId: string;
  projectId: string;
  environmentId: string;
  branchName: string;
  firstUsedAt: number;
  lastUsedAt: number;
  /** It lost a comparison of two attempts, so its work is not meant for the project. */
  discarded: boolean;
  /** Its task was finished before the plugin checked whether work arrives. */
  fromBefore: boolean;
  /** When its chats were put away, so that Cloudroom could remove the folder. */
  tidiedAt: number | null;
};

/** A card or a proof that shows files, with their full paths. */
export type EntryWithFiles = { kind: "evidence" | "decision"; id: string; taskId: string | null; files: string[] };

type ProviderBlockRow = {
  provider_id: string;
  resets_at_ms: number | null;
  updated_at: number;
  windows_json: string | null;
};

/** End of a blocked provider_health row; null once the cooldown and every full window are over. */
function providerBlockEndsAt(row: ProviderBlockRow, now: number): number | null {
  let windows: unknown = null;
  try {
    windows = JSON.parse(row.windows_json || "[]");
  } catch {
    // Unreadable quota windows cannot prolong a block.
  }
  const quotaBackAt = Array.isArray(windows)
    ? knownQuotaResetAt(row.provider_id, windows as ProviderWindowQuota[], now)
    : null;
  const end = Math.max(row.resets_at_ms || row.updated_at + UNDATED_PROVIDER_BLOCK_MS, quotaBackAt ?? 0);
  return end > now ? end : null;
}

type BoardRow = { raw: Record<string, unknown>; row: object };

function isSameRow(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const column in b) if (a[column] !== b[column]) return false;
  return true;
}

/** Board rows are shared, so a test fails at the place that changes one instead of taking a copy. */
function sharedRow<T extends object>(row: T): T {
  return process.env.VITEST ? Object.freeze(row) : row;
}

/** It ends with open work, a new goal or a new start, so the owner is asked at most once about the same result. */
export type FinalRound = {
  doneCount: number;
  /** How often the project manager was asked to compare the result with the goal. */
  audits: number;
  lastAuditAt: number;
  /** The question to the owner, also after he has answered it. */
  decisionId: string | null;
  /** What the project manager reported, shown under the question. */
  summary?: string | null;
  /** He put the answer off: when he is asked again. */
  askAgainAt?: number;
};

/** Clicks on the same setting within this time are one change. */
const SAME_SETTING_MS = 10 * 60_000;
/** His page tells for 3 days what he has allowed or refused (`past` in `ownerQueue`). */
const PERMISSION_TOLD_MS = 3 * 24 * 60 * 60_000;

export class ExecutiveCenterDb {
  private readonly db: Database.Database;
  private lastSnapshotUpdatedAt = 0;
  private registeredPathsVersion = 0;
  private registeredPathsCache: { version: number; paths: string[]; imagePaths: string[] } | null = null;
  private activityInsertCounter = 0;
  private lastBoard: { key: string; readAt: number; validUntil: number; board: BoardSnapshot } | null = null;
  private readonly boardRows = new Map<string, Map<string, BoardRow>>();
  private projectTasks: { written: string; lists: Map<string, TaskItem[]> } = { written: "", lists: new Map() };
  private boardTaskColumns = "";

  constructor(database: Database.Database) {
    this.db = database;
    this.init();
  }

  private init(): void {
    this.db.pragma("foreign_keys = ON");
    try {
      const dbName = String((this.db as unknown as { name?: string }).name ?? "");
      if (dbName && dbName !== ":memory:") {
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("synchronous = NORMAL");
      }
      this.db.pragma("busy_timeout = 5000");
    } catch {
      // Ignore pragma failures on restricted/read-only/in-memory handles.
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS board_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_profiles (
        project_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'standard',
        git_remote_url TEXT,
        ultimate_goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        default_pipeline_template_id TEXT NOT NULL DEFAULT 'pipe_standard',
        auto_advance_pipeline INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS milestones (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        order_index INTEGER NOT NULL DEFAULT 0,
        target_date TEXT,
        status TEXT NOT NULL DEFAULT 'planned',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_seats (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        specialty TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT '#4d88f7',
        avatar_kind TEXT NOT NULL DEFAULT 'capsule',
        hat TEXT NOT NULL DEFAULT 'none',
        provider_id TEXT,
        model TEXT,
        reasoning_level TEXT,
        permission_mode TEXT,
        is_gm INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pipeline_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        milestone_id TEXT,
        title TEXT NOT NULL,
        target_outcome TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        assigned_seat_id TEXT,
        owner_kind TEXT NOT NULL DEFAULT 'agent',
        stage TEXT NOT NULL DEFAULT 'backlog',
        priority INTEGER NOT NULL DEFAULT 2,
        progress_pct INTEGER NOT NULL DEFAULT 0,
        pipeline_template_id TEXT NOT NULL DEFAULT 'pipe_standard',
        current_step_index INTEGER NOT NULL DEFAULT 0,
        active_thread_id TEXT,
        environment_id TEXT,
        branch_name TEXT,
        thread_visibility TEXT NOT NULL DEFAULT 'hidden',
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subtasks (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        owner_kind TEXT NOT NULL DEFAULT 'agent',
        assigned_seat_id TEXT,
        status TEXT NOT NULL DEFAULT 'todo',
        progress_pct INTEGER NOT NULL DEFAULT 0,
        evidence_summary TEXT NOT NULL DEFAULT '',
        order_index INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS evidence_items (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        subtask_id TEXT,
        author_seat_id TEXT,
        kind TEXT NOT NULL DEFAULT 'report',
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        task_id TEXT,
        prompt TEXT NOT NULL,
        choices_json TEXT NOT NULL,
        recommendation TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        answer TEXT,
        created_at INTEGER NOT NULL,
        answered_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS activity_log (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        task_id TEXT,
        actor_seat_id TEXT,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_thread ON tasks(active_thread_id);
      CREATE INDEX IF NOT EXISTS idx_subtasks_task ON subtasks(task_id);
      CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence_items(task_id);
      CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id);
      CREATE INDEX IF NOT EXISTS idx_activity_log_created_at ON activity_log(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_evidence_items_created_at ON evidence_items(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_decisions_created_at ON decisions(created_at DESC);
    `);

    // Non-destructive v2.1 column upgrades for existing data.db files
    this.ensureColumn("decisions", "ui_spec_json", "TEXT");
    this.ensureColumn("decisions", "response_payload_json", "TEXT");
    this.ensureColumn("project_profiles", "gm_mode", "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn("project_profiles", "gm_provider_id", "TEXT");
    this.ensureColumn("project_profiles", "gm_model", "TEXT");
    this.ensureColumn("project_profiles", "gm_reasoning_level", "TEXT");
    this.ensureColumn("project_profiles", "gm_permission_mode", "TEXT");
    this.ensureColumn("project_profiles", "gm_model_pool_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("project_profiles", "gm_pool_strategy", "TEXT NOT NULL DEFAULT 'priority_fallback'");
    this.ensureColumn("project_profiles", "own_models_json", "TEXT");
    this.ensureColumn("project_profiles", "gm_thread_id", "TEXT");
    this.ensureColumn("project_profiles", "autopilot_enabled", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("project_profiles", "use_swarm_by_default", "INTEGER NOT NULL DEFAULT 1");
    // The owner chooses between designs himself since version 1.1.0. The older column "design_autopilot"
    // held a default that he never chose.
    this.ensureColumn("project_profiles", "designs_by_team", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "has_design_reference", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "intake_status", "TEXT NOT NULL DEFAULT 'idle'");
    this.ensureColumn("project_profiles", "autonomy_mode", "TEXT NOT NULL DEFAULT 'supervised'");
    this.ensureColumn("project_profiles", "auto_approve_max_risk", "TEXT NOT NULL DEFAULT 'medium'");
    this.ensureColumn("project_profiles", "max_concurrent_swarms", `INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_CONCURRENT_SWARMS}`);
    this.ensureColumn("project_profiles", "max_auto_revisions", "INTEGER NOT NULL DEFAULT 2");
    this.ensureColumn("project_profiles", "paused_by_owner", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "auto_publish_site_on_milestone", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "project_gm_ops_thread_id", "TEXT");
    this.ensureColumn("project_profiles", "auto_research_before_human", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("project_profiles", "source_path", "TEXT");
    this.ensureColumn("project_profiles", "hidden", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "left_over_branches", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "gm_thread_tools_fingerprint", "TEXT");
    this.ensureColumn("project_profiles", "project_gm_ops_tools_fingerprint", "TEXT");

    this.ensureColumn("evidence_items", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("evidence_items", "highlights_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("evidence_items", "caveats_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("evidence_items", "for_owner", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("evidence_items", "origin", "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn("tasks", "use_swarm", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("tasks", "swarm_max_agents", "INTEGER NOT NULL DEFAULT 4");
    this.ensureColumn("tasks", "risk_level", "TEXT NOT NULL DEFAULT 'low'");
    this.ensureColumn("tasks", "approval_source", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tasks", "review_lane", "TEXT NOT NULL DEFAULT 'owner'");
    this.ensureColumn("tasks", "approved_by_seat_id", "TEXT");
    this.ensureColumn("tasks", "approval_audit_note", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tasks", "review_lane_entered_at", "INTEGER");
    this.ensureColumn("tasks", "blocked_kind", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tasks", "blocked_reason", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tasks", "auto_revision_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("tasks", "critic_verdict", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tasks", "critic_summary", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tasks", "last_heartbeat_at", "INTEGER");
    this.ensureColumn("tasks", "human_only_reason", "TEXT");
    this.ensureColumn("tasks", "human_only_justification", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("tasks", "finished_at", "INTEGER");
    this.ensureColumn("subtasks", "human_only_reason", "TEXT");
    this.ensureColumn("subtasks", "human_only_justification", "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn("agent_seats", "model_mode", "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn("agent_seats", "model_pool_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("agent_seats", "pool_strategy", "TEXT NOT NULL DEFAULT 'priority_fallback'");
    this.ensureColumn("agent_seats", "pool_cursor", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agent_seats", "scope", "TEXT NOT NULL DEFAULT 'global'");
    this.ensureColumn("agent_seats", "project_id", "TEXT");
    this.ensureColumn("agent_seats", "lifecycle_status", "TEXT NOT NULL DEFAULT 'active'");
    this.ensureColumn("agent_seats", "hired_by", "TEXT NOT NULL DEFAULT 'system'");
    this.ensureColumn("agent_seats", "hire_reason", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("agent_seats", "retire_reason", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("agent_seats", "auto_retire_when_idle", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("agent_seats", "retired_at", "INTEGER");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_seats_scope_project ON agent_seats(scope, project_id, lifecycle_status);",
    );

    this.ensureColumn("decisions", "selection_mode", "TEXT NOT NULL DEFAULT 'single'");
    this.ensureColumn("decisions", "recommended_choices_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("decisions", "allow_manual", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("decisions", "category", "TEXT NOT NULL DEFAULT 'requirements'");
    this.ensureColumn("decisions", "selected_choices_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("decisions", "manual_answer", "TEXT");
    this.ensureColumn("decisions", "blocking", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("decisions", "design_options_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("decisions", "details", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("decisions", "sent_back_at", "INTEGER");
    this.ensureColumn("decisions", "applied_choice", "TEXT");
    this.ensureColumn("decisions", "gm_delivery_pending", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("decisions", "choice_intents_json", "TEXT");
    this.ensureColumn("decisions", "owner_gate", "TEXT");
    this.ensureColumn("decisions", "needs_words_json", "TEXT");
    this.ensureColumn("decisions", "pressed_json", "TEXT");
    this.ensureColumn("decisions", "look_of", "TEXT");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS taste_preferences (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        trait TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'design',
        weight INTEGER NOT NULL DEFAULT 1,
        evidence TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_taste_project ON taste_preferences(project_id);

      CREATE TABLE IF NOT EXISTS provider_health (
        provider_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'unknown',
        used_percent INTEGER,
        resets_at_ms INTEGER,
        reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS executive_briefs (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        summary TEXT NOT NULL,
        highlights_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_briefs_project ON executive_briefs(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS escalations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        worker_thread_id TEXT,
        level TEXT NOT NULL DEFAULT 'project_gm',
        obstacle_summary TEXT NOT NULL,
        raw_details TEXT NOT NULL DEFAULT '',
        attempts_json TEXT NOT NULL DEFAULT '[]',
        l1_attempts INTEGER NOT NULL DEFAULT 0,
        l2_attempts INTEGER NOT NULL DEFAULT 0,
        plain_summary TEXT NOT NULL DEFAULT '',
        why_human_needed TEXT NOT NULL DEFAULT '',
        recommended_action TEXT NOT NULL DEFAULT '',
        choices_json TEXT NOT NULL DEFAULT '[]',
        research_status TEXT NOT NULL DEFAULT 'idle',
        research_thread_id TEXT,
        research_solutions_json TEXT NOT NULL DEFAULT '[]',
        resolution_summary TEXT NOT NULL DEFAULT '',
        resolved_by TEXT NOT NULL DEFAULT 'none',
        level_entered_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_escalations_project ON escalations(project_id, level);
      CREATE INDEX IF NOT EXISTS idx_escalations_task ON escalations(task_id, level);
      CREATE INDEX IF NOT EXISTS idx_escalations_updated_at ON escalations(updated_at DESC);

      CREATE TABLE IF NOT EXISTS owner_directives (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        task_id TEXT,
        source_kind TEXT NOT NULL,
        source_id TEXT,
        action_kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '',
        supersedes_prior INTEGER NOT NULL DEFAULT 1,
        undone INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_directives_proj_ts ON owner_directives(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_owner_directives_task_ts ON owner_directives(task_id, created_at DESC);
    `);
    this.ensureColumn("owner_directives", "came_from", "TEXT");
    this.ensureColumn("owner_directives", "his_words", "TEXT");
    this.ensureColumn("escalations", "ui_spec_json", "TEXT");
    this.ensureColumn("escalations", "response_payload_json", "TEXT");
    this.ensureColumn("escalations", "choice_intents_json", "TEXT");
    this.ensureColumn("escalations", "sent_back_at", "INTEGER");
    this.ensureColumn("escalations", "owner_gate", "TEXT");
    this.ensureColumn("escalations", "needs_words_json", "TEXT");
    this.ensureColumn("escalations", "pressed_json", "TEXT");
    this.db.exec(`

      CREATE TABLE IF NOT EXISTS project_seat_overrides (
        project_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        model_mode TEXT NOT NULL DEFAULT 'inherit',
        model_pool_json TEXT NOT NULL DEFAULT '[]',
        pool_strategy TEXT NOT NULL DEFAULT 'priority_fallback',
        permission_mode TEXT,
        pool_cursor INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, seat_id)
      );
      CREATE INDEX IF NOT EXISTS idx_proj_seat_ov_project ON project_seat_overrides(project_id);

      CREATE TABLE IF NOT EXISTS project_reference_images (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        label TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'image',
        url TEXT,
        note_text TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        original_filename TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proj_ref_img_project ON project_reference_images(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_seat_threads (
        seat_id TEXT NOT NULL,
        project_scope TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        tools_fingerprint TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (seat_id, project_scope)
      );
      CREATE INDEX IF NOT EXISTS idx_seat_threads_thread ON agent_seat_threads(thread_id);

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        from_seat_id TEXT,
        from_name TEXT NOT NULL DEFAULT '',
        from_thread_id TEXT,
        to_seat_id TEXT,
        to_thread_id TEXT,
        task_id TEXT,
        kind TEXT NOT NULL DEFAULT 'direct',
        body TEXT NOT NULL,
        hop_depth INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_messages_proj_ts ON agent_messages(project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_messages_pair ON agent_messages(project_id, from_seat_id, to_seat_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_messages_created_at ON agent_messages(created_at DESC);

      CREATE TABLE IF NOT EXISTS project_memory (
        project_id TEXT PRIMARY KEY,
        achieved_work_json TEXT NOT NULL DEFAULT '[]',
        architecture_notes_json TEXT NOT NULL DEFAULT '[]',
        user_preferences_json TEXT NOT NULL DEFAULT '[]',
        do_not_break_json TEXT NOT NULL DEFAULT '[]',
        pinned_owner_rules TEXT NOT NULL DEFAULT '',
        source_threads_json TEXT NOT NULL DEFAULT '[]',
        git_head_sha TEXT,
        git_branch TEXT,
        checkpoint_ref TEXT,
        checkpoint_sha TEXT,
        checkpoint_created_at INTEGER,
        source_fingerprint TEXT NOT NULL DEFAULT '',
        synced_at INTEGER NOT NULL DEFAULT 0,
        used_ai INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.ensureColumn("project_memory", "board_facts_json", "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn("project_memory", "safety_store", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("project_memory", "safety_problem", "TEXT NOT NULL DEFAULT ''");

    this.ensureColumn("project_reference_images", "kind", "TEXT NOT NULL DEFAULT 'image'");
    this.ensureColumn("project_reference_images", "url", "TEXT");
    this.ensureColumn("project_reference_images", "note_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("project_reference_images", "file_size", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_reference_images", "original_filename", "TEXT NOT NULL DEFAULT ''");

    // Orchestration v2.0 non-destructive migrations
    this.ensureColumn("project_profiles", "verify_commands_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("project_profiles", "merge_policy", "TEXT NOT NULL DEFAULT 'auto_local'");
    this.ensureColumn("project_profiles", "best_of_two_enabled", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "auto_compact_pct", "INTEGER NOT NULL DEFAULT 75");

    // Orchestration v3.0 non-destructive migrations
    this.ensureColumn("project_profiles", "capability_policy_json", "TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS takeover_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'waiting_human',
        summary TEXT NOT NULL DEFAULT '',
        instructions_ar TEXT NOT NULL DEFAULT '',
        instructions_en TEXT NOT NULL DEFAULT '',
        target_url TEXT,
        browser_tab_id TEXT,
        desktop_app_name TEXT,
        terminal_id TEXT,
        interaction_id TEXT,
        original_visibility TEXT NOT NULL DEFAULT 'hidden',
        owner_note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_takeover_project_status ON takeover_sessions(project_id, status);
      CREATE INDEX IF NOT EXISTS idx_takeover_task ON takeover_sessions(task_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS held_actions (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        project_id TEXT,
        label TEXT NOT NULL,
        act_json TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        running_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("held_actions", "task_id", "TEXT");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS coming_settings (
        project_id TEXT NOT NULL,
        setting TEXT NOT NULL,
        value_json TEXT NOT NULL,
        press TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, setting)
      );
    `);
    this.ensureColumn("project_profiles", "own_settings_json", "TEXT");
    this.ensureColumn("takeover_sessions", "agent_error", "TEXT");
    this.ensureColumn("takeover_sessions", "pages_left_open", "TEXT");
    // A restart cut this hand-back off before the agent had it: the owner can press again.
    this.db
      .prepare(
        "UPDATE takeover_sessions SET status = 'human_active' WHERE status = 'resumed' AND resolved_at IS NULL",
      )
      .run();
    this.db
      .prepare(
        `UPDATE takeover_sessions SET status = 'cancelled', resolved_at = updated_at
         WHERE status IN ('waiting_human', 'human_active')
           AND task_id NOT IN (SELECT id FROM tasks WHERE stage != 'done')`,
      )
      .run();

    // Orchestration v4.0 (Waves A + B) non-destructive migrations
    this.ensureColumn("project_profiles", "budget_policy_json", "TEXT");
    this.ensureColumn("project_profiles", "scheduled_qa_interval_hours", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "last_scheduled_qa_at", "INTEGER");
    this.ensureColumn("project_profiles", "pinned", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "pin_order", "INTEGER");
    this.ensureColumn("project_profiles", "pause_reason", "TEXT NOT NULL DEFAULT 'owner'");
    // A hidden project is always paused; rows hidden by an earlier version were not.
    this.db.exec(
      "UPDATE project_profiles SET paused_by_owner = 1, pause_reason = 'hidden' WHERE hidden = 1 AND paused_by_owner = 0",
    );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_cost_ledger (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT,
        thread_id TEXT NOT NULL UNIQUE,
        model_key TEXT NOT NULL DEFAULT 'auto',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_credits REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cost_project_updated ON task_cost_ledger(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS task_cost_daily (
        date_utc TEXT NOT NULL,
        project_id TEXT NOT NULL,
        model_key TEXT NOT NULL,
        delta_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_credits REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (date_utc, project_id, model_key)
      );
      CREATE INDEX IF NOT EXISTS idx_cost_daily_proj_date ON task_cost_daily(project_id, date_utc);
    `);
    // The older columns of the ledger hold the counters of a chat as its model reported them last. These add up.
    this.ensureColumn("task_cost_ledger", "report_seq", "INTEGER");
    this.ensureColumn("task_cost_ledger", "all_tokens", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("task_cost_ledger", "new_tokens", "INTEGER NOT NULL DEFAULT 0");
    // `date_utc` is the owner's day (localDayKey) since `new_tokens` exists; `delta_tokens` are all tokens.
    this.ensureColumn("task_cost_daily", "new_tokens", "INTEGER NOT NULL DEFAULT 0");
    // An earlier version counted what the models read again from their cache as use. How much of a day that was
    // is not known, so the days start to count with this version; each chat knows its own total.
    this.db.exec(`
      UPDATE task_cost_ledger SET
        all_tokens = total_tokens,
        new_tokens = MAX(0, total_tokens - cached_tokens),
        estimated_credits = (MAX(0, total_tokens - cached_tokens) + 1.5 * output_tokens) / 100000.0
      WHERE all_tokens = 0 AND total_tokens > 0;
      UPDATE task_cost_daily SET estimated_credits = 0 WHERE new_tokens = 0 AND estimated_credits > 0;
    `);

    this.ensureColumn("tasks", "owned_paths_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "handoff_packets_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "last_execution_receipt_json", "TEXT");
    this.ensureColumn("tasks", "merge_status", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tasks", "tournament_state_json", "TEXT");
    this.ensureColumn("tasks", "start_wait_json", "TEXT");
    this.ensureColumn("tasks", "start_state_json", "TEXT");
    this.ensureColumn("tasks", "review_state_json", "TEXT");
    this.ensureColumn("tasks", "owner_title", "TEXT");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, depends_on_task_id),
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (depends_on_task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_task_deps_dep ON task_dependencies(depends_on_task_id);

      CREATE TABLE IF NOT EXISTS merge_queue (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        target_branch TEXT NOT NULL DEFAULT 'main',
        status TEXT NOT NULL DEFAULT 'queued',
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        resolver_thread_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        checkpoint_sha TEXT,
        last_error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_merge_queue_proj_status ON merge_queue(project_id, status);

      -- Outlives its task: a folder of a deleted task still has to be cleaned up.
      CREATE TABLE IF NOT EXISTS task_workspaces (
        task_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        branch_name TEXT NOT NULL DEFAULT '',
        first_used_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        discarded INTEGER NOT NULL DEFAULT 0,
        from_before INTEGER NOT NULL DEFAULT 0,
        tidied_at INTEGER,
        -- The branch was made for a chat of this plugin and goes once the project has all of it.
        branch_may_go INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (task_id, environment_id, branch_name)
      );
      CREATE INDEX IF NOT EXISTS idx_task_workspaces_project ON task_workspaces(project_id);

      -- Chats in which the owner wrote himself: they are never put into the archive for him.
      CREATE TABLE IF NOT EXISTS owner_chats (
        thread_id TEXT PRIMARY KEY,
        first_at INTEGER NOT NULL
      );

      -- What he wrote in the chats of the team, kept for a week: a yes on a card counts only until he says something else.
      CREATE TABLE IF NOT EXISTS owner_chat_words (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        task_id TEXT,
        words TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_owner_chat_words_ts ON owner_chat_words(created_at DESC);

      CREATE TABLE IF NOT EXISTS project_lessons (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scope_paths_json TEXT NOT NULL DEFAULT '[]',
        trigger_kind TEXT NOT NULL DEFAULT 'manual',
        anti_pattern TEXT NOT NULL,
        fix_pattern TEXT NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lessons_project ON project_lessons(project_id);

      CREATE TABLE IF NOT EXISTS model_outcomes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        seat_id TEXT,
        model_key TEXT NOT NULL,
        outcome TEXT NOT NULL,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_outcomes_proj ON model_outcomes(project_id, model_key);
    `);

    // Non-destructive Smart AI Harness telemetry columns on provider_health.
    this.ensureColumn("provider_health", "windows_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("provider_health", "pacing_regime", "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn("provider_health", "credits_remaining", "REAL");
    this.ensureColumn("provider_health", "credits_limit", "REAL");
    this.ensureColumn("provider_health", "display_name", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("provider_health", "ready", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("provider_health", "source", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("provider_health", "accounts_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("provider_health", "enabled_in_cloudroom", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("provider_health", "picker_order", "INTEGER");

    // Idempotent cleanup: ensure already-done tasks never keep stale unfinished subtasks.
    this.db.exec(`
      UPDATE subtasks
      SET status = 'done', progress_pct = 100
      WHERE status != 'done'
        AND task_id IN (SELECT id FROM tasks WHERE stage = 'done');
    `);

    // Idempotent cleanup: queued backlog tasks must never keep stale active_thread_id references.
    this.db.exec(`
      UPDATE tasks
      SET active_thread_id = NULL
      WHERE stage = 'backlog' AND active_thread_id IS NOT NULL;
    `);

    const now = Date.now();
    const seatCount = (
      this.db.prepare("SELECT COUNT(*) as n FROM agent_seats").get() as { n: number }
    ).n;
    if (seatCount === 0) {
      const insertSeat = this.db.prepare(`
        INSERT OR IGNORE INTO agent_seats
          (id, name, role, specialty, color, avatar_kind, hat, provider_id, model, reasoning_level, permission_mode, is_gm, archived, created_at, updated_at)
        VALUES
          (@id, @name, @role, @specialty, @color, @avatarKind, @hat, @providerId, @model, @reasoningLevel, @permissionMode, @isGm, @archived, @createdAt, @updatedAt)
      `);
      const tx = this.db.transaction(() => {
        for (const s of DEFAULT_AGENT_SEATS) {
          insertSeat.run({
            ...s,
            isGm: s.isGm ? 1 : 0,
            archived: s.archived ? 1 : 0,
            createdAt: now,
            updatedAt: now,
          });
        }
      });
      tx();
    }

    const pipeCount = (
      this.db.prepare("SELECT COUNT(*) as n FROM pipeline_templates").get() as {
        n: number;
      }
    ).n;
    if (pipeCount === 0) {
      const insertPipe = this.db.prepare(`
        INSERT OR IGNORE INTO pipeline_templates (id, name, description, steps_json)
        VALUES (?, ?, ?, ?)
      `);
      for (const p of DEFAULT_PIPELINE_TEMPLATES) {
        insertPipe.run(p.id, p.name, p.description, JSON.stringify(p.steps));
      }
    }

    if (this.getMeta("schema_version") === null) {
      this.setMeta("schema_version", "2");
    }
    if (this.getMeta("locale") === null) {
      this.setMeta("locale", "en");
    }
    this.migrateGmHiredSeatsToAuto();
    this.dropUnusedPermissions();
    this.recoverQueuedRevisions();
    this.correctReviewHistory();
    this.collectTaskWorkspaces();
    this.dateFinishedTasks();
    this.endTasteAtWords();
  }

  /** One-time: his taste was cut within a word until now. Such a line ends as it would today, so the same words find it again. */
  private endTasteAtWords(): void {
    const done = "migrated_taste_ends_v1";
    if (this.getMeta(done) === "1") return;
    const rows = this.db.prepare("SELECT id, trait, category FROM taste_preferences").all() as Array<Record<"id" | "trait" | "category", string>>;
    for (const { id, trait, category } of rows) {
      const max = category === "imported_chat" ? 60 : 80;
      // One letter less: a space at the end was taken off.
      if (trait.length < max - 1 || /[.!?؟…]$/.test(trait)) continue;
      this.db.prepare("UPDATE taste_preferences SET trait = ? WHERE id = ?").run(cutAtWord(`${trait} -`, max), id);
    }
    this.setMeta(done, "1");
  }

  /**
   * When work was finished that has no time yet: from a version before this one. The diary knows only the
   * newest approvals. Nothing after the last change of a task is what finished it.
   */
  private dateFinishedTasks(): void {
    this.db.exec(`
      UPDATE tasks SET finished_at = MIN(updated_at, COALESCE(
        (SELECT MAX(created_at) FROM activity_log
         WHERE task_id = tasks.id AND kind IN ('task_approved', 'task_auto_approved', 'task_gm_approved')),
        (SELECT MAX(created_at) FROM evidence_items WHERE task_id = tasks.id AND origin = ''),
        updated_at))
      WHERE stage = 'done' AND finished_at IS NULL`);
  }

  /**
   * One-time: the folders and branches that tasks have used until now. What was finished before is marked:
   * nobody checked then whether its work arrived, so it is reported and never merged by itself.
   */
  private collectTaskWorkspaces(): void {
    if (this.getMeta(WORK_CHECKED_SINCE)) return;
    this.db.exec(`
      INSERT OR IGNORE INTO task_workspaces
        (task_id, project_id, environment_id, branch_name, first_used_at, last_used_at, from_before)
      SELECT t.id, t.project_id, u.environment_id, u.branch_name, t.created_at, t.updated_at, t.stage = 'done'
      FROM tasks t JOIN (
        SELECT id AS task_id, COALESCE(environment_id, '') AS environment_id, COALESCE(branch_name, '') AS branch_name FROM tasks
        UNION SELECT task_id, environment_id, branch_name FROM merge_queue
      ) u ON u.task_id = t.id
      WHERE u.environment_id != '' OR u.branch_name != '';
    `);
    this.setMeta(WORK_CHECKED_SINCE, String(Date.now()));
  }

  /**
   * One-time correction: automatic change requests were stored as orders of the owner, and an AI reviewer
   * that could not be reached was stored as a verdict. Only rows whose own text proves it are touched.
   */
  private correctReviewHistory(): void {
    const done = "migrated_review_rounds_v1";
    if (this.getMeta(done) === "1") return;
    const ar = this.getLocale() === "ar";
    const authors = [
      {
        text: "AI Critic revision",
        label: changeRequestLabel("critic", ar),
        seat: CHANGE_REQUEST_SEATS.critic,
        lesson: "critic_revise",
      },
      {
        text: "Deterministic check failed",
        label: changeRequestLabel("checks", ar),
        seat: CHANGE_REQUEST_SEATS.checks,
        lesson: "harness_fail",
      },
      {
        text: "Autonomous Watchdog revision",
        label: ar ? "طلب الفحص الدوري الآلي تعديلات" : "The automatic board check asked for changes",
        seat: null,
        lesson: "loop_guard",
      },
    ];
    this.db.transaction(() => {
      this.db.exec(`
        UPDATE evidence_items SET origin = 'change_request'
          WHERE summary LIKE 'Owner requested changes: %' OR summary LIKE 'Queued revision (%';
        UPDATE evidence_items SET origin = 'capture' WHERE summary LIKE 'Live built-in browser capture: %';
        UPDATE evidence_items SET origin = 'board'
          WHERE summary IN (
              'Pipeline reached Owner Review gate.',
              'Worker completed step; awaiting owner review.',
              'Migrated from Command Center v1 checklist.')
            OR summary LIKE 'Owner approved: %'
            OR (author_seat_id = 'seat_gm' AND (summary LIKE 'Deferred by %'
              OR summary LIKE 'Code bug quarantined for Morning Handover after %'));
        UPDATE tasks SET critic_verdict = 'none', critic_summary = ''
          WHERE critic_summary = 'AI Critic unavailable; awaiting owner review.'
            OR (stage IN ('backlog', 'doing') AND critic_verdict != 'none');
      `);
      for (const { text, label, seat, lesson } of authors) {
        const prefix = `Owner requested changes: ${text} (`;
        this.db
          .prepare(
            `UPDATE evidence_items
             SET summary = substr(? || ' (' || substr(summary, ?), 1, 500), author_seat_id = ?
             WHERE summary LIKE ? AND author_seat_id IS NULL`,
          )
          .run(label, prefix.length + 1, seat, `${prefix}%`);
        this.db
          .prepare(
            "UPDATE owner_directives SET undone = 1 WHERE action_kind = 'request_changes' AND summary LIKE ?",
          )
          .run(`${text} (%`);
        this.db
          .prepare(
            "UPDATE project_lessons SET trigger_kind = ? WHERE trigger_kind = 'owner_revision' AND fix_pattern LIKE ?",
          )
          .run(lesson, `${text} (%`);
      }
      const sentBack = this.db
        .prepare(
          `SELECT t.id, COUNT(*) AS rounds,
                  (SELECT id FROM evidence_items WHERE task_id = t.id AND origin = 'change_request'
                   ORDER BY rowid DESC LIMIT 1) AS after
           FROM tasks t JOIN evidence_items e ON e.task_id = t.id AND e.origin = 'change_request'
           WHERE t.stage != 'done' GROUP BY t.id`,
        )
        .all() as Array<{ id: string; rounds: number; after: string }>;
      for (const { id, rounds, after } of sentBack) {
        this.updateTaskReviewState(id, { round: Number(rounds), after });
      }
      this.setMeta(done, "1");
    })();
  }

  /**
   * One-time idempotent migration: moves legacy GM-hired project seats that were
   * frozen onto a base seat's custom pool back into Smart Harness `auto` mode,
   * while preserving owner-hired custom seats and explicit per-project overrides.
   */
  migrateGmHiredSeatsToAuto(): number {
    if (this.getMeta("migrated_gm_hired_seats_auto_v1") === "1") return 0;
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE agent_seats
         SET model_mode = 'auto',
             model_pool_json = '[]',
             provider_id = NULL,
             model = NULL,
             reasoning_level = NULL,
             updated_at = ?
         WHERE scope = 'project'
           AND archived = 0
           AND hired_by IN ('gm', 'executive_gm')
           AND model_mode = 'custom'
           AND NOT EXISTS (
             SELECT 1 FROM project_seat_overrides o
             WHERE o.project_id = agent_seats.project_id
               AND o.seat_id = agent_seats.id
               AND o.model_mode = 'custom'
           )`,
      )
      .run(now);
    this.setMeta("migrated_gm_hired_seats_auto_v1", "1");
    return Number(res.changes ?? 0);
  }

  /**
   * One-time: earlier, what a project allows its manager or an agent counted only in some ways to choose the
   * models. What did not count then must not begin to count, and what counted stays.
   */
  private dropUnusedPermissions(): void {
    const done = "migrated_unused_permissions_v1";
    if (this.getMeta(done) === "1") return;
    this.db.transaction(() => {
      this.db.exec(
        "UPDATE project_seat_overrides SET permission_mode = NULL WHERE model_mode = 'inherit' OR (model_mode = 'custom' AND model_pool_json = '[]')",
      );
      const managers = this.getAllProjectsGmDefault();
      const general = this.getGmSeat().permissionMode;
      const keep = this.db.prepare("UPDATE project_profiles SET gm_permission_mode = ? WHERE project_id = ?");
      for (const { projectId, gmMode, gmPermissionMode: own, ownModels } of this.listProjects()) {
        const counted =
          gmMode !== "inherit" ? (own ?? general)
          : managers.mode === "inherit_exec" && !ownModels?.on ? general
          : (managers.permissionMode ?? own ?? general);
        const isLikeAll = counted === (managers.permissionMode ?? general) && (gmMode === "inherit" || !own);
        keep.run(isLikeAll ? null : counted, projectId);
      }
      this.setMeta(done, "1");
    })();
  }

  private ensureColumn(table: string, col: string, ddl: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === col)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    }
  }

  getPublishedSite(): PublishedSiteInfo | null {
    const raw = this.getMeta("published_site_json");
    if (!raw) return null;
    try {
      const p = JSON.parse(raw) as PublishedSiteInfo;
      return typeof p?.url === "string" && typeof p?.slug === "string" ? p : null;
    } catch {
      return null;
    }
  }

  setPublishedSite(info: PublishedSiteInfo | null): void {
    this.setMeta("published_site_json", info ? JSON.stringify(info) : null);
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare("DELETE FROM board_meta WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO board_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /** The entries whose key begins with `prefix`, by the rest of their key. */
  listMeta(prefix: string): Map<string, string> {
    const rows = this.db
      .prepare("SELECT key, value FROM board_meta WHERE substr(key, 1, ?) = ?")
      .all(prefix.length, prefix) as Array<{ key: string; value: string }>;
    return new Map(rows.map((row) => [row.key.slice(prefix.length), row.value]));
  }

  setLocale(locale: BoardLocale): void {
    this.setMeta("locale", locale);
  }

  getLocale(): BoardLocale {
    return this.getMeta("locale") === "en" ? "en" : "ar";
  }

  private say(ar: string, en: string): string {
    return sayInBoardLanguage(this)(ar, en);
  }

  /**
   * For the record of an approval or of something that cannot be taken back. Cloudroom does not say
   * whether the owner's window or an agent's shell made a call, so the record names the way it came
   * and never the owner.
   */
  viaLocalCall(en: string, ar: string): string {
    return this.getLocale() === "ar" ? `${ar} بطلب من الكمبيوتر` : `${en} by a request from your computer`;
  }

  getGmThreadId(): string | null {
    return this.getMeta("gm_thread_id");
  }

  setGmThreadId(threadId: string | null): void {
    this.setMeta("gm_thread_id", threadId);
  }

  getExecutiveOpsThreadId(): string | null {
    return this.getMeta("executive_gm_ops_thread_id");
  }

  setExecutiveOpsThreadId(threadId: string | null): void {
    this.setMeta("executive_gm_ops_thread_id", threadId);
  }

  getExecutiveOpsToolsFingerprint(): string | null {
    return this.getMeta("executive_gm_ops_tools_fingerprint");
  }

  setExecutiveOpsToolsFingerprint(fp: string | null): void {
    this.setMeta("executive_gm_ops_tools_fingerprint", fp);
  }

  getGmThreadToolsFingerprint(): string | null {
    return this.getMeta("gm_thread_tools_fingerprint");
  }

  setGmThreadToolsFingerprint(fp: string | null): void {
    this.setMeta("gm_thread_tools_fingerprint", fp);
  }

  getProjectGmToolsFingerprint(
    projectId: string,
    kind: "custom" | "ops",
  ): string | null {
    const col =
      kind === "custom"
        ? "gm_thread_tools_fingerprint"
        : "project_gm_ops_tools_fingerprint";
    const row = this.db
      .prepare(`SELECT ${col} as fp FROM project_profiles WHERE project_id = ?`)
      .get(projectId) as { fp?: string | null } | undefined;
    return row?.fp ? String(row.fp) : null;
  }

  setProjectGmToolsFingerprint(
    projectId: string,
    kind: "custom" | "ops",
    fp: string | null,
  ): void {
    const col =
      kind === "custom"
        ? "gm_thread_tools_fingerprint"
        : "project_gm_ops_tools_fingerprint";
    this.db
      .prepare(`UPDATE project_profiles SET ${col} = ? WHERE project_id = ?`)
      .run(fp, projectId);
  }

  getAgentSeatThread(
    seatId: string,
    projectId: string | null,
  ): (AgentSeatThread & { toolsFingerprint: string | null }) | null {
    const scope = projectId ?? "__global__";
    const row = this.db
      .prepare(
        "SELECT seat_id, project_scope, thread_id, tools_fingerprint, updated_at FROM agent_seat_threads WHERE seat_id = ? AND project_scope = ?",
      )
      .get(seatId, scope) as Record<string, unknown> | undefined;
    if (!row) return null;
    const rawScope = String(row.project_scope);
    return {
      seatId: String(row.seat_id),
      projectId: rawScope === "__global__" ? null : rawScope,
      threadId: String(row.thread_id),
      toolsFingerprint: row.tools_fingerprint ? String(row.tools_fingerprint) : null,
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  setAgentSeatThread(
    seatId: string,
    projectId: string | null,
    threadId: string,
    toolsFingerprint: string | null = null,
  ): AgentSeatThread {
    const scope = projectId ?? "__global__";
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agent_seat_threads (seat_id, project_scope, thread_id, tools_fingerprint, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(seat_id, project_scope) DO UPDATE SET
           thread_id = excluded.thread_id,
           tools_fingerprint = excluded.tools_fingerprint,
           updated_at = excluded.updated_at`,
      )
      .run(seatId, scope, threadId, toolsFingerprint, now);
    return { seatId, projectId: scope === "__global__" ? null : scope, threadId, updatedAt: now };
  }

  listAgentSeatThreads(projectId?: string | null): AgentSeatThread[] {
    const rows = (
      projectId !== undefined
        ? this.db
            .prepare(
              "SELECT seat_id, project_scope, thread_id, updated_at FROM agent_seat_threads WHERE project_scope = ? ORDER BY updated_at DESC",
            )
            .all(projectId ?? "__global__")
        : this.db
            .prepare(
              "SELECT seat_id, project_scope, thread_id, updated_at FROM agent_seat_threads ORDER BY updated_at DESC",
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map((row) => {
      const rawScope = String(row.project_scope);
      return {
        seatId: String(row.seat_id),
        projectId: rawScope === "__global__" ? null : rawScope,
        threadId: String(row.thread_id),
        updatedAt: Number(row.updated_at ?? 0),
      };
    });
  }

  getFocusedProjectId(): string | null {
    return this.getMeta("focused_project_id");
  }

  setFocusedProjectId(projectId: string | null): void {
    this.setMeta("focused_project_id", projectId);
  }

  /** Merged project -> the project it went into, so a window that still shows it knows where to go. */
  private getMergedProjects(): Record<string, string> {
    try {
      const parsed: unknown = JSON.parse(this.getMeta("merged_projects") ?? "{}");
      return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private setMergedInto(projectIds: Iterable<string>, targetProjectId: string | null): void {
    const merged = this.getMergedProjects();
    let changed = false;
    for (const id of projectIds) {
      if ((merged[id] ?? null) === targetProjectId) continue;
      if (targetProjectId) merged[id] = targetProjectId;
      else delete merged[id];
      changed = true;
    }
    if (changed) this.setMeta("merged_projects", JSON.stringify(merged));
  }

  async migrateLegacyKvIfNeeded(kv: {
    get<T>(key: string): Promise<T | undefined>;
  }): Promise<boolean> {
    if (this.getMeta("migrated_kv_v1") === "1") return false;
    const raw = cleanFreeText(await kv.get<unknown>(LEGACY_KV_KEY));
    if (!raw || typeof raw !== "object") {
      this.setMeta("migrated_kv_v1", "1");
      return false;
    }
    const legacy = raw as {
      goals?: LegacyGoal[];
      checklist?: LegacyChecklistItem[];
      decisions?: LegacyDecision[];
    };
    const now = Date.now();
    const tx = this.db.transaction(() => {
      const goals = Array.isArray(legacy.goals) ? legacy.goals : [];
      const checklist = Array.isArray(legacy.checklist) ? legacy.checklist : [];
      const decisions = Array.isArray(legacy.decisions) ? legacy.decisions : [];

      for (const g of goals) {
        if (!g?.id || !g?.title) continue;
        const projectId = g.projectId ?? "legacy";
        this.ensureProjectPlaceholder(projectId, projectId === "legacy" ? "Legacy Imported" : projectId);
        const status: MilestoneStatus =
          g.status === "done" ? "done" : g.status === "active" ? "active" : "planned";
        this.db
          .prepare(
            `INSERT OR IGNORE INTO milestones
              (id, project_id, title, description, order_index, target_date, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .run(
            g.id,
            projectId,
            g.title.slice(0, 200),
            (g.details ?? "").slice(0, 1000),
            Number.isInteger(g.order) ? g.order : 0,
            status,
            g.createdAt ?? now,
            g.updatedAt ?? now,
          );
      }

      for (const c of checklist) {
        if (!c?.id || !c?.title) continue;
        const projectId = c.projectId ?? "legacy";
        this.ensureProjectPlaceholder(projectId, projectId === "legacy" ? "Legacy Imported" : projectId);
        const stage: TaskStage =
          c.status === "done"
            ? "done"
            : c.status === "review"
              ? "review"
              : c.status === "doing"
                ? "doing"
                : "backlog";
        const ownerKind: OwnerKind = c.owner === "human" ? "human" : "agent";
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tasks
              (id, project_id, milestone_id, title, target_outcome, description, assigned_seat_id, owner_kind, stage, priority, progress_pct, pipeline_template_id, current_step_index, active_thread_id, environment_id, branch_name, thread_visibility, last_error, created_at, updated_at, finished_at)
             VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 2, ?, 'pipe_quick', 0, ?, NULL, NULL, 'hidden', NULL, ?, ?, ?)`,
          )
          .run(
            c.id,
            projectId,
            c.goalId ?? null,
            c.title.slice(0, 200),
            (c.notes ?? "").slice(0, 4000),
            ownerKind === "agent" ? "seat_builder" : null,
            ownerKind,
            stage,
            stage === "done" ? 100 : stage === "review" ? 90 : stage === "doing" ? 40 : 0,
            c.threadId ?? null,
            c.createdAt ?? now,
            c.updatedAt ?? now,
            stage === "done" ? (c.updatedAt ?? now) : null,
          );
        if (stage === "done" || stage === "review") {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO evidence_items
                (id, task_id, subtask_id, author_seat_id, kind, summary, details, created_at)
               VALUES (?, ?, NULL, NULL, 'report', ?, '', ?)`,
            )
            .run(`ev_mig_${c.id}`, c.id, "Migrated from Command Center v1 checklist.", now);
        }
      }

      for (const d of decisions) {
        if (!d?.id || !d?.prompt) continue;
        const choices = Array.isArray(d.options) && d.options.length > 0 ? d.options : ["Approve", "Defer"];
        this.db
          .prepare(
            `INSERT OR IGNORE INTO decisions
              (id, project_id, task_id, prompt, choices_json, recommendation, status, answer, created_at, answered_at)
             VALUES (?, NULL, ?, ?, ?, '', ?, ?, ?, ?)`,
          )
          .run(
            d.id,
            null,
            d.prompt.slice(0, 600),
            JSON.stringify(choices.slice(0, 8)),
            d.status === "answered" ? "answered" : "open",
            d.answer ?? null,
            d.createdAt ?? now,
            d.answeredAt ?? null,
          );
      }

      this.setMeta("migrated_kv_v1", "1");
    });
    tx();
    if (
      (legacy.goals?.length ?? 0) > 0 ||
      (legacy.checklist?.length ?? 0) > 0 ||
      (legacy.decisions?.length ?? 0) > 0
    ) {
      this.logActivity({
        projectId: null,
        taskId: null,
        actorSeatId: null,
        kind: "migration",
        summary: `Migrated v1 KV state (${legacy.goals?.length ?? 0} goals, ${legacy.checklist?.length ?? 0} items, ${legacy.decisions?.length ?? 0} decisions).`,
      });
    }
    return true;
  }

  private ensureProjectPlaceholder(projectId: string, name: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO project_profiles
          (project_id, name, kind, git_remote_url, ultimate_goal, status, default_pipeline_template_id, auto_advance_pipeline, gm_mode, updated_at)
         VALUES (?, ?, 'standard', NULL, '', 'active', 'pipe_standard', 1, 'inherit', ?)`,
      )
      .run(projectId, name.slice(0, 160), now);
  }

  /** What he has chosen for all projects at once: a project that comes later begins with it. */
  getChoiceForNewProjects(): ChoiceForAll {
    const kept = parseJsonObject<Record<string, unknown>>(this.getMeta(FOR_NEW_PROJECTS));
    const autonomyMode = AUTONOMY_MODES.find((mode) => mode === kept?.autonomyMode);
    return {
      ...(autonomyMode ? { autonomyMode } : {}),
      ...(typeof kept?.designAutopilot === "boolean" ? { designAutopilot: kept.designAutopilot } : {}),
      ...(kept?.policy && typeof kept.policy === "object" ? { policy: kept.policy } : {}),
    };
  }

  setChoiceForNewProjects(choice: ChoiceForAll): void {
    this.setMeta(FOR_NEW_PROJECTS, Object.keys(choice).length > 0 ? JSON.stringify(choice) : null);
  }

  /** Adds or updates the projects Cloudroom shows; returns how many there are. */
  syncProjects(rows: readonly CloudroomProjectRow[]): number {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO project_profiles
        (project_id, name, kind, git_remote_url, source_path, ultimate_goal, status, default_pipeline_template_id, auto_advance_pipeline, gm_mode, hidden, updated_at,
         autonomy_mode, designs_by_team, capability_policy_json)
      VALUES (?, ?, ?, ?, ?, '', 'active', 'pipe_standard', 1, 'inherit', 0, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        git_remote_url = excluded.git_remote_url,
        source_path = COALESCE(excluded.source_path, project_profiles.source_path),
        pause_reason = CASE project_profiles.pause_reason
          WHEN 'removed' THEN 'hidden' ELSE project_profiles.pause_reason END,
        hidden = 0
    `);
    // What he has just allowed all projects comes to a new one at the same time.
    const comesToo = this.db.prepare(
      `INSERT OR IGNORE INTO coming_settings (project_id, setting, value_json, press, due_at)
       SELECT ?, setting, value_json, press, due_at FROM coming_settings
       WHERE project_id = '${LATER_PROJECTS}' AND NOT EXISTS (SELECT 1 FROM project_profiles WHERE project_id = ?)`,
    );
    const seenIds: string[] = [];
    const forNew = this.getChoiceForNewProjects();
    const tx = this.db.transaction(() => {
      for (const row of cleanFreeText(rows)) {
        if (!row.id || row.kind === "personal") continue;
        comesToo.run(row.id, row.id);
        const defaultSource =
          row.sources?.find((s) => s.isDefault && typeof s.path === "string" && s.path.trim()) ??
          row.sources?.find((s) => typeof s.path === "string" && s.path.trim()) ??
          null;
        stmt.run(
          row.id,
          row.name.slice(0, 160),
          row.kind ?? "standard",
          row.gitRemoteUrl ?? null,
          defaultSource?.path ? defaultSource.path.slice(0, 600) : null,
          now,
          forNew.autonomyMode ?? "supervised",
          forNew.designAutopilot ? 1 : 0,
          forNew.policy ? JSON.stringify(forNew.policy) : null,
        );
        seenIds.push(row.id);
      }
    });
    tx();
    this.setMergedInto(seenIds, null);
    this.registeredPathsVersion += 1;
    return seenIds.length;
  }

  /** Only what the owner has set himself. `getProject` also gives what follows from the mode. */
  getSavedPolicy(projectId: string): SavedCapabilityPolicy {
    const row = this.db
      .prepare("SELECT capability_policy_json FROM project_profiles WHERE project_id = ?")
      .get(projectId) as { capability_policy_json?: string | null } | undefined;
    return parseJsonObject<SavedCapabilityPolicy>(row?.capability_policy_json) ?? {};
  }

  updateProjectProfile(input: {
    projectId: string;
    name?: string;
    gitRemoteUrl?: string | null;
    sourcePath?: string | null;
    ultimateGoal?: string;
    status?: ProjectStatus;
    defaultPipelineTemplateId?: string;
    autoAdvancePipeline?: boolean;
    gmMode?: ProjectGmMode;
    gmProviderId?: string | null;
    gmModel?: string | null;
    gmReasoningLevel?: string | null;
    gmPermissionMode?: string | null;
    gmModelPool?: ModelChoiceEntry[];
    gmPoolStrategy?: PoolStrategy;
    ownModels?: ProjectModels | null;
    gmThreadId?: string | null;
    autopilotEnabled?: boolean;
    useSwarmByDefault?: boolean;
    designAutopilot?: boolean;
    hasDesignReference?: boolean;
    intakeStatus?: IntakeStatus;
    autonomyMode?: AutonomyMode;
    autoApproveMaxRisk?: AutoApproveRiskCap;
    maxConcurrentSwarms?: number;
    maxAutoRevisions?: number;
    pausedByOwner?: boolean;
    /** Only read together with `pausedByOwner`; every other pause or resume is the owner's. */
    pauseReason?: ProjectPauseReason;
    autoPublishSiteOnMilestone?: boolean;
    projectGmOpsThreadId?: string | null;
    autoResearchBeforeHuman?: boolean;
    verifyCommands?: string[];
    mergePolicy?: MergePolicy;
    bestOfTwoEnabled?: boolean;
    autoCompactPct?: number;
    capabilityPolicy?: Partial<ExecutionCapabilityPolicy>;
    /** For an undo: all of what `getSavedPolicy` gave. */
    savedPolicy?: SavedCapabilityPolicy;
    budgetPolicy?: Partial<ProjectBudgetPolicy>;
    scheduledQaIntervalHours?: number;
    lastScheduledQaAt?: number | null;
    hidden?: boolean;
  }): ProjectProfile {
    input = cleanFreeText(input);
    this.ensureProjectPlaceholder(input.projectId, input.name ?? input.projectId);
    let existing = this.getProject(input.projectId)!;
    const goal = input.ultimateGoal?.trim();
    const hasNewGoal = Boolean(goal) && goal !== existing.ultimateGoal.trim();
    if (input.status === "active" || (input.status === undefined && hasNewGoal)) {
      if (this.reopenCompletedProject(input.projectId)) {
        existing = this.getProject(input.projectId)!;
      }
    }
    const now = Date.now();
    const nextAutonomy = input.autonomyMode ?? existing.autonomyMode;
    const nextCapabilityPolicy: SavedCapabilityPolicy = input.savedPolicy ?? {
      ...savedPolicyForMode(this.getSavedPolicy(input.projectId), existing.autonomyMode, nextAutonomy),
      ...input.capabilityPolicy,
    };
    const baseBudget = existing.budgetPolicy ?? DEFAULT_PROJECT_BUDGET_POLICY;
    const nextBudgetPolicy: ProjectBudgetPolicy =
      input.budgetPolicy !== undefined
        ? {
            dailyTokenLimit:
              input.budgetPolicy.dailyTokenLimit !== undefined
                ? input.budgetPolicy.dailyTokenLimit
                : baseBudget.dailyTokenLimit,
            softAlertPct: Math.max(
              10,
              Math.min(99, Math.round(input.budgetPolicy.softAlertPct ?? baseBudget.softAlertPct)),
            ),
            hardPauseOnCap:
              input.budgetPolicy.hardPauseOnCap !== undefined
                ? Boolean(input.budgetPolicy.hardPauseOnCap)
                : baseBudget.hardPauseOnCap,
            resumedOn: input.budgetPolicy.resumedOn ?? baseBudget.resumedOn,
          }
        : baseBudget;
    const nextScheduledQaHours = Math.max(
      0,
      Math.min(168, Math.round(input.scheduledQaIntervalHours ?? existing.scheduledQaIntervalHours ?? 0)),
    );
    const nextLastScheduledQaAt =
      input.lastScheduledQaAt !== undefined
        ? input.lastScheduledQaAt
        : (existing.lastScheduledQaAt ?? null);
    const nextVerify =
      input.verifyCommands !== undefined
        ? [...new Set(input.verifyCommands.map((c) => c.trim().slice(0, 240)).filter(Boolean))].slice(0, 6)
        : (existing.verifyCommands ?? []);
    const nextMergePolicy: MergePolicy =
      input.mergePolicy ?? existing.mergePolicy ?? "auto_local";
    const nextBestOfTwo = input.bestOfTwoEnabled ?? existing.bestOfTwoEnabled ?? false;
    const nextAutoCompact = Math.max(
      50,
      Math.min(95, Math.round(input.autoCompactPct ?? existing.autoCompactPct ?? 75)),
    );
    const nextHidden = Boolean(input.hidden ?? existing.hidden ?? false);
    if (!nextHidden) this.setMergedInto([input.projectId], null);
    const nextGmMode: ProjectGmMode = input.gmMode ?? existing.gmMode;
    const gmResetToDefault =
      input.gmMode === "inherit" || input.gmMode === "auto";
    const gmSingleModelChanged =
      (input.gmProviderId !== undefined && input.gmProviderId !== existing.gmProviderId) ||
      (input.gmModel !== undefined && input.gmModel !== existing.gmModel) ||
      (input.gmReasoningLevel !== undefined && input.gmReasoningLevel !== existing.gmReasoningLevel);
    const nextGmModelPool: ModelChoiceEntry[] =
      input.gmModelPool !== undefined
        ? sanitizeModelPool(input.gmModelPool)
        : gmResetToDefault || gmSingleModelChanged
          ? []
          : (existing.gmModelPool ?? []);
    const nextGmPoolStrategy: PoolStrategy =
      input.gmPoolStrategy ?? existing.gmPoolStrategy ?? "priority_fallback";
    const syncedGmProviderId =
      input.gmProviderId !== undefined
        ? input.gmProviderId
        : gmResetToDefault
          ? null
          : input.gmModelPool !== undefined
            ? nextGmModelPool.length > 0
              ? nextGmModelPool[0]!.providerId
              : null
            : existing.gmProviderId;
    const syncedGmModel =
      input.gmModel !== undefined
        ? input.gmModel
        : gmResetToDefault
          ? null
          : input.gmModelPool !== undefined
            ? nextGmModelPool.length > 0
              ? nextGmModelPool[0]!.model
              : null
            : existing.gmModel;
    const syncedGmReasoning =
      input.gmReasoningLevel !== undefined
        ? input.gmReasoningLevel
        : gmResetToDefault
          ? null
          : input.gmModelPool !== undefined
            ? nextGmModelPool.length > 0
              ? nextGmModelPool[0]!.reasoningLevel
              : null
            : existing.gmReasoningLevel;
    this.db
      .prepare(
        `UPDATE project_profiles
         SET name = ?, git_remote_url = ?, source_path = ?,
             ultimate_goal = ?, status = ?, default_pipeline_template_id = ?, auto_advance_pipeline = ?,
             gm_mode = ?, gm_provider_id = ?, gm_model = ?, gm_reasoning_level = ?, gm_permission_mode = ?,
             gm_model_pool_json = ?, gm_pool_strategy = ?, own_models_json = ?,
             gm_thread_id = ?, autopilot_enabled = ?, use_swarm_by_default = ?, designs_by_team = ?,
             has_design_reference = ?, intake_status = ?,
             autonomy_mode = ?, auto_approve_max_risk = ?, max_concurrent_swarms = ?,
             max_auto_revisions = ?, paused_by_owner = ?, pause_reason = ?, auto_publish_site_on_milestone = ?,
             project_gm_ops_thread_id = ?, auto_research_before_human = ?,
             verify_commands_json = ?, merge_policy = ?, best_of_two_enabled = ?, auto_compact_pct = ?,
             capability_policy_json = ?, budget_policy_json = ?, scheduled_qa_interval_hours = ?, last_scheduled_qa_at = ?,
             hidden = ?, pinned = CASE WHEN ? = 1 THEN 0 ELSE pinned END, pin_order = CASE WHEN ? = 1 THEN NULL ELSE pin_order END, updated_at = ?
         WHERE project_id = ?`,
      )
      .run(
        input.name !== undefined ? input.name.trim().slice(0, 160) || existing.name : existing.name,
        input.gitRemoteUrl !== undefined
          ? input.gitRemoteUrl ? input.gitRemoteUrl.trim().slice(0, 500) : null
          : existing.gitRemoteUrl,
        input.sourcePath !== undefined
          ? input.sourcePath ? input.sourcePath.trim().slice(0, 600) : null
          : existing.sourcePath,
        input.ultimateGoal !== undefined
          ? input.ultimateGoal.slice(0, 8000)
          : existing.ultimateGoal,
        input.status ?? existing.status,
        input.defaultPipelineTemplateId ?? existing.defaultPipelineTemplateId,
        (input.autoAdvancePipeline ?? existing.autoAdvancePipeline) ? 1 : 0,
        nextGmMode,
        syncedGmProviderId,
        syncedGmModel,
        syncedGmReasoning,
        input.gmPermissionMode !== undefined ? input.gmPermissionMode : existing.gmPermissionMode,
        JSON.stringify(nextGmModelPool),
        nextGmPoolStrategy,
        ownModelsJson(input.ownModels === undefined ? existing.ownModels : input.ownModels),
        input.gmThreadId !== undefined ? input.gmThreadId : existing.gmThreadId,
        (input.autopilotEnabled ?? existing.autopilotEnabled) ? 1 : 0,
        (input.useSwarmByDefault ?? existing.useSwarmByDefault) ? 1 : 0,
        (input.designAutopilot ?? existing.designAutopilot) ? 1 : 0,
        (input.hasDesignReference ?? existing.hasDesignReference) ? 1 : 0,
        input.intakeStatus ?? existing.intakeStatus,
        nextAutonomy,
        input.autoApproveMaxRisk ?? existing.autoApproveMaxRisk,
        Math.max(1, Math.min(MAX_CONCURRENT_SWARMS_CAP, Math.round(input.maxConcurrentSwarms ?? existing.maxConcurrentSwarms))),
        Math.max(0, Math.min(6, Math.round(input.maxAutoRevisions ?? existing.maxAutoRevisions))),
        (input.pausedByOwner ?? existing.pausedByOwner) ? 1 : 0,
        (input.pausedByOwner === undefined ? existing.pauseReason : input.pauseReason) ?? "owner",
        (input.autoPublishSiteOnMilestone ?? existing.autoPublishSiteOnMilestone) ? 1 : 0,
        input.projectGmOpsThreadId !== undefined
          ? input.projectGmOpsThreadId
          : existing.projectGmOpsThreadId,
        (input.autoResearchBeforeHuman ?? existing.autoResearchBeforeHuman) ? 1 : 0,
        JSON.stringify(nextVerify),
        nextMergePolicy,
        nextBestOfTwo ? 1 : 0,
        nextAutoCompact,
        Object.keys(nextCapabilityPolicy).length > 0 ? JSON.stringify(nextCapabilityPolicy) : null,
        JSON.stringify(nextBudgetPolicy),
        nextScheduledQaHours,
        nextLastScheduledQaAt,
        nextHidden ? 1 : 0,
        nextHidden ? 1 : 0,
        nextHidden ? 1 : 0,
        now,
        input.projectId,
      );
    if (nextHidden) {
      this.compactPinnedOrderIndices();
    }
    if (input.sourcePath !== undefined && input.sourcePath !== existing.sourcePath) {
      this.registeredPathsVersion += 1;
    }
    const updated = this.getProject(input.projectId)!;
    if (
      updated.capabilityPolicy?.defaultPermissionMode === "full" &&
      existing.capabilityPolicy?.defaultPermissionMode !== "full"
    ) {
      this.logActivity({
        projectId: updated.projectId,
        taskId: null,
        actorSeatId: null,
        kind: "full_permission_given",
        summary: `${this.viaLocalCall("Full permission given", "مُنح إذن كامل")}: ${updated.name}`,
      });
    }
    return updated;
  }

  /**
   * Nothing starts in a completed project. One that gets work again is not completed any more.
   * Returns whether it was.
   */
  reopenCompletedProject(projectId: string): boolean {
    const project = this.getProject(projectId);
    if (project?.status !== "completed") return false;
    this.db
      .prepare("UPDATE project_profiles SET status = 'active' WHERE project_id = ?")
      .run(projectId);
    this.endFinalRound(projectId);
    this.logActivity({
      projectId,
      taskId: null,
      actorSeatId: null,
      kind: "project_started_again",
      summary:
        this.getLocale() === "ar"
          ? `كان «${project.name}» مكتملاً وعاد إلى العمل.`
          : `"${project.name}" was completed and is active again.`,
    });
    return true;
  }

  deleteProjectCascade(projectId: string): { deletedRefs: ProjectReferenceImage[] } {
    const deletedRefs = this.listProjectReferenceImages(projectId);
    const tx = this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM subtasks WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)")
        .run(projectId);
      this.db
        .prepare("DELETE FROM evidence_items WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)")
        .run(projectId);
      this.db.prepare("DELETE FROM tasks WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM milestones WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM decisions WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM escalations WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM project_reference_images WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM project_seat_overrides WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM agent_seat_threads WHERE project_scope = ?").run(projectId);
      this.db.prepare("DELETE FROM agent_messages WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM project_memory WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM merge_queue WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM task_workspaces WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM coming_settings WHERE project_id = ?").run(projectId);
      this.setMeta(leftOverWorkKey(projectId), null);
      this.setMeta(STOP_WANTED_KEY + projectId, null);
      this.db.prepare("DELETE FROM project_lessons WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM model_outcomes WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM task_cost_ledger WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM task_cost_daily WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM takeover_sessions WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM executive_briefs WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM activity_log WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM owner_directives WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM owner_chat_words WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM taste_preferences WHERE project_id = ?").run(projectId);
      this.db
        .prepare("DELETE FROM agent_seats WHERE scope = 'project' AND project_id = ?")
        .run(projectId);
      this.db.prepare("DELETE FROM project_profiles WHERE project_id = ?").run(projectId);
    });
    tx();
    if (this.getFocusedProjectId() === projectId) {
      this.setFocusedProjectId(null);
    }
    this.registeredPathsVersion += 1;
    return { deletedRefs };
  }

  private compactPinnedOrderIndices(): void {
    const remaining = this.db
      .prepare(
        "SELECT project_id FROM project_profiles WHERE pinned = 1 AND hidden = 0 ORDER BY COALESCE(pin_order, 2147483647) ASC, name COLLATE NOCASE ASC",
      )
      .all() as Array<{ project_id: string }>;
    const upd = this.db.prepare("UPDATE project_profiles SET pin_order = ? WHERE project_id = ?");
    remaining.forEach((row, idx) => upd.run(idx, row.project_id));
  }

  /**
   * Pins/unpins a project and/or reorders pinned visible projects inside one atomic transaction.
   * Per Decision 1.b, `orderedPinnedIds` only reorders projects that are ALREADY pinned;
   * it never implicitly pins unpinned projects, and never bumps `updated_at` so unpinning
   * preserves true project activity ordering.
   */
  updateProjectPinOrder(input: {
    projectId?: string;
    pinned?: boolean;
    orderedPinnedIds?: string[];
  }): void {
    const tx = this.db.transaction(() => {
      if (input.projectId && input.pinned !== undefined) {
        const current = this.db
          .prepare("SELECT pinned, hidden FROM project_profiles WHERE project_id = ?")
          .get(input.projectId) as { pinned?: number; hidden?: number } | undefined;
        if (current) {
          if (input.pinned) {
            if (Number(current.hidden ?? 0) === 0 && Number(current.pinned ?? 0) === 0) {
              const maxRow = this.db
                .prepare("SELECT MAX(pin_order) as max_ord FROM project_profiles WHERE pinned = 1 AND hidden = 0")
                .get() as { max_ord?: number | null } | undefined;
              const nextOrder =
                maxRow?.max_ord !== null && maxRow?.max_ord !== undefined
                  ? Number(maxRow.max_ord) + 1
                  : 0;
              this.db
                .prepare("UPDATE project_profiles SET pinned = 1, pin_order = ? WHERE project_id = ?")
                .run(nextOrder, input.projectId);
            }
          } else {
            this.db
              .prepare("UPDATE project_profiles SET pinned = 0, pin_order = NULL WHERE project_id = ?")
              .run(input.projectId);
            this.compactPinnedOrderIndices();
          }
        }
      }

      if (input.orderedPinnedIds && input.orderedPinnedIds.length > 0) {
        const pinnedRows = this.db
          .prepare(
            "SELECT project_id FROM project_profiles WHERE pinned = 1 AND hidden = 0 ORDER BY COALESCE(pin_order, 2147483647) ASC, name COLLATE NOCASE ASC",
          )
          .all() as Array<{ project_id: string }>;
        const pinnedSet = new Set(pinnedRows.map((r) => r.project_id));
        const finalOrder: string[] = [];
        const seen = new Set<string>();
        for (const id of input.orderedPinnedIds) {
          if (pinnedSet.has(id) && !seen.has(id)) {
            seen.add(id);
            finalOrder.push(id);
          }
        }
        for (const row of pinnedRows) {
          if (!seen.has(row.project_id)) {
            seen.add(row.project_id);
            finalOrder.push(row.project_id);
          }
        }
        const upd = this.db.prepare("UPDATE project_profiles SET pin_order = ? WHERE project_id = ?");
        finalOrder.forEach((id, idx) => upd.run(idx, id));
      }
    });
    tx();
  }

  mergeProjects(input: {
    sourceProjectIds: string[];
    targetProjectId: string;
    mergeGoals: boolean;
    hideSources: boolean;
  }): {
    movedMilestones: number;
    movedTasks: number;
    movedDecisions: number;
    movedEscalations: number;
    movedReferences: number;
    movedSeats: number;
    mergedOverrides: number;
  } {
    const target = this.getProject(input.targetProjectId);
    if (!target) {
      throw new Error(`Target project not found: ${input.targetProjectId}`);
    }
    const sources = [...new Set(input.sourceProjectIds)].filter(
      (id) => id && id !== input.targetProjectId,
    );
    if (sources.length === 0) {
      throw new Error("At least one distinct source project is required.");
    }

    let movedMilestones = 0;
    let movedTasks = 0;
    let movedDecisions = 0;
    let movedEscalations = 0;
    let movedReferences = 0;
    let movedSeats = 0;
    let mergedOverrides = 0;
    let bringsOpenWork = false;
    const mergedGoalParts: string[] = [];
    if (target.ultimateGoal.trim()) {
      mergedGoalParts.push(target.ultimateGoal.trim());
    }
    let targetHasImageRef = this.listProjectReferenceImages(input.targetProjectId).some(
      (r) => (r.kind ?? "image") === "image",
    );

    const tx = this.db.transaction(() => {
      const now = Date.now();
      for (const sourceId of sources) {
        const src = this.getProject(sourceId);
        if (!src) continue;

        movedMilestones += this.db
          .prepare("UPDATE milestones SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId).changes;
        bringsOpenWork ||=
          this.db
            .prepare("SELECT 1 FROM tasks WHERE project_id = ? AND stage != 'done' LIMIT 1")
            .get(sourceId) !== undefined;
        movedTasks += this.db
          .prepare("UPDATE tasks SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId).changes;
        movedDecisions += this.db
          .prepare("UPDATE decisions SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId).changes;
        movedEscalations += this.db
          .prepare("UPDATE escalations SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId).changes;
        this.db
          .prepare("UPDATE activity_log SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE agent_messages SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE taste_preferences SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE executive_briefs SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE merge_queue SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE project_lessons SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE model_outcomes SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        // An order to pause or resume the source as a whole would read as one about the target.
        this.db
          .prepare(
            `UPDATE owner_directives SET project_id = ?, came_from = COALESCE(came_from, ?)
             WHERE project_id = ? AND action_kind NOT IN ('pause_project', 'resume_project')`,
          )
          .run(input.targetProjectId, src.name, sourceId);
        this.db.prepare("UPDATE owner_chat_words SET project_id = ? WHERE project_id = ?").run(input.targetProjectId, sourceId);

        const srcRefs = this.listProjectReferenceImages(sourceId);
        if (srcRefs.some((r) => (r.kind ?? "image") === "image")) {
          targetHasImageRef = true;
        }
        movedReferences += this.db
          .prepare("UPDATE project_reference_images SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId).changes;

        movedSeats += this.db
          .prepare("UPDATE agent_seats SET project_id = ? WHERE scope = 'project' AND project_id = ?")
          .run(input.targetProjectId, sourceId).changes;

        const srcOverrides = this.db
          .prepare("SELECT * FROM project_seat_overrides WHERE project_id = ?")
          .all(sourceId) as Record<string, unknown>[];
        for (const ov of srcOverrides) {
          const ins = this.db
            .prepare(
              `INSERT OR IGNORE INTO project_seat_overrides
               (project_id, seat_id, model_mode, model_pool_json, pool_strategy, permission_mode, pool_cursor, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.targetProjectId,
              String(ov.seat_id),
              String(ov.model_mode),
              String(ov.model_pool_json),
              String(ov.pool_strategy),
              // What an agent of all projects may do in the target is not up to the source.
              this.getSeat(String(ov.seat_id))?.scope === "project" ? (ov.permission_mode ?? null) : null,
              Number(ov.pool_cursor ?? 0),
              now,
            );
          mergedOverrides += ins.changes;
        }
        this.db
          .prepare("DELETE FROM project_seat_overrides WHERE project_id = ?")
          .run(sourceId);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO agent_seat_threads (seat_id, project_scope, thread_id, tools_fingerprint, updated_at)
             SELECT seat_id, ?, thread_id, tools_fingerprint, updated_at FROM agent_seat_threads WHERE project_scope = ?`,
          )
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("DELETE FROM agent_seat_threads WHERE project_scope = ?")
          .run(sourceId);

        const srcMem = this.getProjectMemory(sourceId);
        if (srcMem?.pinnedOwnerRules.trim()) {
          const tgtMem = this.getProjectMemory(input.targetProjectId);
          const mergedRules = [
            tgtMem?.pinnedOwnerRules.trim() ?? "",
            `[${src.name}]\n${srcMem.pinnedOwnerRules.trim()}`,
          ]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, 4000);
          this.updateProjectMemoryPinnedRules(input.targetProjectId, mergedRules);
        }

        if (input.mergeGoals && src.ultimateGoal.trim()) {
          mergedGoalParts.push(`[${src.name}]\n${src.ultimateGoal.trim()}`);
        }

        this.db
          .prepare("UPDATE takeover_sessions SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE task_cost_ledger SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare(
            `INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, new_tokens, estimated_credits, updated_at)
             SELECT date_utc, ?, model_key, delta_tokens, new_tokens, estimated_credits, updated_at
             FROM task_cost_daily
             WHERE project_id = ?
             ON CONFLICT(date_utc, project_id, model_key) DO UPDATE SET
               delta_tokens = task_cost_daily.delta_tokens + excluded.delta_tokens,
               new_tokens = task_cost_daily.new_tokens + excluded.new_tokens,
               estimated_credits = task_cost_daily.estimated_credits + excluded.estimated_credits,
               updated_at = MAX(task_cost_daily.updated_at, excluded.updated_at)`,
          )
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("DELETE FROM task_cost_daily WHERE project_id = ?")
          .run(sourceId);
        if (input.hideSources) {
          this.setMergedInto([sourceId], input.targetProjectId);
          this.db
            .prepare(
              `UPDATE project_profiles
               SET hidden = 1,
                   pause_reason = CASE WHEN paused_by_owner = 1 AND pause_reason <> 'budget' THEN pause_reason ELSE 'hidden' END,
                   paused_by_owner = 1, pinned = 0, pin_order = NULL, updated_at = ?
               WHERE project_id = ?`,
            )
            .run(now, sourceId);
        }
      }

      if (input.hideSources) {
        this.compactPinnedOrderIndices();
      }

      if (input.mergeGoals && mergedGoalParts.length > 0) {
        const combinedGoal = mergedGoalParts.join("\n\n").slice(0, 8000);
        this.db
          .prepare("UPDATE project_profiles SET ultimate_goal = ?, updated_at = ? WHERE project_id = ?")
          .run(combinedGoal, now, input.targetProjectId);
      }

      if (targetHasImageRef) {
        this.db
          .prepare("UPDATE project_profiles SET has_design_reference = 1, updated_at = ? WHERE project_id = ?")
          .run(now, input.targetProjectId);
      }

      const sourceNames = sources
        .map((id) => this.getProject(id)?.name ?? id)
        .join(", ");
      this.logActivity({
        projectId: input.targetProjectId,
        taskId: null,
        actorSeatId: "seat_gm",
        kind: "projects_merged",
        summary: `Merged into ${target.name} (${movedTasks} tasks, ${movedMilestones} milestones, ${movedReferences} references): ${sourceNames}`,
      });
      if (bringsOpenWork) this.reopenCompletedProject(input.targetProjectId);
    });
    tx();
    this.registeredPathsVersion += 1;

    const focused = this.getFocusedProjectId();
    if (focused && sources.includes(focused)) {
      this.setFocusedProjectId(input.targetProjectId);
    }

    return {
      movedMilestones,
      movedTasks,
      movedDecisions,
      movedEscalations,
      movedReferences,
      movedSeats,
      mergedOverrides,
    };
  }

  getProjectMemory(projectId: string): ProjectMemory | null {
    const row = this.db
      .prepare("SELECT * FROM project_memory WHERE project_id = ?")
      .get(projectId) as Record<string, unknown> | undefined;
    return row ? mapProjectMemory(row) : null;
  }

  listProjectMemories(): ProjectMemory[] {
    const rows = this.db
      .prepare("SELECT * FROM project_memory ORDER BY synced_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map(mapProjectMemory);
  }

  upsertProjectMemory(memory: ProjectMemory): ProjectMemory {
    memory = cleanFreeText(memory);
    const existing = this.getProjectMemory(memory.projectId);
    const merged: ProjectMemory = {
      ...memory,
      pinnedOwnerRules:
        memory.pinnedOwnerRules !== undefined
          ? memory.pinnedOwnerRules.slice(0, 4000)
          : existing?.pinnedOwnerRules ?? "",
      checkpointRef: memory.checkpointRef ?? existing?.checkpointRef ?? null,
      checkpointSha: memory.checkpointSha ?? existing?.checkpointSha ?? null,
      checkpointCreatedAt:
        memory.checkpointCreatedAt ?? existing?.checkpointCreatedAt ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO project_memory (
          project_id, achieved_work_json, architecture_notes_json, user_preferences_json,
          do_not_break_json, pinned_owner_rules, source_threads_json,
          git_head_sha, git_branch, checkpoint_ref, checkpoint_sha, checkpoint_created_at,
          source_fingerprint, synced_at, used_ai
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET
          achieved_work_json = excluded.achieved_work_json,
          architecture_notes_json = excluded.architecture_notes_json,
          user_preferences_json = excluded.user_preferences_json,
          do_not_break_json = excluded.do_not_break_json,
          pinned_owner_rules = excluded.pinned_owner_rules,
          source_threads_json = excluded.source_threads_json,
          git_head_sha = excluded.git_head_sha,
          git_branch = excluded.git_branch,
          checkpoint_ref = excluded.checkpoint_ref,
          checkpoint_sha = excluded.checkpoint_sha,
          checkpoint_created_at = excluded.checkpoint_created_at,
          source_fingerprint = excluded.source_fingerprint,
          synced_at = excluded.synced_at,
          used_ai = excluded.used_ai`,
      )
      .run(
        merged.projectId,
        JSON.stringify(merged.achievedWork.slice(0, 24)),
        JSON.stringify(merged.architectureNotes.slice(0, 20)),
        JSON.stringify(merged.userPreferences.slice(0, 20)),
        JSON.stringify(merged.doNotBreak.slice(0, 20)),
        merged.pinnedOwnerRules,
        JSON.stringify(merged.sourceThreads.slice(0, 40)),
        merged.gitHeadSha,
        merged.gitBranch,
        merged.checkpointRef,
        merged.checkpointSha,
        merged.checkpointCreatedAt,
        merged.sourceFingerprint,
        merged.syncedAt,
        merged.usedAi ? 1 : 0,
      );
    return this.getProjectMemory(merged.projectId) ?? merged;
  }

  /** What the board proves about a project, newest first: finished tasks and the owner's lasting words. */
  readBoardFacts(projectId: string): {
    finishedTasks: Array<{ title: string; merged: boolean; branchName: string | null }>;
    ownerAnswers: Array<{ question: string } & Pick<DecisionCard, "answer" | "pressed">>;
    ownerDirectives: Array<{ actionKind: OwnerDirectiveActionKind; summary: string; taskTitle: string | null }>;
  } {
    const finished = this.db
      .prepare(
        "SELECT title, merge_status, branch_name FROM tasks WHERE project_id = ? AND stage = 'done' ORDER BY updated_at DESC, rowid DESC",
      )
      .all(projectId) as Record<string, unknown>[];
    const answers = this.db
      .prepare(
        "SELECT prompt, answer, pressed_json, answered_at FROM decisions WHERE project_id = ? AND status = 'answered' ORDER BY answered_at DESC, rowid DESC LIMIT 40",
      )
      .all(projectId) as Record<string, unknown>[];
    // Older versions stored the revisions of the critic and the watchdog as the owner's change requests.
    const directives = this.db
      .prepare(
        `SELECT d.action_kind, d.summary, t.title FROM owner_directives d
         LEFT JOIN tasks t ON t.id = d.task_id
         WHERE d.project_id = ? AND d.undone = 0
           AND (d.action_kind = 'escalation_choice' OR (d.action_kind = 'request_changes'
             AND d.summary NOT LIKE 'AI Critic revision (%'
             AND d.summary NOT LIKE 'Deterministic check failed (%'
             AND d.summary NOT LIKE 'Autonomous Watchdog revision (%'))
         ORDER BY d.created_at DESC, d.rowid DESC LIMIT 5`,
      )
      .all(projectId) as Record<string, unknown>[];
    return {
      finishedTasks: finished.map((r) => ({
        title: String(r.title),
        merged: r.merge_status === "merged",
        branchName: r.branch_name ? String(r.branch_name) : null,
      })),
      ownerAnswers: answers.map((r) => ({ question: String(r.prompt), answer: String(r.answer ?? ""), ...whatHePressed(r.pressed_json, r.answered_at) })),
      ownerDirectives: directives.map((r) => ({
        actionKind: String(r.action_kind) as OwnerDirectiveActionKind,
        summary: String(r.summary),
        taskTitle: r.title ? String(r.title) : null,
      })),
    };
  }

  /** Stores the board's part of the project memory next to the notes from chats. False when nothing changed. */
  saveBoardFacts(
    projectId: string,
    facts: Pick<ProjectMemory, "achievedWork" | "userPreferences">,
  ): boolean {
    facts = cleanFreeText(facts);
    const json = facts.achievedWork.length + facts.userPreferences.length > 0 ? JSON.stringify(facts) : "";
    const res = json
      ? this.db
          .prepare(
            `INSERT INTO project_memory (project_id, board_facts_json) VALUES (?, ?)
             ON CONFLICT(project_id) DO UPDATE SET board_facts_json = excluded.board_facts_json
             WHERE project_memory.board_facts_json <> excluded.board_facts_json`,
          )
          .run(projectId, json)
      : this.db
          .prepare(
            "UPDATE project_memory SET board_facts_json = '' WHERE project_id = ? AND board_facts_json <> ''",
          )
          .run(projectId);
    return res.changes > 0;
  }

  updateProjectMemoryPinnedRules(projectId: string, pinnedOwnerRules: string): ProjectMemory {
    const existing = this.getProjectMemory(projectId);
    const cleaned = redactSensitiveText(pinnedOwnerRules).slice(0, 4000);
    if (!existing) {
      return this.upsertProjectMemory({
        projectId,
        achievedWork: [],
        architectureNotes: [],
        userPreferences: [],
        doNotBreak: [],
        pinnedOwnerRules: cleaned,
        sourceThreads: [],
        gitHeadSha: null,
        gitBranch: null,
        checkpointRef: null,
        checkpointSha: null,
        checkpointCreatedAt: null,
        sourceFingerprint: "",
        syncedAt: 0,
        usedAi: false,
      });
    }
    this.db
      .prepare("UPDATE project_memory SET pinned_owner_rules = ? WHERE project_id = ?")
      .run(cleaned, projectId);
    return this.getProjectMemory(projectId)!;
  }

  updateProjectMemoryCheckpoint(
    projectId: string,
    // `sha` is a commit of the project's own repository, or null when the point is kept elsewhere.
    checkpoint: { ref: string; sha: string | null; createdAt: number },
  ): ProjectMemory {
    const existing = this.getProjectMemory(projectId);
    if (!existing) {
      return this.upsertProjectMemory({
        projectId,
        achievedWork: [],
        architectureNotes: [],
        userPreferences: [],
        doNotBreak: [],
        pinnedOwnerRules: "",
        sourceThreads: [],
        gitHeadSha: checkpoint.sha,
        gitBranch: null,
        checkpointRef: checkpoint.ref,
        checkpointSha: checkpoint.sha,
        checkpointCreatedAt: checkpoint.createdAt,
        sourceFingerprint: "",
        syncedAt: 0,
        usedAi: false,
      });
    }
    this.db
      .prepare(
        "UPDATE project_memory SET checkpoint_ref = ?, checkpoint_sha = ?, checkpoint_created_at = ? WHERE project_id = ?",
      )
      .run(checkpoint.ref, checkpoint.sha, checkpoint.createdAt, projectId);
    return this.getProjectMemory(projectId)!;
  }

  /** Records how the last attempt to save a safety point went. Returns whether that is news. */
  setProjectSafetyState(
    projectId: string,
    store: SafetyStore | null,
    problem: SafetyProblem | null,
  ): boolean {
    const before = this.getProjectMemory(projectId);
    if (!before) this.updateProjectMemoryPinnedRules(projectId, "");
    this.db
      .prepare(
        `UPDATE project_memory
         SET safety_store = COALESCE(?, safety_store), safety_problem = ?
         WHERE project_id = ?`,
      )
      .run(store, problem ?? "", projectId);
    return (before?.safetyProblem ?? null) !== problem;
  }

  getProject(projectId: string): ProjectProfile | null {
    const r = this.db
      .prepare("SELECT * FROM project_profiles WHERE project_id = ?")
      .get(projectId) as Record<string, unknown> | undefined;
    return r ? mapProject(r) : null;
  }

  /** Every project of the board, also hidden and removed ones, by name. */
  listProjects(): ProjectProfile[] {
    return (
      this.db
        .prepare("SELECT * FROM project_profiles ORDER BY name COLLATE NOCASE ASC")
        .all() as Record<string, unknown>[]
    ).map(mapProject);
  }

  upsertMilestone(input: {
    id?: string;
    projectId: string;
    title: string;
    description?: string;
    orderIndex?: number;
    targetDate?: string | null;
    status?: MilestoneStatus;
  }): MilestoneItem {
    input = cleanFreeText(input);
    this.ensureProjectPlaceholder(input.projectId, input.projectId);
    const now = Date.now();
    if (input.id) {
      const existing = this.db
        .prepare("SELECT * FROM milestones WHERE id = ?")
        .get(input.id) as Record<string, unknown> | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE milestones
             SET title = ?, description = ?, order_index = ?, target_date = ?, status = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.title.slice(0, 200),
            (input.description ?? String(existing.description ?? "")).slice(0, 1000),
            input.orderIndex ?? Number(existing.order_index ?? 0),
            input.targetDate !== undefined
              ? input.targetDate
              : ((existing.target_date as string | null) ?? null),
            input.status ?? (existing.status as MilestoneStatus),
            now,
            input.id,
          );
        return mapMilestone(
          this.db.prepare("SELECT * FROM milestones WHERE id = ?").get(input.id) as Record<string, unknown>,
        );
      }
    }
    const id = input.id ?? makeId("ms");
    const maxOrder = (
      this.db
        .prepare("SELECT COALESCE(MAX(order_index), -1) as m FROM milestones WHERE project_id = ?")
        .get(input.projectId) as { m: number }
    ).m;
    this.db
      .prepare(
        `INSERT INTO milestones (id, project_id, title, description, order_index, target_date, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.title.slice(0, 200),
        (input.description ?? "").slice(0, 1000),
        input.orderIndex ?? maxOrder + 1,
        input.targetDate ?? null,
        input.status ?? "planned",
        now,
        now,
      );
    return mapMilestone(
      this.db.prepare("SELECT * FROM milestones WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  deleteMilestone(id: string): void {
    this.db.prepare("UPDATE tasks SET milestone_id = NULL WHERE milestone_id = ?").run(id);
    this.db.prepare("DELETE FROM milestones WHERE id = ?").run(id);
  }

  /** With the id of a seat that exists, everything that is not named stays as it is. */
  upsertSeat(input: Partial<AgentSeat>): AgentSeat {
    input = cleanFreeText(input);
    const now = Date.now();
    if (input.id) {
      const existing = this.getSeat(input.id);
      if (existing) {
        const nextPool =
          input.modelPool !== undefined ? input.modelPool.slice(0, 8) : existing.modelPool;
        const primary = nextPool[0];
        const nextScope: SeatScope = existing.isGm
          ? "global"
          : (input.scope ?? existing.scope) === "project"
            ? "project"
            : "global";
        const candidateProjectId =
          input.projectId !== undefined ? input.projectId : existing.projectId;
        if (nextScope === "project" && !candidateProjectId) {
          throw new Error("projectId is required for project-scoped agent seat.");
        }
        const nextProjectId = nextScope === "project" ? candidateProjectId : null;
        if (nextProjectId) {
          this.ensureProjectPlaceholder(nextProjectId, nextProjectId);
        }
        const nextLifecycle: SeatLifecycleStatus = existing.isGm
          ? "active"
          : input.lifecycleStatus ?? existing.lifecycleStatus;
        const nextRetiredAt =
          nextLifecycle === "retired"
            ? (input.retiredAt !== undefined ? input.retiredAt : existing.retiredAt ?? now)
            : null;
        this.db
          .prepare(
            `UPDATE agent_seats
             SET name = ?, role = ?, specialty = ?, color = ?, avatar_kind = ?, hat = ?,
                 provider_id = ?, model = ?, reasoning_level = ?, permission_mode = ?,
                 model_mode = ?, model_pool_json = ?, pool_strategy = ?,
                 scope = ?, project_id = ?, lifecycle_status = ?,
                 hired_by = ?, hire_reason = ?, retire_reason = ?,
                 auto_retire_when_idle = ?, retired_at = ?,
                 archived = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            (input.name ?? existing.name).slice(0, 80),
            (input.role ?? existing.role).slice(0, 120),
            (input.specialty ?? existing.specialty).slice(0, 400),
            input.color ?? existing.color,
            input.avatarKind ?? existing.avatarKind,
            input.hat ?? existing.hat,
            input.providerId !== undefined ? input.providerId : primary?.providerId ?? existing.providerId,
            input.model !== undefined ? input.model : primary?.model ?? existing.model,
            input.reasoningLevel !== undefined
              ? input.reasoningLevel
              : primary?.reasoningLevel ?? existing.reasoningLevel,
            input.permissionMode !== undefined
              ? input.permissionMode
              : existing.permissionMode,
            input.modelMode ?? existing.modelMode,
            JSON.stringify(nextPool),
            input.poolStrategy ?? existing.poolStrategy,
            nextScope,
            nextProjectId,
            nextLifecycle,
            input.hiredBy ?? existing.hiredBy,
            (input.hireReason ?? existing.hireReason).slice(0, 300),
            nextLifecycle === "retired"
              ? (input.retireReason ?? existing.retireReason).slice(0, 300)
              : "",
            existing.isGm
              ? 0
              : (input.autoRetireWhenIdle ?? existing.autoRetireWhenIdle)
                ? 1
                : 0,
            nextRetiredAt,
            existing.isGm ? 0 : (input.archived ?? existing.archived) ? 1 : 0,
            now,
            input.id,
          );
        return this.getSeat(input.id)!;
      }
    }
    const { name, role } = input;
    if (!name || !role) throw new Error(`Agent seat not found: ${input.id}`);
    const id = input.id ?? makeId("seat");
    const pool = (input.modelPool ?? []).slice(0, 8);
    const primary = pool[0];
    const nextScope: SeatScope = input.scope === "project" ? "project" : "global";
    const nextProjectId = nextScope === "project" ? (input.projectId ?? null) : null;
    if (nextScope === "project" && !nextProjectId) {
      throw new Error("projectId is required for project-scoped agent seat.");
    }
    if (nextProjectId) {
      this.ensureProjectPlaceholder(nextProjectId, nextProjectId);
    }
    const hiredBy: SeatHirer = input.hiredBy ?? "owner";
    const autoRetire =
      input.autoRetireWhenIdle !== undefined
        ? input.autoRetireWhenIdle
        : hiredBy === "gm" || hiredBy === "executive_gm";
    this.db
      .prepare(
        `INSERT INTO agent_seats
          (id, name, role, specialty, color, avatar_kind, hat, provider_id, model, reasoning_level, permission_mode, model_mode, model_pool_json, pool_strategy, pool_cursor, scope, project_id, lifecycle_status, hired_by, hire_reason, retire_reason, auto_retire_when_idle, retired_at, is_gm, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'active', ?, ?, '', ?, NULL, 0, 0, ?, ?)`,
      )
      .run(
        id,
        name.slice(0, 80),
        role.slice(0, 120),
        (input.specialty ?? "").slice(0, 400),
        input.color ?? "#4d88f7",
        input.avatarKind ?? "capsule",
        input.hat ?? "none",
        input.providerId ?? primary?.providerId ?? null,
        input.model ?? primary?.model ?? null,
        input.reasoningLevel ?? primary?.reasoningLevel ?? null,
        input.permissionMode ?? null,
        input.modelMode ?? "auto",
        JSON.stringify(pool),
        input.poolStrategy ?? "priority_fallback",
        nextScope,
        nextProjectId,
        hiredBy,
        (input.hireReason ?? "").slice(0, 300),
        autoRetire ? 1 : 0,
        now,
        now,
      );
    return this.getSeat(id)!;
  }

  private inferInheritSeatId(role: string, specialty: string): string {
    const text = `${role}\n${specialty}`;
    if (/\b(qa|test|verif|e2e)\b|اختبار|فحص|جودة/i.test(text)) return "seat_qa";
    if (/\b(review|audit|security)\b|مراجع|تدقيق|أمان/i.test(text)) return "seat_reviewer";
    if (/\b(arch|design|ui|ux|plan|accessib)\b|تصميم|معمار|واجهة/i.test(text)) return "seat_architect";
    if (/\b(research|discover|investigat|spec)\b|بحث/i.test(text)) return "seat_researcher";
    return "seat_builder";
  }

  countActiveProjectSeats(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM agent_seats
         WHERE scope = 'project' AND project_id = ? AND archived = 0 AND lifecycle_status = 'active'`,
      )
      .get(projectId) as { n: number };
    return Number(row?.n ?? 0);
  }

  /**
   * The tasks of a seat: those it has now, and those it worked on before the seat of a later step took
   * over, because a repair brings them back to it.
   */
  private listTasksOfSeat(
    seatId: string,
  ): Array<{ stage: string; repairs: number; merging: boolean; hasItNow: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT stage, auto_revision_count, merge_status, assigned_seat_id FROM tasks
         WHERE assigned_seat_id = @seatId
            OR EXISTS (SELECT 1 FROM json_each(review_state_json, '$.workers') w
                       WHERE json_extract(w.value, '$.seatId') = @seatId)`,
      )
      .all({ seatId }) as Array<{
      stage: string;
      auto_revision_count: number;
      merge_status: unknown;
      assigned_seat_id: string | null;
    }>;
    return rows.map((r) => ({
      stage: r.stage,
      repairs: Number(r.auto_revision_count ?? 0),
      merging: isMergeUnderWay(parseMergeStatus(r.merge_status)),
      hasItNow: r.assigned_seat_id === seatId,
    }));
  }

  countActiveTasksForSeat(seatId: string, opts?: { onlyWhatItHasNow?: boolean }): number {
    const active = this.listTasksOfSeat(seatId).filter(
      (t) =>
        (t.hasItNow || !opts?.onlyWhatItHasNow) &&
        (t.stage === "doing" ||
          t.stage === "review" ||
          (t.stage === "backlog" && t.repairs > 0) ||
          t.merging),
    );
    const sRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM subtasks
         WHERE assigned_seat_id = ? AND status IN ('doing', 'review')`,
      )
      .get(seatId) as { n: number };
    return active.length + Number(sRow?.n ?? 0);
  }

  countOpenTasksForSeat(seatId: string): number {
    const open = this.listTasksOfSeat(seatId).filter((t) => t.stage !== "done" || t.merging);
    const sRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM subtasks
         WHERE assigned_seat_id = ? AND status != 'done'`,
      )
      .get(seatId) as { n: number };
    return open.length + Number(sRow?.n ?? 0);
  }

  /**
   * Dynamically hires (or idempotently reuses / reactivates) a project-scoped agent seat,
   * inheriting the project's effective model pool for the matching base role.
   */
  hireProjectAgent(input: {
    projectId: string;
    name: string;
    role: string;
    specialty?: string;
    color?: string;
    avatarKind?: AgentSeat["avatarKind"];
    hat?: AgentSeat["hat"];
    hireReason: string;
    hiredBy: "owner" | "gm" | "executive_gm";
    autoRetireWhenIdle?: boolean;
    modelInheritFromSeatId?: string | null;
    allowMultipleOfRole?: boolean;
  }): { seat: AgentSeat; action: "hired" | "reused" | "reactivated" } {
    input = cleanFreeText(input);
    this.ensureProjectPlaceholder(input.projectId, input.projectId);
    const cleanName = input.name.trim().slice(0, 80);
    const cleanRole = input.role.trim().slice(0, 120);
    if (!cleanName || !cleanRole) {
      throw new Error("name and role are required.");
    }
    const existingRows = this.db
      .prepare(
        `SELECT * FROM agent_seats
         WHERE scope = 'project' AND project_id = ? AND archived = 0`,
      )
      .all(input.projectId) as Record<string, unknown>[];
    const existingSeats = existingRows.map(mapSeat);
    const match = existingSeats.find((s) => {
      const sameName = s.name.trim().toLowerCase() === cleanName.toLowerCase();
      if (input.allowMultipleOfRole) return sameName;
      return sameName || s.role.trim().toLowerCase() === cleanRole.toLowerCase();
    });
    if (match) {
      if (match.lifecycleStatus === "retired") {
        if (this.countActiveProjectSeats(input.projectId) >= MAX_ACTIVE_PROJECT_SEATS) {
          throw new Error("PROJECT_SEAT_CAP_REACHED");
        }
        const harnessEnabled = this.getSmartHarnessPolicy().enabled;
        const matchOverride = this.getProjectSeatOverride(input.projectId, match.id);
        const keepAutoOnReactivate =
          input.hiredBy !== "owner" &&
          harnessEnabled &&
          matchOverride?.modelMode !== "custom";
        const reactivated = this.upsertSeat({
          id: match.id,
          name: cleanName,
          role: cleanRole,
          specialty: input.specialty ?? match.specialty,
          lifecycleStatus: "active",
          retireReason: "",
          retiredAt: null,
          hireReason: input.hireReason.trim().slice(0, 300),
          hiredBy: input.hiredBy,
          autoRetireWhenIdle:
            input.autoRetireWhenIdle ?? (input.hiredBy === "owner" ? false : true),
          ...(keepAutoOnReactivate
            ? {
                modelMode: "auto" as ModelMode,
                modelPool: [],
                providerId: null,
                model: null,
                reasoningLevel: null,
              }
            : {}),
        });
        this.logActivity({
          projectId: input.projectId,
          taskId: null,
          actorSeatId: reactivated.id,
          kind: "agent_reactivated",
          summary: this.say(`عاد ${isolated(reactivated.name)} إلى الفريق.`, `${isolated(reactivated.name)} is back in the team.`),
        });
        return { seat: reactivated, action: "reactivated" };
      }
      const reused = this.upsertSeat({
        id: match.id,
        name: match.name,
        role: match.role,
        specialty: input.specialty?.trim() || match.specialty,
        hireReason: input.hireReason.trim() || match.hireReason,
      });
      return { seat: reused, action: "reused" };
    }

    if (this.countActiveProjectSeats(input.projectId) >= MAX_ACTIVE_PROJECT_SEATS) {
      throw new Error("PROJECT_SEAT_CAP_REACHED");
    }

    const requestedBase =
      input.modelInheritFromSeatId && this.getSeat(input.modelInheritFromSeatId)
        ? input.modelInheritFromSeatId
        : this.inferInheritSeatId(cleanRole, input.specialty ?? "");
    const baseSeat = this.getSeat(requestedBase);
    const baseOverride = this.getProjectSeatOverride(input.projectId, requestedBase);

    let inheritedMode: ModelMode = "auto";
    let inheritedPool: ModelChoiceEntry[] = [];
    let inheritedStrategy: PoolStrategy = "priority_fallback";
    let inheritedPerm: string | null = null;

    const harnessEnabled = this.getSmartHarnessPolicy().enabled;
    const isGmHire = input.hiredBy !== "owner";

    if (baseOverride && baseOverride.modelMode === "custom") {
      inheritedMode = "custom";
      inheritedPool = baseOverride.modelPool.map((m) => ({ ...m }));
      inheritedStrategy = baseOverride.poolStrategy;
      inheritedPerm = baseOverride.permissionMode ?? baseSeat?.permissionMode ?? null;
    } else if (baseOverride && baseOverride.modelMode === "auto") {
      inheritedMode = "auto";
      inheritedPool = [];
      inheritedPerm = baseOverride.permissionMode ?? baseSeat?.permissionMode ?? null;
    } else if (isGmHire && harnessEnabled) {
      // Keep GM-hired seats in Smart Harness auto mode so they follow the live healthy
      // priority ladder instead of freezing onto a base seat's hardcoded/blocked pool.
      inheritedMode = "auto";
      inheritedPool = [];
      inheritedPerm = baseOverride?.permissionMode ?? baseSeat?.permissionMode ?? null;
    } else if (baseSeat && baseSeat.modelMode === "custom") {
      inheritedMode = "custom";
      inheritedPool =
        baseSeat.modelPool.length > 0
          ? baseSeat.modelPool.map((m) => ({ ...m }))
          : baseSeat.providerId && baseSeat.model
            ? [
                {
                  providerId: baseSeat.providerId,
                  model: baseSeat.model,
                  reasoningLevel: baseSeat.reasoningLevel ?? "high",
                  permissionMode: baseSeat.permissionMode,
                },
              ]
            : [];
      inheritedStrategy = baseSeat.poolStrategy;
      inheritedPerm = baseOverride?.permissionMode ?? baseSeat.permissionMode;
    }

    const palette = ["#0ea5e9", "#10b981", "#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6"];
    const color =
      input.color ?? palette[existingSeats.length % palette.length] ?? "#4d88f7";

    const seat = this.upsertSeat({
      name: cleanName,
      role: cleanRole,
      specialty: (input.specialty ?? "").slice(0, 400),
      color,
      avatarKind: input.avatarKind ?? "capsule",
      hat: input.hat ?? "none",
      modelMode: inheritedMode,
      modelPool: inheritedPool,
      poolStrategy: inheritedStrategy,
      permissionMode: inheritedPerm,
      providerId: inheritedPool[0]?.providerId ?? null,
      model: inheritedPool[0]?.model ?? null,
      reasoningLevel: inheritedPool[0]?.reasoningLevel ?? null,
      scope: "project",
      projectId: input.projectId,
      hiredBy: input.hiredBy,
      hireReason: input.hireReason.trim().slice(0, 300),
      autoRetireWhenIdle:
        input.autoRetireWhenIdle ?? (input.hiredBy === "owner" ? false : true),
    });

    this.logActivity({
      projectId: input.projectId,
      taskId: null,
      actorSeatId: seat.id,
      kind: "agent_hired",
      summary: `${this.say(`انضم ${isolated(seat.name)} إلى الفريق.`, `${isolated(seat.name)} joined the team.`)} ${seat.hireReason}`.trim(),
    });
    return { seat, action: "hired" };
  }

  /**
   * Retires a project-scoped agent seat safely (refuses while its tasks are worked on, reviewed or merged).
   */
  retireProjectAgent(input: {
    seatId: string;
    reason: string;
    retiredBy: "owner" | "gm" | "executive_gm" | "watchdog";
  }): AgentSeat {
    const seat = this.getSeat(input.seatId);
    if (!seat) throw new Error(`Seat not found: ${input.seatId}`);
    if (seat.isGm) throw new Error("GM_PROTECTED");
    if (seat.scope !== "project" || !seat.projectId) {
      throw new Error("ONLY_PROJECT_SEATS_RETIRE");
    }
    // The owner may retire a seat that only waits for its work to come back; the team may not.
    if (this.countActiveTasksForSeat(seat.id, { onlyWhatItHasNow: input.retiredBy === "owner" }) > 0) {
      throw new Error("SEAT_HAS_ACTIVE_TASKS");
    }
    const cleanReason =
      redactSensitiveText(input.reason).trim().slice(0, 300) ||
      (input.retiredBy === "owner"
        ? this.say("أنت أخرجته من الفريق.", "You took it off the team.")
        : this.say("قرّر المدير ذلك.", "The manager decided this."));
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE agent_seats
         SET lifecycle_status = 'retired',
             retire_reason = ?,
             retired_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(cleanReason, now, now, seat.id);
    this.logActivity({
      projectId: seat.projectId,
      taskId: null,
      actorSeatId: seat.id,
      kind: "agent_retired",
      summary: `${this.say(`غادر ${isolated(seat.name)} الفريق.`, `${isolated(seat.name)} left the team.`)} ${cleanReason}`,
    });
    return this.getSeat(seat.id)!;
  }

  reactivateProjectAgent(seatId: string): AgentSeat {
    const seat = this.getSeat(seatId);
    if (!seat) throw new Error(`Seat not found: ${seatId}`);
    if (seat.scope === "project" && seat.projectId && seat.lifecycleStatus === "retired") {
      if (this.countActiveProjectSeats(seat.projectId) >= MAX_ACTIVE_PROJECT_SEATS) {
        throw new Error("PROJECT_SEAT_CAP_REACHED");
      }
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE agent_seats
         SET lifecycle_status = 'active',
             archived = 0,
             retire_reason = '',
             retired_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(now, seat.id);
    this.logActivity({
      projectId: seat.projectId,
      taskId: null,
      actorSeatId: seat.id,
      kind: "agent_reactivated",
      summary: this.say(`عاد ${isolated(seat.name)} إلى الفريق.`, `${isolated(seat.name)} is back in the team.`),
    });
    return this.getSeat(seat.id)!;
  }

  /**
   * Finds dynamic GM-hired project seats eligible for automatic quiet retirement.
   * NEVER selects owner-created seats or seats with `auto_retire_when_idle = 0`.
   */
  findIdleAutoRetirableSeats(
    projectId: string,
    now = Date.now(),
    opts?: {
      afterDoneGraceMs?: number;
      unassignedGraceMs?: number;
      milestoneId?: string;
    },
  ): AgentSeat[] {
    const afterDoneGraceMs = opts?.afterDoneGraceMs ?? 5 * 60 * 1000;
    const unassignedGraceMs = opts?.unassignedGraceMs ?? 30 * 60 * 1000;
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_seats
         WHERE scope = 'project'
           AND project_id = ?
           AND archived = 0
           AND lifecycle_status = 'active'
           AND auto_retire_when_idle = 1
           AND hired_by IN ('gm', 'executive_gm')`,
      )
      .all(projectId) as Record<string, unknown>[];

    const eligible: AgentSeat[] = [];
    for (const r of rows) {
      const seat = mapSeat(r);
      if (this.countOpenTasksForSeat(seat.id) > 0) continue;

      if (opts?.milestoneId) {
        const msDoneRow = this.db
          .prepare(
            `SELECT COUNT(*) as n FROM tasks
             WHERE assigned_seat_id = ? AND milestone_id = ? AND stage = 'done'`,
          )
          .get(seat.id, opts.milestoneId) as { n: number };
        if (Number(msDoneRow?.n ?? 0) > 0) {
          eligible.push(seat);
        }
        continue;
      }

      const taskStats = this.db
        .prepare(
          `SELECT COUNT(*) as total, MAX(updated_at) as last_updated
           FROM tasks WHERE assigned_seat_id = ?`,
        )
        .get(seat.id) as { total: number; last_updated: number | null };
      const total = Number(taskStats?.total ?? 0);
      if (total > 0) {
        const lastAt = Math.max(
          Number(taskStats?.last_updated ?? seat.updatedAt),
          seat.updatedAt,
        );
        if (now - lastAt >= afterDoneGraceMs) {
          eligible.push(seat);
        }
      } else {
        const anchorAt = Math.max(seat.createdAt, seat.updatedAt);
        if (now - anchorAt >= unassignedGraceMs) {
          eligible.push(seat);
        }
      }
    }
    return eligible;
  }

  /**
   * Lists per-project specialist seat model overrides (optionally filtered to one project).
   */
  listProjectSeatOverrides(projectId?: string | null): ProjectSeatOverride[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM project_seat_overrides WHERE project_id = ? ORDER BY seat_id ASC",
            )
            .all(projectId)
        : this.db
            .prepare(
              "SELECT * FROM project_seat_overrides ORDER BY project_id ASC, seat_id ASC",
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapProjectSeatOverride);
  }

  getProjectSeatOverride(
    projectId: string,
    seatId: string,
  ): ProjectSeatOverride | null {
    const row = this.db
      .prepare(
        "SELECT * FROM project_seat_overrides WHERE project_id = ? AND seat_id = ?",
      )
      .get(projectId, seatId) as Record<string, unknown> | undefined;
    return row ? mapProjectSeatOverride(row) : null;
  }

  upsertProjectSeatOverride(input: {
    projectId: string;
    seatId: string;
    modelMode?: ProjectSeatMode;
    modelPool?: ModelChoiceEntry[];
    poolStrategy?: PoolStrategy;
    permissionMode?: string | null;
  }): ProjectSeatOverride {
    this.ensureProjectPlaceholder(input.projectId, input.projectId);
    const seat = this.getSeat(input.seatId);
    if (!seat) throw new Error(`Seat not found: ${input.seatId}`);
    if (seat.isGm) throw new Error("GM_USE_PROJECT_PROFILE");

    const existing = this.getProjectSeatOverride(input.projectId, input.seatId);
    const nextMode: ProjectSeatMode =
      input.modelMode ?? existing?.modelMode ?? "inherit";
    const nextPool =
      input.modelPool !== undefined
        ? input.modelPool.slice(0, 8)
        : (existing?.modelPool ?? []);
    const nextStrategy: PoolStrategy =
      input.poolStrategy ?? existing?.poolStrategy ?? "priority_fallback";
    const nextPerm =
      input.permissionMode !== undefined
        ? input.permissionMode
        : (existing?.permissionMode ?? null);
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO project_seat_overrides
          (project_id, seat_id, model_mode, model_pool_json, pool_strategy, permission_mode, pool_cursor, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(project_id, seat_id) DO UPDATE SET
           model_mode = excluded.model_mode,
           model_pool_json = excluded.model_pool_json,
           pool_strategy = excluded.pool_strategy,
           permission_mode = excluded.permission_mode,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.projectId,
        input.seatId,
        nextMode,
        JSON.stringify(nextPool),
        nextStrategy,
        nextPerm,
        now,
      );

    return this.getProjectSeatOverride(input.projectId, input.seatId)!;
  }

  /** Without `seatId` the models of all of them go. What one may do here and nowhere else stays. */
  resetProjectSeatOverrides(projectId: string, seatId?: string): void {
    const remove = this.db.prepare("DELETE FROM project_seat_overrides WHERE project_id = ? AND seat_id = ?");
    if (seatId) {
      remove.run(projectId, seatId);
      return;
    }
    for (const { seatId: id, permissionMode } of this.listProjectSeatOverrides(projectId)) {
      const seat = this.getSeat(id);
      remove.run(projectId, id);
      if (seat && permissionMode && permissionMode !== seat.permissionMode) {
        this.upsertProjectSeatOverride({ projectId, seatId: id, permissionMode });
      }
    }
  }

  /**
   * Sorts an agent's or GM's own models by what the owner's settings allow for ordinary work. What it may do
   * is its own: a model that was copied from another one brings nothing of that with it.
   */
  private splitOwnChoices(pool: readonly ModelChoiceEntry[], permissionMode: string | null): {
    choices: ModelChoiceEntry[];
    ignoredChoices: IgnoredModelChoice[];
  } {
    const policy = this.getSmartHarnessPolicy();
    const choices: ModelChoiceEntry[] = [];
    const ignoredChoices: IgnoredModelChoice[] = [];
    for (const choice of pool) {
      const reason = getOrdinaryWorkExclusion(policy, choice);
      if (reason) ignoredChoices.push({ providerId: choice.providerId, model: choice.model, reason });
      else choices.push({ ...choice, permissionMode });
    }
    return { choices, ignoredChoices };
  }

  /**
   * Resolves effective model choices & permission mode for a seat within an optional project.
   * Precedence: seat in project auto -> seat in project custom (non-empty pool) -> own models of a seat that
   * belongs to the project -> what the project works with -> global seat custom -> global auto.
   * `ignoredChoices` are the seat's own models that the owner's list and switches do not allow.
   */
  resolveSeatExecutionSpec(
    seatId: string,
    projectId?: string | null,
  ): {
    choices: ModelChoiceEntry[];
    ignoredChoices: IgnoredModelChoice[];
    permissionMode: string | null;
    source: "project_custom" | "project_auto" | "seat_custom" | "seat_auto";
  } {
    const seat = this.getSeat(seatId);
    const override = projectId
      ? this.getProjectSeatOverride(projectId, seatId)
      : null;
    const permissionMode = override?.permissionMode ?? seat?.permissionMode ?? null;

    if (override?.modelMode === "auto") {
      return {
        choices: [],
        ignoredChoices: [],
        permissionMode,
        source: "project_auto",
      };
    }

    if (override?.modelMode === "custom" && override.modelPool.length > 0) {
      const { choices: allowed, ignoredChoices } = this.splitOwnChoices(override.modelPool, permissionMode);
      let pool = allowed;
      if (pool.length > 1 && override.poolStrategy === "round_robin") {
        const row = this.db
          .prepare(
            "SELECT pool_cursor FROM project_seat_overrides WHERE project_id = ? AND seat_id = ?",
          )
          .get(override.projectId, seatId) as { pool_cursor?: number } | undefined;
        const cursor = Math.max(0, Number(row?.pool_cursor ?? 0));
        const offset = cursor % pool.length;
        this.db
          .prepare(
            "UPDATE project_seat_overrides SET pool_cursor = ? WHERE project_id = ? AND seat_id = ?",
          )
          .run((cursor + 1) % 100000, override.projectId, seatId);
        pool = [...pool.slice(offset), ...pool.slice(0, offset)];
      }
      return {
        choices: pool,
        ignoredChoices,
        permissionMode,
        source: pool.length > 0 ? "project_custom" : "project_auto",
      };
    }

    const hasOwn = seat?.scope === "project" && seat.modelMode === "custom" && (seat.modelPool.length > 0 || Boolean(seat.model));
    const ofProject = hasOwn ? [] : this.modelsOfProject(projectId);
    if (ofProject.length > 0) {
      const { choices, ignoredChoices } = this.splitOwnChoices(ofProject, permissionMode);
      return {
        choices,
        ignoredChoices,
        permissionMode,
        source: choices.length > 0 ? "project_custom" : "project_auto",
      };
    }

    const { choices, ignoredChoices } = this.nextModelChoicesForGlobalSeat(seatId, permissionMode);
    return {
      choices,
      ignoredChoices,
      permissionMode,
      source: choices.length > 0 ? "seat_custom" : "seat_auto",
    };
  }

  private modelsOfProject(projectId: string | null | undefined): ModelChoiceEntry[] {
    const own = projectId ? this.getProject(projectId)?.ownModels : null;
    return own?.on ? own.pool : [];
  }

  private nextModelChoicesForGlobalSeat(seatId: string, permissionMode: string | null): {
    choices: ModelChoiceEntry[];
    ignoredChoices: IgnoredModelChoice[];
  } {
    const seat = this.getSeat(seatId);
    if (!seat || seat.modelMode !== "custom") return { choices: [], ignoredChoices: [] };
    const { choices: pool, ignoredChoices } = this.splitOwnChoices(
      seat.modelPool.length > 0
        ? [...seat.modelPool]
        : seat.providerId && seat.model
          ? [
              {
                providerId: seat.providerId,
                model: seat.model,
                reasoningLevel: seat.reasoningLevel ?? "high",
                permissionMode,
              },
            ]
          : [],
      permissionMode,
    );
    if (pool.length <= 1 || seat.poolStrategy !== "round_robin") {
      return { choices: pool, ignoredChoices };
    }

    const row = this.db
      .prepare("SELECT pool_cursor FROM agent_seats WHERE id = ?")
      .get(seatId) as { pool_cursor?: number } | undefined;
    const cursor = Math.max(0, Number(row?.pool_cursor ?? 0));
    const offset = cursor % pool.length;
    this.db
      .prepare("UPDATE agent_seats SET pool_cursor = ? WHERE id = ?")
      .run((cursor + 1) % 100000, seatId);
    return { choices: [...pool.slice(offset), ...pool.slice(0, offset)], ignoredChoices };
  }

  archiveSeat(id: string): void {
    const seat = this.getSeat(id);
    if (!seat) return;
    if (seat.isGm) throw new Error("GM_PROTECTED");
    this.db
      .prepare("UPDATE agent_seats SET archived = 1, updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  getSeat(id: string): AgentSeat | null {
    const r = this.db
      .prepare("SELECT * FROM agent_seats WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? mapSeat(r) : null;
  }

  /** Every agent, also those that left. */
  listSeats(): AgentSeat[] {
    return (this.db.prepare("SELECT * FROM agent_seats ORDER BY is_gm DESC, created_at ASC").all() as Record<string, unknown>[]).map(mapSeat);
  }

  getGmSeat(): AgentSeat {
    const r = this.db
      .prepare("SELECT * FROM agent_seats WHERE is_gm = 1 LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (r) return mapSeat(r);
    const now = Date.now();
    return { ...DEFAULT_AGENT_SEATS[0]!, createdAt: now, updatedAt: now };
  }

  getPipeline(id: string): PipelineTemplate | null {
    const r = this.db
      .prepare("SELECT * FROM pipeline_templates WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? mapPipeline(r) : null;
  }

  createTask(input: {
    projectId: string;
    milestoneId?: string | null;
    title: string;
    targetOutcome?: string;
    description?: string;
    assignedSeatId?: string | null;
    ownerKind?: OwnerKind;
    priority?: number;
    pipelineTemplateId?: string;
    threadVisibility?: ThreadVisibility;
    useSwarm?: boolean;
    swarmMaxAgents?: number;
    riskLevel?: RiskLevel;
    humanOnlyReason?: HumanOnlyReason | null;
    humanOnlyJustification?: string;
    dependsOn?: string[];
    ownedPaths?: string[];
  }): TaskItem {
    input = cleanFreeText(input);
    this.ensureProjectPlaceholder(input.projectId, input.projectId);
    const id = makeId("task");
    const now = Date.now();
    const project = this.getProject(input.projectId);
    const pipeId =
      input.pipelineTemplateId ??
      project?.defaultPipelineTemplateId ??
      "pipe_standard";
    const ownerKind = input.ownerKind ?? "agent";
    const useSwarm =
      input.useSwarm !== undefined
        ? input.useSwarm
        : (project?.useSwarmByDefault ?? true);
    const swarmMax = Math.max(2, Math.min(6, Math.round(input.swarmMaxAgents ?? 4)));
    const riskLevel =
      input.riskLevel ??
      classifyTaskRisk(input.title, input.targetOutcome ?? "", input.description ?? "");
    const humanOnlyReason = ownerKind === "human" ? (input.humanOnlyReason ?? null) : null;
    const humanOnlyJustification =
      ownerKind === "human" ? (input.humanOnlyJustification ?? "").slice(0, 400) : "";
    const ownedPaths = (input.ownedPaths ?? [])
      .map((p) => p.trim().slice(0, 300))
      .filter(Boolean)
      .slice(0, 30);
    this.db
      .prepare(
        `INSERT INTO tasks
          (id, project_id, milestone_id, title, target_outcome, description, assigned_seat_id, owner_kind, stage, priority, progress_pct, pipeline_template_id, current_step_index, active_thread_id, environment_id, branch_name, thread_visibility, use_swarm, swarm_max_agents, risk_level, approval_source, auto_revision_count, critic_verdict, critic_summary, last_heartbeat_at, last_error, human_only_reason, human_only_justification, owned_paths_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'backlog', ?, 0, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, 'none', 0, 'none', '', NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.milestoneId ?? null,
        input.title.slice(0, 200),
        (input.targetOutcome ?? "").slice(0, FIELD_LIMITS.taskTarget),
        (input.description ?? "").slice(0, 4000),
        input.assignedSeatId ?? (ownerKind === "human" ? null : "seat_builder"),
        ownerKind,
        Math.max(1, Math.min(3, Math.round(input.priority ?? 2))),
        pipeId,
        input.threadVisibility ?? "hidden",
        useSwarm ? 1 : 0,
        swarmMax,
        riskLevel,
        humanOnlyReason,
        humanOnlyJustification,
        JSON.stringify(ownedPaths),
        now,
        now,
      );
    if (input.dependsOn?.length) {
      // Ids that no task can wait for are left out; who has to name them asks `checkDependencyIds`.
      this.setTaskDependencies(id, this.checkDependencyIds(input.projectId, input.dependsOn).valid);
    }
    this.reopenCompletedProject(input.projectId);
    this.logActivity({
      projectId: input.projectId,
      taskId: id,
      actorSeatId: null,
      kind: "task_created",
      summary: this.say(`عمل جديد: ${input.title.slice(0, 120)}`, `New work: ${input.title.slice(0, 120)}`),
    });
    return this.getTask(id)!;
  }

  getTask(id: string): TaskItem | null {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    const task = mapTask(r);
    task.dependsOn = this.getTaskDependencies(task.id);
    return task;
  }

  /**
   * Records why a queued task has no agent yet (cleared as soon as it leaves the backlog). This is not
   * work on the task, so `updatedAt` stays as it is. Returns false when nothing changed.
   */
  setTaskStartWait(taskId: string, wait: TaskStartWait | null): boolean {
    const json = wait ? JSON.stringify(cleanFreeText(wait)) : null;
    return (
      this.db
        .prepare("UPDATE tasks SET start_wait_json = ? WHERE id = ? AND start_wait_json IS NOT ?")
        .run(json, taskId, json).changes > 0
    );
  }

  getTaskStartState(taskId: string): TaskStartState {
    const row = this.db.prepare("SELECT start_state_json FROM tasks WHERE id = ?").get(taskId) as
      | { start_state_json?: unknown }
      | undefined;
    const saved = parseJsonObject<Partial<TaskStartState>>(row?.start_state_json);
    return {
      failures: Number(saved?.failures) || 0,
      managerTold: saved?.managerTold === true,
      ownerStarted: saved?.ownerStarted === true,
      retry: saved?.retry ?? null,
      modelsThen: Array.isArray(saved?.modelsThen) ? saved.modelsThen : [],
      specialistSeatId: saved?.specialistSeatId ?? null,
      started: saved?.started ?? null,
      emptyTurns: saved?.emptyTurns ?? null,
      requests: Array.isArray(saved?.requests) ? saved.requests : [],
      feedback: Array.isArray(saved?.feedback) ? saved.feedback : [],
      quarantine: saved?.quarantine ?? null,
    };
  }

  /** Like `setTaskStartWait`, this is bookkeeping and leaves `updatedAt` alone. */
  updateTaskStartState(taskId: string, patch: Partial<TaskStartState>): void {
    this.db
      .prepare("UPDATE tasks SET start_state_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...this.getTaskStartState(taskId), ...cleanFreeText(patch) }), taskId);
  }

  /** Tasks with a start whose outcome never reached the board (plugin reload, lost answer). */
  listTaskIdsWithOpenStarts(projectId?: string | null): string[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM tasks
         WHERE json_array_length(start_state_json, '$.requests') > 0 AND (? IS NULL OR project_id = ?)`,
      )
      .all(projectId ?? null, projectId ?? null) as Array<{ id: string }>;
    return rows.map((r) => String(r.id));
  }

  /**
   * One time: revisions queued before the board kept their text on the task. The text is still in the
   * evidence of the revision, so the next agent gets it instead of repeating the old step.
   */
  private recoverQueuedRevisions(): void {
    const done = "migrated_queued_revisions_v1";
    if (this.getMeta(done) === "1") return;
    const rows = this.db
      .prepare(
        `SELECT t.id, t.pipeline_template_id AS pipeline, e.summary, e.details
         FROM tasks t JOIN evidence_items e ON e.id = (
           SELECT id FROM evidence_items WHERE task_id = t.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
         WHERE t.stage = 'backlog' AND t.owner_kind = 'agent' AND e.summary LIKE 'Queued revision (%'`,
      )
      .all() as Array<{ id: string; pipeline: string; details: string | null }>;
    for (const row of rows) {
      const steps = (this.getPipeline(row.pipeline) ?? this.getPipeline("pipe_standard"))?.steps ?? [];
      keepFeedback(this, row.id, row.details ?? "", implementStepIndex(steps));
    }
    this.setMeta(done, "1");
  }

  /**
   * All tasks of one project with their dependencies, in queue order. The check of each minute asks for
   * them some 40 times, so they are read once until something is written. The rows are shared.
   */
  listProjectTasks(projectId: string): TaskItem[] {
    const written = this.writtenSoFar();
    if (this.projectTasks.written !== written) this.projectTasks = { written, lists: new Map() };
    let tasks = this.projectTasks.lists.get(projectId);
    if (!tasks) {
      const rows = this.db
        .prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY priority ASC, created_at ASC")
        .all(projectId) as Record<string, unknown>[];
      tasks = this.mapTaskRows(`tasks of ${projectId}`, rows);
      // A transaction may still be taken back, and the counter of changes does not tell.
      if (!this.db.inTransaction) this.projectTasks.lists.set(projectId, tasks);
    }
    return [...tasks];
  }

  findTaskByThreadId(threadId: string): TaskItem | null {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE active_thread_id = ? LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    if (!r) return null;
    const task = mapTask(r);
    task.dependsOn = this.getTaskDependencies(task.id);
    return task;
  }

  listTasksInEnvironment(environmentId: string): TaskItem[] {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE environment_id = ?").all(environmentId);
    return (rows as Record<string, unknown>[]).map(mapTask);
  }

  getTaskDependencies(taskId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ? ORDER BY created_at ASC",
      )
      .all(taskId) as Array<{ depends_on_task_id: string }>;
    return rows.map((r) => String(r.depends_on_task_id));
  }

  listAllTaskDependencies(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const rows = this.db
      .prepare("SELECT task_id, depends_on_task_id FROM task_dependencies ORDER BY created_at ASC")
      .all() as Array<{ task_id: string; depends_on_task_id: string }>;
    for (const r of rows) {
      const k = String(r.task_id);
      const list = map.get(k);
      if (list) list.push(String(r.depends_on_task_id));
      else map.set(k, [String(r.depends_on_task_id)]);
    }
    return map;
  }

  /** Which of these ids a task can wait for, and why not the others. `taskId` null: the task does not exist yet. */
  checkDependencyIds(
    projectId: string,
    ids: readonly string[],
    taskId: string | null = null,
  ): { valid: string[]; refused: Array<{ id: string; reason: string }> } {
    const edges = this.listAllTaskDependencies();
    if (taskId) edges.delete(taskId);
    const valid: string[] = [];
    const refused: Array<{ id: string; reason: string }> = [];
    for (const id of new Set(ids.map((d) => d.trim()).filter(Boolean))) {
      const row = this.db.prepare("SELECT project_id FROM tasks WHERE id = ?").get(id) as
        | { project_id: string }
        | undefined;
      const cycle = taskId && row ? detectDependencyCycle(edges, taskId, [id]) : null;
      const reason =
        id === taskId
          ? "Task cannot depend on itself"
          : !row
            ? "Dependency task not found"
            : row.project_id !== projectId
              ? "Cross-project task dependencies are not allowed"
              : cycle
                ? `Dependency cycle detected: ${cycle.join(" -> ")}`
                : valid.length >= 30
                  ? "Maximum 30 dependencies allowed per task"
                  : null;
      if (reason) refused.push({ id, reason });
      else valid.push(id);
    }
    return { valid, refused };
  }

  setTaskDependencies(taskId: string, depIds: readonly string[]): string[] {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const { valid: unique, refused } = this.checkDependencyIds(task.projectId, depIds, taskId);
    if (refused.length > 0) {
      throw new Error(refused.map((r) => `${r.reason} (${r.id}).`).join(" "));
    }
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM task_dependencies WHERE task_id = ?").run(taskId);
      const ins = this.db.prepare(
        "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id, created_at) VALUES (?, ?, ?)",
      );
      for (const depId of unique) {
        ins.run(taskId, depId, now);
      }
    });
    tx();
    return unique;
  }

  appendTaskHandoffPacket(taskId: string, packet: HandoffPacket): TaskItem {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const next = [...(task.handoffPackets ?? []), packet].slice(-12);
    return this.updateTask(taskId, { handoffPackets: next }, "owner");
  }

  /** Tells the next worker of a task something, on top of what the last packet already says. */
  appendTaskHandoffNote(taskId: string, note: string): TaskItem {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const previous = task.handoffPackets?.at(-1);
    if (previous?.summary.startsWith(note)) return task;
    const step = this.getPipeline(task.pipelineTemplateId)?.steps[task.currentStepIndex];
    return this.appendTaskHandoffPacket(taskId, {
      targetFiles: [],
      changedFiles: [],
      acceptanceCriteria: [],
      verifyCommands: [],
      commandsRun: [],
      criteriaResults: [],
      risks: [],
      ...previous,
      stepName: step?.name ?? `Step ${task.currentStepIndex + 1}`,
      stepIndex: task.currentStepIndex,
      summary: cutAtWord([note, previous?.summary].filter(Boolean).join(" "), AGENT_LIMITS.handoffSummary),
      createdAt: Date.now(),
    });
  }

  /** Every folder and branch the task has worked in, the latest first. */
  listTaskWorkspaces(taskId: string): TaskWorkspace[] {
    const rows = this.db
      .prepare("SELECT * FROM task_workspaces WHERE task_id = ? ORDER BY last_used_at DESC, rowid DESC")
      .all(taskId) as Record<string, unknown>[];
    return rows.map(mapTaskWorkspace);
  }

  /** Keeps a folder and branch of a task. An unknown branch gives way to the known one of its folder. */
  rememberTaskWorkspace(
    taskId: string,
    place: { projectId: string; environmentId: string | null; branchName: string | null },
    discarded = false,
  ): void {
    const environmentId = place.environmentId ?? "";
    const branchName = place.branchName ?? "";
    if (!environmentId && !branchName) return;
    const isKnown = this.listTaskWorkspaces(taskId).some((w) => w.environmentId === environmentId && w.branchName);
    if (environmentId && !branchName && isKnown) return;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO task_workspaces
           (task_id, project_id, environment_id, branch_name, first_used_at, last_used_at, discarded)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, environment_id, branch_name) DO UPDATE SET
           last_used_at = excluded.last_used_at, discarded = excluded.discarded, from_before = 0, tidied_at = NULL,
           branch_may_go = 0`,
      )
      .run(taskId, place.projectId, environmentId, branchName, now, now, discarded ? 1 : 0);
    if (environmentId && branchName) {
      this.db
        .prepare("DELETE FROM task_workspaces WHERE task_id = ? AND environment_id = ? AND branch_name = ''")
        .run(taskId, environmentId);
    }
  }

  /** Every folder and branch that tasks of a project have used, those of deleted tasks included. */
  listProjectWorkspaces(projectId: string): TaskWorkspace[] {
    const rows = this.db.prepare("SELECT * FROM task_workspaces WHERE project_id = ?").all(projectId);
    return (rows as Record<string, unknown>[]).map(mapTaskWorkspace);
  }

  /** Folders that nobody has put away yet. Those of tasks that were finished before belong to the owner's click. */
  listStandingWorkspaces(): TaskWorkspace[] {
    const rows = this.db
      .prepare("SELECT * FROM task_workspaces WHERE environment_id != '' AND tidied_at IS NULL AND from_before = 0")
      .all();
    return (rows as Record<string, unknown>[]).map(mapTaskWorkspace);
  }

  /** The chats of a folder are in the archive. `branches` may go as soon as the project has all of them. */
  markWorkspaceTidied(environmentId: string, branches: readonly string[], at = Date.now()): void {
    this.db
      .prepare(
        `UPDATE task_workspaces SET tidied_at = ?, branch_may_go = branch_name IN (SELECT value FROM json_each(?))
         WHERE environment_id = ?`,
      )
      .run(at, JSON.stringify(branches), environmentId);
  }

  listBranchesThatMayGo(): TaskWorkspace[] {
    const rows = this.db.prepare("SELECT * FROM task_workspaces WHERE branch_may_go = 1 ORDER BY tidied_at").all();
    return (rows as Record<string, unknown>[]).map(mapTaskWorkspace);
  }

  /** The branch is gone, or stays for good. */
  settleBranch(projectId: string, branchName: string): void {
    this.db
      .prepare("UPDATE task_workspaces SET branch_may_go = 0 WHERE project_id = ? AND branch_name = ?")
      .run(projectId, branchName);
  }

  /** What was found on the branches of a project; `open` of them still wait for a decision. */
  saveLeftOverWork(projectId: string, work: string, open: number): void {
    const { changes } = this.db
      .prepare("UPDATE project_profiles SET left_over_branches = ? WHERE project_id = ?")
      .run(open, projectId);
    // The project may have been deleted during the look.
    if (changes > 0) this.setMeta(leftOverWorkKey(projectId), work);
  }

  /** Whose chat goes on for good: that of a project's manager, or that of a permanent agent. */
  findStandingChat(threadId: string): "manager" | "agent" | null {
    const row = this.db
      .prepare(
        `SELECT 'manager' AS who FROM project_profiles WHERE gm_thread_id = @id OR project_gm_ops_thread_id = @id
         UNION ALL SELECT 'agent' FROM agent_seat_threads WHERE thread_id = @id LIMIT 1`,
      )
      .get({ id: threadId }) as { who: "manager" | "agent" } | undefined;
    return row?.who ?? null;
  }

  /** The project of such a chat: null when it serves all projects, undefined when the chat is not one. */
  findProjectOfStandingChat(threadId: string): string | null | undefined {
    const row = this.db
      .prepare(
        `SELECT project_id AS id FROM project_profiles WHERE gm_thread_id = @id OR project_gm_ops_thread_id = @id
         UNION ALL SELECT NULLIF(project_scope, '__global__') FROM agent_seat_threads WHERE thread_id = @id LIMIT 1`,
      )
      .get({ id: threadId }) as { id: string | null } | undefined;
    return row ? row.id : undefined;
  }

  rememberOwnerChat(threadId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO owner_chats (thread_id, first_at) VALUES (?, ?)").run(threadId, Date.now());
  }

  /**
   * What he wrote in a chat of the team. `projectId` is `null` for the Executive GM, who leads all projects. `queued`:
   * a message that Cloudroom had kept back comes by more than once, the first time before it has that id. It counts
   * once, from when the board first heard it; when he has changed it while it waited, from when the board hears that.
   */
  rememberOwnerChatWords(input: { projectId: string | null; taskId?: string | null; words: string; queued?: { id: string; createdAt: number } }): void {
    const { projectId, taskId, words, queued } = cleanFreeText(input);
    const whole = words.trim();
    if (!whole) return;
    const said = isMaybeSecret(whole) ? NOT_KEPT : whole.slice(0, MOST_CHARS_HE_SAYS);
    if (queued) {
      const kept = this.db.prepare("SELECT words FROM owner_chat_words WHERE id = ?").get(queued.id) as { words: string } | undefined;
      if (kept?.words === said) return;
      if (kept) {
        this.db.prepare("UPDATE owner_chat_words SET words = ?, created_at = ? WHERE id = ?").run(said, Date.now(), queued.id);
        return;
      }
      const heard = this.db
        .prepare(
          `UPDATE owner_chat_words SET id = @id WHERE rowid = (SELECT rowid FROM owner_chat_words
             WHERE words = @said AND project_id IS @projectId AND task_id IS @taskId AND id GLOB 'said_*' AND created_at >= @since
             ORDER BY created_at LIMIT 1)`,
        )
        .run({ id: queued.id, said, projectId, taskId: taskId ?? null, since: queued.createdAt - QUEUED_WITHIN_MS });
      if (heard.changes > 0) return;
    }
    this.db
      .prepare("INSERT INTO owner_chat_words (id, project_id, task_id, words, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(queued?.id ?? makeId("said"), projectId, taskId ?? null, said, Date.now());
  }

  /** What he wrote in the chats about a project or about all of them, newest first. */
  listOwnerChatWords(projectId: string, limit: number): Array<{ id: string; taskId: string | null; words: string; isCut: boolean; createdAt: number }> {
    const rows = this.db
      .prepare("SELECT * FROM owner_chat_words WHERE project_id = ? OR project_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(projectId, limit) as Array<{ id: string; task_id: string | null; words: string; created_at: number }>;
    return rows.map((r) => ({ id: r.id, taskId: r.task_id, words: r.words, isCut: r.words.length >= MOST_CHARS_HE_SAYS, createdAt: Number(r.created_at) }));
  }

  /** Whether the owner wrote in a chat or had control of it. */
  isOwnerChat(threadId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM owner_chats WHERE thread_id = ?
           UNION SELECT 1 FROM takeover_sessions WHERE thread_id = ? AND status != 'waiting_human'`,
        )
        .get(threadId, threadId),
    );
  }

  /** The cards and proofs that show a file for which `isWanted` says yes. */
  listEntriesWithFiles(isWanted: (file: string) => boolean): EntryWithFiles[] {
    const read = (kind: EntryWithFiles["kind"], sql: string, key: string) =>
      (this.db.prepare(sql).all() as Array<{ id: string; task_id: string | null; json: string }>).flatMap((row) => {
        const files = listFilesIn(row.json, key).filter(isWanted);
        return files.length > 0 ? [{ kind, id: row.id, taskId: row.task_id, files }] : [];
      });
    return [
      ...read("evidence", "SELECT id, task_id, attachments_json AS json FROM evidence_items WHERE length(attachments_json) > 2", "path"),
      ...read("decision", "SELECT id, task_id, design_options_json AS json FROM decisions WHERE length(design_options_json) > 2", "previewPath"),
    ];
  }

  /** Lets a card or a proof show the copies of its files. */
  pointEntryToCopies(entry: EntryWithFiles, copies: ReadonlyMap<string, string>): void {
    const [table, column, key] =
      entry.kind === "evidence"
        ? ["evidence_items", "attachments_json", "path"]
        : ["decisions", "design_options_json", "previewPath"];
    const row = this.db.prepare(`SELECT ${column} AS json FROM ${table} WHERE id = ?`).get(entry.id) as { json: string } | undefined;
    if (!row || copies.size === 0) return;
    const items = (JSON.parse(row.json) as Record<string, unknown>[]).map((item) => {
      const copy = copies.get(String(item?.[key!]));
      return copy ? { ...item, [key!]: copy } : item;
    });
    this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(JSON.stringify(items), entry.id);
    this.registeredPathsVersion += 1;
  }

  /* ── Merge Queue (Pillar 2) ─────────────────────────────────────────────── */

  enqueueMergeItem(input: {
    projectId: string;
    taskId: string;
    environmentId: string;
    branchName: string;
    targetBranch?: string;
  }): MergeQueueItem {
    const branchName = input.branchName.slice(0, 200);
    const targetBranch = (input.targetBranch ?? "main").slice(0, 200);
    const existing = this.findActiveMergeForTask(input.taskId);
    // A merge that is running took the branch as it was when it began: later work needs its own row.
    if (existing && existing.status !== "merging" && existing.status !== "verifying") {
      const sameWork =
        existing.branchName === branchName && existing.environmentId === input.environmentId;
      if (sameWork && existing.status !== "conflict") return existing;
      // The task went back to work after a conflict, or it went on in another worktree.
      this.db
        .prepare("UPDATE merge_queue SET environment_id = ? WHERE id = ?")
        .run(input.environmentId, existing.id);
      return this.updateMergeItem(existing.id, {
        status: "queued",
        branchName,
        targetBranch,
        conflictFiles: [],
        resolverThreadId: null,
        checkpointSha: null,
        lastError: "",
      });
    }
    const id = makeId("merge");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO merge_queue
         (id, project_id, task_id, environment_id, branch_name, target_branch, status, conflict_files_json, resolver_thread_id, attempts, checkpoint_sha, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', '[]', NULL, 0, NULL, '', ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.taskId,
        input.environmentId,
        branchName,
        targetBranch,
        now,
        now,
      );
    this.updateTask(input.taskId, { mergeStatus: "queued" }, "owner");
    return this.getMergeItem(id)!;
  }

  /**
   * Work that is not finished after all leaves the queue, so that it cannot reach the project half done.
   * Its next approval queues it again. A merge that is running already is left to its own checks.
   */
  private withdrawQueuedMerges(taskId: string, why: string): boolean {
    const rows = this.db
      .prepare(
        `SELECT * FROM merge_queue WHERE task_id = ? AND checkpoint_sha IS NULL
         AND status IN ('queued', 'waiting', 'resolving_conflict')`,
      )
      .all(taskId) as Record<string, unknown>[];
    for (const item of rows.map(mapMergeQueueItem)) {
      this.db.prepare("DELETE FROM merge_queue WHERE id = ?").run(item.id);
      this.logActivity({
        projectId: item.projectId,
        taskId,
        actorSeatId: "seat_gm",
        kind: "merge_train_withdrawn",
        summary: why,
      });
    }
    return rows.length > 0;
  }

  getMergeItem(id: string): MergeQueueItem | null {
    const r = this.db
      .prepare("SELECT * FROM merge_queue WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? mapMergeQueueItem(r) : null;
  }

  findActiveMergeForTask(taskId: string): MergeQueueItem | null {
    const r = this.db
      .prepare(
        "SELECT * FROM merge_queue WHERE task_id = ? AND status NOT IN ('merged', 'failed') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return r ? mapMergeQueueItem(r) : null;
  }

  findMergeByResolverThreadId(threadId: string): MergeQueueItem | null {
    const r = this.db
      .prepare("SELECT * FROM merge_queue WHERE resolver_thread_id = ? LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    return r ? mapMergeQueueItem(r) : null;
  }

  updateMergeItem(
    id: string,
    patch: Partial<{
      status: MergeQueueStatus;
      branchName: string;
      targetBranch: string;
      conflictFiles: string[];
      resolverThreadId: string | null;
      attempts: number;
      checkpointSha: string | null;
      lastError: string;
      /** Only to keep since when an item has been in its state. */
      updatedAt: number;
    }>,
  ): MergeQueueItem {
    patch = cleanFreeText(patch);
    const current = this.getMergeItem(id);
    if (!current) throw new Error(`Merge queue item not found: ${id}`);
    const now = patch.updatedAt ?? Date.now();
    const nextStatus = patch.status ?? current.status;
    this.db
      .prepare(
        `UPDATE merge_queue
         SET status = ?, branch_name = ?, target_branch = ?, conflict_files_json = ?, resolver_thread_id = ?,
             attempts = ?, checkpoint_sha = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextStatus,
        (patch.branchName ?? current.branchName).slice(0, 200),
        (patch.targetBranch ?? current.targetBranch).slice(0, 200),
        JSON.stringify((patch.conflictFiles ?? current.conflictFiles).slice(0, 60).map((file) => file.slice(0, 400))),
        patch.resolverThreadId !== undefined ? patch.resolverThreadId : current.resolverThreadId,
        Math.max(0, Math.min(10, Math.round(patch.attempts ?? current.attempts))),
        patch.checkpointSha !== undefined ? patch.checkpointSha : current.checkpointSha,
        (patch.lastError ?? current.lastError).slice(0, 600),
        now,
        id,
      );
    // A task shows its latest work, not an earlier merge that is still running.
    const newest = this.db
      .prepare("SELECT id FROM merge_queue WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(current.taskId) as { id: string };
    if (newest.id === id && this.getTask(current.taskId)) {
      this.updateTask(current.taskId, { mergeStatus: nextStatus }, "owner");
    }
    return this.getMergeItem(id)!;
  }

  /** What is merged comes last: work that is not in its project yet must not fall off the end. */
  listMergeQueue(projectId?: string | null): MergeQueueItem[] {
    const order = "ORDER BY status = 'merged', updated_at DESC";
    const rows = (
      projectId
        ? this.db.prepare(`SELECT * FROM merge_queue WHERE project_id = ? ${order} LIMIT 80`).all(projectId)
        : this.db.prepare(`SELECT * FROM merge_queue ${order} LIMIT 120`).all()
    ) as Record<string, unknown>[];
    return rows.map(mapMergeQueueItem);
  }

  /** Everything that is not merged and has not failed, in the order in which it was queued. */
  listOpenMergeItems(projectId: string): MergeQueueItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM merge_queue WHERE project_id = ? AND status NOT IN ('merged', 'failed') ORDER BY created_at, rowid",
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapMergeQueueItem);
  }

  /** The latest merge of each task when it was given up. One that broke a check is not among them: it was in. */
  listStuckMerges(projectId: string): MergeQueueItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM merge_queue AS m WHERE project_id = ?
         AND (status = 'conflict' OR (status = 'failed' AND attempts = 0)) AND NOT EXISTS
         (SELECT 1 FROM merge_queue AS n WHERE n.task_id = m.task_id AND (n.created_at, n.rowid) > (m.created_at, m.rowid))
         ORDER BY created_at, rowid`,
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapMergeQueueItem);
  }

  /** The merge that brought a finished task into the project. */
  getMergedItemForTask(taskId: string): MergeQueueItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM merge_queue WHERE task_id = ? AND status = 'merged' ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapMergeQueueItem(row) : null;
  }

  deleteMergeItem(id: string): void {
    const item = this.getMergeItem(id);
    this.db.prepare("DELETE FROM merge_queue WHERE id = ?").run(id);
    if (item && this.getTask(item.taskId)) {
      const other = this.findActiveMergeForTask(item.taskId);
      this.updateTask(item.taskId, { mergeStatus: other?.status ?? "none" }, "owner");
    }
  }

  /* ── Project Playbook Lessons (Pillar 6) ────────────────────────────────── */

  recordProjectLesson(input: {
    projectId: string;
    scopePaths?: string[];
    triggerKind: LessonTriggerKind;
    antiPattern: string;
    fixPattern: string;
    pinned?: boolean;
  }): ProjectLesson {
    input = cleanFreeText(input);
    const anti = input.antiPattern.replace(/\s+/g, " ").trim().slice(0, 320);
    const fix = input.fixPattern.replace(/\s+/g, " ").trim().slice(0, 320);
    if (!anti || !fix) {
      throw new Error("Lesson antiPattern and fixPattern are required.");
    }
    const now = Date.now();
    const normAnti = anti.toLowerCase();
    const existingRows = this.db
      .prepare("SELECT * FROM project_lessons WHERE project_id = ?")
      .all(input.projectId) as Record<string, unknown>[];
    const match = existingRows.find(
      (r) => String(r.anti_pattern ?? "").replace(/\s+/g, " ").trim().toLowerCase() === normAnti,
    );
    const nextScopes = [
      ...new Set((input.scopePaths ?? []).map((p) => p.trim().slice(0, 300)).filter(Boolean)),
    ].slice(0, 20);

    if (match) {
      const id = String(match.id);
      const mergedScopes = [
        ...new Set([...parseStrArray(match.scope_paths_json), ...nextScopes]),
      ].slice(0, 20);
      this.db
        .prepare(
          `UPDATE project_lessons
           SET scope_paths_json = ?, fix_pattern = ?, hit_count = hit_count + 1,
               pinned = ?, last_used_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(mergedScopes),
          fix,
          input.pinned !== undefined ? (input.pinned ? 1 : 0) : Number(match.pinned ?? 0),
          now,
          id,
        );
      return mapProjectLesson(
        this.db.prepare("SELECT * FROM project_lessons WHERE id = ?").get(id) as Record<string, unknown>,
      );
    }

    const id = makeId("lsn");
    this.db
      .prepare(
        `INSERT INTO project_lessons
         (id, project_id, scope_paths_json, trigger_kind, anti_pattern, fix_pattern, hit_count, pinned, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        JSON.stringify(nextScopes),
        input.triggerKind,
        anti,
        fix,
        input.pinned ? 1 : 0,
        now,
        now,
      );
    return mapProjectLesson(
      this.db.prepare("SELECT * FROM project_lessons WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  listProjectLessons(projectId?: string | null): ProjectLesson[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM project_lessons WHERE project_id = ? ORDER BY pinned DESC, hit_count DESC, last_used_at DESC LIMIT 80",
            )
            .all(projectId)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY pinned DESC, hit_count DESC, last_used_at DESC) AS place FROM project_lessons
               ) WHERE place <= 80 ORDER BY pinned DESC, hit_count DESC, last_used_at DESC`,
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapProjectLesson);
  }

  selectRelevantLessons(
    projectId: string,
    ownedPaths: readonly string[],
    limit = 5,
  ): ProjectLesson[] {
    const all = this.listProjectLessons(projectId);
    if (all.length === 0) return [];
    const scored = all.map((lesson) => {
      let score = lesson.pinned ? 100 : 0;
      score += Math.min(20, lesson.hitCount * 3);
      if (lesson.scopePaths.length === 0) {
        score += 5;
      } else if (ownedPaths.length > 0 && doOwnedPathsOverlap(lesson.scopePaths, ownedPaths)) {
        score += 40;
      }
      return { lesson, score };
    });
    scored.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : b.lesson.lastUsedAt - a.lesson.lastUsedAt,
    );
    return scored.slice(0, limit).map((s) => s.lesson);
  }

  toggleProjectLessonPin(id: string, pinned: boolean): ProjectLesson | null {
    this.db.prepare("UPDATE project_lessons SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id);
    const row = this.db
      .prepare("SELECT * FROM project_lessons WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProjectLesson(row) : null;
  }

  deleteProjectLesson(id: string): void {
    this.db.prepare("DELETE FROM project_lessons WHERE id = ?").run(id);
  }

  /* ── Model Outcome Telemetry (Pillar 7) ─────────────────────────────────── */

  recordModelOutcome(input: {
    projectId: string;
    taskId: string;
    seatId?: string | null;
    modelKey: string;
    outcome: "passed" | "revised" | "failed";
    durationMs?: number | null;
  }): void {
    const key = input.modelKey.trim().slice(0, 180);
    if (!key) return;
    this.db
      .prepare(
        `INSERT INTO model_outcomes (id, project_id, task_id, seat_id, model_key, outcome, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        makeId("mout"),
        input.projectId,
        input.taskId,
        input.seatId ?? null,
        key,
        input.outcome,
        input.durationMs ?? null,
        Date.now(),
      );
  }

  listModelOutcomeStats(projectId?: string | null): ModelOutcomeStat[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              `SELECT model_key,
                      COUNT(*) as total,
                      SUM(CASE WHEN outcome = 'passed' THEN 1 ELSE 0 END) as passed,
                      SUM(CASE WHEN outcome = 'revised' THEN 1 ELSE 0 END) as revised,
                      SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) as failed
               FROM model_outcomes
               WHERE project_id = ?
               GROUP BY model_key
               ORDER BY total DESC
               LIMIT 16`,
            )
            .all(projectId)
        : this.db
            .prepare(
              `SELECT model_key,
                      COUNT(*) as total,
                      SUM(CASE WHEN outcome = 'passed' THEN 1 ELSE 0 END) as passed,
                      SUM(CASE WHEN outcome = 'revised' THEN 1 ELSE 0 END) as revised,
                      SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) as failed
               FROM model_outcomes
               GROUP BY model_key
               ORDER BY total DESC
               LIMIT 16`,
            )
            .all()
    ) as Array<{
      model_key: string;
      total: number;
      passed: number;
      revised: number;
      failed: number;
    }>;
    return rows.map((r) => ({
      modelKey: String(r.model_key),
      total: Number(r.total ?? 0),
      passed: Number(r.passed ?? 0),
      revised: Number(r.revised ?? 0),
      failed: Number(r.failed ?? 0),
    }));
  }

  /** The name the owner reads. A new title of the task takes it away. */
  setOwnerTitle(id: string, title: string): void {
    this.db.prepare("UPDATE tasks SET owner_title = ? WHERE id = ?").run(cleanFreeText(title).trim().slice(0, 120) || null, id);
  }

  /**
   * Updates task fields with strict governance gates:
   * - actor="agent" or "gm" can NEVER set stage="done" (OWNER_APPROVAL_REQUIRED).
   * - actor="agent" or "gm" moving stage="review" requires >= 1 report of the current round (EVIDENCE_REQUIRED).
   */
  updateTask(
    id: string,
    patch: Partial<{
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
      ownedPaths: string[];
      handoffPackets: HandoffPacket[];
      lastExecutionReceipt: ExecutionReceipt | null;
      mergeStatus: TaskMergeStatus;
      tournamentState: TaskTournamentState | null;
    }>,
    actor: "owner" | "gm" | "worker" = "owner",
  ): TaskItem {
    patch = cleanFreeText(patch);
    const current = this.getTask(id);
    if (!current) throw new Error(`Task not found: ${id}`);

    if (actor !== "owner") {
      if (patch.stage === "done" || current.stage === "done") {
        throw new Error("OWNER_APPROVAL_REQUIRED");
      }
      if (patch.stage === "review" && this.getSubmission(id).reports.length === 0) {
        throw new Error("EVIDENCE_REQUIRED");
      }
    }

    const nextProgress =
      patch.stage === "done"
        ? 100
        : patch.progressPct !== undefined
          ? actor === "owner"
            ? clampPct(patch.progressPct)
            : Math.min(95, clampPct(patch.progressPct))
          : current.progressPct;

    // What an agent still reports is kept, but it never lifts a stop of the owner.
    const nextStage =
      actor !== "owner" && isHeldByOwner(current) ? current.stage : (patch.stage ?? current.stage);
    // A branch belongs to its folder: with another folder the old name is wrong until the new one is known.
    const nextEnvironmentId =
      patch.environmentId !== undefined ? patch.environmentId : current.environmentId;
    const nextBranchName =
      patch.branchName !== undefined
        ? patch.branchName
        : nextEnvironmentId === current.environmentId
          ? current.branchName
          : null;
    const mergeWithdrawn =
      current.stage === "done" &&
      nextStage !== "done" &&
      this.withdrawQueuedMerges(
        id,
        this.say("عاد العمل إلى الوكيل، فلا يدخل المشروع الآن.", "The work is with the agent again, so it does not go into the project now."),
      );
    const nextMergeStatus =
      patch.mergeStatus ??
      (mergeWithdrawn ? this.findActiveMergeForTask(id)?.status : current.mergeStatus) ??
      "none";
    const nextActiveThreadId =
      patch.activeThreadId !== undefined
        ? patch.activeThreadId
        : nextStage === "backlog"
          ? null
          : current.activeThreadId;
    const nextBlockedKind: BlockedKind =
      nextStage !== "blocked"
        ? "none"
        : (patch.blockedKind ?? current.blockedKind);
    const nextBlockedReason =
      nextStage !== "blocked"
        ? ""
        : (patch.blockedReason ?? current.blockedReason).slice(0, 400);

    const nextTitle = (patch.title ?? current.title).slice(0, 200);
    const nextOwnerKind = patch.ownerKind ?? current.ownerKind;
    const workGoesOn = nextStage === "doing" || nextStage === "backlog";
    const nextVerdict = patch.criticVerdict ?? (workGoesOn ? "none" : current.criticVerdict);
    const nextHumanReason =
      nextOwnerKind === "agent"
        ? null
        : patch.humanOnlyReason !== undefined
          ? patch.humanOnlyReason
          : current.humanOnlyReason;
    const nextHumanJustification =
      nextOwnerKind === "agent"
        ? ""
        : patch.humanOnlyJustification !== undefined
          ? patch.humanOnlyJustification.slice(0, 400)
          : current.humanOnlyJustification;

    this.db
      .prepare(
        `UPDATE tasks
         SET milestone_id = ?, title = ?, owner_title = CASE WHEN title = ? THEN owner_title END, target_outcome = ?, description = ?,
             assigned_seat_id = ?, owner_kind = ?, stage = ?, priority = ?,
             progress_pct = ?, pipeline_template_id = ?, current_step_index = ?,
             active_thread_id = ?, environment_id = ?, branch_name = ?,
             thread_visibility = ?, use_swarm = ?, swarm_max_agents = ?,
             risk_level = ?, approval_source = ?, review_lane = ?,
             approved_by_seat_id = ?, approval_audit_note = ?, review_lane_entered_at = ?,
             auto_revision_count = ?,
             critic_verdict = ?, critic_summary = ?, last_heartbeat_at = ?,
             last_error = ?, blocked_kind = ?, blocked_reason = ?,
             human_only_reason = ?, human_only_justification = ?,
             owned_paths_json = ?, handoff_packets_json = ?,
             last_execution_receipt_json = ?, merge_status = ?, tournament_state_json = ?,
             start_wait_json = CASE WHEN ? = 'backlog' THEN start_wait_json ELSE NULL END,
             finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.milestoneId !== undefined ? patch.milestoneId : current.milestoneId,
        nextTitle,
        nextTitle,
        (patch.targetOutcome ?? current.targetOutcome).slice(0, FIELD_LIMITS.taskTarget),
        (patch.description ?? current.description).slice(0, 4000),
        patch.assignedSeatId !== undefined
          ? patch.assignedSeatId
          : current.assignedSeatId,
        nextOwnerKind,
        nextStage,
        patch.priority !== undefined
          ? Math.max(1, Math.min(3, Math.round(patch.priority)))
          : current.priority,
        nextProgress,
        patch.pipelineTemplateId ?? current.pipelineTemplateId,
        patch.currentStepIndex ?? current.currentStepIndex,
        nextActiveThreadId,
        nextEnvironmentId,
        nextBranchName,
        patch.threadVisibility ?? current.threadVisibility,
        (patch.useSwarm ?? current.useSwarm) ? 1 : 0,
        Math.max(2, Math.min(6, Math.round(patch.swarmMaxAgents ?? current.swarmMaxAgents))),
        patch.riskLevel ?? current.riskLevel,
        patch.approvalSource ?? current.approvalSource,
        patch.reviewLane ?? current.reviewLane,
        patch.approvedBySeatId !== undefined
          ? patch.approvedBySeatId
          : current.approvedBySeatId,
        (patch.approvalAuditNote ?? current.approvalAuditNote).slice(0, AGENT_LIMITS.auditNote),
        patch.reviewLaneEnteredAt !== undefined
          ? patch.reviewLaneEnteredAt
          : nextStage === "review" && current.stage !== "review"
            ? Date.now()
            : current.reviewLaneEnteredAt,
        Math.max(0, Math.min(10, Math.round(patch.autoRevisionCount ?? current.autoRevisionCount))),
        nextVerdict,
        (patch.criticSummary ?? (workGoesOn ? "" : current.criticSummary)).slice(0, 600),
        patch.lastHeartbeatAt !== undefined ? patch.lastHeartbeatAt : current.lastHeartbeatAt,
        patch.lastError !== undefined
          ? (patch.lastError ? patch.lastError.slice(0, 1000) : null)
          : current.lastError,
        nextBlockedKind,
        nextBlockedReason,
        nextHumanReason,
        nextHumanJustification,
        JSON.stringify(
          (patch.ownedPaths ?? current.ownedPaths ?? [])
            .map((p) => p.trim().slice(0, 300))
            .filter(Boolean)
            .slice(0, 30),
        ),
        JSON.stringify((patch.handoffPackets ?? current.handoffPackets ?? []).slice(-12)),
        patch.lastExecutionReceipt !== undefined
          ? patch.lastExecutionReceipt
            ? JSON.stringify(patch.lastExecutionReceipt)
            : null
          : current.lastExecutionReceipt
            ? JSON.stringify(current.lastExecutionReceipt)
            : null,
        nextMergeStatus,
        patch.tournamentState !== undefined
          ? patch.tournamentState
            ? JSON.stringify(patch.tournamentState)
            : null
          : current.tournamentState
            ? JSON.stringify(current.tournamentState)
            : null,
        nextStage,
        nextStage === "done" ? (current.finishedAt ?? Date.now()) : null,
        Date.now(),
        id,
      );
    if (
      nextEnvironmentId !== current.environmentId ||
      nextBranchName !== current.branchName ||
      (nextStage === "done" && current.stage !== "done")
    ) {
      this.rememberTaskWorkspace(id, {
        projectId: current.projectId,
        environmentId: nextEnvironmentId,
        branchName: nextBranchName,
      });
    }
    if (nextStage === "done" && current.stage !== "done") {
      this.closeOpenTakeovers(id);
      this.db
        .prepare(
          `UPDATE subtasks SET status = 'done', progress_pct = 100, updated_at = ?
           WHERE task_id = ? AND status != 'done'`,
        )
        .run(Date.now(), id);
      this.updateTaskStartState(id, { failures: 0, managerTold: false, retry: null, feedback: [], quarantine: null });
      this.closeEscalations(id, "done");
    } else if (
      isParkedTask({ stage: nextStage, blockedKind: nextBlockedKind }) &&
      nextBlockedKind !== current.blockedKind
    ) {
      this.closeEscalations(id, "parked");
    } else if (
      (nextStage === "review" && current.stage !== "review") ||
      (patch.currentStepIndex ?? 0) > current.currentStepIndex
    ) {
      this.closeEscalations(id, "passed");
    }
    if (nextStage !== current.stage && (current.stage === "done" || nextStage === "doing")) {
      this.reopenCompletedProject(current.projectId);
    }
    this.followReviewRound(id, current, nextStage, patch.criticVerdict);
    return this.getTask(id)!;
  }

  /** Opens a new round when work that was handed in starts again, and ties a new verdict to its submission. */
  private followReviewRound(
    id: string,
    before: TaskItem,
    stage: TaskStage,
    verdict: CriticVerdict | undefined,
  ): void {
    const state = this.getTaskReviewState(id);
    const wasHandedIn =
      state.handedIn || before.stage === "review" || before.stage === "done" || before.criticVerdict !== "none";
    if ((stage === "doing" || stage === "backlog") && wasHandedIn) {
      const newest = this.db
        .prepare("SELECT id FROM evidence_items WHERE task_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(id) as { id: string } | undefined;
      this.updateTaskReviewState(id, {
        round: state.round + 1,
        after: newest?.id ?? null,
        handedIn: false,
        judged: null,
        retry: null,
        checked: null,
      });
      // The commands and checks of the attempt that ended here say nothing about the next one.
      this.db.prepare("UPDATE tasks SET last_execution_receipt_json = NULL WHERE id = ?").run(id);
      this.setMeta(evidenceThreadKey(id), null);
    } else if ((stage === "review" || stage === "done") && !state.handedIn) {
      this.updateTaskReviewState(id, { handedIn: true });
    }
    if (before.stage === "review" && stage !== "review") {
      // The review was decided, so its question no longer climbs to the owner.
      this.db
        .prepare(
          `UPDATE escalations
           SET level = 'resolved', resolved_by = level, resolution_summary = ?, updated_at = ?
           WHERE task_id = ? AND level IN ('project_gm', 'executive_gm')
             AND attempts_json LIKE '%"action":"review_question"%'`,
        )
        .run(
          this.getLocale() === "ar" ? "حُسمت المراجعة." : "The review was decided.",
          Date.now(),
          id,
        );
    }
    if (verdict !== undefined) {
      this.updateTaskReviewState(id, {
        judged: verdict === "none" ? null : this.getSubmission(id).key,
        approvable: true,
        ...(verdict === "none" ? {} : { retry: null }),
      });
    }
  }

  getTaskReviewState(taskId: string): TaskReviewState {
    const row = this.db.prepare("SELECT review_state_json FROM tasks WHERE id = ?").get(taskId) as
      | { review_state_json?: unknown }
      | undefined;
    return { ...NEW_REVIEW_STATE, ...parseJsonObject<Partial<TaskReviewState>>(row?.review_state_json) };
  }

  /** Bookkeeping, not work on the task: `updated_at` stays as it is. */
  updateTaskReviewState(taskId: string, patch: Partial<TaskReviewState>): void {
    this.db
      .prepare("UPDATE tasks SET review_state_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...this.getTaskReviewState(taskId), ...patch }), taskId);
  }

  getSubmission(taskId: string): Submission {
    const { round, after } = this.getTaskReviewState(taskId);
    const rows = this.db
      .prepare(
        `SELECT * FROM evidence_items
         WHERE task_id = ? AND origin IN ('', 'capture')
           AND rowid > COALESCE((SELECT rowid FROM evidence_items WHERE id = ?), 0)
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(taskId, after) as Record<string, unknown>[];
    const reports = rows.filter((r) => r.origin === "").map(mapEvidence);
    return {
      key: `${round}:${reports.length}:${reports[0]?.id ?? ""}`,
      reports,
      evidence: rows.map(mapEvidence),
    };
  }

  /** The agents' own reports of all rounds, newest first: work that was sent back has done something too. */
  listReports(taskId: string): EvidenceItem[] {
    const rows = this.db
      .prepare("SELECT * FROM evidence_items WHERE task_id = ? AND origin = '' ORDER BY created_at DESC, rowid DESC")
      .all(taskId) as Record<string, unknown>[];
    return rows.map(mapEvidence);
  }

  /** The finished work that an earlier answer of the owner stood for, by the id of that answer. */
  listWorkAgreedBefore(projectId: string): Array<{ answerId: string; taskId: string; title: string }> {
    const rows = this.db
      .prepare(
        `SELECT t.id, COALESCE(NULLIF(t.owner_title, ''), t.title) AS title, answer.value AS answer_id
         FROM tasks t, json_each(CASE WHEN json_valid(t.review_state_json) THEN t.review_state_json ELSE '{}' END, '$.stoodFor') answer
         WHERE t.project_id = ?`,
      )
      .all(projectId) as Array<{ id: string; title: string; answer_id: string }>;
    return rows.map((r) => ({ answerId: String(r.answer_id), taskId: r.id, title: r.title }));
  }

  /** Who asked for changes and what, newest first and whole: the summary keeps only the start of a long request. */
  listChangeRequests(taskId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT summary, details FROM evidence_items WHERE task_id = ? AND origin = 'change_request'
         ORDER BY rowid DESC LIMIT 6`,
      )
      .all(taskId) as Array<{ summary: string; details: string }>;
    return rows.map(({ summary, details }) => {
      const start = summary.indexOf(": ") + 2;
      return summary.length - start < SHOWN.changeRequest ? summary : summary.slice(0, start) + details;
    });
  }

  /** The stored verdict judged exactly what is handed in now. */
  hasCurrentVerdict(taskId: string): boolean {
    const { judged } = this.getTaskReviewState(taskId);
    return judged !== null && judged === this.getSubmission(taskId).key;
  }

  /** What waits for a decision in a project, longest waiting first. */
  listTasksInReview(projectId: string): TaskItem[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE stage = 'review' AND project_id = ? ORDER BY updated_at ASC")
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapTask);
  }

  /** The last question of this task that somebody answered; one that was only closed has no answer. */
  getLatestResolvedEscalationForTask(taskId: string): EscalationItem | null {
    const r = this.db
      .prepare(
        "SELECT * FROM escalations WHERE task_id = ? AND level = 'resolved' AND resolved_by != 'none' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return r ? mapEscalation(r) : null;
  }

  touchTaskHeartbeat(taskId: string, ts = Date.now()): void {
    this.db
      .prepare("UPDATE tasks SET last_heartbeat_at = ? WHERE id = ?")
      .run(ts, taskId);
  }

  getSmartHarnessPolicy(): SmartHarnessPolicy {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = 'smart_harness_policy' LIMIT 1")
      .get() as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_SMART_HARNESS_POLICY };
    try {
      return sanitizeSmartHarnessPolicy(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_SMART_HARNESS_POLICY };
    }
  }

  setSmartHarnessPolicy(patch: Partial<SmartHarnessPolicy>): SmartHarnessPolicy {
    const current = this.getSmartHarnessPolicy();
    const next = sanitizeSmartHarnessPolicy({ ...current, ...patch }, current);
    this.db
      .prepare(
        "INSERT INTO board_meta (key, value) VALUES ('smart_harness_policy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify(next));
    return next;
  }

  getAllProjectsGmDefault(): AllProjectsGmDefaultConfig {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = 'project_gm_default_config' LIMIT 1")
      .get() as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_ALL_PROJECTS_GM_DEFAULT, modelPool: [] };
    try {
      return sanitizeAllProjectsGmDefault(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_ALL_PROJECTS_GM_DEFAULT, modelPool: [] };
    }
  }

  setAllProjectsGmDefault(
    patch: Partial<AllProjectsGmDefaultConfig>,
  ): AllProjectsGmDefaultConfig {
    const current = this.getAllProjectsGmDefault();
    const next = sanitizeAllProjectsGmDefault({ ...current, ...patch }, current);
    this.db
      .prepare(
        "INSERT INTO board_meta (key, value) VALUES ('project_gm_default_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify(next));
    return next;
  }

  getUnifiedModelControllerState(): UnifiedModelControllerState {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = 'unified_model_controller_state' LIMIT 1")
      .get() as { value: string } | undefined;
    if (!row?.value) {
      return {
        ...DEFAULT_UNIFIED_MODEL_CONTROLLER_STATE,
        activeCloudroomProviderIds: [],
        hiddenCloudroomProviderIds: [],
      };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<UnifiedModelControllerState>;
      return {
        cloudroomConfigSynced: Boolean(parsed.cloudroomConfigSynced),
        activeCloudroomProviderIds: Array.isArray(parsed.activeCloudroomProviderIds)
          ? parsed.activeCloudroomProviderIds.filter((x): x is string => typeof x === "string")
          : [],
        hiddenCloudroomProviderIds: Array.isArray(parsed.hiddenCloudroomProviderIds)
          ? parsed.hiddenCloudroomProviderIds.filter((x): x is string => typeof x === "string")
          : [],
        plannedPrimaryProviderId:
          typeof parsed.plannedPrimaryProviderId === "string"
            ? parsed.plannedPrimaryProviderId
            : null,
        cloudroomDefaultProviderId:
          typeof parsed.cloudroomDefaultProviderId === "string"
            ? parsed.cloudroomDefaultProviderId
            : null,
        effectiveProviderId:
          typeof parsed.effectiveProviderId === "string" ? parsed.effectiveProviderId : null,
        effectiveSlotId:
          typeof parsed.effectiveSlotId === "string" ? parsed.effectiveSlotId : null,
        effectiveModel:
          typeof parsed.effectiveModel === "string" ? parsed.effectiveModel : null,
        fallbackActive: Boolean(parsed.fallbackActive),
        fallbackReason: typeof parsed.fallbackReason === "string" ? parsed.fallbackReason.slice(0, 240) : "",
        managedCloudroomDefault: Boolean(parsed.managedCloudroomDefault),
        lastSyncedAt:
          typeof parsed.lastSyncedAt === "number" && Number.isFinite(parsed.lastSyncedAt)
            ? parsed.lastSyncedAt
            : null,
        lastCloudroomDefaultSyncAt:
          typeof parsed.lastCloudroomDefaultSyncAt === "number" &&
          Number.isFinite(parsed.lastCloudroomDefaultSyncAt)
            ? parsed.lastCloudroomDefaultSyncAt
            : null,
        noModelAvailable: Boolean(parsed.noModelAvailable),
        nextModelAvailableAt:
          typeof parsed.nextModelAvailableAt === "number" &&
          Number.isFinite(parsed.nextModelAvailableAt)
            ? parsed.nextModelAvailableAt
            : null,
        noModelMessage:
          typeof parsed.noModelMessage?.ar === "string" &&
          typeof parsed.noModelMessage?.en === "string"
            ? {
                ar: parsed.noModelMessage.ar.slice(0, 600),
                en: parsed.noModelMessage.en.slice(0, 600),
              }
            : null,
        exclusiveListEmpty: Boolean(parsed.exclusiveListEmpty),
      };
    } catch {
      return {
        ...DEFAULT_UNIFIED_MODEL_CONTROLLER_STATE,
        activeCloudroomProviderIds: [],
        hiddenCloudroomProviderIds: [],
      };
    }
  }

  setUnifiedModelControllerState(
    patch: Partial<UnifiedModelControllerState>,
  ): UnifiedModelControllerState {
    patch = cleanFreeText(patch);
    const current = this.getUnifiedModelControllerState();
    const next: UnifiedModelControllerState = {
      ...current,
      ...patch,
      activeCloudroomProviderIds:
        patch.activeCloudroomProviderIds !== undefined
          ? [...new Set(patch.activeCloudroomProviderIds.filter((x) => typeof x === "string" && x.trim()))].slice(0, 40)
          : current.activeCloudroomProviderIds,
      hiddenCloudroomProviderIds:
        patch.hiddenCloudroomProviderIds !== undefined
          ? [...new Set(patch.hiddenCloudroomProviderIds.filter((x) => typeof x === "string" && x.trim()))].slice(0, 40)
          : current.hiddenCloudroomProviderIds,
      fallbackReason:
        patch.fallbackReason !== undefined
          ? patch.fallbackReason.slice(0, 240)
          : current.fallbackReason,
    };
    this.db
      .prepare(
        "INSERT INTO board_meta (key, value) VALUES ('unified_model_controller_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify(next));
    return next;
  }

  getProviderTelemetryUpdatedAt(): number | null {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = 'provider_telemetry_updated_at' LIMIT 1")
      .get() as { value: string } | undefined;
    if (!row?.value) return null;
    const n = Number(row.value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  setProviderTelemetryUpdatedAt(ts = Date.now()): void {
    this.db
      .prepare(
        "INSERT INTO board_meta (key, value) VALUES ('provider_telemetry_updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(Math.round(ts)));
  }

  /**
   * 3-level GM resolution (Executive GM -> All Projects' GM default -> Per-Project GM).
   * Pairs with resolveSeatExecutionSpec() (All Agents -> Per-Project Agents) for the full 5-level hierarchy.
   */
  resolveGmExecutionSpec(
    scope: "executive" | "project",
    projectId?: string | null,
  ): {
    mode: ModelMode;
    choices: ModelChoiceEntry[];
    /** The GM's own models that the owner's list and switches do not allow. */
    ignoredChoices: IgnoredModelChoice[];
    permissionMode: string | null;
    poolStrategy: PoolStrategy;
    source:
      | "exec_gm_custom"
      | "exec_gm_auto"
      | "all_projects_gm_custom"
      | "all_projects_gm_auto"
      | "project_gm_custom"
      | "project_gm_auto";
  } {
    const execSeat = this.getGmSeat();
    const resolveExec = (permissionMode = execSeat.permissionMode ?? null) => {
      const { choices: execChoices, ignoredChoices } = this.nextModelChoicesForGlobalSeat(execSeat.id, permissionMode);
      if (execSeat.modelMode === "custom" && execChoices.length > 0) {
        return {
          mode: "custom" as ModelMode,
          choices: execChoices,
          ignoredChoices,
          permissionMode,
          poolStrategy: execSeat.poolStrategy ?? "priority_fallback",
          source: "exec_gm_custom" as const,
        };
      }
      return {
        mode: "auto" as ModelMode,
        choices: [] as ModelChoiceEntry[],
        ignoredChoices,
        permissionMode,
        poolStrategy: "priority_fallback" as PoolStrategy,
        source: "exec_gm_auto" as const,
      };
    };

    if (scope === "executive" || !projectId) {
      return resolveExec();
    }

    const project = this.getProject(projectId);
    if (!project) return resolveExec();

    const allProj = this.getAllProjectsGmDefault();
    // However its models are chosen.
    const permissionMode = project.gmPermissionMode ?? allProj.permissionMode ?? execSeat.permissionMode ?? null;

    if (project.gmMode === "custom") {
      const { choices: pool, ignoredChoices } = this.splitOwnChoices(
        project.gmModelPool && project.gmModelPool.length > 0
          ? [...project.gmModelPool]
          : project.gmProviderId
            ? [
                {
                  providerId: project.gmProviderId,
                  model: project.gmModel ?? "",
                  reasoningLevel: project.gmReasoningLevel ?? "high",
                  permissionMode,
                },
              ]
            : [],
        permissionMode,
      );
      if (pool.length > 0) {
        return {
          mode: "custom",
          choices: pool,
          ignoredChoices,
          permissionMode,
          poolStrategy: project.gmPoolStrategy ?? "priority_fallback",
          source: "project_gm_custom",
        };
      }
      return {
        mode: "auto",
        choices: [],
        ignoredChoices,
        permissionMode,
        poolStrategy: "priority_fallback",
        source: "project_gm_auto",
      };
    }

    if (project.gmMode === "auto") {
      return {
        mode: "auto",
        choices: [],
        ignoredChoices: [],
        permissionMode,
        poolStrategy: "priority_fallback",
        source: "project_gm_auto",
      };
    }

    // project.gmMode === "inherit" -> what the project works with, else All Projects' GM default
    const ofProject = this.modelsOfProject(projectId);
    if (ofProject.length > 0) {
      const { choices, ignoredChoices } = this.splitOwnChoices(ofProject, permissionMode);
      return {
        mode: choices.length > 0 ? "custom" : "auto",
        choices,
        ignoredChoices,
        permissionMode,
        poolStrategy: "priority_fallback",
        source: choices.length > 0 ? "project_gm_custom" : "project_gm_auto",
      };
    }
    const { choices: allProjChoices, ignoredChoices } = this.splitOwnChoices(
      allProj.mode === "custom" ? allProj.modelPool : [],
      permissionMode,
    );
    if (allProjChoices.length > 0) {
      return {
        mode: "custom",
        choices: allProjChoices,
        ignoredChoices,
        permissionMode,
        poolStrategy: allProj.poolStrategy,
        source: "all_projects_gm_custom",
      };
    }
    if (allProj.mode === "inherit_exec") {
      return resolveExec(permissionMode);
    }
    return {
      mode: "auto",
      choices: [],
      ignoredChoices,
      permissionMode,
      poolStrategy: "priority_fallback",
      source: "all_projects_gm_auto",
    };
  }

  getModelOutcomeStatsMap(
    seatId?: string | null,
    windowDays = 14,
  ): Map<string, { passed: number; failed: number; rate: number }> {
    const since = Date.now() - Math.max(1, windowDays) * 86_400_000;
    const rows = (
      seatId
        ? this.db
            .prepare(
              `SELECT model_key, outcome
               FROM model_outcomes
               WHERE seat_id = ? AND created_at >= ?
               ORDER BY created_at DESC LIMIT 100`,
            )
            .all(seatId, since)
        : this.db
            .prepare(
              `SELECT model_key, outcome
               FROM model_outcomes
               WHERE created_at >= ?
               ORDER BY created_at DESC LIMIT 100`,
            )
            .all(since)
    ) as Array<{ model_key: string; outcome: string }>;
    const map = new Map<string, { passed: number; failed: number; rate: number }>();
    for (const r of rows) {
      // Stored keys carry the effort or a note ("codex/x (high) [project override]"): one model.
      const key = modelOfKey(String(r.model_key));
      const cur = map.get(key) ?? { passed: 0, failed: 0, rate: 0.5 };
      if (r.outcome === "passed") cur.passed += 1;
      else if (r.outcome === "failed") cur.failed += 1;
      const total = cur.passed + cur.failed;
      cur.rate = total > 0 ? cur.passed / total : 0.5;
      map.set(key, cur);
    }
    return map;
  }

  upsertProviderHealth(input: {
    providerId: string;
    status: ProviderHealthStatus;
    usedPercent?: number | null;
    resetsAtMs?: number | null;
    reason?: string;
    updatedAt?: number;
    windows?: ProviderWindowQuota[];
    pacingRegime?: ProviderPacingRegime;
    creditsRemaining?: number | null;
    creditsLimit?: number | null;
    displayName?: string;
    ready?: boolean;
    enabledInCloudroom?: boolean;
    pickerOrder?: number | null;
    source?: string;
    accounts?: ProviderAccountQuota[];
  }): ProviderHealthEntry {
    input = cleanFreeText(input);
    const providerId = input.providerId.slice(0, 80);
    const prevRow = this.db
      .prepare("SELECT * FROM provider_health WHERE provider_id = ? LIMIT 1")
      .get(providerId) as Record<string, unknown> | undefined;
    const updatedAt = input.updatedAt ?? Date.now();
    const used =
      input.usedPercent !== undefined
        ? input.usedPercent !== null && Number.isFinite(input.usedPercent)
          ? Math.max(0, Math.min(100, Math.round(input.usedPercent)))
          : null
        : prevRow && prevRow.used_percent !== null && prevRow.used_percent !== undefined
          ? Number(prevRow.used_percent)
          : null;
    // "Blocked" without a reset time does not erase the reset of the block that is running.
    const keepsRunningReset =
      input.status === "blocked" &&
      input.resetsAtMs === null &&
      prevRow?.status === "blocked" &&
      Number(prevRow.resets_at_ms) > updatedAt;
    const resets =
      input.resetsAtMs !== undefined && !keepsRunningReset
        ? input.resetsAtMs !== null && Number.isFinite(input.resetsAtMs)
          ? Math.round(input.resetsAtMs)
          : null
        : prevRow && prevRow.resets_at_ms !== null && prevRow.resets_at_ms !== undefined
          ? Number(prevRow.resets_at_ms)
          : null;
    const prevWindows: ProviderWindowQuota[] = prevRow?.windows_json
      ? (() => {
          try {
            const parsed = JSON.parse(String(prevRow.windows_json));
            return Array.isArray(parsed) ? (parsed as ProviderWindowQuota[]) : [];
          } catch {
            return [];
          }
        })()
      : [];
    // Preserve quota windows on partial cooldown updates (e.g. thread.failed 429).
    const windows = input.windows !== undefined ? input.windows : prevWindows;
    const pacingRegime: ProviderPacingRegime =
      input.pacingRegime ??
      (input.status === "blocked"
        ? "blocked"
        : prevRow?.pacing_regime === "blocked"
          ? "unknown"
          : ((prevRow?.pacing_regime as ProviderPacingRegime) ?? "unknown"));
    const creditsRemaining =
      input.creditsRemaining !== undefined
        ? input.creditsRemaining !== null && Number.isFinite(input.creditsRemaining)
          ? input.creditsRemaining
          : null
        : prevRow && prevRow.credits_remaining !== null && prevRow.credits_remaining !== undefined
          ? Number(prevRow.credits_remaining)
          : null;
    const creditsLimit =
      input.creditsLimit !== undefined
        ? input.creditsLimit !== null && Number.isFinite(input.creditsLimit)
          ? input.creditsLimit
          : null
        : prevRow && prevRow.credits_limit !== null && prevRow.credits_limit !== undefined
          ? Number(prevRow.credits_limit)
          : null;
    const displayName =
      input.displayName !== undefined
        ? input.displayName.slice(0, 80)
        : String(prevRow?.display_name ?? "");
    const ready =
      input.ready !== undefined
        ? input.ready
        : prevRow?.ready !== undefined
          ? Number(prevRow.ready) !== 0
          : true;
    const enabledInCloudroom =
      input.enabledInCloudroom !== undefined
        ? input.enabledInCloudroom
        : prevRow?.enabled_in_cloudroom !== undefined && prevRow?.enabled_in_cloudroom !== null
          ? Number(prevRow.enabled_in_cloudroom) !== 0
          : true;
    const pickerOrder =
      input.pickerOrder !== undefined
        ? input.pickerOrder !== null && Number.isFinite(input.pickerOrder)
          ? Math.round(input.pickerOrder)
          : null
        : prevRow?.picker_order !== undefined && prevRow?.picker_order !== null
          ? Number(prevRow.picker_order)
          : null;
    const source =
      input.source !== undefined
        ? input.source.slice(0, 60)
        : String(prevRow?.source ?? "");
    const prevAccounts: ProviderAccountQuota[] = prevRow?.accounts_json
      ? (() => {
          try {
            const parsed = JSON.parse(String(prevRow.accounts_json));
            return Array.isArray(parsed) ? (parsed as ProviderAccountQuota[]) : [];
          } catch {
            return [];
          }
        })()
      : [];
    const accounts = input.accounts !== undefined ? input.accounts : prevAccounts;
    const activeAcc = accounts.find((a) => a.inUse) ?? null;
    const reason = (input.reason ?? "").slice(0, 240);

    this.db
      .prepare(
        `INSERT INTO provider_health
          (provider_id, status, used_percent, resets_at_ms, reason, updated_at,
           windows_json, pacing_regime, credits_remaining, credits_limit, display_name, ready, source, accounts_json, enabled_in_cloudroom, picker_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           status = excluded.status,
           used_percent = excluded.used_percent,
           resets_at_ms = excluded.resets_at_ms,
           reason = excluded.reason,
           updated_at = excluded.updated_at,
           windows_json = excluded.windows_json,
           pacing_regime = excluded.pacing_regime,
           credits_remaining = excluded.credits_remaining,
           credits_limit = excluded.credits_limit,
           display_name = excluded.display_name,
           ready = excluded.ready,
           source = excluded.source,
           accounts_json = excluded.accounts_json,
           enabled_in_cloudroom = excluded.enabled_in_cloudroom,
           picker_order = excluded.picker_order`,
      )
      .run(
        providerId,
        input.status,
        used,
        resets,
        reason,
        updatedAt,
        JSON.stringify(windows),
        pacingRegime,
        creditsRemaining,
        creditsLimit,
        displayName,
        ready ? 1 : 0,
        source,
        JSON.stringify(accounts),
        enabledInCloudroom ? 1 : 0,
        pickerOrder,
      );
    const now = Date.now();
    const hoursLeft =
      resets !== null && resets > now ? Math.round(((resets - now) / 3_600_000) * 10) / 10 : null;
    const daysLeft = hoursLeft !== null ? Math.round((hoursLeft / 24) * 10) / 10 : null;
    return {
      providerId,
      status: input.status,
      usedPercent: used,
      resetsAtMs: resets,
      reason,
      updatedAt,
      windows,
      pacingRegime,
      daysLeft,
      hoursLeft,
      remainingPct: used !== null ? Math.max(0, 100 - used) : null,
      creditsRemaining,
      creditsLimit,
      ...(displayName ? { displayName } : {}),
      ready,
      enabledInCloudroom,
      pickerOrder,
      ...(source ? { source } : {}),
      accounts,
      activeAccountId: activeAcc?.id ?? null,
      activeAccountLabel: activeAcc?.label ?? null,
    };
  }

  listProviderHealth(): ProviderHealthEntry[] {
    const now = Date.now();
    const rows = this.db
      .prepare(
        "SELECT * FROM provider_health ORDER BY CASE WHEN picker_order IS NULL THEN 9999 ELSE picker_order END ASC, provider_id ASC",
      )
      .all() as Record<string, unknown>[];
    return rows.map((r) => {
      const usedPercent =
        r.used_percent === null || r.used_percent === undefined
          ? null
          : Number(r.used_percent);
      const resetsAtMs =
        r.resets_at_ms === null || r.resets_at_ms === undefined
          ? null
          : Number(r.resets_at_ms);
      let windows: ProviderWindowQuota[] = [];
      if (r.windows_json) {
        try {
          const parsed = JSON.parse(String(r.windows_json));
          if (Array.isArray(parsed)) {
            windows = parsed.map((w: Record<string, unknown>) => {
              const wReset =
                typeof w.resetsAtMs === "number" && Number.isFinite(w.resetsAtMs)
                  ? w.resetsAtMs
                  : null;
              const wUsed =
                typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)
                  ? Math.max(0, Math.min(100, Math.round(w.usedPercent)))
                  : 0;
              const wHours =
                wReset !== null && wReset > now
                  ? Math.round(((wReset - now) / 3_600_000) * 10) / 10
                  : null;
              return {
                label: String(w.label ?? "Quota"),
                ...(typeof w.model === "string" ? { model: w.model } : {}),
                usedPercent: wUsed,
                remainingPct: Math.max(0, 100 - wUsed),
                resetsAtMs: wReset,
                windowDurationMs:
                  typeof w.windowDurationMs === "number" && Number.isFinite(w.windowDurationMs)
                    ? w.windowDurationMs
                    : null,
                hoursLeft: wHours,
                daysLeft: wHours !== null ? Math.round((wHours / 24) * 10) / 10 : null,
                ...(typeof w.reportedAtMs === "number" ? { reportedAtMs: w.reportedAtMs } : {}),
              };
            });
          }
        } catch {
          windows = [];
        }
      }
      const hoursLeft =
        resetsAtMs !== null && resetsAtMs > now
          ? Math.round(((resetsAtMs - now) / 3_600_000) * 10) / 10
          : null;
      const daysLeft = hoursLeft !== null ? Math.round((hoursLeft / 24) * 10) / 10 : null;
      const displayName = String(r.display_name ?? "");
      const source = String(r.source ?? "");
      let accounts: ProviderAccountQuota[] = [];
      if (r.accounts_json) {
        try {
          const parsed = JSON.parse(String(r.accounts_json));
          if (Array.isArray(parsed)) {
            accounts = parsed.map((a: Record<string, unknown>) => {
              const aReset =
                typeof a.resetsAtMs === "number" && Number.isFinite(a.resetsAtMs)
                  ? a.resetsAtMs
                  : null;
              const aHours =
                aReset !== null && aReset > now
                  ? Math.round(((aReset - now) / 3_600_000) * 10) / 10
                  : null;
              return {
                id: String(a.id ?? ""),
                label: String(a.label ?? a.id ?? ""),
                plan: typeof a.plan === "string" && a.plan ? a.plan : null,
                inUse: Boolean(a.inUse),
                usable: a.usable === undefined ? true : Boolean(a.usable),
                limitedUntilMs:
                  typeof a.limitedUntilMs === "number" && Number.isFinite(a.limitedUntilMs)
                    ? a.limitedUntilMs
                    : null,
                windows: Array.isArray(a.windows) ? (a.windows as ProviderWindowQuota[]) : [],
                pacingRegime: (a.pacingRegime as ProviderPacingRegime) ?? "unknown",
                usedPercent:
                  typeof a.usedPercent === "number" && Number.isFinite(a.usedPercent)
                    ? a.usedPercent
                    : null,
                remainingPct:
                  typeof a.remainingPct === "number" && Number.isFinite(a.remainingPct)
                    ? a.remainingPct
                    : null,
                resetsAtMs: aReset,
                hoursLeft: aHours,
                daysLeft: aHours !== null ? Math.round((aHours / 24) * 10) / 10 : null,
                error: typeof a.error === "string" && a.error ? a.error : null,
              };
            });
          }
        } catch {
          accounts = [];
        }
      }
      const activeAcc = accounts.find((a) => a.inUse) ?? null;
      return {
        providerId: String(r.provider_id),
        status: (r.status as ProviderHealthStatus) ?? "unknown",
        usedPercent,
        resetsAtMs,
        reason: String(r.reason ?? ""),
        updatedAt: Number(r.updated_at ?? 0),
        windows,
        pacingRegime: (r.pacing_regime as ProviderPacingRegime) ?? "unknown",
        daysLeft,
        hoursLeft,
        remainingPct: usedPercent !== null ? Math.max(0, 100 - usedPercent) : null,
        creditsRemaining:
          r.credits_remaining === null || r.credits_remaining === undefined
            ? null
            : Number(r.credits_remaining),
        creditsLimit:
          r.credits_limit === null || r.credits_limit === undefined
            ? null
            : Number(r.credits_limit),
        ...(displayName ? { displayName } : {}),
        ready: r.ready === undefined ? true : Number(r.ready) !== 0,
        enabledInCloudroom:
          r.enabled_in_cloudroom === undefined || r.enabled_in_cloudroom === null
            ? true
            : Number(r.enabled_in_cloudroom) !== 0,
        pickerOrder:
          r.picker_order === undefined || r.picker_order === null
            ? null
            : Number(r.picker_order),
        ...(source ? { source } : {}),
        accounts,
        activeAccountId: activeAcc?.id ?? null,
        activeAccountLabel: activeAcc?.label ?? null,
      };
    });
  }

  /**
   * Blocks a provider after a quota or outage error. A guessed cooldown never shortens a reset
   * that is already known from the error, the running block or a used-up quota window.
   */
  recordProviderCooldown(input: {
    providerId: string;
    resetsAtMs?: number | null;
    defaultCooldownMs: number;
    reason: string;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    const prev = this.listProviderHealth().find((h) => h.providerId === input.providerId);
    const runningBlock = this.providerBlockedUntil(input.providerId, now) ?? 0;
    const toldReset = Math.max(
      Number.isFinite(input.resetsAtMs) && input.resetsAtMs! > now
        ? Math.min(input.resetsAtMs!, now + MAX_PROVIDER_BLOCK_MS)
        : 0,
      knownQuotaResetAt(input.providerId, prev?.windows ?? [], now) ?? 0,
    );
    const until = Math.max(runningBlock, toldReset || now + input.defaultCooldownMs);
    this.upsertProviderHealth({
      providerId: input.providerId,
      status: "blocked",
      resetsAtMs: until,
      reason:
        until === runningBlock && prev?.reason ? prev.reason : redactSensitiveText(input.reason),
      updatedAt: now,
    });
  }

  /**
   * Releases every block that has ended and returns those providers; the others get the end that
   * their full quota windows really have. A cooldown whose reason is `notTheProvider` had no
   * ground: it ends now, unless the quota is used up.
   */
  clearExpiredProviderBlocks(
    now = Date.now(),
    notTheProvider: (reason: string) => boolean = () => false,
  ): string[] {
    const blocked = this.db
      .prepare(
        `SELECT provider_id, resets_at_ms, updated_at, windows_json, used_percent, reason
         FROM provider_health WHERE status = 'blocked'`,
      )
      .all() as Array<ProviderBlockRow & { used_percent: number | null; reason: string | null }>;
    const release = this.db.prepare(
      `UPDATE provider_health
       SET status = 'allowed',
           pacing_regime = 'unknown',
           resets_at_ms = NULL,
           used_percent = CASE WHEN used_percent >= 98 THEN NULL ELSE used_percent END,
           reason = ?,
           updated_at = ?
       WHERE provider_id = ?`,
    );
    const hold = this.db.prepare(
      "UPDATE provider_health SET resets_at_ms = ? WHERE provider_id = ?",
    );
    const ids: string[] = [];
    for (const row of blocked) {
      const groundless = (row.used_percent ?? 0) < 98 && notTheProvider(row.reason ?? "");
      const until = providerBlockEndsAt(
        groundless ? { ...row, resets_at_ms: null, updated_at: 0 } : row,
        now,
      );
      if (until !== null) {
        if (until !== row.resets_at_ms) hold.run(until, row.provider_id);
        continue;
      }
      release.run(groundless ? "" : "Cooldown reset elapsed", now, row.provider_id);
      ids.push(row.provider_id);
    }
    return ids;
  }

  /** When the provider's block ends by itself; null when nothing blocks it at `now`. */
  providerBlockedUntil(providerId: string, now = Date.now()): number | null {
    const r = this.db
      .prepare(
        `SELECT provider_id, resets_at_ms, updated_at, windows_json
         FROM provider_health WHERE provider_id = ? AND status = 'blocked' LIMIT 1`,
      )
      .get(providerId) as ProviderBlockRow | undefined;
    return r ? providerBlockEndsAt(r, now) : null;
  }

  isProviderHealthy(providerId: string, now = Date.now()): boolean {
    const r = this.db
      .prepare(
        `SELECT provider_id, status, ready, resets_at_ms, updated_at, windows_json
         FROM provider_health WHERE provider_id = ? LIMIT 1`,
      )
      .get(providerId) as
      | (ProviderBlockRow & { status: string; ready: number | null })
      | undefined;
    if (!r) return true;
    if (r.ready === 0) return false;
    return r.status !== "blocked" || providerBlockEndsAt(r, now) === null;
  }

  getLiveDeskData(projectId?: string | null): {
    activeTasks: TaskItem[];
    seats: AgentSeat[];
    pipelines: PipelineTemplate[];
    projectNames: Map<string, string>;
  } {
    const allDeps = this.listAllTaskDependencies();
    const activeRows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM tasks WHERE stage = 'doing' AND owner_kind = 'agent' AND project_id = ? ORDER BY priority ASC, updated_at DESC",
            )
            .all(projectId)
        : this.db
            .prepare(
              "SELECT * FROM tasks WHERE stage = 'doing' AND owner_kind = 'agent' ORDER BY priority ASC, updated_at DESC",
            )
            .all()
    ) as Record<string, unknown>[];
    const activeTasks = activeRows.map((r) => {
      const t = mapTask(r);
      t.dependsOn = allDeps.get(t.id) ?? [];
      return t;
    });
    const seats = (
      this.db
        .prepare("SELECT * FROM agent_seats ORDER BY is_gm DESC, created_at ASC")
        .all() as Record<string, unknown>[]
    ).map(mapSeat);
    const pipelines = (
      this.db
        .prepare("SELECT * FROM pipeline_templates ORDER BY id ASC")
        .all() as Record<string, unknown>[]
    ).map(mapPipeline);
    const projectRows = this.db
      .prepare("SELECT project_id, name FROM project_profiles")
      .all() as Array<{ project_id: string; name: string }>;
    const projectNames = new Map<string, string>();
    for (const row of projectRows) {
      projectNames.set(String(row.project_id), String(row.name));
    }
    return {
      activeTasks,
      seats,
      pipelines,
      projectNames,
    };
  }

  deleteTask(id: string): void {
    // Finished work still reaches the project; unfinished work goes with its task.
    if (this.getTask(id)?.stage !== "done") {
      this.withdrawQueuedMerges(id, this.say("حُذف العمل قبل أن يكتمل، فلا يدخل المشروع.", "The work was deleted unfinished, so it does not go into the project."));
    }
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    this.closeOpenTakeovers(id);
    this.closeEscalations(id, "deleted");
    this.registeredPathsVersion += 1;
  }

  createSubtask(input: {
    taskId: string;
    title: string;
    ownerKind?: OwnerKind;
    assignedSeatId?: string | null;
    humanOnlyReason?: HumanOnlyReason | null;
    humanOnlyJustification?: string;
  }): SubtaskItem {
    input = cleanFreeText(input);
    const task = this.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const id = makeId("sub");
    const now = Date.now();
    const ownerKind = input.ownerKind ?? "agent";
    const humanOnlyReason = ownerKind === "human" ? (input.humanOnlyReason ?? null) : null;
    const humanOnlyJustification =
      ownerKind === "human" ? (input.humanOnlyJustification ?? "").slice(0, 400) : "";
    const maxOrder = (
      this.db
        .prepare("SELECT COALESCE(MAX(order_index), -1) as m FROM subtasks WHERE task_id = ?")
        .get(input.taskId) as { m: number }
    ).m;
    this.db
      .prepare(
        `INSERT INTO subtasks
          (id, task_id, title, owner_kind, assigned_seat_id, status, progress_pct, evidence_summary, human_only_reason, human_only_justification, order_index, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'todo', 0, '', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.title.slice(0, FIELD_LIMITS.subtaskTitle),
        ownerKind,
        input.assignedSeatId ?? task.assignedSeatId,
        humanOnlyReason,
        humanOnlyJustification,
        maxOrder + 1,
        now,
        now,
      );
    // Adding a new runnable subtask to a held task clears an inferred/explicit hold so watchdog can inspect it.
    if (task.stage === "blocked" && task.blockedKind === "gm_dependency_hold") {
      this.db
        .prepare("UPDATE tasks SET blocked_kind = 'none', updated_at = ? WHERE id = ?")
        .run(now, input.taskId);
    }
    return mapSubtask(
      this.db.prepare("SELECT * FROM subtasks WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  getSubtask(id: string): SubtaskItem | null {
    const row = this.db
      .prepare("SELECT * FROM subtasks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapSubtask(row) : null;
  }

  listSubtasksForTask(taskId: string): SubtaskItem[] {
    return (
      this.db
        .prepare("SELECT * FROM subtasks WHERE task_id = ? ORDER BY order_index ASC, created_at ASC")
        .all(taskId) as Record<string, unknown>[]
    ).map(mapSubtask);
  }

  updateSubtask(
    id: string,
    patch: Partial<{
      title: string;
      ownerKind: OwnerKind;
      assignedSeatId: string | null;
      status: SubtaskStatus;
      progressPct: number;
      evidenceSummary: string;
      humanOnlyReason: HumanOnlyReason | null;
      humanOnlyJustification: string;
      ownedPaths: string[];
      handoffPackets: HandoffPacket[];
      lastExecutionReceipt: ExecutionReceipt | null;
      mergeStatus: TaskMergeStatus;
      tournamentState: TaskTournamentState | null;
    }>,
  ): SubtaskItem {
    patch = cleanFreeText(patch);
    const row = this.db
      .prepare("SELECT * FROM subtasks WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Subtask not found: ${id}`);
    const current = mapSubtask(row);
    const nextStatus = patch.status ?? current.status;
    const nextOwnerKind = patch.ownerKind ?? current.ownerKind;
    const nextHumanReason =
      nextOwnerKind === "agent"
        ? null
        : patch.humanOnlyReason !== undefined
          ? patch.humanOnlyReason
          : current.humanOnlyReason;
    const nextHumanJustification =
      nextOwnerKind === "agent"
        ? ""
        : patch.humanOnlyJustification !== undefined
          ? patch.humanOnlyJustification.slice(0, 400)
          : current.humanOnlyJustification;
    const nextProgress =
      nextStatus === "done"
        ? 100
        : nextStatus === "todo"
          ? 0
          : patch.progressPct !== undefined
            ? clampPct(patch.progressPct)
            : current.progressPct;
    this.db
      .prepare(
        `UPDATE subtasks
         SET title = ?, owner_kind = ?, assigned_seat_id = ?, status = ?, progress_pct = ?, evidence_summary = ?, human_only_reason = ?, human_only_justification = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        (patch.title ?? current.title).slice(0, FIELD_LIMITS.subtaskTitle),
        nextOwnerKind,
        patch.assignedSeatId !== undefined
          ? patch.assignedSeatId
          : current.assignedSeatId,
        nextStatus,
        nextProgress,
        (patch.evidenceSummary ?? current.evidenceSummary).slice(0, 1000),
        nextHumanReason,
        nextHumanJustification,
        Date.now(),
        id,
      );
    return mapSubtask(
      this.db.prepare("SELECT * FROM subtasks WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  deleteSubtask(id: string): void {
    this.db.prepare("DELETE FROM subtasks WHERE id = ?").run(id);
  }

  addEvidence(input: {
    taskId: string;
    subtaskId?: string | null;
    authorSeatId?: string | null;
    kind?: EvidenceKind;
    summary: string;
    details?: string;
    attachments?: EvidenceAttachment[];
    highlights?: string[];
    caveats?: string[];
    forOwner?: string;
    /** Leave out for the agents' own reports. */
    origin?: EvidenceOrigin;
  }): EvidenceItem {
    input = cleanFreeText(input);
    const task = this.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const id = makeId("ev");
    const now = Date.now();
    const attachments = (input.attachments ?? []).slice(0, 16);
    const highlights = (input.highlights ?? [])
      .map((s) => s.trim().slice(0, AGENT_LIMITS.highlight))
      .filter(Boolean)
      .slice(0, 8);
    const caveats = (input.caveats ?? [])
      .map((s) => s.trim().slice(0, AGENT_LIMITS.caveat))
      .filter(Boolean)
      .slice(0, AGENT_LIMITS.caveats);
    this.db
      .prepare(
        `INSERT INTO evidence_items
          (id, task_id, subtask_id, author_seat_id, kind, summary, details, attachments_json, highlights_json, caveats_json, for_owner, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.subtaskId ?? null,
        input.authorSeatId ?? null,
        input.kind ?? "report",
        input.summary.slice(0, AGENT_LIMITS.reportSummary),
        (input.details ?? "").slice(0, AGENT_LIMITS.reportDetails),
        JSON.stringify(attachments),
        JSON.stringify(highlights),
        JSON.stringify(caveats),
        (input.forOwner ?? "").trim().slice(0, 300),
        input.origin ?? "",
        now,
      );
    this.registeredPathsVersion += 1;
    return mapEvidence(
      this.db.prepare("SELECT * FROM evidence_items WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  enrichEvidence(
    id: string,
    patch: {
      attachments?: EvidenceAttachment[];
      highlights?: string[];
      caveats?: string[];
    },
  ): EvidenceItem | null {
    patch = cleanFreeText(patch);
    const row = this.db
      .prepare("SELECT * FROM evidence_items WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const current = mapEvidence(row);
    const nextAttachments = patch.attachments
      ? patch.attachments.slice(0, 16)
      : current.attachments;
    const nextHighlights = patch.highlights
      ? patch.highlights.map((s) => s.trim().slice(0, AGENT_LIMITS.highlight)).filter(Boolean).slice(0, 8)
      : current.highlights;
    const nextCaveats = patch.caveats
      ? patch.caveats.map((s) => s.trim().slice(0, AGENT_LIMITS.caveat)).filter(Boolean).slice(0, AGENT_LIMITS.caveats)
      : current.caveats;
    this.db
      .prepare(
        `UPDATE evidence_items
         SET attachments_json = ?, highlights_json = ?, caveats_json = ?
         WHERE id = ?`,
      )
      .run(
        JSON.stringify(nextAttachments),
        JSON.stringify(nextHighlights),
        JSON.stringify(nextCaveats),
        id,
      );
    this.registeredPathsVersion += 1;
    return mapEvidence(
      this.db.prepare("SELECT * FROM evidence_items WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  countEvidenceForTask(taskId: string): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) as n FROM evidence_items WHERE task_id = ?")
        .get(taskId) as { n: number }
    ).n;
  }

  listEvidenceForTask(taskId: string): EvidenceItem[] {
    const rows = this.db
      .prepare("SELECT * FROM evidence_items WHERE task_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(taskId) as Record<string, unknown>[];
    return rows.map(mapEvidence);
  }

  askDecision(input: {
    projectId?: string | null;
    taskId?: string | null;
    prompt: string;
    choices: string[];
    recommendedChoices?: string[];
    recommendation?: string;
    selectionMode?: SelectionMode;
    allowManual?: boolean;
    category?: DecisionCategory;
    blocking?: boolean;
    designOptions?: DesignOption[];
    appliedChoice?: string | null;
    choiceIntents?: OwnerAnswerIntent[];
    details?: string;
    /** Which of his 5 decisions it is; "none": the team settles it. Left out: nobody has judged it yet. */
    ownerGate?: OwnerGateCategory;
    /** The question it takes the place of. It keeps the time to which he has put that one off. */
    replaces?: string;
    /** The first question about the same screen or part. */
    lookOf?: string;
  }): DecisionCard {
    input = cleanFreeText(input);
    const id = makeId("dec");
    const now = Date.now();
    const choices = input.choices.slice(0, 8).map((c) => c.slice(0, 160));
    const recommended = (input.recommendedChoices ?? [])
      .map((c) => c.slice(0, 160))
      .slice(0, 8);
    const category = input.category ?? "requirements";
    // A design holds back only the task that builds it, and only while its card says so.
    const blocking = input.blocking ?? category !== "design";
    const designOptions = (input.designOptions ?? []).slice(0, 5);
    // Read before it is asked: from then on it may stand in the place of what he has put off.
    const putOffUntil = blocking ? this.putOffUntil(input.taskId, input.replaces) : null;
    this.db
      .prepare(
        `INSERT INTO decisions
          (id, project_id, task_id, prompt, choices_json, recommended_choices_json, recommendation, selection_mode, allow_manual, category, blocking, design_options_json, applied_choice, selected_choices_json, manual_answer, status, answer, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', NULL, 'open', NULL, ?, NULL)`,
      )
      .run(
        id,
        input.projectId ?? null,
        input.taskId ?? null,
        input.prompt.slice(0, 600),
        JSON.stringify(choices),
        JSON.stringify(recommended),
        (input.recommendation ?? "").slice(0, 600),
        input.selectionMode ?? "single",
        input.allowManual === false ? 0 : 1,
        category,
        blocking ? 1 : 0,
        JSON.stringify(designOptions),
        input.appliedChoice ? input.appliedChoice.slice(0, 160) : null,
        now,
      );
    this.setChoiceIntents("decisions", id, choices, input.choiceIntents);
    if (putOffUntil) this.postponeMatter(heldKey.answer(id), putOffUntil);
    if (input.details) {
      this.db.prepare("UPDATE decisions SET details = ? WHERE id = ?").run(input.details.slice(0, 600), id);
    }
    if (input.lookOf) this.db.prepare("UPDATE decisions SET look_of = ? WHERE id = ?").run(input.lookOf, id);
    if (input.ownerGate) this.setDecisionGate(id, input.ownerGate);
    if (input.projectId && blocking && category === "requirements") {
      this.updateProjectProfile({
        projectId: input.projectId,
        intakeStatus: "awaiting_answers",
      });
    }
    this.logActivity({
      projectId: input.projectId ?? null,
      taskId: input.taskId ?? null,
      actorSeatId: "seat_gm",
      kind: "decision_asked",
      summary: `${
        blocking
          ? this.getLocale() === "ar" ? "سؤال ينتظر المالك" : "A question for the owner"
          : this.getLocale() === "ar" ? "سؤال يحسمه الفريق" : "A question the team settles"
      }: ${input.prompt.slice(0, 140)}`,
    });
    this.registeredPathsVersion += 1;
    return mapDecision(
      this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  getDecision(id: string): DecisionCard | null {
    const row = this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? mapDecision(row) : null;
  }

  listOpenDecisions(): DecisionCard[] {
    const rows = this.db.prepare("SELECT * FROM decisions WHERE status = 'open' ORDER BY created_at, rowid").all();
    return (rows as Record<string, unknown>[]).map(mapDecision);
  }

  /** What was asked about looks in this project, answered or open, the newest word first. */
  listDesignDecisions(projectId: string): DecisionCard[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM decisions WHERE project_id = ? AND category = 'design' ORDER BY COALESCE(answered_at, created_at) DESC, rowid DESC LIMIT 20",
      )
      .all(projectId);
    return (rows as Record<string, unknown>[]).map(mapDecision);
  }

  /** Its manager writes the question again from now on; null: he could not be told. */
  setDecisionSentBack(id: string, at: number | null): void {
    this.db.prepare("UPDATE decisions SET sent_back_at = ? WHERE id = ? AND status = 'open'").run(at, id);
  }

  /** The answers after which the team still needs words, a time or a file from him. */
  setNeedsWords(id: string, choices: readonly string[]): void {
    const texts = choices.map((text) => cleanFreeText(text).slice(0, 160));
    this.db.prepare("UPDATE decisions SET needs_words_json = ? WHERE id = ?").run(JSON.stringify(texts), id);
  }

  setDecisionGate(id: string, gate: OwnerGateCategory): void {
    this.db.prepare("UPDATE decisions SET owner_gate = ? WHERE id = ?").run(gate, id);
  }

  /** The team goes on with this choice. The card stays open, so the owner can still choose otherwise. */
  goOnWithChoice(id: string, choice: string, recommendation?: string): DecisionCard | null {
    this.db
      .prepare(
        `UPDATE decisions SET blocking = 0, applied_choice = ?, recommendation = COALESCE(?, recommendation)
         WHERE id = ? AND status = 'open'`,
      )
      .run(choice.slice(0, 160), recommendation ? cleanFreeText(recommendation).slice(0, 600) : null, id);
    this.leaveObstacleToManagers(id);
    return this.getDecision(id);
  }

  /** The owner is no longer asked about this task, so its managers have their full time for what it is stuck on. */
  private leaveObstacleToManagers(decisionId: string): void {
    this.db
      .prepare(
        `UPDATE escalations SET level_entered_at = ?
         WHERE level IN ('project_gm', 'executive_gm')
           AND task_id = (SELECT task_id FROM decisions WHERE id = ? AND status = 'open')`,
      )
      .run(Date.now(), decisionId);
  }

  answerDecision(
    id: string,
    answer: string,
    extra?: { selectedChoices?: string[]; manualAnswer?: string | null; pressed?: HisPress },
  ): DecisionCard {
    answer = redactSensitiveText(answer);
    extra = cleanFreeText(extra);
    const row = this.db
      .prepare("SELECT * FROM decisions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Decision not found: ${id}`);
    const now = Date.now();
    const selected = (extra?.selectedChoices ?? (answer ? [answer] : []))
      .slice(0, 8)
      .map((c) => c.slice(0, 160));
    const manual = extra?.manualAnswer?.trim() ? extra.manualAnswer.trim().slice(0, 1000) : null;
    const summary = (
      answer.trim() ||
      [...selected, ...(manual ? [`Manual: ${manual}`] : [])].join(" | ")
    ).slice(0, 600);
    this.db
      .prepare(
        `UPDATE decisions
         SET status = 'answered', answer = ?, selected_choices_json = ?, manual_answer = ?, pressed_json = ?, answered_at = ?
         WHERE id = ?`,
      )
      .run(summary, JSON.stringify(selected), manual, storedPress(extra?.pressed, now), now, id);
    const updated = mapDecision(
      this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>,
    );
    this.logActivity({
      projectId: updated.projectId,
      taskId: updated.taskId,
      actorSeatId: null,
      kind: "decision_answered",
      summary: `${this.viaLocalCall("Answered", "أُجيب عن السؤال")}: ${(updated.pressed ? answerInWords(updated, this.getLocale() === "ar") : summary).slice(0, 140)}`,
    });
    return updated;
  }

  /**
   * What each plain choice of a card does with the work, in the order of the choices. The intent is
   * stored with the option, so nobody has to guess it from the wording of the owner's answer.
   */
  setChoiceIntents(
    table: "decisions" | "escalations",
    id: string,
    choices: readonly string[],
    intents: readonly OwnerAnswerIntent[] | undefined,
  ): void {
    if (!intents || intents.length === 0) return;
    const stored = choices.flatMap((text, i) =>
      intents[i] ? [{ text: cleanFreeText(text).slice(0, 160), intent: intents[i] }] : [],
    );
    this.db
      .prepare(`UPDATE ${table} SET choice_intents_json = ? WHERE id = ?`)
      .run(JSON.stringify(stored), id);
  }

  getChoiceIntents(
    table: "decisions" | "escalations",
    id: string,
  ): Array<{ text: string; intent: OwnerAnswerIntent }> {
    const row = this.db
      .prepare(`SELECT choice_intents_json AS json FROM ${table} WHERE id = ?`)
      .get(id) as { json: string | null } | undefined;
    if (!row?.json) return [];
    try {
      const stored = JSON.parse(row.json) as Array<{ text: string; intent: OwnerAnswerIntent }>;
      return stored.filter((s) => typeof s?.text === "string" && OWNER_ANSWER_INTENTS.includes(s.intent));
    } catch {
      return [];
    }
  }

  /** Open questions that hold a project back until the owner has answered all of them. */
  countOpenRequirementQuestions(projectId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM decisions WHERE project_id = ? AND status = 'open' AND blocking = 1 AND category = 'requirements'",
      )
      .get(projectId) as { n: number };
    return Number(row.n);
  }

  setAnswerWaitingForGm(decisionId: string, waiting: boolean): void {
    this.db
      .prepare("UPDATE decisions SET gm_delivery_pending = ? WHERE id = ?")
      .run(waiting ? 1 : 0, decisionId);
  }

  /** Answers whose delivery to the Project GM is not confirmed yet, oldest first. */
  listAnswersWaitingForGm(projectId: string): DecisionCard[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM decisions WHERE project_id = ? AND status = 'answered' AND gm_delivery_pending = 1 ORDER BY answered_at ASC, rowid ASC",
      )
      .all(projectId) as Record<string, unknown>[];
    return rows.map(mapDecision);
  }

  /** The current round of "is this project finished?"; stored, so a reload does not ask twice. */
  getFinalRound(projectId: string): FinalRound | null {
    try {
      const round = JSON.parse(this.getMeta(`final_approval:${projectId}`) ?? "null") as FinalRound | null;
      return typeof round?.doneCount === "number" ? round : null;
    } catch {
      return null;
    }
  }

  setFinalRound(projectId: string, round: FinalRound | null): void {
    this.setMeta(`final_approval:${projectId}`, round && JSON.stringify(round));
  }

  /** The question whether the owner accepts the finished project, while it waits for his answer. */
  getOpenFinalApproval(projectId: string): DecisionCard | null {
    const id = this.getFinalRound(projectId)?.decisionId;
    const card = id ? this.getDecision(id) : null;
    return card?.status === "open" ? card : null;
  }

  /** Once everything is finished again he is asked anew; a question that still waits is taken back. */
  endFinalRound(projectId: string): void {
    const open = this.getOpenFinalApproval(projectId);
    if (open) {
      this.deleteDecision(open.id);
      this.logActivity({
        projectId,
        taskId: null,
        actorSeatId: null,
        kind: "final_approval_withdrawn",
        summary:
          this.getLocale() === "ar"
            ? "سُحب سؤال الاعتماد النهائي: للمشروع عمل جديد أو هدف جديد."
            : "The question about the final approval was withdrawn: the project has new work or a new goal.",
      });
    }
    this.setFinalRound(projectId, null);
  }

  deleteDecision(id: string): void {
    this.leaveObstacleToManagers(id);
    this.db.prepare("DELETE FROM decisions WHERE id = ?").run(id);
    this.registeredPathsVersion += 1;
  }

  createEscalation(input: {
    projectId: string;
    taskId: string;
    workerThreadId?: string | null;
    level?: EscalationLevel;
    obstacleSummary: string;
    rawDetails?: string;
    choices?: string[];
  }): EscalationItem {
    input = cleanFreeText(input);
    const id = makeId("esc");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO escalations
          (id, project_id, task_id, worker_thread_id, level, obstacle_summary, raw_details,
           attempts_json, l1_attempts, l2_attempts, plain_summary, why_human_needed,
           recommended_action, choices_json, research_status, research_thread_id,
           research_solutions_json, resolution_summary, resolved_by, level_entered_at,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 0, 0, '', '', '', ?, 'idle', NULL, '[]', '', 'none', ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.taskId,
        input.workerThreadId ?? null,
        input.level ?? "project_gm",
        cutAtWord(input.obstacleSummary, 600),
        (input.rawDetails ?? "").slice(0, 6000),
        JSON.stringify((input.choices ?? []).slice(0, 6)),
        now,
        now,
        now,
      );
    return this.getEscalation(id)!;
  }

  getEscalation(id: string): EscalationItem | null {
    const row = this.db
      .prepare("SELECT * FROM escalations WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapEscalation(row) : null;
  }

  findOpenEscalationByTask(taskId: string): EscalationItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM escalations WHERE task_id = ? AND level != 'resolved' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapEscalation(row) : null;
  }

  /** Questions about this task that the owner himself decided, newest first. */
  listQuestionsAnsweredByOwner(taskId: string): EscalationItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM escalations
         WHERE task_id = ? AND level = 'resolved' AND resolved_by = 'owner'
           AND resolution_summary NOT LIKE 'Superseded by owner choice on %'
         ORDER BY updated_at DESC`,
      )
      .all(taskId) as Record<string, unknown>[];
    return rows.map(mapEscalation);
  }

  findEscalationByResearchThread(threadId: string): EscalationItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM escalations WHERE research_thread_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(threadId) as Record<string, unknown> | undefined;
    return row ? mapEscalation(row) : null;
  }

  listEscalations(opts?: {
    projectId?: string | null;
    taskId?: string;
    openOnly?: boolean;
    limit?: number;
  }): EscalationItem[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.taskId) {
      clauses.push("task_id = ?");
      params.push(opts.taskId);
    }
    if (opts?.openOnly) {
      clauses.push("level != 'resolved'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 80));
    const rows = this.db
      // An open one is never pushed out by many settled ones.
      .prepare(`SELECT * FROM escalations ${where} ORDER BY level = 'resolved', updated_at DESC LIMIT ${limit}`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapEscalation);
  }

  updateEscalation(
    id: string,
    patch: Partial<{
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
      sentBackAt: number | null;
      ownerGate: OwnerGateCategory | null;
      needsWords: string[] | null;
      pressed: HisPress;
      levelEnteredAt: number;
    }>,
  ): EscalationItem {
    patch = cleanFreeText(patch);
    const existing = this.getEscalation(id);
    if (!existing) throw new Error(`Escalation not found: ${id}`);
    const now = Date.now();
    const needsWords = patch.needsWords !== undefined ? patch.needsWords : existing.needsWords;
    const levelEnteredAt = patch.levelEnteredAt ?? existing.levelEnteredAt;
    this.db
      .prepare(
        `UPDATE escalations
         SET worker_thread_id = ?, level = ?, obstacle_summary = ?, raw_details = ?,
             attempts_json = ?, l1_attempts = ?, l2_attempts = ?, plain_summary = ?,
             why_human_needed = ?, recommended_action = ?, choices_json = ?,
             research_status = ?, research_thread_id = ?, research_solutions_json = ?,
             resolution_summary = ?, resolved_by = ?, sent_back_at = ?, owner_gate = ?, needs_words_json = ?,
             pressed_json = COALESCE(?, pressed_json), level_entered_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.workerThreadId !== undefined ? patch.workerThreadId : existing.workerThreadId,
        patch.level ?? existing.level,
        cutAtWord(patch.obstacleSummary ?? existing.obstacleSummary, 600),
        (patch.rawDetails ?? existing.rawDetails).slice(0, 6000),
        JSON.stringify((patch.attempts ?? existing.attempts).slice(-20)),
        Math.max(0, Math.min(10, patch.l1Attempts ?? existing.l1Attempts)),
        Math.max(0, Math.min(10, patch.l2Attempts ?? existing.l2Attempts)),
        cutAtWord(patch.plainSummary ?? existing.plainSummary, 600),
        (patch.whyHumanNeeded ?? existing.whyHumanNeeded).slice(0, 400),
        (patch.recommendedAction ?? existing.recommendedAction).slice(0, 300),
        JSON.stringify((patch.choices ?? existing.choices).slice(0, 6)),
        patch.researchStatus ?? existing.researchStatus,
        patch.researchThreadId !== undefined ? patch.researchThreadId : existing.researchThreadId,
        JSON.stringify((patch.researchSolutions ?? existing.researchSolutions).slice(0, 3)),
        cutAtWord(patch.resolutionSummary ?? existing.resolutionSummary, 600),
        patch.resolvedBy ?? existing.resolvedBy,
        patch.sentBackAt !== undefined ? patch.sentBackAt : (existing.sentBackAt ?? null),
        patch.ownerGate !== undefined ? patch.ownerGate : (existing.ownerGate ?? null),
        needsWords ? JSON.stringify(needsWords.map((text) => text.slice(0, 160))) : null,
        storedPress(patch.pressed, levelEnteredAt),
        levelEnteredAt,
        now,
        id,
      );
    return this.getEscalation(id)!;
  }

  updateDecisionUiSpec(id: string, uiSpec: InteractionUiSpec | null): void {
    this.db
      .prepare("UPDATE decisions SET ui_spec_json = ? WHERE id = ?")
      .run(uiSpec ? JSON.stringify(cleanFreeText(uiSpec)) : null, id);
  }

  updateDecisionResponsePayload(
    id: string,
    payload: InteractionResponsePayload | null,
  ): void {
    this.db
      .prepare("UPDATE decisions SET response_payload_json = ? WHERE id = ?")
      .run(payload ? JSON.stringify(cleanFreeText(payload)) : null, id);
  }

  updateEscalationUiSpec(id: string, uiSpec: InteractionUiSpec | null): void {
    this.db
      .prepare("UPDATE escalations SET ui_spec_json = ?, updated_at = ? WHERE id = ?")
      .run(uiSpec ? JSON.stringify(cleanFreeText(uiSpec)) : null, Date.now(), id);
  }

  updateEscalationResponsePayload(
    id: string,
    payload: InteractionResponsePayload | null,
  ): void {
    this.db
      .prepare("UPDATE escalations SET response_payload_json = ?, updated_at = ? WHERE id = ?")
      .run(payload ? JSON.stringify(cleanFreeText(payload)) : null, Date.now(), id);
  }

  appendEscalationAttempt(
    id: string,
    attempt: Omit<EscalationAttempt, "createdAt"> & { createdAt?: number },
  ): EscalationItem {
    attempt = cleanFreeText(attempt);
    const existing = this.getEscalation(id);
    if (!existing) throw new Error(`Escalation not found: ${id}`);
    const next: EscalationAttempt[] = [
      ...existing.attempts,
      {
        level: attempt.level,
        summary: attempt.summary.slice(0, 500),
        action: (attempt.action ?? "").slice(0, 240),
        createdAt: attempt.createdAt ?? Date.now(),
      },
    ].slice(-20);
    return this.updateEscalation(id, { attempts: next });
  }

  /**
   * A question ends with the work it is about: then no answer may start the task again. What already waits
   * for the owner stays with him, unless the task is finished or gone.
   */
  closeEscalations(taskId: string, why: "done" | "deleted" | "parked" | "passed"): void {
    const reason = {
      done: ["أُغلق السؤال لأن المهمة اكتملت.", "Closed because the task is finished."],
      deleted: ["أُغلق السؤال لأن المهمة حُذفت.", "Closed because the task was deleted."],
      parked: ["أُغلق السؤال لأن المهمة وُضعت جانباً.", "Closed because the task was put aside."],
      passed: ["أُغلق السؤال لأن العمل تجاوز هذه النقطة.", "Closed because the work got past this point."],
    }[why][this.getLocale() === "ar" ? 0 : 1];
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE escalations SET level = 'resolved', resolution_summary = ?, level_entered_at = ?, updated_at = ?
         WHERE task_id = ? AND level NOT IN ('resolved', ?)`,
      )
      .run(reason, now, now, taskId, why === "done" || why === "deleted" ? "resolved" : "human");
  }

  /** `hisWords`: all that he said, where `summary` is something else or shorter. Empty when he only pressed. */
  recordOwnerDirective(input: {
    projectId?: string | null;
    taskId?: string | null;
    sourceKind: string;
    sourceId?: string | null;
    actionKind: OwnerDirectiveActionKind;
    summary: string;
    details?: string;
    hisWords?: string;
    supersedesPrior?: boolean;
    createdAt?: number;
  }): OwnerDirective {
    input = cleanFreeText(input);
    const id = makeId("odir");
    const createdAt = input.createdAt ?? Date.now();
    const projectId = input.projectId ? input.projectId.slice(0, 160) : null;
    const taskId = input.taskId ? input.taskId.slice(0, 120) : null;
    const sourceKind = input.sourceKind.trim().slice(0, 60) || "ui";
    const sourceId = input.sourceId ? input.sourceId.slice(0, 160) : null;
    const summary = input.summary.replace(/\s+/g, " ").trim().slice(0, 300);
    const details = (input.details ?? "").trim().slice(0, 1200);
    const supersedesPrior = input.supersedesPrior !== false;
    this.db
      .prepare(
        `INSERT INTO owner_directives
          (id, project_id, task_id, source_kind, source_id, action_kind, summary, details, his_words, supersedes_prior, undone, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        projectId,
        taskId,
        sourceKind,
        sourceId,
        input.actionKind,
        summary,
        details,
        (input.hisWords ?? input.summary).trim().slice(0, MOST_CHARS_HE_SAYS),
        supersedesPrior ? 1 : 0,
        createdAt,
      );
    return {
      id,
      projectId,
      taskId,
      sourceKind,
      sourceId,
      actionKind: input.actionKind,
      summary,
      details,
      supersedesPrior,
      undone: false,
      createdAt,
    };
  }

  listOwnerDirectives(opts?: {
    projectId?: string | null;
    taskId?: string | null;
    limit?: number;
    includeUndone?: boolean;
    kinds?: readonly OwnerDirectiveActionKind[];
    /** With all his words, and with what he said about the whole board. */
    forComparison?: boolean;
  }): OwnerDirective[] {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const where: string[] = [];
    const params: unknown[] = [];
    if (!opts?.includeUndone) {
      where.push("undone = 0");
    }
    if (opts?.taskId) {
      where.push("task_id = ?");
      params.push(opts.taskId);
    } else if (opts?.projectId) {
      where.push(opts.forComparison ? "(project_id = ? OR project_id IS NULL)" : "project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.kinds) {
      where.push(`action_kind IN (${opts.kinds.map(() => "?").join(", ")})`);
      params.push(...opts.kinds);
    }
    const sql = `SELECT * FROM owner_directives${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      sourceKind: String(r.source_kind),
      sourceId: r.source_id ? String(r.source_id) : null,
      actionKind: String(r.action_kind) as OwnerDirectiveActionKind,
      summary: String(r.summary ?? ""),
      details: String(r.details ?? ""),
      supersedesPrior: Number(r.supersedes_prior ?? 1) !== 0,
      undone: Number(r.undone ?? 0) !== 0,
      createdAt: Number(r.created_at ?? 0),
      ...(r.came_from ? { cameFrom: String(r.came_from) } : {}),
      ...(opts?.forComparison && typeof r.his_words === "string" ? { hisWords: r.his_words } : {}),
    }));
  }

  /** What the owner told the agents on a task while they worked, oldest first. */
  listOwnerSteers(taskId: string, limit = 3): string[] {
    const rows = this.db
      .prepare(
        `SELECT details FROM owner_directives
         WHERE undone = 0 AND task_id = ? AND action_kind = 'steer'
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(taskId, limit) as Array<{ details: string }>;
    return rows.map((r) => r.details).reverse();
  }

  getLatestActiveOwnerDirectiveForTask(
    taskId: string,
    projectId?: string | null,
  ): OwnerDirective | null {
    // A word to the agent or a permission does not change whether the task runs, so it hides no Stop or Resume.
    const decides = "action_kind NOT IN ('steer', 'prompt_answer')";
    const row = (
      projectId
        ? this.db
            .prepare(
              `SELECT * FROM owner_directives
               WHERE undone = 0
                 AND ((task_id = ? AND ${decides}) OR (task_id IS NULL AND project_id = ? AND (action_kind IN ('pause_project', 'resume_project')
                     OR (action_kind = 'give_order' AND instr(details, ?) > 0))))
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(taskId, projectId, taskId)
        : this.db
            .prepare(
              `SELECT * FROM owner_directives
               WHERE undone = 0 AND task_id = ? AND ${decides}
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(taskId)
    ) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      projectId: row.project_id ? String(row.project_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      sourceKind: String(row.source_kind),
      sourceId: row.source_id ? String(row.source_id) : null,
      actionKind: String(row.action_kind) as OwnerDirectiveActionKind,
      summary: String(row.summary ?? ""),
      details: String(row.details ?? ""),
      supersedesPrior: Number(row.supersedes_prior ?? 1) !== 0,
      undone: Number(row.undone ?? 0) !== 0,
      createdAt: Number(row.created_at ?? 0),
    };
  }

  listTastePreferences(): TastePreference[] {
    const rows = this.db
      .prepare("SELECT * FROM taste_preferences ORDER BY weight DESC, updated_at DESC LIMIT 120")
      .all() as Record<string, unknown>[];
    return rows.map(mapTaste);
  }

  upsertTastePreference(input: {
    id?: string;
    projectId?: string | null;
    trait: string;
    category?: string;
    weight?: number;
    evidence?: string;
  }): TastePreference {
    input = cleanFreeText(input);
    const now = Date.now();
    const trait = cutAtWord(input.trait.trim().toLowerCase(), 80);
    if (!trait) throw new Error("Taste trait is required.");
    const projectId = input.projectId ?? null;
    const category = (input.category ?? "design").trim().slice(0, 40) || "design";
    const existing = this.db
      .prepare(
        projectId
          ? "SELECT * FROM taste_preferences WHERE project_id = ? AND lower(trait) = ? LIMIT 1"
          : "SELECT * FROM taste_preferences WHERE project_id IS NULL AND lower(trait) = ? LIMIT 1",
      )
      .get(...(projectId ? [projectId, trait] : [trait])) as Record<string, unknown> | undefined;

    if (existing) {
      const nextWeight = Math.max(-3, Math.min(20, Math.round(input.weight ?? Number(existing.weight ?? 1))));
      this.db
        .prepare(
          "UPDATE taste_preferences SET weight = ?, category = ?, evidence = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          nextWeight,
          category,
          (input.evidence ?? String(existing.evidence ?? "")).slice(0, 240),
          now,
          String(existing.id),
        );
      return mapTaste(
        this.db.prepare("SELECT * FROM taste_preferences WHERE id = ?").get(String(existing.id)) as Record<string, unknown>,
      );
    }

    const id = input.id ?? makeId("taste");
    const weight = Math.max(-3, Math.min(20, Math.round(input.weight ?? 1)));
    this.db
      .prepare(
        `INSERT INTO taste_preferences (id, project_id, trait, category, weight, evidence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, trait, category, weight, (input.evidence ?? "").slice(0, 240), now);
    return mapTaste(
      this.db.prepare("SELECT * FROM taste_preferences WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  deleteTastePreference(id: string): void {
    this.db.prepare("DELETE FROM taste_preferences WHERE id = ?").run(id);
  }

  copyProjectModelConfig(fromProjectId: string, toProjectId: string): void {
    if (fromProjectId === toProjectId) return;
    const src = this.getProject(fromProjectId);
    if (!src) throw new Error(`Source project not found: ${fromProjectId}`);
    this.ensureProjectPlaceholder(toProjectId, toProjectId);
    // An agent that only works there has no place here.
    const overrides = this.listProjectSeatOverrides(fromProjectId).filter((ov) => this.getSeat(ov.seatId)?.scope === "global");
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE project_profiles
           SET gm_mode = ?, gm_provider_id = ?, gm_model = ?, gm_reasoning_level = ?,
               gm_model_pool_json = ?, gm_pool_strategy = ?, own_models_json = ?, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(
          src.gmMode,
          src.gmProviderId,
          src.gmModel,
          src.gmReasoningLevel,
          JSON.stringify(src.gmModelPool ?? []),
          src.gmPoolStrategy ?? "priority_fallback",
          ownModelsJson(src.ownModels),
          now,
          toProjectId,
        );
      this.resetProjectSeatOverrides(toProjectId);
      for (const { seatId, modelMode, modelPool, poolStrategy } of overrides) {
        this.upsertProjectSeatOverride({ projectId: toProjectId, seatId, modelMode, modelPool, poolStrategy });
      }
    });
    tx();
  }

  private bumpTasteWeight(
    projectId: string | null,
    trait: string,
    delta: number,
    category: string,
    evidence: string,
  ): void {
    const clean = cutAtWord(trait.trim().toLowerCase(), 80);
    if (!clean) return;
    const existing = this.db
      .prepare(
        projectId
          ? "SELECT id, weight FROM taste_preferences WHERE project_id = ? AND lower(trait) = ? LIMIT 1"
          : "SELECT id, weight FROM taste_preferences WHERE project_id IS NULL AND lower(trait) = ? LIMIT 1",
      )
      .get(...(projectId ? [projectId, clean] : [clean])) as { id: string; weight: number } | undefined;
    const nextWeight = Math.max(-3, Math.min(20, (existing?.weight ?? 0) + delta));
    this.upsertTastePreference({
      id: existing?.id,
      projectId,
      trait: clean,
      category,
      weight: nextWeight,
      evidence,
    });
  }

  recordTasteFromDecision(
    card: DecisionCard,
    selectedChoices: readonly string[],
    manualAnswer?: string | null,
  ): void {
    const selectedSet = new Set(selectedChoices.map((s) => s.trim().toLowerCase()).filter(Boolean));
    if (card.designOptions.length > 0) {
      for (const opt of card.designOptions) {
        const picked = selectedSet.has(opt.title.trim().toLowerCase());
        for (const tag of opt.tags) {
          if (picked) {
            if (card.projectId) {
              this.bumpTasteWeight(card.projectId, tag, 2, "design", `Picked "${opt.title}"`);
            }
            this.bumpTasteWeight(null, tag, 1, "design", `Picked "${opt.title}"`);
          } else if (card.selectionMode === "single" && selectedSet.size > 0) {
            if (card.projectId) {
              this.bumpTasteWeight(card.projectId, tag, -1, "design", `Skipped "${opt.title}"`);
            }
          }
        }
      }
    }
    if (manualAnswer && manualAnswer.trim()) {
      this.bumpTasteWeight(card.projectId, redactSensitiveText(manualAnswer), 3, card.category, `Manual answer on ${card.id}`);
    }
  }

  /** `joined`: many clicks on one setting are one line, which says how it is now. */
  logActivity(entry: Omit<ActivityEntry, "id" | "createdAt">, { joined = false } = {}): ActivityEntry {
    const id = makeId("act");
    const now = Date.now();
    const safeSummary = redactSensitiveText(entry.summary).slice(0, 600);
    if (joined) {
      this.db
        .prepare("DELETE FROM activity_log WHERE kind = ? AND project_id IS ? AND task_id IS ? AND actor_seat_id IS ? AND created_at > ?")
        .run(entry.kind.slice(0, 64), entry.projectId, entry.taskId, entry.actorSeatId, now - SAME_SETTING_MS);
    }
    this.db
      .prepare(
        `INSERT INTO activity_log (id, project_id, task_id, actor_seat_id, kind, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.projectId,
        entry.taskId,
        entry.actorSeatId,
        entry.kind.slice(0, 64),
        safeSummary,
        now,
      );
    // Keep log bounded to newest 500 entries, pruning periodically to avoid O(N) deletes per insert.
    this.activityInsertCounter += 1;
    if (this.activityInsertCounter >= 50) {
      this.activityInsertCounter = 0;
      this.pruneActivity();
    }
    return { id, ...entry, summary: safeSummary, createdAt: now };
  }

  /** Keeps the newest 500 lines, and what he has allowed or refused as long as his page tells it. */
  private pruneActivity() {
    return this.db
      .prepare(
        `DELETE FROM activity_log WHERE id NOT IN (SELECT id FROM activity_log ORDER BY created_at DESC LIMIT 500)
         AND NOT (kind = 'interaction_resolved' AND created_at > ?)`,
      )
      .run(Date.now() - PERMISSION_TOLD_MS);
  }

  /** The newest entry of every project that records work, from the whole log. */
  private listLatestWorkEntries(): Array<{ projectId: string; createdAt: number }> {
    return this.db
      .prepare(
        `SELECT project_id AS projectId, MAX(created_at) AS createdAt
         FROM activity_log
         WHERE project_id IS NOT NULL AND kind NOT IN (${NOT_WORK_ACTIVITY.map(() => "?").join(", ")})
         GROUP BY project_id`,
      )
      .all(...NOT_WORK_ACTIVITY) as Array<{ projectId: string; createdAt: number }>;
  }

  getDbFilePath(): string {
    return String((this.db as unknown as { name?: string }).name ?? "");
  }

  getProjectSourcePaths(): Array<{ projectId: string; name: string; sourcePath: string }> {
    const rows = this.db
      .prepare(
        "SELECT project_id, name, source_path FROM project_profiles WHERE source_path IS NOT NULL AND length(trim(source_path)) > 0",
      )
      .all() as Array<{ project_id: string; name: string; source_path: string }>;
    return rows.map((r) => ({
      projectId: String(r.project_id),
      name: String(r.name ?? ""),
      sourcePath: String(r.source_path).trim(),
    }));
  }

  getRegisteredPathsVersion(): number {
    return this.registeredPathsVersion;
  }

  getRegisteredMediaAndEvidencePathsSplit(): { allPaths: string[]; imagePaths: string[] } {
    if (this.registeredPathsCache?.version === this.registeredPathsVersion) {
      return {
        allPaths: this.registeredPathsCache.paths,
        imagePaths: this.registeredPathsCache.imagePaths,
      };
    }

    const projectRoots = new Map<string, string>();
    const projRows = this.db
      .prepare("SELECT project_id, source_path FROM project_profiles WHERE source_path IS NOT NULL AND length(trim(source_path)) > 0")
      .all() as Array<{ project_id: string; source_path: string }>;
    for (const r of projRows) {
      projectRoots.set(r.project_id, r.source_path.trim());
    }

    const taskProjects = new Map<string, string>();
    const taskRows = this.db
      .prepare("SELECT id, project_id FROM tasks")
      .all() as Array<{ id: string; project_id: string }>;
    for (const r of taskRows) {
      taskProjects.set(r.id, r.project_id);
    }

    const registeredAll = new Set<string>();
    const registeredImages = new Set<string>();
    const pushCandidate = (
      rawPath: unknown,
      projectId: string | null | undefined,
      imageOnly = false,
    ) => {
      if (typeof rawPath !== "string") return;
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.includes("\0")) return;
      if (/^https?:\/\//i.test(trimmed)) return;
      if (/^[\\/]{2}/.test(trimmed) || /^\\/.test(trimmed)) return;

      let resolved = trimmed;
      const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
      const isPosixAbs = trimmed.startsWith("/");
      if (!isWinAbs && !isPosixAbs) {
        const root = projectId ? projectRoots.get(projectId) : undefined;
        if (!root) return;
        const relClean = trimmed.replace(/^\.[\\/]/, "");
        if (!relClean) return;
        resolved = path.resolve(root, relClean);
        const normRoot = path.resolve(root).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
        const normResolved = resolved.replaceAll("\\", "/").toLowerCase();
        if (normResolved !== normRoot && !normResolved.startsWith(`${normRoot}/`)) return;
      }

      if (!isSafeAbsoluteLocalPath(resolved) || isSensitiveLocalFile(resolved)) return;
      const finalNorm = /^[A-Za-z]:[\\/]/.test(resolved)
        ? path.win32.normalize(resolved.replaceAll("/", "\\"))
        : path.normalize(resolved);
      const ext = extractFileExtension(finalNorm);
      if (imageOnly) {
        if (!IMAGE_EXTENSIONS.has(ext)) return;
        registeredImages.add(finalNorm);
        return;
      }
      registeredAll.add(finalNorm);
      if (IMAGE_EXTENSIONS.has(ext)) {
        registeredImages.add(finalNorm);
      }
    };

    const evRows = this.db
      .prepare("SELECT task_id, attachments_json FROM evidence_items WHERE attachments_json IS NOT NULL AND length(attachments_json) > 2")
      .all() as Array<{ task_id: string; attachments_json: string }>;
    for (const row of evRows) {
      let arr: unknown;
      try {
        arr = JSON.parse(row.attachments_json);
      } catch {
        continue;
      }
      if (!Array.isArray(arr)) continue;
      const projectId = taskProjects.get(row.task_id) ?? null;
      for (const att of arr) {
        if (att && typeof att === "object") {
          pushCandidate((att as { path?: unknown }).path, projectId, false);
        }
      }
    }

    const refRows = this.db
      .prepare("SELECT project_id, file_path FROM project_reference_images WHERE file_path IS NOT NULL AND length(trim(file_path)) > 0")
      .all() as Array<{ project_id: string; file_path: string }>;
    for (const row of refRows) {
      pushCandidate(row.file_path, row.project_id, false);
    }

    // [P0-1] design_options_json[].previewPath is strictly image-only and NEVER added to text allowedExactFiles.
    const decRows = this.db
      .prepare("SELECT project_id, design_options_json FROM decisions WHERE design_options_json IS NOT NULL AND length(design_options_json) > 2")
      .all() as Array<{ project_id: string | null; design_options_json: string }>;
    for (const row of decRows) {
      let opts: unknown;
      try {
        opts = JSON.parse(row.design_options_json);
      } catch {
        continue;
      }
      if (!Array.isArray(opts)) continue;
      for (const opt of opts) {
        if (opt && typeof opt === "object") {
          pushCandidate((opt as { previewPath?: unknown }).previewPath, row.project_id, true);
        }
      }
    }

    const paths = Array.from(registeredAll);
    const imagePaths = Array.from(registeredImages);
    this.registeredPathsCache = { version: this.registeredPathsVersion, paths, imagePaths };
    return { allPaths: paths, imagePaths };
  }

  listProjectReferenceImages(projectId?: string | null): ProjectReferenceImage[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM project_reference_images WHERE project_id = ? ORDER BY created_at DESC",
            )
            .all(projectId)
        : this.db
            .prepare(
              "SELECT * FROM project_reference_images ORDER BY created_at DESC LIMIT 200",
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapProjectReferenceImage);
  }

  getProjectReferenceImage(id: string): ProjectReferenceImage | null {
    const row = this.db
      .prepare("SELECT * FROM project_reference_images WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapProjectReferenceImage(row) : null;
  }

  addProjectReferenceImage(input: {
    id?: string;
    projectId: string;
    kind?: "image" | "document" | "file" | "link" | "note";
    label: string;
    filePath?: string;
    mimeType?: string;
    url?: string | null;
    noteText?: string;
    fileSize?: number;
    originalFilename?: string;
    createdAt?: number;
  }): ProjectReferenceImage {
    input = cleanFreeText(input);
    this.ensureProjectPlaceholder(input.projectId, input.projectId);
    const id = input.id ?? makeId("ref");
    const kind = input.kind ?? "image";
    const createdAt = input.createdAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO project_reference_images
          (id, project_id, kind, label, file_path, mime_type, url, note_text, file_size, original_filename, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        kind,
        input.label.slice(0, 160),
        (input.filePath ?? "").slice(0, 600),
        (input.mimeType ?? "application/octet-stream").slice(0, 120),
        input.url ? input.url.slice(0, 2048) : null,
        (input.noteText ?? "").slice(0, 8000),
        Math.max(0, Math.round(input.fileSize ?? 0)),
        (input.originalFilename ?? "").slice(0, 260),
        createdAt,
      );
    if (kind === "image") {
      this.updateProjectProfile({
        projectId: input.projectId,
        hasDesignReference: true,
      });
    }
    this.registeredPathsVersion += 1;
    return this.getProjectReferenceImage(id)!;
  }

  deleteProjectReferenceImage(id: string): ProjectReferenceImage | null {
    const existing = this.getProjectReferenceImage(id);
    if (!existing) return null;
    this.db.prepare("DELETE FROM project_reference_images WHERE id = ?").run(id);
    const remainingImages = (
      this.db
        .prepare("SELECT COUNT(*) as n FROM project_reference_images WHERE project_id = ? AND (kind = 'image' OR kind IS NULL)")
        .get(existing.projectId) as { n: number }
    ).n;
    if (remainingImages === 0) {
      this.updateProjectProfile({
        projectId: existing.projectId,
        hasDesignReference: false,
      });
    }
    this.registeredPathsVersion += 1;
    return existing;
  }

  /**
   * The board for the server's own decisions. Its rows are shared with every other caller; only the
   * projects are copies, because the watchdog changes them in place. Details of evidence and the long
   * texts of finished tasks are left out: ask listEvidenceForTask or getTask for them.
   */
  getSnapshot(): BoardSnapshot {
    const board = this.readBoard();
    return {
      ...board,
      projects: board.projects.map((p) => ({ ...p })),
      updatedAt: this.reserveBoardTime(),
    };
  }

  /** A board time no other board has: two boards of the same millisecond still have an order. */
  reserveBoardTime(): number {
    this.lastSnapshotUpdatedAt = Math.max(Date.now(), this.lastSnapshotUpdatedAt + 1);
    return this.lastSnapshotUpdatedAt;
  }

  /**
   * The last board as long as nothing was written since. Quota hours, the costs of today and the counts
   * of the last 24 hours move with the clock, so no board gets older than a minute or into the next day.
   */
  private readBoard(): BoardSnapshot {
    const now = Date.now();
    const key = `${this.writtenSoFar()} ${getModelListsVersion()}`;
    const last = this.lastBoard;
    if (last && last.key === key && now >= last.readAt && now < last.validUntil) return last.board;
    const board = this.readBoardNow();
    // A transaction may still be taken back, and the counter of changes does not tell.
    this.lastBoard = this.db.inTransaction
      ? null
      : { key, readAt: now, validUntil: Math.min(now + 60_000, nextLocalMidnight(now)), board };
    return board;
  }

  /** Another value after every write, whoever made it. */
  private writtenSoFar(): string {
    return `${this.getTotalChanges()} ${this.db.pragma("data_version", { simple: true })}`;
  }

  private mapTaskRows(table: string, rows: Record<string, unknown>[]): TaskItem[] {
    const dependencies = this.listAllTaskDependencies();
    for (const r of rows) r.depends_on = dependencies.get(String(r.id))?.join("\n") ?? "";
    return this.mapBoardRows(table, rows, (r) => ({ ...mapTask(r), dependsOn: dependencies.get(String(r.id)) ?? [] }));
  }

  /** A row that did not change keeps its object: nothing is parsed twice, and callers can compare by identity. */
  private mapBoardRows<T extends object>(
    table: string,
    rows: Record<string, unknown>[],
    map: (row: Record<string, unknown>) => T,
  ): T[] {
    const before = this.boardRows.get(table);
    const kept = new Map<string, BoardRow>();
    const mapped = rows.map((raw) => {
      const id = String(raw.id);
      const known = before?.get(id);
      const entry = known && isSameRow(known.raw, raw) ? known : { raw, row: sharedRow(map(raw)) };
      kept.set(id, entry);
      return entry.row as T;
    });
    this.boardRows.set(table, kept);
    return mapped;
  }

  /** All columns of a task, but not the long texts of finished work: they grow by a megabyte a day. */
  private getBoardTaskColumns(): string {
    this.boardTaskColumns ||= (this.db.pragma("table_info(tasks)") as Array<{ name: string }>)
      .map(({ name }) =>
        name === "description" || name === "handoff_packets_json"
          ? `CASE WHEN stage = 'done' THEN NULL ELSE ${name} END AS ${name}`
          : name,
      )
      .join(", ");
    return this.boardTaskColumns;
  }

  private readBoardNow(): BoardSnapshot {
    const projects = this.listProjects();
    const milestones = this.mapBoardRows(
      "milestones",
      this.db
        .prepare("SELECT * FROM milestones ORDER BY order_index ASC, created_at ASC")
        .all() as Record<string, unknown>[],
      mapMilestone,
    );
    const seats = this.mapBoardRows(
      "agent_seats",
      this.db
        .prepare("SELECT * FROM agent_seats ORDER BY is_gm DESC, created_at ASC")
        .all() as Record<string, unknown>[],
      mapSeat,
    );
    const seatThreads = this.listAgentSeatThreads();
    const agentMessages = this.listAgentMessages({ limit: 60 });
    const projectSeatOverrides = this.listProjectSeatOverrides();
    const pipelines = (
      this.db
        .prepare("SELECT * FROM pipeline_templates ORDER BY id ASC")
        .all() as Record<string, unknown>[]
    ).map(mapPipeline);
    const tasks = this.mapTaskRows(
      "tasks",
      this.db
        .prepare(`SELECT ${this.getBoardTaskColumns()} FROM tasks ORDER BY priority ASC, updated_at DESC`)
        .all() as Record<string, unknown>[],
    );
    const subtasks = this.mapBoardRows(
      "subtasks",
      this.db
        .prepare("SELECT * FROM subtasks ORDER BY order_index ASC, created_at ASC")
        .all() as Record<string, unknown>[],
      mapSubtask,
    );
    const evidence = this.mapBoardRows(
      "evidence_items",
      this.db
        .prepare(
          // Work that waits for a review comes first and with its proof; of other open work only the
          // titles of its reports, what the owner asked to be changed and its pictures are shown, and of the
          // newest finished work its pictures.
          `SELECT * FROM (
             SELECT e.id, task_id, subtask_id, author_seat_id, kind, summary,
               CASE WHEN t.stage = 'review' OR attachments_json LIKE '%"image"%' THEN attachments_json END AS attachments_json,
               CASE t.stage WHEN 'review' THEN highlights_json END AS highlights_json,
               CASE t.stage WHEN 'review' THEN caveats_json END AS caveats_json,
               CASE t.stage WHEN 'review' THEN for_owner END AS for_owner,
               CASE WHEN e.author_seat_id IS NULL AND e.origin = 'change_request' THEN e.details END AS details, e.created_at
             FROM tasks t JOIN evidence_items e ON e.task_id = t.id
             WHERE t.stage <> 'done' ORDER BY t.stage <> 'review', e.created_at DESC LIMIT 400)
           UNION ALL
           SELECT * FROM (
             SELECT id, task_id, subtask_id, author_seat_id, kind, summary,
               attachments_json, NULL, NULL, NULL, NULL, created_at
             FROM evidence_items
             WHERE task_id IN (SELECT id FROM tasks WHERE stage = 'done' ORDER BY finished_at DESC LIMIT 40)
               AND attachments_json LIKE '%"image"%'
             ORDER BY created_at DESC LIMIT 60)`,
        )
        .all() as Record<string, unknown>[],
      mapEvidence,
    );
    const decisions = this.mapBoardRows(
      "decisions",
      this.db
        // However many decisions the team takes, a question that waits for him is never cut off, and no answer that something still waits for.
        .prepare(
          `SELECT * FROM decisions
           WHERE id IN (SELECT id FROM decisions ORDER BY (status = 'open' AND blocking = 1) DESC, created_at DESC LIMIT 200)
             OR pressed_json LIKE '%"meant":"wait"%'
             OR task_id IN (SELECT id FROM tasks WHERE stage = 'blocked' AND blocked_kind = 'owner_hold')
             OR id IN (SELECT json_extract(start_wait_json, '$.questionId') FROM tasks WHERE stage = 'backlog' AND start_wait_json IS NOT NULL)
           ORDER BY (status = 'open' AND blocking = 1) DESC, created_at DESC, rowid`,
        )
        .all() as Record<string, unknown>[],
      mapDecision,
    );
    const projectReferenceImages = this.listProjectReferenceImages();
    const projectMemories = this.listProjectMemories();
    const mergeQueue = this.listMergeQueue();
    const projectLessons = this.listProjectLessons();
    const takeoverSessions = this.listTakeoverSessions(null, true);
    const heldActions = this.listHeldActions();
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const known = new Set([null, ...projects.map((p) => p.projectId)]);
    const orders = orderCards(this.listOwnerOrders(), (id) => taskById.get(id) ?? null, Date.now()).filter((order) =>
      known.has(order.projectId),
    );
    const postponed = this.listPostponed();
    const signIns = this.listSignIns();
    const modelStats = this.listModelOutcomeStats();
    const tasteProfile = this.listTastePreferences();
    const providerHealth = this.listProviderHealth();
    const smartHarnessPolicy = this.getSmartHarnessPolicy();
    const allProjectsGmDefault = this.getAllProjectsGmDefault();
    const escalations = this.listEscalations({ limit: 80 });
    const activity = this.mapBoardRows(
      "activity_log",
      this.db
        .prepare(
          `SELECT * FROM activity_log WHERE rowid IN (SELECT rowid FROM activity_log ORDER BY created_at DESC, rowid DESC LIMIT 80)
           OR rowid IN (SELECT rowid FROM activity_log WHERE kind = 'interaction_resolved' AND created_at > ? ORDER BY created_at DESC LIMIT 40)
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(Date.now() - PERMISSION_TOLD_MS) as Record<string, unknown>[],
      mapActivity,
    );
    const orchestrationScorecard = computeOrchestrationScorecard(
      { tasks, activity, mergeQueue, projectLessons },
      null,
      modelStats,
    );

    // Compute per-project lastActivityAt across board entities so lists sort like chat feeds.
    const activityTsMap = new Map<string, number>();
    const bumpActivity = (pid: string | null | undefined, ts: number | null | undefined) => {
      if (!pid || !Number.isFinite(ts ?? NaN) || !ts || ts <= 0) return;
      const prev = activityTsMap.get(pid) ?? 0;
      if (ts > prev) activityTsMap.set(pid, ts);
    };
    for (const t of tasks) bumpActivity(t.projectId, t.updatedAt);
    for (const a of this.listLatestWorkEntries()) bumpActivity(a.projectId, a.createdAt);
    for (const e of escalations) bumpActivity(e.projectId, e.updatedAt);
    for (const d of decisions) bumpActivity(d.projectId, d.createdAt);
    for (const tk of takeoverSessions) bumpActivity(tk.projectId, tk.updatedAt);
    const projectsWithActivity = projects.map((p) => {
      const lastActivityAt = activityTsMap.get(p.projectId);
      return lastActivityAt ? { ...p, lastActivityAt } : p;
    });

    const gmThreadId = this.getGmThreadId();
    const executiveOpsThreadId = this.getExecutiveOpsThreadId();

    return {
      schemaVersion: 2,
      locale: this.getLocale(),
      gmThreadId,
      executiveOpsThreadId,
      focusedProjectId: this.getFocusedProjectId(),
      mergedProjects: this.getMergedProjects(),
      publishedSite: this.getPublishedSite(),
      projects: projectsWithActivity,
      milestones,
      seats,
      seatThreads,
      agentMessages,
      projectSeatOverrides,
      pipelines,
      tasks,
      subtasks,
      evidence,
      decisions,
      projectReferenceImages,
      projectMemories,
      mergeQueue,
      projectLessons,
      takeoverSessions,
      heldActions,
      orders,
      postponed,
      signIns,
      phonePushSettings: this.getPhonePushSettings(),
      overnightMission: this.getOvernightMission(),
      morningHandover: this.getMorningHandover(),
      costSummary: this.getCostSummary(null),
      costSummaryByProject: this.getCostSummaryByProject(),
      orchestrationScorecard,
      tasteProfile,
      providerHealth,
      smartHarnessPolicy,
      unifiedModelController: this.getUnifiedModelControllerState(),
      noLongerOfferedModels: listNoLongerOffered([
        ...smartHarnessPolicy.autoModelPlan,
        ...smartHarnessPolicy.uncensoredModelPlan,
        ...allProjectsGmDefault.modelPool,
        ...seats.flatMap((s) => [s, ...s.modelPool]),
        ...projectSeatOverrides.flatMap((o) => o.modelPool),
        ...projects.flatMap((p) => [
          { providerId: p.gmProviderId, model: p.gmModel },
          ...(p.gmModelPool ?? []),
          ...(p.ownModels?.pool ?? []),
        ]),
      ]),
      modelsAtFullEffort: allAtFullEffort(smartHarnessPolicy),
      usedUpModels: [...smartHarnessPolicy.autoModelPlan, ...smartHarnessPolicy.uncensoredModelPlan]
        .filter(({ providerId, model }) => {
          const h = providerHealth.find((x) => x.providerId === providerId);
          const { autoSwitchAccounts } = smartHarnessPolicy;
          return quotaExhaustedUntilMs(h, Date.now(), autoSwitchAccounts, model) !== null;
        })
        .map(({ providerId, model }) => ({ providerId, model })),
      allProjectsGmDefault,
      chosenForAll: this.getChoiceForNewProjects(),
      providerTelemetryUpdatedAt: this.getProviderTelemetryUpdatedAt(),
      escalations,
      activity,
      updatedAt: 0,
    };
  }

  /* ── Takeover Sessions (Orchestration v3.0) ───────────────────────────── */

  createTakeoverSession(input: {
    taskId: string;
    projectId: string;
    threadId: string;
    kind: TakeoverKind;
    status?: TakeoverStatus;
    summary: string;
    instructionsAr?: string;
    instructionsEn?: string;
    targetUrl?: string | null;
    browserTabId?: string | null;
    desktopAppName?: string | null;
    terminalId?: string | null;
    interactionId?: string | null;
    originalVisibility?: ThreadVisibility;
  }): TakeoverSession {
    input = cleanFreeText(input);
    const id = makeId("tko");
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO takeover_sessions (
          id, task_id, project_id, thread_id, kind, status, summary,
          instructions_ar, instructions_en, target_url, browser_tab_id,
          desktop_app_name, terminal_id, interaction_id, original_visibility,
          owner_note, created_at, updated_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, NULL)`,
      )
      .run(
        id,
        input.taskId,
        input.projectId,
        input.threadId,
        input.kind,
        input.status ?? "waiting_human",
        input.summary.slice(0, 600),
        (input.instructionsAr ?? "").slice(0, 1000),
        (input.instructionsEn ?? "").slice(0, 1000),
        input.targetUrl ? input.targetUrl.slice(0, 1000) : null,
        input.browserTabId ? input.browserTabId.slice(0, 200) : null,
        input.desktopAppName ? input.desktopAppName.slice(0, 200) : null,
        input.terminalId ? input.terminalId.slice(0, 200) : null,
        input.interactionId ? input.interactionId.slice(0, 200) : null,
        input.originalVisibility ?? "hidden",
        now,
        now,
      );
    return this.getTakeoverSession(id)!;
  }

  getTakeoverSession(id: string): TakeoverSession | null {
    const row = this.db
      .prepare("SELECT * FROM takeover_sessions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapTakeoverSession(row) : null;
  }

  listTakeoverSessions(
    projectId?: string | null,
    onlyOpen = false,
  ): TakeoverSession[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (projectId) {
      where.push("project_id = ?");
      args.push(projectId);
    }
    if (onlyOpen) {
      where.push("status IN ('waiting_human', 'human_active')");
      // A task the owner stopped asks him for nothing. Its card stays stored, because starting the
      // task again goes on in this session.
      where.push(
        "task_id NOT IN (SELECT id FROM tasks WHERE stage = 'blocked' AND blocked_kind = 'owner_hold')",
      );
    }
    const sql = `SELECT * FROM takeover_sessions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC LIMIT 40`;
    return (this.db.prepare(sql).all(...args) as Record<string, unknown>[]).map(
      mapTakeoverSession,
    );
  }

  findOpenTakeoverByTask(taskId: string): TakeoverSession | null {
    const row = this.db
      .prepare(
        "SELECT * FROM takeover_sessions WHERE task_id = ? AND status IN ('waiting_human', 'human_active') ORDER BY updated_at DESC LIMIT 1",
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? mapTakeoverSession(row) : null;
  }

  /** A task that is finished, deleted or stopped with its project has nothing to hand back: its card goes away. */
  closeOpenTakeovers(taskId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE takeover_sessions SET status = 'cancelled', resolved_at = ?, updated_at = ?
         WHERE task_id = ? AND status IN ('waiting_human', 'human_active')`,
      )
      .run(now, now, taskId);
  }

  /** Keys of the browser pages that were open at the hand-back. Null when nobody knows. */
  savePagesLeftOpen(id: string, pages: string[] | null): void {
    this.db
      .prepare("UPDATE takeover_sessions SET pages_left_open = ? WHERE id = ?")
      .run(pages && JSON.stringify(pages), id);
  }

  /** One entry for each takeover that the task has had. */
  listPagesLeftOpen(taskId: string): Array<{ threadId: string; pages: string[] | null }> {
    const rows = this.db
      .prepare("SELECT thread_id AS threadId, pages_left_open AS pages FROM takeover_sessions WHERE task_id = ?")
      .all(taskId) as Array<{ threadId: string; pages: string | null }>;
    return rows.map((r) => ({ ...r, pages: r.pages === null ? null : parseStrArray(r.pages) }));
  }

  /**
   * True when the owner is inside this task's session: the message was kept for the
   * hand-back, and sending it now would start the agent under the owner's hands.
   */
  holdForHandBack(taskId: string, text: string): boolean {
    if (this.findOpenTakeoverByTask(taskId)?.status !== "human_active") return false;
    keepFeedback(this, taskId, text, null);
    return true;
  }

  updateTakeoverSession(
    id: string,
    patch: Partial<{
      threadId: string;
      agentError: string | null;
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
      ownerNote: string;
      resolvedAt: number | null;
    }>,
  ): TakeoverSession | null {
    patch = cleanFreeText(patch);
    const existing = this.getTakeoverSession(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE takeover_sessions
         SET kind = ?, status = ?, summary = ?, instructions_ar = ?, instructions_en = ?,
             target_url = ?, browser_tab_id = ?, desktop_app_name = ?, terminal_id = ?,
             interaction_id = ?, owner_note = ?, resolved_at = ?, thread_id = ?,
             agent_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.kind ?? existing.kind,
        patch.status ?? existing.status,
        (patch.summary ?? existing.summary).slice(0, 600),
        (patch.instructionsAr ?? existing.instructionsAr).slice(0, 1000),
        (patch.instructionsEn ?? existing.instructionsEn).slice(0, 1000),
        patch.targetUrl !== undefined ? patch.targetUrl : existing.targetUrl,
        patch.browserTabId !== undefined ? patch.browserTabId : existing.browserTabId,
        patch.desktopAppName !== undefined ? patch.desktopAppName : existing.desktopAppName,
        patch.terminalId !== undefined ? patch.terminalId : existing.terminalId,
        patch.interactionId !== undefined ? patch.interactionId : existing.interactionId,
        (patch.ownerNote ?? existing.ownerNote).slice(0, 1000),
        patch.resolvedAt !== undefined ? patch.resolvedAt : existing.resolvedAt,
        patch.threadId ?? existing.threadId,
        patch.agentError !== undefined
          ? patch.agentError && patch.agentError.slice(0, 600)
          : (existing.agentError ?? null),
        now,
        id,
      );
    return this.getTakeoverSession(id);
  }

  /* ── What the owner pressed and can still take back ──────────────────── */

  /** False when another press on the same matter waits or is being carried out: the first one counts. */
  holdAction(input: {
    key: string;
    kind: HeldActionKind;
    projectId: string | null;
    taskId?: string | null;
    label: string;
    act: unknown;
    dueAt: number;
    createdAt: number;
  }): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO held_actions (key, kind, project_id, task_id, label, act_json, due_at, running_at, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
           ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, project_id = excluded.project_id,
             task_id = excluded.task_id, label = excluded.label, act_json = excluded.act_json, due_at = excluded.due_at,
             running_at = NULL, error = NULL, created_at = excluded.created_at
           WHERE held_actions.error IS NOT NULL`,
        )
        .run(
          input.key,
          input.kind,
          input.projectId,
          input.taskId ?? null,
          input.label.slice(0, 300),
          JSON.stringify(input.act),
          input.dueAt,
          input.createdAt,
        ).changes > 0
    );
  }

  /** Where he has to sign in himself, as the last look at it found. */
  listSignIns(): SignInNeeded[] {
    try {
      const stored: unknown = JSON.parse(this.getMeta(SIGN_INS_KEY) ?? "[]");
      return Array.isArray(stored) ? stored : [];
    } catch {
      return [];
    }
  }

  /** True when it is not what was known before. */
  setSignIns(signIns: readonly SignInNeeded[]): boolean {
    const next = signIns.length > 0 ? JSON.stringify(signIns.slice(0, 50)) : null;
    if (next === this.getMeta(SIGN_INS_KEY)) return false;
    this.setMeta(SIGN_INS_KEY, next);
    return true;
  }

  /** What the owner wants to see again later. A time that is over counts no more. */
  listPostponed(now = Date.now()): PostponedMatter[] {
    return this.readPostponed().flatMap(({ key, since, until }) => (until > now ? [{ key, since, until }] : []));
  }

  /** Also what has come back to him, for a day. */
  readPostponed(): Array<PostponedMatter & Partial<Record<PostponedMark, true>>> {
    try {
      const stored: unknown = JSON.parse(this.getMeta(POSTPONED_KEY) ?? "[]");
      return Array.isArray(stored) ? stored : [];
    } catch {
      return [];
    }
  }

  markPostponed(keys: readonly string[], mark: PostponedMark): void {
    const rows = this.readPostponed().map((m) => (keys.includes(m.key) ? { ...m, [mark]: true } : m));
    this.setMeta(POSTPONED_KEY, JSON.stringify(rows));
  }

  /**
   * Until when he has put off a question, or what he is asked about a task. Whatever else its managers ask
   * about the task comes at that time too: its work needs the first answer anyway.
   */
  putOffUntil(taskId: string | null | undefined, questionId?: string, now = Date.now()): number | null {
    const postponed = this.listPostponed(now);
    if (postponed.length === 0) return null;
    // Also a question that is being written again at the moment.
    const { later } = ownerQueue(this.getSnapshot(), null, now);
    const asked = later.filter((item) => item.id === questionId || (taskId && item.taskId === taskId)).map((item) => item.key);
    return postponed.find((m) => asked.includes(m.key))?.until ?? null;
  }

  /** Null brings the matter back now. */
  postponeMatter(key: string, until: number | null, now = Date.now()): void {
    const others = this.readPostponed().filter((m) => m.key !== key && (!m.back || m.until > now - CAME_BACK_KEPT_MS));
    const next =
      until === null || until <= now ? others : [{ key, since: now, until: Math.min(until, now + LONGEST_POSTPONED_MS) }, ...others];
    this.setMeta(POSTPONED_KEY, JSON.stringify(next.slice(0, 100)));
  }

  /** All of it or nothing: a restart in between leaves no half. */
  atOnce<T>(run: () => T): T {
    return this.db.transaction(run)();
  }

  /** What the managers propose to him, and what he has ordered, the newest first. */
  listOwnerOrders(): OwnerOrder[] {
    try {
      const stored: unknown = JSON.parse(this.getMeta(OWNER_ORDERS_KEY) ?? "[]");
      return Array.isArray(stored) ? stored : [];
    } catch {
      return [];
    }
  }

  saveOwnerOrders(orders: readonly OwnerOrder[]): void {
    this.setMeta(OWNER_ORDERS_KEY, JSON.stringify(cleanFreeText(keptOrders(orders, Date.now()))));
  }

  /** The oldest first. The board shows them in this order. */
  listHeldActions(): HeldAction[] {
    const rows = this.db.prepare("SELECT * FROM held_actions ORDER BY created_at, rowid LIMIT 50").all();
    return (rows as Record<string, unknown>[]).map(mapHeldAction);
  }

  /**
   * He has pressed something in this project, or for the whole board, that nobody has heard yet, also before the
   * program was last closed. A press whose work broke off long ago holds nothing up.
   */
  isOwnerPressing(projectId: string): boolean {
    const held = this.db.prepare(
      `SELECT 1 FROM held_actions WHERE error IS NULL AND (project_id = ? OR project_id IS NULL)
         AND (running_at IS NULL OR created_at > ?) LIMIT 1`,
    );
    return held.get(projectId, Date.now() - 2 * 60_000) !== undefined;
  }

  /** He has pressed something about this task and can still take it back, so nobody else decides about it. */
  isOwnerDeciding(taskId: string): boolean {
    const held = this.db.prepare("SELECT 1 FROM held_actions WHERE task_id = ? AND running_at IS NULL AND error IS NULL");
    return held.get(taskId) !== undefined;
  }

  /**
   * Takes what is due, each row once, however many sweeps and timers ask at the same time. Nothing waits longer
   * than `HOLD_MS`, so a row with a later time is due too: the clock was set back since.
   */
  claimDueActions(now: number): Array<HeldAction & { act: unknown }> {
    const rows = this.db
      .prepare(
        `UPDATE held_actions SET running_at = ?
         WHERE running_at IS NULL AND error IS NULL AND (due_at <= ? OR due_at > ?) RETURNING *`,
      )
      .all(now, now, now + HOLD_MS) as Record<string, unknown>[];
    return rows.map((row) => ({ ...mapHeldAction(row), act: JSON.parse(String(row.act_json)) }));
  }

  /**
   * What a restart cut off is due again: whoever carries it out looks first whether it is already done.
   * Only a new project waits until he starts it again: copying a large one may be what ended the program.
   */
  releaseCutOffActions(): void {
    this.db
      .prepare(
        `UPDATE held_actions SET running_at = NULL, error = CASE kind WHEN 'new_project' THEN 'CUT_OFF' END
         WHERE running_at IS NOT NULL`,
      )
      .run();
  }

  /** True when nobody had begun with it. */
  takeBackHeldAction(key: string): boolean {
    return this.db.prepare("DELETE FROM held_actions WHERE key = ? AND running_at IS NULL").run(key).changes > 0;
  }

  dropHeldAction(key: string): void {
    this.db.prepare("DELETE FROM held_actions WHERE key = ?").run(key);
  }

  failHeldAction(key: string, error: string): void {
    this.db
      .prepare("UPDATE held_actions SET running_at = NULL, error = ? WHERE key = ?")
      .run(redactSensitiveText(error).slice(0, 600) || "UNKNOWN", key);
  }

  /** The same choice once more, now. */
  repeatHeldAction(key: string, now: number): void {
    this.db
      .prepare("UPDATE held_actions SET error = NULL, due_at = ? WHERE key = ? AND error IS NOT NULL")
      .run(now, key);
  }

  listFailedActions(): Array<HeldAction & { act: unknown }> {
    const rows = this.db.prepare("SELECT * FROM held_actions WHERE error IS NOT NULL").all() as Record<string, unknown>[];
    return rows.map((row) => ({ ...mapHeldAction(row), act: JSON.parse(String(row.act_json)) }));
  }

  /* ── Settings that allow the team more, until the time to take them back is over ── */

  listComingSettings(): ComingSetting[] {
    return (this.db.prepare("SELECT * FROM coming_settings").all() as Record<string, unknown>[]).map(mapComingSetting);
  }

  /** His last press on a setting replaces the one that was still coming there. */
  setComingSetting({ projectId, setting, value, press, dueAt }: ComingSetting): void {
    this.db
      .prepare("INSERT OR REPLACE INTO coming_settings (project_id, setting, value_json, press, due_at) VALUES (?, ?, ?, ?, ?)")
      .run(projectId, setting, JSON.stringify(value), press, dueAt);
  }

  dropComingSetting(projectId: string, setting: PressedSetting): void {
    this.db.prepare("DELETE FROM coming_settings WHERE project_id = ? AND setting = ?").run(projectId, setting);
  }

  /** All that is left of one press. */
  dropComingPress(press: string): void {
    this.db.prepare("DELETE FROM coming_settings WHERE press = ?").run(press);
  }

  /** Takes what is due, each once. As with `claimDueActions`, a time that is too far away is due too. */
  takeDueSettings(now: number): ComingSetting[] {
    const rows = this.db
      .prepare("DELETE FROM coming_settings WHERE due_at <= ? OR due_at > ? RETURNING *")
      .all(now, now + HOLD_MS) as Record<string, unknown>[];
    return rows.map(mapComingSetting);
  }

  /** When the next one is due. Null when none is coming. */
  nextComingSettingAt(): number | null {
    const { at } = this.db.prepare("SELECT MIN(due_at) AS at FROM coming_settings").get() as { at: number | null };
    return at;
  }

  /** The settings of a project that a choice for all projects leaves alone, because he has set them there himself. */
  setOwnSettings(projectId: string, settings: readonly PressedSetting[]): void {
    this.db
      .prepare("UPDATE project_profiles SET own_settings_json = ? WHERE project_id = ?")
      .run(settings.length > 0 ? JSON.stringify([...new Set(settings)]) : null, projectId);
  }

  /* ── Wave A/B: Phone Push, FinOps Cost Ledger & DB Retention ─────────── */

  getPhonePushSettings(): PhonePushSettings {
    const raw = this.getMeta("phone_push_settings");
    if (!raw) return { ...DEFAULT_PHONE_PUSH_SETTINGS };
    try {
      const p = JSON.parse(raw) as Partial<PhonePushSettings>;
      return {
        enabled: p.enabled ?? DEFAULT_PHONE_PUSH_SETTINGS.enabled,
        onTakeover: p.onTakeover ?? DEFAULT_PHONE_PUSH_SETTINGS.onTakeover,
        onInteraction: p.onInteraction ?? DEFAULT_PHONE_PUSH_SETTINGS.onInteraction,
        onEscalation: p.onEscalation ?? DEFAULT_PHONE_PUSH_SETTINGS.onEscalation,
        onMergeConflict: p.onMergeConflict ?? DEFAULT_PHONE_PUSH_SETTINGS.onMergeConflict,
        onMilestone: p.onMilestone ?? DEFAULT_PHONE_PUSH_SETTINGS.onMilestone,
        quietHoursEnabled:
          p.quietHoursEnabled ?? DEFAULT_PHONE_PUSH_SETTINGS.quietHoursEnabled,
        quietStartHour:
          typeof p.quietStartHour === "number" && Number.isFinite(p.quietStartHour)
            ? Math.max(0, Math.min(23, Math.round(p.quietStartHour)))
            : DEFAULT_PHONE_PUSH_SETTINGS.quietStartHour,
        quietEndHour:
          typeof p.quietEndHour === "number" && Number.isFinite(p.quietEndHour)
            ? Math.max(0, Math.min(23, Math.round(p.quietEndHour)))
            : DEFAULT_PHONE_PUSH_SETTINGS.quietEndHour,
        onMorningHandover:
          p.onMorningHandover ?? DEFAULT_PHONE_PUSH_SETTINGS.onMorningHandover,
      };
    } catch {
      return { ...DEFAULT_PHONE_PUSH_SETTINGS };
    }
  }

  getOvernightMission(): OvernightMissionState | null {
    const raw = this.getMeta("overnight_mission_state");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as OvernightMissionState;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  /** The night this project takes part in now. */
  getNightOf(projectId: string): OvernightMissionState | null {
    const night = this.getOvernightMission();
    return night?.active && night.projectIds.includes(projectId) ? night : null;
  }

  setOvernightMission(state: OvernightMissionState | null): void {
    if (!state) {
      this.setMeta("overnight_mission_state", "");
      return;
    }
    this.setMeta("overnight_mission_state", JSON.stringify(cleanFreeText(state)));
  }

  /** Changes only these fields, and only of the night that started then: another part of the plugin may have changed the rest. */
  updateOvernightMission(startedAt: number | null, patch: Partial<OvernightMissionState>): void {
    const mission = this.getOvernightMission();
    if (mission && mission.startedAt === startedAt) this.setOvernightMission({ ...mission, ...patch });
  }

  getMorningHandover(): MorningHandoverReport | null {
    const raw = this.getMeta("morning_handover_report");
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as MorningHandoverReport;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  setMorningHandover(report: MorningHandoverReport | null): void {
    if (!report) {
      this.setMeta("morning_handover_report", "");
      return;
    }
    this.setMeta("morning_handover_report", JSON.stringify(cleanFreeText(report)));
  }

  markMorningHandoverRead(): void {
    const report = this.getMorningHandover();
    if (report && !report.readAt) this.setMorningHandover({ ...report, readAt: Date.now() });
  }

  /** How often branches of a project were merged since then, and how many tasks a merge sent back to be repaired. */
  countMergesSince(projectId: string, since: number): { merged: number; sentBack: number } {
    const count = (sql: string) => (this.db.prepare(sql).get(projectId, since) as { n: number }).n;
    return {
      merged: count("SELECT COUNT(*) AS n FROM merge_queue WHERE project_id = ? AND status = 'merged' AND updated_at >= ?"),
      sentBack: count(
        `SELECT COUNT(DISTINCT task_id) AS n FROM activity_log WHERE project_id = ? AND created_at >= ?
         AND kind IN ('merge_train_reopened_for_fix', 'merge_train_rolled_back')`,
      ),
    };
  }

  setPhonePushSettings(patch: Partial<PhonePushSettings>): PhonePushSettings {
    const next: PhonePushSettings = {
      ...this.getPhonePushSettings(),
      ...patch,
    };
    this.setMeta("phone_push_settings", JSON.stringify(next));
    return next;
  }

  /** Whether the use of this chat is counted already. */
  hasThreadTokenUsage(threadId: string): boolean {
    return this.db.prepare("SELECT 1 FROM task_cost_ledger WHERE thread_id = ?").get(threadId) !== undefined;
  }

  /**
   * Counts what a chat used since its last report. Budget and cost count new tokens; what the model read
   * again from its cache is only kept as information. The counters of a chat grow. When they are lower than
   * before, its model started to count again, and all of the new number is use that was not counted yet.
   */
  upsertThreadTokenUsage(input: {
    projectId: string;
    taskId?: string | null;
    threadId: string;
    modelKey?: string;
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    cachedTokens?: number;
    totalTokens: number;
    /** The number of the report within its chat: two reads can arrive in the wrong order. */
    reportSeq?: number;
    /** When the chat first used tokens. What an older chat used before it is first seen is not from today. */
    startedAt?: number;
    updatedAt?: number;
  }): void {
    const count = (n: number | undefined) => Math.max(0, Math.round(n ?? 0));
    const total = count(input.totalTokens);
    const cached = count(input.cachedTokens);
    const output = count(input.outputTokens);
    if (total <= 0) return;
    const now = input.updatedAt ?? Date.now();
    const today = localDayKey(now);
    const modelKey = (input.modelKey || "auto").slice(0, 160);
    const known = this.db
      .prepare("SELECT total_tokens, cached_tokens, output_tokens, report_seq FROM task_cost_ledger WHERE thread_id = ?")
      .get(input.threadId) as
      | { total_tokens: number; cached_tokens: number; output_tokens: number; report_seq: number | null }
      | undefined;
    if (known?.report_seq != null && input.reportSeq !== undefined && input.reportSeq <= known.report_seq) return;
    const goesOn = known && total >= known.total_tokens && output >= known.output_tokens ? known : undefined;
    const all = total - (goesOn?.total_tokens ?? 0);
    const fresh = Math.min(all, Math.max(0, all - (cached - (goesOn?.cached_tokens ?? 0))));
    const credits = (fresh + 1.5 * (output - (goesOn?.output_tokens ?? 0))) / 100_000;
    this.db
      .prepare(
        `INSERT INTO task_cost_ledger (
          id, project_id, task_id, thread_id, model_key,
          input_tokens, output_tokens, reasoning_tokens, cached_tokens, total_tokens, report_seq,
          all_tokens, new_tokens, estimated_credits, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          model_key = excluded.model_key,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          reasoning_tokens = excluded.reasoning_tokens,
          cached_tokens = excluded.cached_tokens,
          total_tokens = excluded.total_tokens,
          report_seq = COALESCE(excluded.report_seq, report_seq),
          all_tokens = all_tokens + excluded.all_tokens,
          new_tokens = new_tokens + excluded.new_tokens,
          estimated_credits = estimated_credits + excluded.estimated_credits,
          updated_at = excluded.updated_at`,
      )
      .run(
        makeId("cst"),
        input.projectId,
        input.taskId ?? null,
        input.threadId,
        modelKey,
        count(input.inputTokens),
        output,
        count(input.reasoningTokens),
        cached,
        total,
        input.reportSeq ?? null,
        all,
        fresh,
        credits,
        now,
      );
    if (all === 0 || (!known && input.startedAt !== undefined && localDayKey(input.startedAt) < today)) return;
    this.db
      .prepare(
        `INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, new_tokens, estimated_credits, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_utc, project_id, model_key) DO UPDATE SET
           delta_tokens = delta_tokens + excluded.delta_tokens,
           new_tokens = new_tokens + excluded.new_tokens,
           estimated_credits = estimated_credits + excluded.estimated_credits,
           updated_at = excluded.updated_at`,
      )
      .run(today, input.projectId, modelKey, all, fresh, credits, now);
  }

  getTotalChanges(): number {
    const row = this.db.prepare("SELECT total_changes() AS c").get() as
      | { c?: number }
      | undefined;
    return Number(row?.c ?? 0);
  }

  getCostSummaryByProject(now = Date.now()): Record<string, CostSummary> {
    const totalsRows = this.db
      .prepare(
        `SELECT project_id,
                COALESCE(SUM(new_tokens), 0) AS total_tokens,
                COALESCE(SUM(all_tokens), 0) AS all_tokens,
                COALESCE(SUM(estimated_credits), 0) AS est_credits
         FROM task_cost_ledger
         GROUP BY project_id`,
      )
      .all() as Array<{ project_id: string; total_tokens: number; all_tokens: number; est_credits: number }>;
    if (totalsRows.length === 0) return {};

    const todayRows = this.db
      .prepare(
        `SELECT project_id, SUM(new_tokens) AS today_tokens, SUM(estimated_credits) AS today_credits
         FROM task_cost_daily
         WHERE date_utc = ?
         GROUP BY project_id`,
      )
      .all(localDayKey(now)) as Array<{ project_id: string; today_tokens: number; today_credits: number }>;
    const todayMap = new Map(todayRows.map((r) => [String(r.project_id), r]));

    const earlierDays = this.db
      .prepare(
        `SELECT project_id, SUM(new_tokens) AS tokens
         FROM task_cost_daily
         WHERE date_utc < ? AND date_utc >= ?
         GROUP BY project_id, date_utc
         HAVING tokens > 0
         ORDER BY project_id, tokens`,
      )
      .all(localDayKey(now), localDayKey(now - USUAL_DAY_LOOKS_BACK_MS)) as Array<{ project_id: string; tokens: number }>;
    const usualDay = (projectId: string): { usualDayTokens?: number } => {
      const days = earlierDays.filter((d) => d.project_id === projectId).map((d) => Number(d.tokens));
      const middle = days.length >> 1;
      return days.length < 2
        ? {}
        : { usualDayTokens: Math.round(days.length % 2 ? days[middle]! : (days[middle - 1]! + days[middle]!) / 2) };
    };

    const modelRows = this.db
      .prepare(
        `SELECT project_id, model_key,
                COALESCE(SUM(new_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_credits), 0) AS est_credits
         FROM task_cost_ledger
         GROUP BY project_id, model_key
         ORDER BY project_id, total_tokens DESC`,
      )
      .all() as Array<{
      project_id: string;
      model_key: string;
      total_tokens: number;
      est_credits: number;
    }>;
    const modelMap = new Map<string, CostByModelEntry[]>();
    for (const r of modelRows) {
      const pid = String(r.project_id);
      const list = modelMap.get(pid) ?? [];
      if (list.length < 8) {
        list.push({
          modelKey: String(r.model_key || "auto"),
          totalTokens: Math.max(0, Math.round(Number(r.total_tokens ?? 0))),
          estimatedCredits: Number(Number(r.est_credits ?? 0).toFixed(3)),
        });
        modelMap.set(pid, list);
      }
    }

    const limitRows = this.db
      .prepare("SELECT project_id, budget_policy_json FROM project_profiles WHERE budget_policy_json IS NOT NULL")
      .all() as Array<{ project_id: string; budget_policy_json: string }>;
    const limitMap = new Map<string, number | null>();
    for (const r of limitRows) {
      try {
        const parsed = JSON.parse(r.budget_policy_json) as { dailyTokenLimit?: unknown };
        const n = Number(parsed?.dailyTokenLimit);
        limitMap.set(String(r.project_id), Number.isFinite(n) && n > 0 ? n : null);
      } catch {
        limitMap.set(String(r.project_id), null);
      }
    }

    const map: Record<string, CostSummary> = {};
    for (const r of totalsRows) {
      const pid = String(r.project_id);
      const dailyLimit = limitMap.get(pid) ?? null;
      const today = todayMap.get(pid);
      const todayTokens = Math.max(0, Math.round(Number(today?.today_tokens ?? 0)));
      map[pid] = {
        todayTokens,
        todayCredits: Number(Number(today?.today_credits ?? 0).toFixed(3)),
        totalTokens: Math.max(0, Math.round(Number(r.total_tokens ?? 0))),
        allTokens: Math.max(0, Math.round(Number(r.all_tokens ?? 0))),
        estimatedCredits: Number(Number(r.est_credits ?? 0).toFixed(3)),
        dailyLimit,
        budgetUsedPct:
          dailyLimit && dailyLimit > 0
            ? Math.min(999, Math.round((todayTokens / dailyLimit) * 100))
            : null,
        ...usualDay(pid),
        byModel: modelMap.get(pid) ?? [],
      };
    }
    return map;
  }

  getCostSummary(projectId?: string | null, now = Date.now()): CostSummary {
    const day = localDayKey(now);
    const where = projectId ? " WHERE project_id = ?" : "";
    const args = projectId ? [projectId] : [];
    const totals = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(new_tokens), 0) AS total_tokens,
          COALESCE(SUM(all_tokens), 0) AS all_tokens,
          COALESCE(SUM(estimated_credits), 0) AS est_credits
         FROM task_cost_ledger${where}`,
      )
      .get(...args) as {
      total_tokens: number;
      all_tokens: number;
      est_credits: number;
    };
    const todayRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(new_tokens), 0) AS today_tokens, COALESCE(SUM(estimated_credits), 0) AS today_credits
         FROM task_cost_daily WHERE date_utc = ?${projectId ? " AND project_id = ?" : ""}`,
      )
      .get(day, ...args) as { today_tokens: number; today_credits: number };
    // The books keep every effort of a model by itself. Added up here, no model falls out of the list for that.
    const models = new Map<string, { tokens: number; credits: number }>();
    for (const r of this.db
      .prepare(
        `SELECT model_key, COALESCE(SUM(new_tokens), 0) AS tokens, COALESCE(SUM(estimated_credits), 0) AS credits
         FROM task_cost_ledger${where}
         GROUP BY model_key`,
      )
      .all(...args) as Array<{ model_key: string; tokens: number; credits: number }>) {
      const key = modelOfKey(String(r.model_key || "auto"));
      const was = models.get(key) ?? { tokens: 0, credits: 0 };
      models.set(key, { tokens: was.tokens + Number(r.tokens), credits: was.credits + Number(r.credits) });
    }
    const byModel = [...models]
      .sort(([, a], [, b]) => b.tokens - a.tokens)
      .slice(0, 20)
      .map(([modelKey, m]): CostByModelEntry => ({
        modelKey,
        totalTokens: Math.max(0, Math.round(m.tokens)),
        estimatedCredits: Number(m.credits.toFixed(3)),
      }));
    const proj = projectId ? this.getProject(projectId) : null;
    const dailyLimit = proj?.budgetPolicy?.dailyTokenLimit ?? null;
    const todayTokens = Math.max(0, Math.round(Number(todayRow.today_tokens ?? 0)));
    const budgetUsedPct =
      dailyLimit && dailyLimit > 0
        ? Math.min(999, Math.round((todayTokens / dailyLimit) * 100))
        : null;
    return {
      todayTokens,
      todayCredits: Number(Number(todayRow.today_credits ?? 0).toFixed(3)),
      totalTokens: Math.max(0, Math.round(Number(totals.total_tokens ?? 0))),
      allTokens: Math.max(0, Math.round(Number(totals.all_tokens ?? 0))),
      estimatedCredits: Number(Number(totals.est_credits ?? 0).toFixed(3)),
      dailyLimit,
      budgetUsedPct,
      byModel,
    };
  }

  addAgentMessage(input: {
    projectId: string;
    fromSeatId?: string | null;
    fromName?: string;
    fromThreadId?: string | null;
    toSeatId?: string | null;
    toThreadId?: string | null;
    taskId?: string | null;
    kind?: AgentMessageKind;
    body: string;
    hopDepth?: number;
  }): AgentMessageItem {
    input = cleanFreeText(input);
    const id = makeId("amsg");
    const now = Date.now();
    const safeBody = input.body.trim().slice(0, AGENT_LIMITS.agentMessage);
    const fromName = (input.fromName ?? "").trim().slice(0, 120);
    const kind: AgentMessageKind = input.kind ?? "direct";
    const hopDepth = Math.max(0, Math.min(10, Math.round(input.hopDepth ?? 0)));
    this.db
      .prepare(
        `INSERT INTO agent_messages (
          id, project_id, from_seat_id, from_name, from_thread_id,
          to_seat_id, to_thread_id, task_id, kind, body, hop_depth, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.fromSeatId ?? null,
        fromName,
        input.fromThreadId ?? null,
        input.toSeatId ?? null,
        input.toThreadId ?? null,
        input.taskId ?? null,
        kind,
        safeBody,
        hopDepth,
        now,
      );
    return {
      id,
      projectId: input.projectId,
      fromSeatId: input.fromSeatId ?? null,
      fromName,
      fromThreadId: input.fromThreadId ?? null,
      toSeatId: input.toSeatId ?? null,
      toThreadId: input.toThreadId ?? null,
      taskId: input.taskId ?? null,
      kind,
      body: safeBody,
      hopDepth,
      createdAt: now,
    };
  }

  /** It reached no chat. The team's list shows it whole to the one it was for. */
  noteUndeliveredMessage(id: string): void {
    this.db.prepare("UPDATE agent_messages SET to_thread_id = NULL WHERE id = ?").run(id);
  }

  listAgentMessages(opts?: {
    projectId?: string | null;
    seatId?: string | null;
    limit?: number;
  }): AgentMessageItem[] {
    const limit = Math.max(1, Math.min(200, Math.round(opts?.limit ?? 60)));
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      args.push(opts.projectId);
    }
    if (opts?.seatId) {
      clauses.push("(from_seat_id = ? OR to_seat_id = ? OR kind = 'broadcast')");
      args.push(opts.seatId, opts.seatId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_messages ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as Record<string, unknown>[];
    return rows.map(mapAgentMessage);
  }

  countRecentPeerMessages(
    projectId: string,
    fromSeatId: string | null,
    toSeatId: string | null,
    windowMs: number,
    now = Date.now(),
  ): number {
    const since = now - Math.max(1000, windowMs);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM agent_messages
         WHERE project_id = ?
           AND created_at >= ?
           AND (
             (COALESCE(from_seat_id, '') = COALESCE(?, '') AND COALESCE(to_seat_id, '') = COALESCE(?, ''))
             OR (COALESCE(from_seat_id, '') = COALESCE(?, '') AND COALESCE(to_seat_id, '') = COALESCE(?, ''))
           )`,
      )
      .get(
        projectId,
        since,
        fromSeatId ?? "",
        toSeatId ?? "",
        toSeatId ?? "",
        fromSeatId ?? "",
      ) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  claimReadyTaskForSeat(projectId: string, seatId: string): TaskItem | null {
    const seat = this.getSeat(seatId);
    if (!seat || seat.archived || seat.lifecycleStatus === "retired") return null;
    const seatRoleKey = resolveSeatRoleKey(seat);
    const board = loadStartBoard(this, projectId);
    const ready = board.tasks.filter((t) => {
      if (t.stage !== "backlog" || t.ownerKind !== "agent") return false;
      const wait = findTaskStartWait(this, t, {}, board);
      return wait === null || wait.code === "no_slot";
    });
    if (ready.length === 0) return null;

    const scoreCandidate = (t: TaskItem): number => {
      if (t.assignedSeatId === seatId) return 0;
      const text = `${t.title} ${t.targetOutcome} ${t.description}`;
      const inferred = this.inferInheritSeatId(text, "");
      const inferredSeat = this.getSeat(inferred);
      if (inferredSeat && resolveSeatRoleKey(inferredSeat) === seatRoleKey) return 1;
      if (!t.assignedSeatId) return 2;
      return 3;
    };

    const chosen = [...ready].sort(
      (a, b) =>
        scoreCandidate(a) - scoreCandidate(b) ||
        a.priority - b.priority ||
        a.createdAt - b.createdAt,
    )[0]!;
    return this.updateTask(chosen.id, { assignedSeatId: seatId }, "owner");
  }

  pruneOldOperationalRecords(): {
    prunedActivity: number;
    prunedEscalations: number;
    prunedBriefs: number;
  } {
    this.db.prepare("DELETE FROM owner_chat_words WHERE created_at < ?").run(Date.now() - 8 * 24 * 60 * 60_000);
    const actRes = this.pruneActivity();
    // The owner's answers stay as long as their task is open: a forgotten answer is asked for again.
    const escRes = this.db
      .prepare(
        `DELETE FROM escalations WHERE level = 'resolved'
          AND NOT (resolved_by = 'owner' AND task_id IN (SELECT id FROM tasks WHERE stage != 'done'))
          AND id NOT IN (
            SELECT id FROM escalations WHERE level = 'resolved' ORDER BY updated_at DESC LIMIT 100
          )`,
      )
      .run();
    const briefRes = this.db
      .prepare(
        `DELETE FROM executive_briefs WHERE id NOT IN (
          SELECT id FROM executive_briefs ORDER BY created_at DESC LIMIT 25
        )`,
      )
      .run();
    const msgCutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    this.db
      .prepare(
        `DELETE FROM agent_messages WHERE created_at < ? OR id NOT IN (
          SELECT id FROM agent_messages ORDER BY created_at DESC LIMIT 1000
        )`,
      )
      .run(msgCutoff);
    // What he passed over in a choice between designs. He never sees these, so they go by themselves.
    this.db
      .prepare("DELETE FROM taste_preferences WHERE weight <= 0 AND updated_at < ?")
      .run(Date.now() - 30 * 24 * 60 * 60 * 1000);
    try {
      this.db.pragma("optimize");
    } catch {
      // Ignore pragma warnings.
    }
    return {
      prunedActivity: Number(actRes.changes ?? 0),
      prunedEscalations: Number(escRes.changes ?? 0),
      prunedBriefs: Number(briefRes.changes ?? 0),
    };
  }
}

function mapProjectMemory(r: Record<string, unknown>): ProjectMemory {
  const store = SAFETY_STORES.find((s) => s === r.safety_store);
  const problem = SAFETY_PROBLEMS.find((p) => p === r.safety_problem);
  const parseStringArray = (raw: unknown): string[] => {
    try {
      const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw ?? "[]"));
      return Array.isArray(arr) ? arr.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  };
  const boardFacts =
    parseJsonObject<Partial<Record<"achievedWork" | "userPreferences", unknown>>>(r.board_facts_json) ?? {};
  const withNotes = (facts: unknown, notesJson: unknown) =>
    [...new Set([...parseStringArray(facts ?? []), ...parseStringArray(notesJson)])].slice(0, 40);
  let sourceThreads: ProjectMemorySourceThread[] = [];
  try {
    const arr = JSON.parse(String(r.source_threads_json ?? "[]"));
    if (Array.isArray(arr)) {
      sourceThreads = arr
        .filter((x) => x && typeof x === "object" && "threadId" in x)
        .map((x) => {
          const obj = x as Record<string, unknown>;
          return {
            threadId: String(obj.threadId ?? ""),
            title: String(obj.title ?? ""),
            updatedAt: Number(obj.updatedAt ?? 0),
            messageCount: Math.max(0, Number(obj.messageCount ?? 0)),
            archived: Boolean(obj.archived),
            snippet: String(obj.snippet ?? ""),
          };
        });
    }
  } catch {
    sourceThreads = [];
  }
  return {
    projectId: String(r.project_id),
    achievedWork: withNotes(boardFacts.achievedWork, r.achieved_work_json),
    architectureNotes: parseStringArray(r.architecture_notes_json),
    userPreferences: withNotes(boardFacts.userPreferences, r.user_preferences_json),
    doNotBreak: parseStringArray(r.do_not_break_json),
    pinnedOwnerRules: String(r.pinned_owner_rules ?? ""),
    sourceThreads,
    gitHeadSha: r.git_head_sha ? String(r.git_head_sha) : null,
    gitBranch: r.git_branch ? String(r.git_branch) : null,
    checkpointRef: r.checkpoint_ref ? String(r.checkpoint_ref) : null,
    checkpointSha: r.checkpoint_sha ? String(r.checkpoint_sha) : null,
    checkpointCreatedAt:
      r.checkpoint_created_at !== null && r.checkpoint_created_at !== undefined
        ? Number(r.checkpoint_created_at)
        : null,
    sourceFingerprint: String(r.source_fingerprint ?? ""),
    syncedAt: Number(r.synced_at ?? 0),
    usedAi: Number(r.used_ai ?? 0) !== 0,
    // Absent, not undefined: Cloudroom refuses an answer that holds an undefined value.
    ...(store ? { safetyStore: store } : {}),
    ...(problem ? { safetyProblem: problem } : {}),
  };
}

/** Only what the owner set is stored. mapProject fills in the rest from the autonomy mode. */
export type SavedCapabilityPolicy = Partial<ExecutionCapabilityPolicy> & {
  /** Until December 2026 full autonomy set some of his settings aside. */
  beforeFullAutonomy?: Partial<ExecutionCapabilityPolicy>;
};

/** What he set himself holds in every mode. What an older version has set aside comes back when full autonomy ends. */
export function savedPolicyForMode(
  saved: SavedCapabilityPolicy,
  from: AutonomyMode,
  to: AutonomyMode,
): SavedCapabilityPolicy {
  if (from !== "full_autonomous" || to === from) return saved;
  const { beforeFullAutonomy, ...own } = saved;
  return { ...beforeFullAutonomy, ...own };
}

const mapComingSetting = (r: Record<string, unknown>): ComingSetting => ({
  projectId: String(r.project_id),
  setting: r.setting as PressedSetting,
  value: JSON.parse(String(r.value_json)) as PressedValue,
  press: String(r.press),
  dueAt: Number(r.due_at),
});

/** What the team may use with what he has set himself, in this mode. */
export function policyFrom(
  autonomyMode: AutonomyMode,
  saved: SavedCapabilityPolicy | null,
): Pick<ProjectProfile, "ownPermissionMode" | "capabilityPolicy"> {
  const defaults = defaultCapabilityPolicyForMode(autonomyMode);
  if (!saved) return { capabilityPolicy: defaults };
  const ownPermissionMode = CAPABILITY_PERMISSION_MODES.find((mode) => mode === saved.defaultPermissionMode);
  const inUse = Object.fromEntries(
    (Object.keys(defaults) as Array<keyof ExecutionCapabilityPolicy>).map((key) => [key, saved[key] ?? defaults[key]]),
  ) as ExecutionCapabilityPolicy;
  return {
    ...(ownPermissionMode ? { ownPermissionMode } : {}),
    capabilityPolicy: { ...inUse, defaultPermissionMode: ownPermissionMode ?? defaults.defaultPermissionMode },
  };
}

function readOwnSettings(raw: unknown): Pick<ProjectProfile, "ownSettings"> {
  const own = parseStrArray(raw);
  const ownSettings = PRESSED_SETTINGS.filter((setting) => own.includes(setting));
  return ownSettings.length > 0 ? { ownSettings } : {};
}

const ownModelsJson = (own: ProjectModels | null | undefined): string | null =>
  own ? JSON.stringify({ on: own.on, pool: sanitizeModelPool(own.pool) }) : null;

function readOwnModels(raw: unknown): { ownModels?: ProjectModels } {
  const own = parseJsonObject<ProjectModels>(raw);
  return own ? { ownModels: { on: own.on === true, pool: sanitizeModelPool(own.pool) } } : {};
}

/** `codex/gpt-6.3-astra (high)` without its effort and other notes. */
const modelOfKey = (key: string): string => key.replace(/(?:\s+(?:\([^()]*\)|\[[^[\]]*\]))+$/, "");

function mapProject(r: Record<string, unknown>): ProjectProfile {
  return {
    ...policyFrom(
      AUTONOMY_MODES.find((mode) => mode === r.autonomy_mode) ?? "supervised",
      parseJsonObject<SavedCapabilityPolicy>(r.capability_policy_json),
    ),
    ...readOwnSettings(r.own_settings_json),
    projectId: String(r.project_id),
    name: String(r.name),
    kind: r.kind === "personal" ? "personal" : "standard",
    gitRemoteUrl: r.git_remote_url ? String(r.git_remote_url) : null,
    sourcePath: r.source_path ? String(r.source_path) : null,
    ultimateGoal: String(r.ultimate_goal ?? ""),
    status: (r.status as ProjectStatus) ?? "active",
    defaultPipelineTemplateId: String(
      r.default_pipeline_template_id ?? "pipe_standard",
    ),
    autoAdvancePipeline: Number(r.auto_advance_pipeline) !== 0,
    gmMode:
      r.gm_mode === "custom"
        ? "custom"
        : r.gm_mode === "inherit"
          ? "inherit"
          : "auto",
    gmProviderId: r.gm_provider_id ? String(r.gm_provider_id) : null,
    gmModel: r.gm_model ? String(r.gm_model) : null,
    gmReasoningLevel: r.gm_reasoning_level ? String(r.gm_reasoning_level) : null,
    gmPermissionMode: r.gm_permission_mode ? String(r.gm_permission_mode) : null,
    gmModelPool: (() => {
      if (!r.gm_model_pool_json) return [];
      try {
        return sanitizeModelPool(JSON.parse(String(r.gm_model_pool_json)));
      } catch {
        return [];
      }
    })(),
    gmPoolStrategy: r.gm_pool_strategy === "round_robin" ? "round_robin" : "priority_fallback",
    ...readOwnModels(r.own_models_json),
    gmThreadId: r.gm_thread_id ? String(r.gm_thread_id) : null,
    autopilotEnabled: r.autopilot_enabled === undefined ? true : Number(r.autopilot_enabled) !== 0,
    useSwarmByDefault: r.use_swarm_by_default === undefined ? true : Number(r.use_swarm_by_default) !== 0,
    designAutopilot: Number(r.designs_by_team ?? 0) !== 0,
    hasDesignReference: r.has_design_reference === undefined ? false : Number(r.has_design_reference) !== 0,
    intakeStatus: (r.intake_status as IntakeStatus) ?? "idle",
    autonomyMode: AUTONOMY_MODES.find((mode) => mode === r.autonomy_mode) ?? "supervised",
    autoApproveMaxRisk: (r.auto_approve_max_risk as AutoApproveRiskCap) ?? "medium",
    maxConcurrentSwarms: Math.max(
      1,
      Math.min(
        MAX_CONCURRENT_SWARMS_CAP,
        Number(r.max_concurrent_swarms ?? DEFAULT_MAX_CONCURRENT_SWARMS) || DEFAULT_MAX_CONCURRENT_SWARMS,
      ),
    ),
    maxAutoRevisions: Math.max(0, Math.min(6, Number(r.max_auto_revisions ?? 2))),
    pausedByOwner: r.paused_by_owner === undefined ? false : Number(r.paused_by_owner) !== 0,
    pauseReason: PROJECT_PAUSE_REASONS.find((reason) => reason === r.pause_reason) ?? "owner",
    autoPublishSiteOnMilestone:
      r.auto_publish_site_on_milestone === undefined
        ? false
        : Number(r.auto_publish_site_on_milestone) !== 0,
    projectGmOpsThreadId: r.project_gm_ops_thread_id
      ? String(r.project_gm_ops_thread_id)
      : null,
    autoResearchBeforeHuman:
      r.auto_research_before_human === undefined
        ? true
        : Number(r.auto_research_before_human) !== 0,
    verifyCommands: parseStrArray(r.verify_commands_json).slice(0, 6),
    mergePolicy: r.merge_policy === "branch_only" ? "branch_only" : "auto_local",
    bestOfTwoEnabled:
      r.best_of_two_enabled === undefined ? false : Number(r.best_of_two_enabled) !== 0,
    autoCompactPct: Math.max(50, Math.min(95, Number(r.auto_compact_pct ?? 75) || 75)),
    budgetPolicy: (() => {
      const parsed = parseJsonObject<Partial<ProjectBudgetPolicy>>(r.budget_policy_json);
      if (!parsed) return { ...DEFAULT_PROJECT_BUDGET_POLICY };
      return {
        dailyTokenLimit:
          typeof parsed.dailyTokenLimit === "number" && parsed.dailyTokenLimit >= 1000
            ? Math.round(parsed.dailyTokenLimit)
            : null,
        softAlertPct: Math.max(
          10,
          Math.min(99, Number(parsed.softAlertPct ?? 80) || 80),
        ),
        hardPauseOnCap: Boolean(parsed.hardPauseOnCap),
        ...(typeof parsed.resumedOn === "string" ? { resumedOn: parsed.resumedOn.slice(0, 10) } : {}),
      };
    })(),
    scheduledQaIntervalHours: Math.max(
      0,
      Math.min(168, Number(r.scheduled_qa_interval_hours ?? 0) || 0),
    ),
    lastScheduledQaAt:
      r.last_scheduled_qa_at !== null && r.last_scheduled_qa_at !== undefined
        ? Number(r.last_scheduled_qa_at)
        : null,
    pinned: Number(r.pinned ?? 0) !== 0,
    pinOrder:
      r.pin_order !== null && r.pin_order !== undefined
        ? Number(r.pin_order)
        : null,
    hidden: r.hidden === undefined ? false : Number(r.hidden) !== 0,
    leftOverBranches: Number(r.left_over_branches ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapMilestone(r: Record<string, unknown>): MilestoneItem {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    title: String(r.title),
    description: String(r.description ?? ""),
    orderIndex: Number(r.order_index ?? 0),
    targetDate: r.target_date ? String(r.target_date) : null,
    status: (r.status as MilestoneStatus) ?? "planned",
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapSeat(r: Record<string, unknown>): AgentSeat {
  let modelPool: ModelChoiceEntry[] = [];
  try {
    const parsed = JSON.parse(String(r.model_pool_json ?? "[]"));
    if (Array.isArray(parsed)) modelPool = parsed;
  } catch {
    modelPool = [];
  }
  return {
    id: String(r.id),
    name: String(r.name),
    role: String(r.role),
    specialty: String(r.specialty ?? ""),
    color: String(r.color ?? "#4d88f7"),
    avatarKind: (r.avatar_kind as AgentSeat["avatarKind"]) ?? "capsule",
    hat: (r.hat as AgentSeat["hat"]) ?? "none",
    providerId: r.provider_id ? String(r.provider_id) : null,
    model: r.model ? String(r.model) : null,
    reasoningLevel: r.reasoning_level ? String(r.reasoning_level) : null,
    permissionMode: r.permission_mode ? String(r.permission_mode) : null,
    modelMode: r.model_mode === "custom" ? "custom" : "auto",
    modelPool,
    poolStrategy: r.pool_strategy === "round_robin" ? "round_robin" : "priority_fallback",
    scope: r.scope === "project" && r.project_id ? "project" : "global",
    projectId: r.scope === "project" && r.project_id ? String(r.project_id) : null,
    lifecycleStatus: r.lifecycle_status === "retired" ? "retired" : "active",
    hiredBy:
      r.hired_by === "owner" || r.hired_by === "gm" || r.hired_by === "executive_gm"
        ? r.hired_by
        : "system",
    hireReason: String(r.hire_reason ?? ""),
    retireReason: String(r.retire_reason ?? ""),
    autoRetireWhenIdle:
      r.auto_retire_when_idle === undefined ? false : Number(r.auto_retire_when_idle) !== 0,
    retiredAt: r.retired_at === null || r.retired_at === undefined ? null : Number(r.retired_at),
    isGm: Number(r.is_gm) !== 0,
    archived: Number(r.archived) !== 0,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapPipeline(r: Record<string, unknown>): PipelineTemplate {
  let steps: PipelineTemplate["steps"] = [];
  try {
    steps = JSON.parse(String(r.steps_json ?? "[]"));
  } catch {
    steps = [];
  }
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ""),
    steps,
  };
}

function mapTask(r: Record<string, unknown>): TaskItem {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    milestoneId: r.milestone_id ? String(r.milestone_id) : null,
    title: String(r.title),
    ...(r.owner_title ? { ownerTitle: String(r.owner_title) } : {}),
    targetOutcome: String(r.target_outcome ?? ""),
    description: String(r.description ?? ""),
    assignedSeatId: r.assigned_seat_id ? String(r.assigned_seat_id) : null,
    ownerKind: r.owner_kind === "human" ? "human" : "agent",
    stage: (r.stage as TaskStage) ?? "backlog",
    priority: Number(r.priority ?? 2),
    progressPct: Number(r.progress_pct ?? 0),
    pipelineTemplateId: String(r.pipeline_template_id ?? "pipe_standard"),
    currentStepIndex: Number(r.current_step_index ?? 0),
    activeThreadId: r.active_thread_id ? String(r.active_thread_id) : null,
    environmentId: r.environment_id ? String(r.environment_id) : null,
    branchName: r.branch_name ? String(r.branch_name) : null,
    threadVisibility: r.thread_visibility === "visible" ? "visible" : "hidden",
    useSwarm: r.use_swarm === undefined ? true : Number(r.use_swarm) !== 0,
    swarmMaxAgents: Math.max(2, Math.min(6, Number(r.swarm_max_agents ?? 4) || 4)),
    riskLevel: (r.risk_level as RiskLevel) ?? "low",
    approvalSource:
      r.approval_source === "auto_critic" ||
      r.approval_source === "gm_project" ||
      r.approval_source === "gm_executive"
        ? r.approval_source
        : // Rows from before the rename say "owner" for the same call.
          r.approval_source === "local_call" || r.approval_source === "owner"
          ? "local_call"
          : "none",
    reviewLane:
      r.review_lane === "gm_review" || r.review_lane === "executive_review"
        ? r.review_lane
        : "owner",
    approvedBySeatId: r.approved_by_seat_id ? String(r.approved_by_seat_id) : null,
    approvalAuditNote: String(r.approval_audit_note ?? ""),
    reviewLaneEnteredAt:
      r.review_lane_entered_at === null || r.review_lane_entered_at === undefined
        ? null
        : Number(r.review_lane_entered_at),
    autoRevisionCount: Math.max(0, Number(r.auto_revision_count ?? 0) || 0),
    criticVerdict: (r.critic_verdict as CriticVerdict) ?? "none",
    criticSummary: String(r.critic_summary ?? ""),
    lastHeartbeatAt:
      r.last_heartbeat_at === null || r.last_heartbeat_at === undefined
        ? null
        : Number(r.last_heartbeat_at),
    lastError: r.last_error ? String(r.last_error) : null,
    blockedKind:
      r.blocked_kind === "gm_dependency_hold" ||
      r.blocked_kind === "gm_recovering" ||
      r.blocked_kind === "owner_hold" ||
      r.blocked_kind === "morning_quarantine"
        ? r.blocked_kind
        : "none",
    blockedReason: String(r.blocked_reason ?? ""),
    humanOnlyReason: (r.human_only_reason as HumanOnlyReason | null) ?? null,
    humanOnlyJustification: String(r.human_only_justification ?? ""),
    dependsOn: [],
    ownedPaths: parseStrArray(r.owned_paths_json).slice(0, 30),
    handoffPackets: parseJsonArray<HandoffPacket>(r.handoff_packets_json, 12),
    lastExecutionReceipt: parseJsonObject<ExecutionReceipt>(r.last_execution_receipt_json),
    mergeStatus: TASK_MERGE_STATUSES.find((s) => s === r.merge_status) ?? "none",
    tournamentState: parseJsonObject<TaskTournamentState>(r.tournament_state_json),
    startWait: parseJsonObject<TaskStartWait>(r.start_wait_json),
    finishedAt: r.stage === "done" && r.finished_at ? Number(r.finished_at) : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapSubtask(r: Record<string, unknown>): SubtaskItem {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    title: String(r.title),
    ownerKind: r.owner_kind === "human" ? "human" : "agent",
    assignedSeatId: r.assigned_seat_id ? String(r.assigned_seat_id) : null,
    status: (r.status as SubtaskStatus) ?? "todo",
    progressPct: Number(r.progress_pct ?? 0),
    evidenceSummary: String(r.evidence_summary ?? ""),
    humanOnlyReason: (r.human_only_reason as HumanOnlyReason | null) ?? null,
    humanOnlyJustification: String(r.human_only_justification ?? ""),
    orderIndex: Number(r.order_index ?? 0),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapEvidence(r: Record<string, unknown>): EvidenceItem {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    subtaskId: r.subtask_id ? String(r.subtask_id) : null,
    authorSeatId: r.author_seat_id ? String(r.author_seat_id) : null,
    kind: (r.kind as EvidenceKind) ?? "report",
    summary: String(r.summary),
    details: String(r.details ?? ""),
    attachments: parseJsonArray<EvidenceAttachment>(r.attachments_json, 16),
    highlights: parseStrArray(r.highlights_json).slice(0, 8),
    caveats: parseStrArray(r.caveats_json).slice(0, AGENT_LIMITS.caveats),
    ...(r.for_owner ? { forOwner: String(r.for_owner) } : {}),
    createdAt: Number(r.created_at ?? 0),
  };
}

function parseStrArray(raw: unknown): string[] {
  try {
    const p = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

/** `at`: when he gave the answer that it belongs to. */
const storedPress = (pressed: HisPress | undefined, at: number): string | null => (pressed ? JSON.stringify({ ...pressed, at }) : null);

/**
 * Of a question or an obstacle: what he has pressed about the words of this answer. A version of the plugin that does
 * not know it leaves it there when he answers anew, so it counts only for the answer that was given at its time.
 */
function whatHePressed(stored: unknown, answeredAt: unknown): Pick<DecisionCard, "pressed"> {
  const { at, ...pressed } = parseJsonObject<{ at?: unknown }>(stored) ?? {};
  const known = at === Number(answeredAt) ? hisPressSchema.safeParse(pressed) : null;
  return known?.success ? { pressed: known.data } : {};
}

/** Of a question or an obstacle: whose decision it is, and what the card tells him about its answers before he presses. */
function whatHisReaderFound(r: Record<string, unknown>): Pick<DecisionCard, "ownerGate" | "stopsWork" | "needsWords"> {
  const gate = OWNER_GATE_CATEGORIES.find((category) => category === r.owner_gate);
  const marked = parseJsonArray<{ text: string; intent: OwnerAnswerIntent }>(r.choice_intents_json, 8);
  return {
    ...(gate ? { ownerGate: gate } : {}),
    ...(r.choice_intents_json ? { stopsWork: marked.flatMap((c) => (c?.intent === "hold" ? [String(c.text)] : [])) } : {}),
    ...(r.needs_words_json ? { needsWords: parseStrArray(r.needs_words_json).slice(0, 8) } : {}),
  };
}

function parseDesignOptions(raw: unknown): DesignOption[] {
  try {
    const p = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(p) ? p.slice(0, 5) : [];
  } catch {
    return [];
  }
}

function mapTaste(r: Record<string, unknown>): TastePreference {
  return {
    id: String(r.id),
    projectId: r.project_id ? String(r.project_id) : null,
    trait: String(r.trait),
    category: String(r.category ?? "design"),
    weight: Number(r.weight ?? 1),
    evidence: String(r.evidence ?? ""),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapDecision(r: Record<string, unknown>): DecisionCard {
  return {
    id: String(r.id),
    projectId: r.project_id ? String(r.project_id) : null,
    taskId: r.task_id ? String(r.task_id) : null,
    prompt: String(r.prompt),
    choices: parseStrArray(r.choices_json),
    recommendedChoices: parseStrArray(r.recommended_choices_json),
    recommendation: String(r.recommendation ?? ""),
    ...(r.details ? { details: String(r.details) } : {}),
    ...(r.sent_back_at ? { sentBackAt: Number(r.sent_back_at) } : {}),
    ...whatHisReaderFound(r),
    ...whatHePressed(r.pressed_json, r.answered_at),
    ...(r.look_of ? { lookOf: String(r.look_of) } : {}),
    selectionMode: r.selection_mode === "multi" ? "multi" : "single",
    allowManual: r.allow_manual === undefined ? true : Number(r.allow_manual) !== 0,
    category: (r.category as DecisionCategory) ?? "requirements",
    blocking: r.blocking === undefined ? true : Number(r.blocking) !== 0,
    designOptions: parseDesignOptions(r.design_options_json),
    appliedChoice: r.applied_choice ? String(r.applied_choice) : null,
    selectedChoices: parseStrArray(r.selected_choices_json),
    manualAnswer: r.manual_answer ? String(r.manual_answer) : null,
    status: r.status === "answered" ? "answered" : "open",
    answer: r.answer ? String(r.answer) : null,
    uiSpec: parseStoredUiSpec(r.ui_spec_json),
    responsePayload: parseStoredResponsePayload(r.response_payload_json),
    createdAt: Number(r.created_at ?? 0),
    answeredAt: r.answered_at ? Number(r.answered_at) : null,
  };
}

function mapAgentMessage(r: Record<string, unknown>): AgentMessageItem {
  const rawKind = String(r.kind ?? "direct");
  const kind: AgentMessageKind =
    rawKind === "broadcast" ||
    rawKind === "handoff" ||
    rawKind === "review_note" ||
    rawKind === "progress_check"
      ? rawKind
      : "direct";
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    fromSeatId: r.from_seat_id ? String(r.from_seat_id) : null,
    fromName: String(r.from_name ?? ""),
    fromThreadId: r.from_thread_id ? String(r.from_thread_id) : null,
    toSeatId: r.to_seat_id ? String(r.to_seat_id) : null,
    toThreadId: r.to_thread_id ? String(r.to_thread_id) : null,
    taskId: r.task_id ? String(r.task_id) : null,
    kind,
    body: String(r.body ?? ""),
    hopDepth: Math.max(0, Number(r.hop_depth ?? 0) || 0),
    createdAt: Number(r.created_at ?? 0),
  };
}

function mapActivity(r: Record<string, unknown>): ActivityEntry {
  return {
    id: String(r.id),
    projectId: r.project_id ? String(r.project_id) : null,
    taskId: r.task_id ? String(r.task_id) : null,
    actorSeatId: r.actor_seat_id ? String(r.actor_seat_id) : null,
    kind: String(r.kind),
    summary: String(r.summary),
    createdAt: Number(r.created_at ?? 0),
  };
}

function parseNullableJson<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// Rows written by an older build may no longer satisfy the contract, and one such row would fail the
// output validation of every RPC that returns the board. Checked once per stored text.
const storedUiSpecs = new Map<string, InteractionUiSpec | null>();

function parseStoredUiSpec(raw: unknown): InteractionUiSpec | null {
  if (!raw || typeof raw !== "string") return null;
  const known = storedUiSpecs.get(raw);
  if (known !== undefined) return known;
  const spec = sanitizeInteractionUiSpec(parseNullableJson(raw));
  if (storedUiSpecs.size >= 500) storedUiSpecs.clear();
  storedUiSpecs.set(raw, spec);
  return spec;
}

function parseStoredResponsePayload(raw: unknown): InteractionResponsePayload | null {
  const parsed = interactionResponsePayloadSchema.safeParse(parseNullableJson(raw));
  return parsed.success ? parsed.data : null;
}

function parseJsonArray<T>(raw: unknown, maxLen: number): T[] {
  try {
    const p = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(p) ? (p.slice(0, maxLen) as T[]) : [];
  } catch {
    return [];
  }
}

function mapEscalation(r: Record<string, unknown>): EscalationItem {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    taskId: String(r.task_id),
    workerThreadId: r.worker_thread_id ? String(r.worker_thread_id) : null,
    level: (r.level as EscalationLevel) ?? "project_gm",
    obstacleSummary: String(r.obstacle_summary ?? ""),
    rawDetails: String(r.raw_details ?? ""),
    attempts: parseJsonArray<EscalationAttempt>(r.attempts_json, 20),
    l1Attempts: Math.max(0, Number(r.l1_attempts ?? 0) || 0),
    l2Attempts: Math.max(0, Number(r.l2_attempts ?? 0) || 0),
    plainSummary: String(r.plain_summary ?? ""),
    whyHumanNeeded: String(r.why_human_needed ?? ""),
    recommendedAction: String(r.recommended_action ?? ""),
    choices: parseStrArray(r.choices_json).slice(0, 6),
    researchStatus: (r.research_status as ResearchStatus) ?? "idle",
    researchThreadId: r.research_thread_id ? String(r.research_thread_id) : null,
    researchSolutions: parseJsonArray<ResearchSolution>(r.research_solutions_json, 3),
    resolutionSummary: String(r.resolution_summary ?? ""),
    resolvedBy: (r.resolved_by as EscalationResolver) ?? "none",
    uiSpec: parseStoredUiSpec(r.ui_spec_json),
    responsePayload: parseStoredResponsePayload(r.response_payload_json),
    ...(r.sent_back_at ? { sentBackAt: Number(r.sent_back_at) } : {}),
    ...whatHisReaderFound(r),
    ...whatHePressed(r.pressed_json, r.level_entered_at),
    levelEnteredAt: Number(r.level_entered_at ?? 0),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapProjectReferenceImage(r: Record<string, unknown>): ProjectReferenceImage {
  const rawKind = String(r.kind ?? "image");
  const kind: ProjectReferenceImage["kind"] =
    rawKind === "document" ||
    rawKind === "file" ||
    rawKind === "link" ||
    rawKind === "note"
      ? rawKind
      : "image";
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    kind,
    label: String(r.label),
    filePath: String(r.file_path ?? ""),
    mimeType: String(r.mime_type ?? "application/octet-stream"),
    url: r.url ? String(r.url) : null,
    noteText: String(r.note_text ?? ""),
    fileSize: Math.max(0, Number(r.file_size ?? 0) || 0),
    originalFilename: String(r.original_filename ?? ""),
    createdAt: Number(r.created_at ?? 0),
  };
}

function mapProjectSeatOverride(r: Record<string, unknown>): ProjectSeatOverride {
  let modelPool: ModelChoiceEntry[] = [];
  try {
    const parsed = JSON.parse(String(r.model_pool_json ?? "[]"));
    if (Array.isArray(parsed)) modelPool = parsed.slice(0, 8);
  } catch {
    modelPool = [];
  }
  const rawMode = String(r.model_mode ?? "inherit");
  const modelMode: ProjectSeatMode =
    rawMode === "auto" || rawMode === "custom" ? rawMode : "inherit";
  return {
    projectId: String(r.project_id),
    seatId: String(r.seat_id),
    modelMode,
    modelPool,
    poolStrategy: r.pool_strategy === "round_robin" ? "round_robin" : "priority_fallback",
    permissionMode: r.permission_mode ? String(r.permission_mode) : null,
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function parseJsonObject<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : null;
  } catch {
    return null;
  }
}

function parseMergeStatus(raw: unknown): MergeQueueStatus | "none" {
  return MERGE_QUEUE_STATUSES.find((s) => s === raw) ?? "none";
}

/** The texts under `key` in a stored list of records. */
function listFilesIn(json: string, key: string): string[] {
  try {
    const items: unknown = JSON.parse(json);
    if (!Array.isArray(items)) return [];
    return items.flatMap((item) => {
      const file: unknown = item?.[key];
      return typeof file === "string" && file ? [file] : [];
    });
  } catch {
    return [];
  }
}

function mapTaskWorkspace(r: Record<string, unknown>): TaskWorkspace {
  return {
    taskId: String(r.task_id),
    projectId: String(r.project_id),
    environmentId: String(r.environment_id),
    branchName: String(r.branch_name),
    firstUsedAt: Number(r.first_used_at),
    lastUsedAt: Number(r.last_used_at),
    discarded: r.discarded === 1,
    fromBefore: r.from_before === 1,
    tidiedAt: r.tidied_at == null ? null : Number(r.tidied_at),
  };
}

function mapMergeQueueItem(r: Record<string, unknown>): MergeQueueItem {
  const st = parseMergeStatus(r.status);
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    taskId: String(r.task_id),
    environmentId: String(r.environment_id),
    branchName: String(r.branch_name ?? ""),
    targetBranch: String(r.target_branch ?? "main"),
    status: st === "none" ? "queued" : st,
    conflictFiles: parseStrArray(r.conflict_files_json).slice(0, 60),
    resolverThreadId: r.resolver_thread_id ? String(r.resolver_thread_id) : null,
    attempts: Math.max(0, Number(r.attempts ?? 0) || 0),
    checkpointSha: r.checkpoint_sha ? String(r.checkpoint_sha) : null,
    lastError: String(r.last_error ?? ""),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
}

function mapProjectLesson(r: Record<string, unknown>): ProjectLesson {
  const rawTrig = String(r.trigger_kind ?? "manual");
  const triggerKind: LessonTriggerKind =
    rawTrig === "critic_revise" ||
    rawTrig === "owner_revision" ||
    rawTrig === "escalation" ||
    rawTrig === "loop_guard" ||
    rawTrig === "harness_fail"
      ? rawTrig
      : "manual";
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    scopePaths: parseStrArray(r.scope_paths_json).slice(0, 20),
    triggerKind,
    antiPattern: String(r.anti_pattern ?? ""),
    fixPattern: String(r.fix_pattern ?? ""),
    hitCount: Math.max(1, Number(r.hit_count ?? 1) || 1),
    pinned: Number(r.pinned ?? 0) !== 0,
    lastUsedAt: Number(r.last_used_at ?? 0),
    createdAt: Number(r.created_at ?? 0),
  };
}

function mapHeldAction(r: Record<string, unknown>): HeldAction {
  const act = r.kind === "new_project" ? parseJsonObject<Pick<HeldAction, "text" | "name" | "parentFolder">>(r.act_json) : null;
  return {
    key: String(r.key),
    kind: String(r.kind) as HeldActionKind,
    state: r.error ? "failed" : r.running_at ? "running" : "held",
    projectId: r.project_id ? String(r.project_id) : null,
    label: String(r.label),
    error: r.error ? String(r.error) : null,
    createdAt: Number(r.created_at),
    ...(act?.text ? { text: act.text } : {}),
    ...(act?.name ? { name: act.name } : {}),
    ...(act?.parentFolder ? { parentFolder: act.parentFolder } : {}),
  };
}

function mapTakeoverSession(r: Record<string, unknown>): TakeoverSession {
  const rawKind = String(r.kind ?? "manual_override");
  const kind: TakeoverKind =
    rawKind === "browser_auth" ||
    rawKind === "captcha_or_2fa" ||
    rawKind === "computer_use_grant" ||
    rawKind === "desktop_app_uac" ||
    rawKind === "secret_or_key" ||
    rawKind === "payment_or_store"
      ? rawKind
      : "manual_override";
  const rawStatus = String(r.status ?? "waiting_human");
  const status: TakeoverStatus =
    rawStatus === "human_active" || rawStatus === "resumed" || rawStatus === "cancelled"
      ? rawStatus
      : "waiting_human";
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    projectId: String(r.project_id),
    threadId: String(r.thread_id),
    kind,
    status,
    summary: String(r.summary ?? ""),
    instructionsAr: String(r.instructions_ar ?? ""),
    instructionsEn: String(r.instructions_en ?? ""),
    targetUrl: r.target_url ? String(r.target_url) : null,
    browserTabId: r.browser_tab_id ? String(r.browser_tab_id) : null,
    desktopAppName: r.desktop_app_name ? String(r.desktop_app_name) : null,
    terminalId: r.terminal_id ? String(r.terminal_id) : null,
    interactionId: r.interaction_id ? String(r.interaction_id) : null,
    originalVisibility: r.original_visibility === "visible" ? "visible" : "hidden",
    ownerNote: String(r.owner_note ?? ""),
    agentError: r.agent_error ? String(r.agent_error) : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    resolvedAt:
      r.resolved_at !== null && r.resolved_at !== undefined
        ? Number(r.resolved_at)
        : null,
  };
}
