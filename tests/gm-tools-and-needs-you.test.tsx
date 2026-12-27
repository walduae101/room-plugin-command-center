// @vitest-environment jsdom
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  GM_TOOLS_FINGERPRINT,
  PROJECT_GM_TOOLS_FINGERPRINT,
  ensureExecutiveGmThread,
  rotateStaleGmThreadsIfIdle,
} from "../src/server/orchestrator";
import {
  STUCK_RESEARCH_MS,
  cancelAllEscalationTimers,
  ensureOperationalProjectGmThread,
  submitResearchOptions,
  sweepTimedOutEscalations,
  triggerResearchForEscalation,
} from "../src/server/escalations";
import { emptyBoardSnapshot, humanizeTechnicalText } from "../src/shared/ui-model";
import { DeskMonitor } from "../src/app/DeskMonitor";
import { NeedsYouCard } from "../src/app/NeedsYouCard";
import { ReviewDrawer } from "../src/app/ReviewDrawer";

function makeMockRoom(opts?: {
  threads?: Record<string, { id: string; status?: string; archivedAt?: number | null; deletedAt?: number | null; output?: string }>;
}) {
  let seq = 0;
  const spawned: Array<Record<string, unknown>> = [];
  const archived: string[] = [];
  const store = new Map(Object.entries(opts?.threads ?? {}));

  const room = {
    pluginId: "command-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: {
        list: vi.fn(async () => [{ id: "proj_personal", name: "Personal", kind: "personal" }]),
      },
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) => {
          const t = store.get(threadId);
          if (!t) throw new Error(`missing ${threadId}`);
          return { archivedAt: null, deletedAt: null, status: "idle", ...t };
        }),
        output: vi.fn(async ({ threadId }: { threadId: string }) => ({
          output: store.get(threadId)?.output ?? "",
        })),
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          seq += 1;
          const id = `thr_new_${seq}`;
          spawned.push({ id, ...args });
          store.set(id, { id, status: "idle", archivedAt: null, deletedAt: null });
          return { id };
        }),
        archive: vi.fn(async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
          const t = store.get(threadId);
          if (t) t.archivedAt = Date.now();
          return { ok: true };
        }),
        update: vi.fn(async () => ({ ok: true })),
        send: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
      },
    },
  };
  return { room: room as never, spawned, archived, store };
}

describe("GM tool-manifest auto-rotation, stuck research recovery & NeedsYouCard UX", () => {
  it("rotates stale idle Executive GM thread with handoff and archives old thread, while deferring busy threads", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setExpectedGmToolsFingerprint(GM_TOOLS_FINGERPRINT);
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.setGmThreadId("thr_legacy_gm");
    // No fingerprint saved -> stale!
    expect(db.getSnapshot().gmToolsUpgradePending).toBe(true);

    // Case 1: busy thread must NOT be interrupted mid-turn
    const busy = makeMockRoom({
      threads: {
        thr_legacy_gm: { id: "thr_legacy_gm", status: "active", output: "Working on review..." },
      },
    });
    const busyRes = await ensureExecutiveGmThread(busy.room, db);
    expect(busyRes.threadId).toBe("thr_legacy_gm");
    expect(busyRes.staleToolsPending).toBe(true);
    expect(busy.spawned.length).toBe(0);
    expect(busy.archived.length).toBe(0);

    // Case 2: once idle, rotates cleanly with continuity tail and archives old thread
    busy.store.get("thr_legacy_gm")!.status = "idle";
    const rotatedIds = await rotateStaleGmThreadsIfIdle(busy.room, db);
    expect(rotatedIds).toEqual(["thr_new_1"]);
    expect(db.getGmThreadId()).toBe("thr_new_1");
    expect(db.getGmThreadToolsFingerprint()).toBe(GM_TOOLS_FINGERPRINT);
    expect(db.getSnapshot().gmToolsUpgradePending).toBe(false);
    expect(busy.archived).toEqual(["thr_legacy_gm"]);
    expect(String(busy.spawned[0]?.prompt ?? "")).toContain("Working on review...");
    expect((busy.spawned[0]?.pluginMetadata as { toolsFingerprint?: string })?.toolsFingerprint).toBe(
      GM_TOOLS_FINGERPRINT,
    );

    // Case 3: subsequent call reuses fresh thread idempotently
    const reused = await ensureExecutiveGmThread(busy.room, db);
    expect(reused.created).toBe(false);
    expect(reused.threadId).toBe("thr_new_1");
    expect(busy.spawned.length).toBe(1);
  });

  it("rotates stale hidden L1 operational Project GM thread", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({ projectId: "proj_atlas", projectGmOpsThreadId: "thr_old_ops" });

    const { room, spawned, archived } = makeMockRoom({
      threads: { thr_old_ops: { id: "thr_old_ops", status: "idle" } },
    });
    const res = await ensureOperationalProjectGmThread(room, db, "proj_atlas");
    expect(res.created).toBe(true);
    expect(res.threadId).toBe("thr_new_1");
    expect(archived).toEqual(["thr_old_ops"]);
    expect(db.getProjectGmToolsFingerprint("proj_atlas", "ops")).toBe(PROJECT_GM_TOOLS_FINGERPRINT);
    expect((spawned[0]?.pluginMetadata as { boardRole?: string })?.boardRole).toBe("project_gm");
  });

  it("recovers stuck researching escalations via fallback after 90s and localizes L2 timeout", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    const task = db.createTask({ projectId: "proj_atlas", title: "Blocked build", ownerKind: "agent" });
    const esc = db.createEscalation({
      projectId: "proj_atlas",
      taskId: task.id,
      level: "human",
      obstacleSummary: "External host unreachable",
      choices: ["Retry", "Defer"],
    });
    db.updateEscalation(esc.id, {
      researchStatus: "researching",
      researchThreadId: "thr_dead_res",
    });

    const { room } = makeMockRoom();
    const res = await sweepTimedOutEscalations(room, db, Date.now() + STUCK_RESEARCH_MS + 5000);
    expect(res.recoveredResearch).toEqual([esc.id]);
    const updated = db.getEscalation(esc.id)!;
    expect(updated.researchStatus).toBe("ready");
    expect(updated.researchSolutions.length).toBe(3);

    // L2 timeout localization
    const task2 = db.createTask({ projectId: "proj_atlas", title: "Stuck L2", ownerKind: "agent" });
    const esc2 = db.createEscalation({
      projectId: "proj_atlas",
      taskId: task2.id,
      level: "executive_gm",
      obstacleSummary: "Needs GM check",
      choices: [],
    });
    await sweepTimedOutEscalations(room, db, esc2.levelEnteredAt + 10 * 60 * 1000);
    const l3 = db.getEscalation(esc2.id)!;
    expect(l3.level).toBe("human");
    expect(l3.whyHumanNeeded).toContain("تعذّر على المدير التنفيذي");
    expect(l3.whyHumanNeeded).not.toContain("Executive GM did not resolve");
  });

  it("strips tool names, broken braces, UTC timestamps, and translates Executive GM timeout", () => {
    const cleaned = humanizeTechnicalText(
      "خطة مكتملة في .md.}. لم أستدع hq_worker_submit_evidence (عند 17:12Z بلا manifest/REPORT). .Executive GM did not resolve within 6m",
      true,
    );
    expect(cleaned.hadJargon).toBe(true);
    expect(cleaned.plain).not.toContain("hq_worker_submit_evidence");
    expect(cleaned.plain).not.toContain("17:12Z");
    expect(cleaned.plain).not.toContain(".md.}.");
    expect(cleaned.plain).not.toContain("manifest/REPORT");
    expect(cleaned.plain).toContain("تعذّر على المدير التنفيذي حسم النقطة تلقائياً خلال 6 دقيقة");
  });

  it("NeedsYouCard shows live progress + skeletons without a disabled research button while researching", () => {
    const baseEsc = {
      id: "esc_ui_1",
      projectId: "proj_atlas",
      taskId: "task_ui_1",
      workerThreadId: null,
      level: "human" as const,
      obstacleSummary: "Need deployment choice",
      rawDetails: "",
      attempts: [],
      l1Attempts: 1,
      l2Attempts: 1,
      plainSummary: "Need deployment choice",
      whyHumanNeeded: "Executive GM did not resolve within 6m.",
      recommendedAction: "Option A",
      choices: ["Option A", "Option B"],
      researchStatus: "researching" as const,
      researchThreadId: "thr_res_1",
      researchSolutions: [],
      resolutionSummary: "",
      resolvedBy: "none" as const,
      levelEnteredAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // 1. Researching: clear loading banner + 3 skeletons, NO disabled "لا أملك خبرة" button!
    const researchingView = renderSlot(
      { component: NeedsYouCard },
      { escalation: baseEsc, taskTitle: "Task Alpha", projectName: "Atlas", locale: "ar" },
      { pluginId: "command-center" },
    );
    expect(researchingView.container.textContent).toContain(
      "جاري تحليل المشكلة وتجهيز أفضل 3 حلول لك...",
    );
    expect(researchingView.container.querySelectorAll(".cc-solution-skeleton").length).toBe(3);
    expect(
      researchingView.queryByRole("button", { name: /لا أملك خبرة/ }),
    ).toBeNull();
    expect(researchingView.container.textContent).toContain(
      "أو اختر إجراءً سريعاً الآن دون انتظار البحث:",
    );
    researchingView.lifecycle.unmount();

    // 2. Idle: enabled clickable research help button
    const idleView = renderSlot(
      { component: NeedsYouCard },
      {
        escalation: { ...baseEsc, researchStatus: "idle" as const },
        taskTitle: "Task Alpha",
        projectName: "Atlas",
        locale: "ar",
      },
      { pluginId: "command-center" },
    );
    const researchBtn = idleView.getByRole("button", {
      name: "لا أملك خبرة — ابحث واقترح أفضل 3 حلول",
    }) as HTMLButtonElement;
    expect(researchBtn.disabled).toBe(false);
    idleView.lifecycle.unmount();
  });

  it("auto-recovers stuck researching escalation via 90s in-process timer and cancels when options arrive", async () => {
    vi.useFakeTimers();
    try {
      const db = new CommandCenterDb(new Database(":memory:"));
      db.setLocale("ar");
      db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
      const t1 = db.createTask({ projectId: "proj_atlas", title: "Device check", ownerKind: "agent" });
      const e1 = db.createEscalation({
        projectId: "proj_atlas",
        taskId: t1.id,
        level: "human",
        obstacleSummary: "Need real device",
        choices: ["Connect device"],
      });
      const { room } = makeMockRoom();
      await triggerResearchForEscalation(room, db, e1.id);
      expect(db.getEscalation(e1.id)?.researchStatus).toBe("researching");

      // Advance past 90s fallback timer -> automatically resolves with 3 solutions!
      await vi.advanceTimersByTimeAsync(STUCK_RESEARCH_MS + 500);
      expect(db.getEscalation(e1.id)?.researchStatus).toBe("ready");
      expect(db.getEscalation(e1.id)?.researchSolutions.length).toBe(3);

      // Cancel test: submitting solutions before 90s prevents double fallback overwrite
      const t2 = db.createTask({ projectId: "proj_atlas", title: "Fast research", ownerKind: "agent" });
      const e2 = db.createEscalation({
        projectId: "proj_atlas",
        taskId: t2.id,
        level: "human",
        obstacleSummary: "Choose cache",
        choices: ["Memory", "Disk"],
      });
      await triggerResearchForEscalation(room, db, e2.id);
      await submitResearchOptions(room, db, e2.id, [
        { rank: 1, title: "Memory LRU", plainSummary: "Fast", pros: "Low latency", cons: "RAM", effort: "5m", risk: "low", confidence: 90, executionPlan: "Add LRU", recommended: true },
        { rank: 2, title: "Disk cache", plainSummary: "Persistent", pros: "Survives restart", cons: "Slower", effort: "10m", risk: "low", confidence: 80, executionPlan: "Add disk", recommended: false },
        { rank: 3, title: "No cache", plainSummary: "Simple", pros: "Zero bugs", cons: "Slow", effort: "0m", risk: "low", confidence: 70, executionPlan: "Skip", recommended: false },
      ]);
      await vi.advanceTimersByTimeAsync(STUCK_RESEARCH_MS + 500);
      expect(db.getEscalation(e2.id)?.researchSolutions[0]?.title).toBe("Memory LRU");
      cancelAllEscalationTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it("NeedsYouCard shows honest dynamic trail (no fake Project GM) and resource-ready button", () => {
    const esc = {
      id: "esc_honest_1",
      projectId: "proj_atlas",
      taskId: "task_honest_1",
      workerThreadId: null,
      level: "human" as const,
      obstacleSummary: "Device not connected",
      rawDetails: "",
      attempts: [
        { level: "executive_gm" as const, summary: "Escalated directly from review", action: "escalated_to_human", createdAt: Date.now() },
      ],
      l1Attempts: 0,
      l2Attempts: 1,
      plainSummary: "Connect test device",
      whyHumanNeeded: "Physical check needed",
      recommendedAction: "Connect",
      choices: ["Connect"],
      researchStatus: "idle" as const,
      researchThreadId: null,
      researchSolutions: [],
      resolutionSummary: "",
      resolvedBy: "none" as const,
      levelEnteredAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const view = renderSlot(
      { component: NeedsYouCard },
      { escalation: esc, taskTitle: "Check mobile build", projectName: "Atlas", locale: "ar" },
      { pluginId: "command-center" },
    );
    const trail = view.container.querySelector(".cc-trail-strip")?.textContent ?? "";
    expect(trail).toContain("المراجعة");
    expect(trail).toContain("Executive GM");
    expect(trail).toContain("أنت");
    expect(trail).not.toContain("Project GM");
    expect(view.getByRole("button", { name: "تم التوفير — أعد التحقق الآن" })).toBeTruthy();
    view.lifecycle.unmount();
  });

  it("DeskMonitor separates gm_dependency_hold from real blocked counts without double-counting escalated tasks, and labels filter chips", () => {
    const snap = emptyBoardSnapshot(Date.now());
    snap.locale = "ar";
    snap.projects = [
      {
        projectId: "proj_atlas",
        name: "Atlas",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship Atlas",
        status: "active",
        defaultPipelineTemplateId: "pipe_standard",
        autoAdvancePipeline: true,
        gmMode: "auto",
        gmProviderId: null,
        gmModel: null,
        gmReasoningLevel: null,
        gmPermissionMode: null,
        gmThreadId: "thr_gm_atlas",
        autopilotEnabled: true,
        useSwarmByDefault: true,
        designAutopilot: true,
        hasDesignReference: true,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 2,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        hidden: false,
        updatedAt: Date.now(),
      },
      {
        projectId: "proj_nova",
        name: "Nova",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship Nova",
        status: "active",
        defaultPipelineTemplateId: "pipe_standard",
        autoAdvancePipeline: true,
        gmMode: "auto",
        gmProviderId: null,
        gmModel: null,
        gmReasoningLevel: null,
        gmPermissionMode: null,
        gmThreadId: null,
        autopilotEnabled: true,
        useSwarmByDefault: true,
        designAutopilot: true,
        hasDesignReference: true,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 2,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        hidden: false,
        updatedAt: Date.now(),
      },
    ];
    snap.tasks = [
      {
        id: "t_esc",
        projectId: "proj_atlas",
        milestoneId: null,
        title: "Physical check",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "blocked",
        priority: 1,
        progressPct: 50,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 0,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 2,
        riskLevel: "high",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        autoRevisionCount: 0,
        criticVerdict: "escalate_owner",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        blockedKind: "none",
        blockedReason: "",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: "t_hold",
        projectId: "proj_atlas",
        milestoneId: null,
        title: "Waiting dep",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_builder",
        ownerKind: "agent",
        stage: "blocked",
        priority: 2,
        progressPct: 20,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 0,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 2,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        blockedKind: "gm_dependency_hold",
        blockedReason: "Waiting on prerequisite",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      {
        id: "t_gmrev",
        projectId: "proj_nova",
        milestoneId: null,
        title: "GM review item",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_reviewer",
        ownerKind: "agent",
        stage: "review",
        priority: 1,
        progressPct: 90,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 0,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 2,
        riskLevel: "medium",
        approvalSource: "none",
        reviewLane: "executive_review",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: Date.now(),
        autoRevisionCount: 0,
        criticVerdict: "revise",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        blockedKind: "none",
        blockedReason: "",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    snap.escalations = [
      {
        id: "esc_t1",
        projectId: "proj_atlas",
        taskId: "t_esc",
        workerThreadId: null,
        level: "human",
        obstacleSummary: "Need device",
        rawDetails: "",
        attempts: [],
        l1Attempts: 0,
        l2Attempts: 1,
        plainSummary: "Need device",
        whyHumanNeeded: "Physical check",
        recommendedAction: "Connect",
        choices: ["Connect"],
        researchStatus: "idle",
        researchThreadId: null,
        researchSolutions: [],
        resolutionSummary: "",
        resolvedBy: "none",
        levelEnteredAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];

    const onFilterProject = vi.fn();
    const view = renderSlot(
      { component: DeskMonitor },
      { snapshot: snap, selectedProject: null, locale: "ar", onInspectTask: vi.fn(), onOpenProjectGm: vi.fn(), onFilterProject },
      { pluginId: "command-center" },
    );
    const pulse = view.container.querySelector(".cc-pulse-strip")?.textContent ?? "";
    expect(pulse).toContain("بانتظارك: 1");
    expect(pulse).toContain("مؤجّل (GM): 1");
    expect(pulse).toContain("متوقف: 0");
    expect(pulse).toContain("مراجعة GM: 1");
    const filterBar = view.container.querySelector(".cc-proj-filter-bar")?.textContent ?? "";
    expect(filterBar).toContain("الكل (2 مشاريع)");
    expect(filterBar).toContain("1 بانتظارك");
    expect(filterBar).toContain("1 مراجعة GM");
    view.getByRole("button", { name: /Atlas.*بانتظارك/ }).click();
    expect(onFilterProject).toHaveBeenCalledWith("proj_atlas");
    view.getByRole("button", { name: /الكل \(2 مشاريع\)/ }).click();
    expect(onFilterProject).toHaveBeenCalledWith(null);
    expect(view.container.querySelector("[data-project-group='proj_atlas']")?.textContent).toContain("مؤجّل GM: 1");
    expect(view.container.querySelector("[data-project-group='proj_atlas']")?.textContent).toContain("محادثة GM");
    view.lifecycle.unmount();
  });

  it("ReviewDrawer offers persistent agent seat chat even when task is null", () => {
    const snap = emptyBoardSnapshot(Date.now());
    const builder = snap.seats.find((s) => s.id === "seat_builder")!;
    const view = renderSlot(
      { component: ReviewDrawer },
      {
        task: null,
        seat: builder,
        seats: snap.seats,
        seatThreads: [],
        selectedProjectId: "proj_atlas",
        subtasks: [],
        evidence: [],
        pipeline: null,
        locale: "ar",
      },
      { pluginId: "command-center" },
    );
    expect(view.getByRole("tablist")).toBeTruthy();
    expect(view.container.querySelectorAll("select").length).toBe(0);
    expect(view.getAllByRole("button", { name: /بدء محادثة Builder/ }).length).toBeGreaterThanOrEqual(1);
    view.lifecycle.unmount();
  });
});
