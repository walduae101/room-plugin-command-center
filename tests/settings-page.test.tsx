// @vitest-environment jsdom
/** The one page with all settings, in front of the whole plugin: each press is saved, can be taken back, and says when it failed. */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { getAwarenessState, resetAwarenessStoreForTest } from "../src/app/notifications-store";
import { ProjectSettings } from "../src/app/ProjectSettings";
import { SavedStrip } from "../src/app/saved-setting";
import { SettingsPage } from "../src/app/SettingsPage";
import { SETTINGS_PLACES, type SettingsPlace } from "../src/app/settings-places";
import { applySnapshot, resetUiStateForTest, useBoardUi } from "../src/app/store";
import { toast } from "../src/app/toast";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import type { MachineLimitStatus } from "../src/shared/machine-limit";
import { emptyBoardSnapshot, type AgentSeat, type BoardLocale, type BoardSnapshot, type CapabilityInventory, type WorkFolders } from "../src/shared/ui-model";
import { letCount } from "./by-hand";

const NON_WESTERN_DIGIT = /[٠-٩۰-۹]/;
const LIMIT: MachineLimitStatus = { percent: 50, supported: true, cores: 8, totalCores: 16, processorPercent: 33, memoryPercent: 42, holding: false, failed: false };
const INVENTORY: CapabilityInventory = {
  hostId: "h1", hostName: "Local", platform: "win32", maxPermissionMode: "full", browserWindowAvailable: true, browserInstanceId: null, browserGeneration: "0",
  browserHarnessInstalled: true, computerUseRunning: false, computerUseActiveThreadIds: [], availablePluginClis: [], keySkills: [], skillCount: 12, connectors: [],
  connectorCatalog: Array.from({ length: 18 }, (_, i) => ({ slug: `tool-${i + 1}`, label: `Tool ${i + 1}`, description: "A service", url: `https://example.com/${i + 1}`, authKind: "none" })),
  localModels: [], refreshedAt: Number.MAX_SAFE_INTEGER,
};
const service = (name: string, status: string, more: object = {}) => ({ id: name, name, status, authKind: "oauth", toolCount: 7, url: null, lastError: null, ...more });

const close: Array<() => unknown> = [];
beforeEach(() => {
  resetUiStateForTest();
  keptState.clear();
  resetAwarenessStoreForTest();
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (close.length > 0) await close.pop()!();
});

type Handlers = Record<string, (input: never) => unknown>;
const NAMES = [
  "getProviderModelCatalog", "updateSmartHarnessPolicy", "setModelOrder", "setModelEffort", "setAllProjectsAutonomy", "setProjectAutonomy", "updateProjectProfile",
  "updateProjectOrchestrationConfig", "updateProjectCapabilityPolicy", "updateProjectBudgetPolicy", "updatePhonePushSettings", "upsertTastePreference", "deleteTastePreference",
  "upsertAgentSeat", "archiveAgentSeat", "applySeatPoolToAll", "updateAllProjectsGmDefault", "refreshProviderTelemetry", "retireAgentSeat", "reactivateAgentSeat",
  "upsertProjectSeatOverride", "resetProjectSeatOverrides", "copyProjectModels", "changeModels",
];

/** What a change says, without which press it comes from. */
const said = (input: unknown): unknown => {
  if (!input || typeof input !== "object") return input;
  const { press: _, ...rest } = input as { press?: unknown };
  return rest;
};

async function open({
  locale = "ar", at, rpc = {}, before, one, answer, navigate = {},
}: {
  locale?: BoardLocale;
  at?: SettingsPlace;
  /** What this case answers itself instead of the server. */
  rpc?: Handlers;
  before?: (db: ExecutiveCenterDb) => void;
  /** The settings of this project instead of the page for all. */
  one?: string;
  answer?: CapabilityInventory;
  navigate?: object;
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-settings-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      projects: {
        list: async ({ hidden }: { hidden?: boolean } = {}) =>
          hidden ? [] : ["Alpha", "Beta"].map((name) => ({ id: `p_${name}`, name, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: [] })),
      },
      threads: { list: async () => [] },
    } as never,
  });
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  await plugin(bb);
  close.push(async () => {
    await harness.lifecycle.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  type Answer = { snapshot: BoardSnapshot };
  const server = async (name: string, input: unknown) => (await harness.behavior.callRpc(name, input as never)) as Answer;
  await server("setLocale", { locale });
  await server("syncCloudroomProjects", null);
  before?.(db);
  const calls: Array<[string, unknown]> = [];
  const fails = new Set<string>();
  const handler = (name: string) => async (input: unknown) => {
    calls.push([name, said(input)]);
    if (fails.has(name)) throw new Error("The connection was lost");
    return rpc[name] ? await rpc[name](input as never) : await server(name, input);
  };
  const others: Handlers = {
    getMachineLimit: () => ({ limit: LIMIT }),
    getCapabilitiesAndPolicies: () => ({ capabilities: answer ?? INVENTORY, snapshot: db.getSnapshot() }),
    getWorkFolders: () => ({ old: 0, cleanUp: null }),
    getSitesHostingStatus: () => ({ enabled: true }),
    checkBoardSite: () => ({ ok: true, message: "", snapshot: db.getSnapshot() }),
  };
  rpc = { ...others, ...rpc };
  const did = { list: vi.fn(), project: vi.fn(), language: vi.fn(), read: vi.fn() };
  const Page = () => {
    const { snapshot } = useBoardUi();
    const project = snapshot.projects.find((p) => p.projectId === one);
    return (
      <>
        {project ? (
          <ProjectSettings snapshot={snapshot} project={project} locale={locale} />
        ) : (
          <SettingsPage
            projects={snapshot.projects.filter((p) => !p.hidden)}
            locale={locale}
            place={{ address: "settings", top: 0 } as never}
            at={at}
            onOpenModelList={did.list}
            onOpenProjectSettings={did.project}
            onChangeLocale={did.language}
            onReadProjects={did.read}
          />
        )}
        <SavedStrip locale={locale} />
      </>
    );
  };
  applySnapshot((await server("getBoardSnapshot", null)).snapshot);
  const view = renderSlot({ component: Page }, {}, { rpc: Object.fromEntries([...NAMES, ...Object.keys(rpc)].map((name) => [name, handler(name)])), ...navigate } as never);
  await waitFor(() => expect(view.queryByText(/نقرأ|Reading/)).toBeNull());
  const press = async (name: string | RegExp, role = "button") => {
    fireEvent.click(view.getByRole(role, { name }));
    // Everything that was saved has arrived on the page.
    await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  };
  return {
    ...view, db, fails, did, press, server,
    calls,
    /** The time to take back what allows the team more is over. */
    timeIsOver: () => act(() => letCount(bb)),
    sent: (name: string) => calls.filter((c) => c[0] === name).map((c) => c[1]),
    text: () => (view.container.textContent ?? "").replace(/[\u2066-\u2069]/g, ""),
    on: (name: string | RegExp) => view.getByRole("switch", { name }).getAttribute("aria-checked") === "true",
    ticked: () => view.queryAllByRole("radio").filter((r) => r.getAttribute("aria-checked") === "true").map((r) => r.querySelector(".cc-answer-title")?.textContent),
    undo: () => press(locale === "ar" ? "تراجع" : "Undo"),
    choose: async (label: string | RegExp, value: string) => {
      fireEvent.change(view.getByRole("combobox", { name: label }), { target: { value } });
      await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    },
  };
}

/** The answer of a server that needs a moment. */
const later = async (answer: () => unknown) => {
  await new Promise((done) => setTimeout(done, 40));
  return answer();
};

describe("all settings on one page", () => {
  it.each([
    ["ar", ["النماذج", "الوكلاء والمشاريع", "القدرات والخدمات", "التفضيلات والتنبيهات"]],
    ["en", ["Models", "Agents and projects", "Abilities and services", "Preferences and alerts"]],
  ] as const)("shows four parts without tabs, search or a save button, and little to press (%s)", async (locale, parts) => {
    const page = await open({ locale });
    expect(page.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(parts);
    for (const role of ["tab", "searchbox", "textbox"]) expect(page.queryAllByRole(role)).toHaveLength(0);
    expect(page.queryByRole("button", { name: /^(حفظ|Save)/ })).toBeNull();
    // The header adds one more: the way back. What is left of his quotas stands with the models since then, and the settings of each project have a line.
    expect(page.container.querySelectorAll("button, input, select, a[href]").length).toBeLessThanOrEqual(21);
    expect(page.container.querySelectorAll("button button, button select, label button")).toHaveLength(0);
    expect(page.text()).not.toMatch(NON_WESTERN_DIGIT);
    expect(page.text()).not.toMatch(/MCP|Ollama|win32|Computer Use|PTY/);
    if (locale === "ar") expect(page.text()).not.toMatch(/undefined|null|NaN/);
  });

  it.each(SETTINGS_PLACES.map(({ id }) => id))("opens at the setting he looked for, with the focus there: %s", async (at) => {
    const page = await open({ at, before: (db) => db.setPhonePushSettings({ enabled: true }) });
    const setting = page.container.querySelector(`[data-setting="${at}"]`);
    expect(setting).not.toBeNull();
    expect(setting!.contains(document.activeElement)).toBe(true);
    // Only one of the rare ones is open.
    expect(page.container.querySelectorAll('.cc-advanced > .cc-fold > [aria-expanded="true"]').length).toBeLessThanOrEqual(1);
  });

  it("says what comes first when alerts are off and he looks for the quiet hours", async () => {
    const page = await open({ at: "quiet hours", before: (db) => db.setPhonePushSettings({ enabled: false }) });
    expect(document.activeElement?.textContent).toBe("فعّل التنبيهات على هاتفك أولاً، فتجده هنا.");
    expect(page.queryByRole("switch", { name: /ساعات الهدوء/ })).toBeNull();
  });

  it("changes the language, reads the projects again and opens the settings of one project", async () => {
    const page = await open({ at: "read projects" });
    await page.choose("اللغة", "en");
    expect(page.did.language).toHaveBeenCalledWith("en");
    await page.press(/^حدّث المشاريع من Cloudroom/);
    expect(page.did.read).toHaveBeenCalledTimes(1);
    await page.press(/^إعدادات كل مشروع/);
    await page.press("Beta");
    expect(page.did.project).toHaveBeenCalledWith("p_Beta");
  });
});

describe("lighter for easy work", () => {
  const list = (reasoningEffort: string) => (db: ExecutiveCenterDb) =>
    db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: [{ providerId: "codex", model: "gpt-6.3-astra", reasoningEffort, enabled: true }] });

  it("is one switch below the efforts of his models, off until he presses it, and can be taken back", async () => {
    const page = await open({ at: "easy", before: list("ultra") });
    expect(page.on(/^السهل أخف/)).toBe(false);
    await page.press(/^السهل أخف/, "switch");
    expect(page.sent("updateSmartHarnessPolicy")).toEqual([{ policy: { lighterEasyWork: true } }]);
    expect(page.db.getSmartHarnessPolicy()).toMatchObject({ lighterEasyWork: true, autoModelPlanMode: "strict_allowlist" });
    expect(page.on(/^السهل أخف/)).toBe(true);
    await page.undo();
    expect(page.db.getSmartHarnessPolicy().lighterEasyWork).toBe(false);
  });

  it("says why there is nothing to choose when the effort already fits the work", async () => {
    const page = await open({ locale: "en", at: "easy", before: list("auto") });
    expect(page.queryByRole("switch", { name: /^Lighter/ })).toBeNull();
    expect(page.text()).toContain("The effort already fits how hard the work is.");
  });
});

describe("agents and projects", () => {
  const differ = (db: ExecutiveCenterDb) => {
    db.syncProjects([{ id: "p_Gamma", name: "Gamma", kind: "standard" }] as never);
    for (const projectId of ["p_Alpha", "p_Gamma"]) db.updateProjectProfile({ projectId, autonomyMode: "full_autonomous", designAutopilot: false });
    db.updateProjectProfile({ projectId: "p_Beta", autonomyMode: "supervised", designAutopilot: true });
  };

  it("with many exceptions it says how many instead of their names", async () => {
    const page = await open({
      before: (db) => {
        // With Alpha and Beta they are twelve.
        db.syncProjects(Array.from({ length: 10 }, (_, n) => ({ id: `p_${n}`, name: `Project ${n}`, kind: "standard" })) as never);
        for (let n = 0; n < 10; n += 1) db.updateProjectProfile({ projectId: `p_${n}`, autonomyMode: n < 3 ? "supervised" : "full_autonomous", designAutopilot: n >= 2 });
      },
    });
    expect(page.text()).toContain("عند الضرورة فقط. ما عدا 5 من 12 مشروعاً.");
    expect(page.text()).toContain("ما عدا 4 من 12 مشروعاً.");
  });

  it("marks what holds for most, leaves the project that differs alone, and makes it like the others with one press", async () => {
    const page = await open({ before: differ });
    const modes = () => ["p_Alpha", "p_Beta", "p_Gamma"].map((id) => page.db.getProject(id)!.autonomyMode);
    const designs = () => ["p_Alpha", "p_Beta", "p_Gamma"].map((id) => page.db.getProject(id)!.designAutopilot);
    expect(page.text()).toContain("عند الضرورة فقط. Beta: قبل كل عمل.");
    expect(page.text()).toContain("ما عدا: Beta.");
    expect(page.on(/^أرني التصاميم/)).toBe(true);

    await page.press(/^متى يسألك الفريق/);
    const asked = () => within(page.getByRole("radiogroup", { name: "متى يسألك الفريق" })).getAllByRole("radio").map((r) => r.getAttribute("aria-checked"));
    const setting = () => within(page.getByRole("radiogroup", { name: "متى يسألك الفريق" }).closest<HTMLElement>("[data-setting]")!);
    expect(asked()).toEqual(["true", "false", "false"]);
    // The next one, to the left in Arabic.
    const first = page.getByRole("radio", { name: /^عند الضرورة فقط/ });
    first.closest<HTMLElement>("[role=radiogroup]")!.parentElement!.dir = "rtl";
    first.focus();
    await act(async () => void fireEvent.keyDown(first, { key: "ArrowLeft" }));
    expect(document.activeElement).toBe(page.getByRole("radio", { name: /^وعند الأعمال الحساسة أيضاً/ }));
    expect(modes()).toEqual(["autopilot_gated", "supervised", "autopilot_gated"]);
    expect(asked()).toEqual(["false", "true", "false"]);
    expect(page.text()).toContain("Beta: قبل كل عمل.");
    fireEvent.click(setting().getByRole("button", { name: /^اجعل .Beta. كالبقية$/ }));
    await waitFor(() => expect(page.text()).not.toContain("Beta: قبل كل عمل"));
    await page.findByRole("button", { name: "تراجع" });
    await page.undo();
    expect(page.text()).toContain("Beta: قبل كل عمل");
    await page.timeIsOver();
    expect(modes()).toEqual(["autopilot_gated", "supervised", "autopilot_gated"]);

    await page.press(/^أرني التصاميم/, "switch");
    expect(page.on(/^أرني التصاميم/)).toBe(false);
    expect(designs()).toEqual([false, true, false]);
    await page.timeIsOver();
    expect(designs()).toEqual([true, true, true]);
    await page.undo();
    expect(designs()).toEqual([false, true, false]);
  });

  it("says once for all projects what the team may use, and names where he has set it differently", async () => {
    const page = await open({
      at: "may use",
      before: (db) => {
        differ(db);
        db.updateProjectProfile({ projectId: "p_Beta", designAutopilot: false, capabilityPolicy: { allowComputerUse: false } });
      },
    });
    const may = (id: string) => page.db.getProject(id)!.capabilityPolicy!;
    expect(page.text()).toContain("ما يُسمح للفريق باستعمالهكل شيء، ما عدا: Beta.");
    await page.press("اختر بنفسك");
    expect(page.text()).toContain("حين لا توجد طريقة أخرى.ما عدا: Beta.");
    await page.press(/^المتصفح/, "switch");
    expect(["p_Alpha", "p_Beta", "p_Gamma"].map((id) => may(id).allowBrowserAutomation)).toEqual([false, false, false]);
    await page.undo();
    expect(["p_Alpha", "p_Beta", "p_Gamma"].map((id) => page.db.getSavedPolicy(id))).toEqual([{}, { allowComputerUse: false }, {}]);
    await page.press(/^اجعل .Beta. كالبقية$/);
    await page.timeIsOver();
    expect(may("p_Beta")).toEqual(may("p_Alpha"));
    await page.undo();
    expect(page.db.getSavedPolicy("p_Beta")).toEqual({ allowComputerUse: false });
  });

  it("goes back to what holds and says so beside the setting when the choice was not saved", async () => {
    const page = await open({ before: differ, at: "asked" });
    const marked = () => [...setting.querySelectorAll('[aria-checked="true"] .cc-answer-title')].map((t) => t.textContent);
    page.fails.add("setAllProjectsAutonomy");
    await page.press(/^قبل كل عمل/, "radio");
    const setting = page.getByRole("radiogroup", { name: "متى يسألك الفريق" }).closest("[data-setting]")!;
    expect(within(setting as HTMLElement).getByRole("alert").textContent).toMatch(/لم|تعذّر/);
    expect(marked()).toEqual(["عند الضرورة فقط"]);
    expect(page.queryByRole("button", { name: "تراجع" })).toBeNull();
    expect(page.text()).not.toContain("The connection was lost");
    // The next try that works takes the sentence away.
    page.fails.clear();
    await page.press(/^قبل كل عمل/, "radio");
    expect(page.queryByRole("alert")).toBeNull();
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("supervised");
  });

  it("shows his share of the computer and what the agents use now, in both languages", async () => {
    const ar = await open();
    expect(ar.text()).toContain("يستعمل الآن 33% من المعالج و42% من الذاكرة.");
    expect((ar.getByRole("combobox", { name: "كم يستهلك فريقك من جهازك" }) as HTMLSelectElement).value).toBe("50");
    cleanup();
    const en = await open({ locale: "en", rpc: { getMachineLimit: () => ({ limit: { ...LIMIT, holding: true, memoryPercent: 51 } }) } });
    expect(en.text()).toContain("33% of the processor, 51% of the memory.");
    expect(en.text()).toContain("The memory has reached the limit, so new work waits.");
  });

  it("saves the share he chooses, takes it back, and keeps the old one when it was not saved", async () => {
    let percent = 50;
    const page = await open({
      rpc: {
        getMachineLimit: () => ({ limit: { ...LIMIT, percent } }),
        setMachineLimit: (input: { percent: number }) => ({ limit: { ...LIMIT, percent: (percent = input.percent) } }),
      },
    });
    const field = () => (page.getByRole("combobox", { name: "كم يستهلك فريقك من جهازك" }) as HTMLSelectElement).value;
    await page.choose("كم يستهلك فريقك من جهازك", "25");
    expect(page.sent("setMachineLimit")).toEqual([{ percent: 25 }]);
    expect(field()).toBe("25");
    await page.undo();
    expect([percent, field()]).toEqual([50, "50"]);
    page.fails.add("setMachineLimit");
    await page.choose("كم يستهلك فريقك من جهازك", "100");
    expect(page.getByRole("alert")).toBeTruthy();
    expect([percent, field()]).toEqual([50, "50"]);
  });

  it("says when the share cannot work here, was not applied or cannot be read, and offers no choice that does nothing", async () => {
    const other = await open({ rpc: { getMachineLimit: () => ({ limit: { ...LIMIT, supported: false, processorPercent: null, memoryPercent: null } }) } });
    expect(other.text()).toContain("هذا الحد يعمل على Windows فقط.");
    expect(other.queryByRole("combobox", { name: "كم يستهلك فريقك من جهازك" })).toBeNull();
    cleanup();
    const failed = await open({ locale: "en", rpc: { getMachineLimit: () => ({ limit: { ...LIMIT, failed: true } }) } });
    expect(failed.text()).toContain("could not be applied to some programs");
    cleanup();
    const unread = await open({
      rpc: {
        getMachineLimit: () => {
          throw new Error("HTTP 500");
        },
      },
    });
    expect(unread.text()).toContain("تعذّرت قراءة هذا الإعداد.");
    expect(unread.text()).not.toContain("HTTP 500");
  });
});

describe("services", () => {
  const signedOut = { ...INVENTORY, connectors: [service("figma", "error", { lastError: "401 unauthorized: needs auth" }), service("github", "connected")] };

  it("opens the sign-in page itself, and asks by itself whether the service works", async () => {
    const openUrl = vi.fn(() => true);
    let works = false;
    const now = () => ({ ...signedOut, connectors: [service("figma", works ? "connected" : "error", { lastError: works ? null : "401 unauthorized: needs auth" }), service("github", "connected")] });
    const page = await open({
      navigate: { openUrl },
      rpc: {
        getCapabilitiesAndPolicies: () => ({ capabilities: now() }),
        connectMcpConnector: () => ({ ok: true, message: "OAuth started", authUrl: "https://figma.example/sign-in", capabilities: now() }),
      },
    });
    expect(page.text()).toContain("figmaتحتاج تسجيل دخولك");
    expect(page.text()).not.toMatch(/401|unauthorized|oauth/);
    await page.press("سجّل الدخول: figma");
    expect(page.sent("connectMcpConnector")).toEqual([{ slugOrName: "figma" }]);
    expect(openUrl).toHaveBeenCalledWith("https://figma.example/sign-in");
    expect(page.text()).toContain("أكمل تسجيل الدخول في الصفحة التي فُتحت.");
    const asked = page.sent("getCapabilitiesAndPolicies").length;
    works = true;
    // He comes back to this window.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(page.sent("getCapabilitiesAndPolicies").slice(asked)).toEqual([{ force: true }]);
    expect(page.text()).toContain("figma: تعمل الآن.");
    expect(page.queryByRole("button", { name: /^سجّل الدخول/ })).toBeNull();
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(page.sent("getCapabilitiesAndPolicies")).toHaveLength(asked + 1);
  });

  it("gives him a way to Cloudroom when the page did not open, and refuses an address that is none", async () => {
    const openUrl = vi.fn(() => false);
    let authUrl = "https://figma.example/sign-in";
    const page = await open({
      answer: signedOut,
      navigate: { openUrl },
      rpc: { connectMcpConnector: () => ({ ok: true, message: "", authUrl, capabilities: signedOut }) },
    });
    await page.press("سجّل الدخول: figma");
    expect(page.text()).toContain("لم تُفتح صفحة الدخول من هنا.");
    expect(page.getByRole("link", { name: "افتح إعدادات Cloudroom" }).getAttribute("href")).toContain("/settings/connectors");
    openUrl.mockClear();
    authUrl = "javascript:alert(1)";
    await page.press("سجّل الدخول: figma");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("finds a service by its name, also the last of many, and adds it", async () => {
    const page = await open({ at: "new service", rpc: { connectMcpConnector: () => ({ ok: true, message: "", authUrl: null, capabilities: { ...INVENTORY, connectors: [service("tool-18", "connected")] } }) } });
    const field = page.getByRole("searchbox", { name: "ابحث عن خدمة" });
    fireEvent.change(field, { target: { value: "tool" } });
    expect(page.getAllByRole("button", { name: /^أضفها/ })).toHaveLength(8);
    expect(page.text()).toContain("وجدنا 18.");
    fireEvent.change(field, { target: { value: "Tool 18" } });
    await page.press("أضفها: Tool 18");
    expect(page.sent("connectMcpConnector")).toEqual([{ slugOrName: "tool-18" }]);
    expect(page.text()).toContain("Tool 18: تعمل الآن.");
    fireEvent.change(field, { target: { value: "zzz" } });
    expect(page.text()).toContain("لا خدمة بهذا الاسم.");
  });

  it("finds one that he has, says whether it works and offers what helps", async () => {
    const connectors = [service("tool-1", "connected"), service("tool-2", "error", { lastError: "401 unauthorized: needs auth" }), service("tool-3", "error"), service("My-Notes", "connected")];
    const page = await open({ at: "new service", answer: { ...INVENTORY, connectors } });
    const found = (words: string) => {
      fireEvent.change(page.getByRole("searchbox", { name: "ابحث عن خدمة" }), { target: { value: words } });
      const box = page.getByRole("searchbox", { name: "ابحث عن خدمة" }).parentElement!;
      return [...box.querySelectorAll(".cc-service")].map((row) => row.textContent);
    };
    // His own stand before those that he can add.
    expect(found("Tool 1")[0]).toBe("Tool 1متصلة وتعمل");
    expect(found("Tool 2")[0]).toBe("Tool 2تحتاج تسجيل دخولكسجّل الدخول");
    expect(found("Tool 3")[0]).toBe("Tool 3لا تعمل الآنحاول من جديد");
    // One that no list knows, he added by its address.
    expect(found("notes")).toEqual(["My-Notesمتصلة وتعمل"]);
    expect(page.text()).not.toContain("لا خدمة بهذا الاسم.");
  });

  it("asks for a whole address of his own service before it sends anything", async () => {
    const page = await open({ at: "new service", rpc: { connectMcpConnector: () => ({ ok: true, message: "", authUrl: null, capabilities: INVENTORY }) } });
    await page.press("خدمة بعنوان من عندك");
    const [name, address] = page.getAllByRole("textbox") as HTMLInputElement[];
    const submit = page.getByRole("button", { name: /^أضفها$/ });
    fireEvent.change(name!, { target: { value: "MyService" } });
    fireEvent.change(address!, { target: { value: "ftp://bad" } });
    fireEvent.click(submit);
    expect(page.getByRole("alert").textContent).toContain("ألصق عنواناً كاملاً");
    expect(page.sent("connectMcpConnector")).toEqual([]);
    fireEvent.change(address!, { target: { value: "https://mine.example/mcp" } });
    fireEvent.click(submit);
    await waitFor(() => expect(page.sent("connectMcpConnector")).toEqual([{ slugOrName: "MyService", url: "https://mine.example/mcp" }]));
    await waitFor(() => expect(name!.value).toBe(""));
  });

  it("says beside the button that he pressed what came out of it, also when nothing was added", async () => {
    const connectors = [service("tool-3", "error")];
    let ok = false;
    const page = await open({
      at: "new service",
      answer: { ...INVENTORY, connectors },
      rpc: {
        connectMcpConnector: ({ slugOrName }: { slugOrName: string }) => ({ ok, message: "", authUrl: null, capabilities: ok ? { ...INVENTORY, connectors: [...connectors, service(slugOrName, "connected")] } : null }),
        refreshMcpConnector: () => ({ ok: true, message: "", capabilities: { ...INVENTORY, connectors } }),
      },
    });
    const news = () => page.getAllByRole("status").filter((line) => /: /.test(line.textContent ?? ""));
    const form = () => page.getByRole("button", { name: /^أضفها$/ }).closest("form")!;
    await page.press("خدمة بعنوان من عندك");
    const [name, address] = within(form()).getAllByRole("textbox") as HTMLInputElement[];
    fireEvent.change(name!, { target: { value: "mine" } });
    fireEvent.change(address!, { target: { value: "https://mine.example/mcp" } });
    await page.press(/^أضفها$/);
    expect(news()).toHaveLength(1);
    expect(form().contains(news()[0]!)).toBe(true);
    expect(news()[0]!.textContent).toContain("لم تُضف الخدمة.");
    expect([name!.value, address!.value]).toEqual(["mine", "https://mine.example/mcp"]);

    ok = true;
    fireEvent.change(page.getByRole("searchbox"), { target: { value: "Tool 18" } });
    await page.press("أضفها: Tool 18");
    expect(news()).toHaveLength(1);
    expect(news()[0]!.closest('[data-setting="new service"]')).not.toBeNull();
    expect(form().contains(news()[0]!)).toBe(false);

    await page.press("حاول من جديد: Tool 3");
    expect(news()).toHaveLength(1);
    expect(news()[0]!.textContent).toContain("ما زالت لا تعمل.");
    expect(news()[0]!.closest('[data-setting="new service"]')).toBeNull();
  });

  it("what he has begun to write is still there when he comes back to the page, until it is sent", async () => {
    const connectMcpConnector = () => ({ ok: true, message: "", authUrl: null, capabilities: INVENTORY });
    const values = (page: Awaited<ReturnType<typeof open>>) => (page.getAllByRole("textbox") as HTMLInputElement[]).map((field) => field.value);
    const parts = [
      { at: "new service", opens: "خدمة بعنوان من عندك", words: ["mine", "https://mine.example/mcp"], send: /^أضفها$/ },
      { at: "agent models", opens: "وكيل جديد", words: ["Tester", "Tries everything"], send: "أضفه إلى الفريق" },
      { at: "taste", opens: null, words: ["large letters"], send: "أخبر الفريق" },
    ] as const;
    for (const { at, opens, words, send } of parts) {
      const come = async () => {
        const page = await open({ at, rpc: { connectMcpConnector } });
        if (opens) await page.press(opens);
        return page;
      };
      const first = await come();
      first.getAllByRole("textbox").forEach((field, i) => fireEvent.change(field, { target: { value: words[i] } }));
      if (at === "taste") await first.choose("أين يسري", "p_Beta");
      first.unmount();
      const second = await come();
      expect(values(second), at).toEqual(words);
      if (at === "taste") expect((second.getByRole("combobox", { name: "أين يسري" }) as HTMLSelectElement).value).toBe("p_Beta");
      await second.press(send);
      second.unmount();
      const third = await come();
      expect(values(third), at).toEqual(words.map(() => ""));
      third.unmount();
    }
  });

  it("says when the services could not be read, and reads them again", async () => {
    let isBroken = true;
    const page = await open({
      rpc: {
        getCapabilitiesAndPolicies: () => {
          if (isBroken) throw new Error("HTTP 500: internal_error");
          return { capabilities: signedOut };
        },
      },
    });
    expect(page.text()).toContain("تعذّرت قراءة الخدمات الآن.");
    expect(page.text()).not.toContain("HTTP 500");
    isBroken = false;
    await page.press("حاول من جديد");
    expect(page.text()).toContain("تعمل: 1");
  });

  it("shows who holds the mouse and keyboard, and stops it", async () => {
    const held = { ...INVENTORY, computerUseActiveThreadIds: ["thr_1"] };
    const page = await open({
      answer: held,
      rpc: { revokeComputerUseGrant: () => ({ ok: true, capabilities: INVENTORY, snapshot: emptyBoardSnapshot() }) },
    });
    expect(page.text()).toContain("بجهازك الآن");
    await page.press("أوقف التحكم");
    expect(page.sent("revokeComputerUseGrant")).toEqual([{ threadId: "thr_1" }]);
  });
});

describe("preferences and alerts", () => {
  it("chooses with one press what rings, keeps his own mix apart, and takes it back", async () => {
    const page = await open({ before: (db) => db.setPhonePushSettings({ enabled: true }) });
    const stored = () => page.db.getPhonePushSettings();
    await page.press(/^متى يرن هاتفك/);
    await page.press("وعند كل إنجاز أيضاً", "radio");
    expect(stored()).toMatchObject({ onTakeover: true, onInteraction: true, onEscalation: true, onMilestone: true, onMergeConflict: true });
    await page.press("عندما يحتاجني الفريق", "radio");
    expect(stored()).toMatchObject({ onTakeover: true, onInteraction: true, onEscalation: true, onMilestone: false, onMergeConflict: false });
    await page.undo();
    expect(stored()).toMatchObject({ onMilestone: true, onMergeConflict: true });
    await page.press("اختر كل نوع وحده");
    await page.press("عند كل إنجاز كبير", "switch");
    expect(stored()).toMatchObject({ onMilestone: false, onMergeConflict: true });
    expect(page.text()).toContain("متى يرن هاتفككما اخترت بنفسك");
    await page.press(/^تقرير الصباح/, "switch");
    expect(stored().onMorningHandover).toBe(false);
  });

  it("sets the quiet hours from a list of hours, and goes back when they were not saved", async () => {
    const page = await open({ before: (db) => db.setPhonePushSettings({ enabled: true, quietHoursEnabled: false }) });
    expect(page.queryByRole("combobox", { name: "من" })).toBeNull();
    await page.press(/^ساعات الهدوء/, "switch");
    await page.choose("من", "22");
    expect(page.sent("updatePhonePushSettings").at(-1)).toEqual({ settings: { quietStartHour: 22 } });
    expect(page.db.getPhonePushSettings()).toMatchObject({ quietHoursEnabled: true, quietStartHour: 22 });
    page.fails.add("updatePhonePushSettings");
    await page.choose("إلى", "9");
    expect(page.getByRole("alert")).toBeTruthy();
    expect((page.getByRole("combobox", { name: "إلى" }) as HTMLSelectElement).value).toBe(String(page.db.getPhonePushSettings().quietEndHour));
    await page.press(/^ساعات الهدوء/, "switch");
    expect(page.on(/^ساعات الهدوء/)).toBe(true);
  });

  it("says that the phone will not be silent when the quiet hours begin and end at the same hour", async () => {
    const page = await open({ before: (db) => db.setPhonePushSettings({ enabled: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 }) });
    expect(page.queryByRole("alert")).toBeNull();
    await page.choose("من", "7");
    expect(page.getByRole("alert").textContent).toBe("اخترت الساعة نفسها للبداية والنهاية، فلن يصمت هاتفك.");
    await page.choose("إلى", "9");
    expect(page.queryByRole("alert")).toBeNull();
  });

  it("takes the numbers of the quotas also from an Arabic keyboard, and says which ones fit when one does not", async () => {
    const page = await open({ at: "quotas", before: (db) => db.setSmartHarnessPolicy({ autoRedeemSurplus: true, redeemHoursThreshold: 36 }) });
    const hours = page.getByRole("textbox", { name: "يبدأ قبل التجديد بساعات" }) as HTMLInputElement;
    const write = async (value: string) => {
      fireEvent.change(hours, { target: { value } });
      fireEvent.keyDown(hours, { key: "Enter" });
      await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    };
    const saved = () => page.db.getSnapshot().smartHarnessPolicy?.redeemHoursThreshold;
    for (const wrong of ["2", "200", "a day"]) {
      await write(wrong);
      expect([saved(), hours.value], wrong).toEqual([36, wrong]);
      expect(page.getByRole("alert").textContent).toBe("اكتب رقماً من 4 إلى 168.");
      expect(hours.getAttribute("aria-describedby")).toBe(page.getByRole("alert").id);
    }
    await write("\u0662\u0664");
    expect([saved(), hours.value]).toEqual([24, "24"]);
    expect(page.queryByRole("alert")).toBeNull();
    // Without a number it goes back to what holds.
    await write("");
    expect([saved(), hours.value]).toEqual([24, "24"]);
  });

  it("switches the sounds off and on, and saves the volume once he lets it rest", async () => {
    const page = await open({ at: "sounds" });
    const prefs = () => getAwarenessState().prefs;
    const before = prefs().volume;
    const range = page.getByRole("slider", { name: "مستوى الصوت" });
    fireEvent.change(range, { target: { value: "20" } });
    fireEvent.change(range, { target: { value: "35" } });
    expect(prefs().volume).toBe(before);
    await waitFor(() => expect(prefs().volume).toBe(35));
    await page.undo();
    expect(prefs().volume).toBe(before);
    await page.press("أصوات هذه اللوحة", "switch");
    expect(prefs().enabled).toBe(false);
    expect(page.text()).toContain("الأصواتصامتة");
    expect(page.queryByRole("slider")).toBeNull();
    await page.undo();
    expect(prefs().enabled).toBe(true);
  });
});

describe("what most people never need", () => {
  it("opens one line at a time", async () => {
    const page = await open();
    await page.press("متقدم");
    const rows = () => [...page.container.querySelectorAll(".cc-advanced > .cc-fold > button")];
    // Each says what holds now, like every setting above.
    expect(rows().map((b) => b.querySelector(".cc-answer-note")?.textContent)).toEqual(["كلهم بقائمتك", "لم يتعلّم شيئاً بعد", "غير منشورة", "3 مع الإضافة", "اليوم: 0 وحدة"]);
    await page.press(/^ذوقك كما تعلّمه الفريق/);
    await page.press(/^الاستهلاك والجودة/);
    expect(rows().filter((b) => b.getAttribute("aria-expanded") === "true").map((b) => b.querySelector(".cc-answer-title")?.textContent)).toEqual(["الاستهلاك والجودة"]);
  });

  it("tells the team his taste for all projects or one, strikes one out, and takes both back", async () => {
    const page = await open({ at: "taste", before: (db) => db.upsertTastePreference({ projectId: null, trait: "calm colours", category: "design", weight: 4, evidence: "" } as never) });
    const taste = () => page.db.getSnapshot().tasteProfile.filter((t) => t.weight > 0).map((t) => [t.trait, t.projectId]);
    fireEvent.change(page.getByRole("textbox"), { target: { value: "cozy-minimal" } });
    await page.press("أخبر الفريق");
    expect(page.sent("upsertTastePreference")[0]).toMatchObject({ projectId: null, trait: "cozy-minimal" });
    expect(taste()).toContainEqual(["cozy-minimal", null]);
    await page.undo();
    expect(taste()).toEqual([["calm colours", null]]);
    fireEvent.change(page.getByRole("textbox"), { target: { value: "square corners" } });
    fireEvent.change(page.getByRole("combobox", { name: "أين يسري" }), { target: { value: "p_Beta" } });
    await page.press("أخبر الفريق");
    expect(taste()).toContainEqual(["square corners", "p_Beta"]);
    expect(page.text()).toContain("في Beta فقط");
    await page.press("احذف «calm colours»");
    expect(taste()).toEqual([["square corners", "p_Beta"]]);
    await page.undo();
    expect(taste()).toContainEqual(["calm colours", null]);
    page.fails.add("deleteTastePreference");
    await page.press("احذف «calm colours»");
    expect(taste()).toContainEqual(["calm colours", null]);
    expect(page.getByRole("alert").textContent).toBe("تعذّر الحفظ. حاول مرة أخرى.");
  });

  it("shows the strongest of his taste first and the rest behind one line", async () => {
    const page = await open({ at: "taste", before: (db) => { for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) db.upsertTastePreference({ projectId: null, trait: `trait ${n}`, category: "design", weight: n === 1 ? 5 : 3, evidence: "" } as never); } });
    const shown = () => [...page.container.querySelectorAll(".cc-advanced .cc-service .cc-answer-title")].map((t) => t.textContent);
    expect(shown()).toHaveLength(6);
    expect(shown()[0]).toBe("trait 1");
    await page.press("أظهر الباقي (2)");
    expect(new Set(shown()).size).toBe(8);
    // What is shown is not offered again: the line closes it.
    expect(page.queryByRole("button", { name: /أظهر الباقي/ })).toBeNull();
    await page.press("أقل");
    expect(shown()).toHaveLength(6);
  });

  it("counts the usage by the names of the models, one line for each, and never shows a code of ours", async () => {
    const used = (db: ExecutiveCenterDb, threadId: string, modelKey: string, totalTokens: number) => db.upsertThreadTokenUsage({ projectId: "p_Alpha", threadId, modelKey, totalTokens });
    const page = await open({
      at: "usage",
      rpc: { getProviderModelCatalog: () => ({ providers: [{ providerId: "codex", displayName: "Codex", models: [{ providerId: "codex", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra" }] }] }) },
      before: (db) => {
        used(db, "t1", "codex/gpt-6.3-astra (ultra)", 2_000_000);
        used(db, "t2", "codex/gpt-6.3-astra (low)", 1_000_000);
        used(db, "t3", "claude-code/claude-opus-5-5[1m] (max)", 500_000);
        used(db, "t4", "project_gm", 400_000);
        used(db, "t5", "auto", 300_000);
        // Many efforts of one model leave room for the others, and those that are too many for the list are one line.
        for (const effort of ["medium", "high", "xhigh", "max", "auto", "none"]) used(db, `t6${effort}`, `codex/gpt-6.3-astra (${effort})`, 600_000);
        for (const n of [1, 2, 3, 4, 5]) used(db, `t7${n}`, `other/model-${n} (high)`, n * 10_000);
        for (const outcome of ["passed", "passed", "failed"] as const) db.recordModelOutcome({ projectId: "p_Alpha", taskId: "x", modelKey: "codex::gpt-6.3-astra", outcome });
      },
    });
    await waitFor(() => expect(page.text()).toContain("GPT-6.3-Astra"));
    expect([...page.container.querySelectorAll(".cc-names > li")].map((li) => li.textContent)).toEqual([
      "GPT-6.3-Astra: 6.6 مليون",
      "Opus 5.5 (1M): 500 ألف",
      "Model 5: 50 ألف",
      "Model 4: 40 ألف",
      "Model 3: 30 ألف",
      "Model 2: 20 ألف",
      "نماذج أخرى: 10 ألف",
      "المديرون وما لا نعرف نموذجه: 700 ألف",
    ]);
    expect(page.text()).toContain("8 مليون منذ البداية");
    // One meaning of success on the page: right at the first attempt.
    expect(page.text()).not.toMatch(/project_gm|\(ultra\)|\[1m\]|auto|نجح 2 من 3/);
  });
});

describe("models for each agent", () => {
  const POOL = [
    { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: "auto" },
    { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "medium", permissionMode: "auto" },
  ];
  const seat = (db: ExecutiveCenterDb, name: string) => db.getSnapshot().seats.find((s) => s.name === name)!;
  const two = (db: ExecutiveCenterDb) => {
    db.upsertSeat({ name: "Painter", role: "Pictures", scope: "global", hiredBy: "owner", modelMode: "custom", modelPool: POOL } as never);
    db.upsertSeat({ name: "Writer", role: "Texts", scope: "global", hiredBy: "owner" } as never);
  };

  it("moves a model up, removes it, and brings it back", async () => {
    const page = await open({ at: "agent models", before: two });
    const models = () => seat(page.db, "Painter").modelPool.map((m) => m.model);
    await page.press(/^Painter/);
    await page.press("قدّم Gemini 4 Neon");
    expect(models()).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
    await page.press("احذف Gemini 4 Neon");
    expect(models()).toEqual(["gpt-6.3-astra"]);
    await page.undo();
    expect(models()).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
    // The last one gone, it works with his list again.
    await page.press("احذف Gemini 4 Neon");
    await page.press("احذف GPT-6.3-Astra");
    expect(seat(page.db, "Painter").modelMode).toBe("auto");
    await page.undo();
    expect([seat(page.db, "Painter").modelMode, ...models()]).toEqual(["custom", "gpt-6.3-astra"]);
  });

  it.each([
    ["ar", /^المخطّط/, ["المخطّط", "يخطّط العمل"], ["الاسم", "عمله", "ما يتقنه"], "ما يُسمح له", ["يعدّل الملفات، ويسأل عن الباقي", "يعمل وحده، ويسأل عمّا فيه خطر", "كل شيء دون سؤال"]],
    ["en", /^Architect/, ["Architect", "Plans the work"], ["Name", "Its job", "What it is good at"], "What it may do", ["Edits files and asks about the rest", "Works by itself and asks about risky things", "Everything without asking"]],
  ] as const)("says who an agent is and what it may do in everyday words, and keeps what he leaves as it is (%s)", async (locale, line, [name, job], labels, may, ways) => {
    const page = await open({
      at: "agent models",
      locale,
      before: (db) => void db.upsertSeat({ id: "seat_architect", modelMode: "custom", modelPool: POOL, permissionMode: "full" } as never),
    });
    await page.press(line);
    const fields = labels.map((label) => page.getByRole("textbox", { name: label }) as HTMLInputElement);
    expect(fields.slice(0, 2).map((f) => f.value)).toEqual([name, job]);
    // The names of the models stay; everything else is in his language.
    if (locale === "ar") for (const { value } of fields) expect(value).not.toMatch(/[A-Za-z]/);
    else expect(fields[2]!.value).not.toMatch(/subtask|concrete/);
    const allowed = page.getByRole("combobox", { name: may }) as HTMLSelectElement;
    expect([...allowed.options].map((o) => o.textContent)).toEqual(ways);
    expect(allowed.value).toBe("full");

    // A look at a field changes nothing: the team goes on reading what stood there.
    const before = seat(page.db, "Architect");
    for (const field of fields) {
      fireEvent.focus(field);
      fireEvent.blur(field);
    }
    expect(page.sent("upsertAgentSeat")).toEqual([]);
    await page.choose(may, "accept-edits");
    expect(seat(page.db, "Architect")).toMatchObject({ role: before.role, specialty: before.specialty, permissionMode: "accept-edits" });
    await page.undo();
    expect(seat(page.db, "Architect").permissionMode).toBe("full");
  });

  it("gives the models of one to all, and each its own back", async () => {
    const page = await open({
      at: "agent models",
      before: (db) => {
        two(db);
        db.upsertSeat({ id: seat(db, "Painter").id, permissionMode: "full" });
        db.upsertSeat({ id: seat(db, "Writer").id, permissionMode: "accept-edits" });
      },
    });
    await page.press(/^Painter/);
    await page.press("أعطِ نماذجه لكل الوكلاء");
    expect(seat(page.db, "Writer")).toMatchObject({ modelMode: "custom", modelPool: [{ model: "gpt-6.3-astra" }, { model: "gemini-4-neon" }] });
    // What he allows each of them is another choice.
    expect(seat(page.db, "Writer").permissionMode).toBe("accept-edits");
    const calls = page.calls.length;
    await page.undo();
    expect(seat(page.db, "Writer")).toMatchObject({ modelMode: "auto", modelPool: [] });
    expect(seat(page.db, "Painter").modelPool).toHaveLength(2);
    // One call for all of them, so that no half of them can stay behind.
    expect(page.calls.length - calls).toBe(1);
  });

  it("a new name and a new job written one right after the other both stay", async () => {
    const page = await open({ at: "agent models", before: two, rpc: { upsertAgentSeat: (input): Promise<unknown> => later(() => page.server("upsertAgentSeat", input)) } });
    await page.press(/^Writer/);
    for (const [label, value] of [["الاسم", "Author"], ["عمله", "Books"]] as const) {
      const field = page.getByRole("textbox", { name: label });
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    }
    await waitFor(() => expect(seat(page.db, "Author")?.role).toBe("Books"));
    expect(page.sent("upsertAgentSeat").map((input) => Object.keys(input as object))).toEqual([["id", "name"], ["id", "role"]]);
  });

  it("adds an agent, names it, takes it off the team, and takes that back", async () => {
    const page = await open({ at: "agent models", before: two });
    await page.press("وكيل جديد");
    const [name, role] = page.getAllByRole("textbox");
    fireEvent.change(name!, { target: { value: "Tester" } });
    fireEvent.change(role!, { target: { value: "Tries everything" } });
    await page.press("أضفه إلى الفريق");
    expect(seat(page.db, "Tester")).toMatchObject({ role: "Tries everything", scope: "global", hiredBy: "owner", modelMode: "auto", archived: false });
    const field = page.getByRole("textbox", { name: "الاسم" });
    fireEvent.change(field, { target: { value: "Taster" } });
    fireEvent.blur(field);
    await waitFor(() => expect(seat(page.db, "Taster")).toBeTruthy());
    await page.press("أبعده عن الفريق");
    expect(seat(page.db, "Taster")?.archived ?? true).toBe(true);
    expect(page.queryByRole("button", { name: /^Taster/ })).toBeNull();
    await page.undo();
    expect(seat(page.db, "Taster").archived).toBe(false);
    expect(page.getByRole("button", { name: /^Taster/ })).toBeTruthy();
  });

  it("sets how the managers of all projects work", async () => {
    const page = await open({ at: "agent models" });
    await page.press(/^مديرو المشاريع/);
    await page.press("كالمدير التنفيذي", "radio");
    expect(page.db.getSnapshot().allProjectsGmDefault?.mode).toBe("inherit_exec");
    await page.undo();
    expect(page.db.getSnapshot().allProjectsGmDefault?.mode).toBe("auto");
  });
});

describe("changes that come faster than the server answers", () => {
  const slow = (name: string) => ({ [name]: (input: never): Promise<unknown> => later(() => page.server(name, input)) });
  let page: Awaited<ReturnType<typeof open>>;
  const undoButton = () => page.findByRole("button", { name: "تراجع" });

  it("the undo takes back only the last one", async () => {
    page = await open({ one: "p_Alpha", rpc: { ...slow("updateProjectCapabilityPolicy"), ...slow("updateProjectBudgetPolicy") } });
    const policy = () => page.db.getSavedPolicy("p_Alpha");
    page.db.updateProjectProfile({ projectId: "p_Alpha", capabilityPolicy: { defaultPermissionMode: "full" } });
    await page.press("ما يُسمح للفريق باستعماله");
    fireEvent.click(page.getByRole("radio", { name: /^القليل/ }));
    fireEvent.click(page.getByRole("radio", { name: /^ما يحتاجه/ }));
    await waitFor(() => expect(page.db.listComingSettings()).toContainEqual(expect.objectContaining({ setting: "defaultPermissionMode", value: "auto" })));
    fireEvent.click(await undoButton());
    await waitFor(() => expect(page.db.listComingSettings()).toEqual([]));
    expect(policy()).toMatchObject({ defaultPermissionMode: "accept-edits", allowComputerUse: false, allowStagingDeploys: false });

    const limit = () => page.db.getProject("p_Alpha")!.budgetPolicy?.dailyTokenLimit;
    await page.press("الميزانية اليومية والفحص الدوري");
    fireEvent.click(page.getByRole("radio", { name: /^قليل/ }));
    fireEvent.click(page.getByRole("radio", { name: /^كبير/ }));
    await waitFor(() => expect(limit()).toBe(50_000_000));
    fireEvent.click(await undoButton());
    await waitFor(() => expect(limit()).toBe(5_000_000));
  });

  it("one that hangs is told, does not hold up the others, and still counts when its answer comes late", async () => {
    let arrive!: () => void;
    page = await open({
      one: "p_Alpha",
      rpc: { updateProjectProfile: (input) => new Promise((done) => (arrive = () => done(page.server("updateProjectProfile", input)))) },
    });
    const word = (at: string) => {
      const setting = page.container.querySelector(`[data-setting="p_Alpha ${at}"]`)!;
      return [...setting.children].find((e) => /status|alert/.test(e.getAttribute("role") ?? ""))?.textContent;
    };
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    vi.useFakeTimers();
    fireEvent.click(page.getByRole("switch", { name: /^أرني التصاميم/ }));
    fireEvent.click(page.getByRole("radio", { name: /^وعند الأعمال الحساسة/ }));
    await pass(1_100);
    expect([word("designs"), word("asked")]).toEqual(["لم يُحفظ بعد…", "لم يُحفظ بعد…"]);
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("supervised");
    await pass(3_000);
    // It is saved and shown, and holds when he cannot take it back any more.
    expect(page.getByRole("radio", { name: /^وعند الأعمال الحساسة/ }).getAttribute("aria-checked")).toBe("true");
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("supervised");
    expect(word("asked")).toBeUndefined();
    await pass(17_000);
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("autopilot_gated");
    expect(word("designs")).toContain("لم يصل رد من Cloudroom.");
    expect(page.on(/^أرني التصاميم/)).toBe(true);
    arrive();
    await pass(50);
    expect(word("designs")).toBeUndefined();
    expect(page.on(/^أرني التصاميم/)).toBe(false);
  });

  it("those that still wait go out when he leaves the page, in the order of his presses", async () => {
    page = await open({ one: "p_Alpha", rpc: { updateProjectProfile: () => new Promise(() => undefined) } });
    fireEvent.click(page.getByRole("switch", { name: /^أرني التصاميم/ }));
    fireEvent.click(page.getByRole("radio", { name: /^وعند الأعمال الحساسة/ }));
    fireEvent.click(page.getByRole("radio", { name: /^عند الضرورة فقط/ }));
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    expect(page.sent("setProjectAutonomy")).toEqual([]);
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    const sent = () => page.sent("setProjectAutonomy").map((input) => (input as { autonomyMode: string }).autonomyMode);
    await waitFor(() => expect(sent()).toEqual(["autopilot_gated", "full_autonomous"]));
    hidden.mockRestore();
  });

  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const mode = () => page.db.getProject("p_Alpha")!.autonomyMode;

  it("the next one on the same setting waits for the one before it, and the page shows his last choice all the time", async () => {
    let isFirst = true;
    page = await open({
      one: "p_Alpha",
      before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "autopilot_gated" }),
      rpc: {
        setProjectAutonomy: async (input) => {
          const wait = isFirst ? 7_000 : 0;
          isFirst = false;
          await new Promise((done) => setTimeout(done, wait));
          return page.server("setProjectAutonomy", input);
        },
      },
    });
    vi.useFakeTimers();
    fireEvent.click(page.getByRole("radio", { name: /^عند الضرورة فقط/ }));
    await pass(600);
    fireEvent.click(page.getByRole("radio", { name: /^قبل كل عمل/ }));
    const shown = new Set<string | undefined | null>();
    for (let seconds = 0; seconds < 10; seconds += 0.25) {
      await pass(250);
      shown.add(page.ticked()[0]);
    }
    expect(mode()).toBe("supervised");
    expect([...shown]).toEqual(["قبل كل عمل"]);
  });

  it("one press for many abilities and one for a single ability are the same setting, also under different names", async () => {
    page = await open({
      one: "p_Alpha",
      before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", capabilityPolicy: { allowStagingDeploys: false } }),
      rpc: {
        updateProjectCapabilityPolicy: async (input: { policy: object }) => {
          await new Promise((done) => setTimeout(done, Object.keys(input.policy).length > 1 ? 7_000 : 0));
          return page.server("updateProjectCapabilityPolicy", input);
        },
      },
    });
    await page.press("ما يُسمح للفريق باستعماله");
    await page.press("اختر بنفسك");
    vi.useFakeTimers();
    fireEvent.click(page.getByRole("radio", { name: /^القليل/ }));
    await pass(600);
    fireEvent.click(page.getByRole("switch", { name: /^ينشر نسخاً للتجربة/ }));
    // Until the first is answered, and until the second can no longer be taken back.
    await pass(20_000);
    expect(page.db.getSavedPolicy("p_Alpha")).toMatchObject({ defaultPermissionMode: "accept-edits", allowStagingDeploys: true });
  });

  it("one that was given up changes nothing any more when it arrives after his newer one", async () => {
    let arrive: (() => void) | undefined;
    page = await open({
      one: "p_Alpha",
      before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "autopilot_gated" }),
      rpc: {
        setProjectAutonomy: (input) =>
          arrive ? page.server("setProjectAutonomy", input) : new Promise((done, fail) => (arrive = () => void page.server("setProjectAutonomy", input).then(done, fail))),
      },
    });
    vi.useFakeTimers();
    fireEvent.click(page.getByRole("radio", { name: /^عند الضرورة فقط/ }));
    await pass(600);
    fireEvent.click(page.getByRole("radio", { name: /^قبل كل عمل/ }));
    await pass(20_000);
    expect(mode()).toBe("supervised");
    arrive!();
    await pass(50);
    expect(mode()).toBe("supervised");
    expect(page.ticked()).toEqual(["قبل كل عمل"]);
    expect(page.queryByRole("alert")).toBeNull();
  });
});

describe("a press that comes late", () => {
  const supervised = (db: ExecutiveCenterDb) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "supervised" });
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("does not win over his press on the value that is shown again after no answer came", async () => {
    let arrive: (() => void) | undefined;
    const late: unknown[] = [];
    const page = await open({
      one: "p_Alpha",
      before: supervised,
      rpc: {
        setProjectAutonomy: (input) =>
          arrive
            ? page.server("setProjectAutonomy", input)
            : new Promise((done, fail) => (arrive = () => void page.server("setProjectAutonomy", input).then(done, (err) => (late.push(err), fail(err))))),
      },
    });
    vi.useFakeTimers();
    const strict = () => page.getByRole("radio", { name: /^قبل كل عمل/ });
    // Nothing is sent for what is chosen already.
    fireEvent.click(strict());
    expect(page.sent("setProjectAutonomy")).toHaveLength(0);
    fireEvent.click(page.getByRole("radio", { name: /^عند الضرورة فقط/ }));
    await pass(20_100);
    expect(page.getByRole("alert").textContent).toContain("لم يصل رد من Cloudroom.");
    expect(page.ticked()).toEqual(["قبل كل عمل"]);
    fireEvent.click(strict());
    await pass(100);
    expect(page.queryByRole("alert")).toBeNull();
    arrive!();
    await pass(100);
    expect(String(late)).toContain("newer press");
    expect(page.db.listComingSettings()).toEqual([]);
    expect(page.ticked()).toEqual(["قبل كل عمل"]);
  });

  it.each([
    ["ar", /^عند الضرورة فقط/, "عاد الإعداد كما كان، لكن اختيارك كان قد سرى قبل التراجع، وقد يكون عمل كان ينتظرك قد اعتُمد بالفعل."],
    ["en", /^Only when it must be you/, "The setting is back as it was, but your choice had already taken effect, so work that waited for you may have been approved already."],
  ] as const)("he reads after the undo that it had counted already, and nothing of it when it had not (%s)", async (locale, wide, sentence) => {
    const said = vi.spyOn(toast, "info");
    const page = await open({ locale, one: "p_Alpha", before: supervised });
    await page.press(wide, "radio");
    await page.undo();
    expect(said).not.toHaveBeenCalled();
    await page.press(wide, "radio");
    await page.timeIsOver();
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("full_autonomous");
    await page.undo();
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("supervised");
    expect(said.mock.calls.map(([text]) => text)).toEqual([sentence]);
  });
});

describe("an undo that does not get through", () => {
  it("is offered again, and works then", async () => {
    const page = await open({ one: "p_Alpha", before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "autopilot_gated" }) });
    const mode = () => page.db.getProject("p_Alpha")!.autonomyMode;
    await page.press(/^قبل كل عمل/, "radio");
    page.fails.add("setAllProjectsAutonomy");
    await page.undo();
    expect(mode()).toBe("supervised");
    expect(page.getByRole("alert").textContent).toBe("تعذّر التراجع الآن.");
    expect(page.text()).toContain("لم يتم التراجع.");
    expect(page.text()).not.toContain("حُفظ.");
    page.fails.clear();
    await page.undo();
    expect(mode()).toBe("autopilot_gated");
    expect(page.queryByRole("button", { name: "تراجع" })).toBeNull();
    expect(page.queryByRole("alert")).toBeNull();
  });

  it("is not offered any more once its answer comes late after all, nor after another change", async () => {
    let arrive!: () => void;
    const page = await open({
      one: "p_Alpha",
      before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "autopilot_gated" }),
      rpc: { setAllProjectsAutonomy: (input) => new Promise((done) => (arrive = () => done(page.server("setAllProjectsAutonomy", input)))) },
    });
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const undoButton = () => page.queryByRole("button", { name: "تراجع" });
    await page.press(/^قبل كل عمل/, "radio");
    vi.useFakeTimers();
    fireEvent.click(undoButton()!);
    await pass(20_100);
    expect(undoButton()).not.toBeNull();
    arrive();
    await pass(50);
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("autopilot_gated");
    expect(undoButton()).toBeNull();

    fireEvent.click(page.getByRole("radio", { name: /^قبل كل عمل/ }));
    await pass(50);
    fireEvent.click(undoButton()!);
    fireEvent.click(page.getByRole("switch", { name: /^أرني التصاميم/ }));
    await pass(4_000);
    // The strip is about the designs now, the change he made last.
    expect(page.text()).toContain("حُفظ.");
    await pass(17_000);
    expect(page.getByRole("alert").textContent).toContain("لم يصل رد من Cloudroom.");
    expect(undoButton()).toBeNull();
  });
});

describe("the settings of one project", () => {
  const TWO = [
    { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", permissionMode: null },
    { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "medium", permissionMode: null },
  ];

  it("has one choice for its models, takes it back exactly, and never touches another project", async () => {
    const page = await open({ one: "p_Alpha" });
    const alpha = () => page.db.getProject("p_Alpha")!.ownModels ?? null;
    const { ownModels: _, updatedAt: __, ...beta } = page.db.getProject("p_Beta")!;
    await page.press("النماذج");
    expect(page.text()).toContain("يعمل مثل كل المشاريع");
    expect(page.container.querySelector(".cc-fold-body")!.textContent).not.toMatch(/GM|Auto|تلقائي|0\/5|إلغاء/);
    await page.press("بنماذج تختارها له", "radio");
    expect(page.text()).toContain("اختر نموذجاً. حتى تختاره لا يتغير شيء.");
    for (const { providerId, model, reasoningLevel } of TWO) {
      // Cloudroom's own picker answers with the speed as well when the provider has one.
      for (const [label, value] of Object.entries({ "Provider ID": providerId, Model: model, "Reasoning level": reasoningLevel, "Service tier": "fast" })) {
        fireEvent.change(page.getByLabelText(label), { target: { value } });
      }
      await page.press("Apply execution selection");
      await page.press("أضفه");
    }
    expect(alpha()).toEqual({ on: true, pool: TWO });
    expect(page.text()).toContain("يعمل بـGPT-6.3-Astra، وبعده نموذج واحد.");
    expect([...page.container.querySelectorAll(".cc-service .cc-answer-text")].map((t) => t.textContent)).toEqual(["GPT-6.3-Astraجهد عالٍ", "Gemini 4 Neonجهد متوسط"]);
    await page.press("قدّم Gemini 4 Neon");
    expect(alpha()?.pool.map((m) => m.model)).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
    await page.undo();
    expect(alpha()).toMatchObject({ on: true, pool: TWO });
    await page.press("مثل كل المشاريع", "radio");
    expect(alpha()?.on).toBe(false);
    await page.undo();
    expect(alpha()).toMatchObject({ on: true, pool: TWO });
    // Two quick presses: the second one does not bring back what the first one took out.
    for (const name of ["احذف GPT-6.3-Astra", "احذف Gemini 4 Neon"]) fireEvent.click(page.getByRole("button", { name }));
    await waitFor(() => expect(page.queryByRole("button", { name: "احذف Gemini 4 Neon" })).toBeNull());
    expect(alpha()).toEqual({ on: false, pool: [] });
    await page.undo();
    expect(alpha()).toEqual({ on: true, pool: [TWO[1]] });
    expect(page.db.getProject("p_Beta")).toMatchObject(beta);
    expect(page.queryByRole("button", { name: /على الكل|لكل المشاريع/ })).toBeNull();
  });

  it("lets each agent and the manager differ behind one line, and one press makes all like the project again", async () => {
    const page = await open({
      one: "p_Alpha",
      before: (db) => {
        db.upsertSeat({ name: "Artist", role: "Shaders", scope: "project", projectId: "p_Alpha", hiredBy: "owner", modelMode: "custom", modelPool: TWO } as never);
        db.updateProjectProfile({ projectId: "p_Alpha", gmMode: "custom", gmModelPool: TWO } as never);
      },
    });
    const artist = () => page.db.getSnapshot().seats.find((s) => s.role === "Shaders")!;
    const manager = () => page.db.getProject("p_Alpha")!;
    await page.press("النماذج");
    await page.press(/^كل وكيل وحده.*اثنان لهما اختيار آخر/);
    await page.press(/^Artist/);
    await page.press("قدّم Gemini 4 Neon");
    expect(artist().modelPool.map((m) => m.model)).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
    await page.undo();
    const name = page.getByRole("textbox", { name: "الاسم" });
    fireEvent.change(name, { target: { value: "Painter" } });
    fireEvent.blur(name);
    await waitFor(() => expect(artist().name).toBe("Painter"));

    const before = [artist().modelPool, manager().gmModelPool];
    await page.press("اجعلهم كلهم مثل المشروع");
    expect([artist().modelMode, manager().gmMode]).toEqual(["auto", "inherit"]);
    expect(page.queryByRole("button", { name: "اجعلهم كلهم مثل المشروع" })).toBeNull();
    await page.undo();
    expect([artist().modelMode, manager().gmMode, artist().modelPool, manager().gmModelPool]).toEqual(["custom", "custom", ...before]);

    await page.press("أبعده عن الفريق");
    expect(artist().lifecycleStatus).toBe("retired");
    await page.press("غادروا الفريق (1)");
    page.db.upsertSeat({ id: artist().id, retireReason: "Idle after completing all assigned tasks." } as never);
    await act(async () => applySnapshot((await page.server("getBoardSnapshot", null)).snapshot, { source: "realtime" }));
    expect(page.getByRole("button", { name: "أعد Painter إلى الفريق" }).closest("li")!.textContent).toBe("Painterأنهى كل أعماله.أعده");
    await page.press("أعد Painter إلى الفريق");
    expect(artist().lifecycleStatus).toBe("active");
    page.fails.add("updateProjectProfile");
    await page.press(/^مدير المشروع/);
    await page.press("بقائمتك", "radio");
    expect(page.getByRole("alert")).toBeTruthy();
    expect(manager().gmMode).toBe("custom");
  });

  it("copies the models of another project, and gives back what was there", async () => {
    const page = await open({
      one: "p_Alpha",
      before: (db) => {
        db.updateProjectProfile({ projectId: "p_Beta", ownModels: { on: true, pool: TWO } } as never);
        db.upsertProjectSeatOverride({ projectId: "p_Alpha", seatId: "seat_builder", modelMode: "custom", modelPool: [TWO[1]!] } as never);
      },
    });
    const now = () => [page.db.getProject("p_Alpha")!.ownModels ?? null, page.db.listProjectSeatOverrides("p_Alpha").map(({ updatedAt: _, ...o }) => o)];
    const before = now();
    await page.press("النماذج");
    await page.choose("انسخ النماذج من مشروع آخر", "p_Beta");
    expect(now()).toMatchObject([{ on: true, pool: TWO }, []]);
    await page.undo();
    expect(now()).toEqual(before);
  });

  describe("an undo for several agents", () => {
    /** Alpha has models of its own for 6 agents and its manager. The connection breaks with the third call of an undo. */
    const openSix = async () => {
      let left = Infinity;
      const isLost = () => {
        left -= 1;
        return left < 0;
      };
      const page: Awaited<ReturnType<typeof open>> = await open({
        one: "p_Alpha",
        before: (db) => {
          db.updateProjectProfile({ projectId: "p_Beta", ownModels: { on: true, pool: TWO } } as never);
          for (let i = 1; i <= 6; i += 1) {
            const { id } = db.upsertSeat({ name: `Agent ${i}`, role: `Job ${i}`, scope: "global", hiredBy: "owner" } as never);
            db.upsertProjectSeatOverride({ projectId: "p_Alpha", seatId: id, modelMode: "custom", modelPool: [TWO[i % 2]!] } as never);
          }
          db.upsertSeat({ name: "Artist", role: "Shaders", scope: "project", projectId: "p_Alpha", hiredBy: "owner", modelMode: "custom", modelPool: TWO } as never);
          db.updateProjectProfile({ projectId: "p_Alpha", gmMode: "custom", gmModelPool: TWO } as never);
        },
        rpc: Object.fromEntries(
          ["upsertProjectSeatOverride", "resetProjectSeatOverrides", "updateProjectProfile", "upsertAgentSeat", "changeModels"].map((name) => [
            name,
            async (input: never) => {
              if (isLost()) throw new Error("The connection was lost");
              return await page.server(name, input);
            },
          ]),
        ),
      });
      const now = () => {
        const { ownModels = null, gmMode, gmModelPool, gmProviderId, gmModel } = page.db.getProject("p_Alpha")!;
        return {
          project: { ownModels, gmMode, gmModelPool, gmProviderId, gmModel },
          agents: page.db.listProjectSeatOverrides("p_Alpha").map(({ updatedAt: _, ...o }) => o),
          artist: (({ modelMode, modelPool }) => ({ modelMode, modelPool }))(page.db.getSnapshot().seats.find((s) => s.name === "Artist")!),
        };
      };
      await page.press("النماذج");
      return { page, now, breakAfter: (calls: number) => (left = calls) };
    };

    it.each([
      ["a copy from another project", (page: Awaited<ReturnType<typeof open>>) => page.choose("انسخ النماذج من مشروع آخر", "p_Beta")],
      [
        "making all of them like the project",
        async (page: Awaited<ReturnType<typeof open>>) => {
          await page.press(/^كل وكيل وحده/);
          await page.press("اجعلهم كلهم مثل المشروع");
        },
      ],
    ] as const)("goes through as a whole, with one call, also when the connection breaks after two: %s", async (_name, change) => {
      const { page, now, breakAfter } = await openSix();
      const before = now();
      expect(before.agents).toHaveLength(6);
      await change(page);
      expect(now().agents).toHaveLength(0);
      const calls = page.calls.length;
      breakAfter(2);
      await page.undo();
      expect(now()).toEqual(before);
      expect(page.calls.length - calls).toBe(1);
    });

    it("is tried again as a whole after it failed, and leaves alone what stands there differently by then", async () => {
      const { page, now, breakAfter } = await openSix();
      const before = now();
      await page.choose("انسخ النماذج من مشروع آخر", "p_Beta");
      const copied = now();
      breakAfter(0);
      await page.undo();
      expect(now()).toEqual(copied);
      breakAfter(Infinity);
      const { seatId } = before.agents[0]!;
      page.db.upsertProjectSeatOverride({ projectId: "p_Alpha", seatId, modelMode: "auto" });
      await page.undo();
      const own = now().agents.find((o) => o.seatId === seatId);
      expect(own?.modelMode).toBe("auto");
      expect(now()).toEqual({ ...before, agents: before.agents.map((o) => (o.seatId === seatId ? own : o)) });
    });
  });

  it("allows with one press what a team may use, and takes the whole choice back", async () => {
    const page = await open({ one: "p_Alpha", before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", autonomyMode: "supervised" }) });
    const policy = () => page.db.getProject("p_Alpha")!.capabilityPolicy;
    await page.press("ما يُسمح للفريق باستعماله");
    const before = policy();
    await page.press(/^كل شيء/, "radio");
    expect(page.sent("updateProjectCapabilityPolicy")).toHaveLength(1);
    expect(page.getByRole("radio", { name: /^كل شيء/ }).getAttribute("aria-checked")).toBe("true");
    expect(policy()).toEqual(before);
    await page.timeIsOver();
    expect(policy()).toMatchObject({ defaultPermissionMode: "full", allowComputerUse: true, allowStagingDeploys: true, autoApproveSafeInteractions: true });
    expect(page.queryByRole("switch", { name: /^يتحكم بجهازك/ })).toBeNull();
    await page.press("اختر بنفسك");
    await page.press(/^يتحكم بجهازك/, "switch");
    expect(policy()).toMatchObject({ allowComputerUse: false, allowStagingDeploys: true });
    expect(page.text()).toContain("اخترت بنفسك من القائمة التالية.");
    await page.undo();
    expect(policy()).toMatchObject({ allowComputerUse: true });
    page.fails.add("updateProjectCapabilityPolicy");
    await page.press(/^ينشر نسخاً للتجربة/, "switch");
    expect(page.getByRole("alert")).toBeTruthy();
    expect(page.on(/^ينشر نسخاً للتجربة/)).toBe(true);
    expect(before === undefined || before === null || typeof before === "object").toBe(true);
  });

  it.each([
    [undefined, "الساري الآن: كل شيء دون سؤال.", "inherit"],
    ["accept-edits", "الساري الآن: يعدّل الملفات، ويسأل عن الباقي.", "accept-edits"],
  ] as const)("shows the permission that agents really get (project: %s)", async (own, label, chosen) => {
    const page = await open({
      one: "p_Alpha",
      before: (db) => {
        for (const s of db.getSnapshot().seats) db.upsertSeat({ id: s.id, name: s.name, role: s.role, permissionMode: "full" } as never);
        const gone = db.upsertSeat({ name: "Gone", role: "Gone", permissionMode: "auto" } as never) as unknown as AgentSeat;
        db.archiveSeat(gone.id);
        if (own) db.updateProjectProfile({ projectId: "p_Alpha", capabilityPolicy: { defaultPermissionMode: own } } as never);
      },
    });
    await page.press("ما يُسمح للفريق باستعماله");
    expect(page.text()).toContain(label);
    expect((page.getByRole("combobox", { name: "أقصى ما يفعله الوكيل وحده" }) as HTMLSelectElement).value).toBe(chosen);
  });

  it("a daily limit stops the work there unless he only wants to be told, and the page says what a day uses", async () => {
    const page = await open({
      one: "p_Alpha",
      before: (db) =>
        [4_000_000, 9_000_000, 12_000_000, 30_000_000].forEach((totalTokens, daysAgo) =>
          db.upsertThreadTokenUsage({ projectId: "p_Alpha", threadId: `t${daysAgo}`, totalTokens, updatedAt: Date.now() - daysAgo * 86_400_000 }),
        ),
    });
    const budget = () => page.db.getProject("p_Alpha")!.budgetPolicy;
    await page.press("الميزانية اليومية والفحص الدوري");
    expect(page.text()).toContain("استهلك هذا المشروع اليوم 4 مليون، وفي يومه المعتاد 12 مليون.");
    expect(page.queryByRole("switch", { name: /^أخبرني فقط/ })).toBeNull();
    await page.press(/^قليل/, "radio");
    expect(budget()).toMatchObject({ dailyTokenLimit: 5_000_000, hardPauseOnCap: true });
    expect(page.text()).toContain("الآن يتوقف العمل عند الحد");
    await page.press(/^أخبرني فقط/, "switch");
    expect(budget()?.hardPauseOnCap).toBe(false);
    // Another limit leaves that as he has chosen it.
    await page.press(/^كبير/, "radio");
    expect(budget()).toMatchObject({ dailyTokenLimit: 50_000_000, hardPauseOnCap: false });
  });

  it("a number of his own counts in millions, is saved also when he leaves with it, and a wrong one is not", async () => {
    const page = await open({ one: "p_Alpha", before: (db) => db.updateProjectProfile({ projectId: "p_Alpha", budgetPolicy: { dailyTokenLimit: 50000 } } as never) });
    const project = () => page.db.getProject("p_Alpha")!;
    const limit = () => project().budgetPolicy?.dailyTokenLimit;
    await page.press("الميزانية اليومية والفحص الدوري");
    const own = page.getByRole("textbox", { name: /^أو رقم تكتبه\s*مليون/ }) as HTMLInputElement;
    const write = async (value: string) => {
      fireEvent.change(own, { target: { value } });
      fireEvent.blur(own);
      await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    };
    expect(own.value).toBe("0.05");
    await write("0");
    expect(limit()).toBeNull();
    expect(page.sent("updateProjectBudgetPolicy")).toEqual([{ projectId: "p_Alpha", budgetPolicy: { dailyTokenLimit: null } }]);
    expect(own.value).toBe("");
    await write("\u0662\u0660");
    expect([limit(), own.value]).toEqual([20_000_000, "20"]);
    for (const wrong of ["20000000", "0.0001", "-5", "a lot"]) {
      await write(wrong);
      expect([limit(), own.value], wrong).toEqual([20_000_000, wrong]);
      expect(page.getByRole("alert").textContent).toBe("اكتب رقماً بالملايين، من 0.1 إلى 10000.");
    }
    await write("1,500.5");
    expect(limit()).toBe(1_500_500_000);
    expect(page.queryByRole("alert")).toBeNull();
    // The way back of a phone closes the page while he is still in the field.
    fireEvent.change(own, { target: { value: "2.5" } });
    await page.press("الميزانية اليومية والفحص الدوري");
    expect(limit()).toBe(2_500_000);
    await page.press("الميزانية اليومية والفحص الدوري");
    await page.choose("افحص المشروع كله", "6");
    expect(project().scheduledQaIntervalHours).toBe(6);
    await page.undo();
    expect(project().scheduledQaIntervalHours).toBe(0);
  });

  it("changes when the team asks, and takes it back in the same line as all settings", async () => {
    const page = await open({ one: "p_Alpha", before: (db) => ["p_Alpha", "p_Beta"].forEach((projectId) => db.updateProjectProfile({ projectId, autonomyMode: "full_autonomous" })) });
    await page.press(/^قبل كل عمل/, "radio");
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("supervised");
    expect(page.db.getProject("p_Beta")!.autonomyMode).not.toBe("supervised");
    await page.undo();
    expect(page.db.getProject("p_Alpha")!.autonomyMode).toBe("full_autonomous");
  });
});

describe("the folders of finished work", () => {
  const CLEAN_UP: NonNullable<WorkFolders["cleanUp"]> = { status: "running", total: 205, waiting: 193, removed: 12, kept: [], endedAt: null };

  it("clears them away, can be stopped, and says what stayed and why", async () => {
    let folders: WorkFolders = { old: 205, cleanUp: null };
    const page = await open({
      locale: "en",
      rpc: {
        getWorkFolders: () => folders,
        startFolderCleanUp: () => (folders = { old: 193, cleanUp: CLEAN_UP }),
        stopFolderCleanUp: () => (folders = { old: 193, cleanUp: { ...CLEAN_UP, status: "stopped", waiting: 190, kept: [{ reason: "unmerged", count: 3 }], endedAt: 1 } }),
      },
    });
    await page.press("Advanced");
    await page.press(/^Folders of finished work/);
    expect(page.text()).toContain("205 old folders are still on your computer.");
    await page.press("Clean up");
    expect(page.text()).toContain("12 of 205 removed.");
    expect(page.queryByRole("button", { name: "Clean up" })).toBeNull();
    await page.press("Stop");
    expect(page.text()).toContain("The clean-up was stopped. Removed: 12, still there: 193.");
    expect(page.text()).toContain("It holds work that is not in the project: 3");
    expect(page.getByRole("button", { name: "Clean up" })).toBeTruthy();
  });

  it("are found by the search, a count that fails can be tried again, and without any the line stays away", async () => {
    let isBroken = true;
    const rpc = {
      getWorkFolders: () => {
        if (isBroken) throw new Error("HTTP 500: internal_error");
        return { old: 0, cleanUp: null };
      },
    };
    const page = await open({ at: "old folders", rpc });
    expect(page.text()).toContain("تعذّر عدّ المجلدات الآن.");
    expect(page.text()).not.toContain("HTTP 500");
    isBroken = false;
    await page.press("حاول من جديد");
    expect(page.text()).toContain("لا توجد مجلدات قديمة.");
    expect(page.queryByRole("button", { name: "نظّفها" })).toBeNull();
    cleanup();
    const later = await open({ rpc });
    await later.press("متقدم");
    expect(later.queryByRole("button", { name: "مجلدات الأعمال المنتهية" })).toBeNull();
  });
});
