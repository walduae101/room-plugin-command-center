// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import type { BoardLocale, DecisionCard } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeTask } from "./shell-fixture";

/** The parts that cannot be drawn at the moment. */
const { broken } = vi.hoisted(() => ({ broken: new Set<string>() }));
const breakable = async <T extends object>(real: Promise<T>, ...names: Array<keyof T & string>): Promise<T> => {
  const module = await real;
  const wrapped = names.map((name) => {
    const draw = module[name] as (...args: unknown[]) => unknown;
    const maybe = (...args: unknown[]) => {
      if (broken.has(name)) throw new Error(`${name} cannot be drawn`);
      return draw(...args);
    };
    return [name, maybe];
  });
  return { ...module, ...Object.fromEntries(wrapped) };
};
vi.mock("../src/app/project-now", (real) => breakable(real<typeof import("../src/app/project-now")>(), "boardNow"));
vi.mock("../src/app/OwnerCards", (real) => breakable(real<typeof import("../src/app/OwnerCards")>(), "OwnerCards"));
vi.mock("../src/app/ProjectList", (real) => breakable(real<typeof import("../src/app/ProjectList")>(), "ProjectList"));
vi.mock("../src/app/QuietFolds", (real) => breakable(real<typeof import("../src/app/QuietFolds")>(), "LaterMatters", "ChangeableDecisions"));
vi.mock("../src/app/AllResults", (real) => breakable(real<typeof import("../src/app/AllResults")>(), "ResultRows"));
vi.mock("../src/app/AskBox", (real) => breakable(real<typeof import("../src/app/AskBox")>(), "AskBox"));
vi.mock("../src/app/HeldStrip", (real) => breakable(real<typeof import("../src/app/HeldStrip")>(), "HeldStrip"));
vi.mock("../src/app/SettingsPage", (real) => breakable(real<typeof import("../src/app/SettingsPage")>(), "SettingsPage"));
vi.mock("../src/app/CommandPalette", (real) => breakable(real<typeof import("../src/app/CommandPalette")>(), "CommandPalette"));
vi.mock("../src/app/BoardStatus", (real) => breakable(real<typeof import("../src/app/BoardStatus")>(), "WithBoard", "StaleBoardLine"));

beforeEach(() => {
  // React tells the developer about every error that it catches.
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  broken.clear();
  cleanup();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

const question = (id: string, patch: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  projectId: "p_shop",
  taskId: null,
  prompt: "Which color should the page have?",
  choices: ["Blue", "Green"],
  recommendedChoices: [],
  recommendation: "",
  selectionMode: "single",
  allowManual: true,
  category: "scope",
  blocking: true,
  designOptions: [],
  appliedChoice: null,
  selectedChoices: [],
  manualAnswer: null,
  status: "open",
  answer: null,
  createdAt: 1,
  answeredAt: null,
  ...patch,
});

/** The page with something in each of its parts. */
async function open(locale: BoardLocale = "en") {
  const next = boardFeed({
    projects: [makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes" })],
    tasks: [makeTask("t_1", "p_shop", "The logo", { stage: "done" }), makeTask("t_2", "p_shop", "The cart")],
    decisions: [
      question("dec_now"),
      question("dec_later", { prompt: "Which name?" }),
      question("dec_done", { prompt: "Which font?", status: "answered", answer: "Blue", selectedChoices: ["Blue"], answeredAt: Date.now() }),
    ],
    postponed: [{ key: "decision_dec_later", since: 1, until: Date.now() + 3_600_000 }],
    gmThreadId: "thr_gm",
    locale,
  });
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(next(), { source: "rpc" });
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    pluginId: "executive-center",
    sdk: { threads: { events: { list: async () => [] } } } as never,
    rpc: {
      getBoardSnapshot: () => ({ snapshot: next() }),
      getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
      getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
    } as never,
  });
  /** The next board, which draws every part anew. */
  const update = () => act(async () => applySnapshot(next(), { source: "realtime" }));
  const press = (name: string | RegExp) => act(async () => void fireEvent.click(view.getByRole("button", { name })));
  return { view, update, press };
}

/** What stands on the page instead of a part, and what he sees of the part itself. */
const PARTS = [
  ["boardNow", "How the work goes could not be shown.", /^Stop$/],
  ["OwnerCards", "What needs you could not be shown.", /Which color/],
  ["ProjectList", "Your projects could not be shown.", /1 of 2 tasks/],
  ["LaterMatters", "This part could not be shown.", /^Put off/],
  ["ChangeableDecisions", "This part could not be shown.", /^Decided recently/],
  ["ResultRows", "The finished work could not be shown.", /The logo/],
  ["AskBox", "The writing box could not be shown.", null],
] as const;

describe("a part that cannot be drawn", () => {
  it.each(PARTS)("%s says so in its place, and everything around it stays", async (part, says, shows) => {
    const { view, update, press } = await open();
    const seen = () => PARTS.map(([, , text]) => (text ? view.queryAllByText(text).length > 0 : view.queryByRole("textbox") !== null));
    const all = seen();
    expect(all).toEqual(PARTS.map(() => true));

    broken.add(part);
    await update();
    expect(within(view.getByRole("alert")).getByText(says)).toBeTruthy();
    expect(seen()).toEqual(PARTS.map(([name]) => name !== part));

    // Still broken: it says so again.
    await press("Try again");
    expect(view.getByRole("alert").textContent).toContain(says);

    broken.clear();
    await press("Try again");
    expect(view.queryByRole("alert")).toBeNull();
    expect(seen()).toEqual(all);
  });

  it("does not lose the keyboard with the button that tries again", async () => {
    const { view, update } = await open();
    const use = async () => {
      const again = view.getByRole("button", { name: "Try again" });
      again.focus();
      await act(async () => again.click());
      // The page moves it with a timer of its own, which comes later on a busy computer.
      await waitFor(() => expect(document.activeElement).toBe(view.container.querySelector("h1")));
    };
    broken.add("OwnerCards");
    await update();
    await use();
    broken.clear();
    await use();
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("speaks his language", async () => {
    const { view, update } = await open("ar");
    broken.add("OwnerCards");
    await update();
    const says = within(view.getByRole("alert"));
    says.getByText("تعذّر عرض ما يحتاجك.");
    says.getByRole("button", { name: "إعادة المحاولة" });
  });

  it("the strip that offers to take back leaves the writing box in its place", async () => {
    const { view, update } = await open();
    broken.add("HeldStrip");
    await update();
    expect(view.getByRole("alert").textContent).toContain("This part could not be shown.");
    view.getByRole("textbox");
  });
});

describe("a page that cannot be drawn", () => {
  it("leaves the way to the other pages open", async () => {
    const { view, press } = await open();
    broken.add("SettingsPage");
    await press("Settings");
    expect(view.getByRole("alert").textContent).toContain("This page could not be shown.");
    await press("Back to the home page");
    expect(view.queryByRole("alert")).toBeNull();
    view.getByText(/Which color/);
  });

  it.each([
    ["en", "This page could not be shown.", "Try again"],
    ["ar", "تعذّر عرض هذه الصفحة.", "إعادة المحاولة"],
  ] as const)("is never an empty screen, whatever fails, in %s", async (locale, says, again) => {
    const { view, update, press } = await open(locale);
    broken.add("StaleBoardLine");
    await update();
    expect(document.querySelector(".cc-shell")!.textContent).toContain(says);
    broken.clear();
    await press(again);
    view.getByText(/Which color/);
  });

  it("also while the board is on its way", async () => {
    broken.add("WithBoard");
    const { view, press } = await open();
    expect(view.getByRole("alert").textContent).toContain("This page could not be shown.");
    broken.clear();
    await press("Try again");
    view.getByText(/Which color/);
  });
});

describe("a window that cannot be drawn", () => {
  it("says so when he opens it, and he can go on without it", async () => {
    const { view, update } = await open();
    const search = () => act(async () => void fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
    broken.add("CommandPalette");
    await update();
    // Nothing is missing as long as it is closed.
    expect(view.queryByRole("alert")).toBeNull();
    await search();
    const says = within(view.getByRole("alert"));
    says.getByText(/This window could not be shown/);
    view.getByText(/Which color/);
    fireEvent.click(says.getByRole("button", { name: "Close" }));
    expect(view.queryByRole("alert")).toBeNull();
    broken.clear();
    await search();
    view.getByRole("dialog");
  });
});
