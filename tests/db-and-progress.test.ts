// @vitest-environment node
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  computeProjectProgress,
  computeTaskProgress,
  normalizeProposedTaskRisk,
  rankDesignOptionsByTaste,
} from "../src/shared/model";

describe("ExecutiveCenterDb & honest progress math", () => {
  it("initializes SQLite schema, seeds default seats & pipelines, and migrates legacy KV state", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);

    const legacyKv = {
      async get<T>(key: string): Promise<T | undefined> {
        if (key !== "state:v1") return undefined;
        return {
          version: 1,
          goals: [
            {
              id: "g_legacy",
              title: "Ship v2",
              details: "Legacy goal",
              status: "active",
              priority: 1,
              order: 0,
              projectId: "proj_a",
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
          checklist: [
            {
              id: "c_legacy",
              title: "Verify migration",
              notes: "Check row counts",
              owner: "human",
              status: "review",
              goalId: "g_legacy",
              threadId: null,
              projectId: "proj_a",
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
          decisions: [
            {
              id: "d_legacy",
              prompt: "Use SQLite?",
              options: ["Yes", "No"],
              status: "open",
              answer: null,
              createdAt: 1000,
              answeredAt: null,
            },
          ],
        } as T;
      },
    };

    expect(await db.migrateLegacyKvIfNeeded(legacyKv)).toBe(true);
    // Second run is a no-op
    expect(await db.migrateLegacyKvIfNeeded(legacyKv)).toBe(false);

    const snap = db.getSnapshot();
    expect(snap.seats.length).toBe(6);
    expect(snap.seats.some((s) => s.isGm)).toBe(true);
    expect(snap.pipelines.length).toBe(2);
    expect(snap.milestones.some((m) => m.id === "g_legacy")).toBe(true);
    expect(snap.tasks.some((t) => t.id === "c_legacy" && t.stage === "review")).toBe(true);
    expect(snap.decisions.some((d) => d.id === "d_legacy")).toBe(true);
    expect(db.countEvidenceForTask("c_legacy")).toBe(1);

    sqlite.close();
  });

  it("syncs projects while preserving custom ultimate goals and autoAdvance flags", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);

    db.syncProjects([
      { id: "proj_1", name: "Orbit", kind: "standard", gitRemoteUrl: null },
      { id: "proj_p", name: "Personal", kind: "personal", gitRemoteUrl: null },
    ]);
    db.updateProjectProfile({
      projectId: "proj_1",
      ultimateGoal: "Launch offline release",
      autoAdvancePipeline: false,
    });
    // Re-sync renamed project; goal must remain intact, personal must be skipped
    db.syncProjects([
      { id: "proj_1", name: "Orbit Core", kind: "standard", gitRemoteUrl: "https://example.com/t.git" },
      { id: "proj_p", name: "Personal", kind: "personal", gitRemoteUrl: null },
    ]);

    const snap = db.getSnapshot();
    expect(snap.projects.length).toBe(1);
    expect(snap.projects[0]?.name).toBe("Orbit Core");
    expect(snap.projects[0]?.ultimateGoal).toBe("Launch offline release");
    expect(snap.projects[0]?.autoAdvancePipeline).toBe(false);
    expect(snap.projects[0]?.gitRemoteUrl).toBe("https://example.com/t.git");

    sqlite.close();
  });

  it("computes honest dual progress (0% empty, <=95% unapproved, 100% only on owner done)", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_x", name: "X", kind: "standard" }]);

    // Empty project reports 0/0 honestly
    expect(computeProjectProgress("proj_x", [], [])).toMatchObject({
      totalTasks: 0,
      verifiedPct: 0,
      activePct: 0,
    });

    const ms = db.upsertMilestone({ projectId: "proj_x", title: "Alpha" });
    const t1 = db.createTask({ projectId: "proj_x", milestoneId: ms.id, title: "Task 1" });
    const t2 = db.createTask({ projectId: "proj_x", milestoneId: ms.id, title: "Task 2" });

    // Worker cannot mark task done or move to review without evidence
    expect(() => db.updateTask(t1.id, { stage: "done" }, "worker")).toThrow("OWNER_APPROVAL_REQUIRED");
    expect(() => db.updateTask(t1.id, { stage: "review" }, "gm")).toThrow("EVIDENCE_REQUIRED");

    // Add subtasks to t1; even all subtasks done caps task at 95% until owner approves
    const s1 = db.createSubtask({ taskId: t1.id, title: "Sub A" });
    const s2 = db.createSubtask({ taskId: t1.id, title: "Sub B" });
    db.updateSubtask(s1.id, { status: "done" });
    db.updateSubtask(s2.id, { status: "done" });

    const snap1 = db.getSnapshot();
    const p1 = computeTaskProgress(
      snap1.tasks.find((t) => t.id === t1.id)!,
      snap1.subtasks.filter((s) => s.taskId === t1.id),
    );
    expect(p1).toEqual({ verifiedPct: 0, activePct: 95 });

    // Add evidence -> worker can move to review, still 0% verified
    db.addEvidence({ taskId: t1.id, summary: "All unit tests pass" });
    db.updateTask(t1.id, { stage: "review" }, "worker");
    // Owner approves t1 -> done (100%), t2 still backlog (0%)
    db.updateTask(t1.id, { stage: "done" }, "owner");
    db.updateTask(t2.id, { stage: "doing", progressPct: 50 }, "worker");

    const snap2 = db.getSnapshot();
    expect(computeProjectProgress("proj_x", snap2.tasks, snap2.subtasks)).toMatchObject({
      totalTasks: 2,
      doneTasks: 1,
      doingTasks: 1,
      verifiedPct: 50,
      activePct: 75,
    });
    sqlite.close();
  });

  it("upgrades v2 schema non-destructively via ALTER TABLE and persists published site, multi-select decisions, and model pools", () => {
    const sqlite = new Database(":memory:");
    // Simulate a pre-v2.1 database without the new columns
    sqlite.exec(`
      CREATE TABLE board_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE project_profiles (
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
      CREATE TABLE agent_seats (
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
      CREATE TABLE decisions (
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
      INSERT INTO project_profiles (project_id, name, kind, ultimate_goal, updated_at)
        VALUES ('p_old', 'Legacy Project', 'standard', 'Keep me', 100);
    `);

    const db = new ExecutiveCenterDb(sqlite);

    // Existing row survives migration with safe defaults
    const migrated = db.getProject("p_old")!;
    expect(migrated.ultimateGoal).toBe("Keep me");
    expect(migrated.gmMode).toBe("auto");
    expect(migrated.intakeStatus).toBe("idle");
    expect(migrated.autopilotEnabled).toBe(true);
    expect(migrated.useSwarmByDefault).toBe(true);

    // Tasks inherit project default Swarm ON (4), and can disable per project or per task
    const swarmTask = db.createTask({ projectId: "p_old", title: "Parallel build" });
    expect(swarmTask.useSwarm).toBe(true);
    expect(swarmTask.swarmMaxAgents).toBe(4);
    const singleTask = db.createTask({
      projectId: "p_old",
      title: "Tiny edit",
      useSwarm: false,
      swarmMaxAgents: 6,
    });
    expect(singleTask.useSwarm).toBe(false);
    expect(singleTask.swarmMaxAgents).toBe(6);

    db.updateProjectProfile({ projectId: "p_old", useSwarmByDefault: false });
    expect(db.getProject("p_old")?.useSwarmByDefault).toBe(false);
    const inheritedOff = db.createTask({ projectId: "p_old", title: "Solo by project default" });
    expect(inheritedOff.useSwarm).toBe(false);
    const overriddenOn = db.updateTask(inheritedOff.id, { useSwarm: true, swarmMaxAgents: 3 });
    expect(overriddenOn.useSwarm).toBe(true);
    expect(overriddenOn.swarmMaxAgents).toBe(3);

    // Published site persistence
    db.setPublishedSite({
      url: "https://executive-center-hq.cloudroom.page",
      slug: "executive-center-hq",
      isPublic: false,
      publishedAt: 12345,
    });
    expect(db.getSnapshot().publishedSite).toEqual({
      url: "https://executive-center-hq.cloudroom.page",
      slug: "executive-center-hq",
      isPublic: false,
      publishedAt: 12345,
    });

    // The models of a seat: auto -> [], priority_fallback -> stable order, round_robin -> rotates cursor
    const modelsOf = () => db.resolveSeatExecutionSpec("seat_builder", null).choices;
    expect(modelsOf()).toEqual([]);
    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      modelPool: [
        { providerId: "codex", model: "model-a", reasoningLevel: "high" },
        { providerId: "claude", model: "model-b", reasoningLevel: "medium" },
      ],
    });
    expect(modelsOf().map((m) => m.model)).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(modelsOf().map((m) => m.model)).toEqual([
      "model-a",
      "model-b",
    ]);

    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      poolStrategy: "round_robin",
    });
    expect(modelsOf().map((m) => m.model)).toEqual([
      "model-a",
      "model-b",
    ]);
    expect(modelsOf().map((m) => m.model)).toEqual([
      "model-b",
      "model-a",
    ]);

    // Multi-select decision with recommendedChoices and manualAnswer
    const card = db.askDecision({
      projectId: "p_old",
      prompt: "Which target platforms?",
      choices: ["Web", "Android", "Desktop"],
      recommendedChoices: ["Web", "Desktop"],
      selectionMode: "multi",
      allowManual: true,
      category: "requirements",
    });
    expect(db.getProject("p_old")?.intakeStatus).toBe("awaiting_answers");
    expect(card.selectionMode).toBe("multi");
    expect(card.recommendedChoices).toEqual(["Web", "Desktop"]);

    const answered = db.answerDecision(card.id, "", {
      selectedChoices: ["Web", "Android"],
      manualAnswer: "Offline PWA mode",
    });
    expect(answered.status).toBe("answered");
    expect(answered.selectedChoices).toEqual(["Web", "Android"]);
    expect(answered.manualAnswer).toBe("Offline PWA mode");
    expect(answered.answer).toContain("Offline PWA mode");

    // Non-blocking design options + adaptive taste learning
    // Who chooses how something looks: the owner, until he leaves it to the team.
    expect(db.getProject("p_old")?.designAutopilot).toBe(false);
    db.updateProjectProfile({ projectId: "p_old", intakeStatus: "running" });
    const designOpts = [
      {
        id: "opt_a",
        title: "Clean Editorial",
        concept: "Flat surfaces and calm typography",
        layout: "Single column",
        palette: ["#181818", "#6448a8"],
        uxStrengths: "Low noise",
        tradeoffs: "Lower density",
        tags: ["minimal", "dark"],
        recommended: true,
      },
      {
        id: "opt_b",
        title: "Dense Cockpit",
        concept: "Compact metrics and split panes",
        layout: "3-pane grid",
        palette: ["#0f172a", "#10a37f"],
        uxStrengths: "High overview",
        tradeoffs: "Busier",
        tags: ["dense", "cockpit"],
        recommended: false,
      },
      {
        id: "opt_c",
        title: "Warm Studio",
        concept: "Friendly cards with soft contrast",
        layout: "2-column cards",
        palette: ["#1c1917", "#d97757"],
        uxStrengths: "Approachable",
        tradeoffs: "More scrolling",
        tags: ["friendly", "cards"],
        recommended: false,
      },
    ];
    const designCard = db.askDecision({
      projectId: "p_old",
      prompt: "Choose visual direction",
      choices: designOpts.map((o) => o.title),
      recommendedChoices: ["Clean Editorial"],
      selectionMode: "single",
      category: "design",
      blocking: false,
      designOptions: designOpts,
      appliedChoice: "Clean Editorial",
    });
    expect(designCard.blocking).toBe(false);
    expect(db.getProject("p_old")?.intakeStatus).toBe("running");

    db.recordTasteFromDecision(designCard, ["Dense Cockpit"], "prefer compact bars");
    const taste = db.listTastePreferences();
    expect(taste.some((t) => t.trait === "dense" && t.weight > 0)).toBe(true);
    expect(taste.some((t) => t.trait === "prefer compact bars" && t.weight === 3)).toBe(true);

    const ranked = rankDesignOptionsByTaste(designOpts, taste, "p_old");
    expect(ranked.bestOption?.id).toBe("opt_b");
    expect(ranked.matchedTraits).toContain("dense");

    sqlite.close();
  });

  it("cuts what he said at a word and says so, also what an earlier version cut within one", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "p", name: "Alpha" }]);
    const said = "اجعل كل الألوان هادئة والأزرار كبيرة وواضحة ولا تستعمل الحركة إلا عندما يتغير شيء مهم فعلاً";
    const card = db.askDecision({ projectId: "p", prompt: "كيف يبدو؟", choices: ["هادئ"], category: "design" } as never);
    db.recordTasteFromDecision(card, [], said);
    db.recordTasteFromDecision(card, [], said);
    const traits = () => db.listTastePreferences().map((t) => t.trait);
    const [shown] = traits();
    expect(db.listTastePreferences()).toMatchObject([{ weight: 6 }]);
    expect(shown!.length).toBeLessThanOrEqual(80);
    expect(shown!.endsWith("…") && said.startsWith(`${shown!.slice(0, -1)} `)).toBe(true);

    const old = (id: string, trait: string, category: string) =>
      sqlite.prepare("INSERT INTO taste_preferences (id, project_id, trait, category, updated_at) VALUES (?, NULL, ?, ?, 1)").run(id, trait, category);
    old("a", said.slice(0, 80), "design");
    old("b", "the owner wants calm pages with few words and very large buttons that stay in one place always".slice(0, 60), "imported_chat");
    old("c", "whole", "imported_chat");
    sqlite.prepare("DELETE FROM board_meta WHERE key = 'migrated_taste_ends_v1'").run();
    const again = new ExecutiveCenterDb(sqlite).listTastePreferences();
    const trait = (id: string) => again.find((t) => t.id === id)?.trait;
    expect([trait("a"), trait("b"), trait("c")]).toEqual([shown, "the owner wants calm pages with few words and very large…", "whole"]);
    sqlite.close();
  });

  it("persists per-project seat overrides and enforces exact resolution precedence", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_a", name: "Alpha", kind: "standard", gitRemoteUrl: null },
      { id: "proj_b", name: "Beta", kind: "standard", gitRemoteUrl: null },
      { id: "proj_c", name: "Gamma", kind: "standard", gitRemoteUrl: null },
    ]);

    // Global default Builder custom pool
    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      permissionMode: "auto",
      modelPool: [
        { providerId: "codex", model: "global-1", reasoningLevel: "medium" },
        { providerId: "codex", model: "global-2", reasoningLevel: "high" },
      ],
    });

    // Project A: custom round-robin pool
    db.upsertProjectSeatOverride({
      projectId: "proj_a",
      seatId: "seat_builder",
      modelMode: "custom",
      poolStrategy: "round_robin",
      permissionMode: "full-access",
      modelPool: [
        { providerId: "acp-antigravity", model: "proj-a-1", reasoningLevel: "xhigh" },
        { providerId: "codex", model: "proj-a-2", reasoningLevel: "high" },
      ],
    });

    // Project B: explicit Auto override (overrides global custom!)
    db.upsertProjectSeatOverride({
      projectId: "proj_b",
      seatId: "seat_builder",
      modelMode: "auto",
    });

    // Project C: inherit (no override row)
    const specA1 = db.resolveSeatExecutionSpec("seat_builder", "proj_a");
    expect(specA1.source).toBe("project_custom");
    expect(specA1.permissionMode).toBe("full-access");
    expect(specA1.choices.map((c) => c.model)).toEqual(["proj-a-1", "proj-a-2"]);

    // Independent round-robin rotation for Project A
    const specA2 = db.resolveSeatExecutionSpec("seat_builder", "proj_a");
    expect(specA2.choices.map((c) => c.model)).toEqual(["proj-a-2", "proj-a-1"]);

    // Project B forces Auto despite global custom pool
    const specB = db.resolveSeatExecutionSpec("seat_builder", "proj_b");
    expect(specB.source).toBe("project_auto");
    expect(specB.choices).toEqual([]);

    // Project C falls back to global default pool (cursor untouched)
    const specC = db.resolveSeatExecutionSpec("seat_builder", "proj_c");
    expect(specC.source).toBe("seat_custom");
    expect(specC.choices.map((c) => c.model)).toEqual(["global-1", "global-2"]);

    // Explicit inherit toggle preserves saved pool while resolving to global
    db.upsertProjectSeatOverride({
      projectId: "proj_a",
      seatId: "seat_builder",
      modelMode: "inherit",
    });
    expect(db.resolveSeatExecutionSpec("seat_builder", "proj_a").source).toBe("seat_custom");
    expect(db.getProjectSeatOverride("proj_a", "seat_builder")?.modelPool.length).toBe(2);

    // Snapshot includes overrides
    expect(db.getSnapshot().projectSeatOverrides.length).toBe(2);

    // Rejects GM seat override
    expect(() =>
      db.upsertProjectSeatOverride({
        projectId: "proj_a",
        seatId: "seat_gm",
        modelMode: "custom",
      }),
    ).toThrow("GM_USE_PROJECT_PROFILE");

    // Reset removes overrides cleanly
    db.resetProjectSeatOverrides("proj_a", "seat_builder");
    expect(db.getProjectSeatOverride("proj_a", "seat_builder")).toBeNull();
    db.resetProjectSeatOverrides("proj_b");
    expect(db.listProjectSeatOverrides("proj_b")).toEqual([]);
    expect(db.resolveSeatExecutionSpec("seat_builder", "proj_b").source).toBe("seat_custom");

    sqlite.close();
  });

  it("persists project_reference_images and flips hasDesignReference cleanly", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ref", name: "Nova", kind: "standard" }]);
    expect(db.getProject("proj_ref")?.hasDesignReference).toBe(false);

    const img1 = db.addProjectReferenceImage({
      projectId: "proj_ref",
      label: "Hero mockup",
      filePath: "C:\\tmp\\hero.png",
      mimeType: "image/png",
    });
    expect(db.getProject("proj_ref")?.hasDesignReference).toBe(true);
    expect(db.listProjectReferenceImages("proj_ref")).toEqual([img1]);
    expect(db.getSnapshot().projectReferenceImages).toEqual([img1]);

    const img2 = db.addProjectReferenceImage({
      projectId: "proj_ref",
      label: "Desert cards",
      filePath: "C:\\tmp\\cards.webp",
      mimeType: "image/webp",
    });
    expect(db.listProjectReferenceImages("proj_ref").length).toBe(2);

    // Deleting one keeps hasDesignReference true
    db.deleteProjectReferenceImage(img1.id);
    expect(db.getProject("proj_ref")?.hasDesignReference).toBe(true);

    // Deleting last flips hasDesignReference back to false
    db.deleteProjectReferenceImage(img2.id);
    expect(db.getProject("proj_ref")?.hasDesignReference).toBe(false);
    expect(db.listProjectReferenceImages("proj_ref")).toEqual([]);

    sqlite.close();
  });

  it("forgets what he passed over a month ago, copies project model configs atomically, and normalizes false-positive critical risk", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_src", name: "Source", kind: "standard" },
      { id: "proj_dst", name: "Dest", kind: "standard" },
    ]);

    db.upsertTastePreference({ projectId: "proj_src", trait: "good", weight: 3 });
    // What he passed over counts for a month. Then it goes by itself, so that no button is needed for it.
    const setBack = (trait: string, days: number) =>
      sqlite.prepare("UPDATE taste_preferences SET updated_at = ? WHERE trait = ?").run(Date.now() - days * 86_400_000, trait);
    db.upsertTastePreference({ projectId: "proj_src", trait: "passed over", weight: -1 });
    db.upsertTastePreference({ projectId: "proj_src", trait: "long ago", weight: -1 });
    setBack("long ago", 31);
    setBack("good", 31);
    db.pruneOldOperationalRecords();
    expect(db.listTastePreferences().map((t) => t.trait)).toEqual(["good", "passed over"]);

    // Atomic copy of GM + project_seat_overrides
    db.updateProjectProfile({
      projectId: "proj_src",
      gmMode: "custom",
      gmProviderId: "codex",
      gmModel: "gpt-6.3-astra",
      gmReasoningLevel: "xhigh",
    });
    db.upsertProjectSeatOverride({
      projectId: "proj_src",
      seatId: "seat_builder",
      modelMode: "custom",
      modelPool: [{ providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "xhigh" }],
    });
    db.copyProjectModelConfig("proj_src", "proj_dst");
    expect(db.getProject("proj_dst")?.gmModel).toBe("gpt-6.3-astra");
    expect(db.getProjectSeatOverride("proj_dst", "seat_builder")?.modelPool[0]?.model).toBe("gemini-4-neon");

    // False-positive critical downgrade for read-only audits vs real prod/SSH
    expect(
      normalizeProposedTaskRisk("critical", "A1.1 · تدقيق نسخة الويب وتحديد المتطلبات"),
    ).toBe("low");
    expect(
      normalizeProposedTaskRisk("critical", "B1.1 · قائمة بنود الكلفة والتحقق من الأهلية"),
    ).toBe("low");
    expect(
      normalizeProposedTaskRisk("critical", "T3.1 · فتح SSH 22 على خادم حي"),
    ).toBe("critical");

    sqlite.close();
  });

  it("supports project-scoped seats, rename/scope edits, and dynamic GM hire/retire lifecycle safely", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_alpha", name: "Atlas", kind: "standard" },
      { id: "proj_other", name: "Nova", kind: "standard" },
    ]);
    const designer = db.upsertSeat({
      id: "seat_alpha_design",
      name: "Atlas Experience Designer",
      role: "UI/UX Designer",
      specialty: "Design systems",
      color: "#4d88f7",
      scope: "project",
      projectId: "proj_alpha",
      hiredBy: "owner",
      autoRetireWhenIdle: false,
    });
    expect(designer.scope).toBe("project");
    expect(designer.projectId).toBe("proj_alpha");
    expect(designer.hiredBy).toBe("owner");
    expect(designer.autoRetireWhenIdle).toBe(false);
    expect(designer.lifecycleStatus).toBe("active");

    // Rename & edit specialty
    const renamed = db.upsertSeat({
      id: designer.id,
      name: "Atlas UI Designer v2",
      role: "Lead UI/UX Designer",
      specialty: "Arabic RTL & Accessibility",
      color: "#10b981",
    });
    expect(renamed.name).toBe("Atlas UI Designer v2");
    expect(renamed.specialty).toBe("Arabic RTL & Accessibility");
    expect(renamed.scope).toBe("project");
    expect(renamed.projectId).toBe("proj_alpha");

    // Project override for Builder so dynamically hired engineer inherits it
    db.upsertProjectSeatOverride({
      projectId: "proj_alpha",
      seatId: "seat_builder",
      modelMode: "custom",
      modelPool: [{ providerId: "codex", model: "atlas-builder", reasoningLevel: "xhigh" }],
      permissionMode: "full-access",
    });

    const hired = db.hireProjectAgent({
      projectId: "proj_alpha",
      name: "Atlas Mobile Engineer",
      role: "Android Build Engineer",
      specialty: "Gradle & APK signing",
      hireReason: "Needed for release build",
      hiredBy: "gm",
    });
    expect(hired.action).toBe("hired");
    expect(hired.seat.scope).toBe("project");
    expect(hired.seat.projectId).toBe("proj_alpha");
    expect(hired.seat.autoRetireWhenIdle).toBe(true);
    expect(hired.seat.modelMode).toBe("custom");
    expect(hired.seat.modelPool[0]?.model).toBe("atlas-builder");

    // Idempotent reuse
    const reused = db.hireProjectAgent({
      projectId: "proj_alpha",
      name: "Atlas Mobile Engineer",
      role: "Android Build Engineer",
      hireReason: "Still needed",
      hiredBy: "gm",
    });
    expect(reused.action).toBe("reused");
    expect(reused.seat.id).toBe(hired.seat.id);

    // Active task guard blocks retirement
    const task = db.createTask({
      projectId: "proj_alpha",
      title: "Build APK",
      assignedSeatId: hired.seat.id,
    });
    db.updateTask(task.id, { stage: "doing" }, "owner");
    expect(() =>
      db.retireProjectAgent({
        seatId: hired.seat.id,
        reason: "Done early?",
        retiredBy: "gm",
      }),
    ).toThrow("SEAT_HAS_ACTIVE_TASKS");

    // Once task completes and grace elapses, dynamic GM seat IS auto-retirable, owner seat is NOT
    db.updateTask(task.id, { stage: "done" }, "owner");
    const retirable = db.findIdleAutoRetirableSeats(
      "proj_alpha",
      Date.now() + 10 * 60 * 1000,
    );
    expect(retirable.map((s) => s.id)).toEqual([hired.seat.id]);

    const retired = db.retireProjectAgent({
      seatId: hired.seat.id,
      reason: "Release APK complete",
      retiredBy: "watchdog",
    });
    expect(retired.lifecycleStatus).toBe("retired");

    // Re-hiring matching role reactivates instead of duplicating
    const reactivated = db.hireProjectAgent({
      projectId: "proj_alpha",
      name: "Atlas Mobile Engineer",
      role: "Android Build Engineer",
      hireReason: "Hotfix release",
      hiredBy: "executive_gm",
    });
    expect(reactivated.action).toBe("reactivated");
    expect(reactivated.seat.id).toBe(hired.seat.id);
    expect(reactivated.seat.lifecycleStatus).toBe("active");

    // Active project seat cap (12) enforced cleanly (currently 2 active: owner designer + reactivated)
    for (let i = 0; i < 10; i++) {
      db.hireProjectAgent({
        projectId: "proj_alpha",
        name: `Temp ${i}`,
        role: `Temp Role ${i}`,
        hireReason: "Load test",
        hiredBy: "gm",
      });
    }
    expect(() =>
      db.hireProjectAgent({
        projectId: "proj_alpha",
        name: "Over Cap",
        role: "Overflow Role",
        hireReason: "Too many",
        hiredBy: "gm",
      }),
    ).toThrow("PROJECT_SEAT_CAP_REACHED");

    sqlite.close();
  });

  it("many clicks on one setting are one line in the diary; other projects and later days keep theirs", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
    try {
      const db = new ExecutiveCenterDb(new Database(":memory:"));
      const click = (summary: string, projectId: string | null = null) =>
        db.logActivity({ projectId, taskId: null, actorSeatId: "owner", kind: "smart_harness_policy_updated", summary }, { joined: true });
      const lines = () => db.getSnapshot().activity.filter((a) => a.kind === "smart_harness_policy_updated").map((a) => a.summary);
      click("one");
      click("in a project", "proj_a");
      click("two");
      expect(lines().sort()).toEqual(["in a project", "two"]);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      click("three");
      expect(lines().sort()).toEqual(["in a project", "three", "two"]);
      // What agents do is never joined.
      for (const summary of ["a", "b"]) db.logActivity({ projectId: null, taskId: null, actorSeatId: null, kind: "worker_progress", summary });
      expect(db.getSnapshot().activity.filter((a) => a.kind === "worker_progress")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-closes subtasks when task becomes done, keeps review activePct >= 90, and separates ownerReviewTasks vs gmReviewTasks (v1.0.2)", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_v", name: "Verify", kind: "standard" }]);

    const doneTask = db.createTask({ projectId: "proj_v", title: "Already done task" });
    const s1 = db.createSubtask({ taskId: doneTask.id, title: "Sub 1" });
    const s2 = db.createSubtask({ taskId: doneTask.id, title: "Sub 2" });
    db.updateSubtask(s1.id, { status: "done" });
    db.updateTask(doneTask.id, { stage: "done" }, "owner");

    const snapDone = db.getSnapshot();
    expect(snapDone.subtasks.filter((s) => s.taskId === doneTask.id).every((s) => s.status === "done")).toBe(true);

    const revOwner = db.createTask({ projectId: "proj_v", title: "Owner review" });
    db.createSubtask({ taskId: revOwner.id, title: "Unfinished sub" });
    db.updateTask(revOwner.id, { stage: "review", reviewLane: "owner", progressPct: 30 }, "owner");

    const revGm = db.createTask({ projectId: "proj_v", title: "GM review" });
    db.updateTask(revGm.id, { stage: "review", reviewLane: "executive_review", progressPct: 90 }, "owner");

    const snap = db.getSnapshot();
    expect(
      computeTaskProgress(
        snap.tasks.find((t) => t.id === revOwner.id)!,
        snap.subtasks.filter((s) => s.taskId === revOwner.id),
      ).activePct,
    ).toBeGreaterThanOrEqual(90);

    const roll = computeProjectProgress("proj_v", snap.tasks, snap.subtasks);
    expect(roll.reviewTasks).toBe(2);
    expect(roll.ownerReviewTasks).toBe(1);
    expect(roll.gmReviewTasks).toBe(1);

    // Also test constructor cleanup on pre-existing stale subtask
    sqlite.prepare("UPDATE subtasks SET status = 'todo', progress_pct = 0 WHERE id = ?").run(s2.id);
    const reopenedDb = new ExecutiveCenterDb(sqlite);
    expect(reopenedDb.getSubtask(s2.id)?.status).toBe("done");

    sqlite.close();
  });
});
