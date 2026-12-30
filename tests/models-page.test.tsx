// @vitest-environment jsdom
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import { toast } from "sonner";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import { clearAccountTelemetryStateForTest, setCachedTelemetryForTest } from "../src/server/provider-telemetry";
import { modelKey, type BoardSnapshot, type SmartHarnessPolicy } from "../src/shared/ui-model";
import { OWNER_LIST, REAL_MODELS, listedModel, ownerEntry, providersDouble, type ModelLists } from "./models-fixture";
import { Settings } from "./settings-fixture";

const NON_WESTERN_DIGIT = /[٠-٩۰-۹]/;
const UNCENSORED = OWNER_LIST.filter((e) => e.providerId === "uncensored").map((e) => listedModel(e.model, e.displayName!, "low medium high max", "high"));
const FREE = listedModel("opencode/big-pickle", "Big Pickle", "low medium high", "medium", "Free and unlimited");
const ALL: ModelLists["offered"] = { ...REAL_MODELS, uncensored: UNCENSORED };

const close: Array<() => unknown> = [];
beforeEach(() => {
  resetUiStateForTest();
  keptState.clear();
  setCachedTelemetryForTest(null);
  clearAccountTelemetryStateForTest();
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  while (close.length > 0) await close.pop()!();
});

/** The settings page in front of the whole plugin. `fails` makes a call answer with an error. */
async function openSettings({
  policy = { autoModelPlanMode: "strict_allowlist", autoModelPlan: OWNER_LIST },
  lists = { offered: ALL },
  locale = "ar",
  health = () => undefined,
  known = true,
}: {
  policy?: Partial<SmartHarnessPolicy>;
  lists?: ModelLists;
  locale?: "ar" | "en";
  health?: (db: ExecutiveCenterDb) => void;
  /** The lists were read before he opens the page. */
  known?: boolean;
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-models-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: { projects: { list: async () => [] }, providers: providersDouble(lists) } as never,
  });
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  for (const providerId of Object.keys(lists.offered)) {
    db.upsertProviderHealth({ providerId, displayName: providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
  }
  db.setSmartHarnessPolicy({ allowCloudCreditsForUncensored: true, syncCloudroomDefaultProvider: true, ...policy });
  db.setUnifiedModelControllerState({
    ...db.getUnifiedModelControllerState(),
    effectiveProviderId: "codex",
    effectiveModel: "gpt-6.3-astra",
  });
  health(db);
  await plugin(bb);
  close.push(async () => {
    await harness.lifecycle.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  type Answer = { snapshot: BoardSnapshot };
  const server = async (name: string, input: unknown) => (await harness.behavior.callRpc(name, input)) as Answer;
  await server("setLocale", { locale });
  if (known) await server("getProviderModelCatalog", {});

  const saves: string[] = [];
  const fails = new Set<string>();
  const call = (name: string) => async (input: unknown) => {
    if (name !== "getProviderModelCatalog") saves.push(name);
    if (fails.has(name)) throw new Error("The connection was lost");
    return await server(name, input);
  };
  applySnapshot((await server("getBoardSnapshot", null)).snapshot);
  const names = ["getProviderModelCatalog", "updateSmartHarnessPolicy", "setModelOrder", "setModelEffort", "switchProviderAccount", "refreshProviderTelemetry"];
  const view = renderSlot({ component: () => <Settings locale={locale} /> }, {}, { rpc: Object.fromEntries(names.map((name) => [name, call(name)])) });
  const stored = () => db.getSmartHarnessPolicy();
  return {
    ...view,
    db,
    stored,
    saves,
    fails,
    text: () => view.container.textContent ?? "",
    rows: () => [...view.container.querySelectorAll<HTMLElement>(".cc-model-rows > li")],
    openList: async () => {
      fireEvent.click(view.getByRole("button", { name: locale === "ar" ? /^قائمتك:/ : /^Your list:/ }));
      await view.findByRole("region", { name: locale === "ar" ? "قائمتك" : "Your list" });
    },
  };
}

const plain = (text: string) => text.replace(/[\u2068\u2069]/g, "");
const models = (policy: SmartHarnessPolicy) => policy.autoModelPlan.map((e) => e.model);

describe("the part of the settings about his models", () => {
  it.each([
    ["ar", "يعمل فريقك الآن بـGPT-6.3-Astra، وبعده 16 نموذجاً.", "قائمتك: 17 نموذجاً", ["الأقوى أولاً", "المتوازن", "المجاني أولاً", "ترتيبي"]],
    ["en", "Your team works with GPT-6.3-Astra now, with 16 models after it.", "Your list: 17 models", ["Strongest first", "Balanced", "Free first", "My own order"]],
  ] as const)("shows his list of 17 as it is, and changes nothing until he presses (%s)", async (locale, sentence, row, orders) => {
    const page = await openSettings({ locale });
    const before = page.stored();
    expect(plain(page.text())).toContain(sentence);
    expect(page.text()).toContain(row);
    const radios = page.getAllByRole("radio");
    expect(radios.map((r) => r.querySelector(".cc-answer-title")?.textContent)).toEqual(orders);
    expect(radios.every((r) => (r.querySelector(".cc-answer-note")?.textContent ?? "").length > 5)).toBe(true);
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "true"]);
    // Every one of the 17 already has the highest effort he can give it.
    expect(page.getByRole("switch", { name: locale === "ar" ? /أقصى جهد للكل/ : /Full effort for all/ }).getAttribute("aria-checked")).toBe("true");

    await page.openList();
    expect(page.rows().map((r) => r.querySelector(".cc-answer-title")?.textContent)).toEqual(OWNER_LIST.map((e) => e.displayName));
    expect(page.rows().map((r) => r.querySelector(".cc-model-place")?.textContent)).toEqual(OWNER_LIST.map((_, i) => String(i + 1)));
    expect(page.rows().map((r) => r.querySelector("select")?.value)).toEqual(OWNER_LIST.map((e) => e.reasoningEffort));
    expect(page.container.querySelectorAll("button button, button select")).toHaveLength(0);
    expect(page.text()).not.toMatch(NON_WESTERN_DIGIT);
    fireEvent.click(page.getByRole("button", { name: locale === "ar" ? "رجوع إلى الإعدادات" : "Back to the settings" }));
    // Back at the line that opened the list.
    expect(document.activeElement?.textContent).toContain(row);

    expect(page.saves).toEqual([]);
    expect(page.stored()).toEqual(before);
  });

  it("his own order says that the first one works first, and the switch that may change it stands right under it", async () => {
    const page = await openSettings({ policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: OWNER_LIST, allowSmartRerankWithinPlan: true } });
    const balance = () => page.queryByRole("switch", { name: /قد يسبق الأولَ/ });
    expect(page.getByRole("radio", { name: /ترتيبي/ }).textContent).toContain("الأول في قائمتك يعمل أولاً.");
    expect(balance()!.getAttribute("aria-checked")).toBe("true");
    expect(page.getByRole("radiogroup").closest(".cc-setting")!.nextElementSibling!.contains(balance())).toBe(true);
    await page.openList();
    expect(page.text()).toContain("يعمل الأول أولاً. قد يسبقه نموذج قريب منه");
    fireEvent.click(page.getByRole("button", { name: "رجوع إلى الإعدادات" }));
    fireEvent.click(balance()!);
    await waitFor(() => expect(page.stored().allowSmartRerankWithinPlan).toBe(false));
    await page.openList();
    expect(page.text()).toContain("يعمل الأول أولاً، ثم الذي بعده حين لا يكون متاحاً.");
    // With another order it has nothing to change.
    fireEvent.click(page.getByRole("button", { name: "رجوع إلى الإعدادات" }));
    fireEvent.click(page.getByRole("radio", { name: /الأقوى أولاً/ }));
    await waitFor(() => expect(page.stored().modelOrder).toBe("strongest"));
    expect(balance()).toBeNull();
  });

  it("says in one line what is left with the first providers, and tells two accounts that look the same apart", async () => {
    const account = (id: string, inUse: boolean) => ({ id, label: "w***@mail.com", plan: "Pro", inUse, usable: true, usedPercent: 13, remainingPct: 87, hoursLeft: null, windows: [] });
    const page = await openSettings({
      lists: { offered: { codex: ALL.codex!, "claude-code": ALL["claude-code"]! } },
      health: (db) => {
        db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "allowed", usedPercent: 13, pickerOrder: 0, ready: true, accounts: [account("a1", true), account("a2", false)] } as never);
        db.upsertProviderHealth({ providerId: "claude-code", displayName: "Claude Code", status: "allowed", usedPercent: 32, pickerOrder: 1, ready: true });
      },
    });
    const line = page.getByRole("button", { name: /^الحصص والحسابات/ });
    expect(plain(line.textContent!)).toMatch(/بقي من Codex 87%، ومن Claude Code 68%/);
    fireEvent.click(line);
    const accounts = within(page.getByRole("radiogroup", { name: "الحساب عند Codex" })).getAllByRole("radio");
    expect(accounts.map((a) => plain(a.querySelector(".cc-answer-title")!.textContent!))).toEqual(["الحساب 1: w***@mail.com (Pro)", "الحساب 2: w***@mail.com (Pro)"]);
  });

  it("a model without a name from its provider has the same readable name on every page", async () => {
    const bare = { ...ownerEntry("claude-code", "claude-opus-5-5[1m]", "max"), displayName: undefined };
    const page = await openSettings({ policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: [bare] }, lists: { offered: { "claude-code": [listedModel("claude-haiku-5-5", "", "low high", "high")] } }, known: false });
    page.db.setUnifiedModelControllerState({ ...page.db.getUnifiedModelControllerState(), effectiveProviderId: "claude-code", effectiveModel: bare.model });
    applySnapshot(page.db.getSnapshot());
    await waitFor(() => expect(plain(page.text())).toContain("يعمل فريقك الآن بـOpus 5.5 (1M) وحده."));
    await page.openList();
    expect(page.rows()[0]!.querySelector(".cc-answer-title")?.textContent).toBe("Opus 5.5 (1M)");
    expect(page.text()).not.toContain("claude-opus");
    // He finds one by the name that he reads.
    const field = page.getByRole("searchbox", { name: "أضف نموذجاً" });
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "haiku 5.5" } });
    expect(await page.findByRole("checkbox", { name: "Haiku 5.5" })).toBeTruthy();
  });

  it("strongest first and all at full effort takes 2 presses", async () => {
    const page = await openSettings({
      policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: [...OWNER_LIST].reverse().map((e) => ({ ...e, reasoningEffort: "auto" })) },
    });
    fireEvent.click(page.getByRole("radio", { name: /الأقوى أولاً/ }));
    fireEvent.click(page.getByRole("switch", { name: /أقصى جهد للكل/ }));
    await waitFor(() => expect(page.saves).toEqual(["setModelOrder", "setModelEffort"]));
    await waitFor(() => expect(page.db.getSnapshot().modelsAtFullEffort).toBe(true));
    expect(page.stored().modelOrder).toBe("strongest");
    // The first strong one of the list as he had it, but its newest: no longer an uncensored one, and no older one before a newer one.
    expect(models(page.stored())[0]).toBe("claude-opus-5-6");
    expect(page.stored().autoModelPlan).toHaveLength(17);
    await waitFor(() => expect(page.getByRole("switch", { name: /أقصى جهد للكل/ }).getAttribute("aria-checked")).toBe("true"));
  });

  it("can be taken back exactly as it was, for 8 seconds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await openSettings({
      policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: OWNER_LIST.map((e, i) => (i === 4 ? { ...e, enabled: false } : e)), allowSmartRerankWithinPlan: true },
    });
    const before = page.stored();
    const radio = (name: RegExp) => page.getByRole("radio", { name }).getAttribute("aria-checked");
    fireEvent.click(page.getByRole("radio", { name: /المتوازن/ }));
    expect(radio(/المتوازن/)).toBe("true");
    expect(await page.findByText("حُفظ.")).toBeTruthy();
    expect(page.stored().modelOrder).toBe("balanced");
    // The line comes up under his finger: the second tap of a double tap is not meant for it.
    vi.advanceTimersByTime(1000);
    fireEvent.click(page.getByRole("button", { name: "تراجع" }));
    await waitFor(() => expect(page.stored()).toEqual(before));
    await waitFor(() => expect(radio(/ترتيبي/)).toBe("true"));
    expect(page.queryByText("حُفظ.")).toBeNull();

    fireEvent.click(page.getByRole("switch", { name: /أقصى جهد للكل/ }));
    expect(await page.findByText("حُفظ.")).toBeTruthy();
    vi.advanceTimersByTime(7000);
    expect(page.queryByText("حُفظ.")).toBeTruthy();
    vi.advanceTimersByTime(1100);
    await waitFor(() => expect(page.queryByText("حُفظ.")).toBeNull());
    expect(new Set(page.stored().autoModelPlan.map((e) => e.reasoningEffort))).toEqual(new Set(["auto"]));
  });

  it("says beside the setting that it was not saved, and shows again what holds", async () => {
    const page = await openSettings();
    const before = page.stored();
    page.fails.add("setModelEffort").add("setModelOrder");
    const effort = page.getByRole("switch", { name: /أقصى جهد للكل/ });
    fireEvent.click(effort);
    expect(effort.getAttribute("aria-checked")).toBe("false");
    const reason = await page.findByRole("alert");
    expect(effort.closest(".cc-setting")?.contains(reason)).toBe(true);
    expect(reason.textContent).not.toMatch(/connection was lost|Error/);
    await waitFor(() => expect(effort.getAttribute("aria-checked")).toBe("true"));
    expect(page.queryByText("حُفظ.")).toBeNull();

    fireEvent.click(page.getByRole("radio", { name: /الأقوى أولاً/ }));
    // Each setting says it for itself.
    await waitFor(() => expect(page.getAllByRole("alert")).toHaveLength(2));
    for (const setting of [effort, page.getByRole("radiogroup")]) expect(setting.closest(".cc-setting")?.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(page.getByRole("radio", { name: /ترتيبي/ }).getAttribute("aria-checked")).toBe("true");
    expect(page.stored()).toEqual(before);
  });

  it("free first without a free model leads to where he can add one, and saves nothing", async () => {
    const page = await openSettings({ lists: { offered: { ...ALL, "acp-opencode": [FREE] } } });
    const free = await page.findByRole("radio", { name: /لا نموذج مجانياً في قائمتك/ });
    fireEvent.click(free);
    expect(await page.findByRole("checkbox", { name: /Big Pickle/ })).toBeTruthy();
    expect(page.getAllByRole("checkbox")).toHaveLength(1);
    expect(page.saves).toEqual([]);
    fireEvent.click(page.getByRole("checkbox", { name: /Big Pickle/ }));
    await waitFor(() => expect(models(page.stored()).at(-1)).toBe("opencode/big-pickle"));
    fireEvent.click(page.getByRole("button", { name: "رجوع إلى الإعدادات" }));
    fireEvent.click(page.getByRole("radio", { name: /يبدأ بما لا يستهلك حصتك/ }));
    await waitFor(() => expect(page.stored().modelOrder).toBe("free"));
    expect(models(page.stored())[0]).toBe("opencode/big-pickle");
  });

  it("without a list the first press makes one, taking it back leaves none", async () => {
    const page = await openSettings({ policy: {}, known: false });
    const before = page.stored();
    expect(page.text()).toContain("قائمتك: كل النماذج");
    expect(plain(page.text())).toContain("يعمل فريقك الآن بـGPT-6.3-Astra، وكل النماذج مسموحة له.");
    fireEvent.click(page.getByRole("radio", { name: /الأقوى أولاً/ }));
    await waitFor(() => expect(page.stored()).toMatchObject({ autoModelPlanMode: "strict_allowlist", modelOrder: "strongest" }));
    await waitFor(() => expect(page.text()).toMatch(/قائمتك: \d+ نموذج/));
    await new Promise((done) => setTimeout(done, 700));
    fireEvent.click(await page.findByRole("button", { name: "تراجع" }));
    await waitFor(() => expect(page.stored()).toEqual(before));
  });

  it("does not claim a list while no provider is ready", async () => {
    const page = await openSettings({
      policy: {},
      lists: { offered: { codex: [] } },
      health: (db) => db.upsertProviderHealth({ providerId: "codex", displayName: "Codex", status: "unknown", ready: false }),
      known: false,
    });
    const before = page.stored();
    fireEvent.click(page.getByRole("switch", { name: /أقصى جهد للكل/ }));
    expect((await page.findByRole("alert")).textContent).toContain("لم تصل قوائم النماذج من المزوّدين بعد");
    await waitFor(() => expect(page.getByRole("switch", { name: /أقصى جهد للكل/ }).getAttribute("aria-checked")).toBe("false"));
    expect(page.stored()).toEqual(before);
    expect(page.queryByText("حُفظ.")).toBeNull();
  });
});

describe("Cloudroom credits", () => {
  const withCredits = (db: ExecutiveCenterDb) =>
    db.upsertProviderHealth({ providerId: "uncensored", displayName: "Uncensored", status: "allowed", ready: true, creditsRemaining: 4200, creditsLimit: 10_000 });

  it("says what is left and keeps ordinary work apart from what others refuse", async () => {
    const page = await openSettings({ locale: "en", health: withCredits });
    expect(page.queryByRole("switch", { name: /For ordinary work too/ })).toBeNull();
    // The closed line says already whether they may be spent.
    const line = () => page.getByRole("button", { name: /^Cloudroom credits/ });
    expect(line().textContent).toContain("Only for what the other models refuse. 4,200 of 10,000 left");
    fireEvent.click(line());
    const [ordinary, refused] = [/For ordinary work too/, /For what the other models refuse/].map((name) => page.getByRole("switch", { name }));
    expect(ordinary!.getAttribute("aria-checked")).toBe("false");
    expect(refused!.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(ordinary!);
    await waitFor(() => expect(page.stored().allowCloudCreditsForStandardTasks).toBe(true));
    expect(page.stored()).toMatchObject({ allowCloudCreditsForUncensored: true, safetyRefusalFallback: true, uncensoredEscalationEnabled: true });
    fireEvent.click(refused!);
    await waitFor(() =>
      expect(page.stored()).toMatchObject({ allowCloudCreditsForUncensored: false, safetyRefusalFallback: false, uncensoredEscalationEnabled: false }),
    );
    expect(page.stored().allowCloudCreditsForStandardTasks).toBe(true);
    expect(page.queryAllByRole("checkbox")).toHaveLength(0);
    expect(line().textContent).toContain("Spent when needed.");

    fireEvent.click(ordinary!);
    await waitFor(() => expect(line().textContent).toContain("None of it is spent. 4,200 of 10,000 left"));
    // And the models that would be paid with them say why they do nothing.
    await page.openList();
    const paid = page.rows().filter((row) => row.textContent!.includes("from Cloudroom credits"));
    expect(paid.length).toBeGreaterThan(0);
    for (const row of paid) expect(row.textContent).toContain("off: you allow no credits for it");
  });

  it("the models for refused work: those of his list until he chooses, and never none by accident", async () => {
    const page = await openSettings({ health: withCredits });
    fireEvent.click(page.getByRole("button", { name: /^رصيد Cloudroom/ }));
    const ticks = () => page.getAllByRole("checkbox") as HTMLButtonElement[];
    expect(ticks().map((t) => t.getAttribute("aria-checked"))).toEqual(["true", "true", "true", "true"]);
    expect(page.stored().uncensoredModelPlan).toEqual([]);
    for (const left of [3, 2, 1]) {
      fireEvent.click(ticks().find((t) => t.getAttribute("aria-checked") === "true")!);
      await waitFor(() => expect(page.stored().uncensoredModelPlan).toHaveLength(left));
      await waitFor(() => expect(ticks().filter((t) => t.getAttribute("aria-checked") === "true")).toHaveLength(left));
    }
    expect(ticks().filter((t) => t.disabled).map((t) => t.textContent)).toEqual(["Amazon Ergo Cyber"]);
    // The order of the rows does not jump while he chooses.
    expect(ticks().map((t) => t.textContent)).toEqual(OWNER_LIST.slice(13).map((e) => e.displayName));
  });
});

describe("the page of his list", () => {
  const act = (page: Awaited<ReturnType<typeof openSettings>>, row: number, name: string) => {
    fireEvent.click(within(page.rows()[row]!).getByRole("button", { name: /^المزيد عن / }));
    fireEvent.click(page.getByRole("button", { name }));
  };

  it("to the top, a pause, another effort and out of the list: saved at once, each can be taken back", async () => {
    const page = await openSettings();
    await page.openList();
    const before = page.stored();
    const undo = async () => {
      await new Promise((done) => setTimeout(done, 700));
      fireEvent.click(await page.findByRole("button", { name: "تراجع" }));
      await waitFor(() => expect(page.stored()).toEqual(before));
    };

    expect(within(page.rows()[0]!).queryByRole("button", { name: /^إلى الأعلى/ })).toBeNull();
    fireEvent.click(page.getByRole("button", { name: "إلى الأعلى: Gemini Neon" }));
    // The button leaves the row, the keyboard does not.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("انقل Gemini Neon، مكانه 1 من 17");
    await waitFor(() => expect(models(page.stored())[0]).toBe("gemini-4-neon"));
    expect(models(page.stored()).slice(1, 4)).toEqual(models(before).slice(0, 3));
    await undo();

    act(page, 1, "أوقفه مؤقتاً");
    await waitFor(() => expect(page.stored().autoModelPlan[1]!.enabled).toBe(false));
    expect(page.rows()[1]!.textContent).toContain("متوقف مؤقتاً");
    fireEvent.click(within(page.rows()[1]!).getByRole("button", { name: /^المزيد عن / }));
    expect(page.getByRole("button", { name: "شغّله من جديد" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await undo();

    fireEvent.change(page.getByRole("combobox", { name: "جهد Gemini Neon" }), { target: { value: "low" } });
    await waitFor(() => expect(page.stored().autoModelPlan[3]!.reasoningEffort).toBe("low"));
    await undo();

    act(page, 2, "احذفه من القائمة");
    await waitFor(() => expect(page.stored().autoModelPlan).toHaveLength(16));
    expect(models(page.stored())).not.toContain("claude-fable-5-2");
    await undo();
    await waitFor(() => expect(page.rows()).toHaveLength(17));
  });

  it("offers every effort the model has, and keeps one that it no longer names", async () => {
    const list = [ownerEntry("codex", "gpt-6.3-astra", "ultra", "GPT-6.3-Astra"), ownerEntry("acp-antigravity", "gemini-4-carbon", "max", "Gemini Carbon")];
    const page = await openSettings({ policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: list }, locale: "en" });
    await page.openList();
    const efforts = (row: number) => [...page.rows()[row]!.querySelectorAll("option")].map((o) => [o.value, o.textContent]);
    expect(efforts(0).map(([value]) => value)).toEqual(["auto", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(efforts(1).map(([value]) => value)).toEqual(["auto", "low", "medium", "high", "max"]);
    // Words, not the names of the settings.
    expect(efforts(0).every(([value, word]) => word !== value)).toBe(true);
  });

  it("with the keyboard: the arrows move a model, it is saved once when he lets go, and Escape puts it back", async () => {
    const page = await openSettings();
    await page.openList();
    const grip = () => page.getByRole("button", { name: /^انقل Fable 5\.2/ });
    grip().focus();
    for (const place of [2, 1]) {
      fireEvent.keyDown(grip(), { key: "ArrowUp" });
      expect(grip().getAttribute("aria-label")).toBe(`انقل Fable 5.2، مكانه ${place} من 17`);
      expect(document.activeElement).toBe(grip());
    }
    expect(plain(page.text())).toContain("Fable 5.2 في المكان 1 من 17");
    expect(page.saves).toEqual([]);
    fireEvent.keyUp(grip(), { key: "ArrowUp" });
    await waitFor(() => expect(models(page.stored()).slice(0, 3)).toEqual(["claude-fable-5-2", "gpt-6.3-astra", "claude-opus-5-6"]));
    expect(page.saves).toEqual(["updateSmartHarnessPolicy"]);

    fireEvent.keyDown(grip(), { key: "ArrowDown" });
    fireEvent.keyDown(grip(), { key: "Escape" });
    fireEvent.keyUp(grip(), { key: "ArrowDown" });
    expect(grip().getAttribute("aria-label")).toBe("انقل Fable 5.2، مكانه 1 من 17");
    expect(page.saves).toHaveLength(1);
  });

  it("with the mouse or a finger: it goes where he lets go, and a press without a move saves nothing", async () => {
    const page = await openSettings();
    await page.openList();
    page.rows().forEach((row, i) => (row.getBoundingClientRect = () => ({ top: i * 100, height: 100 }) as DOMRect));
    const grip = page.getByRole("button", { name: /^انقل Fable 5\.2/ });
    // jsdom knows no pointer events of its own.
    const point = (type: string, clientY: number) => fireEvent(grip, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientY }), { pointerId: 1 }));
    point("pointerdown", 250);
    point("pointerup", 250);
    expect(page.saves).toEqual([]);

    point("pointerdown", 250);
    point("pointermove", 610);
    expect(page.rows()[6]!.className).toBe("cc-drop-before");
    fireEvent.keyDown(grip, { key: "Escape" });
    point("pointerup", 610);
    expect(page.saves).toEqual([]);

    point("pointerdown", 250);
    point("pointermove", 610);
    point("pointerup", 610);
    await waitFor(() => expect(models(page.stored()).indexOf("claude-fable-5-2")).toBe(5));
    expect(page.saves).toEqual(["updateSmartHarnessPolicy"]);
  });

  it("finds every model of every provider, adds one with a press and all of a provider with one press", async () => {
    const [astra, ...rest] = REAL_MODELS.codex!;
    const page = await openSettings({
      lists: { offered: { ...ALL, codex: rest, "acp-opencode": [FREE] }, older: { codex: [astra!] } },
      health: (db) =>
        db.setUnifiedModelControllerState({
          ...db.getUnifiedModelControllerState(),
          cloudroomConfigSynced: true,
          activeCloudroomProviderIds: ["codex", "claude-code"],
          hiddenCloudroomProviderIds: ["acp-opencode"],
        }),
    });
    await page.openList();
    const field = page.getByRole("searchbox", { name: "أضف نموذجاً" });
    expect(page.queryByRole("region", { name: "نماذج يمكنك إضافتها" })).toBeNull();
    fireEvent.focus(field);
    await waitFor(() => expect(page.queryByText("تُقرأ قوائم المزوّدين الآن…")).toBeNull());
    const provider = (name: string) => page.queryByRole("region", { name });
    // The ones he uses are open, the others wait in a fold.
    expect(provider("codex")).toBeTruthy();
    expect(provider("acp-opencode")).toBeNull();
    fireEvent.click(page.getByRole("button", { name: /^مزوّدون آخرون/ }));
    expect(provider("acp-opencode")).toBeTruthy();
    expect(page.container.querySelectorAll("button button")).toHaveLength(0);
    expect(page.text()).not.toMatch(NON_WESTERN_DIGIT);
    // What the provider keeps only for old choices is not offered.
    expect(within(provider("codex")!).queryByRole("checkbox", { name: "GPT-6.3-Astra" })).toBeNull();

    fireEvent.change(field, { target: { value: "big pickle" } });
    expect(page.getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.click(page.getByRole("checkbox", { name: /Big Pickle/ }));
    await waitFor(() => expect(models(page.stored()).at(-1)).toBe("opencode/big-pickle"));
    // All of his work at their highest effort, so this one does too, and the switch stays on.
    expect(page.stored().autoModelPlan.at(-1)).toMatchObject({ displayName: "Big Pickle", reasoningEffort: "high", enabled: true });
    expect(page.db.getSnapshot().modelsAtFullEffort).toBe(true);
    expect(page.getByRole("checkbox", { name: /Big Pickle/ }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(page.getByRole("checkbox", { name: /Big Pickle/ }));
    await waitFor(() => expect(models(page.stored())).toEqual(OWNER_LIST.map((e) => e.model)));

    fireEvent.change(field, { target: { value: "codex" } });
    const all = () => page.getByRole("button", { name: /كل نماذج .*codex.* \(8\)/ }) as HTMLButtonElement;
    fireEvent.click(all());
    await waitFor(() => expect(page.stored().autoModelPlan).toHaveLength(17 + 6));
    expect(new Set(page.stored().autoModelPlan.map(modelKey)).size).toBe(23);
    // Those he had keep their place and their effort.
    expect(page.stored().autoModelPlan.slice(0, 17)).toEqual(OWNER_LIST);
    await waitFor(() => expect(all().disabled).toBe(true));

    fireEvent.change(field, { target: { value: "nothing like this" } });
    expect(page.text()).toContain("لا نموذج بهذا الاسم. جرّب كلمة أخرى.");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(page.queryByRole("region", { name: "نماذج يمكنك إضافتها" })).toBeNull();
  });

  it("says in one line what a provider needs, and says so again when asking it once more did not help", async () => {
    const page = await openSettings({
      lists: {
        offered: { ...ALL, "acp-antigravity": [], "acp-cursor": [] },
        errors: { "acp-antigravity": { providerId: "acp-antigravity", code: "auth_required" }, "acp-cursor": { providerId: "acp-cursor", code: "timeout" } },
      },
      locale: "en",
    });
    await page.openList();
    const field = page.getByRole("searchbox", { name: "Add a model" });
    fireEvent.change(field, { target: { value: "antigravity" } });
    const provider = await page.findByRole("region", { name: "acp-antigravity" });
    await waitFor(() => expect(provider.textContent).toContain("Needs your sign-in. Sign in in Cloudroom under Settings > Agents > Harness."));
    await waitFor(() => expect(page.queryByText("Reading the lists of the providers…")).toBeNull());
    fireEvent.change(field, { target: { value: "cursor" } });
    const cursor = page.getByRole("region", { name: "acp-cursor" });
    const done = vi.spyOn(toast, "success");
    fireEvent.click(within(cursor).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(cursor.textContent).toContain("Nothing has changed. It did not answer in time."));
    expect(done).not.toHaveBeenCalled();
    expect(page.text()).not.toMatch(/auth_required|sign_in|\btimeout\b|undefined/);
  });

  it("taking out the last one lets every model work again, never nobody", async () => {
    const page = await openSettings({ policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: OWNER_LIST.slice(0, 1), modelOrder: "strongest" } });
    await page.openList();
    act(page, 0, "احذفه من القائمة");
    await waitFor(() => expect(page.stored()).toMatchObject({ autoModelPlanMode: "auto_all", autoModelPlan: [], modelOrder: "balanced" }));
    await waitFor(() => expect(page.text()).toContain("يستعمل فريقك كل النماذج."));
    fireEvent.focus(page.getByRole("searchbox"));
    fireEvent.click(await page.findByRole("checkbox", { name: "GPT-6.2-Sol" }));
    await waitFor(() => expect(page.stored()).toMatchObject({ autoModelPlanMode: "strict_allowlist" }));
    expect(models(page.stored())).toEqual(["gpt-6.2-sol"]);
  });

  it("every model instead of the list keeps his list, and one press brings it back as it was", async () => {
    const page = await openSettings();
    await page.openList();
    const before = page.stored();
    fireEvent.click(page.getByRole("button", { name: "استعمل كل النماذج بدل القائمة" }));
    await waitFor(() => expect(page.stored()).toMatchObject({ autoModelPlanMode: "auto_all", modelOrder: "balanced" }));
    expect(page.stored().autoModelPlan).toEqual(OWNER_LIST);
    await waitFor(() => expect(page.rows()).toHaveLength(0));
    expect(page.text()).toContain("يستعمل فريقك كل النماذج.");
    fireEvent.click(page.getByRole("button", { name: "ارجع إلى قائمتك: 17 نموذجاً" }));
    await waitFor(() => expect(page.rows()).toHaveLength(17));
    await waitFor(() => expect(page.stored()).toEqual({ ...before, ownOrder: OWNER_LIST.map(modelKey) }));
  });

  it("the list that waits is not lost when he adds a model, nor his own order after another one", async () => {
    const page = await openSettings({ lists: { offered: { ...ALL, "acp-opencode": [FREE] } } });
    const his = OWNER_LIST.map((e) => e.model);
    fireEvent.click(page.getByRole("radio", { name: /الأقوى أولاً/ }));
    await waitFor(() => expect(page.stored().modelOrder).toBe("strongest"));
    expect(models(page.stored())).not.toEqual(his);
    await page.openList();
    fireEvent.click(page.getByRole("button", { name: "استعمل كل النماذج بدل القائمة" }));
    fireEvent.click(await page.findByRole("button", { name: "ارجع إلى قائمتك: 17 نموذجاً" }));
    await waitFor(() => expect(page.stored()).toMatchObject({ autoModelPlanMode: "strict_allowlist", modelOrder: "own" }));
    expect(models(page.stored())).toEqual(his);

    fireEvent.click(page.getByRole("button", { name: "استعمل كل النماذج بدل القائمة" }));
    await waitFor(() => expect(page.stored().autoModelPlanMode).toBe("auto_all"));
    fireEvent.change(page.getByRole("searchbox"), { target: { value: "pickle" } });
    fireEvent.click(await page.findByRole("checkbox", { name: /Big Pickle/ }));
    await waitFor(() => expect(page.stored().autoModelPlanMode).toBe("strict_allowlist"));
    expect(models(page.stored())).toEqual([...his, "opencode/big-pickle"]);
    expect(page.stored().modelOrder).toBe("own");
  });

  it("two quick presses both count, also while the first is still on its way", async () => {
    const page = await openSettings();
    await page.openList();
    fireEvent.click(page.getByRole("button", { name: "إلى الأعلى: Gemini Neon" }));
    fireEvent.click(page.getByRole("button", { name: "إلى الأعلى: Fable 5.1" }));
    expect(page.rows().slice(0, 3).map((r) => r.querySelector(".cc-answer-title")?.textContent)).toEqual(["Fable 5.1", "Gemini Neon", "GPT-6.3-Astra"]);
    await waitFor(() => expect(models(page.stored()).slice(0, 3)).toEqual(["claude-fable-5-1", "gemini-4-neon", "gpt-6.3-astra"]));
    expect(page.stored().autoModelPlan).toHaveLength(17);
  });

  it("goes back to the settings in a browser whose scrolling answers with a promise", async () => {
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = (() => Promise.resolve()) as never;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const page = await openSettings();
      await page.openList();
      fireEvent.click(page.getByRole("button", { name: "رجوع إلى الإعدادات" }));
      expect(await page.findByRole("button", { name: /^قائمتك:/ })).toBeTruthy();
      expect(errors.mock.calls.flat().join(" ")).not.toMatch(/useLayoutEffect|is not a function/);
    } finally {
      errors.mockRestore();
      Element.prototype.scrollIntoView = before;
    }
  });

  it("a row that was not saved goes back to its place and says why there", async () => {
    const page = await openSettings();
    await page.openList();
    page.fails.add("updateSmartHarnessPolicy");
    fireEvent.click(page.getByRole("button", { name: "إلى الأعلى: Gemini Neon" }));
    const reason = await page.findByRole("alert");
    expect(reason.closest("li")?.textContent).toContain("Gemini Neon");
    expect(page.rows()[3]!.contains(reason)).toBe(true);
  });
});
