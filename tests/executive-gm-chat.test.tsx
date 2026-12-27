// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import { ensureExecutiveGmOpsThread } from "../src/server/orchestrator";
import { escalateToExecutiveGm } from "../src/server/escalations";
import {
  buildExecutivePortfolioSummary,
  buildLiveExecutiveFollowUps,
  formatLivePortfolioPulseForPrompt,
} from "../src/shared/executive-followups";
import {
  emptyBoardSnapshot,
  formatGmInstructions,
  type ProjectProfile,
} from "../src/shared/model";
import { GmChatFixedTab } from "../app";
import { ExecutiveLiveFollowUps } from "../src/app/ExecutiveLiveFollowUps";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import {
  applySnapshot,
  setActiveChatSeatId,
  setGmChatScope,
  setLocalLocale,
  setSelectedProjectId,
} from "../src/app/store";

function makePortfolioDb(): CommandCenterDb {
  const sqlite = new Database(":memory:");
  const db = new CommandCenterDb(sqlite);
  const names = [
    "Majalis",
    "Siraj",
    "Aryoon",
    "Tanfeeth",
    "Barq",
    "CommandCenter",
    "Company-Board",
    "Coolflex",
    "FalconEye",
    "Homiva",
    "Kryptonia",
    "MIDAS",
    "MapTilesDownloader",
    "StoryLens",
    "Tuno",
    "ishosting-control",
  ];
  db.syncProjects(names.map((name) => ({ id: `proj_${name.toLowerCase()}`, name, kind: "standard" })));
  db.updateProjectProfile({ projectId: "proj_majalis", ultimateGoal: "Ship Majalis 10 games", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_siraj", ultimateGoal: "Zero fee quality pipeline", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_aryoon", ultimateGoal: "Ship Aryoon Android", autonomyMode: "full_autonomous" });
  db.updateProjectProfile({ projectId: "proj_tanfeeth", ultimateGoal: "Ready for shipping", autonomyMode: "full_autonomous" });

  const tM1 = db.createTask({ projectId: "proj_majalis", title: "M1 done" });
  db.updateTask(tM1.id, { stage: "done" }, "owner");
  const tM2 = db.createTask({ projectId: "proj_majalis", title: "M2 live" });
  db.updateTask(tM2.id, { stage: "doing" }, "owner");

  const tS1 = db.createTask({ projectId: "proj_siraj", title: "S1 blocked" });
  db.updateTask(tS1.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "owner");
  const tS2 = db.createTask({ projectId: "proj_siraj", title: "S2 doing" });
  db.updateTask(tS2.id, { stage: "doing" }, "owner");

  const tA1 = db.createTask({ projectId: "proj_aryoon", title: "A1 doing" });
  db.updateTask(tA1.id, { stage: "doing" }, "owner");

  const tT1 = db.createTask({ projectId: "proj_tanfeeth", title: "T1 shipped" });
  db.updateTask(tT1.id, { stage: "done" }, "owner");

  return db;
}

describe("Executive GM Chat Redesign & Real-Time Portfolio Coaching", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    setLocalLocale("ar");
    setGmChatScope(null);
    setActiveChatSeatId(null);
    setSelectedProjectId(null);
  });

  it("renders zero worker/specialist tabs in Executive GM mode, shows live portfolio counts & Ops Log, and keeps tabs for specific projects", async () => {
    const db = makePortfolioDb();
    db.setLocale("ar");
    db.setGmThreadId("thr_exec_main");
    db.setExecutiveOpsThreadId("thr_exec_ops");
    const snap = db.getSnapshot();
    setLocalLocale("ar");
    applySnapshot(snap);
    setSelectedProjectId("proj_majalis");
    setGmChatScope("executive");
    setActiveChatSeatId("executive");

    const view = renderSlot(
      { component: GmChatFixedTab },
      {},
      {
        rpc: {
          getBoardSnapshot: () => ({ snapshot: snap }),
        },
      },
    );

    const w = within(view.container);
    // Clean boardroom header — NO worker tabs!
    expect(view.container.querySelector(".cc-agent-tabs-strip")).toBeNull();
    expect(w.queryByText("Architect")).toBeNull();
    expect(w.queryByText("Builder")).toBeNull();
    expect(w.queryByText("QA Verifier")).toBeNull();
    expect(w.queryByText("Researcher")).toBeNull();
    expect(w.queryByText("Reviewer")).toBeNull();

    // Live portfolio pulse pills & Ops Log button
    expect(w.getByText("16 مشروعاً")).toBeTruthy();
    expect(w.getByText("3 نشط")).toBeTruthy();
    expect(w.getByText("12 بلا هدف")).toBeTruthy();
    expect(w.getByText("1 مكتمل")).toBeTruthy();
    expect(w.getByRole("button", { name: "سجل العمليات" })).toBeTruthy();
    expect(w.getByRole("button", { name: /← فريق Majalis/ })).toBeTruthy();
    expect(w.getByText("المتابعات الحية")).toBeTruthy();
    expect(/[٠-٩۰-۹]/.test(view.container.textContent ?? "")).toBe(false);

    // Switching to project team brings back AgentChatTabs
    fireEvent.click(w.getByRole("button", { name: /← فريق Majalis/ }));
    await waitFor(() => {
      expect(view.container.querySelector(".cc-agent-tabs-strip")).not.toBeNull();
    });
    expect(w.getByText("GM — Majalis")).toBeTruthy();
    view.lifecycle.unmount();
  });

  it("classifies all 16 projects and updates follow-ups reactively as decisions resolve", () => {
    const db = makePortfolioDb();
    let snap = db.getSnapshot();
    const summary = buildExecutivePortfolioSummary(snap);
    expect(summary.totalProjects).toBe(16);
    expect(summary.activeProjects).toHaveLength(3);
    expect(summary.completedProjects).toHaveLength(1);
    expect(summary.noGoalProjects).toHaveLength(12);

    // Add open decision -> urgent follow-up appears
    const dec = db.askDecision({
      projectId: "proj_majalis",
      prompt: "Choose launch title?",
      choices: ["A", "B"],
      category: "requirements",
      blocking: true,
    });
    snap = db.getSnapshot();
    const withUrgent = buildLiveExecutiveFollowUps(snap, { locale: "ar", lens: "smart" });
    expect(withUrgent.some((i) => i.category === "urgent")).toBe(true);
    expect(withUrgent.some((i) => i.category === "inactive")).toBe(true);

    // Resolve decision -> urgent card disappears immediately!
    db.answerDecision(dec.id, "A");
    snap = db.getSnapshot();
    const afterResolve = buildLiveExecutiveFollowUps(snap, { locale: "ar", lens: "smart" });
    expect(afterResolve.some((i) => i.category === "urgent")).toBe(false);

    // Vision lens surfaces V2 for completed Tanfeeth
    const visionItems = buildLiveExecutiveFollowUps(snap, { locale: "ar", lens: "vision" });
    expect(visionItems.some((i) => i.title.includes("Tanfeeth"))).toBe(true);

    // Inactive lens surfaces goalless projects
    const inactiveItems = buildLiveExecutiveFollowUps(snap, { locale: "ar", lens: "inactive" });
    expect(inactiveItems.some((i) => i.title.includes("12 بلا هدف"))).toBe(true);

    // Prompt pulse stays compact and lists all 12 goalless projects
    const pulse = formatLivePortfolioPulseForPrompt(snap, "ar");
    expect(pulse.length).toBeLessThanOrEqual(900);
    expect(pulse).toContain("Barq");
    expect(pulse).toContain("StoryLens");
  });

  it("keeps formatGmInstructions <= 3500 chars with 16 projects and lists every goalless & completed project", () => {
    const db = makePortfolioDb();
    const snap = db.getSnapshot();
    const instructions = formatGmInstructions(snap, null);
    expect(instructions.length).toBeLessThanOrEqual(3500);
    expect(instructions).toContain("Strategic Portfolio Coach");
    expect(instructions).toContain("Completed 100%");
    expect(instructions).toContain("Tanfeeth");
    expect(instructions).toContain("No Goal Yet (12)");
    for (const name of ["Barq", "CommandCenter", "Company-Board", "Coolflex", "FalconEye", "Homiva", "Kryptonia", "MIDAS", "MapTilesDownloader", "StoryLens", "Tuno", "ishosting-control"]) {
      expect(instructions).toContain(name);
    }
  });

  it("supports ExecutiveLiveFollowUps lens switching, 1-click send, and persisted custom follow-ups", async () => {
    const db = makePortfolioDb();
    const snap = db.getSnapshot();
    const onSend = vi.fn(async () => undefined);
    const onSave = vi.fn(async () => undefined);

    const view = renderSlot(
      {
        component: () => (
          <ExecutiveLiveFollowUps
            snapshot={snap}
            locale="ar"
            onSendPrompt={onSend}
            onSaveCustomFollowUps={onSave}
          />
        ),
      },
      {},
      { rpc: {} },
    );
    const w = within(view.container);
    expect(view.container.querySelectorAll("button button").length).toBe(0);

    // Switch lens to خاملة وبلا هدف
    fireEvent.click(w.getByRole("tab", { name: /خاملة وبلا هدف/ }));
    expect(w.getByText(/تفعيل المشاريع الخاملة/)).toBeTruthy();

    // Send first suggestion
    const sendBtns = w.getAllByRole("button", { name: "إرسال ↵" });
    fireEvent.click(sendBtns[0]!);
    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });

    // Add custom follow-up
    fireEvent.click(w.getByRole("button", { name: "+ مخصّص" }));
    fireEvent.change(w.getByPlaceholderText("عنوان المتابعة المختصر..."), {
      target: { value: "مراجعة أسبوعية للرؤية" },
    });
    fireEvent.change(
      w.getByPlaceholderText("اكتب التوجيه الذي تريد إرساله للمدير التنفيذي بنقرة واحدة..."),
      { target: { value: "راجع كل المشاريع الـ 16 واقترح أولوية الأسبوع القادم." } },
    );
    fireEvent.click(w.getByRole("button", { name: "حفظ" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            title: "مراجعة أسبوعية للرؤية",
            pinned: true,
          }),
        ]),
      );
    });
    view.lifecycle.unmount();
  });

  it("suppresses only Cloudroom static Follow-ups card when hideNativeFollowUps=true", async () => {
    const view = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary locale="ar" hideNativeFollowUps>
            <div data-markdown-preview="true">
              <p>Assistant message with word Follow-ups inside text</p>
            </div>
            <div data-testid="native-fu-card">
              <span>Follow-ups</span>
              <button type="button">Send</button>
            </div>
            <div data-testid="composer">
              <textarea placeholder="Reply" />
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      { rpc: {} },
    );

    await waitFor(() => {
      const card = view.container.querySelector('[data-testid="native-fu-card"]');
      expect(card?.getAttribute("data-cc-native-followups-suppressed")).toBe("true");
    });
    const msg = view.container.querySelector('[data-markdown-preview="true"]');
    expect(msg?.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    const composer = view.container.querySelector('[data-testid="composer"]');
    expect(composer?.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    view.lifecycle.unmount();
  });

  it("never suppresses composer shell, editor, or enhance banners when ProseMirror locks or remounts", async () => {
    const view = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary locale="ar" hideNativeFollowUps>
            <div data-app-composer="" data-app-composer-role="primary" data-promptbox-shell="" className="space-y-2">
              <div data-testid="banner-stack" className="grid gap-2">
                <section data-testid="native-followups-section" aria-label="followups" className="empty:hidden">
                  <div role="group" aria-label="Suggested follow-ups">
                    <span>Follow-ups</span>
                    <button type="button">Send</button>
                  </div>
                </section>
                <div data-testid="enhance-banner">
                  <span>Enhancing prompt...</span>
                  <button type="button">Send</button>
                </div>
              </div>
              <div data-testid="composer-anchor" data-follow-up-composer-anchor="">
                <div data-promptbox-input-region="">
                  <div
                    data-testid="pm-editor"
                    data-promptbox-editor-content=""
                    className="ProseMirror"
                    contentEditable={true}
                    suppressContentEditableWarning
                  >
                    Draft prompt
                  </div>
                </div>
                <div data-prompt-shaper-actions="">
                  <button type="button">Improve prompt</button>
                </div>
              </div>
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      { rpc: {} },
    );

    const appComposer = view.container.querySelector("[data-app-composer]") as HTMLElement;
    const bannerStack = view.container.querySelector('[data-testid="banner-stack"]') as HTMLElement;
    const followupsSection = view.container.querySelector('[data-testid="native-followups-section"]') as HTMLElement;
    const enhanceBanner = view.container.querySelector('[data-testid="enhance-banner"]') as HTMLElement;
    const anchor = view.container.querySelector('[data-testid="composer-anchor"]') as HTMLElement;
    const editor = view.container.querySelector('[data-testid="pm-editor"]') as HTMLElement;
    const shaper = view.container.querySelector("[data-prompt-shaper-actions]") as HTMLElement;

    await waitFor(() => {
      expect(followupsSection.getAttribute("data-cc-native-followups-suppressed")).toBe("true");
    });
    expect(bannerStack.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(enhanceBanner.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();

    // Simulate improve-prompt calling setInputLock(true) and mutating shaper actions.
    editor.setAttribute("contenteditable", "false");
    const spinner = document.createElement("span");
    spinner.textContent = "Working";
    shaper.appendChild(spinner);
    await new Promise((r) => setTimeout(r, 180));

    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(editor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(enhanceBanner.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(bannerStack.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(followupsSection.getAttribute("data-cc-native-followups-suppressed")).toBe("true");

    // Simulate .ProseMirror temporarily unmounting inside [data-follow-up-composer-anchor].
    editor.remove();
    await new Promise((r) => setTimeout(r, 180));
    expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    expect(anchor.getAttribute("data-cc-native-followups-suppressed")).toBeNull();

    // Verify self-healing removes a stale suppression attribute from protected composer chrome.
    appComposer.setAttribute("data-cc-native-followups-suppressed", "true");
    const pulse = document.createElement("span");
    shaper.appendChild(pulse);
    await waitFor(() => {
      expect(appComposer.getAttribute("data-cc-native-followups-suppressed")).toBeNull();
    });

    view.lifecycle.unmount();
  });

  it("routes L2 Executive escalations to hidden executiveOpsThreadId without polluting visible gmThreadId", async () => {
    const db = makePortfolioDb();
    db.setGmThreadId("thr_exec_visible");
    const task = db.getSnapshot().tasks.find((t) => t.projectId === "proj_majalis")!;
    const esc = db.createEscalation({
      projectId: "proj_majalis",
      taskId: task.id,
      obstacleSummary: "Build loop failure",
      level: "project_gm",
    });

    const sent: Array<{ threadId: string; text: string }> = [];
    const spawned: Array<{ visibility?: string; title?: string; pluginMetadata?: Record<string, unknown> }> = [];
    const mockRoom = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: {
          list: vi.fn(async () => [{ id: "proj_majalis", name: "Majalis", kind: "standard" }]),
        },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_majalis", status: "idle" } as never),
          ),
          spawn: vi.fn(async (args: { visibility?: string; title?: string; pluginMetadata?: Record<string, unknown> }) => {
            spawned.push(args);
            return makeThreadResponse({
              id: "thr_exec_ops_hidden",
              projectId: "proj_majalis",
              title: String(args.title ?? ""),
            });
          }),
          send: vi.fn(async (args: { threadId: string; input: Array<{ text?: string }> }) => {
            sent.push({ threadId: args.threadId, text: args.input[0]?.text ?? "" });
            return { ok: true };
          }),
          archive: vi.fn(async () => undefined),
        },
      },
    } as unknown as Parameters<typeof ensureExecutiveGmOpsThread>[0];

    await escalateToExecutiveGm(mockRoom, db, {
      escalationId: esc.id,
      l1Summary: "Could not solve in L1",
      whatWasTried: "Tried twice",
    });

    expect(db.getExecutiveOpsThreadId()).toBe("thr_exec_ops_hidden");
    expect(spawned[0]?.visibility).toBe("hidden");
    expect(spawned[0]?.pluginMetadata?.ops).toBe(true);
    expect(sent.some((m) => m.threadId === "thr_exec_ops_hidden")).toBe(true);
    expect(sent.some((m) => m.threadId === "thr_exec_visible")).toBe(false);
    // Unused import guard for emptyBoardSnapshot / ProjectProfile
    const _snap = emptyBoardSnapshot(1);
    const _p: ProjectProfile | null = _snap.projects[0] ?? null;
    expect(_p).toBeNull();
  });
});
