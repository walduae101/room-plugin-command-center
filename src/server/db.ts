import type Database from "better-sqlite3";
import {
  DEFAULT_AGENT_SEATS,
  DEFAULT_MAX_CONCURRENT_SWARMS,
  DEFAULT_PIPELINE_TEMPLATES,
  MAX_ACTIVE_PROJECT_SEATS,
  clampPct,
  classifyTaskRisk,
  makeId,
  type ActivityEntry,
  type AgentSeat,
  type ApprovalSource,
  type AutoApproveRiskCap,
  type AutonomyMode,
  type BlockedKind,
  type BoardLocale,
  type BoardSnapshot,
  type CriticVerdict,
  type DecisionCard,
  type DecisionCategory,
  type DesignOption,
  type EscalationAttempt,
  type EscalationItem,
  type EscalationLevel,
  type EscalationResolver,
  type EvidenceAttachment,
  type EvidenceItem,
  type EvidenceKind,
  type ExecutiveBrief,
  type HumanOnlyReason,
  type IntakeStatus,
  type MilestoneItem,
  type MilestoneStatus,
  type ModelChoiceEntry,
  type ModelMode,
  type OwnerKind,
  type PipelineTemplate,
  type PoolStrategy,
  type ProjectProfile,
  type ProjectReferenceImage,
  type ProjectSeatMode,
  type ProjectSeatOverride,
  type ProjectStatus,
  type ProviderHealthEntry,
  type ProviderHealthStatus,
  type PublishedSiteInfo,
  type ResearchSolution,
  type ResearchStatus,
  type ReviewLane,
  type RiskLevel,
  type SeatHirer,
  type SeatLifecycleStatus,
  type SeatScope,
  type SelectionMode,
  type SubtaskItem,
  type SubtaskStatus,
  type TaskItem,
  type TaskStage,
  type TastePreference,
  type ThreadVisibility,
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

  constructor(database: Database.Database) {
    this.db = database;
    this.init();
  }

  private init(): void {
    this.db.pragma("foreign_keys = ON");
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
    `);

    // Non-destructive v2.1 column upgrades for existing data.db files
    this.ensureColumn("project_profiles", "gm_mode", "TEXT NOT NULL DEFAULT 'auto'");
    this.ensureColumn("project_profiles", "gm_provider_id", "TEXT");
    this.ensureColumn("project_profiles", "gm_model", "TEXT");
    this.ensureColumn("project_profiles", "gm_reasoning_level", "TEXT");
    this.ensureColumn("project_profiles", "gm_permission_mode", "TEXT");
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
    `);

    this.ensureColumn("project_reference_images", "kind", "TEXT NOT NULL DEFAULT 'image'");
    this.ensureColumn("project_reference_images", "url", "TEXT");
    this.ensureColumn("project_reference_images", "note_text", "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn("project_reference_images", "file_size", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("project_reference_images", "original_filename", "TEXT NOT NULL DEFAULT ''");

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
          (project_id, name, kind, git_remote_url, ultimate_goal, status, default_pipeline_template_id, auto_advance_pipeline, updated_at)
         VALUES (?, ?, 'standard', NULL, '', 'active', 'pipe_standard', 1, ?)`,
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
        (project_id, name, kind, git_remote_url, source_path, ultimate_goal, status, default_pipeline_template_id, auto_advance_pipeline, hidden, updated_at)
      VALUES (?, ?, ?, ?, ?, '', 'active', 'pipe_standard', 1, 0, ?)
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
    gmMode?: ModelMode;
    gmProviderId?: string | null;
    gmModel?: string | null;
    gmReasoningLevel?: string | null;
    gmPermissionMode?: string | null;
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
    hidden?: boolean;
  }): ProjectProfile {
    this.ensureProjectPlaceholder(input.projectId, input.name ?? input.projectId);
    const existing = this.getProject(input.projectId)!;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE project_profiles
         SET name = ?, git_remote_url = ?, source_path = ?,
             ultimate_goal = ?, status = ?, default_pipeline_template_id = ?, auto_advance_pipeline = ?,
             gm_mode = ?, gm_provider_id = ?, gm_model = ?, gm_reasoning_level = ?, gm_permission_mode = ?,
             gm_thread_id = ?, autopilot_enabled = ?, use_swarm_by_default = ?, design_autopilot = ?,
             has_design_reference = ?, intake_status = ?,
             autonomy_mode = ?, auto_approve_max_risk = ?, max_concurrent_swarms = ?,
             max_auto_revisions = ?, paused_by_owner = ?, auto_publish_site_on_milestone = ?,
             project_gm_ops_thread_id = ?, auto_research_before_human = ?, hidden = ?,
             updated_at = ?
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
        input.gmMode ?? existing.gmMode,
        input.gmProviderId !== undefined ? input.gmProviderId : existing.gmProviderId,
        input.gmModel !== undefined ? input.gmModel : existing.gmModel,
        input.gmReasoningLevel !== undefined ? input.gmReasoningLevel : existing.gmReasoningLevel,
        input.gmPermissionMode !== undefined ? input.gmPermissionMode : existing.gmPermissionMode,
        input.gmThreadId !== undefined ? input.gmThreadId : existing.gmThreadId,
        (input.autopilotEnabled ?? existing.autopilotEnabled) ? 1 : 0,
        (input.useSwarmByDefault ?? existing.useSwarmByDefault) ? 1 : 0,
        (input.designAutopilot ?? existing.designAutopilot) ? 1 : 0,
        (input.hasDesignReference ?? existing.hasDesignReference) ? 1 : 0,
        input.intakeStatus ?? existing.intakeStatus,
        input.autonomyMode ?? existing.autonomyMode,
        input.autoApproveMaxRisk ?? existing.autoApproveMaxRisk,
        Math.max(1, Math.min(4, Math.round(input.maxConcurrentSwarms ?? existing.maxConcurrentSwarms))),
        Math.max(0, Math.min(3, Math.round(input.maxAutoRevisions ?? existing.maxAutoRevisions))),
        (input.pausedByOwner ?? existing.pausedByOwner) ? 1 : 0,
        (input.autoPublishSiteOnMilestone ?? existing.autoPublishSiteOnMilestone) ? 1 : 0,
        input.projectGmOpsThreadId !== undefined
          ? input.projectGmOpsThreadId
          : existing.projectGmOpsThreadId,
        (input.autoResearchBeforeHuman ?? existing.autoResearchBeforeHuman) ? 1 : 0,
        (input.hidden ?? existing.hidden ?? false) ? 1 : 0,
        now,
        input.projectId,
      );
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
    return { deletedRefs };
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
          .prepare("UPDATE taste_preferences SET project_id = ? WHERE project_id = ?")
          .run(input.targetProjectId, sourceId);
        this.db
          .prepare("UPDATE executive_briefs SET project_id = ? WHERE project_id = ?")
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

        if (input.mergeGoals && src.ultimateGoal.trim()) {
          mergedGoalParts.push(`[${src.name}]\n${src.ultimateGoal.trim()}`);
        }

        if (input.hideSources) {
          this.db
            .prepare(
              "UPDATE project_profiles SET hidden = 1, paused_by_owner = 1, updated_at = ? WHERE project_id = ?",
            )
            .run(now, sourceId);
        }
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
    const match = existingSeats.find(
      (s) =>
        s.name.trim().toLowerCase() === cleanName.toLowerCase() ||
        s.role.trim().toLowerCase() === cleanRole.toLowerCase(),
    );
    if (match) {
      if (match.lifecycleStatus === "retired") {
        if (this.countActiveProjectSeats(input.projectId) >= MAX_ACTIVE_PROJECT_SEATS) {
          throw new Error("PROJECT_SEAT_CAP_REACHED");
        }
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

    if (baseOverride && baseOverride.modelMode === "custom") {
      inheritedMode = "custom";
      inheritedPool = baseOverride.modelPool.map((m) => ({ ...m }));
      inheritedStrategy = baseOverride.poolStrategy;
      inheritedPerm = baseOverride.permissionMode ?? baseSeat?.permissionMode ?? null;
    } else if (baseOverride && baseOverride.modelMode === "auto") {
      inheritedMode = "auto";
      inheritedPool = [];
      inheritedPerm = baseOverride.permissionMode ?? baseSeat?.permissionMode ?? null;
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
        const lastAt = Number(taskStats?.last_updated ?? seat.updatedAt);
        if (now - lastAt >= afterDoneGraceMs) {
          eligible.push(seat);
        }
      } else if (now - seat.createdAt >= unassignedGraceMs) {
        eligible.push(seat);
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
    this.db
      .prepare(
        `INSERT INTO tasks
          (id, project_id, milestone_id, title, target_outcome, description, assigned_seat_id, owner_kind, stage, priority, progress_pct, pipeline_template_id, current_step_index, active_thread_id, environment_id, branch_name, thread_visibility, use_swarm, swarm_max_agents, risk_level, approval_source, auto_revision_count, critic_verdict, critic_summary, last_heartbeat_at, last_error, human_only_reason, human_only_justification, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'backlog', ?, 0, ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, 'none', 0, 'none', '', NULL, NULL, ?, ?, ?, ?)`,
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
        now,
        now,
      );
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
    return r ? mapTask(r) : null;
  }

  findTaskByThreadId(threadId: string): TaskItem | null {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE active_thread_id = ? LIMIT 1")
      .get(threadId) as Record<string, unknown> | undefined;
    return r ? mapTask(r) : null;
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
             human_only_reason = ?, human_only_justification = ?, updated_at = ?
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
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        nextBlockedKind,
        nextBlockedReason,
        nextHumanReason,
        nextHumanJustification,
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

  upsertProviderHealth(input: {
    providerId: string;
    status: ProviderHealthStatus;
    usedPercent?: number | null;
    resetsAtMs?: number | null;
    reason?: string;
    updatedAt?: number;
  }): ProviderHealthEntry {
    const updatedAt = input.updatedAt ?? Date.now();
    const used =
      input.usedPercent !== undefined && input.usedPercent !== null && Number.isFinite(input.usedPercent)
        ? Math.max(0, Math.min(100, Math.round(input.usedPercent)))
        : null;
    const resets =
      input.resetsAtMs !== undefined && input.resetsAtMs !== null && Number.isFinite(input.resetsAtMs)
        ? Math.round(input.resetsAtMs)
        : null;
    this.db
      .prepare(
        `INSERT INTO provider_health (provider_id, status, used_percent, resets_at_ms, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           status = excluded.status,
           used_percent = excluded.used_percent,
           resets_at_ms = excluded.resets_at_ms,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.providerId.slice(0, 80),
        input.status,
        used,
        resets,
        (input.reason ?? "").slice(0, 240),
        updatedAt,
      );
    return {
      providerId: input.providerId.slice(0, 80),
      status: input.status,
      usedPercent: used,
      resetsAtMs: resets,
      reason: (input.reason ?? "").slice(0, 240),
      updatedAt,
    };
  }

  listProviderHealth(): ProviderHealthEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM provider_health ORDER BY provider_id ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      providerId: String(r.provider_id),
      status: (r.status as ProviderHealthStatus) ?? "unknown",
      usedPercent:
        r.used_percent === null || r.used_percent === undefined
          ? null
          : Number(r.used_percent),
      resetsAtMs:
        r.resets_at_ms === null || r.resets_at_ms === undefined
          ? null
          : Number(r.resets_at_ms),
      reason: String(r.reason ?? ""),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }

  isProviderHealthy(providerId: string, now = Date.now()): boolean {
    const r = this.db
      .prepare("SELECT status, resets_at_ms FROM provider_health WHERE provider_id = ? LIMIT 1")
      .get(providerId) as { status: string; resets_at_ms: number | null } | undefined;
    if (!r || r.status !== "blocked") return true;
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

  setLastWatchdogRunAt(ts: number): void {
    this.setMeta("last_watchdog_run_at", String(Math.round(ts)));
  }

  deleteTask(id: string): void {
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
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
      .map((s) => s.trim().slice(0, 320))
      .filter(Boolean)
      .slice(0, 8);
    const caveats = (input.caveats ?? [])
      .map((s) => s.trim().slice(0, 320))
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
        input.summary.slice(0, 500),
        (input.details ?? "").slice(0, 8000),
        JSON.stringify(attachments),
        JSON.stringify(highlights),
        JSON.stringify(caveats),
        now,
      );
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
        input.obstacleSummary.slice(0, 600),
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
        (patch.obstacleSummary ?? existing.obstacleSummary).slice(0, 600),
        (patch.rawDetails ?? existing.rawDetails).slice(0, 6000),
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
           SET gm_mode = ?, gm_provider_id = ?, gm_model = ?, gm_reasoning_level = ?, gm_permission_mode = ?, updated_at = ?
           WHERE project_id = ?`,
        )
        .run(
          src.gmMode,
          src.gmProviderId,
          src.gmModel,
          src.gmReasoningLevel,
          src.gmPermissionMode,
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
        entry.summary.slice(0, 600),
        now,
      );
    // Keep log bounded to newest 250 entries.
    this.db.exec(`
      DELETE FROM activity_log WHERE id NOT IN (
        SELECT id FROM activity_log ORDER BY created_at DESC LIMIT 250
      )
    `);
    return { id, ...entry, createdAt: now };
  }

  getDbFilePath(): string {
    return String((this.db as unknown as { name?: string }).name ?? "");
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
    return existing;
  }

  getSnapshot(): BoardSnapshot {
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
    const projectSeatOverrides = this.listProjectSeatOverrides();
    const pipelines = (
      this.db
        .prepare("SELECT * FROM pipeline_templates ORDER BY id ASC")
        .all() as Record<string, unknown>[]
    ).map(mapPipeline);
    const tasks = (
      this.db
        .prepare("SELECT * FROM tasks ORDER BY priority ASC, updated_at DESC")
        .all() as Record<string, unknown>[]
    ).map(mapTask);
    const subtasks = (
      this.db
        .prepare("SELECT * FROM subtasks ORDER BY order_index ASC, created_at ASC")
        .all() as Record<string, unknown>[]
    ).map(mapSubtask);
    const evidence = (
      this.db
        .prepare("SELECT * FROM evidence_items ORDER BY created_at DESC LIMIT 400")
        .all() as Record<string, unknown>[]
    ).map(mapEvidence);
    const decisions = (
      this.db
        .prepare("SELECT * FROM decisions ORDER BY created_at DESC LIMIT 200")
        .all() as Record<string, unknown>[]
    ).map(mapDecision);
    const projectReferenceImages = this.listProjectReferenceImages();
    const tasteProfile = this.listTastePreferences();
    const providerHealth = this.listProviderHealth();
    const executiveBriefs = this.listExecutiveBriefs(10);
    const escalations = this.listEscalations({ limit: 80 });
    const lastWatchdogRunAt = this.getLastWatchdogRunAt();
    const activity = (
      this.db
        .prepare("SELECT * FROM activity_log ORDER BY created_at DESC LIMIT 80")
        .all() as Record<string, unknown>[]
    ).map(mapActivity);

    const gmThreadId = this.getGmThreadId();
    const gmToolsUpgradePending =
      this.expectedGmToolsFingerprint !== null &&
      gmThreadId !== null &&
      this.getGmThreadToolsFingerprint() !== this.expectedGmToolsFingerprint;

    return {
      schemaVersion: 2,
      locale: this.getLocale(),
      gmThreadId,
      gmToolsUpgradePending,
      focusedProjectId: this.getFocusedProjectId(),
      publishedSite: this.getPublishedSite(),
      projects,
      milestones,
      seats,
      projectSeatOverrides,
      pipelines,
      tasks,
      subtasks,
      evidence,
      decisions,
      projectReferenceImages,
      tasteProfile,
      providerHealth,
      executiveBriefs,
      escalations,
      lastWatchdogRunAt,
      activity,
      updatedAt: Date.now(),
    };
  }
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
    gmMode: r.gm_mode === "custom" ? "custom" : "auto",
    gmProviderId: r.gm_provider_id ? String(r.gm_provider_id) : null,
    gmModel: r.gm_model ? String(r.gm_model) : null,
    gmReasoningLevel: r.gm_reasoning_level ? String(r.gm_reasoning_level) : null,
    gmPermissionMode: r.gm_permission_mode ? String(r.gm_permission_mode) : null,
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
      Math.min(4, Number(r.max_concurrent_swarms ?? DEFAULT_MAX_CONCURRENT_SWARMS) || DEFAULT_MAX_CONCURRENT_SWARMS),
    ),
    maxAutoRevisions: Math.max(0, Math.min(3, Number(r.max_auto_revisions ?? 2))),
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
      r.blocked_kind === "owner_hold"
        ? r.blocked_kind
        : "none",
    blockedReason: String(r.blocked_reason ?? ""),
    humanOnlyReason: (r.human_only_reason as HumanOnlyReason | null) ?? null,
    humanOnlyJustification: String(r.human_only_justification ?? ""),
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
    createdAt: Number(r.created_at ?? 0),
    answeredAt: r.answered_at ? Number(r.answered_at) : null,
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
