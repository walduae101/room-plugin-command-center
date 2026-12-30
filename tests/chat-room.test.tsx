// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { GmChatFixedTab } from "../app";
import { questionsNow } from "../src/app/chat-suggestions";
import {
  applySnapshot,
  resetUiStateForTest,
  setActiveChatSeatId,
  setGmAutoStartProjectId,
  setGmChatScope,
  setSelectedProjectId,
} from "../src/app/store";
import { keptState } from "../src/app/ui";
import type { AgentMessageItem, BoardSnapshot } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeSeat, makeTask } from "./shell-fixture";

vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetUiStateForTest();
  keptState.clear();
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));

const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes to runners.", gmThreadId: "thr_shop" });
const blog = makeProject("p_blog", "Blog", { ultimateGoal: "Write", gmThreadId: null });
const manager = makeSeat("seat_gm", "Project GM", { role: "Project GM", isGm: true });
const builder = makeSeat("seat_builder", "Builder");
const builder2 = makeSeat("seat_builder_2", "Builder", { scope: "project", projectId: "p_shop" });
const ada = makeSeat("seat_ada", "Ada", { role: "UI/UX Designer", scope: "project", projectId: "p_shop", createdAt: 2 });
const adasChat = { seatId: "seat_ada", projectId: "p_shop", threadId: "thr_ada", updatedAt: 1 };
const note = (id: string, body: string, patch: Partial<AgentMessageItem> = {}): AgentMessageItem =>
  ({ id, projectId: "p_shop", fromSeatId: "seat_builder", fromName: "Builder", toSeatId: "seat_gm", kind: "direct", body, createdAt: 1, ...patch }) as AgentMessageItem;

type Rpc = Record<string, (input: never) => unknown>;

/** The side tab as Cloudroom opens it. Opened by the owner: at the Executive GM, or at a project. */
async function openChat(scope: "executive" | "p_shop" | "p_blog", base: Partial<BoardSnapshot> = {}, rpc: Rpc = {}, sideBar: object[] = []) {
  const next = boardFeed({ projects: [shop, blog], seats: [manager, builder, builder2, ada], seatThreads: [adasChat], gmThreadId: "thr_exec", ...base });
  const changes: Partial<BoardSnapshot> = {};
  const board = (change: Partial<BoardSnapshot> = {}) => next(Object.assign(changes, change));
  const opened: unknown[] = [];
  applySnapshot(board(), { source: "rpc" });
  setSelectedProjectId(scope === "executive" ? null : scope);
  setGmChatScope(scope);
  const view = renderSlot({ component: GmChatFixedTab }, {}, {
    pluginId: "executive-center",
    sidebarThreads: { threads: sideBar } as never,
    experimental_openFixedTab: (tab: unknown) => (opened.push(tab), true),
    rpc: {
      getBoardSnapshot: () => ({ snapshot: board() }),
      ...Object.fromEntries(Object.entries(rpc).map(([name, fn]) => [name, (input: never) => fn({ ...(input as object), board } as never)])),
    } as never,
  });
  await settle();
  const all = within(view.container.ownerDocument.body);
  return {
    view,
    all,
    opened,
    chat: () => view.container.querySelector(".cc-fixed-chat [data-thread-id]")?.getAttribute("data-thread-id") ?? null,
    tabs: () => within(view.container).queryAllByRole("tab"),
    openTab: () => within(view.container).getByRole("tab", { selected: true }).textContent,
    suggestions: () => [...view.container.querySelectorAll(".cc-chat-question")].map((b) => b.textContent),
    live: (change: Partial<BoardSnapshot>) => act(async () => applySnapshot(board(change), { source: "realtime" })),
    press: async (name: string | RegExp, role = "button") => {
      fireEvent.click(all.getByRole(role, { name }));
      await settle();
    },
    menu: async () => {
      fireEvent.click(all.getByRole("button", { name: "Chat options" }));
      await settle();
      return [...document.querySelectorAll(".cc-menu-row")].map((row) => row.textContent);
    },
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
  };
}

describe("the chat with the Executive GM", () => {
  const work = [makeTask("t1", "p_shop", "Build the page", { stage: "done" }), makeTask("t2", "p_shop", "Write the text", { stage: "review", assignedSeatId: "seat_builder" })];

  it("is his own room: a golden frame, one name, no agents, no numbers", async () => {
    const { view, chat, tabs } = await openChat("executive", { tasks: work });
    expect(view.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    expect(within(view.container).getByRole("heading").textContent).toContain("Executive GM");
    expect(chat()).toBe("thr_exec");
    expect(tabs()).toEqual([]);
    const head = view.container.querySelector(".cc-chat-head")!;
    expect(head.textContent).not.toMatch(/\d/);
    expect(head.querySelectorAll("button")).toHaveLength(1);
  });

  it("says when he is answering", async () => {
    const { view } = await openChat("executive", {}, {}, [{ id: "thr_exec", status: "active", isArchived: false }]);
    expect(within(view.container).getByRole("heading").textContent).toContain("Working");
  });

  it("offers up to 3 questions about what stands on the board now, and a press sends exactly the words he sees", async () => {
    const { suggestions, press, calls } = await openChat("executive", { tasks: work }, { sendExecutiveGmFollowUp: ({ board }: { board: () => BoardSnapshot }) => ({ ok: true, snapshot: board() }) });
    const [first, ...rest] = suggestions();
    expect([first, ...rest]).toEqual([
      "Explain what waits for my decision, and what you advise",
      "What does Shop still need to be complete?",
      "What did the team finish today?",
    ]);
    await press("What does Shop still need to be complete?");
    expect(calls("sendExecutiveGmFollowUp")).toEqual([{ prompt: "What does Shop still need to be complete?", includeLivePulse: false }]);
    // Asked is asked: it does not stand there a second time.
    expect(suggestions()).toEqual([first, rest[1]]);
  });

  it("keeps a question that did not arrive, and says so", async () => {
    const said = vi.spyOn(toast, "error");
    const { suggestions, press } = await openChat("executive", { tasks: work }, { sendExecutiveGmFollowUp: () => Promise.reject(new Error("offline")) });
    await press("What did the team finish today?");
    expect(said).toHaveBeenCalledTimes(1);
    expect(suggestions()).toContain("What did the team finish today?");
  });

  it("shows no question when there is nothing to ask about", async () => {
    const { view } = await openChat("executive", { projects: [shop], tasks: [] });
    expect(view.container.querySelector(".cc-chat-next")).toBeNull();
  });

  it("leads to what the managers discuss with him", async () => {
    const { view, menu, press } = await openChat("executive", { executiveOpsThreadId: "thr_ops" });
    expect(await menu()).toEqual(["Open it in Cloudroom", "What the project managers discuss with him", "Start a new chat"]);
    await press("What the project managers discuss with him");
    expect(view.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_ops", options: { split: true } }]);
  });
});

describe("the chats of a project", () => {
  it("have the manager first and every agent of the team in one row, each with an own name", async () => {
    const { view, tabs, openTab, chat, suggestions } = await openChat("p_shop");
    expect(tabs().map((t) => t.querySelector("bdi")!.textContent)).toEqual(["Shop manager", "Builder 1", "Builder 2", "Ada"]);
    expect(openTab()).toContain("Shop manager");
    expect(chat()).toBe("thr_shop");
    expect(view.container.querySelector(".cc-gm-exec-frame")).toBeNull();
    expect(suggestions()).toEqual([]);
    expect(within(view.container).getByRole("heading").textContent).toBe("Chat with Shop manager");
    expect(view.container.querySelector("select")).toBeNull();
    expect(view.container.querySelector("button button")).toBeNull();
  });

  it("stay in their places while they are open: who begins to work does not slide under his finger", async () => {
    const { tabs, live } = await openChat("p_shop");
    const names = () => tabs().map((t) => t.querySelector("bdi")!.textContent);
    const before = names();
    await live({ tasks: [makeTask("t1", "p_shop", "Build the page", { assignedSeatId: "seat_ada" })] });
    expect(names()).toEqual(before);
    expect(tabs().at(-1)!.textContent).toBe("AdaWorking");
  });

  it("speak Arabic with Western digits", async () => {
    const { view, tabs } = await openChat("p_shop", { locale: "ar" });
    expect(tabs().map((t) => t.querySelector("bdi")!.textContent)).toEqual(["مدير Shop", "المنفّذ 1", "المنفّذ 2", "Ada"]);
    expect(view.container.textContent).not.toMatch(/[٠-٩۰-۹]/);
  });

  it("open one after the other; who has no chat yet gets one, who has one keeps it", async () => {
    const { press, chat, openTab, calls } = await openChat(
      "p_shop",
      {},
      {
        ensureAgentSeatThread: ({ seatId, board }: { seatId: string; board: (c: Partial<BoardSnapshot>) => BoardSnapshot }) => ({
          threadId: "thr_new",
          created: true,
          snapshot: board({ seatThreads: [adasChat, { seatId, projectId: "p_shop", threadId: "thr_new", updatedAt: 2 }] }),
        }),
      },
    );
    await press(/^Ada/, "tab");
    expect(openTab()).toContain("Ada");
    expect(chat()).toBe("thr_ada");
    expect(calls("ensureAgentSeatThread")).toEqual([]);
    await press(/^Builder 2/, "tab");
    expect(calls("ensureAgentSeatThread")).toEqual([{ seatId: "seat_builder_2", projectId: "p_shop", forceRecreate: false }]);
    expect(chat()).toBe("thr_new");
    await press(/^Shop manager/, "tab");
    expect(chat()).toBe("thr_shop");
  });

  it("the arrow keys only move along the row, in the direction of the language, and start nobody", async () => {
    const { tabs, calls, view } = await openChat("p_shop", { locale: "ar" });
    const row = tabs();
    const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    row[0]!.focus();
    press("ArrowLeft");
    expect(document.activeElement).toBe(row[1]);
    press("End");
    expect(document.activeElement).toBe(row.at(-1));
    press("ArrowLeft");
    expect(document.activeElement).toBe(row[0]);
    press("ArrowRight");
    expect(document.activeElement).toBe(row.at(-1));
    press("Home");
    expect(document.activeElement).toBe(row[0]);
    // The Tab key leads to the open chat alone.
    expect(tabs().filter((t) => t.tabIndex === 0)).toEqual([row[0]]);
    expect(calls("ensureAgentSeatThread")).toEqual([]);
    expect(view.container.querySelector(".cc-fixed-chat")).toBeTruthy();
  });

  it("say in words what the open one does, and one press leads to it", async () => {
    const { all, opened, press, openTab } = await openChat("p_shop", {
      tasks: [makeTask("t1", "p_shop", "Build the page", { assignedSeatId: "seat_ada" })],
    });
    await press(/^Ada/, "tab");
    expect(openTab()).toBe("AdaWorking");
    fireEvent.click(all.getByRole("button", { name: "Works now on: Build the page" }));
    expect(opened).toEqual([expect.objectContaining({ target: { taskId: "t1", seatId: null } })]);
  });

  it("say what the open one waits for him with, unless it works on something else meanwhile", async () => {
    const mine = { assignedSeatId: "seat_ada", stage: "doing" as const };
    const { press, openTab, view, live } = await openChat("p_shop", {
      tasks: [makeTask("t1", "p_shop", "Buy the picture", mine)],
      decisions: [{
        id: "dec_1", projectId: "p_shop", taskId: "t1", prompt: "Buy it?", choices: ["Yes", "No"], recommendedChoices: [], recommendation: "",
        selectionMode: "single", allowManual: true, category: "scope", blocking: true, designOptions: [], appliedChoice: null, selectedChoices: [],
        manualAnswer: "", details: "", status: "open", answer: "", createdAt: 1, answeredAt: null,
      } as never],
    });
    const line = () => view.container.querySelector(".cc-chat-now")!.textContent;
    await press(/^Ada/, "tab");
    expect(openTab()).toBe("AdaNeeds you");
    expect(line()).toBe("Needs you for: Buy the picture");
    await live({ tasks: [makeTask("t1", "p_shop", "Buy the picture", mine), makeTask("t2", "p_shop", "Build the page", mine)] });
    expect(openTab()).toBe("AdaWorking");
    expect(line()).toBe("Works now on: Build the page");
  });

  it("show what the agents wrote to each other with names he knows, and leave out what the board wrote itself", async () => {
    const { menu, press, all } = await openChat("p_shop", {
      agentMessages: [
        note("m1", "The page is ready"),
        note("m2", "Look at the menu", { fromSeatId: "seat_gm", fromName: "Project GM", toSeatId: "seat_ada" }),
        note("m3", 'Started "Implement" on task: Build the page', { fromSeatId: "seat_gm", fromName: "Project GM", toSeatId: "seat_builder", kind: "handoff" }),
        note("m4", "Everybody stop at 5", { fromSeatId: null, fromName: "Owner", toSeatId: null, kind: "broadcast" }),
        note("m5", "I found it", { fromSeatId: "seat_gone", fromName: "Rami" }),
        note("m6", "Elsewhere", { projectId: "p_blog" }),
      ],
    });
    expect(await menu()).toContain("What the agents wrote to each other");
    await press("What the agents wrote to each other");
    const sheet = all.getByRole("dialog");
    expect([...sheet.querySelectorAll("li")].map((li) => li.textContent!.replace(/\d+[a-z]+(?=\D)/, ""))).toEqual([
      expect.stringMatching(/^Builder to Manager.*The page is ready$/),
      expect.stringMatching(/^Manager to Ada.*Look at the menu$/),
      expect.stringMatching(/^You to everyone.*Everybody stop at 5$/),
      expect.stringMatching(/^Rami to Manager.*I found it$/),
    ]);
  });

  it("keep the open chat when its agent leaves the team, and say to whom he writes for new work", async () => {
    const { view, press, chat, live, openTab } = await openChat("p_shop");
    await press(/^Ada/, "tab");
    await live({ seats: [manager, builder, builder2, { ...ada, lifecycleStatus: "retired" }] });
    expect(chat()).toBe("thr_ada");
    expect(openTab()).toContain("Ada");
    expect(view.container.textContent).toContain("Ada has left the team.");
  });
});

describe("a chat that has not started yet", () => {
  const ensure = {
    ensureProjectGmThread: ({ board }: { board: (c: Partial<BoardSnapshot>) => BoardSnapshot }) => ({
      threadId: "thr_blog",
      created: true,
      scope: "project",
      snapshot: board({ projects: [shop, { ...blog, gmThreadId: "thr_blog" }] }),
    }),
  };

  it("starts at once when he asked for it on the board, and only once", async () => {
    const { chat, calls } = await openChat("p_blog", {}, ensure);
    await act(async () => setGmAutoStartProjectId("p_blog"));
    await settle();
    expect(calls("ensureProjectGmThread")).toEqual([{ projectId: "p_blog", forceRecreate: false }]);
    expect(chat()).toBe("thr_blog");
  });

  it("waits for his press when he only came past it", async () => {
    const { view, press, calls, chat } = await openChat("p_blog", {}, ensure);
    expect(calls("ensureProjectGmThread")).toEqual([]);
    expect(view.container.textContent).toContain("This chat has not started yet.");
    await press("Start the chat");
    expect(chat()).toBe("thr_blog");
  });

  it("says when it could not start and lets him try again", async () => {
    const said = vi.spyOn(toast, "error");
    const { press, all, calls } = await openChat("p_blog", {}, { ensureProjectGmThread: () => Promise.reject(new Error("offline")) });
    await press("Start the chat");
    expect(said).toHaveBeenCalledTimes(1);
    expect((all.getByRole("button", { name: "Start the chat" }) as HTMLButtonElement).disabled).toBe(false);
    expect(calls("ensureProjectGmThread")).toHaveLength(1);
  });

  it("starts for the agent he pressed on the page, not for the manager", async () => {
    const { calls } = await openChat("p_shop");
    await act(async () => {
      setGmChatScope("p_shop");
      setActiveChatSeatId("seat_builder");
      setGmAutoStartProjectId("p_shop");
    });
    await settle();
    expect(calls("ensureAgentSeatThread")).toEqual([{ seatId: "seat_builder", projectId: "p_shop", forceRecreate: false }]);
    expect(calls("ensureProjectGmThread")).toEqual([]);
  });
});

describe("a new chat in place of the old one", () => {
  it("is asked for once more, with what happens to the old one", async () => {
    const { menu, press, all, calls } = await openChat("p_shop");
    await menu();
    await press("Start a new chat");
    expect(all.getByRole("dialog").textContent).toContain("A summary of this chat goes along into the new one");
    await press("Stay here");
    expect(all.queryByRole("dialog")).toBeNull();
    expect(calls("ensureProjectGmThread")).toEqual([]);
    await menu();
    await press("Start a new chat");
    await press("Start the new one");
    expect(calls("ensureProjectGmThread")).toEqual([{ projectId: "p_shop", forceRecreate: true }]);
  });

  it("promises no summary where the server hands none over", async () => {
    const { menu, press, all, calls } = await openChat("p_shop");
    await press(/^Ada/, "tab");
    await menu();
    await press("Start a new chat");
    expect(all.getByRole("dialog").textContent).toContain("The new chat starts without what was said here.");
    await press("Start the new one");
    expect(calls("ensureAgentSeatThread")).toEqual([{ seatId: "seat_ada", projectId: "p_shop", forceRecreate: true }]);
  });
});

describe("which chat a window shows", () => {
  it("follows the project he opens in this window, not the one another window works on", async () => {
    const { view, openTab, live, calls } = await openChat("executive");
    await act(async () => setSelectedProjectId("p_shop"));
    expect(openTab()).toContain("Shop manager");
    await act(async () => setGmChatScope("executive"));
    expect(view.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    await live({ focusedProjectId: "p_blog" });
    expect(view.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
    await act(async () => setSelectedProjectId("p_blog"));
    expect(openTab()).toContain("Blog manager");
    // Looking at a chat starts nothing.
    expect(calls("ensureProjectGmThread")).toEqual([]);
    await act(async () => setSelectedProjectId(null));
    expect(view.container.querySelector(".cc-gm-exec-frame")).toBeTruthy();
  });

  it("opens beside the page, and over it where Cloudroom has no place beside it", async () => {
    for (const beside of [true, false]) {
      const app = await loadPluginApp(() => import("../app"));
      const next = boardFeed({ projects: [shop, blog], seats: [manager, ada], seatThreads: [adasChat], gmThreadId: "thr_exec" });
      applySnapshot(next(), { source: "rpc" });
      const opened: unknown[] = [];
      const page = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
        pluginId: "executive-center",
        sdk: { threads: { events: { list: async () => [] } } } as never,
        sidebarThreads: { threads: [] } as never,
        experimental_openFixedTab: (tab: unknown) => (opened.push(tab), beside),
        rpc: {
          getBoardSnapshot: () => ({ snapshot: next() }),
          getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
          getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
          focusGmProject: () => ({ ok: true }),
        } as never,
      });
      await settle();
      act(() => page.getByRole("textbox", { name: "Message to the manager" }).focus());
      const opener = page.getByRole("button", { name: "Chat with the Executive GM" });
      act(() => opener.focus());
      fireEvent.click(opener);
      await settle();
      expect(opened).toHaveLength(1);
      const over = within(document.body).queryByRole("dialog", { name: "Chat" });
      if (beside) {
        expect(over).toBeNull();
      } else {
        expect(over!.querySelector("[data-thread-id]")?.getAttribute("data-thread-id")).toBe("thr_exec");
        fireEvent.click(within(over!).getByRole("button", { name: "Close the chat" }));
        await settle();
        expect(within(document.body).queryByRole("dialog", { name: "Chat" })).toBeNull();
        expect(document.activeElement).toBe(opener);
      }
      cleanup();
      resetUiStateForTest();
    }
  });
});

describe("the questions one press sends", () => {
  const done = (project: string, id: string) => makeTask(id, project, id, { stage: "done" });
  const open = (project: string, id: string) => makeTask(id, project, id, { stage: "doing" });

  it("begin with what waits for him, then what is nearest to its end", () => {
    const board = boardFeed({
      projects: [shop, blog, makeProject("p_cafe", "Cafe", { ultimateGoal: "Serve" }), makeProject("p_new", "Later")],
      tasks: [open("p_shop", "s1"), open("p_blog", "b1"), done("p_blog", "b2"), done("p_cafe", "c1")],
    })();
    expect(questionsNow(board, 2, false)).toEqual([
      "Explain what waits for my decision, and what you advise",
      "What does Blog still need to be complete?",
      "What did the team finish today?",
      "Cafe is complete. What do we add to it?",
      "Which project do we start next?",
    ]);
    expect(questionsNow(board, 0, true)[0]).toBe("ما الذي ينقص Blog ليكتمل؟");
  });

  it("leave out hidden and stopped projects", () => {
    const board = boardFeed({
      projects: [{ ...shop, hidden: true }, { ...blog, pausedByOwner: true }],
      tasks: [open("p_shop", "s1"), open("p_blog", "b1")],
    })();
    expect(questionsNow(board, 0, false)).toEqual(["What did the team finish today?"]);
  });
});
