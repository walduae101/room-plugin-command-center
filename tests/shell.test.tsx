// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { HeldAction } from "../src/shared/held-action";
import type { BoardSnapshot, DecisionCard, TaskItem } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeSeat, makeTask } from "./shell-fixture";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** Every Cloudroom window loads the plugin's code for itself, so each has its own store. */
async function openWindow() {
  vi.resetModules();
  const store = await import("../src/app/store");
  const module = await import("../app");
  return { store, module };
}

const meridian = makeProject("p_maj", "Meridian", { gmThreadId: "thr_gm_maj", ultimateGoal: "Open the lounge" });
const sable = makeProject("p_sir", "Sable", { gmThreadId: "thr_gm_sir", ultimateGoal: "Publish the book" });
const atlas = makeProject("p_ary", "Atlas", { ultimateGoal: "Sell the lamps" });

describe("the selection belongs to the window", () => {
  type Store = typeof import("../src/app/store");
  const shown = (store: Store) => {
    const { selectedProjectId, activeTab, gmChatScope, activeChatSeatId } = store.getUiState();
    return { selectedProjectId, activeTab, gmChatScope, activeChatSeatId };
  };

  async function twoWindows() {
    const a = (await openWindow()).store;
    const b = (await openWindow()).store;
    const next = boardFeed({ projects: [meridian, sable, atlas] });
    const live = (patch: Partial<BoardSnapshot>) => {
      const snapshot = next(patch);
      for (const store of [a, b]) store.applySnapshot(snapshot, { source: "realtime" });
    };
    return { a, b, live, next };
  }

  it("a choice in one window leaves the project, the page, the chat and the agent of the other alone", async () => {
    const { a, b, live } = await twoWindows();
    live({ focusedProjectId: "p_maj" });
    b.setSelectedProjectId("p_maj");
    b.setActiveTab("plan");
    b.setGmChatScope("p_maj");
    b.setActiveChatSeatId("seat_builder");
    const before = shown(b);

    a.setSelectedProjectId("p_sir");
    live({ focusedProjectId: "p_sir" });
    live({ focusedProjectId: "p_sir" });

    expect(shown(a).selectedProjectId).toBe("p_sir");
    expect(shown(b)).toEqual(before);
  });

  it("starts with the last choice, unless the owner was faster than the first data", async () => {
    const { a, b, live } = await twoWindows();
    b.setSelectedProjectId("p_ary");
    live({ focusedProjectId: "p_sir" });
    expect(shown(a).selectedProjectId).toBe("p_sir");
    expect(shown(b).selectedProjectId).toBe("p_ary");
  });

  it("an update in the middle of a click, or minutes later, never takes the choice back", async () => {
    vi.useFakeTimers();
    const { a, next } = await twoWindows();
    a.applySnapshot(next({ focusedProjectId: "p_maj" }), { source: "hydrate" });
    a.setSelectedProjectId("p_sir");
    // The server has not stored the choice yet, and other answers arrive first.
    a.applySnapshot(next({ focusedProjectId: "p_maj" }), { source: "realtime" });
    a.applySnapshot(next({ focusedProjectId: "p_maj" }), { source: "rpc" });
    expect(shown(a).selectedProjectId).toBe("p_sir");
    vi.advanceTimersByTime(60_000);
    a.applySnapshot(next({ focusedProjectId: "p_ary" }), { source: "realtime" });
    expect(shown(a).selectedProjectId).toBe("p_sir");
  });

  it("leaves a project that is gone, follows a merge, and says so", async () => {
    const { a, b, live } = await twoWindows();
    live({ focusedProjectId: null });
    a.setSelectedProjectId("p_maj");
    a.setGmChatScope("p_maj");
    a.setActiveChatSeatId("seat_builder");
    b.setSelectedProjectId("p_sir");

    live({
      projects: [{ ...meridian, hidden: true }, sable, atlas],
      focusedProjectId: "p_sir",
    });
    expect(shown(a)).toMatchObject({ selectedProjectId: null, gmChatScope: null, activeChatSeatId: null });
    expect(a.getUiState().leftProject).toEqual({ name: "Meridian", movedTo: null });
    expect(b.getUiState().leftProject).toBeNull();

    live({
      projects: [{ ...meridian, hidden: true }, atlas],
      mergedProjects: { p_sir: "p_ary" },
    });
    expect(shown(b).selectedProjectId).toBe("p_ary");
    expect(b.getUiState().leftProject).toEqual({ name: "Sable", movedTo: "Atlas" });

    b.setSelectedProjectId("p_ary");
    expect(b.getUiState().leftProject).toBeNull();
  });

  it("keeps the open GM chat on screen while another window works on another project", async () => {
    const { store, module } = await openWindow();
    const next = boardFeed({ projects: [meridian, sable], gmThreadId: "thr_exec", focusedProjectId: "p_maj" });
    store.applySnapshot(next());
    store.setSelectedProjectId("p_maj");
    const room = renderSlot({ component: module.GmChatFixedTab }, {}, {
      pluginId: "executive-center",
      rpc: { getBoardSnapshot: () => ({ snapshot: next() }) } as never,
    });
    const openTab = () => room.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    expect(openTab()).toContain("Meridian manager");

    await act(async () => store.applySnapshot(next({ focusedProjectId: "p_sir" }), { source: "realtime" }));
    expect(openTab()).toContain("Meridian manager");

    // The project leaves the board: the room changes, and says to whom the owner writes from now on.
    await act(async () =>
      store.applySnapshot(next({ projects: [sable], focusedProjectId: "p_sir" }), { source: "realtime" }),
    );
    expect(room.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    expect(room.getByText(/“?Meridian/).closest('[role="status"]')?.textContent).toContain(
      "“Meridian” is no longer on the board. This is now the chat with the Executive GM.",
    );
  });

  it("keeps the chat of an agent open when the agent leaves the team, and says so", async () => {
    const { store, module } = await openWindow();
    const builder = makeSeat("seat_ada", "Ada", { scope: "project", projectId: "p_maj" });
    const next = boardFeed({
      projects: [meridian],
      seats: [builder],
      seatThreads: [{ seatId: "seat_ada", projectId: "p_maj", threadId: "thr_ada", updatedAt: 1 }],
    });
    store.applySnapshot(next());
    store.setSelectedProjectId("p_maj");
    store.setActiveChatSeatId("seat_ada");
    const room = renderSlot({ component: module.GmChatFixedTab }, {}, { pluginId: "executive-center", rpc: {} as never });
    const chat = () => room.container.querySelector(".cc-fixed-chat [data-thread-id]")?.getAttribute("data-thread-id");
    expect(room.container.querySelector('[data-chat="agent"]')).toBeTruthy();
    expect(chat()).toBe("thr_ada");

    await act(async () =>
      store.applySnapshot(next({ seats: [{ ...builder, lifecycleStatus: "retired" }] }), { source: "realtime" }),
    );
    expect(room.container.querySelector('[data-chat="agent"]')).toBeTruthy();
    expect(chat()).toBe("thr_ada");
    expect(room.container.textContent).toContain("Ada has left the team.");
  });

  it("remembers the choice for the next window without waiting for it or showing an older board", async () => {
    const { store, module } = await openWindow();
    const next = boardFeed({ projects: [meridian, sable] });
    const remembered: unknown[] = [];
    const app = await loadPluginApp(async () => module);
    store.applySnapshot(next());
    const panel = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: next() }),
        getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
        focusGmProject: (input: unknown) => {
          remembered.push(input);
          return new Promise(() => undefined);
        },
      } as never,
    });
    const row = within(panel.getByRole("region", { name: "Your projects" })).getByRole("button", { name: /Sable/ });
    await act(async () => row.click());
    expect(store.getUiState().selectedProjectId).toBe("p_sir");
    expect(panel.getByRole("heading", { name: "Sable", level: 1 })).toBeTruthy();
    expect(remembered).toEqual([{ projectId: "p_sir" }]);
  });
});

describe("nothing false while the board is on its way", () => {
  /** What must not be on screen before the server has answered. */
  const invented = /\d|welcome|start |no projects|all projects|idle|what shall we build|not working|nothing waits/i;
  const places = ["page", "chat", "details"] as const;

  async function render(place: (typeof places)[number], getBoardSnapshot: () => unknown) {
    const { store, module } = await openWindow();
    const app = await loadPluginApp(async () => module);
    const panel = app.navPanels[0]!;
    const fixed = (panel as unknown as { fixedTabs: Array<{ id: string }> }).fixedTabs;
    const slot =
      place === "page" ? panel : fixed.find((t) => t.id === (place === "chat" ? "gm-chat" : "agent-inspector"))!;
    const view = renderSlot(slot as never, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot,
        getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      } as never,
    });
    const loads = () => view.inspection.rpcCalls.filter((c) => c.method === "getBoardSnapshot").length;
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    return { store, view, loads, pass, text: () => view.container.textContent ?? "" };
  }

  it.each(places)("%s: a quiet shape first, then one line when it takes longer than usual", async (place) => {
    vi.useFakeTimers();
    const { pass, text, view } = await render(place, () => new Promise(() => undefined));
    await pass(5_000);
    expect(text()).not.toMatch(invented);
    expect(view.container.querySelectorAll("button")).toHaveLength(0);
    expect(text()).not.toContain("longer than usual");
    await pass(6_000);
    expect(text()).toContain("This is taking longer than usual.");
    expect(text()).not.toMatch(invented);
  });

  it.each(places)("%s: says that Cloudroom does not answer and tries again with growing pauses", async (place) => {
    vi.useFakeTimers();
    const next = boardFeed({ projects: [meridian] });
    let down = true;
    const { pass, text, view, loads } = await render(place, () => {
      if (down) throw new Error("fetch failed");
      return { snapshot: next() };
    });
    await pass(0);
    expect(text()).toContain("Cloudroom does not answer.");
    expect(text()).not.toMatch(invented);
    expect(text()).not.toContain("fetch failed");
    expect(loads()).toBe(1);
    await pass(2_000);
    expect(loads()).toBe(2);
    await pass(3_000);
    expect(loads()).toBe(2);
    await pass(1_000);
    expect(loads()).toBe(3);

    down = false;
    const again = view.getByRole("button", { name: "Try again" });
    again.focus();
    await act(async () => again.click());
    await pass(0);
    expect(text()).not.toContain("does not answer");
    // The button is gone. The keyboard goes on at the heading of the page.
    if (place === "page") expect(document.activeElement).toBe(view.container.querySelector("h1"));
    const loaded = loads();
    await pass(60_000);
    expect(loads()).toBe(loaded);
  });

  it("welcomes the owner only when the server has answered that there is no project", async () => {
    const next = boardFeed({ projects: [] });
    const { view } = await render("page", () => ({ snapshot: next() }));
    expect(await view.findByRole("heading", { name: "What shall we build?" })).toBeTruthy();
    expect(view.getByRole("button", { name: "New project" })).toBeTruthy();
  });

  it("keeps the data on screen with the time of the last update, and catches up after a lost connection", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 28, 8, 41));
    const next = boardFeed({ projects: [meridian] });
    let down = false;
    const { pass, text, view, loads } = await render("page", () => {
      if (down) throw new Error("fetch failed");
      return { snapshot: next() };
    });
    await pass(0);
    expect(loads()).toBe(1);
    down = true;
    await act(async () => view.setRealtimeConnectionState("reconnecting"));
    await pass(3_000);
    expect(text()).not.toContain("does not answer");
    await pass(3_000);
    expect(text()).toContain("Cloudroom does not answer. Last update 08:41 AM.");
    expect(text()).toContain("Meridian");

    await act(async () => view.setRealtimeConnectionState("connected"));
    await pass(0);
    expect(loads()).toBe(2);
    expect(text()).toContain("Last update 08:41 AM.");
    down = false;
    await pass(2_000);
    expect(loads()).toBe(3);
    expect(text()).not.toContain("does not answer");
  });

  it("opens in the language of the last visit", async () => {
    const stored = new Map([["cc_locale", "ar"]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
    try {
      const { store } = await openWindow();
      expect(store.getUiState().locale).toBe("ar");
      store.applySnapshot(boardFeed()());
      expect(stored.get("cc_locale")).toBe("en");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the panel shows the thing that was clicked", () => {
  const ada = makeSeat("seat_ada", "Ada", { createdAt: 1 });
  const ben = makeSeat("seat_ben", "Ben", { createdAt: 2 });
  const adasTask = makeTask("t_ada", "p_maj", "Write the chapter", { assignedSeatId: "seat_ada" });
  const bensTask = makeTask("t_ben", "p_maj", "Check the chapter", { assignedSeatId: "seat_ben" });
  const board = boardFeed({ projects: [meridian], seats: [ada, ben], focusedProjectId: "p_maj" });
  type Target = { taskId: string | null; seatId: string | null };

  async function openPanel(target: Target, options: { tasks?: TaskItem[] } = {}) {
    const { store, module } = await openWindow();
    const app = await loadPluginApp(async () => module);
    const tasks = options.tasks ?? [];
    store.applySnapshot(board({ tasks }));
    const tab = (app.navPanels[0] as unknown as { fixedTabs: Array<{ id: string }> }).fixedTabs.find(
      (t) => t.id === "agent-inspector",
    )!;
    const view = renderSlot(tab as never, {} as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: board({ tasks }) }),
        getTaskEvidenceDetails: () => ({ evidence: [] }),
      } as never,
      experimental_fixedTabTarget: { panelId: "executive-center", tabId: "agent-inspector", target },
    });
    return { view, says: () => view.container.textContent ?? "" };
  }

  it("a task shows the agent that works on it, not the one that was opened before", async () => {
    const { store, module } = await openWindow();
    const app = await loadPluginApp(async () => module);
    const tasks = [adasTask, bensTask];
    store.applySnapshot(board({ tasks }));
    store.setInspectedTarget({ taskId: null, seatId: "seat_ada" });
    store.setActiveTab("plan");
    const page = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: board({ tasks }) }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      } as never,
      experimental_openFixedTab: () => true,
    });
    await act(async () => page.getByRole("button", { name: /Check the chapter/ }).click());
    const target = page.inspection.experimental_fixedTabOpenCalls.at(-1)?.target as Target;
    expect(target).toEqual({ taskId: "t_ben", seatId: null });
    page.lifecycle.unmount();

    const { view, says } = await openPanel(target, { tasks });
    expect(view.getByRole("heading", { level: 2 }).textContent).toBe("Check the chapter");
    await act(async () => view.getByRole("button", { name: "Technical details" }).click());
    expect(says()).toContain("Agent: Ben");
    expect(says()).not.toContain("Ada");
    // His chat is one press away.
    await act(async () => view.getByRole("button", { name: "More options" }).click());
    await act(async () => view.getByRole("button", { name: /^Talk to .Ben.$/ }).click());
    expect(view.inspection.experimental_fixedTabOpenCalls.at(-1)).toMatchObject({ tabId: "gm-chat" });
  });

  it("an agent that an earlier version opened here leads to the page, not to work that nobody chose", async () => {
    const { view, says } = await openPanel({ taskId: null, seatId: "seat_ben" }, { tasks: [adasTask, bensTask] });
    expect(says()).toContain("Choose a task on your page to see its details here.");
    expect(says()).not.toMatch(/chapter|Ben|Ada/);
    expect(view.getAllByRole("button").map((b) => b.textContent)).toEqual(["Open my page"]);
    await act(async () => view.getByRole("button", { name: "Open my page" }).click());
    expect(view.navigateCalls).toEqual([expect.objectContaining({ method: "toPluginPanel" })]);
  });

  it("says that a task is gone, with one way on, instead of offering another", async () => {
    const { view, says } = await openPanel({ taskId: "t_old", seatId: null }, { tasks: [adasTask] });
    expect(says()).toContain("This work is no longer on the board.");
    expect(says()).not.toContain("chapter");
    expect(view.getAllByRole("button").map((b) => b.textContent)).toEqual(["Open my page"]);
  });
});

describe("the frame leads to what it names", () => {
  const question = (id: string, prompt: string, patch: Partial<DecisionCard> = {}): DecisionCard => ({
    id,
    projectId: null,
    taskId: null,
    prompt,
    choices: ["Yes", "No"],
    recommendedChoices: [],
    recommendation: "",
    selectionMode: "single",
    allowManual: true,
    category: "approval",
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

  async function openPage(base: Partial<BoardSnapshot>, rpc: Record<string, unknown> = {}) {
    const { store, module } = await openWindow();
    const { pushAwarenessEvent } = await import("../src/app/notifications-store");
    const app = await loadPluginApp(async () => module);
    const next = boardFeed(base);
    store.applySnapshot(next());
    const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: next() }),
        focusGmProject: () => ({ snapshot: next() }),
        getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
        ...rpc,
      } as never,
      experimental_openFixedTab: () => true,
    });
    return {
      app,
      next,
      view,
      page: () => view.container.querySelector("h1")?.textContent,
      press: (name: string | RegExp) => act(async () => view.getByRole("button", { name }).click()),
      live: (patch: Partial<BoardSnapshot>) =>
        act(async () => store.applySnapshot(next(patch), { source: "realtime" })),
      notice: (event: Parameters<typeof pushAwarenessEvent>[0]) => act(async () => void pushAwarenessEvent(event)),
    };
  }

  it.each([
    ["en", "Settings", /^Your list/, "Your list", /^The settings of each project/, "Settings of Meridian", "Back to the settings", "Back to the home page"],
    ["ar", "الإعدادات", /^قائمتك/, "قائمتك", /^إعدادات كل مشروع/, "إعدادات Meridian", "رجوع إلى الإعدادات", "رجوع إلى الرئيسية"],
  ] as const)("one way back leads one step back through the settings, to the line he came from (%s)", async (locale, settings, list, hisList, projects, ofMeridian, back, home) => {
    const { view, page, press } = await openPage({ projects: [meridian], locale });
    const backs = () => within(view.container.querySelector("header")!).getAllByRole("button").map((b) => b.getAttribute("aria-label")).filter((name) => /^(Back|رجوع)/.test(name ?? ""));
    await press(settings);
    expect([page(), ...backs()]).toEqual([settings, home]);

    await press(list);
    expect([page(), ...backs()]).toEqual([hisList, back]);
    expect(view.getAllByRole("button", { name: /^(Back|رجوع)/ })).toHaveLength(1);
    await press(back);
    expect([page(), ...backs()]).toEqual([settings, home]);
    expect(document.activeElement?.textContent).toMatch(list);

    await press(projects);
    await press("Meridian");
    expect([page(), ...backs()]).toEqual([ofMeridian, back]);
    await press(back);
    expect([page(), ...backs()]).toEqual([settings, home]);
    expect(document.activeElement?.textContent).toMatch(projects);
    await press(home);
    expect(backs()).toEqual([]);
  });

  it("the gesture of the phone leads from the settings of a project to the same line as the arrow does", async () => {
    const { app, view, page, press } = await openPage({ projects: [meridian], locale: "en" });
    const Panel = app.navPanels[0]!.component;
    /** What Cloudroom does with a new address, whether the board or the gesture asked for it. */
    const arriveAt = (subPath: string) =>
      act(async () => {
        view.rerender(<Panel subPath={subPath} />);
        await new Promise((done) => setTimeout(done, 20));
      });
    await press("Settings");
    await arriveAt("settings");
    await press(/^The settings of each project/);
    await press("Meridian");
    await arriveAt("project/p_maj/settings");
    expect(page()).toBe("Settings of Meridian");
    await arriveAt("settings");
    expect(page()).toBe("Settings");
    expect(view.getByRole("button", { name: /^The settings of each project/ }).getAttribute("aria-expanded")).toBe("true");
    expect(view.getByRole("button", { name: "Meridian" })).toBeTruthy();
  });

  it("the gesture closes the search of the models and leaves him at his list", async () => {
    const { app, view, page, press } = await openPage({ projects: [meridian], locale: "en" });
    const Panel = app.navPanels[0]!.component;
    const arriveAt = (subPath: string) =>
      act(async () => {
        view.rerender(<Panel subPath={subPath} />);
        await new Promise((done) => setTimeout(done, 20));
      });
    const asked = () => {
      const last = view.navigateCalls.at(-1);
      return (last?.method === "toPluginPanel" && last.options?.subPath) || "";
    };
    await press("Settings");
    await arriveAt(asked());
    await press(/^Your list/);
    await arriveAt(asked());
    const list = asked();
    const name = page();
    await act(async () => void fireEvent.focus(view.getByRole("searchbox", { name: "Add a model" })));
    expect(view.getByRole("region", { name: "Models you can add" })).toBeTruthy();
    await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    expect(asked()).toBe(`${list}/~1`);
    await arriveAt(asked());
    await arriveAt(list);
    expect(view.queryByRole("region", { name: "Models you can add" })).toBeNull();
    expect(page()).toBe(name);
  });

  it("brings a setting he looks for into sight, however far down the settings he was, and leaves the page alone when he comes back", async () => {
    const moved: Element[] = [];
    const before = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      if (this.closest("[data-setting]")) moved.push(this);
    };
    try {
      const { view, press } = await openPage({ projects: [meridian], locale: "en" });
      const settings = () => view.getByRole("main", { name: "Settings" });
      const lookFor = async (word: string) => {
        await act(async () => void fireEvent.keyDown(document.body, { key: "k", ctrlKey: true }));
        fireEvent.change(view.getByRole("combobox", { name: "Search everything" }), { target: { value: word } });
        await act(async () => void fireEvent.keyDown(view.getByRole("combobox", { name: "Search everything" }), { key: "Enter" }));
      };
      await press("Settings");
      settings().scrollTop = 600;
      await lookFor("language");
      // Nothing takes the page back to where it was.
      expect(settings().scrollTop).toBe(0);
      expect(document.activeElement).toBe(view.getByRole("combobox", { name: "Language" }));
      expect(moved.splice(0)).toEqual([document.activeElement]);
      // What opens under a line can be taller than the screen, so the line itself comes into sight.
      await lookFor("models for each agent");
      expect(document.activeElement).toBe(view.getByRole("button", { name: /^Models for each agent/ }));
      expect(moved.splice(0)).toEqual([document.activeElement]);

      settings().scrollTop = 800;
      await press(/^Your list/);
      await press("Back to the settings");
      expect(settings().scrollTop).toBe(800);
      expect(moved).toEqual([]);
      expect(document.activeElement?.textContent).toMatch(/^Your list/);
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });

  it.each([
    {
      locale: "en",
      status: /^Nothing waits for you\. Your team is not working right now/,
      gone: "“Sable” is no longer on the board. You now see all projects.",
      merged: "“Sable” was merged into “Atlas”. You now see “Atlas”.",
      mergedElsewhere: "“Sable” was merged into “Atlas”. You now see all projects.",
    },
    {
      locale: "ar",
      status: /^لا شيء ينتظرك\. لا يعمل فريقك الآن/,
      gone: "المشروع «Sable» لم يعد على اللوحة. تظهر الآن كل المشاريع.",
      merged: "المشروع «Sable» دُمج في «Atlas». يظهر الآن مشروع «Atlas».",
      mergedElsewhere: "المشروع «Sable» دُمج في «Atlas». تظهر الآن كل المشاريع.",
    },
  ] as const)("closes the page of a project that is gone and says what is on screen now ($locale)", async (words) => {
    const base = { projects: [meridian, sable, atlas], locale: words.locale };
    const intoAtlas = { projects: [meridian, atlas], mergedProjects: { p_sir: "p_ary" } };
    const text = () => (view.container.textContent ?? "").replace(/\s+/g, " ");

    let { view, page, press, live } = await openPage(base);
    await press(/Sable/);
    expect(page()).toBe("Sable");
    await live({ projects: [meridian, { ...sable, hidden: true }, atlas] });
    expect(page()).toMatch(words.status);
    expect(text()).toContain(words.gone);
    cleanup();

    ({ view, page, press, live } = await openPage(base));
    await press(/Sable/);
    await live(intoAtlas);
    expect(page()).toBe("Atlas");
    expect(text()).toContain(words.merged);
    cleanup();

    // The project was open in the last window. This one still shows the first page.
    ({ view, page, press, live } = await openPage({ ...base, focusedProjectId: "p_sir" }));
    await live(intoAtlas);
    expect(page()).toMatch(words.status);
    expect(text()).toContain(words.mergedElsewhere);
  });

  it.each([
    { locale: "en", row: "Finished work is not in the project yet", part: "Finished, but not in the project yet" },
    { locale: "ar", row: "عمل مكتمل لم يصل إلى المشروع بعد", part: "أُنجز ولم يدخل المشروع بعد" },
  ] as const)("leads to finished work that did not get into its project ($locale)", async (words) => {
    const done = (id: string, title: string, patch: Partial<TaskItem>) =>
      makeTask(id, "p_maj", title, { stage: "done", progressPct: 100, ...patch });
    const { view, press } = await openPage({
      locale: words.locale,
      projects: [meridian],
      tasks: [done("t_menu", "Draw the menu", { mergeStatus: "merged" }), done("t_page", "Draw the page", { mergeStatus: "conflict" })],
    });
    expect(view.container.querySelector("[data-project-id='p_maj'] .cc-project-row-now")!.textContent).toBe(words.row);

    await press(/^Meridian/);
    const stuck = within(view.getByRole("region", { name: words.part })).getAllByRole("button");
    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.textContent).toContain("Draw the page");
    await act(async () => stuck[0]!.click());
    expect(view.inspection.experimental_fixedTabOpenCalls.at(-1)).toMatchObject({
      tabId: "agent-inspector",
      target: { taskId: "t_page", seatId: null },
    });
  });

  it.each([
    { locale: "en", short: "For you: 3", page: "3 things wait for you.", open: "Open the board" },
    { locale: "ar", short: "ينتظرك: 3", page: "3 أمور تنتظرك.", open: "افتح اللوحة" },
  ] as const)("the badge in every chat counts what the first page counts ($locale)", async (words) => {
    const { app, page } = await openPage({
      locale: words.locale,
      projects: [meridian, atlas, { ...sable, hidden: true }],
      tasks: [
        makeTask("t_book", "p_maj", "Write the book", { stage: "review" }),
        makeTask("t_shots", "p_maj", "Upload the pictures", { stage: "backlog", ownerKind: "human" }),
        makeTask("t_page", "p_maj", "Draw the page", { stage: "doing" }),
        // Of a project that he has hidden. The first page asks nothing about it either.
        makeTask("t_lamp", "p_sir", "Draw the lamp", { stage: "review" }),
      ],
      decisions: [question("d_all", "Which language comes first?")],
    });
    expect(page()).toContain(words.page);

    const badge = renderSlot(app.threadHeaderActions[0]! as never, {} as never, {} as never);
    const button = badge.getByRole("button", { name: `Executive Center: ${words.page}` });
    expect(button.textContent).toBe(words.short);
    await act(async () => button.click());
    const opened = within(badge.getByRole("dialog"));
    expect(opened.getByRole("button", { name: words.open })).toBeTruthy();
    expect(opened.getByText(words.page)).toBeTruthy();
  });

  it("a notice leads to its own card every time, and news without a question to the project or the settings", async () => {
    const { view, page, press, notice } = await openPage({
      projects: [meridian],
      tasks: [makeTask("t_book", "p_maj", "Write the book", { stage: "review" })],
      decisions: [question("d_all", "Which language comes first?"), question("d_maj", "Open on Friday?", { projectId: "p_maj" })],
    });
    const card = () => view.getByRole("region", { name: "Needs you" });
    const shown = () => within(card()).getByRole("heading").textContent;
    expect(shown()).toBe("Which language comes first?");

    const ready = { kind: "approval", projectId: "p_maj", taskId: "t_book", title: "Write the book", key: "review_t_book" };
    const open = /^Open:/;
    await press("Settings");
    await notice({ ...ready, createdAt: 1 });
    await press(open);
    expect(shown()).toBe("Write the book");
    expect(document.activeElement).toBe(card());

    // He looked at something else meanwhile.
    await press("Previous");
    expect(shown()).not.toBe("Write the book");
    await press("Settings");
    await notice({ ...ready, createdAt: 60_000 });
    await press(open);
    expect(shown()).toBe("Write the book");

    // He comes back to the matter he left.
    await press("Settings");
    await press("Back to the home page");
    expect(shown()).toBe("Write the book");

    await press("Settings");
    await notice({ kind: "approval", projectId: "p_maj", title: "Open on Friday?", key: "decision_d_maj" });
    await press(open);
    expect(shown()).toBe("Open on Friday?");

    await notice({ kind: "harness", title: "No model can run now" });
    await press(open);
    expect(page()).toBe("Settings");
    await notice({ kind: "escalation", projectId: "p_maj", title: "Daily budget cap reached" });
    await press(open);
    expect(page()).toBe("Meridian");
  });

  it("a notice about work with an open question leads to the one it is about", async () => {
    const { view, press, notice } = await openPage({
      projects: [meridian],
      tasks: [makeTask("t_book", "p_maj", "Write the book", { stage: "review" })],
      decisions: [question("d_cover", "Which cover?", { projectId: "p_maj", taskId: "t_book" })],
    });
    const shown = () => within(view.getByRole("region", { name: "Needs you" })).getByRole("heading").textContent;
    expect(shown()).toBe("Which cover?");
    for (const [title, key] of [["Write the book", "review_t_book"], ["Which cover?", "decision_d_cover"]] as const) {
      await press("Settings");
      await notice({ kind: "approval", projectId: "p_maj", taskId: "t_book", title, key });
      await press(/^Open:/);
      expect(shown()).toBe(title);
    }
  });

  describe("what he has just pressed", () => {
    const pressed = (key: string, kind: HeldAction["kind"], label: string): HeldAction => ({
      key, kind, state: "held", projectId: "p_maj", label, error: null, createdAt: Date.now(),
    });
    const book = makeTask("t_book", "p_maj", "Write the book", { stage: "review" });
    const page = makeTask("t_page", "p_maj", "Draw the page", { stage: "backlog" });

    /** The board while `act` is held, and after he took it back. */
    async function holding(act: HeldAction, base: Partial<BoardSnapshot>, back: Partial<BoardSnapshot> = {}) {
      const opened = await openPage({ projects: [meridian], ...base, heldActions: [act] }, {
        undoOwnerAction: () => ({ undone: true, snapshot: opened.next({ heldActions: [], ...back }) }),
      });
      const strip = () => opened.view.container.querySelector(".cc-held-row");
      return { ...opened, strip };
    }

    it("stands directly over the writing box, and under every other page", async () => {
      const { view, press, strip } = await holding(pressed("review_t_book", "approve", "Write the book"), { tasks: [book] });
      const places = () => [...view.container.querySelectorAll(".cc-shell > *, .cc-foot > *")].map((el) => el.classList[0]);
      expect(strip()!.textContent).toContain("Approved: Write the book");
      expect(places().slice(-3)).toEqual(["cc-foot", "cc-held", "cc-ask"]);
      await press("Settings");
      expect(strip()!.textContent).toContain("Approved: Write the book");
      // The second line is for a setting he has just changed. It is empty now.
      expect(places().slice(-4)).toEqual(["cc-home", "cc-foot", "cc-held", "cc-held"]);
      expect(view.container.querySelectorAll(".cc-held-row")).toHaveLength(1);
    });

    it("leaves the first page while it is held, and stands on the page where he takes it back: the one of its project too", async () => {
      const first = question("d_all", "Which language comes first?");
      const { view, press, page, strip } = await holding(
        pressed("review_t_book", "approve", "Write the book"),
        { tasks: [book], decisions: [first] },
      );
      const title = () => within(view.getByRole("region", { name: "Needs you" })).getByRole("heading").textContent;
      expect(title()).toBe("Which language comes first?");
      expect(page()).toContain("1 thing waits for you");
      await press(/^Meridian/);
      await press("Undo");
      expect(page()).toBe("Meridian");
      expect(title()).toBe("Write the book");
      expect(document.activeElement).toBe(view.getByRole("region", { name: "Needs you" }));
      expect(strip()).toBeNull();
    });

    it("leads to the first page from the page of another project", async () => {
      const { view, press, page } = await holding(pressed("review_t_book", "approve", "Write the book"), { projects: [meridian, sable], tasks: [book] });
      await press(/^Sable/);
      await press("Undo");
      expect(page()).toContain("1 thing waits for you");
      expect(within(view.getByRole("region", { name: "Needs you" })).getByRole("heading").textContent).toBe("Write the book");
    });

    it("a step he took back leads to the card of its work", async () => {
      const steps = (["one", "two"] as const).map((id, orderIndex) => ({
        id: `s_${id}`, taskId: "t_shots", title: `Step ${id}`, status: "todo" as const, ownerKind: "human" as const,
        orderIndex, humanOnlyReason: null, humanOnlyJustification: "", createdAt: 1, updatedAt: 1,
      }));
      const { view, press } = await holding(pressed("step_s_one", "step_done", "Step one"), {
        tasks: [makeTask("t_shots", "p_maj", "Upload the pictures", { stage: "backlog" }), book],
        subtasks: steps as never,
      });
      await press("Settings");
      await press("Undo");
      const card = view.getByRole("region", { name: "Needs you" });
      expect(within(card).getByRole("heading").textContent).toBe("Upload the pictures");
    });

    it("work he deleted comes back where he is, without a card that nobody asks about", async () => {
      const { page: heading, press } = await holding(pressed("task_t_page", "delete_task", "Draw the page"), { tasks: [page] });
      await press(/^Meridian/);
      await press("Undo");
      expect(heading()).toBe("Meridian");
    });

    it("a new project he took back opens its window again", async () => {
      const { view, press } = await holding(pressed("project_1", "new_project", "Perfume shop"), {});
      expect(view.queryByRole("dialog")).toBeNull();
      await press("Undo");
      expect(view.getByRole("dialog")).toBeTruthy();
    });
  });

  describe("the keyboard is never lost", () => {
    const first = question("d_all", "Which language comes first?");
    const soon = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));

    it("goes on at the heading when the button he used leaves with its card or its page", async () => {
      const { view, live } = await openPage({ projects: [meridian], decisions: [first] });
      const at = () => (document.activeElement === view.container.querySelector("h1") ? document.activeElement!.textContent : null);
      const use = async (name: string | RegExp) => {
        const button = view.getByRole("button", { name });
        button.focus();
        await act(async () => button.click());
        await soon();
      };
      view.getByRole("button", { name: /^Yes/ }).focus();
      await live({ decisions: [] });
      await soon();
      expect(at()).toContain("Nothing waits for you.");
      await use("Settings");
      expect(at()).toBe("Settings");
      await use("Back to the home page");
      expect(at()).toContain("Nothing waits for you.");
      await use(/^Meridian/);
      expect(at()).toBe("Meridian");
    });

    it("goes back to a button that was only locked while it worked", async () => {
      let fail!: (reason: Error) => void;
      const overnightMission = { active: false, startedAt: 1, projectIds: [], warnings: ["No model was ready when the night began."] } as never;
      const { view } = await openPage({ projects: [meridian], overnightMission }, {
        markOvernightRead: () => new Promise((_, no) => (fail = no)),
      });
      const gotIt = view.getByRole("button", { name: "Got it" });
      gotIt.focus();
      await act(async () => gotIt.click());
      expect(gotIt.matches(":disabled")).toBe(true);
      // Browsers take the focus from a locked button, jsdom does not.
      gotIt.blur();
      await soon();
      await act(async () => fail(new Error("fetch failed")));
      await soon();
      expect(document.activeElement).toBe(gotIt);
    });

    it("stays away when he has left the button himself", async () => {
      const { view, live } = await openPage({ projects: [meridian], decisions: [first] });
      const yes = view.getByRole("button", { name: /^Yes/ });
      yes.focus();
      yes.blur();
      fireEvent.pointerUp(document.body);
      await live({ decisions: [] });
      await soon();
      expect(document.activeElement).toBe(document.body);
    });
  });

  it("what he put off comes back at its time, also when nothing else happens, and its notice does not cover it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const until = Date.now() + 2 * 60 * 60_000 + 20_000;
    const { view, page, notice } = await openPage({
      projects: [meridian],
      decisions: [question("d_all", "Which language comes first?")],
      postponed: [{ key: "decision_d_all", since: Date.now(), until }],
    });
    const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
    await pass(until - Date.now() - 1_000);
    expect(page()).toContain("Nothing waits for you.");
    await pass(1_000);
    expect(page()).toContain("1 thing waits for you.");
    await notice({ kind: "approval", title: "Which language comes first?", key: "decision_d_all" });
    await pass(5_000);
    expect(view.queryByRole("button", { name: /^Open:/ })).toBeNull();
  });
});
