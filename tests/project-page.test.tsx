// @vitest-environment jsdom
import { act, cleanup, configure, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { applySnapshot, getUiState, resetUiStateForTest, setActiveTab, setSelectedProjectId } from "../src/app/store";
import { isolated, keptState } from "../src/app/ui";
import type { BoardSnapshot, DecisionCard, EvidenceItem, ProjectProfile, TaskItem } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeSeat, makeTask } from "./shell-fixture";

// A busy computer needs more than the default times; a wait still ends as soon as it is over.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

type Handlers = Record<string, (input: never) => unknown>;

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
const blog = makeProject("p_blog", "Blog", { ultimateGoal: "Write", gmThreadId: "thr_blog" });
const task = (id: string, title: string, patch: Partial<TaskItem> = {}) => makeTask(id, "p_shop", title, patch);
const question = (id: string, projectId: string, prompt: string): DecisionCard => ({
  id,
  projectId,
  taskId: null,
  prompt,
  choices: ["Blue", "Green"],
  recommendedChoices: ["Blue"],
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
});

/** The board as Cloudroom loads it, opened at the page of the shop. */
async function openShop(base: Partial<BoardSnapshot> = {}, rpc: Handlers = {}, sideBar: object[] = []) {
  const next = boardFeed({ projects: [shop, blog], gmThreadId: "thr_gm", ...base });
  const changes: Partial<BoardSnapshot> = {};
  const board = (change: Partial<BoardSnapshot> = {}) => next(Object.assign(changes, change));
  /** What the server would answer after it changed the shop. */
  const changed = (patch: Partial<ProjectProfile>) =>
    board({ projects: (changes.projects ?? base.projects ?? [shop, blog]).map((p) => (p.projectId === "p_shop" ? { ...p, ...patch } : p)) });
  const opened: unknown[] = [];
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(board(), { source: "rpc" });
  setSelectedProjectId("p_shop");
  setActiveTab("plan");
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    pluginId: "executive-center",
    sdk: { threads: { events: { list: async () => [] } } } as never,
    sidebarThreads: { threads: sideBar } as never,
    experimental_openFixedTab: (tab: unknown) => (opened.push(tab), true),
    rpc: {
      getBoardSnapshot: () => ({ snapshot: board() }),
      getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
      getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      focusGmProject: () => ({ ok: true }),
      ...Object.fromEntries(Object.entries(rpc).map(([name, fn]) => [name, (input: never) => fn({ ...(input as object), board, changed } as never)])),
    } as never,
  });
  await settle();
  return {
    view,
    opened,
    page: () => view.getByRole("main"),
    /** What the page says about the project. */
    sentence: () => view.getByRole("main").querySelector(".cc-status-sentence")!.textContent!.replace(/[\u2068\u2069]/g, ""),
    live: async (change: Partial<BoardSnapshot>) => {
      await act(async () => applySnapshot(board(change), { source: "realtime" }));
    },
    press: async (name: string | RegExp, inside: HTMLElement = view.container.ownerDocument.body) => {
      fireEvent.click(within(inside).getByRole("button", { name }));
      await settle();
    },
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
  };
}
type Server = { board: (change?: Partial<BoardSnapshot>) => BoardSnapshot; changed: (patch: Partial<ProjectProfile>) => BoardSnapshot };

describe("how far the project is", () => {
  const tasks = [task("t1", "Build the page"), task("t2", "Write the text", { stage: "done" }), makeTask("t3", "p_blog", "Post", { stage: "doing" })];
  const atRest = tasks.map((t) => (t.id === "t1" ? { ...t, stage: "backlog" as const } : t));

  it("says in one sentence what waits for him and what runs, and counts only this project", async () => {
    const { page, sentence } = await openShop({ tasks, decisions: [question("d1", "p_shop", "Which color?"), question("d2", "p_blog", "Which title?")] });
    expect(sentence()).toBe("1 thing waits for you. Your team works on 1 task right now.");
    expect(page().textContent).toContain("1 of 2 tasks finished");
    expect(page().textContent).toContain("50%");
    expect(page().textContent).toContain("Which color?");
    expect(page().textContent).not.toContain("Which title?");
  });

  it("stops this project alone, with the work that runs, after a second press; one press takes it up again", async () => {
    const { view, sentence, press, calls, live } = await openShop(
      { tasks },
      { pauseOrResumeProject: ({ paused, changed }: { paused: boolean } & Server) => ({ snapshot: changed({ pausedByOwner: paused }) }) },
    );
    await press("Stop");
    expect(calls("pauseOrResumeProject")).toEqual([]);
    expect(sentence()).toBe("Stop Shop now?");
    await press("Yes, stop it");
    expect(calls("pauseOrResumeProject")).toEqual([{ projectId: "p_shop", paused: true, stopActive: true }]);
    // Its agent ends a moment later.
    expect(sentence()).toBe("Stops now.");
    await live({ tasks: atRest });
    expect(sentence()).toBe("Paused.");
    await press("Resume");
    expect(calls("pauseOrResumeProject")[1]).toMatchObject({ projectId: "p_shop", paused: false });
    expect(view.getByRole("button", { name: "Stop" })).toBeTruthy();
  });

  it("keeps the question open when nothing has stopped, and says that the team starts again until it works", async () => {
    let fault: Error | null = new Error("SqliteError: disk I/O error");
    const { view, sentence, press, live } = await openShop(
      { tasks: atRest },
      {
        pauseOrResumeProject: ({ paused, changed }: { paused: boolean } & Server) => {
          if (fault) throw fault;
          return { snapshot: changed({ pausedByOwner: paused }) };
        },
      },
    );
    await press("Stop");
    await press("Yes, stop it");
    expect(within(view.getByRole("group", { name: "Confirm the stop" })).getByRole("alert").textContent).toBe("Nothing has stopped yet.");
    fault = null;
    await press("Try again");
    expect(sentence()).toBe("Paused.");
    await press("Resume");
    expect(sentence()).toBe("Your team is starting again…");
    await live({ tasks });
    expect(sentence()).toBe("Your team works on 1 task right now.");
  });

  it("a finished project says so and never that he has stopped it", async () => {
    const done = [task("t2", "Write the text", { stage: "done" })];
    const { sentence, live } = await openShop({ projects: [{ ...shop, pausedByOwner: true, pauseReason: "all" }, blog], tasks: done });
    expect(sentence()).toBe("All work is finished.");
    await live({ tasks: [...done, task("t4", "Take the pictures", { stage: "backlog" })] });
    expect(sentence()).toBe("You stopped it.");
  });

  it("the sentence opens the list of what waits here", async () => {
    const { view, press } = await openShop({ tasks, decisions: [question("d1", "p_shop", "Which color?"), question("d2", "p_shop", "Which title?")] });
    await press("2 things wait for you.");
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Close the list" }));
  });

  it("asks before a project goes on whose budget of the day is used up", async () => {
    const { sentence, press, calls } = await openShop(
      { projects: [{ ...shop, pausedByOwner: true, pauseReason: "budget" } as ProjectProfile, blog], tasks: atRest },
      { pauseOrResumeProject: ({ changed }: Server) => ({ snapshot: changed({ pausedByOwner: false }) }) },
    );
    expect(sentence()).toBe("Paused until tomorrow: today's budget is used up.");
    await press("Resume");
    expect(calls("pauseOrResumeProject")).toEqual([]);
    await press("Yes, go on");
    expect(calls("pauseOrResumeProject")[0]).toMatchObject({ projectId: "p_shop", paused: false });
  });

  it("asks the same when he stopped it himself after the limit of the day was reached", async () => {
    const limit = { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true };
    const used = { todayTokens: 2000, totalTokens: 2000, estimatedCredits: 0, dailyLimit: 1000, budgetUsedPct: 200, byModel: [] };
    const { sentence, press, calls } = await openShop({
      projects: [{ ...shop, pausedByOwner: true, pauseReason: "owner", budgetPolicy: limit } as ProjectProfile, blog],
      tasks: atRest,
      costSummaryByProject: { p_shop: used },
    });
    expect(sentence()).toBe("You stopped it.");
    await press("Resume");
    expect(calls("pauseOrResumeProject")).toEqual([]);
    expect(sentence()).toMatch(/budget|limit/);
  });

  it("a finished project starts again with one press, which nothing urges him to", async () => {
    const { view, press, calls } = await openShop(
      { projects: [{ ...shop, status: "completed" }, blog], tasks: [task("t2", "Write the text", { stage: "done" })] },
      { updateProjectProfile: ({ changed }: Server) => ({ snapshot: changed({ status: "active" }) }) },
    );
    expect(view.container.querySelector(".cc-answer-main")).toBeNull();
    await press("Start again");
    expect(calls("updateProjectProfile")).toMatchObject([{ projectId: "p_shop", status: "active" }]);
  });
});

it("the writing box stays one line high under a long name, and says the whole name to a screen reader", async () => {
  const name = "The shop of my cousin in the old town";
  const { view } = await openShop({ projects: [{ ...shop, name }, blog] });
  const box = view.getByRole("textbox", { name: `Message to the manager of ${isolated(name)}` }) as HTMLTextAreaElement;
  expect(box.placeholder).toBe("Message");
});

describe("the work of the project", () => {
  const tasks = [
    task("run", "Build the page", { assignedSeatId: "seat_builder" }),
    task("next", "Write the text", { stage: "backlog" }),
    task("wait", "Open the shop", { stage: "backlog", dependsOn: ["run"] }),
    task("done", "Choose the name", { stage: "done" }),
    task("extra", "Fourth in line", { stage: "backlog", priority: 9 }),
    task("extra2", "Fifth in line", { stage: "backlog", priority: 9 }),
  ];
  const seats = [makeSeat("seat_gm", "Executive GM", { isGm: true }), makeSeat("seat_builder", "Builder"), makeSeat("seat_qa", "QA Verifier", { role: "Tests & Evidence" })];

  it("shows what runs with who does it, then three that come next with the reason they wait", async () => {
    const { view } = await openShop({ tasks, seats });
    const running = view.getByRole("region", { name: "Happening now" });
    expect(running.textContent).toContain("Build the page");
    expect(running.textContent).toContain("last move");
    const next = within(view.getByRole("region", { name: "Next" })).getAllByRole("listitem").map((row) => row.textContent);
    expect(next).toEqual(["Write the text", "Fourth in line", "Fifth in line"]);
  });

  const wish = (taskId: string, details: string, createdAt = 1): EvidenceItem => ({
    id: `ev_${taskId}_${createdAt}`, taskId, subtaskId: null, authorSeatId: null, kind: "approval", summary: `Owner requested changes: ${details.slice(0, 20)}`,
    details, attachments: [], highlights: [], caveats: [], createdAt,
  }) as unknown as EvidenceItem;

  it("work in review has its place, with what he asked for, and leads to its details", async () => {
    const { view, press } = await openShop({
      tasks: [...tasks, task("told", "Draw the logo", { stage: "review", reviewLane: "gm_review" }), task("mine", "Choose the photo", { stage: "review", reviewLane: "owner" })],
      evidence: [wish("told", "Make the letters bigger", 5), wish("told", "Make it blue")],
      seats,
    });
    const review = view.getByRole("region", { name: "With the manager for review" });
    // The one that waits for him has a card.
    expect(within(review).getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Draw the logoYou asked: Make the letters bigger"]);
    await press(/Draw the logo/, review);
    expect(getUiState().inspectedTaskId).toBe("told");
  });

  it("a request that arrives broken off is not shown as his, and his own ends at a whole word", async () => {
    const cut = { ...wish("told", ""), summary: `Owner requested changes: ${"Go on with the start and the way back from the results and the ".repeat(3)}`.slice(0, 120) };
    const { view, live } = await openShop({ tasks: [...tasks, task("told", "Draw the logo", { stage: "review", reviewLane: "gm_review" })], evidence: [cut], seats });
    const row = () => within(view.getByRole("region", { name: "With the manager for review" })).getByRole("listitem");
    expect(row().textContent).toBe("Draw the logo");
    const words = "The letters are too small for my eyes, and the picture at the top hides half of the page on my phone. Please make the letters larger and put the picture below them.";
    await live({ evidence: [wish("told", words)] });
    const said = row().querySelector("bdi")!.textContent!;
    expect(said).toMatch(/\w…$/);
    expect(words.startsWith(`${said.slice(0, -1)} `)).toBe(true);
  });

  it("the time at which put off work goes on can be read to its end", async () => {
    const retryAt = new Date("2026-12-30T00:20:00").getTime();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T10:00:00") });
    onTestFinished(() => void vi.useRealTimers());
    const wait = { code: "held" as const, ar: "", en: "", taskIds: [], retryAt, questionId: null, asked: false };
    const { view } = await openShop({ tasks: [task("later", "Write the text", { stage: "backlog", startWait: wait } as never)], seats });
    const note = within(view.getByRole("region", { name: "Next" })).getByText(/^Put off by the manager/);
    expect(note.textContent!.replace(/\s/g, " ")).toBe("Put off by the manager until Wednesday, December 30 at 12:20 AM");
    // `css.test.ts` holds that this class cuts nothing.
    expect(note.classList).toContain("cc-row-whole");
  });

  it("an order that its manager, or the Executive GM for it, proposes stands there as one line that opens the chat", async () => {
    const order = (id: string, scope: string, projectId: string, title: string) => ({
      id, scope, projectId, title, outcome: "", ownerKeeps: null, work: [{ taskId: null, title: "Draw it", done: false }], state: "proposed" as const, changeAsked: false, createdAt: 1, givenAt: null,
    });
    const { view, live, press, sentence } = await openShop({ tasks, seats, orders: [order("o_1", "p_blog", "p_blog", "Of the blog"), order("o_2", "p_shop", "p_shop", "A new shop window")] });
    const lines = () => view.queryAllByRole("button", { name: /proposes an order: / }).map((line) => line.textContent!.replace(/[\u2068\u2069]/g, ""));
    expect(lines()).toEqual(["The manager of Shop proposes an order: A new shop window"]);
    expect(sentence()).not.toMatch(/waits? for you/);
    await live({ orders: [order("o_3", "executive", "p_shop", "One look for all")] });
    expect(lines()).toEqual(["The Executive GM proposes an order: One look for all"]);
    await press(/One look for all/);
    expect(getUiState().gmChatScope).toBe("executive");
  });

  it("work that stands still has its place while other work goes on, with the reason, and leads to its details", async () => {
    const blocked = (id: string, title: string, blockedKind: TaskItem["blockedKind"], updatedAt: number) => task(id, title, { stage: "blocked", blockedKind, updatedAt });
    const { view, press, live } = await openShop({
      tasks: [...tasks, blocked("broken", "Mend the cart", "morning_quarantine", 3), blocked("his", "Move the server", "owner_hold", 2)],
      seats,
    });
    expect(view.getByRole("region", { name: "Happening now" })).toBeTruthy();
    const stopped = view.getByRole("region", { name: "Stopped" });
    // What he has put off himself stands under "put off".
    expect(within(stopped).getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Mend the cartCould not be repaired"]);
    await press(/Mend the cart/, stopped);
    expect(getUiState().inspectedTaskId).toBe("broken");
    await live({ tasks });
    expect(view.queryByRole("region", { name: "Stopped" })).toBeNull();
  });

  it("work he sent back shows his words where it runs, and comes first where it waits", async () => {
    const { view, live } = await openShop({ tasks, evidence: [wish("run", "Bigger letters"), wish("extra2", "Without the red")], seats });
    expect(view.getByRole("region", { name: "Happening now" }).textContent).toContain("You asked: Bigger letters");
    const next = () => within(view.getByRole("region", { name: "Next" })).getAllByRole("listitem").map((row) => row.textContent);
    expect(next()).toEqual(["Fifth in lineYou asked: Without the red", "Write the text", "Fourth in line"]);
    await live({ evidence: [] });
    expect(next()).toEqual(["Write the text", "Fourth in line", "Fifth in line"]);
  });

  it("an order of an agent that is recorded as his is not shown as his words", async () => {
    const { view } = await openShop({ tasks, evidence: [wish("run", "check"), wish("extra2", "No code changes. Verify 8ff2653 only and submit fresh evidence.")], seats });
    expect(view.container.textContent).not.toContain("You asked");
    expect(within(view.getByRole("region", { name: "Next" })).getAllByRole("listitem")[0]!.textContent).toBe("Write the text");
  });

  it("opens the details of a piece of work with one press", async () => {
    const { view, press, opened } = await openShop({ tasks, seats });
    await press(/Write the text/, view.getByRole("region", { name: "Next" }));
    expect(getUiState().inspectedTaskId).toBe("next");
    expect(opened).toHaveLength(1);
  });

  it("all work: by its state, finished work folded, a search over everything, and a press that leads to the details", async () => {
    const { view, press } = await openShop({ tasks, seats });
    await press("All work (6)");
    const sheet = view.getByRole("dialog", { name: "All work of Shop" });
    // Only what stands under the field moves, so the window keeps its height and the field its place.
    expect(sheet.querySelector(".cc-sheet-rows")!.contains(within(sheet).getByRole("searchbox"))).toBe(false);
    expect(within(sheet).getAllByRole("list").every((list) => list.closest(".cc-sheet-rows"))).toBe(true);
    const names = () => within(sheet).getAllByRole("listitem").map((row) => row.textContent);
    expect(names()).toEqual([
      "Build the pageRunning",
      "Write the textNot started",
      "Open the shopStarts after: \u2068Build the page\u2069",
      "Fourth in lineNot started",
      "Fifth in lineNot started",
    ]);
    await press("Show 1 finished", sheet);
    expect(names()).toContain("Choose the nameFinished");

    fireEvent.change(within(sheet).getByRole("searchbox"), { target: { value: "name choose" } });
    expect(names()).toEqual(["Choose the nameFinished"]);
    fireEvent.change(within(sheet).getByRole("searchbox"), { target: { value: "nothing like it" } });
    expect(within(sheet).getByRole("status").textContent).toContain("Nothing found");
    fireEvent.change(within(sheet).getByRole("searchbox"), { target: { value: "choose" } });
    await press(/Choose the name/, sheet);
    expect(getUiState().inspectedTaskId).toBe("done");
    expect(view.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["ar", "التالي", "كل الأعمال (4)", ["أجّله المدير، ويعود إليه 12:20 م", "يبدأ بعد: Build the page", "يبدأ بإذنك"], "لم يبدأ"],
    ["en", "Next", "All work (4)", ["Put off by the manager until 12:20 PM", "Starts after: Build the page", "Starts when you say so"], "Not started"],
  ] as const)("all work: gives the reason that the page gives when work has not started (%s)", async (locale, heading, all, reasons, simplyNext) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T10:00:00") });
    onTestFinished(() => void vi.useRealTimers());
    const waits = (id: string, code: string, patch: object = {}) =>
      task(id, id, { stage: "backlog", startWait: { code, ar: "", en: "", taskIds: [], retryAt: null, questionId: null, asked: false, ...patch } } as never);
    const { view, press, live } = await openShop({
      locale,
      projects: [{ ...shop, pausedByOwner: true }, blog],
      tasks: [
        task("run", "Build the page"),
        waits("Put off", "held", { retryAt: new Date("2026-12-28T12:20:00").getTime() }),
        waits("Behind", "waiting_tasks", { taskIds: ["run"] }),
        waits("His word", "owner_start"),
      ],
    });
    const plain = (text: string | null) => text!.replace(/[\u2068\u2069]/g, "").replace(/\s/g, " ");
    const rows = (inside: HTMLElement) =>
      Object.fromEntries(within(inside).getAllByRole("listitem").map((row) => [row.querySelector(".cc-work-name")!.textContent, plain(row.querySelector(".cc-project-row-text")!.lastElementChild!.textContent)]));
    const expected = Object.fromEntries(["Put off", "Behind", "His word"].map((name, i) => [name, reasons[i]]));
    expect(rows(view.getByRole("region", { name: heading }))).toEqual(expected);
    await press(all);
    expect(rows(view.getByRole("dialog"))).toMatchObject(expected);
    // Nothing holds it: it is simply next.
    await live({ tasks: [task("free", "Write the text", { stage: "backlog" })] });
    expect(rows(view.getByRole("dialog"))).toEqual({ "Write the text": simplyNext });
  });

  it("all work: beside opened work the list keeps its place until he closes it himself", async () => {
    const many = Array.from({ length: 50 }, (_, i) => task(`t${i}`, `Step number ${i}`, { stage: "backlog", createdAt: i }));
    const { view, press } = await openShop({ tasks: [...many, task("end", "Choose the name", { stage: "done" })], seats });
    const sheet = () => view.getByRole("dialog", { name: "All work of Shop" });
    const field = () => within(sheet()).getByRole("searchbox") as HTMLInputElement;
    const rows = () => within(sheet()).getAllByRole("listitem");
    const at = () => document.activeElement?.textContent;
    await press("All work (51)");
    fireEvent.change(field(), { target: { value: "step" } });
    await press(/Step number 7/, sheet());
    expect(getUiState().inspectedTaskId).toBe("t7");
    await press("All work (51)");
    expect(field().value).toBe("step");
    expect(at()).toBe("Step number 7Not started");

    await press("Close", sheet());
    await press("All work (51)");
    expect(field().value).toBe("");
    expect(rows()).toHaveLength(40);

    // The keyboard goes on with the first row that has come.
    await press("Show more", sheet());
    expect(at()).toBe("Step number 40Not started");
    // He comes back to all the rows he had, and what is finished still follows with one press.
    await press(/Step number 45/, sheet());
    await press("All work (51)");
    expect(at()).toBe("Step number 45Not started");
    expect(rows()).toHaveLength(50);
    await press("Show 1 finished", sheet());
    expect(at()).toBe("Choose the nameFinished");
    // Far down, and folded when the list opens.
    await press(/Choose the name/, sheet());
    await press("All work (51)");
    expect(at()).toBe("Choose the nameFinished");
  });

  it("all work: what he looks for is shown from its beginning", async () => {
    const { view, press } = await openShop({ tasks, seats });
    await press("All work (6)");
    const list = view.getByRole("dialog").querySelector(".cc-sheet-rows")!;
    list.scrollTop = 300;
    fireEvent.change(view.getByRole("searchbox"), { target: { value: "the" } });
    expect(list.scrollTop).toBe(0);
  });

  it("all work: what is still to do stands open, a finished stage steps back behind its name, and agents are named in his language", async () => {
    const stage = (id: string, title: string, orderIndex: number) => ({
      id, projectId: "p_shop", title, description: "", orderIndex, targetDate: null, status: "planned" as const, createdAt: 1, updatedAt: 1,
    });
    const { view, press } = await openShop({
      locale: "ar",
      seats,
      milestones: [stage("m1", "الأساس", 0), stage("m2", "الواجهة", 1)],
      tasks: [
        task("done", "إعداد المشروع", { milestoneId: "m1", stage: "done" }),
        task("run", "صفحة الإعدادات", { milestoneId: "m2", assignedSeatId: "seat_builder" }),
      ],
    });
    const running = view.getByRole("region", { name: "يعمل الآن" });
    expect(running.textContent).toContain("المنفّذ");
    expect(running.textContent).not.toMatch(/Implement|Builder/);

    await press("كل الأعمال (2)");
    const sheet = view.getByRole("dialog", { name: "كل أعمال Shop" });
    const finished = within(sheet).getByRole("button", { name: /^الأساس.*1 من 1/ });
    const open = within(sheet).getByRole("button", { name: /^الواجهة.*0 من 1/ });
    expect([finished, open].map((button) => button.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
    const names = () => within(sheet).getAllByRole("listitem").map((row) => row.textContent);
    expect(names()).toEqual(["صفحة الإعداداتيعمل الآن"]);
    fireEvent.click(finished);
    expect(names()).toContain("إعداد المشروعأُنجز");
    expect(sheet.textContent).not.toMatch(/Implement|Builder/);
  });

  it("the team: the manager first, whoever works beside him, and a press opens the chat with that agent", async () => {
    const many = [...seats, ...Array.from({ length: 6 }, (_, i) => makeSeat(`seat_x${i}`, `Helper ${i}`, { role: `Trade ${i}`, createdAt: 5 + i }))];
    const { view, press, opened } = await openShop({ tasks, seats: many });
    const team = view.getByRole("region", { name: "Team" });
    const names = () => within(team).getAllByRole("listitem").map((row) => row.textContent);
    expect(names().slice(0, 2)).toEqual(["ManagerFree", "BuilderWorking"]);
    expect(names()).toHaveLength(4);
    await press("The whole team (9)", team);
    expect(names()).toHaveLength(9);
    await press(/Builder/, team);
    expect(getUiState()).toMatchObject({ gmChatScope: "p_shop", activeChatSeatId: "seat_builder" });
    await press(/Manager/, team);
    expect(getUiState()).toMatchObject({ gmChatScope: "p_shop", activeChatSeatId: null });
    expect(opened).toHaveLength(2);
  });

  it("the sentence at the top, the team and all work agree on who works: he, his manager or an agent", async () => {
    const his = task("his", "Publish the page", { stage: "review", reviewLane: "owner" });
    const theirs = task("theirs", "Write the text", { stage: "review", reviewLane: "gm_review" });
    const managerChat = { id: "thr_shop", projectId: "p_shop", status: "active", isArchived: false, updatedAt: 1 };
    const check = async (tasks: TaskItem[], sideBar: object[], says: string, manager: string, states: string[], more: Partial<BoardSnapshot> = {}) => {
      const { view, press, sentence } = await openShop({ tasks, seats, ...more }, {}, sideBar);
      expect(sentence()).toBe(says);
      expect(within(view.getByRole("region", { name: "Team" })).getAllByRole("listitem")[0]!.textContent).toBe(manager);
      await press(`All work (${tasks.length})`);
      expect(within(view.getByRole("dialog")).getAllByRole("listitem").map((row) => row.textContent)).toEqual(states);
      cleanup();
      resetUiStateForTest();
      keptState.clear();
    };
    await check([his], [], "1 thing waits for you. Your team is not working right now.", "ManagerFree", ["Publish the pageWaits for you"]);
    await check([theirs], [], "Waits for the manager's review.", "ManagerFree", ["Write the textWaits for the manager's review"]);
    await check([theirs], [managerChat], "The manager reviews the work.", "ManagerWorking", ["Write the textThe manager reviews it"]);
    // One who asks him something waits.
    await check([theirs], [{ ...managerChat, hasPendingInteraction: true }], "Waits for the manager's review.", "ManagerFree", ["Write the textWaits for the manager's review"]);
    // Beside a question that holds nothing up the agent goes on.
    const beside = { decisions: [{ ...question("d1", "p_shop", "Which color?"), taskId: "run", blocking: false, designOptions: [{ previewPath: "a.png" }, { previewPath: "b.png" }] as never, createdAt: Date.now() }] };
    const run = task("run", "Build the page", { assignedSeatId: "seat_builder" });
    await check([run], [], "1 thing waits for you. Your team works on 1 task right now.", "ManagerFree", ["Build the pageRunning"], {
      ...beside, projects: [{ ...shop, designAutopilot: false }, blog],
    });
  });

  it("nobody at work is left out of the short row", async () => {
    const busy = Array.from({ length: 6 }, (_, i) => makeSeat(`seat_x${i}`, `Helper ${i}`, { role: `Trade ${i}` }));
    const { view } = await openShop({ seats: busy, tasks: busy.map((seat, i) => task(`t${i}`, `Work ${i}`, { assignedSeatId: seat.id })) });
    const team = view.getByRole("region", { name: "Team" });
    expect(within(team).getAllByRole("listitem")).toHaveLength(7);
    expect(within(team).queryByRole("button", { name: /whole team/ })).toBeNull();
  });
});

it("what he bought or allowed for this project is told on its page, also when nothing else can be changed", async () => {
  const bought = { status: "answered" as const, selectedChoices: ["Blue"], answer: "Blue", ownerGate: "financial_spend" as const, answeredAt: Date.now() - 1000 };
  const { view, press } = await openShop({ decisions: [{ ...question("dec_plan", "p_shop", "Buy the plan?"), ...bought }, { ...question("dec_blog", "p_blog", "Buy the name?"), ...bought }] });
  await press("Decided recently");
  const list = view.getByRole("list", { name: "Decided recently" });
  expect(list.textContent).toContain("Buy the plan?");
  expect(list.textContent).not.toContain("Buy the name?");
  await press(/Buy the plan\?/);
  expect(within(list).queryByRole("button", { name: "Green" })).toBeNull();
  await press("Write to the manager");
  // On this page the box goes to the manager of this project.
  expect(document.activeElement).toBe(view.getByRole("textbox", { name: `Message to the manager of ${isolated("Shop")}` }));
});

describe("his words", () => {
  it("go to the manager of this project, and his own answer to a card goes to the card", async () => {
    const { view, press, calls } = await openShop(
      { tasks: [task("t1", "Build the page")], decisions: [question("d1", "p_shop", "Which color?")] },
      {
        tellProjectManager: ({ board }: Server) => ({ threadId: "thr_shop", snapshot: board() }),
        holdOwnerAction: ({ board }: Server) => ({ outcome: "held", snapshot: board({ decisions: [] }) }),
      },
    );
    const box = () => view.getByRole("textbox", { name: `Message to the manager of ${isolated("Shop")}` });
    fireEvent.change(box(), { target: { value: "Start with shoes" } });
    await press("Send");
    expect(calls("tellProjectManager")).toMatchObject([{ projectId: "p_shop", text: "Start with shoes" }]);
    expect(calls("sendExecutiveGmFollowUp")).toEqual([]);

    await press("Something else");
    await press("Answer in my own words");
    fireEvent.change(view.getByRole("textbox", { name: "Your answer" }), { target: { value: "Red" } });
    await press("Send");
    expect(calls("holdOwnerAction")).toMatchObject([{ kind: "answer", id: "d1", manualAnswer: "Red" }]);
    expect(calls("tellProjectManager")).toHaveLength(1);
  });

  it("what he writes to one manager is not in the box of another", async () => {
    const { view } = await openShop({ tasks: [task("t1", "Build the page")] });
    fireEvent.change(view.getByRole("textbox", { name: `Message to the manager of ${isolated("Shop")}` }), { target: { value: "Shoes" } });
    act(() => setSelectedProjectId("p_blog"));
    await settle();
    expect((view.getByRole("textbox", { name: `Message to the manager of ${isolated("Blog")}` }) as HTMLTextAreaElement).value).toBe("");
    act(() => setSelectedProjectId("p_shop"));
    await settle();
    expect((view.getByRole("textbox", { name: `Message to the manager of ${isolated("Shop")}` }) as HTMLTextAreaElement).value).toBe("Shoes");
  });
});

describe("the goal", () => {
  const long = "## Goal\nSell shoes to runners. Then open a second shop.\n- Fast\n- Cheap";
  const withGoal = { projects: [{ ...shop, ultimateGoal: long }, blog], tasks: [task("t1", "Build the page")] };

  it("stands there as one sentence and opens on request", async () => {
    const { view, press } = await openShop(withGoal);
    const goal = view.getByRole("region", { name: "Goal" });
    // There is more of it.
    expect(goal.querySelector("p")!.textContent).toBe("Sell shoes to runners…");
    await press("Read all of it", goal);
    expect(goal.querySelector("p")!.textContent).toBe(long);
  });

  it("one press saves it and plans; when the team reworded it, one press brings his text back", async () => {
    const { view, press, calls } = await openShop(withGoal, {
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
      startGoalAutopilot: ({ changed }: Server) => ({
        snapshot: changed({ ultimateGoal: "Sell running shoes in one shop." }),
        planSummary: { createdMilestones: 1, createdTasks: 3, createdSubtasks: 0 },
      }),
    });
    const goal = () => view.getByRole("region", { name: "Goal" });
    await press("Change", goal());
    expect(document.activeElement).toBe(within(goal()).getByRole("textbox"));
    // One button, and what it does stands beside it.
    expect(within(goal()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Save and plan", "Cancel"]);
    expect(goal().textContent).toContain("Your manager changes the plan to fit your goal.");
    fireEvent.change(within(goal()).getByRole("textbox"), { target: { value: "one shop for runners" } });
    await press("Save and plan", goal());
    expect(calls("updateProjectProfile")).toMatchObject([{ projectId: "p_shop", ultimateGoal: "one shop for runners" }]);
    expect(calls("startGoalAutopilot")).toMatchObject([{ projectId: "p_shop", autoEnhance: true, autoBreakdown: true }]);
    expect(goal().querySelector("p")!.textContent).toBe("Sell running shoes in one shop.");
    await press("Back to my text", goal());
    expect(goal().querySelector("p")!.textContent).toBe("one shop for runners");
    expect(calls("startGoalAutopilot")).toHaveLength(1);
    expect(within(goal()).queryByRole("button", { name: "Back to my text" })).toBeNull();
  });

  it("after saving he sees all of his words, and one press brings back the goal before", async () => {
    const said = vi.spyOn(toast, "success");
    const { view, press, calls } = await openShop(withGoal, {
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
      startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: null }),
    });
    const goal = () => view.getByRole("region", { name: "Goal" });
    await press("Change", goal());
    fireEvent.change(within(goal()).getByRole("textbox"), { target: { value: `${long}\n- And one in Dubai` } });
    await press("Save and plan", goal());
    expect(goal().querySelector("p")!.textContent).toBe(`${long}\n- And one in Dubai`);
    expect(said).toHaveBeenLastCalledWith("Your goal is saved. Your manager studies it, then the team starts.");
    await press("Back to the goal before", goal());
    expect(goal().querySelector("p")!.textContent).toBe(long);
    expect(calls("updateProjectProfile").at(-1)).toMatchObject({ projectId: "p_shop", ultimateGoal: long });
    expect(calls("startGoalAutopilot")).toHaveLength(1);
    expect(within(goal()).queryByRole("button", { name: "Back to the goal before" })).toBeNull();
  });

  it("a goal he has not saved keeps his words, and the page opens at its top with one line that leads to it", async () => {
    const moved = vi.fn();
    Element.prototype.scrollIntoView = moved;
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    const { view, press } = await openShop(withGoal);
    const goal = () => view.getByRole("region", { name: "Goal" });
    const line = () => view.queryByText("You have a goal that is not saved yet.");
    const comeBack = async () => {
      act(() => setActiveTab("focus"));
      await settle();
      moved.mockClear();
      act(() => setActiveTab("plan"));
      await settle();
    };
    await press("Change", goal());
    expect(moved).toHaveBeenCalledTimes(1);
    // While he writes there is nothing above him that moves the page.
    fireEvent.change(within(goal()).getByRole("textbox"), { target: { value: "one shop" } });
    expect(line()).toBeNull();

    await comeBack();
    expect((within(goal()).getByRole("textbox") as HTMLTextAreaElement).value).toBe("one shop");
    expect(moved).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(within(goal()).getByRole("textbox"));
    expect(line()).toBeTruthy();
    await press("Go on with it");
    expect(document.activeElement).toBe(within(goal()).getByRole("textbox"));
    expect(moved).toHaveBeenCalledTimes(1);
    await press("Cancel", goal());
    expect(line()).toBeNull();

    // He only looked, and changed nothing.
    await press("Change", goal());
    await comeBack();
    expect(line()).toBeNull();
    expect(within(goal()).queryByRole("textbox")).toBeNull();
  });

  it("the keyboard goes on at the button that opens the field when he is done with it", async () => {
    const { view, press } = await openShop(withGoal, {
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
      startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: null }),
    });
    const goal = view.getByRole("region", { name: "Goal" });
    const byKey = async (name: string) => {
      within(goal).getByRole("button", { name }).focus();
      await press(name, goal);
      await settle();
    };
    // A page that has just opened does not lead there.
    expect(document.activeElement?.textContent).not.toBe("Change");
    await byKey("Change");
    await byKey("Cancel");
    expect(document.activeElement?.textContent).toBe("Change");
    await byKey("Change");
    fireEvent.change(within(goal).getByRole("textbox"), { target: { value: "one shop" } });
    await byKey("Save and plan");
    expect(document.activeElement?.textContent).toBe("Change");
  });

  it("says that a goal saved after the budget of the day was used up is planned tomorrow", async () => {
    const said = vi.spyOn(toast, "success");
    const { view, press } = await openShop(withGoal, {
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
      startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: null, status: "waits" }),
    });
    const goal = view.getByRole("region", { name: "Goal" });
    await press("Change", goal);
    await press("Save and plan", goal);
    expect(said).toHaveBeenLastCalledWith("Your goal is saved. Today's budget is used up, so your team plans it tomorrow.");
  });

  it("what he wrote stays when it could not be saved or when he looks elsewhere", async () => {
    let works = false;
    const { view, press } = await openShop(withGoal, {
      startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: null }),
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => {
        if (!works) throw new Error("no");
        return { snapshot: changed({ ultimateGoal }) };
      },
    });
    const goal = () => view.getByRole("region", { name: "Goal" });
    await press("Change", goal());
    fireEvent.change(within(goal()).getByRole("textbox"), { target: { value: "one shop" } });
    await press("Save and plan", goal());
    expect((within(goal()).getByRole("textbox") as HTMLTextAreaElement).value).toBe("one shop");
    act(() => setActiveTab("focus"));
    act(() => setActiveTab("plan"));
    await settle();
    expect((within(goal()).getByRole("textbox") as HTMLTextAreaElement).value).toBe("one shop");
    works = true;
    await press("Save and plan", goal());
    expect(goal().querySelector("p")!.textContent).toBe("one shop");
  });

  it.each([
    ["ar", "احفظ وخطّط", "حُفظ هدفك. خطّط فريقك 3 أعمال جديدة، ويبدأ كل عمل بإذنك."],
    ["en", "Save and plan", "Your goal is saved. Your team planned 3 new tasks, and each one starts when you say so."],
  ] as const)("does not say that the team starts where he is asked before every task (%s)", async (locale, save, says) => {
    const said = vi.spyOn(toast, "success");
    const { view, press } = await openShop({ ...withGoal, projects: [{ ...withGoal.projects[0]!, autonomyMode: "supervised" }, blog], locale }, {
      updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
      startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: { createdMilestones: 1, createdTasks: 3, createdSubtasks: 0 } }),
    });
    const goal = view.getByRole("region", { name: locale === "ar" ? "الهدف" : "Goal" });
    await press(locale === "ar" ? "عدّل" : "Change", goal);
    await press(save, goal);
    expect(said.mock.lastCall![0]).toBe(says);
  });

  it.each([
    ["ar", "لا خطة له بعد.", "ضع الخطة", "نفدت ميزانية اليوم، فيخطّط له فريقك غداً.", "لم يبدأ التخطيط. حاول مرة أخرى."],
    ["en", "It has no plan yet.", "Make the plan", "Today's budget is used up, so your team plans it tomorrow.", "Planning did not start. Please try again."],
  ] as const)("a goal without a plan gets one with one press (%s)", async (locale, says, button, tomorrow, failed) => {
    const said = vi.spyOn(toast, "success");
    const complained = vi.spyOn(toast, "error");
    let answer = (_: Server): object => {
      throw new Error("no");
    };
    const { sentence, press, calls, page } = await openShop({ locale }, { startGoalAutopilot: (server: Server) => answer(server) });
    expect(sentence()).toBe(says);
    await press(button, page());
    expect(complained.mock.lastCall![0]).toBe(failed);
    answer = ({ board }) => ({ snapshot: board(), planSummary: null, status: "waits" });
    await press(button, page());
    expect(said.mock.lastCall![0]).toBe(tomorrow);
    answer = ({ board }) => ({ snapshot: board({ tasks: [task("t1", "Build the page")] }), planSummary: null, status: "studying" });
    await press(button, page());
    expect(calls("startGoalAutopilot").at(-1)).toEqual({ projectId: "p_shop", autoEnhance: true, autoBreakdown: true });
    expect(within(page()).queryByRole("button", { name: button })).toBeNull();
  });

  it("a project without a goal asks for it and nothing else", async () => {
    const { view, sentence, press, calls } = await openShop(
      { projects: [{ ...shop, ultimateGoal: "" }, blog] },
      {
        updateProjectProfile: ({ ultimateGoal, changed }: { ultimateGoal: string } & Server) => ({ snapshot: changed({ ultimateGoal }) }),
        startGoalAutopilot: ({ board }: Server) => ({ snapshot: board(), planSummary: null }),
      },
    );
    expect(sentence()).toBe("What is this project for?");
    expect(view.queryByRole("textbox", { name: /Message to/ })).toBeNull();
    expect((view.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(view.getByRole("textbox", { name: "The goal of the project" }), { target: { value: "Sell shoes" } });
    await press("Start");
    expect(calls("startGoalAutopilot")).toHaveLength(1);
    expect(view.getByRole("region", { name: "Goal" }).textContent).toContain("Sell shoes");
  });
});

describe("what is seldom done with a project", () => {
  const openMenu = async (page: Awaited<ReturnType<typeof openShop>>) => {
    fireEvent.click(page.view.getByRole("button", { name: "Project options for Shop" }));
    await settle();
    return page.view.getByRole("dialog");
  };

  it("stands in one menu, and deleting stands apart", async () => {
    const page = await openShop({ projects: [{ ...shop, sourcePath: "C:/shop" }, blog], tasks: [task("t1", "Build")] });
    const menu = await openMenu(page);
    expect(within(menu).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Pin it to the top",
      "Name and folder",
      "Open the folder on the computer",
      "Project settings",
      "Merge it with another project",
      "Hide it",
      "Delete it for good",
    ]);
    expect(within(menu).getByRole("button", { name: "Delete it for good" }).parentElement!.className).toBe("cc-menu-apart");
  });

  it("pinned projects move without dragging", async () => {
    const page = await openShop(
      { projects: [{ ...shop, pinned: true, pinOrder: 1 }, { ...blog, pinned: true, pinOrder: 0 }] as ProjectProfile[], tasks: [task("t1", "Build")] },
      { updateProjectPinOrder: ({ board }: Server) => ({ snapshot: board() }) },
    );
    const menu = await openMenu(page);
    expect(within(menu).getByRole("status").textContent).toBe("Its place among the pinned projects: 2 of 2");
    expect((within(menu).getByRole("button", { name: "Move it down" }) as HTMLButtonElement).disabled).toBe(true);
    await page.press("Move it up", menu);
    expect(page.calls("updateProjectPinOrder")).toMatchObject([{ orderedPinnedIds: ["p_shop", "p_blog"] }]);
    // It stays open for the next step.
    expect(page.view.getByRole("dialog")).toBe(menu);
  });

  it("its settings open on a page of their own; the way back leads to the project", async () => {
    const page = await openShop(
      { tasks: [task("t1", "Build")] },
      { setProjectAutonomy: ({ autonomyMode, changed }: { autonomyMode: ProjectProfile["autonomyMode"] } & Server) => ({ snapshot: changed({ autonomyMode }) }) },
    );
    await page.press("Project settings", await openMenu(page));
    expect(page.view.getByRole("heading", { level: 1 }).textContent).toBe("Settings of Shop");
    const asked = page.view.getByRole("radiogroup", { name: "When your team asks you" });
    expect(within(asked).getByRole("radio", { checked: true }).textContent).toContain("Only when it must be you");
    fireEvent.click(within(asked).getByRole("radio", { name: /Before every task/ }));
    await settle();
    expect(page.calls("setProjectAutonomy")).toMatchObject([{ projectId: "p_shop", autonomyMode: "supervised" }]);
    expect(within(asked).getByRole("radio", { checked: true }).textContent).toContain("Before every task");
    await page.press("Back to Shop");
    expect(page.view.getByRole("heading", { level: 1 }).textContent).toBe("Shop");
  });

  it("the keyboard goes along: to the title of the settings, and back to the title of the project", async () => {
    const page = await openShop({ tasks: [task("t1", "Build")] });
    const use = async (button: HTMLElement) => {
      button.focus();
      await act(async () => button.click());
      const title = page.view.getByRole("heading", { level: 1 });
      await waitFor(() => expect(document.activeElement).toBe(title));
      return title.textContent;
    };
    const menu = await openMenu(page);
    expect(await use(within(menu).getByRole("button", { name: "Project settings" }))).toBe("Settings of Shop");
    expect(await use(page.view.getByRole("button", { name: "Back to Shop" }))).toBe("Shop");
  });

  it("a setting that could not be saved goes back to what counts", async () => {
    const page = await openShop({ tasks: [task("t1", "Build")] }, {
      updateProjectProfile: () => {
        throw new Error("no");
      },
    });
    await page.press("Project settings", await openMenu(page));
    const designs = () => page.view.getByRole("switch", { name: /Show me designs/ });
    expect(designs().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(designs());
    expect(designs().getAttribute("aria-checked")).toBe("true");
    await settle();
    expect(designs().getAttribute("aria-checked")).toBe("false");
  });
});
