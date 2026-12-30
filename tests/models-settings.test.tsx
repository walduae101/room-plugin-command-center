// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ProjectModels } from "../src/app/ProjectModels";
import { applySnapshot, resetUiStateForTest, useBoardUi } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { NoModelAvailableError } from "../src/server/adaptive-router";
import { ExecutiveCenterDb } from "../src/server/db";
import { changeModels, followHisList, takeBackModels, type WithOwnModels } from "../src/server/model-changes";
import { dispatchTaskStep } from "../src/server/orchestrator";
import {
  clearAccountTelemetryStateForTest,
  discoverAllProviderCatalogs,
  pauseFailedProvider,
  setCachedTelemetryForTest,
} from "../src/server/provider-telemetry";
import type { ModelsChange } from "../src/server/rpc-contract";
import { syncUnifiedModelController } from "../src/server/unified-model-controller";
import { boardSnapshotSchema } from "../src/shared/model";
import { ownName, type AutoModelPlanEntry, type ModelChoiceEntry } from "../src/shared/ui-model";
import { REAL_MODELS, providersDouble, type ModelLists } from "./models-fixture";
import { Settings } from "./settings-fixture";

const MIN = 60_000;
const HOUR = 60 * MIN;
const entry = (providerId: string, model: string, enabled = true): AutoModelPlanEntry => ({
  providerId,
  model,
  reasoningEffort: "auto",
  enabled,
});
const own = (...models: Array<[string, string]>): ModelChoiceEntry[] =>
  models.map(([providerId, model]) => ({ providerId, model, reasoningLevel: "high", permissionMode: null }));
const CODEX = entry("codex", "gpt-6.3-astra");
const CLAUDE = entry("claude-code", "claude-opus-5-5[1m]");
const GEMINI: [string, string] = ["acp-antigravity", "gemini-4-neon"];
const LISTED: [string, string] = [CLAUDE.providerId, CLAUDE.model];
/** What he reads, also before a provider has said the name of its model. */
const CODEX_NAME = "GPT-6.3-Astra";
const CLAUDE_NAME = "Opus 5.5 (1M)";

function setup(plan: AutoModelPlanEntry[]): ExecutiveCenterDb {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous", status: "active" });
  db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: true, syncCloudroomDefaultProvider: true, autoModelPlanMode: "strict_allowlist", autoModelPlan: plan });
  return db;
}

/** Room double with Cloudroom's own default provider for new chats. */
function fakeRoom(defaultProviderId: string) {
  const savedDefaults: string[] = [];
  const spawn = vi.fn(async () => ({ id: "thr_1", environmentId: "env_1" }));
  let generalSettings: Record<string, unknown> = {
    defaultMachineAccess: null,
    defaultProviderId,
    hiddenProviderIds: [],
    machineGitCredentialsEnabled: true,
    machineServerUrl: null,
    managedBranchPrefix: "room/",
    showDiagnosticEvents: false,
    showKeyboardHints: true,
    steerActiveThreadOnEnter: false,
    streamerMode: false,
    telemetryEnabled: true,
  };
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      system: {
        usageLimits: async () => ({}),
        config: async () => ({ generalSettings }),
        updateGeneralSettings: async (patch: Record<string, unknown>) => {
          savedDefaults.push(String(patch.defaultProviderId));
          generalSettings = { ...generalSettings, ...patch };
          return {};
        },
      },
      threads: { spawn, get: async () => null, list: async () => [] },
      providers: { list: async () => [], models: async () => ({}) },
      plugins: { callRpc: async () => null },
      cloudroom: { status: async () => ({ ready: true, planUsage: null }) },
      projects: { list: async () => [] },
    },
  } as unknown as RoomPluginApi;
  return { room, savedDefaults, spawn };
}

/** The settings page, fed with what the server saved. */
function renderPage(
  db: ExecutiveCenterDb,
  locale: "ar" | "en",
  rpc: Record<string, (input: never) => Promise<unknown>> = {},
) {
  applySnapshot(boardSnapshotSchema.parse(db.getSnapshot()));
  const view = renderSlot({ component: () => <Settings locale={locale} /> }, {}, {
    rpc: { getProviderModelCatalog: async () => ({ updatedAt: 0, providers: [] }), ...rpc },
  });
  const text = () => (view.container.textContent ?? "").replace(/[\u2068\u2069]/g, "");
  const rows = () => [...view.container.querySelectorAll(".cc-model-rows > li")].map((row) => row.textContent ?? "");
  return {
    ...view,
    text,
    rows,
    openList: () => fireEvent.click(view.getByRole("button", { name: locale === "ar" ? /^قائمتك:/ : /^Your list:/ })),
    openOffers: () => fireEvent.focus(view.getByRole("searchbox", { name: locale === "ar" ? "أضف نموذجاً" : "Add a model" })),
    offer: (provider: string) => view.getByRole("region", { name: provider }),
  };
}

const ACTIVE_CLAIM = /يعمل فريقك الآن|فيعمل فريقك|· يعمل الآن|Your team works with|your team works with|Working now/;
const NON_WESTERN_DIGIT = /[٠-٩۰-۹]/;

beforeEach(() => {
  resetUiStateForTest();
  keptState.clear();
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the settings never name an active model while none can run", () => {
  it.each(["ar", "en"] as const)(
    "Codex is out for 147 hours and Claude for 4 minutes: Cloudroom's default stays, nothing starts, and the screen says when work goes on (%s)",
    async (locale) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const db = setup([CODEX, CLAUDE]);
      const { room, savedDefaults, spawn } = fakeRoom("codex");
      const codexBack = Date.now() + 147 * HOUR;
      db.upsertProviderHealth({
        providerId: "codex",
        displayName: "Codex",
        status: "blocked",
        usedPercent: 100,
        resetsAtMs: codexBack,
        reason: "Weekly limit reached",
        ready: true,
      });
      db.upsertProviderHealth({
        providerId: "claude-code",
        displayName: "Claude Code",
        status: "allowed",
        usedPercent: 10,
        resetsAtMs: null,
        ready: true,
      });
      await syncUnifiedModelController(room, db);
      expect(savedDefaults).toEqual(["claude-code"]);

      vi.setSystemTime(Date.now() + HOUR);
      const claudeBack = Date.now() + 4 * MIN;
      pauseFailedProvider(db, { providerId: "claude-code", kind: "outage", errorText: "HTTP 503" });
      const state = await syncUnifiedModelController(room, db);
      expect(state).toMatchObject({ noModelAvailable: true, nextModelAvailableAt: claudeBack });
      expect(savedDefaults).toEqual(["claude-code"]);

      const task = db.createTask({
        projectId: "p1",
        title: "Fix the checkout button",
        assignedSeatId: "seat_builder",
        useSwarm: true,
      });
      await expect(dispatchTaskStep(room, db, task.id, { force: true })).rejects.toThrow(
        NoModelAvailableError,
      );
      expect(spawn).not.toHaveBeenCalled();

      const page = renderPage(db, locale);
      const text = page.text();
      expect(text).toContain(locale === "ar" ? "لا يتوفر أي نموذج مسموح به قبل" : "No allowed model can run before");
      expect(text).toContain(locale === "ar" ? `يعود أولاً ${CLAUDE_NAME}` : `${CLAUDE_NAME} is back first`);
      expect(text).toContain(state.noModelMessage![locale]);
      page.openList();
      expect(page.rows()).toHaveLength(2);
      for (const shown of [text, page.text()]) {
        expect(shown).not.toMatch(ACTIVE_CLAIM);
        expect(shown).not.toMatch(NON_WESTERN_DIGIT);
      }
    },
  );

  it.each(["ar", "en"] as const)("a list with every model paused says that no work starts (%s)", async (locale) => {
    const db = setup([{ ...CODEX, enabled: false }, { ...CLAUDE, enabled: false }]);
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", ready: true });
    await syncUnifiedModelController(fakeRoom("codex").room, db);

    const page = renderPage(db, locale);
    const first = page.text();
    page.openList();
    // The settings and the page of the list both say it.
    for (const text of [first, page.text()]) {
      expect(text).toContain(locale === "ar" ? "لذلك لا يبدأ أي عمل" : "so no work starts");
      expect(text).not.toMatch(ACTIVE_CLAIM);
      // Nothing comes back by itself here, so the screen names no next model.
      expect(text).not.toMatch(/يعود أولاً|is back first/);
    }
  });

  it.each([
    ["ar", "نفدت حصته الآن", /^الحصص والحسابات/, "بقي من Claude Code 60%"],
    ["en", "used up for now", /^Quotas and accounts/, "60% left of Claude Code"],
  ] as const)("a model whose own quota has run out is marked beside another one that runs (%s)", (locale, usedUp, quotas, left) => {
    const db = setup([CLAUDE, entry("claude-code", "claude-sonnet-5-5")]);
    const window = { remainingPct: 0, windowDurationMs: null, hoursLeft: null, daysLeft: null };
    const resetsAtMs = Date.now() + 5 * 24 * HOUR;
    db.upsertProviderHealth({
      providerId: "claude-code",
      displayName: "Claude Code",
      status: "allowed",
      usedPercent: 40,
      windows: [
        { ...window, label: "Weekly limit", usedPercent: 40, remainingPct: 60, resetsAtMs },
        { ...window, label: "Weekly Opus limit", usedPercent: 100, resetsAtMs },
      ],
      ready: true,
    });

    const page = renderPage(db, locale);
    // The closed line says it already.
    expect(page.text()).toContain(left);
    fireEvent.click(page.getByRole("button", { name: quotas }));
    expect(page.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("60");
    page.openList();
    const [opus, sonnet] = page.rows();
    expect(opus).toContain(usedUp);
    expect(opus).not.toMatch(/\d%/);
    expect(sonnet).not.toContain(usedUp);
  });

  it.each([
    ["ar", `نموذجك الأول ${CODEX_NAME} غير متاح الآن، فيعمل فريقك بـ${CLAUDE_NAME}.`],
    ["en", `Your first model ${CODEX_NAME} is not available now, so your team works with ${CLAUDE_NAME}.`],
  ] as const)("says in plain words why another model than the first one runs (%s)", async (locale, reason) => {
    const db = setup([CODEX, CLAUDE]);
    db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", ready: true });
    pauseFailedProvider(db, { providerId: "codex", kind: "limit", errorText: "You've hit your usage limit." });
    await syncUnifiedModelController(fakeRoom("codex").room, db);

    const text = renderPage(db, locale).text();
    expect(text).toContain(reason);
    expect(text).not.toMatch(/unavailable|->|codex\//);
  });

  it("still names the active model while one can run", async () => {
    const db = setup([CODEX, CLAUDE]);
    db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", ready: true });
    await syncUnifiedModelController(fakeRoom("codex").room, db);

    const page = renderPage(db, "en");
    expect(page.text()).toContain(`Your team works with ${CODEX_NAME} now, with 1 model after it.`);
    page.openList();
    expect(page.rows().map((row) => row.includes("working now"))).toEqual([true, false]);
  });
});

describe("the settings show what each provider really offers", () => {
  const [astra, ...codexRest] = REAL_MODELS.codex!;
  const opus = REAL_MODELS["claude-code"]!.find((m) => m.model === CLAUDE.model)!;
  /** Codex keeps the listed model only for existing choices, Claude dropped it, Antigravity does not answer. */
  const changed = (): ModelLists => ({
    offered: {
      codex: codexRest,
      "claude-code": REAL_MODELS["claude-code"]!.filter((m) => m !== opus),
      "acp-antigravity": [],
    },
    older: { codex: [astra!] },
    errors: { "acp-antigravity": { providerId: "acp-antigravity", code: "timeout" } },
  });

  async function boardWith(lists: ModelLists) {
    const db = setup([CODEX, CLAUDE]);
    for (const providerId of Object.keys(lists.offered)) {
      db.upsertProviderHealth({ providerId, displayName: providerId, status: "allowed", ready: true });
    }
    const room = {
      log: { warn: vi.fn() },
      sdk: { providers: providersDouble(lists) },
    } as unknown as RoomPluginApi;
    const catalog = await discoverAllProviderCatalogs(room, db, { force: true });
    return { db, catalog };
  }

  it.each([
    [
      "ar",
      "نموذج أقدم يعمل ما دام في قائمتك",
      "لم يعد المزوّد يقدّمه، غير مستخدم",
      "لم يجب في الوقت المحدد",
      "لم يؤكد المزوّد هذه القائمة بعد",
    ],
    [
      "en",
      "older model, works while it is in your list",
      "no longer offered, not used",
      "It did not answer in time",
      "The provider has not confirmed this list yet",
    ],
  ] as const)("marks an older, a dropped and an unconfirmed model in plain words (%s)", async (locale, older, dropped, late, unconfirmed) => {
    const { db, catalog } = await boardWith(changed());
    const view = renderPage(db, locale, { getProviderModelCatalog: async () => catalog });
    view.openList();
    view.openOffers();
    await view.findByText("Opus 5 (1M)");
    const rows = view.rows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(CODEX_NAME);
    expect(rows[0]).toContain(older);
    expect(rows[0]).not.toContain(dropped);
    // Its provider names it no more, so its id is made readable.
    expect(rows[1]).toContain(CLAUDE_NAME);
    expect(rows[1]).toContain(dropped);

    expect(view.offer("acp-antigravity").textContent).toContain(late);
    expect(view.offer("acp-antigravity").textContent).toContain(unconfirmed);
    for (const provider of ["codex", "claude-code"]) {
      expect(view.offer(provider).textContent).not.toContain(unconfirmed);
      expect(view.offer(provider).textContent).not.toContain(late);
    }
    const text = view.text();
    expect(text).not.toMatch(/existing_only|no_longer_offered|sign_in|undefined|\btimeout\b/);
    expect(text).not.toMatch(NON_WESTERN_DIGIT);
    expect(view.container.querySelectorAll("button button")).toHaveLength(0);
  });

  it("the lists read before are there at once; a slow provider only delays the news", async () => {
    const { db, catalog } = await boardWith(changed());
    const before = { ...catalog, providers: catalog.providers.filter((g) => g.providerId === "codex") };
    let answerAll: (value: typeof catalog) => void = () => undefined;
    const all = new Promise<typeof catalog>((resolve) => (answerAll = resolve));
    const view = renderPage(db, "en", {
      getProviderModelCatalog: async (input: { known?: boolean }) => (input.known ? before : all),
    });
    view.openList();
    view.openOffers();
    await waitFor(() => expect(view.offer("codex")).toBeTruthy());
    expect(view.container.textContent).not.toContain("Opus 5 (1M)");
    answerAll(catalog);
    expect(await view.findByText("Opus 5 (1M)")).toBeTruthy();
  });

  it("'All models of' a provider leaves out what is kept only for existing choices", async () => {
    const { db, catalog } = await boardWith(changed());
    db.setSmartHarnessPolicy({ autoModelPlan: [] });
    const saved: AutoModelPlanEntry[][] = [];
    const view = renderPage(db, "en", {
      getProviderModelCatalog: async () => catalog,
      updateSmartHarnessPolicy: async ({ policy }: { policy: { autoModelPlan: AutoModelPlanEntry[] } }) => {
        saved.push(policy.autoModelPlan);
        return { snapshot: db.getSnapshot() };
      },
    });
    view.openList();
    view.openOffers();
    fireEvent.click(await view.findByRole("button", { name: /^All models of .*codex.* \(8\)$/ }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]!.map((e) => e.model)).toEqual(codexRest.map((m) => m.model));
  });
});

describe("the settings show which saved models are not used", () => {
  /** An agent, a project's agent, a project manager and all managers want a model outside the list. */
  function boardWithOwnModels() {
    const db = setup([CODEX, CLAUDE]);
    const saveSeat = (id: string, modelPool: ModelChoiceEntry[]) => {
      const seat = db.getSeat(id)!;
      db.upsertSeat({ id, name: seat.name, role: seat.role, modelMode: "custom", modelPool });
    };
    saveSeat("seat_gm", own(LISTED));
    saveSeat("seat_builder", own(GEMINI));
    saveSeat("seat_reviewer", own(LISTED, GEMINI));
    db.upsertProjectSeatOverride({
      projectId: "p1",
      seatId: "seat_qa",
      modelMode: "custom",
      modelPool: own(GEMINI),
    });
    db.updateProjectProfile({ projectId: "p1", gmMode: "custom", gmModelPool: own(GEMINI) });
    db.setAllProjectsGmDefault({ mode: "custom", modelPool: own(GEMINI) });
    return db;
  }

  /** The agents of all projects, or those of project p1. */
  function renderAgents(db: ExecutiveCenterDb, { of, locale }: { of: "all" | "p1"; locale: "ar" | "en" }) {
    applySnapshot(db.getSnapshot());
    const OneProject = () => {
      const { snapshot } = useBoardUi();
      return <ProjectModels snapshot={snapshot} project={snapshot.projects.find((p) => p.projectId === of)!} locale={locale} />;
    };
    return renderSlot({ component: () => (of === "all" ? <Settings locale={locale} at="agent models" /> : <OneProject />) }, {}, { rpc: {} });
  }

  const rowOf = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll(".cc-fold > button")].find((row) => row.querySelector("bdi")?.textContent === name)?.textContent ?? "";

  it.each([
    ["ar", "خارج قائمتك، غير مستخدم", "غير مستخدم: 1 من 2", "مديرو المشاريع", "مدير المشروع", "كل وكيل وحده"],
    ["en", "outside your list, not used", "not used: 1 of 2", "The managers of the projects", "The manager of the project", "Each agent by itself"],
  ] as const)("marks every own model outside the list (%s)", (locale, outside, partly, allGms, projectGm, each) => {
    const db = boardWithOwnModels();
    const name = (id: string) => ownName(db.getSeat(id)!.name, locale === "ar");

    const defaults = renderAgents(db, { of: "all", locale }).container;
    expect(rowOf(defaults, name("seat_builder"))).toContain(outside);
    expect(rowOf(defaults, name("seat_reviewer"))).toContain(partly);
    expect(rowOf(defaults, allGms)).toContain(outside);
    const generalManager = rowOf(defaults, locale === "ar" ? "المدير التنفيذي" : "The Executive GM");
    expect(generalManager).not.toBe("");
    expect(generalManager).not.toContain(outside);
    expect(rowOf(defaults, name("seat_qa"))).not.toBe("");
    expect(rowOf(defaults, name("seat_qa"))).not.toContain(outside);
    cleanup();

    const page = renderAgents(db, { of: "p1", locale });
    const project = page.container;
    fireEvent.click(page.getByRole("button", { name: (shown) => shown.startsWith(each) }));
    expect(rowOf(project, name("seat_qa"))).toContain(outside);
    // What this one does everywhere is said there. Here it works like the project.
    expect(rowOf(project, name("seat_builder"))).toMatch(/مثل المشروع|Like the project/);
    expect(rowOf(project, projectGm)).toContain(outside);
    expect(project.textContent).not.toMatch(NON_WESTERN_DIGIT);
    expect(project.querySelectorAll("button button")).toHaveLength(0);
  });

  it("without an exclusive list no own model is marked", () => {
    const db = boardWithOwnModels();
    db.setSmartHarnessPolicy({ autoModelPlanMode: "auto_all" });
    const { container } = renderAgents(db, { of: "all", locale: "en" });
    expect(rowOf(container, "The managers of the projects")).not.toBe("");
    expect(container.textContent).not.toMatch(/not used/i);
  });

  it("'Give them your list' counts and changes exactly those agents, all of them or none, and keeps their saved models", async () => {
    const db = boardWithOwnModels();
    let isLost = true;
    const call = vi.fn(async ({ toHisList, back }: { toHisList?: WithOwnModels; back?: ModelsChange }) => {
      if (isLost) throw new Error("The connection was lost");
      const change = changeModels(db, () => {
        if (toHisList) followHisList(db, toHisList);
        if (back) takeBackModels(db, back);
      });
      return { change, snapshot: db.getSnapshot() };
    });
    const view = renderPage(db, "en", { changeModels: call });
    const saved = () =>
      [db.getSeat("seat_builder"), db.getProjectSeatOverride("p1", "seat_qa"), db.getProject("p1"), db.getAllProjectsGmDefault()].map((row) => ({ ...row, updatedAt: 0 }));
    const before = saved();
    const { text } = view;
    fireEvent.click(view.getByRole("button", { name: "Advanced" }));
    expect(text()).toContain("whose own model is not used: 4.");

    fireEvent.click(view.getByRole("button", { name: "Give them your list" }));
    expect((await view.findByRole("alert")).textContent).toBe("Could not save. Please try again.");
    expect(text()).toContain("whose own model is not used: 4.");
    expect(saved()).toEqual(before);
    expect(view.queryByText("Saved.")).toBeNull();

    isLost = false;
    fireEvent.click(await view.findByRole("button", { name: "Give them your list" }));
    await waitFor(() => expect(text()).not.toContain("whose own model is not used"));

    expect(db.getSeat("seat_builder")).toMatchObject({ modelMode: "auto", modelPool: own(GEMINI) });
    expect(db.getProjectSeatOverride("p1", "seat_qa")).toMatchObject({ modelMode: "auto", modelPool: own(GEMINI) });
    expect(db.getProject("p1")).toMatchObject({ gmMode: "auto", gmModelPool: own(GEMINI) });
    expect(db.getAllProjectsGmDefault()).toMatchObject({ mode: "auto", modelPool: own(GEMINI) });
    // Whoever has a listed model of his own keeps it.
    expect(db.getSeat("seat_gm")?.modelMode).toBe("custom");
    expect(db.getSeat("seat_reviewer")?.modelMode).toBe("custom");

    // The second tap of a double tap does not count, so he needs a moment.
    await new Promise((done) => setTimeout(done, 700));
    fireEvent.click(await view.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(text()).toContain("whose own model is not used: 4."));
    expect(saved()).toEqual(before);
    expect(call).toHaveBeenCalledTimes(3);
  });
});
