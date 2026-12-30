// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { experimental_scanPublicSdkOnly } from "@cloudroom-dev/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { TaskDetails, TaskSheet } from "../src/app/TaskSheet";
import {
  emptyBoardSnapshot,
  evaluateHumanOnlyClaim,
} from "../src/shared/model";
import { heldKey } from "../src/shared/held-action";
import { buildProjectIconUrl } from "../src/shared/project-identity";
import { ownerTime, ownName, taskName, type BoardSnapshot, type TaskItem } from "../src/shared/ui-model";
import type { OwnerAct } from "../src/server/held-actions";
import {
  applySnapshot,
  resetUiStateForTest,
} from "../src/app/store";
import { keptState } from "../src/app/ui";

/** The details beside the page, as the last press on the page opened them. */
async function openedDetails(page: ReturnType<typeof renderSlot>, rpc: Record<string, unknown>) {
  const app = await loadPluginApp(() => import("../app"));
  const tab = app.navPanels[0]!.fixedTabs!.find((t) => t.id === "agent-inspector")!;
  const target = page.inspection.experimental_fixedTabOpenCalls.at(-1)?.target;
  const details = renderSlot(tab as never, {} as never, {
    rpc: { getTaskEvidenceDetails: () => ({ evidence: [] }), ...rpc } as never,
    experimental_fixedTabTarget: { panelId: "executive-center", tabId: "agent-inspector", target } as never,
  });
  onTestFinished(() => details.lifecycle.unmount());
  return { target, details: within(details.container) };
}

/** The server keeps a press for a few seconds before it carries it out. */
const withHeld = (board: BoardSnapshot, { kind }: OwnerAct, key: string): BoardSnapshot => ({
  ...board,
  updatedAt: board.updatedAt + 1,
  heldActions: [...(board.heldActions ?? []), { key, kind, state: "held", projectId: null, label: "", error: null, createdAt: 0 }],
});

describe("Executive Center v2 frontend & compliance", () => {
  it("registers navPanel with 2 fixedTabs (GM Chat & Agent Inspector) and thread header badge", async () => {
    const app = await loadPluginApp(() => import("../app"));
    expect(app.navPanels.length).toBe(1);
    expect(app.navPanels[0]?.path).toBe("executive-center");
    expect(app.navPanels[0]?.title).toBe("Executive Center");
    expect(app.navPanels[0]?.fixedTabs?.map((t) => t.id)).toEqual([
      "gm-chat",
      "agent-inspector",
    ]);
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
    expect(css).toMatch(/\n  inset-inline-(start|end): /);
    expect(css).toContain("min-height: 48px");
    // Every page scrolls by itself, under the header and over the writing box.
    expect(css).toMatch(/\n\.cc-home \{[^}]*overflow-y: auto;/);
    expect(css).toContain(".cc-ltr-num");
    expect(css).toContain("direction: ltr;");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".cc-gm-exec-frame");
    expect(css).toContain("@keyframes ccGoldFrameSheen");
    const reducedBlock = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reducedBlock).toContain(".cc-gm-exec-sheen::before");
  });

  it("collapses long technical evidence and subtasks inside the details of a task by default", () => {
    const snap = emptyBoardSnapshot(100);
    const { container } = renderSlot(
      { component: TaskDetails },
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
          title: "B3.2: قياس الحمل",
          targetOutcome: "كتابة دليل حدود السعة",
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
      { pluginId: "executive-center" },
    );

    // First comes what the work is for, in his language. What only a specialist reads stands under one line.
    expect(container.querySelector(".cc-hero-goal-text")?.textContent).toBe("الهدف: كتابة دليل حدود السعة");
    const technical = ["200 OK across endpoints", "SHA-256: 689a29ac05f3", "Subtask 1"];
    for (const text of technical) expect(container.textContent).not.toContain(text);
    fireEvent.click(within(container).getByRole("button", { name: "التفاصيل التقنية" }));
    fireEvent.click(within(container).getByRole("button", { name: /^كل ما كُتب عن هذا العمل/ }));
    for (const text of technical) expect(container.textContent).toContain(text);
  });

  const reviewTask = {
    id: "t_1",
    projectId: "proj_1",
    title: "Map screen",
    targetOutcome: "",
    description: "",
    assignedSeatId: null,
    ownerKind: "agent",
    stage: "review",
    progressPct: 90,
    riskLevel: "low",
    approvalSource: "none",
    reviewLane: "owner",
    blockedKind: "none",
    blockedReason: "",
    criticVerdict: "none",
    criticSummary: "",
    humanOnlyReason: null,
    createdAt: 100,
    updatedAt: 100,
  } as unknown as TaskItem;

  it.each([
    ["the owner's button", "owner", ["Approve the work"]],
    ["the exception in the technical details", "executive_review", ["Technical details", "Approve it as it is now", "Approve it anyway"]],
  ] as const)("while the approval by %s is still on its way, the sheet does not say it is missing", async (_way, reviewLane, buttons) => {
    const snap = { ...emptyBoardSnapshot(100), locale: "en" as const };
    snap.projects.push({ projectId: "proj_1", name: "Atlas" } as (typeof snap.projects)[number]);
    snap.tasks.push({ ...reviewTask, reviewLane });
    snap.evidence.push({
      id: "ev_1", taskId: "t_1", subtaskId: null, authorSeatId: null, kind: "report", summary: "All pages open.",
      details: "", attachments: [], highlights: [], caveats: [], createdAt: 100,
    });
    applySnapshot(snap);
    const held = { key: "review_t_1", kind: "approve", state: "held", projectId: "proj_1", label: "Map screen", error: null, createdAt: 101 } as const;
    const { container, unmount } = renderSlot(
      { component: () => <TaskSheet taskId="t_1" onLeave={() => undefined} /> },
      {},
      {
        pluginId: "executive-center",
        rpc: {
          getTaskEvidenceDetails: () => ({ evidence: snap.evidence }),
          holdOwnerAction: () => ({ outcome: "held", snapshot: { ...snap, updatedAt: 101, heldActions: [held] } }),
        } as never,
      },
    );
    onTestFinished(() => {
      unmount();
      resetUiStateForTest();
      keptState.clear();
    });
    const drawer = within(container);
    for (const name of buttons) {
      const field = drawer.queryByRole("textbox", { name: /Write a word/ });
      if (field) fireEvent.change(field, { target: { value: "I looked at it myself" } });
      fireEvent.click(drawer.getByRole("button", { name }));
    }
    await waitFor(() => expect(container.querySelector(".cc-state")!.textContent).toBe("You approved it"));
    expect(container.querySelector(".cc-work-when")).toBeNull();
    for (const name of buttons.filter((name) => name !== "Technical details")) expect(drawer.queryByRole("button", { name })).toBeNull();

    const done = { ...reviewTask, reviewLane, stage: "done", progressPct: 100, approvalSource: "local_call" } as TaskItem;
    act(() => applySnapshot({ ...snap, updatedAt: 102, tasks: [done] }));
    expect(container.querySelector(".cc-work-when")?.textContent).toContain("approved from your computer");
  });

  it.each([
    ["none", null, null],
    ["auto_critic", "approved by the team's automatic check", "اعتمده الفحص الآلي للفريق"],
    ["gm_project", "approved by the project's manager", "اعتمده مدير المشروع"],
    ["gm_executive", "approved by the executive manager", "اعتمده المدير التنفيذي"],
    ["local_call", "approved from your computer", "اعتُمد من جهازك"],
  ] as const)("the details of a finished task say when it was finished and who approved it: %s", (approvalSource, en, ar) => {
    const snap = emptyBoardSnapshot(100);
    const task = { ...reviewTask, stage: "done", progressPct: 100, approvalSource } as TaskItem;
    for (const locale of ["en", "ar"] as const) {
      const { container, unmount } = renderSlot(
        { component: TaskDetails },
        { locale, seat: null, pipeline: snap.pipelines[0]!, subtasks: [], evidence: [], task },
        { pluginId: "executive-center" },
      );
      const line = container.querySelector(".cc-work-when")!;
      const when = ownerTime(task.updatedAt, Date.now(), locale);
      expect(line.querySelector("bdi")!.textContent).toBe(when);
      expect(line.textContent).toBe((locale === "ar" ? `أُنجز ${when}` : `Finished ${when}`) + (en ? (locale === "ar" ? `، و${ar}` : `, ${en}`) : ""));
      unmount();
    }
  });

  it("makes entire project row and card a single clickable button (no nested buttons) and evaluates human-only claims accurately", async () => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.projects.push({
      projectId: "proj_no_goal",
      name: "Basil",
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
    snap.projects.push({ ...snap.projects[0]!, projectId: "proj_goal", name: "Riwaq", ultimateGoal: "Open the gallery" });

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

    onTestFinished(() => slot.lifecycle.unmount());

    const row = within(await slot.findByRole("region", { name: "مشاريعك" })).getByRole("listitem");
    const rowBtn = within(row).getByRole("button", { name: /Riwaq/ });
    expect([...row.children]).toEqual([rowBtn]);
    fireEvent.click(rowBtn);
    expect(slot.getByRole("heading", { name: "Riwaq", level: 1 })).toBeTruthy();
    expect(slot.getByText("Open the gallery")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "رجوع إلى الرئيسية" }));

    fireEvent.click(slot.getByRole("button", { name: /^كل المشاريع/ }));
    const other = slot.getByRole("button", { name: /^Basil/ });
    expect([...other.closest("li")!.children]).toEqual([other]);
    fireEvent.click(other);
    // Its page asks for the goal at once.
    expect(slot.getByRole("heading", { name: "Basil", level: 1 })).toBeTruthy();
    expect(slot.getByRole("textbox", { name: "هدف المشروع" })).toBeTruthy();

    // Real Atlas Arabic/English audit checks
    expect(
      evaluateHumanOnlyClaim({
        title: "T3.1-LIVE: تنفيذ الترقية الحية على CloudHost المضيف ورفع OCI Object Storage",
        targetOutcome: "التحقق الحي من /api/downloads وإغلاق SSH 22",
      }).verdict,
    ).toBe("mixed_needs_split");

    expect(
      evaluateHumanOnlyClaim({
        title: "تشغيل حزمة Windows من مجلد جديد واختبار الاستخدام الحي",
      }).verdict,
    ).toBe("ai_doable");

    // The team signs apps itself; only a key that is gone needs him.
    for (const title of ["توقيع التطبيق لكل الأجهزة", "توقيع النسخة بمفتاح التوقيع", "Sign the release APK"]) {
      expect(evaluateHumanOnlyClaim({ title })).toMatchObject({ verdict: "ai_doable", humanSignals: [] });
    }
    expect(evaluateHumanOnlyClaim({ title: "مفتاح التوقيع مفقود" }).verdict).toBe("confirmed_human");

    expect(
      evaluateHumanOnlyClaim({
        title: "تثبيت حزمة Android 3.1.0 Release الموقّعة على هاتفين وجهاز لوحي",
      }).verdict,
    ).toBe("confirmed_human");

    expect(
      evaluateHumanOnlyClaim({
        title: "اختبار دورة كاملة + تنقل ريموت TV على شبكتين مختلفتين",
      }).verdict,
    ).toBe("confirmed_human");
  });

  it("lets him choose the models of one project on its settings page (even without a goal)", async () => {
    resetUiStateForTest();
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
    // The builder has a model of its own in all projects.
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

    const upsertCalls: Array<Record<string, unknown>> = [];
    const changeCalls: Array<Record<string, unknown>> = [];
    let liveSnap = { ...snap };
    applySnapshot(liveSnap);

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
        changeModels: (input: unknown) => {
          changeCalls.push(input as Record<string, unknown>);
          liveSnap = { ...liveSnap, projectSeatOverrides: liveSnap.projectSeatOverrides.filter((o) => o.projectId !== "proj_a") };
          return { change: { seats: [], overrides: [], projects: [], managers: null }, snapshot: liveSnap };
        },
      },
    });

    onTestFinished(() => slot.lifecycle.unmount());

    // 1. The settings of Alpha, which has no goal yet.
    const pView = within(slot.container);
    fireEvent.click(await pView.findByRole("button", { name: /^كل المشاريع/ }));
    fireEvent.click(await pView.findByRole("button", { name: /^Alpha/ }));
    await pView.findByRole("heading", { name: "Alpha", level: 1 });
    fireEvent.click(pView.getByRole("button", { name: "خيارات المشروع Alpha" }));
    fireEvent.click(await within(document.body).findByRole("button", { name: "إعدادات المشروع" }));
    const toggleBtn = pView.getByRole("button", { name: "النماذج" });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    // One choice for the whole project, and the agents by themselves behind one more line.
    expect((await pView.findByRole("radio", { name: "مثل كل المشاريع" })).getAttribute("aria-checked")).toBe("true");
    const press = (name: string | RegExp, role = "button") => fireEvent.click(pView.getByRole(role, { name }));
    press(/^كل وكيل وحده/);
    press(new RegExp(`^${ownName(snap.seats.find((s) => s.id === "seat_builder")!.name, true)}`));
    fireEvent.click(pView.getAllByRole("radio", { name: "بقائمتك" }).at(-1)!);
    await waitFor(() => expect(upsertCalls).toMatchObject([{ projectId: "proj_a", seatId: "seat_builder", modelMode: "auto" }]));

    // 2. The settings of the whole board
    for (const page of ["Alpha", "كل المشاريع", "الرئيسية"]) fireEvent.click(pView.getByRole("button", { name: `رجوع إلى ${page}` }));
    fireEvent.click(await pView.findByRole("button", { name: "الإعدادات" }));
    press(/^إعدادات كل مشروع/);
    press("Alpha");
    expect(pView.getByRole("heading", { level: 1 }).textContent).toBe("إعدادات Alpha");
    press("النماذج");
    // The builder, and the manager of this project, who follows his list.
    press(/^كل وكيل وحده.*اثنان لهما اختيار آخر/);
    press("اجعلهم كلهم مثل المشروع");
    await waitFor(() => expect(changeCalls).toMatchObject([{ likeProject: "proj_a" }]));

    // One step back is the page he came from, not the project. There stand the agents of all projects and his taste.
    press("رجوع إلى الإعدادات");
    expect(pView.getByRole("heading", { level: 1 }).textContent).toBe("الإعدادات");
    expect(document.activeElement?.textContent).toMatch(/^إعدادات كل مشروع/);
    press("متقدم");
    press(/^نماذج لكل وكيل/);
    expect(pView.getByRole("button", { name: /^مديرو المشاريع/ })).toBeTruthy();
    press(/^ذوقك كما تعلّمه الفريق/);
    expect(pView.queryByRole("button", { name: /^مديرو المشاريع/ })).toBeNull();
    expect(pView.getByRole("button", { name: "أخبر الفريق" })).toBeTruthy();
  });

  it("renders the triage of the first page: what stands still first, finished work opened before it is approved", async () => {
    resetUiStateForTest();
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
        name: "Basil",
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
      forOwner: "صار التحديث يصل دون إعادة تشغيل.",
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
    applySnapshot(snap);

    let live = snap;
    const approved: Array<unknown> = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: live }),
        focusGmProject: () => ({ snapshot: live }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        holdOwnerAction: (input: unknown) => {
          approved.push(input);
          const { id } = input as { id: string };
          const { title: label, projectId } = live.tasks.find((t) => t.id === id)!;
          live = {
            ...live,
            updatedAt: live.updatedAt + 1,
            heldActions: [
              ...(live.heldActions ?? []),
              { key: `review_${id}`, kind: "approve", state: "held", projectId, label, error: null, createdAt: live.updatedAt },
            ],
          };
          return { outcome: "held", snapshot: live };
        },
      },
      experimental_openFixedTab: () => true,
    });
    onTestFinished(() => slot.lifecycle.unmount());

    const view = within(slot.container);
    // 2 finished + 1 orphaned blocked = 3. What stands still comes first.
    const status = () => slot.container.querySelector("h1")!.textContent;
    const card = () => within(view.getByRole("region", { name: "يحتاجك" }));
    const title = () => card().getByRole("heading", { level: 2 }).textContent;
    expect(status()).toContain("3 أمور تنتظرك.");
    expect(document.title).toBe("(3) Executive Center");
    expect(title()).toBe("مهمة متوقفة يتيمة");
    expect(card().getByRole("button", { name: "جرّب مرة أخرى" })).toBeTruthy();
    fireEvent.click(card().getByRole("button", { name: "التالي" }));

    for (const { taskId, name, left } of [
      { taskId: "t_rev1", name: "فحص التحديث", left: "أمران ينتظرانك." },
      { taskId: "t_rev2", name: "فحص النسخ الاحتياطي", left: "أمر واحد ينتظرك." },
    ]) {
      expect(title()).toBe(name);
      // He sees the result before he can accept it.
      expect(card().queryByRole("button", { name: "اعتمد العمل" })).toBeNull();
      fireEvent.click(card().getByRole("button", { name: "افتح النتيجة" }));
      const { target, details } = await openedDetails(slot, {
        getBoardSnapshot: () => ({ snapshot: live }),
        getTaskEvidenceDetails: () => ({ evidence: live.evidence.filter((e) => e.taskId === taskId) }),
      });
      expect(target).toEqual({ taskId, seatId: null });
      if (taskId === "t_rev1") {
        const [report] = await details.findAllByText("صار التحديث يصل دون إعادة تشغيل.");
        expect(report!.closest(".cc-fold")).toBeNull();
      }
      fireEvent.click(card().getByRole("button", { name: "اعتمد العمل" }));
      await waitFor(() => expect(status()).toContain(left));
      expect(approved.at(-1)).toEqual({ kind: "approve", id: taskId });
    }
    expect(approved).toHaveLength(2);
    expect(document.title).toBe("(1) Executive Center");
    expect(title()).toBe("مهمة متوقفة يتيمة");
  });

  it.each([
    {
      locale: "ar",
      nothing: "لا شيء ينتظرك.",
      waits: "أمر واحد ينتظرك.",
      needsYou: "يحتاجك",
      decided: "قرار يمكنك تغييره",
      fold: "تقرّر مؤخراً",
      choose: "اختر: ",
      applied: "بدأ الفريق بهذا",
      next: "التالي",
      zoom: "تكبير معاينة رفيق البرّ",
      others: /^كل المشاريع/,
      menu: "خيارات المشروع Nova",
      ofProject: "إعدادات المشروع",
      files: "صور وملفات يهتدي بها الفريق",
      references: ["أضف صوراً أو ملفات", "أضف رابطاً", "اكتب ملاحظة"],
      back: "رجوع إلى Nova",
      all: "رجوع إلى كل المشاريع",
      home: "رجوع إلى الرئيسية",
      settings: "الإعدادات",
      notInSettings: ["إضافة سؤال أو قرار جديد", /أسئلة مفتوحة/, /خطوات المالك اليدوية/],
    },
    {
      locale: "en",
      nothing: "Nothing waits for you.",
      waits: "1 thing waits for you.",
      needsYou: "Needs you",
      decided: "A decision you can change",
      fold: "Decided recently",
      choose: "Choose: ",
      applied: "The team started with this one",
      next: "Next",
      zoom: "Zoom رفيق البرّ",
      others: /^All projects/,
      menu: "Project options for Nova",
      ofProject: "Project settings",
      files: "Pictures and files the team goes by",
      references: ["Add pictures or files", "Add a link", "Write a note"],
      back: "Back to Nova",
      all: "Back to all projects",
      home: "Back to the home page",
      settings: "Settings",
      notInSettings: [/new question/i, /open questions/i, /human-only steps/i],
    },
  ] as const)("keeps open design cards out of Settings, shows them once with visual preview + lightbox on the first page, and takes references in the settings of the project ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.locale = words.locale;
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
      // He has not left the looks of this project to the team.
      designAutopilot: false,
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
    snap.projects.push({ ...snap.projects[0]!, projectId: "proj_atlas", name: "Atlas", ultimateGoal: "Draw the map" });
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
      createdAt: Date.now(),
      answeredAt: null,
    });
    applySnapshot(snap);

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
    onTestFinished(() => slot.lifecycle.unmount());
    const view = within(slot.container);
    const prompt = snap.decisions[0]!.prompt;
    const status = () => slot.container.querySelector("h1")!.textContent;
    const expectChoices = (region: HTMLElement) => {
      const pictures = region.querySelectorAll("img.cc-design-preview-img");
      expect(pictures).toHaveLength(3);
      const choices = within(region).getAllByRole("button", { name: new RegExp(`^${words.choose}`) });
      // What the team chose by itself is marked, and each of the others can take its place.
      const asked = region.getAttribute("aria-label") === words.needsYou;
      expect(choices.map((b) => b.getAttribute("aria-label")!.slice(words.choose.length))).toEqual(snap.decisions[0]!.choices.slice(asked ? 0 : 1));
      expect(region.querySelector("button button")).toBeNull();
      expect(within(region).getAllByText(asked ? words.applied : words.locale === "ar" ? "الاختيار الحالي" : "The choice now")).toHaveLength(1);
      // The only card in its place: there is no next one that could show it again.
      expect(within(region).queryByRole("button", { name: words.next })).toBeNull();
      return pictures;
    };

    // 1. The team goes on with its own choice, so the card waits in a fold and counts nowhere. It has
    // generated SVG reference previews and zero nested buttons.
    expect(status()).toContain(words.nothing);
    expect(document.title).not.toMatch(/\d/);
    expect(view.queryByRole("region", { name: words.needsYou })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: words.fold }));
    expect(view.getAllByText(prompt)).toHaveLength(1);
    fireEvent.click(within(view.getByRole("list", { name: words.fold })).getByRole("button"));
    expect(view.getAllByText(prompt)).toHaveLength(1);
    const pictures = expectChoices(view.getByRole("region", { name: words.decided }));
    expect(pictures[0]?.getAttribute("src") ?? "").toContain("data:image/svg+xml");

    // Lightbox opens via Zoom button via Portal in document.body and closes on Escape
    fireEvent.click(view.getByRole("button", { name: words.zoom }));
    expect(await within(document.body).findByRole("dialog", { name: "رفيق البرّ" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    // With pictures of the real designs he is asked for a day, unless the team chooses them. Then the fold has it no more.
    const drawn = {
      ...snap.decisions[0]!,
      createdAt: Date.now(),
      designOptions: snap.decisions[0]!.designOptions.map((o) => ({ ...o, previewPath: `C:/projects/Nova/${o.id}.png` })),
    };
    const projects = snap.projects.map((p) => ({ ...p, designAutopilot: false }));
    act(() => applySnapshot({ ...snap, projects, decisions: [drawn], updatedAt: 101 }));
    expect(status()).toContain(words.waits);
    expect(document.title).toBe("(1) Executive Center");
    expect(view.queryByRole("button", { name: words.fold })).toBeNull();
    expect(view.getAllByText(prompt)).toHaveLength(1);
    expectChoices(view.getByRole("region", { name: words.needsYou }));

    // 2. The page of the project shows the card once too, although the project has no goal yet. Its settings take
    // what the team should go by.
    fireEvent.click(view.getByRole("button", { name: words.others }));
    fireEvent.click(await view.findByRole("button", { name: /^Nova/ }));
    expect(view.getByRole("heading", { name: "Nova", level: 1 })).toBeTruthy();
    expect(view.getAllByText(prompt)).toHaveLength(1);
    fireEvent.click(view.getByRole("button", { name: words.menu }));
    fireEvent.click(await within(document.body).findByRole("button", { name: words.ofProject }));
    fireEvent.click(view.getByRole("button", { name: words.files }));
    for (const name of words.references) expect(await view.findByRole("button", { name })).toBeTruthy();
    for (const name of [words.back, words.all, words.home]) fireEvent.click(view.getByRole("button", { name }));

    // 3. No part of the settings shows open questions, a form for questions, or steps for him.
    fireEvent.click(view.getByRole("button", { name: words.settings }));
    expect(view.getAllByRole("heading", { level: 2 })).toHaveLength(4);
    const isClean = () => {
      expect(view.queryByText(prompt)).toBeNull();
      for (const text of words.notInSettings) expect(view.queryByText(text)).toBeNull();
    };
    isClean();
    const opened = new Set<string>();
    for (;;) {
      const closed = view.queryAllByRole("button", { expanded: false }).find((b) => !opened.has(b.textContent!));
      if (!closed) break;
      opened.add(closed.textContent!);
      fireEvent.click(closed);
      isClean();
    }
    expect(opened.size).toBeGreaterThan(12);
  });

  it.each([
    {
      locale: "ar",
      waits: ["أمران ينتظرانك.", "أمر واحد ينتظرك.", "لا شيء ينتظرك."],
      needsYou: "يحتاجك",
      kind: "خطوة لك",
      handOver: "سلّمها للفريق",
      other: "شيء آخر",
      done: "أنهيت: تثبيت حزمة Android على هاتفين وجهاز Android TV",
      home: "رجوع إلى الرئيسية",
      settings: "الإعدادات",
      parts: "الوكلاء والمشاريع",
      notInSettings: [/خطوات المالك اليدوية/, "لا توجد خطوات يدوية معلّقة."],
    },
    {
      locale: "en",
      waits: ["2 things wait for you.", "1 thing waits for you.", "Nothing waits for you."],
      needsYou: "Needs you",
      kind: "A step for you",
      handOver: "Let the team do it",
      other: "Something else",
      done: "Done: تثبيت حزمة Android على هاتفين وجهاز Android TV",
      home: "Back to the home page",
      settings: "Settings",
      parts: "Agents and projects",
      notInSettings: [/human-only steps/i, /manual steps/i],
    },
  ] as const)("unifies pending human-only steps into the cards of the first page, updates the number of the window, supports handoff & mark done, and keeps Settings clean ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.locale = words.locale;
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
        title: "B4.1: تجربة على الأجهزة",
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
    let liveSnap: BoardSnapshot = { ...snap };
    const pressed: OwnerAct[] = [];
    applySnapshot(liveSnap);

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
        holdOwnerAction: (raw: unknown) => {
          const input = raw as OwnerAct;
          pressed.push(input);
          const id = "id" in input ? input.id : "";
          liveSnap = withHeld(liveSnap, input, input.kind === "step_done" ? heldKey.step(id) : heldKey.ownStep(id));
          return { outcome: "held", snapshot: liveSnap };
        },
      },
    });

    onTestFinished(() => slot.lifecycle.unmount());

    const view = within(slot.container);
    const status = () => slot.container.querySelector("h1")!.textContent;
    const card = () => within(view.getByRole("region", { name: words.needsYou }));
    // 1 human task + 1 human subtask = 2
    expect(status()).toContain(words.waits[0]);
    expect(document.title).toBe("(2) Executive Center");

    // Settings stay strictly free of human-only steps, also while they wait
    fireEvent.click(view.getByRole("button", { name: words.settings }));
    view.getByRole("heading", { name: words.parts });
    for (const text of words.notInSettings) expect(view.queryByText(text)).toBeNull();
    for (const { title } of [snap.tasks[0]!, snap.subtasks[0]!]) expect(view.queryByText(title)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: words.home }));

    // The team gets it, and he can take that back for a moment
    expect(card().getByRole("heading", { level: 2, name: "رفع حزمة ZIP64 إلى OCI Object Storage" })).toBeTruthy();
    expect(card().getByText(new RegExp(words.kind))).toBeTruthy();
    fireEvent.click(card().getByRole("button", { name: words.handOver }));
    await waitFor(() => expect(status()).toContain(words.waits[1]));
    expect(pressed).toEqual([{ kind: "hand_over", id: "t_human_ai" }]);
    expect(document.title).toBe("(1) Executive Center");

    // Only he can do this step, so the card does not put the team first
    expect(card().getByText("تثبيت حزمة Android على هاتفين وجهاز Android TV")).toBeTruthy();
    expect(card().queryByRole("button", { name: words.handOver })).toBeNull();
    fireEvent.click(card().getByRole("button", { name: words.other }));
    expect(card().getByRole("button", { name: words.handOver })).toBeTruthy();
    fireEvent.click(card().getByRole("button", { name: words.done }));
    await waitFor(() => expect(status()).toContain(words.waits[2]));
    expect(pressed.slice(1)).toEqual([{ kind: "step_done", id: "sub_hw" }]);
    expect(document.title).not.toMatch(/\d/);
    expect(view.queryByRole("region", { name: words.needsYou })).toBeNull();
  });

  it.each([
    { locale: "ar", needsYou: "يحتاجك", about: /^Atlas( ·)? عمل /, rows: ["أمر واحد ينتظرك", "يعمل على: "], open: "افتح النتيجة", technical: "التفاصيل التقنية", changed: "عدد الملفات التي تغيّرت: 3" },
    { locale: "en", needsYou: "Needs you", about: /^Atlas( ·)? Work /, rows: ["1 thing waits for you", "Working on: "], open: "Open the result", technical: "Technical details", changed: "Number of changed files: 3" },
  ] as const)("names the project with its icon on the card and in every row of the first page, what waits before what runs, and renders rich approval evidence ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(200);
    snap.locale = words.locale;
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
        title: "B8.2 · دمج مزوّد الدفع",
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
        title: "B1.1 · قائمة بنود الكلفة",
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

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [
            {
              taskId: "t_sir_doing",
              projectId: "proj_sir",
              projectName: "Pulse",
              title: "B1.1 · قائمة بنود الكلفة",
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
      },
      experimental_openFixedTab: () => true,
    });
    onTestFinished(() => slot.lifecycle.unmount());

    const view = within(slot.container);
    const icon = (place: Element) => place.querySelector("img")?.getAttribute("src");
    const row = (id: string) => slot.container.querySelector<HTMLElement>(`[data-project-id="${id}"]`)!;
    const card = view.getByRole("region", { name: words.needsYou });
    expect(card.textContent).toMatch(words.about);
    expect(within(card).getByRole("heading", { level: 2, name: "دمج مزوّد الدفع" })).toBeTruthy();
    expect(icon(card)).toBe(buildProjectIconUrl("proj_maj"));
    expect([icon(row("proj_maj")), icon(row("proj_sir"))]).toEqual([buildProjectIconUrl("proj_maj"), buildProjectIconUrl("proj_sir")]);
    expect(row("proj_maj").textContent).toContain(words.rows[0]);
    expect(row("proj_maj").textContent).not.toContain(words.rows[1]);
    const running = within(row("proj_sir")).getByRole("button", { name: /^Pulse/ }).textContent;
    expect(running).toContain(words.rows[1]);
    expect(running).toContain("قائمة بنود الكلفة");
    // Atlas (needs you) renders BEFORE Pulse (running only)
    expect(card.compareDocumentPosition(row("proj_sir")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // He opens the result from the card and sees the files, the proof and what is still open.
    fireEvent.click(within(card).getByRole("button", { name: words.open }));
    const { target, details } = await openedDetails(slot, {
      getBoardSnapshot: () => ({ snapshot: snap }),
      getTaskApprovalPackage: ({ taskId }: { taskId: string }) => {
        if (taskId !== "t_maj_rev") throw new Error("another task");
        return {
          package: {
            taskId: "t_maj_rev",
            projectId: "proj_maj",
            summary: "بناء APK جاهز للمراجعة",
            criticVerdict: "escalate_owner",
            criticSummary: "الإطلاق HOLD بانتظار المالك.",
            highlights: ["شهادة التوقيع الرسمية مطابقة.", "نجحت 64 جلسة بلا اتصال."],
            caveats: ["الإطلاق HOLD حتى اعتماد المالك."],
            attachments: snap.evidence[0]!.attachments,
            subtaskCounts: { done: 2, total: 2 },
            evidenceCount: 1,
          },
        };
      },
      getTaskDiffFiles: () => ({
        outcome: "available",
        environmentId: "env_1",
        files: ["app.ts", "map.ts", "tabs.ts"].map((path) => ({
          path, additions: 14, deletions: 3, changeKind: "modified", patch: null, truncated: false,
        })),
        message: null,
      }),
    });
    expect(target).toEqual({ taskId: "t_maj_rev", seatId: null });
    // The file that he can try stands above, and again among all files in the technical details.
    expect(await details.findByRole("button", { name: /app-release\.apk/ })).toBeTruthy();
    expect(details.queryByText("REPORT.md")).toBeNull();
    fireEvent.click(details.getByRole("button", { name: words.technical }));
    expect(details.getAllByText("app-release.apk")).toHaveLength(2);
    expect(details.getByText("REPORT.md")).toBeTruthy();
    expect(details.getByText("شهادة التوقيع الرسمية مطابقة.")).toBeTruthy();
    expect(details.getAllByText(/الإطلاق HOLD/).length).toBeGreaterThan(0);
    const changed = await details.findByText(/\+42/);
    expect([changed.tagName, changed.getAttribute("dir")]).toEqual(["BDI", "ltr"]);
    expect(changed.parentElement!.textContent).toContain(words.changed);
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
        /^typescript$/,
        /^vitest(?:\/.*)?$/,
        /^@testing-library\/react$/,
      ],
    });
    expect(scan.privateDependencies).toEqual([]);
    expect(scan.violations).toEqual([]);
  });

  it.each([
    {
      locale: "ar",
      nothing: "لا شيء ينتظرك.",
      needsYou: "يحتاجك",
      again: "جرّب مرة أخرى",
      technical: "التفاصيل التقنية",
      rows: { proj_auto: "أجّل المدير بقية الأعمال", proj_gated: "ينتظر أن يحلّ المدير ما أوقفه" },
      home: "رجوع إلى الرئيسية",
      all: "كل الأعمال (1)",
    },
    {
      locale: "en",
      nothing: "Nothing waits for you.",
      needsYou: "Needs you",
      again: "Try again",
      technical: "Technical details",
      rows: { proj_auto: "The manager put the rest of the work on hold", proj_gated: "Waits for the manager to solve what stopped it" },
      home: "Back to the home page",
      all: "All work (1)",
    },
  ] as const)("asks the owner nothing about waiting and recovering work that the manager handles in autonomous modes, and says what the manager does and why ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(300);
    snap.locale = words.locale;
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

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        focusGmProject: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: 300,
        }),
      },
      experimental_openFixedTab: () => true,
    });
    onTestFinished(() => slot.lifecycle.unmount());

    const view = within(slot.container);
    // The number must NOT include either GM-managed blocked task
    expect(slot.container.querySelector("h1")!.textContent).toContain(words.nothing);
    expect(document.title).not.toMatch(/\d/);
    expect(view.queryByRole("region", { name: words.needsYou })).toBeNull();
    expect(view.queryByRole("button", { name: words.again })).toBeNull();

    // His projects and the page of each say what the manager does about it. Why stands in the details of the work.
    for (const { id, name, task, reason } of [
      { id: "proj_auto", name: "Atlas", task: "t_hold", reason: "انتظار مقصود لاكتمال T3.1-LIVE" },
      { id: "proj_gated", name: "Nova", task: "t_recover", reason: "Temporary failure" },
    ] as const) {
      expect(slot.container.querySelector(`[data-project-id="${id}"] .cc-project-row-now`)!.textContent).toBe(words.rows[id]);
      fireEvent.click(view.getByRole("button", { name: new RegExp(`^${name}`) }));
      expect(view.getByRole("main").textContent).toContain(words.rows[id]);
      expect(view.queryByRole("region", { name: words.needsYou })).toBeNull();
      expect(slot.container.textContent).not.toContain(reason);

      fireEvent.click(view.getByRole("button", { name: words.all }));
      fireEvent.click(within(slot.getByRole("dialog")).getByRole("button", { name: new RegExp(taskName(snap.tasks.find((t) => t.id === task)!)) }));
      const { target, details } = await openedDetails(slot, { getBoardSnapshot: () => ({ snapshot: snap }) });
      expect(target).toEqual({ taskId: task, seatId: null });
      fireEvent.click(await details.findByRole("button", { name: words.technical }));
      expect((await details.findByText(new RegExp(reason.replaceAll(".", "\\."))))).toBeTruthy();
      await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
      fireEvent.click(view.getByRole("button", { name: words.home }));
    }
  });

  it.each([
    {
      locale: "en",
      ask: "What shall we build?",
      how: "Describe your idea. Your team plans it, builds it and shows you the result.",
      create: "New project",
      window: "New project",
      asks: "What should your team build?",
      close: "Close",
      others: /^All projects/,
      goal: "The goal of the project",
      settings: "Settings",
      sounds: /^Sounds/,
      samples: { approval: "A result is ready for you", escalation: "Your team needs you now", milestone: "Your team finished something" },
    },
    {
      locale: "ar",
      ask: "ماذا نبني؟",
      how: "صف فكرتك، وفريقك يخطط لها ويبنيها ويعرض عليك النتيجة.",
      create: "مشروع جديد",
      window: "مشروع جديد",
      asks: "ماذا تريد أن يبني فريقك؟",
      close: "إغلاق",
      others: /^كل المشاريع/,
      goal: "هدف المشروع",
      settings: "الإعدادات",
      sounds: /^الأصوات/,
      samples: { approval: "نتيجة جاهزة لك", escalation: "يحتاجك الفريق الآن", milestone: "أنجز الفريق شيئاً" },
    },
  ] as const)("welcomes him on an empty workspace with the way to a first project and its goal, and names the sounds in his language ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(400);
    snap.locale = words.locale;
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

    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: snap }),
        getLiveDeskSnapshot: () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        focusGmProject: (input: unknown) => ({
          snapshot: { ...snap, focusedProjectId: (input as { projectId?: string | null }).projectId ?? null },
        }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      },
    });
    onTestFinished(() => slot.lifecycle.unmount());

    const view = within(slot.container);
    const title = () => slot.container.querySelector("h1")!.textContent;
    const press = (name: string | RegExp) => fireEvent.click(view.getByRole("button", { name }));
    expect(title()).toBe(words.ask);
    expect(view.getByText(words.how)).toBeTruthy();

    press(words.create);
    const create = within(await slot.findByRole("dialog", { name: words.window }));
    expect(create.getAllByRole("textbox")).toEqual([create.getByRole("textbox", { name: words.asks })]);
    fireEvent.click(create.getByRole("button", { name: words.close }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

    // Atlas has no goal yet. The way to its goal starts on this page as well.
    press(words.others);
    fireEvent.click(view.getByRole("button", { name: /^Atlas/ }));
    expect(title()).toBe("Atlas");
    expect(view.getByRole("textbox", { name: words.goal })).toBeTruthy();

    const { CC_SOUND_SAMPLES } = await import("../src/shared/sound-catalog");
    for (const name of words.locale === "ar" ? ["رجوع إلى كل المشاريع", "رجوع إلى الرئيسية"] : ["Back to all projects", "Back to the home page"]) press(name);
    press(words.settings);
    press(words.sounds);
    for (const kind of ["approval", "escalation", "milestone"] as const) {
      const shown = within(view.getByRole("combobox", { name: words.samples[kind] })).getAllByRole("option");
      expect(shown.map((o) => o.textContent)).toEqual(
        CC_SOUND_SAMPLES[kind].map((sample) => (words.locale === "ar" ? sample.name : sample.nameEn)),
      );
      expect(CC_SOUND_SAMPLES[kind]).toHaveLength(10);
      for (const s of CC_SOUND_SAMPLES[kind]) {
        expect(s.nameEn.length).toBeGreaterThan(2);
        expect(s.descEn.length).toBeGreaterThan(4);
      }
    }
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
      {},
      { pluginId: "executive-center", rpc: { getSelfUpdateStatus: () => preview } as never },
    );
    await waitFor(() => expect(standalone.container.textContent).toContain("Update ready"));
    expect(standalone.container.textContent).toContain("Executive Center v1.0.2");
    expect(standalone.container.textContent).toContain("Update now");
    standalone.lifecycle.unmount();

    win[UPDATE_BAR_OWNER_KEY] = "chat-personas";
    const yielded = renderSlot(
      { component: SelfUpdateBar },
      {},
      { pluginId: "executive-center", rpc: { getSelfUpdateStatus: () => preview } as never },
    );
    await waitFor(() => expect(yielded.rpcCalls.map((c) => c.method)).toEqual(["getSelfUpdateStatus"]));
    expect(yielded.container.textContent).toBe("");
    yielded.lifecycle.unmount();
    delete win[UPDATE_BAR_OWNER_KEY];
  });

  describe("the update bar says what really happened", () => {
    const offered = {
      checkedAt: 600,
      hasUpdate: true,
      fromVersion: "1.1.0",
      toVersion: "1.2.0",
      display: "room-plugin-executive-center@1.2.0",
      applying: false,
      waitingApproval: false,
      dismissedVersion: null as string | null,
      lastError: null as string | null,
    };
    const installed = { ...offered, hasUpdate: false, fromVersion: "1.2.0", toVersion: null, display: null };

    type Answer = { ok: boolean; outcome: string; waitingApproval: boolean; error: string | null; status: object };
    async function pressUpdate(locale: "ar" | "en", answer: () => Answer | Promise<Answer>, status = offered) {
      const { SelfUpdateBar } = await import("../src/app/SelfUpdateBar");
      const snap = emptyBoardSnapshot(600);
      snap.locale = locale;
      applySnapshot(snap);
      const said: string[] = [];
      for (const kind of ["success", "error", "info"] as const) {
        vi.spyOn(toast, kind).mockImplementation((text) => said.push(`${kind}: ${String(text)}`));
      }
      const mount = (now: object) =>
        renderSlot(
          { component: SelfUpdateBar },
          {},
          { pluginId: "executive-center", rpc: { getSelfUpdateStatus: () => now, applySelfUpdate: answer } as never },
        );
      const slot = mount(status);
      await waitFor(() => expect(slot.container.querySelector(".cc-update-cta")).toBeTruthy());
      const offer = slot.container.textContent ?? "";
      fireEvent.click(slot.container.querySelector(".cc-update-cta")!);
      const whileRunning = slot.container.textContent ?? "";
      await waitFor(() => expect(said).toHaveLength(1));
      return { slot, said, mount, offer, whileRunning };
    }

    afterEach(() => {
      vi.restoreAllMocks();
      sessionStorage.clear();
    });

    it.each([
      ["updated", "success: Updated to v1.2.0.", "success: تم التحديث إلى v1.2.0."],
      ["current", "info: You already have the latest version.", "info: لديك أحدث إصدار."],
      [
        "rolled-back",
        "error: The new version did not start, so Cloudroom went back to the previous one.",
        "error: لم يعمل الإصدار الجديد، فأعاد Cloudroom الإصدار السابق.",
      ],
      ["error", "error: The update did not finish. Try again later.", "error: لم يكتمل التحديث. حاول مرة أخرى لاحقاً."],
      ["busy", "info: The update is already running.", "info: التحديث جارٍ بالفعل."],
      [
        "no-answer",
        "error: Cloudroom did not answer. This bar goes away if the update went through.",
        "error: لم يصل رد من Cloudroom. إذا اكتمل التحديث فسيختفي هذا الشريط.",
      ],
      [
        "too-many-requests",
        "error: Too many requests are waiting for you in the Cloudroom window. Answer them, then try again.",
        "error: تنتظرك طلبات كثيرة في نافذة Cloudroom. أجب عنها ثم حاول مرة أخرى.",
      ],
    ])("%s", async (outcome, en, ar) => {
      const done = outcome === "updated" || outcome === "current";
      const answer = () => ({
        ok: done,
        outcome,
        waitingApproval: false,
        error: done ? null : "HTTP 422: raw technical text",
        status: done ? installed : offered,
      });
      for (const [locale, text] of [["en", en], ["ar", ar]] as const) {
        const { slot, said } = await pressUpdate(locale, answer);
        expect(said).toEqual([text]);
        expect(slot.container.querySelector(".cc-update-cta") === null).toBe(done);
        slot.lifecycle.unmount();
      }
    });

    it("waits for the owner's click in Cloudroom, and the new version confirms the update once", async () => {
      const waiting = { ...offered, waitingApproval: true };
      const answer = () => ({ ok: false, outcome: "waiting-approval", waitingApproval: true, error: null, status: waiting });
      const { slot, said, mount } = await pressUpdate("en", answer);
      expect(said).toEqual(["info: Approve the update in the Cloudroom window."]);
      expect(slot.container.textContent).toContain("Approve the request in the Cloudroom window.");
      slot.lifecycle.unmount();

      // The new version starts with an empty status and checks its own version a little later.
      const fresh = mount({ ...installed, checkedAt: null, fromVersion: null });
      expect(said).toHaveLength(1);
      await fresh.behavior.emitRealtime("self-update-ready", installed);
      await fresh.behavior.emitRealtime("self-update-ready", { ...installed, checkedAt: 700 });
      expect(said.slice(1)).toEqual(["success: Updated to v1.2.0."]);
      expect(fresh.container.textContent).toBe("");
    });

    it.each([
      ["the answer got lost", () => Promise.reject(new Error("socket closed"))],
      [
        "Cloudroom needed too long",
        () => ({ ok: false, outcome: "no-answer", waitingApproval: false, error: "raw technical text", status: offered }),
      ],
    ])("does not call it failed when %s, and still confirms a finished update", async (_why, answer) => {
      const { slot, said, whileRunning } = await pressUpdate("en", answer);
      expect(whileRunning).toContain("Cloudroom may ask you to approve.");
      expect(said).toEqual(["error: Cloudroom did not answer. This bar goes away if the update went through."]);
      await slot.behavior.emitRealtime("self-update-ready", installed);
      expect(said.slice(1)).toEqual(["success: Updated to v1.2.0."]);
      expect(slot.container.textContent).toBe("");
    });

    it("names the release and not the commit after an installation from Git", async () => {
      const commit = "0123456789abcdef0123456789abcdef01234567";
      const git = { ...offered, toVersion: commit, display: `https://example.com/plugin.git@v1.2.0 (${commit.slice(0, 12)})` };
      const answer = () => ({ ok: true, outcome: "updated", waitingApproval: false, error: null, status: installed });
      const { said, offer } = await pressUpdate("en", answer, git);
      expect(offer).toContain("Executive Center v1.2.0");
      expect(offer).not.toContain("0123456789");
      expect(said).toEqual(["success: Updated to v1.2.0."]);
    });

    it("works in a browser that blocks its storage", async () => {
      const blocked = vi.spyOn(globalThis, "sessionStorage", "get").mockImplementation(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      });
      const answer = () => ({ ok: true, outcome: "updated", waitingApproval: false, error: null, status: installed });
      const { said } = await pressUpdate("en", answer);
      expect(blocked).toHaveBeenCalled();
      expect(said).toEqual(["success: Updated to v1.2.0."]);
    });
  });

  it("hides Critic needs-you contradiction and primary approve button on executive_review tasks, enables json preview, and collapses >3 files in the details (v1.0.2)", async () => {
    const snap = emptyBoardSnapshot(700);
    snap.locale = "ar";
    snap.projects = [
      {
        projectId: "proj_atlas",
        name: "Atlas",
        kind: "standard",
        gitRemoteUrl: null,
        sourcePath: "C:/demo/atlas",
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
      projectId: "proj_atlas",
      milestoneId: null,
      title: "C3.2 · إعداد نسخة iPhone وحزمة App Store",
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
          <TaskDetails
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
      { pluginId: "executive-center" },
    );

    const files = ["results.json", "checks.json", "hold.json", "summary.md"];
    for (const file of files) expect(view.queryByText(file)).toBeNull();
    fireEvent.click(within(view.container).getByRole("button", { name: "التفاصيل التقنية" }));
    expect(view.container.textContent).not.toContain("Critic: يحتاج قرارك");
    expect(view.container.textContent).not.toContain("الفحص الآلي: يحتاج قرارك");
    expect(view.container.textContent).toContain("عند المدير للمراجعة");
    expect(view.container.textContent).not.toContain("اعتماد المهمة (Done)");
    expect(view.container.textContent).toContain("90%");
    for (const file of files) expect(view.getByText(file)).toBeTruthy();
    expect(view.container.textContent).toContain("معاينة");
    expect(view.container.textContent).not.toContain("SwiftPM");
    expect(view.container.textContent).not.toContain("EPERM");
    view.lifecycle.unmount();
  });

  it.each([
    {
      locale: "ar",
      settings: "الإعدادات",
      language: "اللغة",
      others: /^كل المشاريع/,
      create: "مشروع جديد",
      menu: "خيارات المشروع Basil",
      hide: "أخفِه",
      goal: "هدف المشروع",
      all: "رجوع إلى كل المشاريع",
      home: "رجوع إلى الرئيسية",
    },
    {
      locale: "en",
      settings: "Settings",
      language: "Language",
      others: /^All projects/,
      create: "New project",
      menu: "Project options for Basil",
      hide: "Hide it",
      goal: "The goal of the project",
      all: "Back to all projects",
      home: "Back to the home page",
    },
  ] as const)("keeps the choice of the language out of the header, and has the goal of a project in several lines and its options in one menu ($locale)", async (words) => {
    resetUiStateForTest();
    const app = await loadPluginApp(() => import("../app"));
    const snap = emptyBoardSnapshot(100);
    snap.locale = words.locale;
    snap.projects.push({
      projectId: "proj_basil",
      name: "Basil",
      kind: "standard",
      status: "active",
      defaultPipelineTemplateId: "pipe_standard",
      ultimateGoal: "",
      sourcePath: "C:/demo/basil",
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
          listHiddenCloudroomProjects: () => ({ projects: [] }),
          focusGmProject: (input: unknown) => ({
            snapshot: {
              ...snap,
              focusedProjectId: (input as { projectId?: string | null })?.projectId ?? null,
            },
          }),
        },
      },
    );
    onTestFinished(() => slot.lifecycle.unmount());
    const view = within(slot.container);
    const press = (name: string | RegExp) => fireEvent.click(view.getByRole("button", { name }));
    // The language is chosen in the settings only.
    const expectNoLanguageInHeader = () => {
      const header = within(slot.container.querySelector("header")!);
      expect(header.queryAllByRole("button", { name: /english|عربي|language|لغة/i })).toEqual([]);
    };
    expectNoLanguageInHeader();

    press(words.others);
    expectNoLanguageInHeader();
    expect(view.getByRole("button", { name: words.create })).toBeTruthy();
    press(/^Basil/);
    expectNoLanguageInHeader();
    press(words.menu);
    const menu = within(await slot.findByRole("dialog"));
    expect(menu.getByRole("button", { name: words.hide })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

    const goal = view.getByRole("textbox", { name: words.goal }) as HTMLTextAreaElement;
    expect(goal.tagName).toBe("TEXTAREA");
    fireEvent.change(goal, { target: { value: "line 1\nline 2" } });
    expect(goal.value).toBe("line 1\nline 2");

    press(words.all);
    press(words.home);
    expect(within(slot.container.querySelector("header")!).getByRole("button", { name: words.settings })).toBeTruthy();
    press(words.settings);
    expect(view.getAllByRole("combobox", { name: words.language })).toHaveLength(1);
  });
});
