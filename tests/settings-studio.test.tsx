// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import {
  DEFAULT_PHONE_PUSH_SETTINGS,
  emptyBoardSnapshot,
  type AgentSeat,
  type ProjectProfile,
} from "../src/shared/ui-model";
import { SettingsStudio } from "../src/app/SettingsStudio";
import { CapabilitiesHub } from "../src/app/CapabilitiesHub";
import { ProjectAgentModelsPanel } from "../src/app/ProjectAgentModelsPanel";
import { RosterAndDecisions } from "../src/app/RosterAndDecisions";
import { resetUiStateForTest } from "../src/app/store";

function makeProject(overrides: Partial<ProjectProfile> = {}): ProjectProfile {
  return {
    projectId: "proj_maj",
    name: "Majalis",
    kind: "standard",
    gitRemoteUrl: null,
    sourcePath: null,
    ultimateGoal: "Ship clean settings",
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
    designAutopilot: false,
    hasDesignReference: false,
    intakeStatus: "idle",
    autonomyMode: "full_autonomous",
    autoApproveMaxRisk: "medium",
    maxConcurrentSwarms: 4,
    maxAutoRevisions: 2,
    pausedByOwner: false,
    autoPublishSiteOnMilestone: false,
    projectGmOpsThreadId: null,
    autoResearchBeforeHuman: true,
    pinned: false,
    pinOrder: null,
    hidden: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeProjectSeat(overrides: Partial<AgentSeat> = {}): AgentSeat {
  return {
    id: "seat_proj_custom",
    name: "Unity Artist",
    role: "3D Artist",
    specialty: "Shaders",
    color: "#8b5cf6",
    avatarKind: "capsule",
    hat: "none",
    isGm: false,
    modelMode: "custom",
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "high",
    permissionMode: "auto",
    modelPool: [
      {
        providerId: "codex",
        model: "gpt-6.3-astra",
        reasoningLevel: "high",
        permissionMode: "auto",
      },
      {
        providerId: "acp-antigravity",
        model: "gemini-4-neon",
        reasoningLevel: "medium",
        permissionMode: "auto",
      },
    ],
    poolStrategy: "priority_fallback",
    scope: "project",
    projectId: "proj_maj",
    hiredBy: "owner",
    hireReason: "Custom shaders",
    lifecycleStatus: "active",
    retireReason: "",
    retiredAt: null,
    autoRetireWhenIdle: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("Settings Studio UI/UX & 10 bug fixes", () => {
  afterEach(() => {
    resetUiStateForTest();
    document.body.innerHTML = "";
  });

  it("renders unified SettingsStudio header, 4 sidebar tabs, live search quick-jump, sounds, zero nested buttons, and Western numerals", async () => {
    const proj = makeProject();
    const snap = emptyBoardSnapshot(100);
    snap.locale = "ar";
    snap.projects = [proj];
    const onChangeLocale = vi.fn();

    const view = renderSlot(
      {
        component: () => (
          <SettingsStudio
            snapshot={snap}
            selectedProject={proj}
            visibleProjects={[proj]}
            selectedProjectId={proj.projectId}
            locale="ar"
            onChangeLocale={onChangeLocale}
          />
        ),
      },
      {},
      {
        rpc: {
          getCapabilitiesAndPolicies: async () => ({ capabilities: null, snapshot: snap }),
        },
      },
    );

    const w = within(view.container);
    expect(w.getByText("الإعدادات")).toBeTruthy();
    expect(w.getByRole("tab", { name: /تخصيص المشاريع/ })).toBeTruthy();
    expect(w.getByRole("tab", { name: /النماذج الافتراضية/ })).toBeTruthy();
    expect(w.getByRole("tab", { name: /القدرات وموصّلات MCP/ })).toBeTruthy();
    expect(w.getByRole("tab", { name: /الذوق والأتمتة/ })).toBeTruthy();
    expect(view.container.querySelectorAll("button button").length).toBe(0);
    expect(/[٠-٩۰-۹]/.test(view.container.textContent ?? "")).toBe(false);

    // Search quick-jump -> Sounds jumps cleanly to Taste & Automation section
    const searchInput = w.getByLabelText("ابحث في الإعدادات");
    fireEvent.change(searchInput, { target: { value: "أصوات" } });
    const hit = await w.findByRole("button", { name: /أصوات مركز القيادة ومستوى الصوت/ });
    fireEvent.click(hit);
    expect(await w.findByText("أصوات مركز القيادة")).toBeTruthy();
    expect(w.getByLabelText(/مستوى الصوت/)).toBeTruthy();
    expect(w.getByLabelText("نطاق الذوق والأتمتة")).toBeTruthy();

    // Instant language switch
    fireEvent.click(w.getByRole("button", { name: "English (LTR)" }));
    expect(onChangeLocale).toHaveBeenCalledWith("en");
    view.lifecycle.unmount();
  });

  it("Bugs 1-4 & 8: CapabilitiesHub applies presets, optimistic switches, Quiet Hours selects, synced budget, MCP search & URL validation", async () => {
    const proj = makeProject({
      budgetPolicy: { dailyTokenLimit: 50000, softAlertPct: 80, hardPauseOnCap: false },
      scheduledQaIntervalHours: 0,
    });
    const snap = emptyBoardSnapshot(200);
    snap.locale = "ar";
    snap.projects = [proj];

    const catalog = Array.from({ length: 18 }, (_, i) => ({
      slug: `mcp-tool-${i + 1}`,
      label: `Tool ${i + 1}`,
      description: i === 17 ? "Target special connector" : "Sample connector",
      url: `https://example.com/mcp-${i + 1}`,
      authKind: "none" as const,
    }));

    const policyCalls: unknown[] = [];
    const pushCalls: unknown[] = [];
    const budgetCalls: unknown[] = [];
    const connectCalls: unknown[] = [];

    const view = renderSlot(
      {
        component: () => (
          <CapabilitiesHub
            project={proj}
            capabilities={{
              hostId: "h1",
              hostName: "Local",
              platform: "win32",
              maxPermissionMode: "full",
              browserWindowAvailable: true,
              browserInstanceId: null,
              browserGeneration: "0",
              browserHarnessInstalled: true,
              computerUseRunning: false,
              availablePluginClis: [],
              keySkills: [],
              skillCount: 12,
              computerUseActiveThreadIds: [],
              connectors: [],
              connectorCatalog: catalog,
              localModels: [],
              refreshedAt: Date.now(),
            }}
            phonePushSettings={DEFAULT_PHONE_PUSH_SETTINGS}
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          getCapabilitiesAndPolicies: async () => ({ capabilities: null, snapshot: snap }),
          updateProjectCapabilityPolicy: async (input: unknown) => {
            policyCalls.push(input);
            return { snapshot: snap };
          },
          updatePhonePushSettings: async (input: unknown) => {
            pushCalls.push(input);
            const s = (input as { settings: Partial<typeof DEFAULT_PHONE_PUSH_SETTINGS> }).settings;
            return { settings: { ...DEFAULT_PHONE_PUSH_SETTINGS, ...s }, snapshot: snap };
          },
          updateProjectBudgetPolicy: async (input: unknown) => {
            budgetCalls.push(input);
            return { snapshot: snap };
          },
          connectMcpConnector: async (input: unknown) => {
            connectCalls.push(input);
            return { ok: true, capabilities: null, snapshot: snap };
          },
        },
      },
    );

    const w = within(view.container);
    // 1-click preset applies full policy
    fireEvent.click(w.getByRole("button", { name: /استقلالية قصوى/ }));
    await waitFor(() => expect(policyCalls.length).toBe(1));

    // Essential switch visible, advanced inside <details>
    const disclosure = view.container.querySelector("details.cc-settings-disclosure") as HTMLDetailsElement;
    expect(disclosure).toBeTruthy();
    expect(disclosure.open).toBe(false);

    // Bug 2: Quiet Hours uses <select> (00:00-23:00), no mid-typing lockout
    const startSel = w.getByLabelText("بداية ساعات الهدوء") as HTMLSelectElement;
    expect(startSel.tagName).toBe("SELECT");
    fireEvent.change(startSel, { target: { value: "22" } });
    await waitFor(() => expect(pushCalls.length).toBe(1));
    expect((pushCalls[0] as { settings: { quietStartHour: number } }).settings.quietStartHour).toBe(22);

    // Bug 4: Budget dirty indicator & saving "0" normalizes input back to ""
    const tokenInput = w.getByLabelText(/حد الرموز اليومي/) as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "0" } });
    expect(w.getByText("تغييرات غير محفوظة")).toBeTruthy();
    fireEvent.click(w.getByRole("button", { name: "حفظ السياسة" }));
    await waitFor(() => expect(budgetCalls.length).toBe(1));
    expect((budgetCalls[0] as { budgetPolicy: { dailyTokenLimit: number | null } }).budgetPolicy.dailyTokenLimit).toBeNull();
    expect(tokenInput.value).toBe("");

    // Bug 8: MCP catalog search finds entry #18 beyond 14 & invalid URL is blocked inline
    fireEvent.click(w.getByRole("button", { name: "+ ربط موصّل MCP" }));
    fireEvent.change(w.getByLabelText("ابحث في موصّلات MCP"), { target: { value: "Tool 18" } });
    expect(w.getByText("Tool 18")).toBeTruthy();
    fireEvent.change(w.getByPlaceholderText("اسم الموصّل المخصص"), { target: { value: "MyMcp" } });
    fireEvent.change(w.getByPlaceholderText("https://example.com/mcp"), { target: { value: "ftp://bad" } });
    fireEvent.click(w.getByRole("button", { name: "إضافة وربط" }));
    expect(connectCalls.length).toBe(0);
    expect(await w.findByRole("alert")).toBeTruthy();
    view.lifecycle.unmount();
  });

  it("Bug 5 & 7: dedicated project agent displays modelPool chips, supports move-up/remove, and clears stale identity drafts", async () => {
    const proj = makeProject();
    const seat = makeProjectSeat();
    const snap = emptyBoardSnapshot(300);
    snap.locale = "ar";
    snap.projects = [proj];
    snap.seats = [seat];

    const savedPayloads: Array<Record<string, unknown>> = [];

    const view = renderSlot(
      {
        component: () => (
          <ProjectAgentModelsPanel
            project={proj}
            projects={[proj]}
            seats={[seat]}
            overrides={[]}
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          upsertAgentSeat: async (input: unknown) => {
            savedPayloads.push(input as Record<string, unknown>);
            return { snapshot: snap };
          },
        },
      },
    );

    const w = within(view.container);
    // Cute badge monogram rendered
    expect(view.container.querySelector(".cc-seat-badge")?.textContent).toBe("U");
    fireEvent.click(w.getByRole("button", { name: "تعديل" }));

    // Model pool chips visible for dedicated project agent
    expect(w.getByText("codex/gpt-6.3-astra (high)")).toBeTruthy();
    expect(w.getByText("acp-antigravity/gemini-4-neon (medium)")).toBeTruthy();

    // Move second model up
    const moveUpBtns = w.getAllByRole("button", { name: "رفع الأولوية" });
    fireEvent.click(moveUpBtns[1]!);
    await waitFor(() => expect(savedPayloads.length).toBe(1));
    expect((savedPayloads[0]!.modelPool as Array<{ model: string }>)[0]?.model).toBe("gemini-4-neon");

    // Remove first model
    const removeBtns = w.getAllByRole("button", { name: "حذف النموذج" });
    fireEvent.click(removeBtns[0]!);
    await waitFor(() => expect(savedPayloads.length).toBe(2));
    expect((savedPayloads[1]!.modelPool as Array<unknown>).length).toBe(1);

    // Edit identity -> save clears draft so future server updates show cleanly
    const nameInput = w.getByLabelText("اسم الوكيل Unity Artist") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Temp Name" } });
    fireEvent.click(w.getByRole("button", { name: "حفظ الهوية" }));
    await waitFor(() => expect(savedPayloads.length).toBe(3));
    expect(savedPayloads[2]!.name).toBe("Temp Name");
    expect(nameInput.value).toBe("Unity Artist");
    view.lifecycle.unmount();
  });

  it("Bug 6: RosterAndDecisions standalone taste tab sends selected explicit scope (global vs project)", async () => {
    const proj = makeProject();
    const snap = emptyBoardSnapshot(400);
    snap.locale = "ar";
    snap.projects = [proj];
    const tasteCalls: unknown[] = [];

    const view = renderSlot(
      {
        component: () => (
          <RosterAndDecisions
            seats={snap.seats}
            projectSeatOverrides={[]}
            tasteProfile={[]}
            projects={[proj]}
            selectedProjectId={proj.projectId}
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          upsertTastePreference: async (input: unknown) => {
            tasteCalls.push(input);
            return { snapshot: snap };
          },
        },
      },
    );

    const w = within(view.container);
    fireEvent.click(w.getByRole("tab", { name: "الذوق والأتمتة" }));
    const scopeSel = w.getByLabelText("نطاق الذوق والأتمتة") as HTMLSelectElement;
    fireEvent.change(scopeSel, { target: { value: "global" } });
    fireEvent.change(w.getByPlaceholderText(/أضف تفضيل ذوق/), { target: { value: "cozy-minimal" } });
    fireEvent.click(w.getByRole("button", { name: "إضافة تفضيل" }));
    await waitFor(() => expect(tasteCalls.length).toBe(1));
    expect((tasteCalls[0] as { projectId: string | null }).projectId).toBeNull();
    view.lifecycle.unmount();
  });
});
