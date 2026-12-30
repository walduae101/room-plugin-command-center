// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { HeldAction } from "../src/shared/held-action";
import type { OwnerOrderCard } from "../src/shared/owner-order";
import type { BoardSnapshot, EvidenceItem } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeSeat, makeTask } from "./shell-fixture";

installTestPluginRuntime();
const { OrderCard } = await import("../src/app/OrderCard");
const { ProposedOrders } = await import("../src/app/ProposedOrders");
const { useOrderOnCard } = await import("../src/app/HeldStrip");
const { applySnapshot, getUiState, resetUiStateForTest, SETTLE_MS } = await import("../src/app/store");
const { keptState } = await import("../src/app/ui");

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell honey", gmThreadId: "thr_shop" });
const builder = makeSeat("seat_builder", "Builder", { scope: "project", projectId: "p_shop" });
const order = (patch: Partial<OwnerOrderCard> = {}): OwnerOrderCard => ({
  id: "o1",
  scope: "executive",
  projectId: "p_shop",
  title: "Build the shop for honey",
  outcome: "People can order honey.",
  ownerKeeps: null,
  work: [
    { taskId: null, title: "The page", done: false },
    { taskId: null, title: "The basket", done: false },
  ],
  state: "proposed",
  changeAsked: false,
  createdAt: 1,
  givenAt: null,
  ...patch,
});
const begun = (patch: Partial<OwnerOrderCard> = {}) =>
  order({
    state: "given",
    givenAt: 5,
    work: [
      { taskId: "t1", title: "The page", done: false },
      { taskId: "t2", title: "The basket", done: false },
    ],
    ...patch,
  });
const press = (patch: Partial<HeldAction> = {}): HeldAction => ({
  key: "order_o1", kind: "give_order", state: "held", projectId: "p_shop", label: "Build the shop for honey", error: null, createdAt: 9e15, ...patch,
});
const page = makeTask("t1", "p_shop", "The page", { stage: "doing", assignedSeatId: "seat_builder", activeThreadId: "thr_1" });
const basket = makeTask("t2", "p_shop", "The basket", { stage: "backlog", dependsOn: ["t1"] });

function show(base: Partial<BoardSnapshot>, { scope = "executive", rpc = {} as Record<string, (input: never) => unknown> } = {}) {
  const next = boardFeed({ projects: [shop], seats: [builder], ...base });
  const changes: Partial<BoardSnapshot> = {};
  const board = (change: Partial<BoardSnapshot> = {}) => next(Object.assign(changes, change));
  applySnapshot(board(), { source: "rpc" });
  const onOpenTask = vi.fn();
  let onCard: string | null = null;
  const Page = () => {
    [onCard] = useOrderOnCard();
    return <OrderCard scope={scope} isAtWork={() => false} onOpenTask={onOpenTask} otherwise={<p>Questions</p>} />;
  };
  const calls: Array<[string, unknown]> = [];
  const answers = Object.fromEntries(
    ["holdOwnerAction", "undoOwnerAction", "repeatOwnerAction", "closeOrder", "changeOrder", "getBoardSnapshot"].map((name) => [
      name,
      async (input: never) => (calls.push([name, input]), rpc[name]?.(input) ?? { outcome: "held", undone: true, snapshot: board() }),
    ]),
  );
  const view = renderSlot({ component: Page } as never, {}, { pluginId: "executive-center", rpc: answers as never });
  const card = () => view.container.querySelector<HTMLElement>(".cc-order");
  const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)));
  return {
    view,
    calls,
    onOpenTask,
    card,
    onCard: () => onCard,
    phase: () => card()?.dataset.phase ?? null,
    says: () => card()?.textContent ?? "",
    buttons: () => [...(card()?.querySelectorAll("button") ?? [])].map((b) => b.getAttribute("aria-label") ?? b.textContent),
    live: async (change: Partial<BoardSnapshot>) => {
      await act(async () => applySnapshot(board(change), { source: "realtime" }));
      await flush();
    },
    click: async (name: string | RegExp) => {
      fireEvent.click(view.getByRole("button", { name }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    },
  };
}

describe("an order that is proposed to him", () => {
  it("says what he gets and how much starts, with one button that starts it", async () => {
    const s = show({ orders: [order({ ownerKeeps: "When it opens" })] });
    expect(s.phase()).toBe("offer");
    expect(s.says()).toContain("The Executive GM proposes");
    expect(s.says()).toContain("People can order honey.");
    expect(s.says()).toContain("Includes 2 tasks.");
    expect(s.says()).toContain("It stays your decision: When it opens");
    expect(s.card()!.querySelectorAll(".cc-order-main")).toHaveLength(1);
    expect(s.view.container.textContent).not.toContain("Questions");
    await s.click("Start the work");
    expect(s.calls).toEqual([["holdOwnerAction", { kind: "give_order", id: "o1" }]]);
  });

  it("another one takes its place first, and starts only with a press of its own", async () => {
    const s = show({ orders: [order(), order({ id: "o2", title: "Repair the search", outcome: "Search finds honey." })] });
    expect(s.view.getByRole("group", { name: "Other possible orders" }).textContent).toBe("Other possible ordersRepair the search");
    await s.click("Repair the search");
    expect(s.calls).toEqual([]);
    expect(s.view.getByRole("heading").textContent).toBe("Repair the search");
    expect(s.says()).toContain("Search finds honey.");
    await act(async () => void (await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)));
    await s.click("Start the work");
    expect(s.calls).toEqual([["holdOwnerAction", { kind: "give_order", id: "o2" }]]);
  });

  it("the order whose line he pressed on a page is the one that stands open in the chat, until he leaves it", async () => {
    const orders = [order(), order({ id: "o2", projectId: "p_blog", title: "Repair the search" })];
    const snapshot = boardFeed({ projects: [shop, makeProject("p_blog", "Blog", { ultimateGoal: "Write" })], orders })();
    applySnapshot(snapshot, { source: "rpc" });
    const Page = () => {
      const [scope, setScope] = useState<string | null>(null);
      return (
        <>
          <ProposedOrders snapshot={snapshot} locale="en" onOpenOrder={setScope} />
          <button type="button" onClick={() => setScope(scope ? null : "executive")}>Chat</button>
          {scope ? <OrderCard scope={scope} isAtWork={() => false} onOpenTask={() => undefined} /> : null}
        </>
      );
    };
    const view = renderSlot({ component: Page } as never, {}, { pluginId: "executive-center" });
    const click = (name: RegExp) => fireEvent.click(view.getByRole("button", { name }));
    const open = () => view.container.querySelector(".cc-order")!.getAttribute("aria-label");
    click(/^Orders your managers propose/);
    click(/proposes an order: .*Repair the search/);
    expect(open()).toBe("Order: Repair the search");
    click(/^Chat$/);
    click(/^Chat$/);
    expect(open()).toBe("Order: Build the shop for honey");
  });

  it("without work it does not promise a start", () => {
    const s = show({ orders: [order({ work: [] })] });
    expect(s.buttons()).toContain("Send it to the manager");
    expect(s.says()).not.toMatch(/start|work/i);
  });

  it("does not start anything in a project that he stopped, and opens the project instead", async () => {
    const s = show({ projects: [{ ...shop, pausedByOwner: true }], orders: [order()] });
    expect(s.buttons()).not.toContain("Start the work");
    expect(s.says()).toContain("You stopped this project");
    await s.click("Open the project");
    expect(getUiState()).toMatchObject({ selectedProjectId: "p_shop", activeTab: "plan", gmChatScope: "executive" });
  });

  it("his change goes to the manager in his words, and stays typed when it does not arrive", async () => {
    let isOffline = true;
    const s = show(
      { orders: [order()] },
      { rpc: { changeOrder: () => { if (isOffline) throw new Error("offline"); return undefined; } } },
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await s.click("Change it");
    const field = () => s.view.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "  Without the basket " } });
    await s.click(/Send the change/);
    expect(field().value).toBe("  Without the basket ");
    isOffline = false;
    await s.click(/Send the change/);
    expect(s.calls.at(-1)).toEqual(["changeOrder", { id: "o1", words: "Without the basket" }]);
    expect(s.view.queryByRole("textbox")).toBeNull();
    await s.live({ orders: [order({ changeAsked: true })] });
    expect(s.says()).toContain("Your change has reached the manager.");
  });

  it("closes with a No, makes room when it is small, and belongs to one chat", async () => {
    const s = show({ orders: [order(), order({ id: "o9", scope: "p_shop", title: "Of the project" })] });
    expect(s.says()).not.toContain("Of the project");
    await s.click("Make the order small");
    expect(s.view.container.textContent).toContain("Questions");
    expect(s.buttons()).toEqual(["Show the whole order"]);
    await s.click("Show the whole order");
    await s.click("No, close the proposal");
    expect(s.calls).toEqual([["closeOrder", { id: "o1" }]]);
    await s.live({ orders: [] });
    expect(s.card()).toBeNull();
    expect(s.view.container.textContent).toBe("Questions");
  });
});

describe("an order that he has given", () => {
  it("can be taken back in the card, and the line under the page leaves it to the card", async () => {
    const s = show({ orders: [order()], heldActions: [press()] });
    expect(s.phase()).toBe("pressed");
    expect(s.says()).toContain("Your order is given");
    expect(s.says()).toContain("Reaches your team in a few seconds");
    expect(s.onCard()).toBe("order_o1");
    expect(s.buttons()).toEqual(["Undo"]);
    await s.click("Undo");
    expect(s.calls).toEqual([["undoOwnerAction", { key: "order_o1" }]]);
    await s.live({ heldActions: [] });
    expect(s.phase()).toBe("offer");
    expect(s.onCard()).toBeNull();
  });

  it("does not say that anybody works before an agent has it", async () => {
    const s = show({ orders: [order()], heldActions: [press()] });
    await s.live({ heldActions: [press({ state: "running" })] });
    expect(s.phase()).toBe("preparing");
    expect(s.says()).toContain("The first agent is getting ready");
    expect(s.view.container.querySelector(".cc-order-sheen")).toBeNull();

    await s.live({ orders: [begun({ state: "giving" })], tasks: [{ ...page, stage: "backlog", activeThreadId: null }, basket] });
    expect(s.says()).not.toContain("is working");
    await s.live({ orders: [begun()], tasks: [page, basket], heldActions: [] });
    expect(s.phase()).toBe("working");
    expect(s.says()).toContain("Your team is working on your order");
    expect(s.says()).toContain("0 of 2 finished");
    expect(s.says()).toContain("Starts after: \u2068The page\u2069");
    expect(s.says()).toMatch(/Builder[^:]*: /);
    // The sheen comes once.
    const sheen = () => s.view.container.querySelector(".cc-order-sheen");
    expect(sheen()).not.toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    await s.live({ tasks: [{ ...page, updatedAt: page.updatedAt + 1 }, basket] });
    expect(sheen()).toBeNull();
    await s.click("See the work");
    expect(s.onOpenTask).toHaveBeenCalledWith("t1");
  });

  it("has no sheen for who opens the chat later", () => {
    const s = show({ orders: [begun()], tasks: [page, basket] });
    expect(s.phase()).toBe("working");
    expect(s.view.container.querySelector(".cc-order-sheen")).toBeNull();
  });

  it("says plainly when nobody works on it, and why", () => {
    const waits = { code: "waiting_slot", taskIds: [], ar: "ينتظر مكاناً", en: "Waits for a free place", asked: true } as never;
    const s = show({ orders: [begun()], tasks: [{ ...page, stage: "backlog", activeThreadId: null, startWait: waits }, basket] });
    expect(s.phase()).toBe("resting");
    expect(s.says()).toContain("Nobody works on your order right now");
    expect(s.says()).toContain("Waits for a free place");
  });

  it("says that the manager has it while he reviews it or an agent waits for his help", () => {
    const reviewed = show({ orders: [begun()], tasks: [{ ...page, stage: "review", reviewLane: "gm_review" }, basket] });
    expect(reviewed.phase()).toBe("resting");
    expect(reviewed.says()).toContain("Your order is with the manager");
    expect(reviewed.says()).not.toContain("Nobody works");
    cleanup();
    const helped = show({ orders: [begun()], tasks: [page, basket], escalations: [{ id: "e", projectId: "p_shop", taskId: "t1", level: "project_gm" }] as never });
    expect(helped.phase()).toBe("resting");
    expect(helped.says()).toContain("Your order is with the manager");
  });

  it("shows the reason when it could not start, and tries again", async () => {
    const s = show({
      orders: [order()],
      heldActions: [press({ state: "failed", error: "No agent could be started. Please try again." })],
    });
    expect(s.phase()).toBe("failed");
    expect(s.says()).toContain("Your order did not start");
    expect(s.says()).toContain("No agent could be started.");
    await s.click("Try again");
    expect(s.calls).toEqual([["repeatOwnerAction", { key: "order_o1" }]]);
  });

  it("ends with its result and the newest picture", async () => {
    const proof = { id: "e1", taskId: "t1", createdAt: 9, attachments: [{ kind: "image", path: "C:/work/shop.png", label: "The shop" }] } as unknown as EvidenceItem;
    const s = show({
      orders: [begun({ work: begun().work.map((w) => ({ ...w, done: true })) })],
      tasks: [{ ...page, stage: "done" }, { ...basket, stage: "done" }],
      evidence: [proof],
    });
    expect(s.phase()).toBe("finished");
    expect(s.says()).toContain("Your order is complete");
    expect(s.view.getByRole("img").getAttribute("alt")).toBe("The shop");
    await s.click("See the result");
    expect(s.onOpenTask).toHaveBeenCalledWith("t1");
    await s.click("Close the finished order");
    expect(s.calls).toEqual([["closeOrder", { id: "o1" }]]);
  });

  it("stays open once he has started it, with what is offered for other projects below it", async () => {
    const other = order({ id: "o2", projectId: "p_two", title: "Repair the search" });
    const s = show({ orders: [other, order()] });
    await s.click("Build the shop for honey");
    await act(async () => void (await vi.advanceTimersByTimeAsync(SETTLE_MS + 10)));
    await s.click("Start the work");
    await s.live({ heldActions: [press()] });
    await s.live({ orders: [other, begun()], tasks: [page, basket], heldActions: [] });
    expect(s.phase()).toBe("working");
    expect(s.view.getByRole("heading").textContent).toBe("Build the shop for honey");
    await s.click("Repair the search");
    expect(s.phase()).toBe("offer");
    expect(s.says()).toContain("Repair the search");
  });

  it("becomes one line over a new proposal", async () => {
    const s = show({ orders: [order({ id: "o2", title: "The next one" }), begun()], tasks: [page, basket] });
    expect(s.view.getByRole("heading").textContent).toBe("The next one");
    await s.click(/Your earlier order: Build the shop for honey/);
    expect(s.onOpenTask).toHaveBeenCalledWith("t1");
  });

  it("speaks Arabic with Western digits", () => {
    const s = show({ locale: "ar", orders: [begun({ title: "ابنِ متجر العسل", work: [{ taskId: "t1", title: "الصفحة", done: true }, { taskId: "t2", title: "السلة", done: false }] })], tasks: [{ ...page, stage: "done" }, { ...basket, stage: "doing", assignedSeatId: "seat_builder" }] });
    expect(s.says()).toContain("يعمل فريقك على أمرك");
    expect(s.says()).toContain("اكتمل 1 من 2");
    expect(s.says()).not.toMatch(/[\u0660-\u0669\u06f0-\u06f9]/);
  });
});
