import path from "node:path";
import type Database from "better-sqlite3";
import { redactSensitiveText } from "./redaction";
import { IMAGE_EXTENSIONS, extractFileExtension, isSafeAbsoluteLocalPath, isSensitiveLocalFile } from "./evidence-media";
import {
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
  clampPct,
  classifyTaskRisk,
  computeOrchestrationScorecard,
  defaultCapabilityPolicyForMode,
  detectDependencyCycle,
  doOwnedPathsOverlap,
  getUnmetDependencies,
  makeId,
  resolveSeatRoleKey,
  sanitizeAllProjectsGmDefault,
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
  type SmartHarnessStats,
  type DesignOption,
  type EscalationAttempt,
  type EscalationItem,
  type EscalationLevel,
  type EscalationResolver,
  type EvidenceAttachment,
  type EvidenceItem,
  type EvidenceKind,
  type ExecutionCapabilityPolicy,
  type ExecutionReceipt,
  type ExecutiveBrief,
  type ExecutiveCustomFollowUp,
  type HandoffPacket,
  type HumanOnlyReason,
  type IntakeStatus,
  type LessonTriggerKind,
  type MergePolicy,
  type MergeQueueItem,
  type MergeQueueStatus,
  type MilestoneItem,
  type MilestoneStatus,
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
  type ProjectProfile,
  type ProjectReferenceImage,
  type ProjectSeatMode,
  type ProjectSeatOverride,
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
  type SeatHirer,
  type SeatLifecycleStatus,
  type SeatScope,
  type SelectionMode,
  type SmartHarnessPolicy,
  type SubtaskItem,
  type SubtaskStatus,
  type TakeoverKind,
  type TakeoverSession,
  type TakeoverStatus,
  type TaskItem,
  type TaskStage,
  type TaskTournamentState,
  type TastePreference,
  type ThreadVisibility,
  type UnifiedModelControllerState,
} from "../shared/model";

const LEGACY_KV_KEY = "state:v1";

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

export class CommandCenterDb {
  private readonly db: Database.Database;
  private expectedGmToolsFingerprint: string | null = null;
  private lastSnapshotUpdatedAt = 0;
  private registeredPathsVersion = 0;
  private registeredPathsCache: { version: number; paths: string[]; imagePaths: string[] } | null = null;
  private activityInsertCounter = 0;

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
    this.ensureColumn("project_profiles", "gm_thread_id", "TEXT");
    this.ensureColumn("project_profiles", "autopilot_enabled", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("project_profiles", "use_swarm_by_default", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("project_profiles", "design_autopilot", "INTEGER NOT NULL DEFAULT 1");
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
    this.ensureColumn("project_profiles", "gm_thread_tools_fingerprint", "TEXT");
    this.ensureColumn("project_profiles", "project_gm_ops_tools_fingerprint", "TEXT");

    this.ensureColumn("evidence_items", "attachments_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("evidence_items", "highlights_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("evidence_items", "caveats_json", "TEXT NOT NULL DEFAULT '[]'");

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
    this.ensureColumn("decisions", "applied_choice", "TEXT");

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
    this.ensureColumn("escalations", "ui_spec_json", "TEXT");
    this.ensureColumn("escalations", "response_payload_json", "TEXT");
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
    `);

    // Orchestration v4.0 (Waves A + B) non-destructive migrations
    this.ensureColumn("project_profiles", "budget_policy_json", "TEXT");
    this.ensureColumn("project_profiles", "scheduled_qa_interval_hours", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "last_scheduled_qa_at", "INTEGER");
    this.ensureColumn("project_profiles", "pinned", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_profiles", "pin_order", "INTEGER");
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

    this.ensureColumn("tasks", "owned_paths_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "handoff_packets_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "last_execution_receipt_json", "TEXT");
    this.ensureColumn("tasks", "merge_status", "TEXT NOT NULL DEFAULT 'none'");
    this.ensureColumn("tasks", "tournament_state_json", "TEXT");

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

  setLocale(locale: BoardLocale): void {
    this.setMeta("locale", locale);
  }

  getLocale(): BoardLocale {
    return this.getMeta("locale") === "en" ? "en" : "ar";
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

  getExecutiveCustomFollowUps(): ExecutiveCustomFollowUp[] {
    const raw = this.getMeta("executive_custom_followups_json");
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const out: ExecutiveCustomFollowUp[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const id = typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 120) : "";
        const title = typeof r.title === "string" && r.title.trim() ? r.title.trim().slice(0, 120) : "";
        const prompt = typeof r.prompt === "string" && r.prompt.trim() ? r.prompt.trim().slice(0, 2000) : "";
        if (!id || !title || !prompt) continue;
        const catRaw = String(r.category ?? "custom");
        const category: ExecutiveCustomFollowUp["category"] =
          catRaw === "progress" || catRaw === "inactive" || catRaw === "vision" ? catRaw : "custom";
        out.push({
          id,
          title,
          prompt,
          category,
          pinned: r.pinned !== false,
          createdAt: Number.isFinite(Number(r.createdAt)) ? Math.max(0, Number(r.createdAt)) : 0,
        });
        if (out.length >= 12) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  saveExecutiveCustomFollowUps(items: readonly ExecutiveCustomFollowUp[]): ExecutiveCustomFollowUp[] {
    const clean: ExecutiveCustomFollowUp[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const id = String(item.id ?? "").trim().slice(0, 120);
      const title = String(item.title ?? "").trim().slice(0, 120);
      const prompt = String(item.prompt ?? "").trim().slice(0, 2000);
      if (!id || !title || !prompt || seen.has(id)) continue;
      seen.add(id);
      const category: ExecutiveCustomFollowUp["category"] =
        item.category === "progress" || item.category === "inactive" || item.category === "vision"
          ? item.category
          : "custom";
      clean.push({
        id,
        title,
        prompt,
        category,
        pinned: Boolean(item.pinned),
        createdAt: Number.isFinite(Number(item.createdAt)) ? Math.max(0, Math.round(item.createdAt)) : Date.now(),
      });
      if (clean.length >= 12) break;
    }
    this.setMeta("executive_custom_followups_json", JSON.stringify(clean));
    return clean;
  }

  setExpectedGmToolsFingerprint(fp: string | null): void {
    this.expectedGmToolsFingerprint = fp;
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

  async migrateLegacyKvIfNeeded(kv: {
    get<T>(key: string): Promise<T | undefined>;
  }): Promise<boolean> {
    if (this.getMeta("migrated_kv_v1") === "1") return false;
    const raw = await kv.get<unknown>(LEGACY_KV_KEY);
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
              (id, project_id, milestone_id, title, target_outcome, description, assigned_seat_id, owner_kind, stage, priority, progress_pct, pipeline_template_id, current_step_index, active_thread_id, environment_id, branch_name, thread_visibility, last_error, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, 2, ?, 'pipe_quick', 0, ?, NULL, NULL, 'hidden', NULL, ?, ?)`,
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

  syncProjects(
    rows: readonly CloudroomProjectRow[],
    opts?: { pruneMissing?: boolean },
  ): number {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO project_profiles
        (project_id, name, kind, git_remote_url, source_path, ultimate_goal, status, default_pipeline_template_id, auto_advance_pipeline, gm_mode, hidden, updated_at)
      VALUES (?, ?, ?, ?, ?, '', 'active', 'pipe_standard', 1, 'inherit', 0, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        git_remote_url = excluded.git_remote_url,
        source_path = COALESCE(excluded.source_path, project_profiles.source_path),
        hidden = 0
    `);
    let synced = 0;
    const seenIds = new Set<string>();
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        if (!row.id || row.kind === "personal") continue;
        seenIds.add(row.id);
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
        );
        synced += 1;
      }
      if (opts?.pruneMissing && seenIds.size > 0) {
        const existing = this.db
          .prepare("SELECT project_id FROM project_profiles WHERE kind != 'personal' AND hidden = 0")
          .all() as Array<{ project_id: string }>;
        for (const r of existing) {
          if (!seenIds.has(r.project_id)) {
            this.db
              .prepare("DELETE FROM project_profiles WHERE project_id = ?")
              .run(r.project_id);
          }
        }
      }
    });
    tx();
    this.registeredPathsVersion += 1;
    return synced;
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
    autoPublishSiteOnMilestone?: boolean;
    projectGmOpsThreadId?: string | null;
    autoResearchBeforeHuman?: boolean;
    verifyCommands?: string[];
    mergePolicy?: MergePolicy;
    bestOfTwoEnabled?: boolean;
    autoCompactPct?: number;
    capabilityPolicy?: Partial<ExecutionCapabilityPolicy>;
    budgetPolicy?: Partial<ProjectBudgetPolicy>;
    scheduledQaIntervalHours?: number;
    lastScheduledQaAt?: number | null;
    hidden?: boolean;
  }): ProjectProfile {
    this.ensureProjectPlaceholder(input.projectId, input.name ?? input.projectId);
    const existing = this.getProject(input.projectId)!;
    const now = Date.now();
    const nextAutonomy = input.autonomyMode ?? existing.autonomyMode;
    const rawPolicyRow = this.db
      .prepare("SELECT capability_policy_json FROM project_profiles WHERE project_id = ?")
      .get(input.projectId) as { capability_policy_json?: string | null } | undefined;
    const hasSavedPolicy = Boolean(rawPolicyRow?.capability_policy_json);
    const switchingToFull =
      input.autonomyMode === "full_autonomous" &&
      existing.autonomyMode !== "full_autonomous" &&
      input.capabilityPolicy === undefined;
    const basePolicy =
      existing.capabilityPolicy ?? defaultCapabilityPolicyForMode(existing.autonomyMode);
    const nextCapabilityPolicy: ExecutionCapabilityPolicy | null =
      input.capabilityPolicy !== undefined
        ? {
            ...basePolicy,
            ...input.capabilityPolicy,
          }
        : switchingToFull
          ? hasSavedPolicy
            ? {
                ...basePolicy,
                defaultPermissionMode: "full",
                autoApproveSafeInteractions: true,
                autoAnswerRoutineQuestions: true,
                autoContinuePrematureIdle: true,
                neverEscalateCodeBugsToHuman: true,
                allowStagingDeploys: true,
              }
            : null
          : hasSavedPolicy
            ? basePolicy
            : null;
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
    const nextGmMode: ProjectGmMode = input.gmMode ?? existing.gmMode;
    const gmResetToDefault =
      input.gmMode === "inherit" || input.gmMode === "auto";
    const gmSingleModelChanged =
      (input.gmProviderId !== undefined && input.gmProviderId !== existing.gmProviderId) ||
      (input.gmModel !== undefined && input.gmModel !== existing.gmModel) ||
      (input.gmReasoningLevel !== undefined && input.gmReasoningLevel !== existing.gmReasoningLevel);
    const nextGmModelPool: ModelChoiceEntry[] =
      input.gmModelPool !== undefined
        ? input.gmModelPool
            .filter((e) => e && e.providerId && e.model)
            .map((e) => ({
              providerId: e.providerId.trim().slice(0, 80),
              model: e.model.trim().slice(0, 120),
              reasoningLevel: (e.reasoningLevel || "high").trim().slice(0, 32),
              permissionMode: e.permissionMode ?? null,
            }))
            .slice(0, 8)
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
             gm_model_pool_json = ?, gm_pool_strategy = ?,
             gm_thread_id = ?, autopilot_enabled = ?, use_swarm_by_default = ?, design_autopilot = ?,
             has_design_reference = ?, intake_status = ?,
             autonomy_mode = ?, auto_approve_max_risk = ?, max_concurrent_swarms = ?,
             max_auto_revisions = ?, paused_by_owner = ?, auto_publish_site_on_milestone = ?,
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
        (input.autoPublishSiteOnMilestone ?? existing.autoPublishSiteOnMilestone) ? 1 : 0,
        input.projectGmOpsThreadId !== undefined
          ? input.projectGmOpsThreadId
          : existing.projectGmOpsThreadId,
        (input.autoResearchBeforeHuman ?? existing.autoResearchBeforeHuman) ? 1 : 0,
        JSON.stringify(nextVerify),
        nextMergePolicy,
        nextBestOfTwo ? 1 : 0,
        nextAutoCompact,
        nextCapabilityPolicy ? JSON.stringify(nextCapabilityPolicy) : null,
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
    return this.getProject(input.projectId)!;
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
      this.db.prepare("DELETE FROM project_lessons WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM model_outcomes WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM task_cost_ledger WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM task_cost_daily WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM takeover_sessions WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM executive_briefs WHERE project_id = ?").run(projectId);
      this.db.prepare("DELETE FROM activity_log WHERE project_id = ?").run(projectId);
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
              ov.permission_mode ?? null,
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
            `INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, estimated_credits, updated_at)
             SELECT date_utc, ?, model_key, delta_tokens, estimated_credits, updated_at
             FROM task_cost_daily
             WHERE project_id = ?
             ON CONFLICT(date_utc, project_id, model_key) DO UPDATE SET
               delta_tokens = task_cost_daily.delta_tokens + excluded.delta_tokens,
               estimated_credits = task_cost_daily.estimated_credits + excluded.estimated_credits,
               updated_at = MAX(task_cost_daily.updated_at, excluded.updated_at)`,
          )
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("DELETE FROM task_cost_daily WHERE project_id = ?")
          .run(sourceId);
        if (input.hideSources) {
          this.db
            .prepare(
              "UPDATE project_profiles SET hidden = 1, paused_by_owner = 1, pinned = 0, pin_order = NULL, updated_at = ? WHERE project_id = ?",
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
      this.db
        .prepare(
          "INSERT INTO activity_log (id, project_id, task_id, actor_seat_id, kind, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          makeId("act"),
          input.targetProjectId,
          null,
          "seat_gm",
          "projects_merged",
          `Merged project(s) [${sourceNames}] into ${target.name} (${movedTasks} tasks, ${movedMilestones} milestones, ${movedReferences} references).`,
          now,
        );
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

  updateProjectMemoryPinnedRules(projectId: string, pinnedOwnerRules: string): ProjectMemory {
    const existing = this.getProjectMemory(projectId);
    const cleaned = pinnedOwnerRules.slice(0, 4000);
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
    checkpoint: { ref: string; sha: string; createdAt: number },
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

  getProject(projectId: string): ProjectProfile | null {
    const r = this.db
      .prepare("SELECT * FROM project_profiles WHERE project_id = ?")
      .get(projectId) as Record<string, unknown> | undefined;
    return r ? mapProject(r) : null;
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

  upsertSeat(input: Partial<AgentSeat> & { name: string; role: string }): AgentSeat {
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
            input.name.slice(0, 80),
            input.role.slice(0, 120),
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
        input.name.slice(0, 80),
        input.role.slice(0, 120),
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

  countActiveTasksForSeat(seatId: string): number {
    const tRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM tasks
         WHERE assigned_seat_id = ? AND stage IN ('doing', 'review')`,
      )
      .get(seatId) as { n: number };
    const sRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM subtasks
         WHERE assigned_seat_id = ? AND status IN ('doing', 'review')`,
      )
      .get(seatId) as { n: number };
    return Number(tRow?.n ?? 0) + Number(sRow?.n ?? 0);
  }

  countOpenTasksForSeat(seatId: string): number {
    const tRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM tasks
         WHERE assigned_seat_id = ? AND stage != 'done'`,
      )
      .get(seatId) as { n: number };
    const sRow = this.db
      .prepare(
        `SELECT COUNT(*) as n FROM subtasks
         WHERE assigned_seat_id = ? AND status != 'done'`,
      )
      .get(seatId) as { n: number };
    return Number(tRow?.n ?? 0) + Number(sRow?.n ?? 0);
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
          summary: `Reactivated project agent ${reactivated.name} (${reactivated.role}).`,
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
      inheritedPerm = baseSeat?.permissionMode ?? null;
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
      inheritedPerm = baseSeat.permissionMode;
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
      summary: `Hired project agent ${seat.name} (${seat.role}) — ${seat.hireReason || "task specialization"}.`,
    });
    return { seat, action: "hired" };
  }

  /**
   * Retires a project-scoped agent seat safely (refuses if active tasks are in doing/review).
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
    if (this.countActiveTasksForSeat(seat.id) > 0) {
      throw new Error("SEAT_HAS_ACTIVE_TASKS");
    }
    const cleanReason = input.reason.trim().slice(0, 300) || `Retired by ${input.retiredBy}.`;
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
      summary: `Retired project agent ${seat.name}: ${cleanReason}`,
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
      summary: `Reactivated agent ${seat.name}.`,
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

  resetProjectSeatOverrides(projectId: string, seatId?: string): void {
    if (seatId) {
      this.db
        .prepare(
          "DELETE FROM project_seat_overrides WHERE project_id = ? AND seat_id = ?",
        )
        .run(projectId, seatId);
    } else {
      this.db
        .prepare("DELETE FROM project_seat_overrides WHERE project_id = ?")
        .run(projectId);
    }
  }

  /**
   * Resolves effective model choices & permission mode for a seat within an optional project.
   * Precedence: project auto -> project custom (non-empty pool) -> global seat custom -> global auto.
   */
  resolveSeatExecutionSpec(
    seatId: string,
    projectId?: string | null,
  ): {
    choices: ModelChoiceEntry[];
    permissionMode: string | null;
    source: "project_custom" | "project_auto" | "seat_custom" | "seat_auto";
  } {
    const seat = this.getSeat(seatId);
    const override = projectId
      ? this.getProjectSeatOverride(projectId, seatId)
      : null;

    if (override?.modelMode === "auto") {
      return {
        choices: [],
        permissionMode: override.permissionMode ?? seat?.permissionMode ?? null,
        source: "project_auto",
      };
    }

    if (override?.modelMode === "custom" && override.modelPool.length > 0) {
      let pool: ModelChoiceEntry[] = [...override.modelPool];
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
        permissionMode: override.permissionMode ?? seat?.permissionMode ?? null,
        source: "project_custom",
      };
    }

    const choices = this.nextModelChoicesForGlobalSeat(seatId);
    return {
      choices,
      permissionMode: seat?.permissionMode ?? null,
      source: choices.length > 0 ? "seat_custom" : "seat_auto",
    };
  }

  private nextModelChoicesForGlobalSeat(seatId: string): ModelChoiceEntry[] {
    const seat = this.getSeat(seatId);
    if (!seat || seat.modelMode !== "custom") return [];
    const pool: ModelChoiceEntry[] =
      seat.modelPool.length > 0
        ? [...seat.modelPool]
        : seat.providerId && seat.model
          ? [
              {
                providerId: seat.providerId,
                model: seat.model,
                reasoningLevel: seat.reasoningLevel ?? "high",
                permissionMode: seat.permissionMode,
              },
            ]
          : [];
    if (pool.length <= 1 || seat.poolStrategy !== "round_robin") return pool;

    const row = this.db
      .prepare("SELECT pool_cursor FROM agent_seats WHERE id = ?")
      .get(seatId) as { pool_cursor?: number } | undefined;
    const cursor = Math.max(0, Number(row?.pool_cursor ?? 0));
    const offset = cursor % pool.length;
    this.db
      .prepare("UPDATE agent_seats SET pool_cursor = ? WHERE id = ?")
      .run((cursor + 1) % 100000, seatId);
    return [...pool.slice(offset), ...pool.slice(0, offset)];
  }

  /**
   * Returns ordered candidate model entries for a seat.
   * Empty array means `auto` mode (let Cloudroom choose provider/model/effort).
   */
  nextModelChoicesForSeat(seatId: string, projectId?: string | null): ModelChoiceEntry[] {
    if (projectId) {
      return this.resolveSeatExecutionSpec(seatId, projectId).choices;
    }
    return this.nextModelChoicesForGlobalSeat(seatId);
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
        (input.targetOutcome ?? "").slice(0, 500),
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
    if (input.dependsOn && input.dependsOn.length > 0) {
      try {
        this.setTaskDependencies(id, input.dependsOn);
      } catch {
        // Invalid/cyclic deps skipped on initial create; caller can validate explicitly.
      }
    }
    this.logActivity({
      projectId: input.projectId,
      taskId: id,
      actorSeatId: null,
      kind: "task_created",
      summary: `Created task: ${input.title.slice(0, 120)}`,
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

  findTaskByThreadId(threadId: string): TaskItem | null {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE active_thread_id = ? LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    if (!r) return null;
    const task = mapTask(r);
    task.dependsOn = this.getTaskDependencies(task.id);
    return task;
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

  setTaskDependencies(taskId: string, depIds: readonly string[]): string[] {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const unique = [...new Set(depIds.map((d) => d.trim()).filter(Boolean))];
    if (unique.length > 30) {
      throw new Error("Maximum 30 dependencies allowed per task.");
    }
    for (const depId of unique) {
      if (depId === taskId) {
        throw new Error(`Task cannot depend on itself: ${taskId}`);
      }
      const depRow = this.db
        .prepare("SELECT project_id FROM tasks WHERE id = ?")
        .get(depId) as { project_id?: string } | undefined;
      if (!depRow) {
        throw new Error(`Dependency task not found: ${depId}`);
      }
      if (depRow.project_id !== task.projectId) {
        throw new Error("Cross-project task dependencies are not allowed.");
      }
    }
    const existingEdges = this.listAllTaskDependencies();
    existingEdges.delete(taskId);
    const cycle = detectDependencyCycle(existingEdges, taskId, unique);
    if (cycle) {
      throw new Error(`Dependency cycle detected: ${cycle.join(" -> ")}`);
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

  getDependentTasks(completedTaskId: string): TaskItem[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         INNER JOIN task_dependencies d ON d.task_id = t.id
         WHERE d.depends_on_task_id = ?`,
      )
      .all(completedTaskId) as Record<string, unknown>[];
    const allDeps = this.listAllTaskDependencies();
    return rows.map((r) => {
      const t = mapTask(r);
      t.dependsOn = allDeps.get(t.id) ?? [];
      return t;
    });
  }

  appendTaskHandoffPacket(taskId: string, packet: HandoffPacket): TaskItem {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const next = [...(task.handoffPackets ?? []), packet].slice(-12);
    return this.updateTask(taskId, { handoffPackets: next }, "owner");
  }

  /* ── Merge Queue (Pillar 2) ─────────────────────────────────────────────── */

  enqueueMergeItem(input: {
    projectId: string;
    taskId: string;
    environmentId: string;
    branchName: string;
    targetBranch?: string;
  }): MergeQueueItem {
    const existing = this.findActiveMergeForTask(input.taskId);
    if (existing) return existing;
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
        input.branchName.slice(0, 200),
        (input.targetBranch ?? "main").slice(0, 200),
        now,
        now,
      );
    this.updateTask(input.taskId, { mergeStatus: "queued" }, "owner");
    return this.getMergeItem(id)!;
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
        "SELECT * FROM merge_queue WHERE task_id = ? AND status NOT IN ('merged', 'failed') ORDER BY created_at DESC LIMIT 1",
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
      targetBranch: string;
      conflictFiles: string[];
      resolverThreadId: string | null;
      attempts: number;
      checkpointSha: string | null;
      lastError: string;
    }>,
  ): MergeQueueItem {
    const current = this.getMergeItem(id);
    if (!current) throw new Error(`Merge queue item not found: ${id}`);
    const now = Date.now();
    const nextStatus = patch.status ?? current.status;
    this.db
      .prepare(
        `UPDATE merge_queue
         SET status = ?, target_branch = ?, conflict_files_json = ?, resolver_thread_id = ?,
             attempts = ?, checkpoint_sha = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextStatus,
        (patch.targetBranch ?? current.targetBranch).slice(0, 200),
        JSON.stringify((patch.conflictFiles ?? current.conflictFiles).slice(0, 60)),
        patch.resolverThreadId !== undefined ? patch.resolverThreadId : current.resolverThreadId,
        Math.max(0, Math.min(10, Math.round(patch.attempts ?? current.attempts))),
        patch.checkpointSha !== undefined ? patch.checkpointSha : current.checkpointSha,
        (patch.lastError ?? current.lastError).slice(0, 600),
        now,
        id,
      );
    try {
      this.updateTask(current.taskId, { mergeStatus: nextStatus }, "owner");
    } catch {
      // Task may have been removed.
    }
    return this.getMergeItem(id)!;
  }

  listMergeQueue(projectId?: string | null): MergeQueueItem[] {
    const rows = (
      projectId
        ? this.db
            .prepare("SELECT * FROM merge_queue WHERE project_id = ? ORDER BY updated_at DESC LIMIT 80")
            .all(projectId)
        : this.db
            .prepare("SELECT * FROM merge_queue ORDER BY updated_at DESC LIMIT 120")
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapMergeQueueItem);
  }

  deleteMergeItem(id: string): void {
    const item = this.getMergeItem(id);
    this.db.prepare("DELETE FROM merge_queue WHERE id = ?").run(id);
    if (item) {
      try {
        this.updateTask(item.taskId, { mergeStatus: "none" }, "owner");
      } catch {
        // Ignore missing task.
      }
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
              "SELECT * FROM project_lessons ORDER BY pinned DESC, hit_count DESC, last_used_at DESC LIMIT 200",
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

  /**
   * Updates task fields with strict governance gates:
   * - actor="agent" or "gm" can NEVER set stage="done" (OWNER_APPROVAL_REQUIRED).
   * - actor="agent" or "gm" moving stage="review" requires >= 1 evidence item (EVIDENCE_REQUIRED).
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
      mergeStatus: MergeQueueStatus | "none";
      tournamentState: TaskTournamentState | null;
    }>,
    actor: "owner" | "gm" | "worker" = "owner",
  ): TaskItem {
    const current = this.getTask(id);
    if (!current) throw new Error(`Task not found: ${id}`);

    if (actor !== "owner") {
      if (patch.stage === "done" || current.stage === "done") {
        throw new Error("OWNER_APPROVAL_REQUIRED");
      }
      if (patch.stage === "review") {
        const evCount = this.countEvidenceForTask(id);
        if (evCount === 0) {
          throw new Error("EVIDENCE_REQUIRED");
        }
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

    const nextStage = patch.stage ?? current.stage;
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

    this.db
      .prepare(
        `UPDATE tasks
         SET milestone_id = ?, title = ?, target_outcome = ?, description = ?,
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
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.milestoneId !== undefined ? patch.milestoneId : current.milestoneId,
        (patch.title ?? current.title).slice(0, 200),
        (patch.targetOutcome ?? current.targetOutcome).slice(0, 500),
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
        patch.environmentId !== undefined
          ? patch.environmentId
          : current.environmentId,
        patch.branchName !== undefined ? patch.branchName : current.branchName,
        patch.threadVisibility ?? current.threadVisibility,
        (patch.useSwarm ?? current.useSwarm) ? 1 : 0,
        Math.max(2, Math.min(6, Math.round(patch.swarmMaxAgents ?? current.swarmMaxAgents))),
        patch.riskLevel ?? current.riskLevel,
        patch.approvalSource ?? current.approvalSource,
        patch.reviewLane ?? current.reviewLane,
        patch.approvedBySeatId !== undefined
          ? patch.approvedBySeatId
          : current.approvedBySeatId,
        (patch.approvalAuditNote ?? current.approvalAuditNote).slice(0, 600),
        patch.reviewLaneEnteredAt !== undefined
          ? patch.reviewLaneEnteredAt
          : current.reviewLaneEnteredAt,
        Math.max(0, Math.min(10, Math.round(patch.autoRevisionCount ?? current.autoRevisionCount))),
        patch.criticVerdict ?? current.criticVerdict,
        (patch.criticSummary ?? current.criticSummary).slice(0, 600),
        patch.lastHeartbeatAt !== undefined ? patch.lastHeartbeatAt : current.lastHeartbeatAt,
        patch.lastError !== undefined
          ? (patch.lastError ? redactSensitiveText(patch.lastError).slice(0, 1000) : null)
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
        patch.mergeStatus ?? current.mergeStatus ?? "none",
        patch.tournamentState !== undefined
          ? patch.tournamentState
            ? JSON.stringify(patch.tournamentState)
            : null
          : current.tournamentState
            ? JSON.stringify(current.tournamentState)
            : null,
        Date.now(),
        id,
      );
    if (nextStage === "done" && current.stage !== "done") {
      this.db
        .prepare(
          `UPDATE subtasks SET status = 'done', progress_pct = 100, updated_at = ?
           WHERE task_id = ? AND status != 'done'`,
        )
        .run(Date.now(), id);
    }
    return this.getTask(id)!;
  }

  listTasksByReviewLane(
    lane: ReviewLane,
    projectId?: string | null,
  ): TaskItem[] {
    const rows = (
      projectId
        ? this.db
            .prepare(
              "SELECT * FROM tasks WHERE stage = 'review' AND review_lane = ? AND project_id = ? ORDER BY updated_at ASC",
            )
            .all(lane, projectId)
        : this.db
            .prepare(
              "SELECT * FROM tasks WHERE stage = 'review' AND review_lane = ? ORDER BY updated_at ASC",
            )
            .all(lane)
    ) as Record<string, unknown>[];
    return rows.map(mapTask);
  }

  getLatestResolvedEscalationForTask(taskId: string): EscalationItem | null {
    const r = this.db
      .prepare(
        "SELECT * FROM escalations WHERE task_id = ? AND level = 'resolved' ORDER BY updated_at DESC LIMIT 1",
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
    const resolveExec = () => {
      const execChoices = this.nextModelChoicesForGlobalSeat(execSeat.id);
      if (execSeat.modelMode === "custom" && execChoices.length > 0) {
        return {
          mode: "custom" as ModelMode,
          choices: execChoices,
          permissionMode: execSeat.permissionMode ?? null,
          poolStrategy: execSeat.poolStrategy ?? "priority_fallback",
          source: "exec_gm_custom" as const,
        };
      }
      return {
        mode: "auto" as ModelMode,
        choices: [] as ModelChoiceEntry[],
        permissionMode: execSeat.permissionMode ?? null,
        poolStrategy: "priority_fallback" as PoolStrategy,
        source: "exec_gm_auto" as const,
      };
    };

    if (scope === "executive" || !projectId) {
      return resolveExec();
    }

    const project = this.getProject(projectId);
    if (!project) return resolveExec();

    if (project.gmMode === "custom") {
      const pool: ModelChoiceEntry[] =
        project.gmModelPool && project.gmModelPool.length > 0
          ? [...project.gmModelPool]
          : project.gmProviderId
            ? [
                {
                  providerId: project.gmProviderId,
                  model: project.gmModel ?? "",
                  reasoningLevel: project.gmReasoningLevel ?? "high",
                  permissionMode: project.gmPermissionMode ?? execSeat.permissionMode ?? null,
                },
              ]
            : [];
      if (pool.length > 0) {
        return {
          mode: "custom",
          choices: pool,
          permissionMode: project.gmPermissionMode ?? execSeat.permissionMode ?? null,
          poolStrategy: project.gmPoolStrategy ?? "priority_fallback",
          source: "project_gm_custom",
        };
      }
      return {
        mode: "auto",
        choices: [],
        permissionMode: project.gmPermissionMode ?? execSeat.permissionMode ?? null,
        poolStrategy: "priority_fallback",
        source: "project_gm_auto",
      };
    }

    if (project.gmMode === "auto") {
      return {
        mode: "auto",
        choices: [],
        permissionMode: project.gmPermissionMode ?? execSeat.permissionMode ?? null,
        poolStrategy: "priority_fallback",
        source: "project_gm_auto",
      };
    }

    // project.gmMode === "inherit" -> use All Projects' GM default
    const allProj = this.getAllProjectsGmDefault();
    if (allProj.mode === "custom" && allProj.modelPool.length > 0) {
      return {
        mode: "custom",
        choices: [...allProj.modelPool],
        permissionMode: allProj.permissionMode ?? project.gmPermissionMode ?? execSeat.permissionMode ?? null,
        poolStrategy: allProj.poolStrategy,
        source: "all_projects_gm_custom",
      };
    }
    if (allProj.mode === "inherit_exec") {
      return resolveExec();
    }
    return {
      mode: "auto",
      choices: [],
      permissionMode: allProj.permissionMode ?? project.gmPermissionMode ?? execSeat.permissionMode ?? null,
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
      const key = String(r.model_key);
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
    const resets =
      input.resetsAtMs !== undefined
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
                usedPercent: wUsed,
                remainingPct: Math.max(0, 100 - wUsed),
                resetsAtMs: wReset,
                windowDurationMs:
                  typeof w.windowDurationMs === "number" && Number.isFinite(w.windowDurationMs)
                    ? w.windowDurationMs
                    : null,
                hoursLeft: wHours,
                daysLeft: wHours !== null ? Math.round((wHours / 24) * 10) / 10 : null,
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
   * Unblocks any provider_health rows whose cooldown `resets_at_ms` has already elapsed.
   */
  clearExpiredProviderBlocks(now = Date.now()): string[] {
    const expired = this.db
      .prepare(
        `SELECT provider_id FROM provider_health
         WHERE status = 'blocked'
           AND resets_at_ms IS NOT NULL
           AND resets_at_ms > 0
           AND resets_at_ms <= ?`,
      )
      .all(now) as Array<{ provider_id: string }>;
    if (expired.length === 0) return [];
    const stmt = this.db.prepare(
      `UPDATE provider_health
       SET status = 'allowed',
           pacing_regime = 'unknown',
           resets_at_ms = NULL,
           reason = 'Cooldown reset elapsed',
           updated_at = ?
       WHERE provider_id = ?`,
    );
    const ids: string[] = [];
    for (const row of expired) {
      const id = String(row.provider_id);
      stmt.run(now, id);
      ids.push(id);
    }
    return ids;
  }

  isProviderHealthy(providerId: string, now = Date.now()): boolean {
    const r = this.db
      .prepare("SELECT status, resets_at_ms, ready FROM provider_health WHERE provider_id = ? LIMIT 1")
      .get(providerId) as
      | { status: string; resets_at_ms: number | null; ready: number | null }
      | undefined;
    if (!r) return true;
    if (r.ready === 0) return false;
    if (r.status !== "blocked") return true;
    if (r.resets_at_ms !== null && r.resets_at_ms <= now) return true;
    return false;
  }

  addExecutiveBrief(input: {
    projectId?: string | null;
    summary: string;
    highlights: string[];
  }): ExecutiveBrief {
    const id = makeId("brief");
    const createdAt = Date.now();
    const summary = input.summary.slice(0, 1200);
    const highlights = input.highlights.slice(0, 8).map((h) => h.slice(0, 300));
    this.db
      .prepare(
        `INSERT INTO executive_briefs (id, project_id, summary, highlights_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, input.projectId ?? null, summary, JSON.stringify(highlights), createdAt);
    this.db.exec(`
      DELETE FROM executive_briefs WHERE id NOT IN (
        SELECT id FROM executive_briefs ORDER BY created_at DESC LIMIT 30
      )
    `);
    return { id, projectId: input.projectId ?? null, summary, highlights, createdAt };
  }

  listExecutiveBriefs(limit = 10): ExecutiveBrief[] {
    const rows = this.db
      .prepare("SELECT * FROM executive_briefs ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      summary: String(r.summary ?? ""),
      highlights: parseStrArray(r.highlights_json).slice(0, 8),
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  getLastWatchdogRunAt(): number | null {
    const row = this.db
      .prepare("SELECT value FROM board_meta WHERE key = 'last_watchdog_run_at' LIMIT 1")
      .get() as { value: string } | undefined;
    if (!row) return null;
    const n = Number(row.value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  getLiveDeskData(projectId?: string | null): {
    activeTasks: TaskItem[];
    seats: AgentSeat[];
    pipelines: PipelineTemplate[];
    projectNames: Map<string, string>;
    providerHealth: ProviderHealthEntry[];
    executiveBriefs: ExecutiveBrief[];
    lastWatchdogRunAt: number | null;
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
      providerHealth: this.listProviderHealth(),
      executiveBriefs: this.listExecutiveBriefs(10),
      lastWatchdogRunAt: this.getLastWatchdogRunAt(),
    };
  }

  setLastWatchdogRunAt(ts: number): void {
    this.setMeta("last_watchdog_run_at", String(Math.round(ts)));
  }

  deleteTask(id: string): void {
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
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
        input.title.slice(0, 240),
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
      mergeStatus: MergeQueueStatus | "none";
      tournamentState: TaskTournamentState | null;
    }>,
  ): SubtaskItem {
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
        (patch.title ?? current.title).slice(0, 240),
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
  }): EvidenceItem {
    const task = this.getTask(input.taskId);
    if (!task) throw new Error(`Task not found: ${input.taskId}`);
    const id = makeId("ev");
    const now = Date.now();
    const attachments = (input.attachments ?? []).slice(0, 16);
    const highlights = (input.highlights ?? [])
      .map((s) => redactSensitiveText(s.trim()).slice(0, 320))
      .filter(Boolean)
      .slice(0, 8);
    const caveats = (input.caveats ?? [])
      .map((s) => redactSensitiveText(s.trim()).slice(0, 320))
      .filter(Boolean)
      .slice(0, 6);
    this.db
      .prepare(
        `INSERT INTO evidence_items
          (id, task_id, subtask_id, author_seat_id, kind, summary, details, attachments_json, highlights_json, caveats_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.subtaskId ?? null,
        input.authorSeatId ?? null,
        input.kind ?? "report",
        redactSensitiveText(input.summary).slice(0, 500),
        redactSensitiveText(input.details ?? "").slice(0, 8000),
        JSON.stringify(attachments),
        JSON.stringify(highlights),
        JSON.stringify(caveats),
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
    const row = this.db
      .prepare("SELECT * FROM evidence_items WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const current = mapEvidence(row);
    const nextAttachments = patch.attachments
      ? patch.attachments.slice(0, 16)
      : current.attachments;
    const nextHighlights = patch.highlights
      ? patch.highlights.map((s) => s.trim().slice(0, 320)).filter(Boolean).slice(0, 8)
      : current.highlights;
    const nextCaveats = patch.caveats
      ? patch.caveats.map((s) => s.trim().slice(0, 320)).filter(Boolean).slice(0, 6)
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
      .prepare("SELECT * FROM evidence_items WHERE task_id = ? ORDER BY created_at DESC")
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
  }): DecisionCard {
    const id = makeId("dec");
    const now = Date.now();
    const choices = input.choices.slice(0, 8).map((c) => c.slice(0, 160));
    const recommended = (input.recommendedChoices ?? [])
      .map((c) => c.slice(0, 160))
      .slice(0, 8);
    const category = input.category ?? "requirements";
    const blocking = category === "design" ? false : (input.blocking ?? true);
    const designOptions = (input.designOptions ?? []).slice(0, 5);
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
      summary: `Captain's Call: ${input.prompt.slice(0, 140)}`,
    });
    this.registeredPathsVersion += 1;
    return mapDecision(
      this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>,
    );
  }

  answerDecision(
    id: string,
    answer: string,
    extra?: { selectedChoices?: string[]; manualAnswer?: string | null },
  ): DecisionCard {
    const row = this.db
      .prepare("SELECT * FROM decisions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`Decision not found: ${id}`);
    const now = Date.now();
    const selected = (extra?.selectedChoices ?? (answer ? [answer] : [])).slice(0, 8);
    const manual = extra?.manualAnswer?.trim() ? extra.manualAnswer.trim().slice(0, 1000) : null;
    const summary = (
      answer.trim() ||
      [...selected, ...(manual ? [`Manual: ${manual}`] : [])].join(" | ")
    ).slice(0, 600);
    this.db
      .prepare(
        `UPDATE decisions
         SET status = 'answered', answer = ?, selected_choices_json = ?, manual_answer = ?, answered_at = ?
         WHERE id = ?`,
      )
      .run(summary, JSON.stringify(selected), manual, now, id);
    const updated = mapDecision(
      this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as Record<string, unknown>,
    );
    this.logActivity({
      projectId: updated.projectId,
      taskId: updated.taskId,
      actorSeatId: null,
      kind: "decision_answered",
      summary: `Owner answered: ${summary.slice(0, 140)}`,
    });
    return updated;
  }

  deleteDecision(id: string): void {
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
        redactSensitiveText(input.obstacleSummary).slice(0, 600),
        redactSensitiveText(input.rawDetails ?? "").slice(0, 6000),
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
    openOnly?: boolean;
    limit?: number;
  }): EscalationItem[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts?.projectId) {
      clauses.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts?.openOnly) {
      clauses.push("level != 'resolved'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 80));
    const rows = this.db
      .prepare(`SELECT * FROM escalations ${where} ORDER BY updated_at DESC LIMIT ${limit}`)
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
      levelEnteredAt: number;
    }>,
  ): EscalationItem {
    const existing = this.getEscalation(id);
    if (!existing) throw new Error(`Escalation not found: ${id}`);
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE escalations
         SET worker_thread_id = ?, level = ?, obstacle_summary = ?, raw_details = ?,
             attempts_json = ?, l1_attempts = ?, l2_attempts = ?, plain_summary = ?,
             why_human_needed = ?, recommended_action = ?, choices_json = ?,
             research_status = ?, research_thread_id = ?, research_solutions_json = ?,
             resolution_summary = ?, resolved_by = ?, level_entered_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.workerThreadId !== undefined ? patch.workerThreadId : existing.workerThreadId,
        patch.level ?? existing.level,
        redactSensitiveText(patch.obstacleSummary ?? existing.obstacleSummary).slice(0, 600),
        redactSensitiveText(patch.rawDetails ?? existing.rawDetails).slice(0, 6000),
        JSON.stringify((patch.attempts ?? existing.attempts).slice(-20)),
        Math.max(0, Math.min(10, patch.l1Attempts ?? existing.l1Attempts)),
        Math.max(0, Math.min(10, patch.l2Attempts ?? existing.l2Attempts)),
        (patch.plainSummary ?? existing.plainSummary).slice(0, 600),
        (patch.whyHumanNeeded ?? existing.whyHumanNeeded).slice(0, 400),
        (patch.recommendedAction ?? existing.recommendedAction).slice(0, 300),
        JSON.stringify((patch.choices ?? existing.choices).slice(0, 6)),
        patch.researchStatus ?? existing.researchStatus,
        patch.researchThreadId !== undefined ? patch.researchThreadId : existing.researchThreadId,
        JSON.stringify((patch.researchSolutions ?? existing.researchSolutions).slice(0, 3)),
        (patch.resolutionSummary ?? existing.resolutionSummary).slice(0, 600),
        patch.resolvedBy ?? existing.resolvedBy,
        patch.levelEnteredAt ?? existing.levelEnteredAt,
        now,
        id,
      );
    return this.getEscalation(id)!;
  }

  updateDecisionUiSpec(id: string, uiSpec: InteractionUiSpec | null): void {
    this.db
      .prepare("UPDATE decisions SET ui_spec_json = ? WHERE id = ?")
      .run(uiSpec ? JSON.stringify(uiSpec) : null, id);
  }

  updateDecisionResponsePayload(
    id: string,
    payload: InteractionResponsePayload | null,
  ): void {
    this.db
      .prepare("UPDATE decisions SET response_payload_json = ? WHERE id = ?")
      .run(payload ? JSON.stringify(payload) : null, id);
  }

  updateEscalationUiSpec(id: string, uiSpec: InteractionUiSpec | null): void {
    this.db
      .prepare("UPDATE escalations SET ui_spec_json = ?, updated_at = ? WHERE id = ?")
      .run(uiSpec ? JSON.stringify(uiSpec) : null, Date.now(), id);
  }

  updateEscalationResponsePayload(
    id: string,
    payload: InteractionResponsePayload | null,
  ): void {
    this.db
      .prepare("UPDATE escalations SET response_payload_json = ?, updated_at = ? WHERE id = ?")
      .run(payload ? JSON.stringify(payload) : null, Date.now(), id);
  }

  getSmartHarnessStats(
    providerHealthList?: readonly ProviderHealthEntry[],
  ): SmartHarnessStats {
    const since24h = Date.now() - 86_400_000;
    const rows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS cnt
         FROM activity_log
         WHERE kind IN (
           'smart_harness_conserve',
           'smart_harness_redeem',
           'provider_account_rotated',
           'provider_account_switched_manual',
           'safety_refusal_uncensored_fallback',
           'smart_harness_effort_downgraded',
           'smart_harness_surplus_upgraded'
         )
         GROUP BY kind`,
      )
      .all() as Array<{ kind: string; cnt: number }>;
    const countMap = new Map<string, number>();
    for (const r of rows) countMap.set(String(r.kind), Number(r.cnt ?? 0));

    const recentRotRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM activity_log
         WHERE kind = 'provider_account_rotated' AND created_at >= ?`,
      )
      .get(since24h) as { cnt?: number } | undefined;

    const ctrlSynced = this.getUnifiedModelControllerState().cloudroomConfigSynced;
    const providers = (providerHealthList ?? this.listProviderHealth()).filter(
      (p) => p.ready !== false && (!ctrlSynced || p.enabledInCloudroom !== false),
    );
    const healthyProviders = providers.filter((p) => p.status !== "blocked").length;
    const conserveDowngrades =
      (countMap.get("smart_harness_conserve") ?? 0) +
      (countMap.get("smart_harness_effort_downgraded") ?? 0);
    const redeemUpgrades =
      (countMap.get("smart_harness_redeem") ?? 0) +
      (countMap.get("smart_harness_surplus_upgraded") ?? 0);
    const accountRotations = countMap.get("provider_account_rotated") ?? 0;
    const uncensoredFallbacks = countMap.get("safety_refusal_uncensored_fallback") ?? 0;
    // Honest conservative estimate strictly scaled from recorded conserve events (0 when none).
    const estimatedTokensSaved = conserveDowngrades * 4500;

    return {
      conserveDowngrades,
      redeemUpgrades,
      accountRotations,
      uncensoredFallbacks,
      estimatedTokensSaved,
      activeAccountSwitches24h: Number(recentRotRow?.cnt ?? 0),
      healthyProviders,
      totalProviders: providers.length,
    };
  }

  appendEscalationAttempt(
    id: string,
    attempt: Omit<EscalationAttempt, "createdAt"> & { createdAt?: number },
  ): EscalationItem {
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

  deleteEscalation(id: string): void {
    this.db.prepare("DELETE FROM escalations WHERE id = ?").run(id);
  }

  recordOwnerDirective(input: {
    projectId?: string | null;
    taskId?: string | null;
    sourceKind: string;
    sourceId?: string | null;
    actionKind: OwnerDirectiveActionKind;
    summary: string;
    details?: string;
    supersedesPrior?: boolean;
    createdAt?: number;
  }): OwnerDirective {
    const id = makeId("odir");
    const createdAt = input.createdAt ?? Date.now();
    const projectId = input.projectId ? input.projectId.slice(0, 160) : null;
    const taskId = input.taskId ? input.taskId.slice(0, 120) : null;
    const sourceKind = input.sourceKind.trim().slice(0, 60) || "ui";
    const sourceId = input.sourceId ? input.sourceId.slice(0, 160) : null;
    const summary = redactSensitiveText(input.summary).replace(/\s+/g, " ").trim().slice(0, 300);
    const details = redactSensitiveText(input.details ?? "").trim().slice(0, 1200);
    const supersedesPrior = input.supersedesPrior !== false;
    this.db
      .prepare(
        `INSERT INTO owner_directives
          (id, project_id, task_id, source_kind, source_id, action_kind, summary, details, supersedes_prior, undone, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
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

  markOwnerDirectiveUndone(sourceKind: string, sourceId: string): number {
    const res = this.db
      .prepare(
        "UPDATE owner_directives SET undone = 1 WHERE source_kind = ? AND source_id = ? AND undone = 0",
      )
      .run(sourceKind, sourceId);
    return Number(res.changes ?? 0);
  }

  listOwnerDirectives(opts?: {
    projectId?: string | null;
    taskId?: string | null;
    limit?: number;
    includeUndone?: boolean;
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
      where.push("project_id = ?");
      params.push(opts.projectId);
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
    }));
  }

  getLatestActiveOwnerDirectiveForTask(
    taskId: string,
    projectId?: string | null,
  ): OwnerDirective | null {
    const row = (
      projectId
        ? this.db
            .prepare(
              `SELECT * FROM owner_directives
               WHERE undone = 0
                 AND (task_id = ? OR (task_id IS NULL AND project_id = ? AND action_kind IN ('pause_project', 'resume_project')))
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(taskId, projectId)
        : this.db
            .prepare(
              `SELECT * FROM owner_directives
               WHERE undone = 0 AND task_id = ?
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
    const now = Date.now();
    const trait = input.trait.trim().toLowerCase().slice(0, 80);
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

  pruneWeakTastePreferences(projectId?: string | null): number {
    const info = projectId
      ? this.db
          .prepare("DELETE FROM taste_preferences WHERE weight <= 0 AND project_id = ?")
          .run(projectId)
      : this.db.prepare("DELETE FROM taste_preferences WHERE weight <= 0").run();
    return Number(info.changes ?? 0);
  }

  copyProjectModelConfig(fromProjectId: string, toProjectId: string): void {
    if (fromProjectId === toProjectId) return;
    const src = this.getProject(fromProjectId);
    if (!src) throw new Error(`Source project not found: ${fromProjectId}`);
    this.ensureProjectPlaceholder(toProjectId, toProjectId);
    const overrides = this.listProjectSeatOverrides(fromProjectId);
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE project_profiles
           SET gm_mode = ?, gm_provider_id = ?, gm_model = ?, gm_reasoning_level = ?, gm_permission_mode = ?,
               gm_model_pool_json = ?, gm_pool_strategy = ?, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(
          src.gmMode,
          src.gmProviderId,
          src.gmModel,
          src.gmReasoningLevel,
          src.gmPermissionMode,
          JSON.stringify(src.gmModelPool ?? []),
          src.gmPoolStrategy ?? "priority_fallback",
          now,
          toProjectId,
        );
      this.db
        .prepare("DELETE FROM project_seat_overrides WHERE project_id = ?")
        .run(toProjectId);
      const insert = this.db.prepare(
        `INSERT INTO project_seat_overrides
          (project_id, seat_id, model_mode, model_pool_json, pool_strategy, permission_mode, pool_cursor, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      );
      for (const ov of overrides) {
        insert.run(
          toProjectId,
          ov.seatId,
          ov.modelMode,
          JSON.stringify(ov.modelPool.slice(0, 8)),
          ov.poolStrategy,
          ov.permissionMode,
          now,
        );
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
    const clean = trait.trim().toLowerCase().slice(0, 80);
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
      const note = manualAnswer.trim().slice(0, 80);
      this.bumpTasteWeight(card.projectId, note, 3, card.category, `Manual answer on ${card.id}`);
    }
  }

  logActivity(entry: Omit<ActivityEntry, "id" | "createdAt">): ActivityEntry {
    const id = makeId("act");
    const now = Date.now();
    const safeSummary = redactSensitiveText(entry.summary).slice(0, 600);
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
      this.db.exec(`
        DELETE FROM activity_log WHERE id NOT IN (
          SELECT id FROM activity_log ORDER BY created_at DESC LIMIT 500
        )
      `);
    }
    return { id, ...entry, summary: safeSummary, createdAt: now };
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

  getRegisteredMediaAndEvidencePaths(): string[] {
    return this.getRegisteredMediaAndEvidencePathsSplit().allPaths;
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

  getSnapshot(opts?: { lite?: boolean }): BoardSnapshot {
    const projects = (
      this.db
        .prepare("SELECT * FROM project_profiles ORDER BY name COLLATE NOCASE ASC")
        .all() as Record<string, unknown>[]
    ).map(mapProject);
    const milestones = (
      this.db
        .prepare("SELECT * FROM milestones ORDER BY order_index ASC, created_at ASC")
        .all() as Record<string, unknown>[]
    ).map(mapMilestone);
    const seats = (
      this.db
        .prepare("SELECT * FROM agent_seats ORDER BY is_gm DESC, created_at ASC")
        .all() as Record<string, unknown>[]
    ).map(mapSeat);
    const seatThreads = this.listAgentSeatThreads();
    const agentMessages = this.listAgentMessages({ limit: 60 });
    const projectSeatOverrides = this.listProjectSeatOverrides();
    const pipelines = (
      this.db
        .prepare("SELECT * FROM pipeline_templates ORDER BY id ASC")
        .all() as Record<string, unknown>[]
    ).map(mapPipeline);
    const allDeps = this.listAllTaskDependencies();
    const tasks = (
      this.db
        .prepare("SELECT * FROM tasks ORDER BY priority ASC, updated_at DESC")
        .all() as Record<string, unknown>[]
    ).map((r) => {
      const t = mapTask(r);
      t.dependsOn = allDeps.get(t.id) ?? [];
      return t;
    });
    const subtasks = (
      this.db
        .prepare("SELECT * FROM subtasks ORDER BY order_index ASC, created_at ASC")
        .all() as Record<string, unknown>[]
    ).map(mapSubtask);
    const rawEvidence = (
      opts?.lite
        ? (this.db
            .prepare(
              `SELECT id, task_id, subtask_id, author_seat_id, kind, summary,
                CASE WHEN length(details) > 240 THEN substr(details, 1, 237) || '...' ELSE details END AS details,
                attachments_json, highlights_json, caveats_json, created_at
               FROM evidence_items ORDER BY created_at DESC LIMIT 400`,
            )
            .all() as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM evidence_items ORDER BY created_at DESC LIMIT 400")
            .all() as Record<string, unknown>[])
    ).map(mapEvidence);
    const evidence = rawEvidence;
    const decisions = (
      this.db
        .prepare("SELECT * FROM decisions ORDER BY created_at DESC LIMIT 200")
        .all() as Record<string, unknown>[]
    ).map(mapDecision);
    const projectReferenceImages = this.listProjectReferenceImages().map((ref) =>
      opts?.lite && ref.noteText && ref.noteText.length > 240
        ? { ...ref, noteText: `${ref.noteText.slice(0, 237)}...` }
        : ref,
    );
    const projectMemories = this.listProjectMemories();
    const mergeQueue = this.listMergeQueue();
    const projectLessons = this.listProjectLessons();
    const takeoverSessions = this.listTakeoverSessions(null, true);
    const modelStats = this.listModelOutcomeStats();
    const tasteProfile = this.listTastePreferences();
    const providerHealth = this.listProviderHealth();
    const executiveBriefs = this.listExecutiveBriefs(10);
    const escalations = this.listEscalations({ limit: 80 }).map((esc) =>
      opts?.lite && esc.rawDetails.length > 300
        ? { ...esc, rawDetails: `${esc.rawDetails.slice(0, 297)}...` }
        : esc,
    );
    const lastWatchdogRunAt = this.getLastWatchdogRunAt();
    const activity = (
      this.db
        .prepare("SELECT * FROM activity_log ORDER BY created_at DESC LIMIT 80")
        .all() as Record<string, unknown>[]
    ).map(mapActivity);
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
    for (const p of projects) bumpActivity(p.projectId, p.updatedAt);
    for (const t of tasks) bumpActivity(t.projectId, t.updatedAt);
    for (const a of activity) bumpActivity(a.projectId, a.createdAt);
    for (const e of escalations) bumpActivity(e.projectId, e.updatedAt);
    for (const d of decisions) bumpActivity(d.projectId, d.createdAt);
    for (const tk of takeoverSessions) bumpActivity(tk.projectId, tk.updatedAt);
    const projectsWithActivity = projects.map((p) => ({
      ...p,
      lastActivityAt: activityTsMap.get(p.projectId) ?? p.updatedAt,
    }));

    const gmThreadId = this.getGmThreadId();
    const executiveOpsThreadId = this.getExecutiveOpsThreadId();
    const executiveCustomFollowUps = this.getExecutiveCustomFollowUps();
    const gmToolsUpgradePending =
      this.expectedGmToolsFingerprint !== null &&
      gmThreadId !== null &&
      this.getGmThreadToolsFingerprint() !== this.expectedGmToolsFingerprint;

    const now = Date.now();
    const updatedAt =
      now > this.lastSnapshotUpdatedAt ? now : this.lastSnapshotUpdatedAt + 1;
    this.lastSnapshotUpdatedAt = updatedAt;

    return {
      schemaVersion: 2,
      locale: this.getLocale(),
      gmThreadId,
      executiveOpsThreadId,
      executiveCustomFollowUps,
      gmToolsUpgradePending,
      focusedProjectId: this.getFocusedProjectId(),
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
      phonePushSettings: this.getPhonePushSettings(),
      overnightMission: this.getOvernightMission(),
      morningHandover: this.getMorningHandover(),
      costSummary: this.getCostSummary(null),
      costSummaryByProject: this.getCostSummaryByProject(),
      orchestrationScorecard,
      tasteProfile,
      providerHealth,
      smartHarnessPolicy: this.getSmartHarnessPolicy(),
      smartHarnessStats: this.getSmartHarnessStats(providerHealth),
      unifiedModelController: this.getUnifiedModelControllerState(),
      allProjectsGmDefault: this.getAllProjectsGmDefault(),
      providerTelemetryUpdatedAt: this.getProviderTelemetryUpdatedAt(),
      executiveBriefs,
      escalations,
      lastWatchdogRunAt,
      activity,
      updatedAt,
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

  updateTakeoverSession(
    id: string,
    patch: Partial<{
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
    const existing = this.getTakeoverSession(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE takeover_sessions
         SET kind = ?, status = ?, summary = ?, instructions_ar = ?, instructions_en = ?,
             target_url = ?, browser_tab_id = ?, desktop_app_name = ?, terminal_id = ?,
             interaction_id = ?, owner_note = ?, resolved_at = ?, updated_at = ?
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
        now,
        id,
      );
    return this.getTakeoverSession(id);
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

  setOvernightMission(state: OvernightMissionState | null): void {
    if (!state) {
      this.setMeta("overnight_mission_state", "");
      return;
    }
    this.setMeta("overnight_mission_state", JSON.stringify(state));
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
    this.setMeta("morning_handover_report", JSON.stringify(report));
  }

  setPhonePushSettings(patch: Partial<PhonePushSettings>): PhonePushSettings {
    const next: PhonePushSettings = {
      ...this.getPhonePushSettings(),
      ...patch,
    };
    this.setMeta("phone_push_settings", JSON.stringify(next));
    return next;
  }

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
    estimatedCredits?: number;
    updatedAt?: number;
  }): void {
    const total = Math.max(0, Math.round(input.totalTokens));
    if (total <= 0) return;
    const now = input.updatedAt ?? Date.now();
    const dateUtc = new Date(now).toISOString().slice(0, 10);
    const modelKey = (input.modelKey || "auto").slice(0, 160);
    const outTok = Math.max(0, Math.round(input.outputTokens ?? 0));
    const estCredits =
      input.estimatedCredits !== undefined && Number.isFinite(input.estimatedCredits)
        ? Math.max(0, input.estimatedCredits)
        : Number((((total - outTok) + outTok * 2.5) / 100_000).toFixed(4));
    const existing = this.db
      .prepare("SELECT id, total_tokens, estimated_credits FROM task_cost_ledger WHERE thread_id = ?")
      .get(input.threadId) as
      | { id: string; total_tokens: number; estimated_credits: number }
      | undefined;
    let deltaTokens = total;
    let deltaCredits = estCredits;
    if (existing) {
      if (total < existing.total_tokens) return;
      deltaTokens = Math.max(0, total - existing.total_tokens);
      deltaCredits = Math.max(0, Number((estCredits - existing.estimated_credits).toFixed(4)));
      this.db
        .prepare(
          `UPDATE task_cost_ledger
           SET model_key = ?, input_tokens = ?, output_tokens = ?, reasoning_tokens = ?,
               cached_tokens = ?, total_tokens = ?, estimated_credits = ?, updated_at = ?
           WHERE thread_id = ?`,
        )
        .run(
          modelKey,
          Math.max(0, Math.round(input.inputTokens ?? 0)),
          outTok,
          Math.max(0, Math.round(input.reasoningTokens ?? 0)),
          Math.max(0, Math.round(input.cachedTokens ?? 0)),
          total,
          estCredits,
          now,
          input.threadId,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO task_cost_ledger (
            id, project_id, task_id, thread_id, model_key,
            input_tokens, output_tokens, reasoning_tokens, cached_tokens,
            total_tokens, estimated_credits, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          makeId("cst"),
          input.projectId,
          input.taskId ?? null,
          input.threadId,
          modelKey,
          Math.max(0, Math.round(input.inputTokens ?? 0)),
          outTok,
          Math.max(0, Math.round(input.reasoningTokens ?? 0)),
          Math.max(0, Math.round(input.cachedTokens ?? 0)),
          total,
          estCredits,
          now,
        );
    }

    if (deltaTokens > 0 || deltaCredits > 0) {
      this.db
        .prepare(
          `INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, estimated_credits, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(date_utc, project_id, model_key) DO UPDATE SET
             delta_tokens = delta_tokens + excluded.delta_tokens,
             estimated_credits = estimated_credits + excluded.estimated_credits,
             updated_at = excluded.updated_at`,
        )
        .run(dateUtc, input.projectId, modelKey, deltaTokens, deltaCredits, now);
    }
  }

  getTotalChanges(): number {
    const row = this.db.prepare("SELECT total_changes() AS c").get() as
      | { c?: number }
      | undefined;
    return Number(row?.c ?? 0);
  }

  getCostSummaryByProject(now = Date.now()): Record<string, CostSummary> {
    const dateUtc = new Date(now).toISOString().slice(0, 10);
    const totalsRows = this.db
      .prepare(
        `SELECT project_id,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(estimated_credits), 0) AS est_credits
         FROM task_cost_ledger
         GROUP BY project_id`,
      )
      .all() as Array<{ project_id: string; total_tokens: number; est_credits: number }>;
    if (totalsRows.length === 0) return {};

    const todayRows = this.db
      .prepare(
        `SELECT project_id, COALESCE(SUM(delta_tokens), 0) AS today_tokens
         FROM task_cost_daily
         WHERE date_utc = ?
         GROUP BY project_id`,
      )
      .all(dateUtc) as Array<{ project_id: string; today_tokens: number }>;
    const todayMap = new Map<string, number>();
    for (const r of todayRows) {
      todayMap.set(String(r.project_id), Math.max(0, Math.round(Number(r.today_tokens ?? 0))));
    }

    const modelRows = this.db
      .prepare(
        `SELECT project_id, model_key,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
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
      const todayTokens = todayMap.get(pid) ?? 0;
      map[pid] = {
        todayTokens,
        totalTokens: Math.max(0, Math.round(Number(r.total_tokens ?? 0))),
        estimatedCredits: Number(Number(r.est_credits ?? 0).toFixed(3)),
        dailyLimit,
        budgetUsedPct:
          dailyLimit && dailyLimit > 0
            ? Math.min(999, Math.round((todayTokens / dailyLimit) * 100))
            : null,
        byModel: modelMap.get(pid) ?? [],
      };
    }
    return map;
  }

  getCostSummary(projectId?: string | null, now = Date.now()): CostSummary {
    const dateUtc = new Date(now).toISOString().slice(0, 10);
    const where = projectId ? " WHERE project_id = ?" : "";
    const args = projectId ? [projectId] : [];
    const totals = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(estimated_credits), 0) AS est_credits
         FROM task_cost_ledger${where}`,
      )
      .get(...args) as {
      total_tokens: number;
      est_credits: number;
    };
    const todayRow = this.db
      .prepare(
        projectId
          ? `SELECT COALESCE(SUM(delta_tokens), 0) AS today_tokens FROM task_cost_daily WHERE date_utc = ? AND project_id = ?`
          : `SELECT COALESCE(SUM(delta_tokens), 0) AS today_tokens FROM task_cost_daily WHERE date_utc = ?`,
      )
      .get(...(projectId ? [dateUtc, projectId] : [dateUtc])) as { today_tokens: number };
    const byModel = (
      this.db
        .prepare(
          `SELECT model_key, COALESCE(SUM(total_tokens), 0) AS total_tokens, COALESCE(SUM(estimated_credits), 0) AS est_credits
           FROM task_cost_ledger${where}
           GROUP BY model_key
           ORDER BY total_tokens DESC
           LIMIT 8`,
        )
        .all(...args) as Array<{
        model_key: string;
        total_tokens: number;
        est_credits: number;
      }>
    ).map((r): CostByModelEntry => ({
      modelKey: String(r.model_key || "auto"),
      totalTokens: Math.max(0, Math.round(Number(r.total_tokens ?? 0))),
      estimatedCredits: Number(Number(r.est_credits ?? 0).toFixed(3)),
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
      totalTokens: Math.max(0, Math.round(Number(totals.total_tokens ?? 0))),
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
    const id = makeId("amsg");
    const now = Date.now();
    const safeBody = redactSensitiveText(input.body.trim()).slice(0, 1600);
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
    const allDeps = this.listAllTaskDependencies();
    const projectTasks = (
      this.db
        .prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY priority ASC, created_at ASC")
        .all(projectId) as Record<string, unknown>[]
    ).map((r) => {
      const t = mapTask(r);
      t.dependsOn = allDeps.get(t.id) ?? [];
      return t;
    });
    const taskById = new Map(projectTasks.map((t) => [t.id, t]));
    const activeDoing = projectTasks.filter(
      (t) => t.stage === "doing" && t.ownerKind === "agent",
    );
    const ready = projectTasks.filter((t) => {
      if (t.stage !== "backlog" || t.ownerKind !== "agent") return false;
      if (getUnmetDependencies(t, taskById).length > 0) return false;
      const paths = t.ownedPaths ?? [];
      if (paths.length > 0) {
        const collides = activeDoing.some(
          (a) => !a.environmentId && doOwnedPathsOverlap(paths, a.ownedPaths ?? []),
        );
        if (collides) return false;
      }
      return true;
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
    const actRes = this.db
      .prepare(
        `DELETE FROM activity_log WHERE id NOT IN (
          SELECT id FROM activity_log ORDER BY created_at DESC LIMIT 500
        )`,
      )
      .run();
    const escRes = this.db
      .prepare(
        `DELETE FROM escalations WHERE level = 'resolved' AND id NOT IN (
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
  const parseStringArray = (raw: unknown): string[] => {
    try {
      const arr = JSON.parse(String(raw ?? "[]"));
      return Array.isArray(arr) ? arr.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  };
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
    achievedWork: parseStringArray(r.achieved_work_json),
    architectureNotes: parseStringArray(r.architecture_notes_json),
    userPreferences: parseStringArray(r.user_preferences_json),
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
  };
}

function mapProject(r: Record<string, unknown>): ProjectProfile {
  return {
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
        const parsed = JSON.parse(String(r.gm_model_pool_json));
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
          .map((e) => ({
            providerId: String(e.providerId ?? "").trim(),
            model: String(e.model ?? "").trim(),
            reasoningLevel: String(e.reasoningLevel ?? "high").trim() || "high",
            permissionMode:
              typeof e.permissionMode === "string" && e.permissionMode.trim()
                ? e.permissionMode.trim()
                : null,
          }))
          .filter((e) => e.providerId && e.model)
          .slice(0, 8);
      } catch {
        return [];
      }
    })(),
    gmPoolStrategy: r.gm_pool_strategy === "round_robin" ? "round_robin" : "priority_fallback",
    gmThreadId: r.gm_thread_id ? String(r.gm_thread_id) : null,
    autopilotEnabled: r.autopilot_enabled === undefined ? true : Number(r.autopilot_enabled) !== 0,
    useSwarmByDefault: r.use_swarm_by_default === undefined ? true : Number(r.use_swarm_by_default) !== 0,
    designAutopilot: r.design_autopilot === undefined ? true : Number(r.design_autopilot) !== 0,
    hasDesignReference: r.has_design_reference === undefined ? false : Number(r.has_design_reference) !== 0,
    intakeStatus: (r.intake_status as IntakeStatus) ?? "idle",
    autonomyMode: (r.autonomy_mode as AutonomyMode) ?? "supervised",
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
    capabilityPolicy: (() => {
      const mode = (r.autonomy_mode as AutonomyMode) ?? "supervised";
      const defaults = defaultCapabilityPolicyForMode(mode);
      const parsed = parseJsonObject<Partial<ExecutionCapabilityPolicy>>(
        r.capability_policy_json,
      );
      if (!parsed) return defaults;
      const rawPerm = parsed.defaultPermissionMode;
      const perm =
        rawPerm === "inherit" ||
        rawPerm === "accept-edits" ||
        rawPerm === "auto" ||
        rawPerm === "full"
          ? rawPerm
          : defaults.defaultPermissionMode;
      return {
        defaultPermissionMode: perm,
        allowBrowserAutomation: parsed.allowBrowserAutomation ?? defaults.allowBrowserAutomation,
        allowMcpConnectors: parsed.allowMcpConnectors ?? defaults.allowMcpConnectors,
        allowComputerUse: parsed.allowComputerUse ?? defaults.allowComputerUse,
        allowPersistentTerminals: parsed.allowPersistentTerminals ?? defaults.allowPersistentTerminals,
        allowExternalPluginsCli: parsed.allowExternalPluginsCli ?? defaults.allowExternalPluginsCli,
        allowLiveTakeover: parsed.allowLiveTakeover ?? defaults.allowLiveTakeover,
        autoUnhideOnTakeover: parsed.autoUnhideOnTakeover ?? defaults.autoUnhideOnTakeover,
        allowLocalModelFallback:
          parsed.allowLocalModelFallback ?? defaults.allowLocalModelFallback ?? true,
        autoApproveSafeInteractions:
          parsed.autoApproveSafeInteractions ?? defaults.autoApproveSafeInteractions,
        autoAnswerRoutineQuestions:
          parsed.autoAnswerRoutineQuestions ?? defaults.autoAnswerRoutineQuestions,
        autoContinuePrematureIdle:
          parsed.autoContinuePrematureIdle ?? defaults.autoContinuePrematureIdle,
        neverEscalateCodeBugsToHuman:
          parsed.neverEscalateCodeBugsToHuman ?? defaults.neverEscalateCodeBugsToHuman,
        allowStagingDeploys:
          parsed.allowStagingDeploys ?? defaults.allowStagingDeploys,
      };
    })(),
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
      r.approval_source === "gm_executive" ||
      r.approval_source === "owner"
        ? r.approval_source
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
    mergeStatus: parseMergeStatus(r.merge_status),
    tournamentState: parseJsonObject<TaskTournamentState>(r.tournament_state_json),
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
    caveats: parseStrArray(r.caveats_json).slice(0, 6),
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
    uiSpec: parseNullableJson<InteractionUiSpec>(r.ui_spec_json),
    responsePayload: parseNullableJson<InteractionResponsePayload>(r.response_payload_json),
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
    uiSpec: parseNullableJson<InteractionUiSpec>(r.ui_spec_json),
    responsePayload: parseNullableJson<InteractionResponsePayload>(r.response_payload_json),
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
  const s = String(raw ?? "none");
  if (
    s === "queued" ||
    s === "verifying" ||
    s === "merging" ||
    s === "conflict" ||
    s === "resolving_conflict" ||
    s === "merged" ||
    s === "failed"
  ) {
    return s;
  }
  return "none";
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
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    resolvedAt:
      r.resolved_at !== null && r.resolved_at !== undefined
        ? Number(r.resolved_at)
        : null,
  };
}
