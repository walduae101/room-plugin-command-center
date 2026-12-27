// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { experimental_scanPublicSdkOnly } from "@cloudroom-dev/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { TeamStudio } from "../src/app/TeamStudio";
import { ClarificationCards } from "../src/app/ClarificationCards";
import { DeskMonitor } from "../src/app/DeskMonitor";
import { NeedsYouCard } from "../src/app/NeedsYouCard";
import { ReviewDrawer } from "../src/app/ReviewDrawer";
import {
  emptyBoardSnapshot,
  evaluateHumanOnlyClaim,
} from "../src/shared/model";
import {
  applySnapshot,
  setActiveTab,
  setGmAutoStartProjectId,
  setGmChatScope,
  setPlanView,
  setSelectedProjectId,
} from "../src/app/store";
import { GmChatFixedTab } from "../app";

describe("Command Center v2 frontend & compliance", () => {
  it("registers navPanel with 2 fixedTabs (GM Chat & Agent Inspector) and thread header badge", async () => {
    const app = await loadPluginApp(() => import("../app"));
    expect(app.navPanels.length).toBe(1);
    expect(app.navPanels[0]?.path).toBe("command-center");
    expect(app.navPanels[0]?.title).toBe("Command Center");
    expect(app.navPanels[0]?.fixedTabs?.map((t) => t.id)).toEqual([
      "gm-chat",
      "agent-inspector",
    ]);
  });

  it("renders TeamStudio SVG desks with real status indicators and handles desk selection", () => {
    const snap = emptyBoardSnapshot(100);
    snap.tasks.push({
      id: "t1",
      projectId: "proj_1",
      milestoneId: null,
      title: "Build SVG studio",
      targetOutcome: "Render live team desks",
      description: "",
      assignedSeatId: "seat_builder",
      ownerKind: "agent",
      stage: "doing",
      priority: 1,
      progressPct: 65,
      pipelineTemplateId: "pipe_standard",
      currentStepIndex: 1,
      activeThreadId: "thr_1",
      environmentId: "env_1",
      branchName: null,
      threadVisibility: "hidden",
      useSwarm: true,
      swarmMaxAgents: 4,
      riskLevel: "low",
      approvalSource: "none",
      reviewLane: "owner",
      approvedBySeatId: null,
      approvalAuditNote: "",
      reviewLaneEnteredAt: null,
      blockedKind: "none",
      blockedReason: "",
      autoRevisionCount: 0,
      criticVerdict: "none",
      criticSummary: "",
      lastHeartbeatAt: null,
      lastError: null,
      humanOnlyReason: null,
      humanOnlyJustification: "",
      createdAt: 100,
      updatedAt: 100,
    });

    const onSelect = vi.fn();
    const { getByRole, getByText } = render(
      <TeamStudio
        seats={snap.seats}
        tasks={snap.tasks}
        subtasks={snap.subtasks}
        threadsById={new Map()}
        locale="en"
        selectedSeatId={null}
        onSelectSeat={onSelect}
      />,
    );

    expect(getByRole("img")).toBeTruthy();
    expect(getByText("(65%)")).toBeTruthy();
    const builderDesk = getByRole("button", {
      name: /Builder, Implementation Engineer, WORKING, 65%/i,
    });
    fireEvent.click(builderDesk);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("enforces anti-slop CSS rules, dedicated scroll viewport, mobile 48px targets, logical RTL properties, and reduced motion", () => {
    const css = readFileSync(path.resolve(__dirname, "../app.css"), "utf-8");
    const lower = css.toLowerCase();
    expect(lower).not.toContain("instrument serif");
    expect(lower).not.toContain("#f4f1ea");
    expect(lower).not.toContain("#f5f2eb");
    expect(lower).not.toContain("#faf8f5");
    expect(lower).not.toContain("animate-ping");
    expect(css).not.toMatch(/border-left:\s*[3-9]px/i);
    expect(css).not.toMatch(/border-inline-start:\s*[3-9]px/i);
    expect(css).toContain("inset-inline-start: 0");
    expect(css).toContain("min-height: 48px");
    expect(css).toContain("overflow-y: auto;");
    expect(css).toContain(".cc-app-main");
    expect(css).toContain(".cc-milestone-group");
    expect(css).toContain(".cc-step-stepper");
    expect(css).toContain(".cc-ltr-num");
    expect(css).toContain(".cc-mission-bar");
    expect(css).toContain(".cc-desk-grid");
    expect(css).toContain("direction: ltr;");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".cc-gm-exec-frame");
    expect(css).toContain(".cc-gm-exec-chatbox");
    expect(css).toContain("@keyframes ccGoldFrameSheen");
    const reducedBlock = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reducedBlock).toContain(".cc-gm-exec-sheen::before");
    expect(reducedBlock).toContain(".cc-gm-exec-chatbox::before");
    expect(reducedBlock).toContain(".cc-gm-crown-badge");
    expect(reducedBlock).toContain(".cc-btn-gm-exec::after");
  });

  it("renders ClarificationCards with Accept all recommendations button that selects recommended options", () => {
    const { getByRole } = renderSlot(
      { component: ClarificationCards },
      {
        locale: "ar",
        projects: [
          {
            projectId: "proj_1",
            name: "Atlas",
            kind: "standard",
            gitRemoteUrl: null,
            sourcePath: null,
            ultimateGoal: "Ship game",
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
            hasDesignReference: false,
            intakeStatus: "awaiting_answers",
            autonomyMode: "supervised",
            autoApproveMaxRisk: "medium",
            maxConcurrentSwarms: 3,
            maxAutoRevisions: 2,
            pausedByOwner: false,
            autoPublishSiteOnMilestone: false,
            projectGmOpsThreadId: null,
            autoResearchBeforeHuman: true,
            updatedAt: 100,
          },
        ],
        cards: [
          {
            id: "dec_1",
            projectId: "proj_1",
            taskId: null,
            prompt: "Choose target",
            choices: ["Web", "Android"],
            recommendedChoices: ["Web"],
            recommendation: "Start with Web",
            selectionMode: "single",
            allowManual: true,
            category: "requirements",
            blocking: true,
            designOptions: [],
            appliedChoice: null,
            selectedChoices: [],
            manualAnswer: null,
            status: "open",
            answer: null,
            createdAt: 100,
            answeredAt: null,
          },
          {
            id: "dec_design",
            projectId: "proj_1",
            taskId: null,
            prompt: "Pick UI direction",
            choices: ["Minimal", "Friendly", "Compact"],
            recommendedChoices: ["Minimal"],
            recommendation: "Continuing with Minimal",
            selectionMode: "single",
            allowManual: true,
            category: "design",
            blocking: false,
            designOptions: [
              {
                id: "opt1",
                title: "Minimal",
                concept: "Calm layout",
                layout: "Rail + main",
                palette: ["#181818", "#6448a8"],
                uxStrengths: "Clear",
                tradeoffs: "Sparse",
                tags: ["minimal"],
                recommended: true,
              },
              {
                id: "opt2",
                title: "Friendly",
                concept: "Rounded cards",
                layout: "Grid",
                palette: ["#222224", "#10a37f"],
                uxStrengths: "Warm",
                tradeoffs: "Taller",
                tags: ["cards"],
                recommended: false,
              },
              {
                id: "opt3",
                title: "Compact",
                concept: "Dense tables",
                layout: "Split",
                palette: ["#111115", "#4d88f7"],
                uxStrengths: "Fast scan",
                tradeoffs: "Tighter",
                tags: ["compact"],
                recommended: false,
              },
            ],
            appliedChoice: "Minimal",
            selectedChoices: [],
            manualAnswer: null,
            status: "open",
            answer: null,
            createdAt: 101,
            answeredAt: null,
          },
        ],
      },
      { pluginId: "command-center" },
    );

    const acceptBtn = getByRole("button", { name: "اعتمد كل التوصيات وابدأ فوراً" });
    fireEvent.click(acceptBtn);
    expect(getByRole("radio", { name: /Web/i }).getAttribute("aria-checked")).toBe("true");
    expect(getByRole("radio", { name: /Minimal/i }).getAttribute("aria-checked")).toBe("true");
    expect(getByRole("button", { name: /إرسال \(2\)/ })).toBeTruthy();
  });

  it("renders NeedsYouCard with top 3 research solutions, research button, and collapsed trail", () => {
    const { getByText, getByRole } = renderSlot(
      { component: NeedsYouCard },
      {
        locale: "ar",
        taskTitle: "T3.2: اختبار الحمل الإنتاجي",
        projectName: "Atlas",
        escalation: {
          id: "esc_1",
          projectId: "proj_1",
          taskId: "t1",
          workerThreadId: "thr_1",
          level: "human",
          obstacleSummary: "Port 22 closed",
          rawDetails: "TCP failed",
          attempts: [
            { level: "project_gm", summary: "Checked credentials", action: "escalated_to_executive", createdAt: 1 },
          ],
          l1Attempts: 1,
          l2Attempts: 1,
          plainSummary: "يلزم فتح منفذ SSH مؤقتاً أو الاعتماد على اختبار محلي.",
          whyHumanNeeded: "صلاحية جدار الحماية بيد المالك فقط.",
          recommendedAction: "فتح المنفذ مؤقتاً",
          choices: [],
          researchStatus: "ready",
          researchThreadId: null,
          researchSolutions: [
            {
              rank: 1,
              title: "فتح المنفذ مؤقتاً",
              plainSummary: "أسرع وأكثر أماناً لمدة 15 دقيقة.",
              pros: "حل كامل",
              cons: "إجراء دقيقة",
              effort: "1د",
              risk: "low",
              confidence: 92,
              executionPlan: "Scoped SSH rule",
              recommended: true,
            },
            {
              rank: 2,
              title: "استخدام Bastion",
              plainSummary: "بدون فتح منفذ عام.",
              pros: "أمان أعلى",
              cons: "خطوات إضافية",
              effort: "10د",
              risk: "low",
              confidence: 84,
              executionPlan: "OCI Bastion",
              recommended: false,
            },
            {
              rank: 3,
              title: "التأجيل المؤقت",
              plainSummary: "استمرار المهام الأخرى الآن.",
              pros: "صفر مخاطرة",
              cons: "تأخير الإطلاق",
              effort: "0د",
              risk: "low",
              confidence: 78,
              executionPlan: "Defer",
              recommended: false,
            },
          ],
          resolutionSummary: "",
          resolvedBy: "none",
          levelEnteredAt: 100,
          createdAt: 100,
          updatedAt: 100,
        },
      },
      { pluginId: "command-center" },
    );

    expect(getByText("التوصية الأفضل")).toBeTruthy();
    expect(getByText("فتح المنفذ مؤقتاً")).toBeTruthy();
    expect(getByText("استخدام Bastion")).toBeTruthy();
    expect(getByText("التأجيل المؤقت")).toBeTruthy();
    expect(getByRole("button", { name: "تعميق البحث" })).toBeTruthy();
  });

  it("collapses long technical evidence and subtasks inside ReviewDrawer by default", () => {
    const snap = emptyBoardSnapshot(100);
    const { container, getAllByText } = renderSlot(
      { component: ReviewDrawer },
      {
        locale: "ar",
        seat: snap.seats[1]!,
        pipeline: snap.pipelines[0]!,
        subtasks: [
          {
            id: "sub_1",
            taskId: "t_1",
            title: "Subtask 1",
            ownerKind: "agent",
            assignedSeatId: "seat_builder",
            status: "todo",
            progressPct: 0,
            evidenceSummary: "",
            humanOnlyReason: null,
            humanOnlyJustification: "",
            orderIndex: 0,
            createdAt: 100,
            updatedAt: 100,
          },
        ],
        evidence: [
          {
            id: "ev_1",
            taskId: "t_1",
            subtaskId: null,
            authorSeatId: "seat_qa",
            kind: "report",
            summary: "200 OK across endpoints",
            details: "SHA-256: 689a29ac05f32755cd030cb58a925768a5be7bff86a07de05ce7870ef633465a",
            attachments: [],
            highlights: [],
            caveats: [],
            createdAt: 100,
          },
        ],
        task: {
          id: "t_1",
          projectId: "proj_1",
          milestoneId: null,
          title: "T3.2: اختبار الحمل",
          targetOutcome: "توثيق السعة القصوى",
          description: "",
          assignedSeatId: "seat_architect",
          ownerKind: "agent",
          stage: "review",
          priority: 1,
          progressPct: 90,
          pipelineTemplateId: "pipe_standard",
          currentStepIndex: 3,
          activeThreadId: null,
          environmentId: null,
          branchName: null,
          threadVisibility: "hidden",
          useSwarm: true,
          swarmMaxAgents: 4,
          riskLevel: "low",
          approvalSource: "none",
          reviewLane: "owner",
          approvedBySeatId: null,
          approvalAuditNote: "",
          reviewLaneEnteredAt: null,
          blockedKind: "none",
          blockedReason: "",
          autoRevisionCount: 0,
          criticVerdict: "none",
          criticSummary: "",
          lastHeartbeatAt: null,
          lastError: null,
          humanOnlyReason: null,
          humanOnlyJustification: "",
          createdAt: 100,
          updatedAt: 100,
        },
      },
      { pluginId: "command-center" },
    );

    expect(getAllByText("200 OK across endpoints").length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector(".cc-ev-summary-block .cc-hero-goal-text")?.textContent).toBe(
      "200 OK across endpoints",
    );
    const details = container.querySelector("details.cc-calm-details");
    expect(details).toBeTruthy();
    expect(details?.hasAttribute("open")).toBe(false);
  });

  it("renders DeskMonitor with autonomy controls, pause button, and attention dock", () => {
    const snap = emptyBoardSnapshot(100);
    snap.projects.push({
      projectId: "proj_1",
      name: "Atlas",
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "Ship release cleanly",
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
      hasDesignReference: false,
      intakeStatus: "running",
      autonomyMode: "autopilot_gated",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    });
    const { getByRole } = renderSlot(
      { component: DeskMonitor },
      {
        snapshot: snap,
        selectedProject: snap.projects[0]!,
        locale: "ar",
        onInspectTask: vi.fn(),
      },
      { pluginId: "command-center" },
    );
    expect(getByRole("heading", { name: "Atlas", level: 2 })).toBeTruthy();
    expect(getByRole("button", { name: "طيار آلي + بوابات" }).getAttribute("aria-pressed")).toBe("true");
    expect(getByRole("button", { name: "إيقاف مؤقت للكل" })).toBeTruthy();
    expect(getByRole("button", { name: "تحديث الموجز" })).toBeTruthy();
  });

  it("makes entire project card a single clickable button (no nested buttons) and evaluates human-only claims accurately", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push({
      projectId: "proj_no_goal",
      name: "Barq",
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "",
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
      hasDesignReference: false,
      intakeStatus: "idle",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    });

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        focusGmProject: (input: unknown) => ({
          snapshot: {
            ...snap,
            focusedProjectId: (input as { projectId?: string | null })?.projectId ?? null,
          },
        }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
      },
    });

    fireEvent.click(await slot.findByRole("tab", { name: "المشاريع" }));
    const cardBtns = await slot.findAllByRole("button", { name: /Barq/i });
    const cardBtn = cardBtns.find(
      (el) =>
        el.classList.contains("cc-project-card") ||
        el.classList.contains("cc-idle-project-chip"),
    );
    expect(cardBtn).toBeTruthy();
    expect(cardBtn!.querySelector("button")).toBeNull();
    fireEvent.click(cardBtn!);
    // Unconfigured project card lands straight on Plan -> Ultimate goal input
    expect(await slot.findByLabelText("الهدف النهائي للمشروع")).toBeTruthy();
    slot.lifecycle.unmount();

    // Real Atlas Arabic/English audit checks
    expect(
      evaluateHumanOnlyClaim({
        title: "T3.1-LIVE: تنفيذ الترقية الحية على CloudHost المضيف ورفع OCI Object Storage",
        targetOutcome: "التحقق الحي من /api/downloads وإغلاق SSH 22",
      }).verdict,
    ).toBe("mixed_needs_split");

    expect(
      evaluateHumanOnlyClaim({
        title: "تشغيل حزمة Windows العامة من مجلد نظيف واختبار اللعب الحي",
      }).verdict,
    ).toBe("ai_doable");

    expect(
      evaluateHumanOnlyClaim({
        title: "تثبيت حزمة Android 2.0.5 Release الموقّعة على هاتفين وجهاز Android TV",
      }).verdict,
    ).toBe("confirmed_human");

    expect(
      evaluateHumanOnlyClaim({
        title: "اختبار دورة كاملة + تنقل ريموت TV على شبكتين مختلفتين",
      }).verdict,
    ).toBe("confirmed_human");
  });

  it("supports per-project agent model selections in Settings and Pre-Autopilot Plan drawer (even without a goal)", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push(
      {
        projectId: "proj_a",
        name: "Alpha",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "",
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
        hasDesignReference: false,
        intakeStatus: "idle",
        autonomyMode: "supervised",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 100,
      },
      {
        projectId: "proj_b",
        name: "Beta",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Existing goal",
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
        hasDesignReference: false,
        intakeStatus: "idle",
        autonomyMode: "supervised",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 100,
      },
    );
    // Global default pool on Builder so "Copy default" button is visible when empty
    snap.seats = snap.seats.map((s) =>
      s.id === "seat_builder"
        ? {
            ...s,
            modelMode: "custom",
            modelPool: [
              { providerId: "codex", model: "gpt-6-luna", reasoningLevel: "high" },
            ],
          }
        : s,
    );
    snap.focusedProjectId = "proj_a";

    const upsertCalls: Array<Record<string, unknown>> = [];
    const resetCalls: Array<Record<string, unknown>> = [];
    let liveSnap = { ...snap };
    applySnapshot(liveSnap);
    setSelectedProjectId("proj_a");
    setActiveTab("plan");
    setPlanView("list");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: liveSnap }),
        focusGmProject: (input: unknown) => {
          liveSnap = {
            ...liveSnap,
            focusedProjectId: (input as { projectId?: string | null })?.projectId ?? null,
          };
          return { snapshot: liveSnap };
        },
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        upsertProjectSeatOverride: (input: unknown) => {
          const p = input as {
            projectId: string;
            seatId: string;
            modelMode?: "inherit" | "auto" | "custom";
            modelPool?: Array<{ providerId: string; model: string; reasoningLevel: string }>;
            poolStrategy?: "priority_fallback" | "round_robin";
            permissionMode?: string | null;
          };
          upsertCalls.push(p as unknown as Record<string, unknown>);
          const existing = liveSnap.projectSeatOverrides.find(
            (o) => o.projectId === p.projectId && o.seatId === p.seatId,
          );
          const next = {
            projectId: p.projectId,
            seatId: p.seatId,
            modelMode: p.modelMode ?? existing?.modelMode ?? "inherit",
            modelPool: p.modelPool ?? existing?.modelPool ?? [],
            poolStrategy: p.poolStrategy ?? existing?.poolStrategy ?? "priority_fallback",
            permissionMode:
              p.permissionMode !== undefined
                ? p.permissionMode
                : (existing?.permissionMode ?? null),
            updatedAt: Date.now(),
          };
          liveSnap = {
            ...liveSnap,
            projectSeatOverrides: [
              ...liveSnap.projectSeatOverrides.filter(
                (o) => !(o.projectId === p.projectId && o.seatId === p.seatId),
              ),
              next,
            ],
          };
          return { snapshot: liveSnap };
        },
        resetProjectSeatOverrides: (input: unknown) => {
          const p = input as { projectId: string; seatId?: string };
          resetCalls.push(p as unknown as Record<string, unknown>);
          liveSnap = {
            ...liveSnap,
            projectSeatOverrides: liveSnap.projectSeatOverrides.filter((o) =>
              p.seatId ? !(o.projectId === p.projectId && o.seatId === p.seatId) : o.projectId !== p.projectId,
            ),
          };
          return { snapshot: liveSnap };
        },
      },
    });

    // 1. Pre-Autopilot drawer in Plan tab on Alpha (no ultimate goal yet!)
    const pView = within(slot.container);
    fireEvent.click(await pView.findByRole("tab", { name: "الخطة" }));
    await pView.findByRole("heading", { name: "Alpha", level: 2 });
    const toggleBtn = await pView.findByRole("button", {
      name: "تخصيص نماذج المشروع قبل التشغيل",
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(await pView.findByText("مدير المشروع (GM)")).toBeTruthy();

    // Switch Builder accordion open in project override panel, set custom, and copy default pool
    const editBtns = await pView.findAllByRole("button", { name: "تعديل" });
    fireEvent.click(editBtns[1]!); // Architect=0, Builder=1
    fireEvent.click(await pView.findByRole("button", { name: "مخصص للمشروع" }));
    const copyBtn = await pView.findByRole("button", { name: "نسخ من الافتراضي" });
    fireEvent.click(copyBtn);
    expect(upsertCalls.some((c) => c.projectId === "proj_a" && c.seatId === "seat_builder")).toBe(true);

    // 2. Settings tab opens on Project Overrides sub-tab (since proj_a is selected)
    fireEvent.click(await pView.findByRole("tab", { name: "الإعدادات" }));
    expect(await pView.findByText("نماذج وكلاء المشروع")).toBeTruthy();
    expect(await pView.findByLabelText("اختر المشروع لتخصيص وكلائه")).toBeTruthy();

    const resetBtn = await pView.findByRole("button", { name: "إعادة الكل للافتراضي" });
    fireEvent.click(resetBtn);
    expect(resetCalls).toEqual([{ projectId: "proj_a" }]);

    // Switching to Default models sub-tab shows Global Default Agent Model Pools
    fireEvent.click(await pView.findByRole("tab", { name: "النماذج الافتراضية" }));
    expect(await pView.findByText(/النماذج الافتراضية للوكلاء/)).toBeTruthy();

    // Switching to Taste & automation sub-tab works cleanly
    fireEvent.click(await pView.findByRole("tab", { name: "الذوق والأتمتة" }));
    expect(await pView.findByText(/تفضيلات الذوق الفعّالة/)).toBeTruthy();

    slot.lifecycle.unmount();
  });

  it("renders v5.0 Focus triage (batch approve, evidence line, orphaned blocked), active-first Projects, and collapsed subtasks in Plan", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push(
      {
        projectId: "proj_act",
        name: "Orbit",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship v5.12",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "supervised",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 100,
      },
      {
        projectId: "proj_idle",
        name: "Barq",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "",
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
        hasDesignReference: false,
        intakeStatus: "idle",
        autonomyMode: "supervised",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 100,
      },
    );
    snap.tasks.push(
      {
        id: "t_rev1",
        projectId: "proj_act",
        milestoneId: null,
        title: "فحص التحديث",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "review",
        priority: 1,
        progressPct: 90,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 3,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "t_rev2",
        projectId: "proj_act",
        milestoneId: null,
        title: "فحص النسخ الاحتياطي",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "review",
        priority: 1,
        progressPct: 90,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 3,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 101,
        updatedAt: 101,
      },
      {
        id: "t_blk",
        projectId: "proj_act",
        milestoneId: null,
        title: "مهمة متوقفة يتيمة",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_builder",
        ownerKind: "agent",
        stage: "blocked",
        priority: 1,
        progressPct: 30,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 1,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "high",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: "Worker stopped cleanly",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 102,
        updatedAt: 102,
      },
    );
    snap.evidence.push({
      id: "ev_rev1",
      taskId: "t_rev1",
      subtaskId: null,
      authorSeatId: "seat_qa",
      kind: "report",
      summary: "نجحت كل اختبارات v5.12 بنسبة 100%",
      details: "",
      attachments: [],
      highlights: [],
      caveats: [],
      createdAt: 200,
    });
    snap.subtasks.push(
      {
        id: "s1",
        taskId: "t_rev1",
        title: "فرعية أولى",
        ownerKind: "agent",
        assignedSeatId: null,
        status: "done",
        progressPct: 100,
        evidenceSummary: "",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        orderIndex: 0,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "s2",
        taskId: "t_rev1",
        title: "فرعية ثانية",
        ownerKind: "agent",
        assignedSeatId: null,
        status: "todo",
        progressPct: 0,
        evidenceSummary: "",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        orderIndex: 1,
        createdAt: 101,
        updatedAt: 101,
      },
    );
    snap.focusedProjectId = null;
    applySnapshot(snap);
    setSelectedProjectId(null);
    setActiveTab("focus");
    setPlanView("list");

    const batchCalls: Array<unknown> = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        focusGmProject: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        approveTasksBatch: (input: unknown) => {
          batchCalls.push(input);
          return { approvedIds: ["t_rev1", "t_rev2"], failedIds: [], snapshot: snap };
        },
      },
    });

    const view = within(slot.container);
    // Focus badge = 2 review + 1 orphaned blocked = 3 (grouped inside project command group)
    const focusTab = await view.findByRole("tab", { name: /الآن/ });
    expect(focusTab.textContent).toContain("3");
    expect(
      await view.findByText(
        (_content, node) =>
          Boolean(node?.classList.contains("cc-pill")) &&
          node?.textContent?.replace(/\s+/g, " ").trim() === "بانتظارك: 3",
      ),
    ).toBeTruthy();
    expect(await view.findByText("نجحت كل اختبارات v5.12 بنسبة 100%")).toBeTruthy();
    expect(await view.findByText("مهمة متوقفة يتيمة")).toBeTruthy();
    const batchBtn = await view.findByRole("button", { name: "اعتماد الكل (2)" });
    fireEvent.click(batchBtn);
    expect(batchCalls).toEqual([{ taskIds: ["t_rev1", "t_rev2"] }]);

    // Projects tab separates Active projects from collapsed idle projects
    fireEvent.click(await view.findByRole("tab", { name: "المشاريع" }));
    expect(await view.findByText("المشاريع النشطة (1)")).toBeTruthy();
    expect(await view.findByText("مشاريع بدون هدف (1)")).toBeTruthy();

    // Plan tab shows collapsed subtasks by default and expands on click
    fireEvent.click(await view.findByRole("tab", { name: "الخطة" }));
    const subToggle = await view.findByRole("button", { name: /المهام الفرعية \(1\/2\)/ });
    expect(subToggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("فرعية أولى")).toBeNull();
    fireEvent.click(subToggle);
    expect(await view.findByText("فرعية أولى")).toBeTruthy();

    slot.lifecycle.unmount();
  });

  it("keeps open design cards out of Settings, renders visual preview + lightbox in Focus, and shows reference uploader in Plan before Autopilot", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push({
      projectId: "proj_nova",
      name: "Nova",
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "",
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
      hasDesignReference: false,
      intakeStatus: "idle",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    });
    snap.decisions.push({
      id: "dec_nova",
      projectId: "proj_nova",
      taskId: null,
      prompt: "أي بداية تفضل لنوفا؟",
      choices: ["رفيق البرّ", "دروب المطر", "سَمر الصحراء"],
      recommendedChoices: ["رفيق البرّ"],
      recommendation: "يتابع الفريق بالخيار الموصى به حالياً.",
      selectionMode: "single",
      allowManual: true,
      category: "design",
      blocking: false,
      designOptions: [
        {
          id: "opt_r",
          title: "رفيق البرّ",
          concept: "شعار نوفا بوجه مبتسم وسط كثبان عند الشروق",
          layout: "شريط جانبي + بطاقات",
          palette: ["#f5c592", "#e07a5f", "#185348", "#faf8f5"],
          uxStrengths: "ودي وواضح",
          tradeoffs: "",
          tags: ["friendly", "rtl"],
          recommended: true,
        },
        {
          id: "opt_d",
          title: "دروب المطر",
          concept: "خطوط تضاريس خضراء ومسار مرسوم",
          layout: "عمودين منقسم",
          palette: ["#c46a4a", "#9ecbb9", "#185348", "#f3f4f6"],
          uxStrengths: "غني بصرياً",
          tradeoffs: "",
          tags: ["map", "split"],
          recommended: false,
        },
        {
          id: "opt_s",
          title: "سَمر الصحراء",
          concept: "شخصيتان تحت الهلال بألوان ليلية",
          layout: "واجهة جوال",
          palette: ["#a87b70", "#f3f4f6", "#f5c592", "#263248"],
          uxStrengths: "مريح ليلاً",
          tradeoffs: "",
          tags: ["dark", "mobile"],
          recommended: false,
        },
      ],
      appliedChoice: "رفيق البرّ",
      selectedChoices: [],
      manualAnswer: null,
      status: "open",
      answer: null,
      createdAt: 100,
      answeredAt: null,
    });
    snap.focusedProjectId = "proj_nova";
    applySnapshot(snap);
    setSelectedProjectId("proj_nova");
    setActiveTab("focus");
    setPlanView("list");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        focusGmProject: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
      },
    });
    const focusView = within(slot.container);

    // 1. Focus (الآن) shows the non-blocking design card WITH generated SVG reference previews and zero nested buttons
    expect(await focusView.findByText("أي بداية تفضل لنوفا؟")).toBeTruthy();
    const previewImgs = slot.container.querySelectorAll("img.cc-design-preview-img");
    expect(previewImgs.length).toBe(3);
    expect(previewImgs[0]?.getAttribute("src") ?? "").toContain("data:image/svg+xml");
    const selectBtns = slot.container.querySelectorAll(".cc-design-select-btn");
    expect(selectBtns.length).toBe(3);
    for (const btn of selectBtns) {
      expect(btn.querySelector("button")).toBeNull();
    }

    // Lightbox opens via Zoom button via Portal in document.body and closes on Escape
    const zoomBtn = await focusView.findByRole("button", { name: "تكبير معاينة رفيق البرّ" });
    fireEvent.click(zoomBtn);
    expect(await within(document.body).findByRole("dialog", { name: "رفيق البرّ" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // 2. Plan (الخطة) displays universal project references toolbar before Autopilot even with empty goal
    fireEvent.click(await focusView.findByRole("tab", { name: "الخطة" }));
    expect(await focusView.findByRole("button", { name: "+ ملفات" })).toBeTruthy();
    expect(await focusView.findByRole("button", { name: "+ رابط" })).toBeTruthy();
    expect(await focusView.findByRole("button", { name: "+ ملاحظة" })).toBeTruthy();

    // 3. Settings (الإعدادات) does NOT show open questions, manual question composer, or human-only steps
    fireEvent.click(await focusView.findByRole("tab", { name: "الإعدادات" }));
    await focusView.findByText("نماذج وكلاء المشروع");
    expect(focusView.queryByText("أي بداية تفضل لنوفا؟")).toBeNull();
    expect(focusView.queryByText("إضافة سؤال أو قرار جديد")).toBeNull();
    expect(focusView.queryByText(/أسئلة مفتوحة/)).toBeNull();
    expect(focusView.queryByText(/خطوات المالك اليدوية/)).toBeNull();

    slot.lifecycle.unmount();
  });

  it("unifies pending human-only steps into Focus (الآن), updates tab badge, supports handoff & mark done, and keeps Settings clean", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push({
      projectId: "proj_h",
      name: "Atlas",
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "Ship release",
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
      hasDesignReference: false,
      intakeStatus: "running",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    });
    snap.tasks.push(
      {
        id: "t_human_ai",
        projectId: "proj_h",
        milestoneId: null,
        title: "رفع حزمة ZIP64 إلى OCI Object Storage",
        targetOutcome: "Upload artifact",
        description: "",
        assignedSeatId: null,
        ownerKind: "human",
        stage: "backlog",
        priority: 1,
        progressPct: 0,
        pipelineTemplateId: "pipe_quick",
        currentStepIndex: 0,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: false,
        swarmMaxAgents: 4,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: "t_parent_agent",
        projectId: "proj_h",
        milestoneId: null,
        title: "T4.1: جولة اختبار الأجهزة",
        targetOutcome: "Hardware QA",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "doing",
        priority: 1,
        progressPct: 40,
        pipelineTemplateId: "pipe_quick",
        currentStepIndex: 0,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 101,
        updatedAt: 101,
      },
    );
    snap.subtasks.push({
      id: "sub_hw",
      taskId: "t_parent_agent",
      title: "تثبيت حزمة Android على هاتفين وجهاز Android TV",
      ownerKind: "human",
      assignedSeatId: null,
      status: "todo",
      progressPct: 0,
      evidenceSummary: "",
      humanOnlyReason: "physical_device_or_hardware",
      humanOnlyJustification: "Needs physical phone and TV.",
      orderIndex: 0,
      createdAt: 102,
      updatedAt: 102,
    });
    snap.focusedProjectId = "proj_h";
    let liveSnap = { ...snap };
    const handoffCalls: Array<Record<string, unknown>> = [];
    const subtaskUpdates: Array<Record<string, unknown>> = [];
    applySnapshot(liveSnap);
    setSelectedProjectId("proj_h");
    setActiveTab("focus");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: liveSnap }),
        focusGmProject: () => ({ snapshot: liveSnap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        handoffTaskToAgent: (input: unknown) => {
          handoffCalls.push(input as Record<string, unknown>);
          liveSnap = {
            ...liveSnap,
            tasks: liveSnap.tasks.map((t) =>
              t.id === (input as { taskId: string }).taskId
                ? { ...t, ownerKind: "agent" as const }
                : t,
            ),
          };
          return { snapshot: liveSnap };
        },
        updateSubtask: (input: unknown) => {
          subtaskUpdates.push(input as Record<string, unknown>);
          liveSnap = {
            ...liveSnap,
            subtasks: liveSnap.subtasks.map((s) =>
              s.id === (input as { id: string }).id
                ? { ...s, status: "done" as const }
                : s,
            ),
          };
          return { snapshot: liveSnap };
        },
      },
    });

    const view = within(slot.container);
    // Focus tab badge equals 2 (1 human task + 1 human subtask)
    const focusTab = await view.findByRole("tab", { name: /الآن/ });
    expect(focusTab.textContent).toContain("2");
    expect(await view.findByText("يحتاجك الآن (2)")).toBeTruthy();
    expect(await view.findByText("رفع حزمة ZIP64 إلى OCI Object Storage")).toBeTruthy();
    expect(await view.findByText("تثبيت حزمة Android على هاتفين وجهاز Android TV")).toBeTruthy();
    expect(await view.findByRole("button", { name: "تحويل كل ما يستطيع AI تنفيذه (1)" })).toBeTruthy();

    // Handoff button triggers RPC
    const handoffBtns = await view.findAllByRole("button", { name: "تحويل للوكيل" });
    fireEvent.click(handoffBtns[0]!);
    expect(handoffCalls).toEqual([{ taskId: "t_human_ai", convertSubtasks: true }]);

    // Mark done on subtask triggers RPC
    const doneBtn = await view.findByRole("button", { name: "إنجاز" });
    fireEvent.click(doneBtn);
    expect(subtaskUpdates).toEqual([{ id: "sub_hw", status: "done" }]);

    // Settings stays strictly free of human-only steps
    fireEvent.click(await view.findByRole("tab", { name: "الإعدادات" }));
    await view.findByText("نماذج وكلاء المشروع");
    expect(view.queryByText(/خطوات المالك اليدوية/)).toBeNull();
    expect(view.queryByText("لا توجد خطوات يدوية معلّقة.")).toBeNull();

    slot.lifecycle.unmount();
  });

  it("groups all-projects Focus view into colored project sections with icons and renders rich approval evidence", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(200);
    snap.projects.push(
      {
        projectId: "proj_maj",
        name: "Atlas",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship v2",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 200,
      },
      {
        projectId: "proj_sir",
        name: "Pulse",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Zero fees",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 200,
      },
    );
    snap.tasks.push(
      {
        id: "t_maj_rev",
        projectId: "proj_maj",
        milestoneId: null,
        title: "T8.2 · دمج مورد solo",
        targetOutcome: "Build APK",
        description: "",
        assignedSeatId: "seat_builder",
        ownerKind: "agent",
        stage: "review",
        priority: 1,
        progressPct: 90,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 3,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "high",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "escalate_owner",
        criticSummary: "الإطلاق HOLD بانتظار المالك.",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 200,
        updatedAt: 200,
      },
      {
        id: "t_sir_doing",
        projectId: "proj_sir",
        milestoneId: null,
        title: "S1.1 · جرد مسارات التكلفة",
        targetOutcome: "Audit",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "doing",
        priority: 1,
        progressPct: 50,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 2,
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
        blockedKind: "none",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 200,
        updatedAt: 200,
      },
    );
    snap.evidence.push({
      id: "ev_t82",
      taskId: "t_maj_rev",
      subtaskId: null,
      authorSeatId: "seat_builder",
      kind: "report",
      summary: "بناء APK جاهز للمراجعة",
      details: "DETAILS",
      attachments: [
        {
          id: "att_apk",
          kind: "file",
          label: "app-release.apk",
          path: "C:/projects/Atlas/app-release.apk",
          url: null,
          mimeType: null,
          sizeBytes: 5_086_448,
          caption: "",
        },
        {
          id: "att_rep",
          kind: "report",
          label: "REPORT.md",
          path: "C:/projects/Atlas/REPORT.md",
          url: null,
          mimeType: null,
          sizeBytes: 4096,
          caption: "",
        },
      ],
      highlights: ["شهادة التوقيع الرسمية مطابقة.", "نجحت 64 جلسة بلا اتصال."],
      caveats: ["الإطلاق HOLD حتى اعتماد المالك."],
      createdAt: 200,
    });
    applySnapshot(snap);
    setSelectedProjectId(null);
    setActiveTab("focus");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [
            {
              taskId: "t_sir_doing",
              projectId: "proj_sir",
              projectName: "Pulse",
              title: "S1.1 · جرد مسارات التكلفة",
              seatName: "QA Verifier",
              stage: "doing",
              stepLabel: "Verify 3/4",
              useSwarm: true,
              swarmMaxAgents: 2,
              activeThreadId: null,
              descendantCount: 0,
              descendantIds: [],
              elapsedSec: 120,
              lastHeartbeatAt: 200,
              riskLevel: "low",
            },
          ],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: 200,
        }),
        getTaskApprovalPackage: () => ({
          package: {
            taskId: "t_maj_rev",
            projectId: "proj_maj",
            summary: "بناء APK جاهز للمراجعة",
            criticVerdict: "escalate_owner",
            criticSummary: "الإطلاق HOLD بانتظار المالك.",
            highlights: ["شهادة التوقيع الرسمية مطابقة.", "نجحت 64 جلسة بلا اتصال."],
            caveats: ["الإطلاق HOLD حتى اعتماد المالك."],
            attachments: snap.evidence[0]!.attachments,
            workerReplyExcerpt: "",
            diffSummary: { fileCount: 3, additions: 42, deletions: 8 },
            subtaskCounts: { done: 2, total: 2 },
            evidenceCount: 1,
          },
        }),
      },
    });

    const majGroup = await vi.waitFor(() => {
      const el = slot.container.querySelector('[data-project-group="proj_maj"]');
      if (!el) throw new Error("waiting for majGroup");
      return el as HTMLElement;
    });
    const sirGroup = await vi.waitFor(() => {
      const el = slot.container.querySelector('[data-project-group="proj_sir"]');
      if (!el) throw new Error("waiting for sirGroup");
      return el as HTMLElement;
    });
    // Atlas (needs you) renders BEFORE Pulse (running only)
    expect(
      majGroup.compareDocumentPosition(sirGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(await within(majGroup).findByText("app-release.apk")).toBeTruthy();
    expect(within(majGroup).getByText("REPORT.md")).toBeTruthy();
    expect(within(majGroup).getByText("شهادة التوقيع الرسمية مطابقة.")).toBeTruthy();
    expect(within(majGroup).getByText(/الإطلاق HOLD/)).toBeTruthy();
    expect(majGroup.querySelector("bdi[dir='ltr']")?.textContent).toBe("Git");
    expect(majGroup.textContent).toContain("Git: 3 ملف");

    slot.lifecycle.unmount();
  });

  it("passes experimental_scanPublicSdkOnly with zero private dependencies and zero violations", () => {
    const scan = experimental_scanPublicSdkOnly(path.resolve(__dirname, ".."), {
      allow: [
        /^@cloudroom-dev\/plugin-sdk(?:\/.*)?$/,
        /^better-sqlite3$/,
        /^react$/,
        /^react-dom$/,
        /^@radix-ui\/react-popover$/,
        /^sonner$/,
        /^vitest(?:\/.*)?$/,
        /^@testing-library\/react$/,
      ],
    });
    expect(scan.privateDependencies).toEqual([]);
    expect(scan.violations).toEqual([]);
  });

  it("hides GM-managed waiting and recovering blocked tasks from Focus badge in autonomous modes", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(300);
    snap.projects.push(
      {
        projectId: "proj_auto",
        name: "Atlas",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship M8",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 300,
      },
      {
        projectId: "proj_gated",
        name: "Nova",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: null,
        ultimateGoal: "Ship A2",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "autopilot_gated",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 300,
      },
    );
    snap.tasks.push(
      {
        id: "t_hold",
        projectId: "proj_auto",
        milestoneId: null,
        title: "T3.2-LIVE · اختبار الحمل بعد T3.1",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_qa",
        ownerKind: "agent",
        stage: "blocked",
        priority: 1,
        progressPct: 50,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 1,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "low",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "gm_dependency_hold",
        blockedReason: "انتظار مقصود لاكتمال T3.1-LIVE",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: null,
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 300,
        updatedAt: 300,
      },
      {
        id: "t_recover",
        projectId: "proj_gated",
        milestoneId: null,
        title: "A2.1 · معالجة خطأ مؤقت",
        targetOutcome: "",
        description: "",
        assignedSeatId: "seat_builder",
        ownerKind: "agent",
        stage: "blocked",
        priority: 1,
        progressPct: 20,
        pipelineTemplateId: "pipe_standard",
        currentStepIndex: 1,
        activeThreadId: null,
        environmentId: null,
        branchName: null,
        threadVisibility: "hidden",
        useSwarm: true,
        swarmMaxAgents: 4,
        riskLevel: "high",
        approvalSource: "none",
        reviewLane: "owner",
        approvedBySeatId: null,
        approvalAuditNote: "",
        reviewLaneEnteredAt: null,
        blockedKind: "gm_recovering",
        blockedReason: "",
        autoRevisionCount: 0,
        criticVerdict: "none",
        criticSummary: "",
        lastHeartbeatAt: null,
        lastError: "Temporary failure",
        humanOnlyReason: null,
        humanOnlyJustification: "",
        createdAt: 300,
        updatedAt: 300,
      },
    );
    applySnapshot(snap);
    setSelectedProjectId(null);
    setActiveTab("focus");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: 300,
        }),
      },
    });

    const view = within(slot.container);
    const focusTab = await view.findByRole("tab", { name: /الآن/ });
    // Badge must NOT include either GM-managed blocked task
    expect(focusTab.textContent?.trim()).toBe("الآن");
    expect(await view.findByText(/كل شيء يعمل تلقائياً/)).toBeTruthy();
    expect(view.queryByRole("button", { name: "إعادة تشغيل" })).toBeNull();

    const drawer = slot.container.querySelector("details.cc-gm-blocked-drawer");
    expect(drawer).toBeTruthy();
    expect(drawer?.hasAttribute("open")).toBe(false);
    expect(drawer?.textContent).toContain("تحت متابعة GM — مهام مؤجلة وقيد الاسترداد (2)");
    expect(drawer?.textContent).toContain("انتظار متطلبات");
    expect(drawer?.textContent).toContain("قيد استرداد GM");
    expect(drawer?.textContent).toContain("انتظار مقصود لاكتمال T3.1-LIVE");

    slot.lifecycle.unmount();
  });

  it("renders First-Run Onboarding card on empty workspace and English sound names in EN locale", async () => {
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(400);
    snap.locale = "en";
    snap.projects.push({
      projectId: "proj_first",
      name: "Atlas",
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "",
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
      hasDesignReference: false,
      intakeStatus: "idle",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 400,
    });
    applySnapshot(snap);
    setSelectedProjectId(null);
    setActiveTab("focus");

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
      },
    });

    const view = within(slot.container);
    expect(await view.findByText("Welcome to Command Center")).toBeTruthy();
    expect(await view.findByRole("button", { name: "Set first project goal" })).toBeTruthy();
    expect(await view.findByRole("button", { name: "Start Executive GM" })).toBeTruthy();

    const { CC_SOUND_SAMPLES } = await import("../src/shared/sound-catalog");
    for (const kind of ["approval", "escalation", "milestone"] as const) {
      expect(CC_SOUND_SAMPLES[kind]).toHaveLength(10);
      for (const s of CC_SOUND_SAMPLES[kind]) {
        expect(s.nameEn.length).toBeGreaterThan(2);
        expect(s.descEn.length).toBeGreaterThan(4);
      }
    }

    slot.lifecycle.unmount();
  });

  it("switches language via Settings language controls and renders clean EN/AR TeamStudio labels", async () => {
    const { RosterAndDecisions } = await import("../src/app/RosterAndDecisions");
    const snap = emptyBoardSnapshot(500);
    snap.locale = "en";
    const setLocaleSpy = vi.fn((input: unknown) => {
      const { locale } = input as { locale: "ar" | "en" };
      return { snapshot: { ...snap, locale } };
    });

    const settingsSlot = renderSlot(
      { component: RosterAndDecisions },
      {
        seats: snap.seats,
        projectSeatOverrides: [],
        tasteProfile: [],
        projects: [],
        selectedProjectId: null,
        locale: "en",
      },
      {
        pluginId: "command-center",
        rpc: {
          setLocale: setLocaleSpy,
        },
      },
    );
    const settingsView = within(settingsSlot.container);
    const enBtn = settingsView.getByRole("button", { name: "English (LTR)" });
    const arBtn = settingsView.getByRole("button", { name: "العربية (RTL)" });
    expect(enBtn.getAttribute("aria-pressed")).toBe("true");
    expect(arBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(arBtn);
    expect(setLocaleSpy).toHaveBeenCalledWith({ locale: "ar" });
    settingsSlot.lifecycle.unmount();

    const makeTask = (id: string, seatId: string, stage: "doing" | "blocked") => ({
      id,
      projectId: "proj_1",
      milestoneId: null,
      title: `Task ${id}`,
      targetOutcome: "",
      description: "",
      assignedSeatId: seatId,
      ownerKind: "agent" as const,
      stage,
      priority: 1,
      progressPct: stage === "doing" ? 40 : 10,
      pipelineTemplateId: "pipe_standard",
      currentStepIndex: 0,
      activeThreadId: stage === "blocked" ? `thr_${id}` : null,
      environmentId: null,
      branchName: null,
      threadVisibility: "hidden" as const,
      useSwarm: true,
      swarmMaxAgents: 3,
      riskLevel: "low" as const,
      approvalSource: "none" as const,
      reviewLane: "owner" as const,
      approvedBySeatId: null,
      approvalAuditNote: "",
      reviewLaneEnteredAt: null,
      blockedKind: "none" as const,
      blockedReason: "",
      autoRevisionCount: 0,
      criticVerdict: "none" as const,
      criticSummary: "",
      lastHeartbeatAt: null,
      lastError: null,
      humanOnlyReason: null,
      humanOnlyJustification: "",
      createdAt: 500,
      updatedAt: 500,
    });

    const threadsMap = new Map([
      [
        "thr_t_wait",
        { id: "thr_t_wait", status: "waiting", hasPendingInteraction: true },
      ],
    ]);
    const tasksForStudio = [
      makeTask("t_work", "seat_builder", "doing"),
      makeTask("t_wait", "seat_qa", "blocked"),
    ];

    const enStudio = render(
      <TeamStudio
        seats={snap.seats}
        tasks={tasksForStudio}
        subtasks={[]}
        threadsById={threadsMap}
        locale="en"
        selectedSeatId={null}
        onSelectSeat={vi.fn()}
      />,
    );
    expect(enStudio.getAllByText("Working").length).toBeGreaterThan(0);
    expect(enStudio.getAllByText("Needs Input").length).toBeGreaterThan(0);
    expect(enStudio.getAllByText("Idle").length).toBeGreaterThan(0);
    enStudio.unmount();

    const arStudio = render(
      <TeamStudio
        seats={snap.seats}
        tasks={tasksForStudio}
        subtasks={[]}
        threadsById={threadsMap}
        locale="ar"
        selectedSeatId={null}
        onSelectSeat={vi.fn()}
      />,
    );
    expect(arStudio.getAllByText("يعمل الآن").length).toBeGreaterThan(0);
    expect(arStudio.getAllByText("ينتظر قرارك").length).toBeGreaterThan(0);
    expect(arStudio.getAllByText("متاح").length).toBeGreaterThan(0);
    arStudio.unmount();
  });

  it("renders SelfUpdateBar standalone and yields cleanly when chat-personas owns the update bar", async () => {
    const { SelfUpdateBar, UPDATE_BAR_OWNER_KEY } = await import("../src/app/SelfUpdateBar");
    const win = window as unknown as Record<string, unknown>;
    delete win[UPDATE_BAR_OWNER_KEY];

    const snap = emptyBoardSnapshot(600);
    snap.locale = "en";
    applySnapshot(snap);

    const preview = {
      checkedAt: 600,
      hasUpdate: true,
      fromVersion: "1.0.0",
      toVersion: "1.0.2",
      display: "v1.0.2",
      applying: false,
      waitingApproval: false,
      dismissedVersion: null,
      lastError: null,
    };

    const standalone = renderSlot(
      { component: SelfUpdateBar },
      { previewStatus: preview },
      { pluginId: "command-center" },
    );
    expect(standalone.container.textContent).toContain("Update ready");
    expect(standalone.container.textContent).toContain("Command Center v1.0.2");
    expect(standalone.container.textContent).toContain("Update now");
    standalone.lifecycle.unmount();

    win[UPDATE_BAR_OWNER_KEY] = "chat-personas";
    const yielded = renderSlot(
      { component: SelfUpdateBar },
      { previewStatus: preview },
      { pluginId: "command-center" },
    );
    expect(yielded.container.textContent).toBe("");
    yielded.lifecycle.unmount();
    delete win[UPDATE_BAR_OWNER_KEY];
  });

  it("hides Critic needs-you contradiction and primary approve button on executive_review tasks, enables json preview, and collapses >3 files in drawer (v1.0.2)", async () => {
    const { ReviewDrawer } = await import("../src/app/ReviewDrawer");
    const snap = emptyBoardSnapshot(700);
    snap.locale = "ar";
    snap.projects = [
      {
        projectId: "proj_aryoon",
        name: "Aryoon",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: "C:/demo/aryoon",
        ultimateGoal: "Ship cleanly",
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
        hasDesignReference: false,
        intakeStatus: "running",
        autonomyMode: "full_autonomous",
        autoApproveMaxRisk: "medium",
        maxConcurrentSwarms: 3,
        maxAutoRevisions: 2,
        pausedByOwner: false,
        autoPublishSiteOnMilestone: false,
        projectGmOpsThreadId: null,
        autoResearchBeforeHuman: true,
        updatedAt: 700,
      },
    ];
    const task = {
      id: "task_a32",
      projectId: "proj_aryoon",
      milestoneId: null,
      title: "A3.2 · تجهيز تطبيق iPhone وحزمة App Store",
      targetOutcome: "Build iOS",
      description: "",
      assignedSeatId: "seat_qa",
      ownerKind: "agent" as const,
      stage: "review" as const,
      priority: 1,
      progressPct: 30,
      pipelineTemplateId: "pipe_standard",
      currentStepIndex: 3,
      activeThreadId: null,
      environmentId: null,
      branchName: null,
      threadVisibility: "hidden" as const,
      useSwarm: true,
      swarmMaxAgents: 4,
      riskLevel: "critical" as const,
      approvalSource: "none" as const,
      reviewLane: "executive_review" as const,
      approvedBySeatId: null,
      approvalAuditNote: "",
      reviewLaneEnteredAt: 700,
      autoRevisionCount: 0,
      criticVerdict: "escalate_owner" as const,
      criticSummary: "لا يمكن اعتماد المهمة ذاتيًا: Xcode وSwiftPM وEPERM تمنع التحقق بدون Mac.",
      lastHeartbeatAt: null,
      lastError: null,
      blockedKind: "none" as const,
      blockedReason: "",
      humanOnlyReason: null,
      humanOnlyJustification: "",
      createdAt: 700,
      updatedAt: 700,
    };
    const ev = [
      {
        id: "ev_1",
        taskId: "task_a32",
        subtaskId: null,
        authorSeatId: "seat_qa",
        kind: "report" as const,
        summary: "Tests passed locally",
        details: "",
        attachments: [
          { id: "a1", kind: "file" as const, label: "results.json", path: "C:/demo/results.json", url: null, mimeType: null, sizeBytes: 1200, caption: "" },
          { id: "a2", kind: "file" as const, label: "checks.json", path: "C:/demo/checks.json", url: null, mimeType: null, sizeBytes: 900, caption: "" },
          { id: "a3", kind: "file" as const, label: "hold.json", path: "C:/demo/hold.json", url: null, mimeType: null, sizeBytes: 800, caption: "" },
          { id: "a4", kind: "report" as const, label: "summary.md", path: "C:/demo/summary.md", url: null, mimeType: null, sizeBytes: 600, caption: "" },
        ],
        highlights: ["Passed 43/43 local tests"],
        caveats: ["HOLD: no Mac available"],
        createdAt: 700,
      },
    ];
    applySnapshot(snap);

    const view = renderSlot(
      {
        component: () => (
          <ReviewDrawer
            task={task}
            project={snap.projects[0]!}
            seat={snap.seats[0]!}
            subtasks={[]}
            evidence={ev}
            pipeline={snap.pipelines[0]!}
            locale="ar"
          />
        ),
      },
      {},
      { pluginId: "command-center" },
    );

    expect(view.container.textContent).not.toContain("Critic: يحتاج قرارك");
    expect(view.container.textContent).toContain("تحت مراجعة GM");
    expect(view.container.textContent).not.toContain("اعتماد المهمة (Done)");
    expect(view.container.textContent).toContain("90%");
    expect(view.container.textContent).toContain("تفاصيل وملفات تقنية للمطورين");
    expect(view.container.textContent).toContain("معاينة");
    expect(view.container.textContent).not.toContain("SwiftPM");
    expect(view.container.textContent).not.toContain("EPERM");
    view.lifecycle.unmount();
  });

  it("renders live pendingItems inside AwarenessBellPopover badge (v1.0.2)", async () => {
    const { AwarenessBellPopover } = await import("../src/app/NotificationCenter");
    const rendered = render(
      <AwarenessBellPopover
        locale="ar"
        pendingItems={[
          {
            id: "pending_esc_1",
            kind: "escalation",
            projectId: "proj_aryoon",
            projectName: "Aryoon",
            taskId: "task_a32",
            title: "A3.2 · تجهيز تطبيق iPhone",
            reason: "يتطلب جهاز Mac فعلي",
            createdAt: Date.now(),
            read: false,
          },
        ]}
        onOpenItem={vi.fn()}
      />,
    );
    const bellBtn = within(rendered.container).getByRole("button", { name: /مركز الإشعارات/ });
    expect(bellBtn.textContent).toContain("1");
    rendered.unmount();
  });

  it("removes duplicate header language toggle, renders multiline goal enhancer, and keeps sibling project card menu", async () => {
    setActiveTab("focus");
    setPlanView("list");
    setSelectedProjectId(null);
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.locale = "ar";
    snap.projects.push({
      projectId: "proj_barq",
      name: "Barq",
      kind: "standard",
      status: "active",
      defaultPipelineTemplateId: "pipe_standard",
      ultimateGoal: "",
      sourcePath: "C:/demo/barq",
      gitRemoteUrl: null,
      hidden: false,
      gmMode: "auto",
      gmProviderId: null,
      gmModel: null,
      gmReasoningLevel: null,
      gmPermissionMode: null,
      gmThreadId: null,
      autoAdvancePipeline: true,
      autopilotEnabled: true,
      useSwarmByDefault: true,
      designAutopilot: true,
      hasDesignReference: false,
      intakeStatus: "idle",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    });
    applySnapshot(snap);
    const slot = renderSlot(
      app.navPanels[0]!,
      { subPath: "" },
      {
        rpc: {
          getBoardSnapshot: () => ({ snapshot: snap }),
          getLiveDeskSnapshot: () => ({
            activeSwarms: [],
            providerHealth: [],
            latestBrief: null,
            lastWatchdogRunAt: null,
          }),
          getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
          enhanceProjectGoal: () => ({
            enhancedGoal: "Enhanced Barq goal with clear milestones",
            usedAi: true,
            highlights: [],
          }),
          listHiddenCloudroomProjects: () => ({ projects: [] }),
          listProjectHosts: () => ({ hosts: [] }),
          focusGmProject: (input: unknown) => ({
            snapshot: {
              ...snap,
              focusedProjectId: (input as { projectId?: string | null })?.projectId ?? null,
            },
          }),
        },
      },
    );

    // 1. Header must NOT render duplicate top language toggle
    expect(slot.container.querySelector(".cc-lang-toggle")).toBeNull();

    // 2. Projects tab exposes + مشروع جديد and sibling menu button (nestedBtns: 0)
    fireEvent.click(await slot.findByRole("tab", { name: "المشاريع" }));
    expect(await slot.findByRole("button", { name: "+ مشروع جديد" })).toBeTruthy();
    const barqBtns = await slot.findAllByRole("button", { name: /Barq/i });
    const cardBtn = barqBtns.find((el) => el.classList.contains("cc-idle-project-chip")) ?? null;
    expect(cardBtn).toBeTruthy();
    expect(cardBtn!.querySelector("button")).toBeNull();
    expect(slot.container.querySelector(".cc-project-card-menu-btn")).toBeTruthy();

    // 3. Plan tab exposes multiline textarea with enhance + revert
    fireEvent.click(cardBtn!);
    const goalArea = (await slot.findByLabelText("الهدف النهائي للمشروع")) as HTMLTextAreaElement;
    expect(goalArea.tagName).toBe("TEXTAREA");
    fireEvent.change(goalArea, { target: { value: "line 1\nline 2" } });
    fireEvent.click(await slot.findByRole("button", { name: "تحسين الآن" }));
    expect(await slot.findByDisplayValue("Enhanced Barq goal with clear milestones")).toBeTruthy();
    fireEvent.click(await slot.findByRole("button", { name: "تراجع للأصل" }));
    expect(goalArea.value).toBe("line 1\nline 2");

    slot.lifecycle.unmount();
  });

  it("auto-switches GmChatFixedTab on project selection and cross-tab focusedProjectId updates, with golden Executive GM styling and explicit auto-start", async () => {
    const ensureProjectCalls: string[] = [];
    const baseSnap = emptyBoardSnapshot(Date.now());
    baseSnap.locale = "ar";
    baseSnap.gmThreadId = "thr_exec_boss";
    baseSnap.focusedProjectId = null;
    baseSnap.projects = [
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
        intakeStatus: "idle",
        autonomyMode: "supervised",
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

    applySnapshot(baseSnap);
    setGmChatScope(null);
    setGmAutoStartProjectId(null);

    const slot = renderSlot(
      { component: GmChatFixedTab },
      {},
      {
        pluginId: "command-center",
        rpc: {
          getBoardSnapshot: () => ({ snapshot: baseSnap }),
          ensureProjectGmThread: (input: unknown) => {
            const pid = (input as { projectId: string }).projectId;
            ensureProjectCalls.push(pid);
            return {
              threadId: `thr_auto_${pid}`,
              created: true,
              scope: "project",
              snapshot: {
                ...baseSnap,
                projects: baseSnap.projects.map((p) =>
                  p.projectId === pid ? { ...p, gmThreadId: `thr_auto_${pid}` } : p,
                ),
              },
            };
          },
          ensureGmThread: () => ({
            threadId: "thr_exec_boss",
            created: false,
            snapshot: baseSnap,
          }),
        },
      },
    );

    // 1. Default All Projects -> Golden Executive GM frame + chatbox
    expect(slot.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    expect(slot.container.querySelector(".cc-gm-exec-chatbox")).toBeTruthy();
    expect(slot.container.querySelector(".cc-agent-tabs-strip")).toBeNull();
    expect(slot.container.textContent).toContain("GM التنفيذي");

    // 2. Selecting Atlas auto-switches immediately to Project GM frame
    await act(async () => {
      setSelectedProjectId("proj_atlas");
    });
    expect(slot.container.querySelector(".cc-gm-exec-frame")).toBeNull();
    expect(slot.container.querySelector(".cc-gm-proj-frame")).toBeTruthy();
    expect(slot.container.querySelectorAll("select").length).toBe(0);
    const activeAtlasTab = slot.container.querySelector('[role="tab"][aria-selected="true"]');
    expect(activeAtlasTab?.textContent).toContain("GM — Atlas");

    // 3. Manual dropdown override gets cleared on next cross-tab applySnapshot focus change (Nova)
    await act(async () => {
      setGmChatScope("executive");
    });
    expect(slot.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();

    await act(async () => {
      applySnapshot({ ...baseSnap, focusedProjectId: "proj_nova" });
    });
    expect(slot.container.querySelector(".cc-gm-proj-frame")).toBeTruthy();
    const activeNovaTab = slot.container.querySelector('[role="tab"][aria-selected="true"]');
    expect(activeNovaTab?.textContent).toContain("GM — Nova");
    // Passive browsing stays lazy -> does NOT spawn Nova thread yet
    expect(ensureProjectCalls).toEqual([]);

    // 4. Switching back to All Projects restores Golden Executive GM immediately
    await act(async () => {
      setSelectedProjectId(null);
    });
    expect(slot.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    expect(slot.container.querySelector(".cc-gm-proj-frame")).toBeNull();

    // 5. Explicit auto-start (from project card "محادثة GM") spawns Nova's thread automatically
    await act(async () => {
      setGmChatScope("proj_nova");
      setGmAutoStartProjectId("proj_nova");
    });
    expect(ensureProjectCalls).toEqual(["proj_nova"]);

    slot.lifecycle.unmount();
  });
});
