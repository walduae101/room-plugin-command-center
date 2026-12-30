// @vitest-environment jsdom
/**
 * A hostile look at the first page (landing 1). Every case says how it should be and fails today:
 * `it.fails` turns red as soon as the defect is gone, then the case becomes an ordinary one.
 * A `return` before the last line means that the situation itself did not come about. That is red too here;
 * make it an `expect` when the case becomes an ordinary one.
 */
import { useMemo } from "react";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { HomePage } from "../src/app/HomePage";
import { KeepFocus } from "../src/app/KeepFocus";
import { applySnapshot, resetUiStateForTest, SETTLE_MS, useBoardUi } from "../src/app/store";
import { keptState } from "../src/app/ui";
import type { HeldAction } from "../src/shared/held-action";
import { findOwnerGate } from "../src/shared/owner-gates";
import { ownerQueue } from "../src/shared/owner-queue";
import {
  detectHoldOrIncompleteEvidence,
  emptyBoardSnapshot,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type PendingInteractionSummary,
  type TakeoverSession,
} from "../src/shared/ui-model";
import { managerChats } from "./manager-chat";
import { makeProject, makeTask } from "./shell-fixture";

const NOW = Date.now();
let boardTime = NOW;

/** Every board is newer than the one before it, as the server sends them. */
function board(patch: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    ...emptyBoardSnapshot(NOW),
    locale: "en",
    gmThreadId: "thr_gm",
    projects: [makeProject("p_nova", "Nova", { ultimateGoal: "A shop", gmThreadId: "thr_nova" })],
    ...patch,
    updatedAt: (boardTime += 1),
  };
}

function question(id: string, prompt: string, patch: Partial<DecisionCard> = {}): DecisionCard {
  return {
    id,
    projectId: "p_nova",
    taskId: null,
    prompt,
    choices: ["Blue", "Red"],
    recommendedChoices: ["Blue"],
    recommendation: "",
    selectionMode: "single",
    allowManual: true,
    category: "general",
    blocking: true,
    designOptions: [],
    appliedChoice: null,
    selectedChoices: [],
    manualAnswer: null,
    status: "open",
    answer: null,
    createdAt: NOW,
    answeredAt: null,
    ...patch,
  } as DecisionCard;
}

function obstacle(patch: Partial<EscalationItem> = {}): EscalationItem {
  return {
    id: "esc_1",
    projectId: "p_nova",
    taskId: "t_1",
    workerThreadId: null,
    level: "human",
    obstacleSummary: "",
    rawDetails: "",
    attempts: [],
    l1Attempts: 1,
    l2Attempts: 1,
    plainSummary: "",
    whyHumanNeeded: "",
    recommendedAction: "",
    choices: [],
    researchStatus: "idle",
    researchThreadId: null,
    researchSolutions: [],
    resolutionSummary: "",
    resolvedBy: "none",
    levelEnteredAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

/** An agent that asked for his own hands an hour ago and has been silent since. */
function handOver(patch: Partial<TakeoverSession> = {}): TakeoverSession {
  const asked = NOW - 3_600_000;
  return {
    id: "tko_1",
    taskId: "t_1",
    projectId: "p_nova",
    threadId: "thr_w1",
    kind: "browser_auth",
    status: "waiting_human",
    summary: "",
    instructionsAr: "سجّل الدخول إلى المتجر",
    instructionsEn: "Sign in to the store",
    targetUrl: null,
    browserTabId: null,
    desktopAppName: null,
    terminalId: null,
    interactionId: null,
    originalVisibility: "hidden",
    ownerNote: "",
    agentError: null,
    createdAt: asked,
    updatedAt: asked,
    resolvedAt: null,
    ...patch,
  };
}

/** The server has taken what he pressed, and keeps it for some seconds in case he wants it back. */
function onItsWay(key: string, patch: Partial<BoardSnapshot>, state: HeldAction["state"] = "held") {
  const act: HeldAction = { key, kind: "answer", state, projectId: "p_nova", label: "", error: null, createdAt: NOW };
  return { outcome: "held", snapshot: board({ ...patch, heldActions: [act] }) };
}

type Handlers = Record<string, (input: never) => unknown>;

function openHome(
  snapshot: BoardSnapshot,
  {
    rpc = {},
    events = async () => [],
    askedCard = null,
    busy = [],
  }: {
    rpc?: Handlers;
    events?: (args: Record<string, unknown>) => Promise<unknown[]>;
    askedCard?: string | null;
    /** Projects with an agent at work. */
    busy?: string[];
  } = {},
) {
  applySnapshot(snapshot, { source: "rpc" });
  const opened = { task: vi.fn(), project: vi.fn(), chat: vi.fn(), newProject: vi.fn(), others: vi.fn() };
  function Host() {
    const ui = useBoardUi();
    const queue = useMemo(() => ownerQueue(ui.snapshot), [ui.snapshot]);
    return (
      <HomePage
        snapshot={ui.snapshot}
        queue={queue}
        askedCard={askedCard}
        place={{}}
        projects={ui.snapshot.projects.filter((p) => !p.hidden)}
        busyProjectIds={new Set(busy)}
        locale={ui.locale}
        onOpenTask={opened.task}
        onOpenResults={vi.fn()}
        onOpenProject={opened.project}
        onReorderPinned={vi.fn()}
        onOpenOtherProjects={opened.others}
        onNewProject={opened.newProject}
        onOpenChat={opened.chat}
        onOpenOrder={opened.chat}
        onWhenAsked={vi.fn()}
        onOpenReport={vi.fn()}
      />
    );
  }
  const view = renderSlot({ component: () => <KeepFocus><Host /></KeepFocus> }, {}, {
    pluginId: "executive-center",
    rpc: { getBoardSnapshot: async () => ({ snapshot: board() }), ...rpc } as never,
    sdk: { threads: { events: { list: events } } } as never,
  });
  const box = () => view.container.querySelector<HTMLTextAreaElement>("form textarea")!;
  return {
    view,
    opened,
    box,
    write: (text: string) => fireEvent.change(box(), { target: { value: text } }),
    enter: () => fireEvent.keyDown(box(), { key: "Enter" }),
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
    button: (name: RegExp | string) => view.getByRole("button", { name }),
  };
}

/** The whole page as Cloudroom loads it, with its header and its notices. */
async function openPage(snapshot: BoardSnapshot, { opensPanel = true, rpc = {} }: { opensPanel?: boolean; rpc?: Handlers } = {}) {
  vi.resetModules();
  const store = await import("../src/app/store");
  const notices = await import("../src/app/notifications-store");
  const module = await import("../app");
  const app = await loadPluginApp(async () => module);
  store.applySnapshot(snapshot, { source: "rpc" });
  store.setActiveTab("focus");
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    rpc: {
      getBoardSnapshot: () => ({ snapshot }),
      getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      ...rpc,
    } as never,
    experimental_openFixedTab: () => opensPanel,
  });
  return {
    app,
    view,
    heading: () => view.container.querySelector(".cc-owner-card-title")?.textContent,
    /** Something new, while he reads the settings. The first page shows the card of a matter itself. */
    notice: async (news: Parameters<typeof notices.pushAwarenessEvent>[0]) => {
      act(() => void store.setActiveTab("settings"));
      act(() => void notices.pushAwarenessEvent({ projectId: "p_nova", projectName: "Nova", ...news }, { skipSound: true }));
      return view.findByRole("button", { name: /^Open:/ }, { timeout: 3_000 });
    },
  };
}

/** A click with the mouse or a finger; `fireEvent.click` alone is one from the keyboard. */
const press = (element: Element) => fireEvent.click(element, { detail: 1 });
const pass = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

describe("answers go where he meant them", () => {
  it("the box stays with the card he writes about while the answer before it is still on its way", async () => {
    const first = question("dec_a", "Which colour?");
    const second = question("dec_b", "Which name?", { choices: ["Nova", "Luna"], recommendedChoices: [], createdAt: NOW + 1 });
    const home = openHome(board({ decisions: [first, second] }), {
      rpc: {
        holdOwnerAction: async () => onItsWay("decision_dec_a", { decisions: [first, second] }),
        sendExecutiveGmFollowUp: async () => ({ ok: true, threadId: "thr_gm", snapshot: board() }),
      },
    });
    press(home.button(/Blue/));
    await pass(SETTLE_MS + 50);
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    home.write("Call it Atlas");
    expect(home.box().getAttribute("aria-label")).toBe("Your answer");

    // It does not reach the team, he has it tried again, and then it does.
    for (const { snapshot } of [
      onItsWay("decision_dec_a", { decisions: [first, second] }, "failed"),
      onItsWay("decision_dec_a", { decisions: [first, second] }, "running"),
      { snapshot: board({ decisions: [{ ...first, status: "answered" }, second] }) },
    ]) {
      act(() => applySnapshot(snapshot));
      expect(home.box().getAttribute("aria-label")).toBe("Your answer");
      expect(home.box().value).toBe("Call it Atlas");
    }
  });

  it("new solutions that slide in under his finger are not chosen by the press meant for the old answer", async () => {
    const task = makeTask("t_1", "p_nova", "Send the reminder", { stage: "blocked" });
    const before = obstacle({ plainSummary: "The reminder does not arrive", choices: ["Try another service", "Leave it out"], researchStatus: "researching" });
    const home = openHome(board({ tasks: [task], escalations: [before] }), {
      rpc: { holdOwnerAction: async () => onItsWay("escalation_esc_1", {}) },
    });
    await pass(SETTLE_MS + 50);
    expect(home.button(/Try another service/)).toBeTruthy();
    const solution = (rank: number, title: string, recommended: boolean) => ({
      rank, title, plainSummary: "", pros: "", cons: "", effort: "", risk: "low" as const, confidence: 80, executionPlan: title, recommended,
    });
    // The research ends at the very moment he presses: three new answers stand where the old ones stood.
    act(() =>
      applySnapshot(
        board({
          tasks: [task],
          escalations: [
            { ...before, researchStatus: "ready", updatedAt: NOW + 1, researchSolutions: [solution(1, "Write a new server", true), solution(2, "Use mail", false), solution(3, "Use the calendar", false)] },
          ],
        }),
      ),
    );
    const underTheFinger = home.view.getByRole("group", { name: "Options" }).querySelector("button")!;
    expect(underTheFinger.textContent).toContain("Write a new server");
    press(underTheFinger);
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
  });

  it("a card that slides in on an empty page is not answered by a press meant for the project below it", async () => {
    const home = openHome(board(), { rpc: { holdOwnerAction: async () => onItsWay("decision_dec_a", {}) } });
    await pass(20);
    act(() => applySnapshot(board({ decisions: [question("dec_a", "Which colour?")] })));
    press(home.button(/Blue/));
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
  });

  it("a second tap on “Start the step” does not tell the agent that he has done it", async () => {
    const tasks = [makeTask("t_1", "p_nova", "Bring the app into the store")];
    const waits = handOver();
    const active = handOver({ status: "human_active", updatedAt: NOW });
    const home = openHome(board({ tasks, takeoverSessions: [waits] }), {
      rpc: {
        markTakeoverHumanActive: async () => ({ session: active, threadId: null, stopUnconfirmed: false, snapshot: board({ tasks, takeoverSessions: [active] }) }),
        holdOwnerAction: async () => onItsWay("takeover_tko_1", { tasks }),
      },
    });
    await pass(SETTLE_MS + 50);
    press(home.button("Start the step"));
    await pass(100);
    // “Done” has moved to the place of the button that he tapped, and is the bright one now.
    expect(home.view.queryByRole("button", { name: "Start the step" })).toBeNull();
    press(home.button("Done"));
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
  });

  it("an answer whose time he still has to write does not go out without it", async () => {
    const card = question("dec_a", "When may the shop close for an hour, to move to the new server?", {
      choices: ["Postpone it until I name a day", "I allow it at the time I write"],
      recommendedChoices: ["Postpone it until I name a day"],
    });
    const home = openHome(board({ decisions: [card] }), {
      rpc: { holdOwnerAction: async () => onItsWay("decision_dec_a", {}) },
    });
    press(home.button("I allow it at the time I write"));
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
    expect(home.box().getAttribute("aria-label")).toBe("Your answer");
    home.write("Friday at 23:00");
    home.enter();
    await pass(20);
    expect(home.calls("holdOwnerAction")).toMatchObject([{ selectedChoices: ["I allow it at the time I write"], manualAnswer: "Friday at 23:00" }]);
  });

  it("his words go to the manager only when he sends them, although the team settled the card while he wrote", async () => {
    const card = question("dec_a", "Which colour?");
    const home = openHome(board({ decisions: [card] }), {
      rpc: { sendExecutiveGmFollowUp: async () => ({ ok: true, threadId: "thr_gm", snapshot: board() }) },
    });
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    home.write("Green, like our");
    act(() => applySnapshot(board({ decisions: [{ ...card, status: "answered", answer: "Blue" }] })));
    // He types on: the field is the same one, and only its label has changed. The page says so, and an Enter for the card does nothing.
    home.write(`${home.box().value} old logo`);
    home.enter();
    await pass(20);
    expect(home.calls("sendExecutiveGmFollowUp")).toEqual([]);
    expect(home.box().value).toContain("Green, like our old logo");
    expect(home.view.container.textContent).toContain("This was settled before your answer arrived. If you send your words now, they go to the manager.");
    await pass(SETTLE_MS + 50);
    home.enter();
    await pass(20);
    expect(home.calls("sendExecutiveGmFollowUp")).toMatchObject([{ prompt: "About “Which colour?”: Green, like our old logo" }]);
  });
});

describe("money, publishing, keys, law and launch are confirmed once more", () => {
  /** Presses one option of a question and tells whether the answer went out without a second look. */
  const sentAtOnce = async (prompt: string, choice: string, other = "Not now") => {
    const card = question("dec_a", prompt, { choices: [choice, other], recommendedChoices: [] });
    const home = openHome(board({ decisions: [card] }), {
      rpc: { holdOwnerAction: async () => onItsWay("decision_dec_a", {}) },
    });
    press([...home.view.getByRole("group", { name: "Options" }).querySelectorAll("button")].find((b) => b.textContent!.includes(choice))!);
    await pass(20);
    const sent = home.calls("holdOwnerAction").length > 0;
    expect(home.view.queryByRole("group", { name: "Confirm" }) === null, choice).toBe(sent);
    cleanup();
    resetUiStateForTest();
    return sent;
  };

  it("an answer that begins with no but buys or publishes something is not a refusal", async () => {
    const sent: string[] = [];
    for (const [prompt, choice] of [
      ["Do we renew the monthly plan for 10 USD?", "No, buy the yearly plan for 99 USD"],
      ["هل نجدد الخطة الشهرية بـ 10 دولارات؟", "لا، نشتري الخطة السنوية بـ 99 دولاراً"],
      ["Shall we publish the app on Google Play today?", "Don't wait, publish it now"],
    ] as const) {
      expect(findOwnerGate(prompt)).not.toBe("none");
      if (await sentAtOnce(prompt, choice)) sent.push(choice);
    }
    expect(sent).toEqual([]);
  });

  it("the page reads a question like the server does: a need for money or a key counts", async () => {
    const sent: string[] = [];
    for (const [prompt, choice] of [
      ["The app needs a paid plan to send messages. Which one?", "Pro, monthly"],
      ["يحتاج التطبيق إلى اشتراك لإرسال الرسائل. أي خطة نأخذ؟", "الخطة الشهرية"],
      ["The payment is overdue. Pay it now?", "Yes"],
      ["The signing key is missing. How do we go on?", "Make a new key"],
    ] as const) {
      expect(findOwnerGate(prompt, "report")).not.toBe("none");
      if (await sentAtOnce(prompt, choice)) sent.push(prompt);
    }
    expect(sent).toEqual([]);
  });

  it("an answer whose real order spends money is confirmed, although its title does not say so", async () => {
    const task = makeTask("t_1", "p_nova", "Send the reminder", { stage: "blocked" });
    const card = obstacle({
      plainSummary: "The reminder does not arrive",
      researchStatus: "ready",
      researchSolutions: [
        { rank: 1, title: "Use the other service", plainSummary: "It is quick", pros: "", cons: "", effort: "", risk: "low", confidence: 80, executionPlan: "Buy the Pro plan of the other service for 49 USD a month and connect it", recommended: true },
      ],
    });
    const home = openHome(board({ tasks: [task], escalations: [card] }), { rpc: { holdOwnerAction: async () => onItsWay("escalation_esc_1", {}) } });
    press(home.button(/Use the other service/));
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
    expect(home.view.getByRole("group", { name: "Confirm" }).textContent).toContain("Buy the Pro plan of the other service for 49 USD a month and connect it");
  });

  it("a yes to the launch of the product is confirmed", async () => {
    const sent: string[] = [];
    for (const [prompt, choice] of [
      ["Is everything ready for the launch?", "Yes, launch it"],
      ["هل نطلق المنتج الآن؟", "نعم"],
      ["The build is ready for Google Play. Send it?", "Yes"],
    ] as const) {
      if (await sentAtOnce(prompt, choice)) sent.push(prompt);
    }
    expect(sent).toEqual([]);
  });

  it("a working agent who asks about money gets the yes only after a second look", async () => {
    const prompt = "Shall I buy the domain nova.app for 12 USD a year?";
    expect(findOwnerGate(prompt)).toBe("financial_spend");
    const interaction: PendingInteractionSummary = {
      id: "int_1", threadId: "thr_w1", taskId: "t_1", projectId: "p_nova", taskTitle: "Set up the site", category: "user_question", pluginId: null, rendererId: null,
      title: "Question", detail: "", availableDecisions: [], createdAt: NOW, expiresAt: null,
      questions: [{ id: "q1", prompt, multiSelect: false, allowFreeText: true, options: [{ id: "yes", label: "Yes, buy it" }, { id: "no", label: "No" }] }] as never,
    };
    const home = openHome(board({ tasks: [makeTask("t_1", "p_nova", "Set up the site")], pendingInteractions: [interaction] }), {
      rpc: { respondPendingInteraction: async () => ({ ok: true, snapshot: board() }) },
    });
    press(home.button("Yes, buy it"));
    await pass(20);
    expect(home.calls("respondPendingInteraction")).toEqual([]);
  });

  it("his own words about money are repeated before they go out", async () => {
    const home = openHome(board({ decisions: [question("dec_a", "Do we buy the domain nova.app for 12 USD a year?", { choices: ["Yes", "No"], recommendedChoices: [] })] }), {
      rpc: { holdOwnerAction: async () => onItsWay("decision_dec_a", {}) },
    });
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    home.write("yes and take 3 years");
    home.enter();
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([]);
    expect(home.view.getByRole("group", { name: "Confirm" }).textContent).toContain("yes and take 3 years");
  });
});

describe("the box shows the reply to his message and nothing else", () => {
  const send = async (home: ReturnType<typeof openHome>, words: string) => {
    home.write(words);
    home.enter();
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  };
  const look = (ms = 4_100) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it("a manager who gets a new chat reports that he is ready before he answers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    // ensureExecutiveGmThread opens a new chat with its own message, which asks for a readiness report.
    const chat = managerChats();
    const home = openHome(board(), {
      events: (args) => chat.list(args as never),
      rpc: {
        sendExecutiveGmFollowUp: async ({ prompt }: { prompt: string }) => {
          chat.hears("You are the manager. Report readiness.", "thr_new");
          chat.says("Ready. I have looked at 16 projects.", "thr_new");
          chat.rests("thr_new");
          chat.hears(prompt, "thr_new");
          return { ok: true, threadId: "thr_new", snapshot: board({ gmThreadId: "thr_new" }) };
        },
      },
    });
    await send(home, "Is Nova finished?");
    await look();
    expect(home.view.container.textContent).not.toContain("Ready. I have looked at 16 projects.");
    chat.says("Yes, Nova is finished.", "thr_new");
    await look();
    expect(home.view.container.textContent).toContain("Yes, Nova is finished.");
  });

  it("what a busy manager writes about his other work is not the reply", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const chat = managerChats();
    chat.begins();
    chat.says("I look at Atlas first.");
    const home = openHome(board(), {
      events: (args) => chat.list(args as never),
      rpc: {
        sendExecutiveGmFollowUp: async ({ prompt }: { prompt: string }) => {
          // His running turn goes on while the message is on its way into it.
          chat.says("Atlas: 3 tests fail.");
          chat.hears(prompt);
          chat.says("Yes, Nova is finished.");
          chat.says("Atlas: the tests pass now.");
          return { ok: true, threadId: "thr_gm", snapshot: board() };
        },
      },
    });
    await send(home, "Is Nova finished?");
    await look();
    expect(home.view.container.textContent).toContain("Yes, Nova is finished.");
    expect(home.view.container.textContent).not.toContain("Atlas: ");
  });

  it("an old message is never shown as the reply when the chat could not be read before sending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const chat = managerChats();
    // He asked the same last Monday.
    chat.hears("Is Nova finished?");
    chat.says("Not yet. On Monday I started Atlas.");
    chat.rests();
    let reads = 0;
    const home = openHome(board(), {
      events: async (args) => {
        reads += 1;
        if (reads === 1) throw new Error("timeout");
        return chat.list(args as never);
      },
      rpc: { sendExecutiveGmFollowUp: async ({ prompt }: { prompt: string }) => (chat.hears(prompt), { ok: true, threadId: "thr_gm", snapshot: board() }) },
    });
    await send(home, "Is Nova finished?");
    await look();
    expect(home.view.container.textContent).not.toContain("On Monday I started Atlas");
  });

  it("a reply that came while he was on another page for a while is shown when he returns", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const chat = managerChats();
    const events = (args: Record<string, unknown>) => chat.list(args as never);
    const rpc = { sendExecutiveGmFollowUp: async ({ prompt }: { prompt: string }) => (chat.hears(prompt), { ok: true, threadId: "thr_gm", snapshot: board() }) };
    const home = openHome(board(), { events, rpc });
    await send(home, "Is Nova finished?");
    home.view.unmount();
    chat.says("Yes, Nova is finished.");
    chat.rests();
    await look(11 * 60_000);
    const again = openHome(board(), { events, rpc });
    await look(60_000);
    expect(again.view.container.textContent).toContain("Yes, Nova is finished.");
  });

  it("the page does not promise a reply it no longer looks for", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    const asked: unknown[] = [];
    const home = openHome(board(), {
      events: async (args) => (asked.push(args), []),
      rpc: { sendExecutiveGmFollowUp: async () => ({ ok: true, threadId: "thr_gm", snapshot: board() }) },
    });
    await send(home, "Is Nova finished?");
    await look(11 * 60_000);
    const before = asked.length;
    await look(10 * 60_000);
    expect(asked.length).toBe(before);
    expect(home.view.container.textContent).not.toContain("The manager's reply appears here.");
  });
});

describe("what he writes is his", () => {
  it("words he adds while the message is on its way stay in the box", async () => {
    const sent = later<{ ok: boolean; threadId: string; snapshot: BoardSnapshot }>();
    const home = openHome(board(), { rpc: { sendExecutiveGmFollowUp: () => sent.promise } });
    home.write("Is Nova finished?");
    home.enter();
    await pass(20);
    home.write("Is Nova finished? And start the menu");
    await act(async () => sent.resolve({ ok: true, threadId: "thr_gm", snapshot: board() }));
    expect(home.box().value).toContain("And start the menu");
  });

  it("a message under way is not offered again after he left the page and came back", async () => {
    const sent = later<{ ok: boolean; threadId: string; snapshot: BoardSnapshot }>();
    const rpc = { sendExecutiveGmFollowUp: () => sent.promise };
    const home = openHome(board(), { rpc });
    home.write("Buy nothing before Monday");
    home.enter();
    await pass(20);
    expect(home.calls("sendExecutiveGmFollowUp")).toHaveLength(1);
    home.view.unmount();
    const again = openHome(board(), { rpc });
    again.enter();
    await pass(20);
    expect(again.calls("sendExecutiveGmFollowUp")).toHaveLength(0);
  });

  it("the cursor stays in the box when a new matter arrives", async () => {
    const first = question("dec_a", "Which colour?");
    const home = openHome(board({ decisions: [first] }), {
      askedCard: "decision_dec_a",
      rpc: { holdOwnerAction: async () => onItsWay("decision_dec_a", { decisions: [first] }) },
    });
    press(home.button(/Blue/));
    await pass(20);
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    home.box().focus();
    home.write("Please also");
    expect(document.activeElement).toBe(home.box());
    act(() => applySnapshot(board({ decisions: [{ ...first, status: "answered" }, question("dec_b", "Which name?")] })));
    await pass(20);
    expect(document.activeElement).toBe(home.box());
  });

  it("he can answer in his own words before he has a project with a goal", async () => {
    const home = openHome(
      board({ projects: [makeProject("p_nova", "Nova")], decisions: [question("dec_a", "What should the app do?", { choices: [], recommendedChoices: [] })] }),
    );
    press(home.button("Write your answer"));
    await pass(20);
    expect(home.box()).toBeTruthy();
  });
});

describe("the card says what is true", () => {
  it("a question nothing waits for does not claim that a task waits for it", () => {
    const home = openHome(board({ decisions: [question("dec_a", "Which colour?")] }));
    expect(home.view.getByRole("region", { name: "Needs you" }).textContent).not.toContain("task waits for it");
  });

  it("a permission for the chat of a manager does not claim that a task waits for it", () => {
    const interaction: PendingInteractionSummary = {
      id: "int_1", threadId: "thr_nova", taskId: null, projectId: "p_nova", taskTitle: null, category: "provider_approval", pluginId: null, rendererId: null,
      title: "Run a command", detail: "npm test", availableDecisions: ["allow_once", "deny"], questions: [], createdAt: NOW, expiresAt: null,
    };
    const home = openHome(board({ pendingInteractions: [interaction] }));
    expect(home.view.getByRole("region", { name: "Needs you" }).textContent).not.toContain("task waits for it");
  });

  it("what he ticks after he began to write goes out with his words", async () => {
    const task = makeTask("t_1", "p_nova", "Send the reminder", { stage: "blocked" });
    const card = obstacle({
      plainSummary: "The reminder does not arrive",
      uiSpec: {
        version: 1,
        archetype: "pre_flight_gate",
        generatedBy: "agent_supplied",
        generatedAt: NOW,
        blocks: [{ type: "checklist_gate", id: "c", title: "Please check", items: [{ id: "sim", label: "The SIM card is in the phone" }] }],
      } as never,
    });
    const home = openHome(board({ tasks: [task], escalations: [card] }), { rpc: { holdOwnerAction: async () => onItsWay("escalation_esc_1", {}) } });
    press(home.button("Write your answer"));
    fireEvent.click(home.view.getByRole("checkbox", { name: /The SIM card is in the phone/ }));
    home.write("It is the second phone");
    home.enter();
    await pass(20);
    expect(home.calls("holdOwnerAction")).toEqual([
      expect.objectContaining({ responsePayload: { checklist: { "The SIM card is in the phone (sim)": true } } }),
    ]);
  });

  it("work that changed after he looked at it is opened again before he can approve it", async () => {
    const work = makeTask("t_1", "p_nova", "Draw the start page", { stage: "review", reviewLane: "owner", updatedAt: NOW });
    const home = openHome(board({ tasks: [work] }));
    expect(home.view.queryByRole("button", { name: "Approve the work" })).toBeNull();
    press(home.button("Open the result"));
    expect(home.button("Approve the work")).toBeTruthy();
    // The team replaces the page while he looks at the old one in the panel beside it.
    act(() => applySnapshot(board({ tasks: [{ ...work, criticSummary: "Another page", updatedAt: NOW + 60_000 }] })));
    expect(home.view.queryByRole("button", { name: "Approve the work" })).toBeNull();
  });

  it("work that failed its check gets no bright approve button, as in the panel beside it", () => {
    // detectHoldOrIncompleteEvidence: such work "must NEVER be presented to a non-technical owner as a ready Approve button".
    const work = makeTask("t_1", "p_nova", "Draw the start page", { stage: "review", reviewLane: "owner", criticVerdict: "revise", criticSummary: "HOLD: the page does not open on the phone." });
    expect(detectHoldOrIncompleteEvidence(work).isHold).toBe(true);
    const home = openHome(board({ tasks: [work] }));
    press(home.button("Open the result"));
    expect(home.view.queryByRole("button", { name: "Approve the work" })).toBeNull();
  });

  it("finished work that did not get into the project is named on the first page", () => {
    const work = makeTask("t_1", "p_nova", "Draw the start page", { stage: "done", progressPct: 100, mergeStatus: "conflict" });
    const home = openHome(
      board({
        tasks: [work],
        mergeQueue: [
          { id: "m_1", projectId: "p_nova", taskId: "t_1", environmentId: "env_1", branchName: "cc/start-page", targetBranch: "main", status: "conflict", conflictFiles: ["app.tsx"], resolverThreadId: null, attempts: 2, checkpointSha: null, lastError: "Both sides changed app.tsx", createdAt: NOW, updatedAt: NOW },
        ],
      }),
    );
    expect(home.view.container.textContent).not.toContain("All work is finished");
  });

  it("a step only he can do is not offered to the team as the bright button", () => {
    // The server leaves such a step with him, whatever the message says (`handoffTaskToAgent`).
    const step = { taskId: "t_1", assignedSeatId: null, humanOnlyJustification: "", humanOnlyReason: null, status: "todo", updatedAt: NOW, createdAt: NOW };
    const subtasks = [
      { ...step, id: "s_1", title: "Prepare the store page", ownerKind: "agent", orderIndex: 0 },
      { ...step, id: "s_2", title: "Accept the terms of service in the Google Play Console", ownerKind: "human", humanOnlyReason: "payment_legal_or_owner_signoff", orderIndex: 1 },
    ] as never;
    const home = openHome(board({ tasks: [makeTask("t_1", "p_nova", "Bring the app into the store")], subtasks }));
    expect(home.button(/^Done: Accept the terms/)).toBeTruthy();
    expect(home.view.queryByRole("button", { name: "Let the team do it" })).toBeNull();
  });

  it("a project with an open question is not called finished", () => {
    const home = openHome(
      board({ tasks: [makeTask("t_1", "p_nova", "Draw the start page", { stage: "done", progressPct: 100 })], decisions: [question("dec_a", "Which name do we launch with?")] }),
    );
    expect(home.view.container.querySelector("[data-project-id='p_nova']")!.textContent).not.toContain("All work is finished");
  });

  it("work that goes on is not called stopped", () => {
    // "Pause" in the menu of a project keeps new work from starting; its agents finish what they began.
    const home = openHome(
      board({
        projects: [makeProject("p_nova", "Nova", { ultimateGoal: "A shop", pausedByOwner: true, pauseReason: "owner" })],
        tasks: [makeTask("t_1", "p_nova", "Draw the start page", { activeThreadId: "thr_w1" })],
      }),
      { busy: ["p_nova"] },
    );
    expect(home.view.container.querySelector("h1")!.textContent).toBe("Nothing waits for you. Work is stopping, 1 project is left.");
  });

  it("the badge in every chat counts what the first page counts", async () => {
    const snapshot = board({
      tasks: [makeTask("t_1", "p_nova", "Upload the pictures", { stage: "backlog", ownerKind: "human", humanOnlyReason: "account_login" } as never)],
      decisions: [question("dec_a", "Which colour?")],
    });
    const waiting = ownerQueue(snapshot).waiting.length;
    expect(waiting).toBe(2);
    const { app } = await openPage(snapshot);
    const badge = renderSlot(app.threadHeaderActions[0]!, {} as never, { rpc: { getBoardSnapshot: () => ({ snapshot }) } as never });
    await pass(20);
    expect(badge.getByRole("button", { name: /Executive Center/ }).getAttribute("aria-label")).toBe(`Executive Center: ${waiting} things wait for you.`);
  });
});

describe("“at work” means that somebody works", () => {
  it("a project whose only agent has waited for his hands for an hour", async () => {
    const task = makeTask("t_1", "p_nova", "Bring the app into the store", { stage: "doing", activeThreadId: "thr_w1", lastHeartbeatAt: NOW - 3_600_000 });
    const page = await openPage(board({ tasks: [task], takeoverSessions: [handOver()] }));
    expect(page.heading()).toBe("Sign in to the store");
    const text = page.view.container.textContent!;
    expect([text.includes("1 project is running."), text.includes("Working on: Bring the app into the store")]).toEqual([false, false]);
  });
});

describe("the work goes on when he wants it to", () => {
  it("what the managers repair does not become his because he stopped the work", () => {
    const tasks = Array.from({ length: 6 }, (_, i) => makeTask(`t_${i}`, "p_nova", `Page ${i}`, { stage: "blocked", lastError: "The build failed" }));
    const nova = makeProject("p_nova", "Nova", { ultimateGoal: "A shop" });
    const home = openHome(board({ projects: [nova], tasks }));
    expect(home.view.container.querySelector("h1")!.textContent).toContain("Nothing waits for you.");
    act(() => applySnapshot(board({ projects: [{ ...nova, pausedByOwner: true, pauseReason: "all" }], tasks })));
    expect(home.view.container.querySelector("h1")!.textContent).toContain("Nothing waits for you.");
  });

  it("the first page says why nothing starts, as the page before it did", () => {
    const wait = { code: "provider_wait", ar: "لا نموذج متاح الآن", en: "No model can run now: every account is used up.", taskIds: [], retryAt: NOW + 3_600_000 } as never;
    const home = openHome(board({ tasks: ["Draw the start page", "Draw the menu"].map((title, i) => makeTask(`t_${i}`, "p_nova", title, { stage: "backlog", startWait: wait })) }));
    expect(home.view.container.querySelector("h1")!.textContent).toContain("Nothing waits for you. Your team is not working right now.");
    expect(home.view.container.textContent).toContain("No model can run now");
  });

  it("he reads that going on spends more than the limit of the day before he does it", async () => {
    const home = openHome(
      board({ projects: [makeProject("p_nova", "Nova", { ultimateGoal: "A shop", pausedByOwner: true, pauseReason: "budget" })] }),
      { rpc: { pauseOrResumeProject: async () => ({ snapshot: board() }) } },
    );
    const told = /limit|budget/i.test(home.view.container.querySelector(".cc-home-status")!.textContent!);
    press(home.button("Resume"));
    await pass(20);
    expect(told || home.calls("pauseOrResumeProject").length === 0).toBe(true);
  });

  it("the projects he stopped together can still be resumed when one of them works again", () => {
    const home = openHome(
      board({
        projects: [
          makeProject("p_nova", "Nova", { ultimateGoal: "A shop" }),
          makeProject("p_atlas", "Atlas", { ultimateGoal: "A map", pausedByOwner: true, pauseReason: "all" }),
          makeProject("p_luna", "Luna", { ultimateGoal: "A diary", pausedByOwner: true, pauseReason: "all" }),
        ],
      }),
    );
    expect(home.view.queryByRole("button", { name: "Resume" })).toBeTruthy();
  });

  it("a project he hid can be found again when every other project has a goal", () => {
    const home = openHome(
      board({ projects: [makeProject("p_nova", "Nova", { ultimateGoal: "A shop" }), makeProject("p_old", "Old", { hidden: true, pausedByOwner: true, pauseReason: "hidden" })] }),
    );
    expect(home.view.queryByRole("button", { name: /Hidden|Projects without a goal|All projects/ })).toBeTruthy();
  });

  it("a question that is being written anew does not come back as put-off work to start at once", async () => {
    const wait = { code: "held", ar: "تنتظر جوابك", en: "Waits for your answer", taskIds: [], retryAt: null, questionId: "dec_a", asked: false } as never;
    const card = question("dec_a", "Which colour?");
    const tasks = [makeTask("t_1", "p_nova", "Draw the start page", { stage: "backlog", startWait: wait }), makeTask("t_2", "p_nova", "Draw the menu", { stage: "backlog", startWait: wait })];
    const home = openHome(board({ decisions: [card], tasks }), {
      rpc: { explainDecision: async () => ({ ok: true, snapshot: board({ decisions: [{ ...card, sentBackAt: Date.now() }], tasks }) }) },
    });
    press(home.button("Something else"));
    press(home.button("I don't understand this"));
    await pass(20);
    expect(home.view.queryByRole("button", { name: "Start now" })).toBeNull();
  });
});

describe("a notice leads to what it is about", () => {
  it.each([
    ["a finished milestone", { kind: "milestone", title: "Milestone complete: First version" }],
    ["a stop because of the budget", { kind: "escalation", title: "The budget of today is used up", reason: "Work goes on tomorrow." }],
  ])("%s does not lead to a question about something else", async (_, news) => {
    const page = await openPage(board({ decisions: [question("dec_a", "Which colour?")], tasks: [makeTask("t_1", "p_nova", "Draw the start page")] }));
    press(await page.notice(news));
    await pass(20);
    // The page of the project says what happened in it.
    expect(page.view.queryByRole("heading", { name: "Nova", level: 1 })).toBeTruthy();
  });

  it("news of no project does not lead to whatever question belongs to no project", async () => {
    const page = await openPage(board({ decisions: [question("dec_a", "Which project comes first?", { projectId: null })] }));
    const inspect = await page.notice({ kind: "harness", projectId: null, projectName: "Executive Center", title: "No model can run now", reason: "All accounts are used up." });
    press(inspect);
    await pass(20);
    expect(document.activeElement?.textContent ?? "").not.toContain("Which project comes first?");
  });

  it("a second notice about the same matter shows it again", async () => {
    const tasks = [makeTask("t_1", "p_nova", "Sign the app", { stage: "blocked" }), makeTask("t_2", "p_nova", "Draw the menu", { stage: "review", reviewLane: "owner" })];
    const page = await openPage(board({ tasks, escalations: [obstacle({ plainSummary: "The app needs a name." })] }));
    press(await page.notice({ kind: "escalation", taskId: "t_1", title: "Nova needs you", key: "escalation_esc_1" }));
    await pass(20);
    expect(page.heading()).toBe("Sign the app");
    press(page.view.getByRole("button", { name: "Next" }));
    await pass(20);
    expect(page.heading()).toBe("Draw the menu");
    press(await page.notice({ kind: "escalation", taskId: "t_1", title: "The 3 best solutions are ready", key: "escalation_esc_1" }));
    await pass(20);
    expect(page.heading()).toBe("Sign the app");
  });

  it("a result opens over the page where the app has no panel beside it, and he can approve what he has seen", async () => {
    const page = await openPage(board({ tasks: [makeTask("t_1", "p_nova", "Draw the start page", { stage: "review", reviewLane: "owner" })] }), { opensPanel: false });
    const cards = () => page.view.getByRole("region", { name: "Needs you" });
    expect(within(cards()).queryByRole("button", { name: "Approve the work" })).toBeNull();
    press(page.view.getByRole("button", { name: "Open the result" }));
    await pass(20);
    expect(page.view.inspection.experimental_fixedTabOpenCalls).toHaveLength(1);
    expect(page.view.getByRole("dialog", { name: "The details of this work" }).textContent).toContain("Draw the start page");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(20);
    expect(page.view.queryByRole("dialog")).toBeNull();
    expect(cards().textContent).not.toContain("The result could not be opened.");
    expect(within(cards()).getByRole("button", { name: "Approve the work" })).toBeTruthy();
  });
});

describe("with a screen reader or the keyboard", () => {
  it("the first page has a main heading", () => {
    const home = openHome(board());
    expect(home.view.queryByRole("heading", { level: 1 })).toBeTruthy();
  });

  const staysWithTheCards = async (after: string, prompt: string, presses: ReadonlyArray<string | RegExp>) => {
    const first = question("dec_a", prompt, prompt.startsWith("Buy") ? { choices: ["Yes, buy it", "No"], recommendedChoices: [] } : {});
    const more = after === "the last answer" ? [] : [question("dec_b", "Which name?", { createdAt: NOW + 1 })];
    const home = openHome(board({ decisions: [first, ...more] }), {
      rpc: {
        holdOwnerAction: async () => onItsWay("decision_dec_a", { decisions: [first, ...more] }),
        remindMeLater: async () => ({
          snapshot: board({ decisions: [first, ...more], postponed: [{ key: "decision_dec_a", since: NOW, until: NOW + 7_200_000 }] }),
        }),
      },
    });
    for (const name of presses) {
      const button = home.button(name);
      button.focus();
      expect(document.activeElement).toBe(button);
      fireEvent.click(button);
      await pass(20);
    }
    expect(document.activeElement).not.toBe(document.body);
  };

  it.each([
    ["an answer that has to be confirmed", "Buy the domain?", ["Yes, buy it"]],
    ["an answer", "Which colour?", [/^Blue/]],
    ["“Remind me in 2 hours”", "Which colour?", ["Something else", "Later", "Remind me in 2 hours"]],
    ["“Cancel” under an answer in his own words", "Which colour?", ["Something else", "Answer in my own words", "Cancel"]],
  ])("the focus stays with the cards after %s", staysWithTheCards);

  it("the focus stays with the cards after the last answer", () => staysWithTheCards("the last answer", "Which colour?", [/^Blue/]));

  it("the focus stays near when he takes the stop back", async () => {
    const home = openHome(board());
    home.button("Stop").focus();
    fireEvent.click(home.button("Stop"));
    fireEvent.click(home.button("Back"));
    await pass();
    expect(document.activeElement).not.toBe(document.body);
  });
});
