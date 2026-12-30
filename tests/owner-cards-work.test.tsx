// @vitest-environment jsdom
/**
 * Every card of the first page but questions and obstacles: what a working agent wants to do, the step that
 * needs the owner's own hands, finished work, steps of his own, work that stands still. And the frame that
 * shows one of them at a time.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { useState } from "react";
import Database from "better-sqlite3";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { HomePage } from "../src/app/HomePage";
import { noticeWords } from "../src/app/NotificationCenter";
import { nameOf } from "../src/app/OwnerCards";
import { LaterMatters } from "../src/app/QuietFolds";
import { applySnapshot, resetUiStateForTest, SETTLE_MS, useBoardUi } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import type { OwnerAct } from "../src/server/held-actions";
import { classifyPendingInteraction } from "../src/server/interaction-bridge";
import { requestAgentTakeoverHandoff, takeOverTaskLive } from "../src/server/takeover";
import { waitReason } from "../src/server/task-start";
import { FIELD_LIMITS } from "../src/shared/field-limits";
import { heldKey, UNDO_MS } from "../src/shared/held-action";
import { ownerQueue } from "../src/shared/owner-queue";
import { evaluateHumanOnlyClaim, TAKEOVER_KINDS } from "../src/shared/ui-model";
import type { BoardLocale, BoardSnapshot, PendingInteractionSummary, TakeoverKind, TaskItem } from "../src/shared/ui-model";

const NOVA = "proj_nova";
type Handlers = Record<string, (input: never) => unknown>;
type Desk = ReturnType<typeof newDesk>;

/** The board as the server keeps it, and the open requests of the agents beside it. */
function newDesk(locale: BoardLocale = "en", db = new ExecutiveCenterDb(new Database(":memory:"))) {
  db.syncProjects([
    { id: NOVA, name: "Nova" },
    { id: "proj_atlas", name: "Atlas" },
  ]);
  db.setLocale(locale);
  let requests: PendingInteractionSummary[] = [];
  return {
    db,
    board: (): BoardSnapshot => ({ ...db.getSnapshot(), pendingInteractions: requests }),
    task: (title: string, patch: Partial<TaskItem> = {}, projectId = NOVA): TaskItem => {
      const { ownerKind = "agent", ...rest } = patch;
      const made = db.createTask({ projectId, title, ownerKind });
      return Object.keys(rest).length > 0 ? db.updateTask(made.id, rest, "owner") : made;
    },
    /** What an agent asks for, in the words the real server makes of it. */
    request: (
      payload: object,
      {
        id = "int_1",
        task = null as TaskItem | null,
        projectId = NOVA as string | null,
        origin = null as object | null,
        /** The server adds it to what only he may allow. */
        ownerGate = undefined as PendingInteractionSummary["ownerGate"],
      } = {},
    ) => {
      const summary = classifyPendingInteraction(
        { id, status: "pending", createdAt: Date.now(), origin, payload },
        { threadId: `thr_${id}`, taskId: task?.id ?? null, projectId: task?.projectId ?? projectId, taskTitle: task?.title ?? null },
      );
      requests = [...requests, { ...summary!, ...(ownerGate ? { ownerGate } : {}) }];
      return summary!;
    },
    settled: (id: string) => {
      requests = requests.filter((r) => r.id !== id);
    },
    /** The seconds in which he could take it back are over: the server does what he pressed. */
    carryOut: () => {
      for (const { key, act } of db.claimDueActions(Date.now() + UNDO_MS)) {
        carryOut(db, act as OwnerAct);
        db.dropHeldAction(key);
      }
    },
  };
}

const forTheTeam = { ownerKind: "agent", humanOnlyReason: null, humanOnlyJustification: "" } as const;

/** The steps that only he can do stay with him, whoever has the task. */
function handOver(db: ExecutiveCenterDb, taskId: string): void {
  for (const step of db.getSnapshot().subtasks) {
    if (step.taskId !== taskId || step.ownerKind !== "human" || step.status === "done") continue;
    if (!evaluateHumanOnlyClaim({ ...step, requireJustification: false }).allowed) db.updateSubtask(step.id, forTheTeam);
  }
  db.updateTask(taskId, forTheTeam, "owner");
}

/** What comes of a press, as far as the board shows it. */
function carryOut(db: ExecutiveCenterDb, act: OwnerAct): void {
  if (act.kind === "approve" || act.kind === "done") db.updateTask(act.id, { stage: "done", progressPct: 100 }, "owner");
  if (act.kind === "changes") db.updateTask(act.id, { stage: "doing" }, "owner");
  if (act.kind === "step_done") db.updateSubtask(act.id, { status: "done" });
  if (act.kind === "hand_over") handOver(db, act.id);
  if (act.kind === "hand_back") {
    const note = act.note === undefined ? {} : { ownerNote: act.note };
    db.updateTakeoverSession(act.id, { status: "resumed", resolvedAt: Date.now(), ...note });
  }
}

/** The card that a press settles. */
const HELD_AS: Partial<Record<OwnerAct["kind"], (id: string) => string>> = {
  approve: heldKey.review,
  changes: heldKey.review,
  done: heldKey.ownStep,
  hand_over: heldKey.ownStep,
  to_manager: heldKey.review,
  step_done: heldKey.step,
  hand_back: heldKey.handBack,
};

/** What the server does with his answers, as far as the board shows it. */
function serverOf(desk: Desk): Handlers {
  const { db } = desk;
  const answer = (change: () => unknown) => {
    change();
    return { snapshot: desk.board() };
  };
  return {
    holdOwnerAction: async (act: Exclude<OwnerAct, { kind: "new_project" }>) => {
      const key = HELD_AS[act.kind]!(act.id);
      const held = db.holdAction({ key, kind: act.kind, projectId: NOVA, label: "", act, dueAt: Date.now() + UNDO_MS, createdAt: Date.now() });
      return { outcome: held ? "held" : "taken", snapshot: desk.board() };
    },
    remindMeLater: async ({ key, until }: { key: string; until: number }) => answer(() => db.postponeMatter(key, until)),
    getBoardSnapshot: async () => ({ snapshot: desk.board() }),
    respondPendingInteraction: async ({ interactionId }: { interactionId: string }) => answer(() => desk.settled(interactionId)),
    markTakeoverHumanActive: async ({ takeoverId }: { takeoverId: string }) => {
      const session = db.updateTakeoverSession(takeoverId, { status: "human_active" })!;
      return { session, threadId: session.threadId, stopUnconfirmed: false, snapshot: desk.board() };
    },
    dispatchTask: async ({ taskId }: { taskId: string }) => answer(() => db.updateTask(taskId, { stage: "doing", blockedKind: "none", blockedReason: "", lastError: null }, "owner")),
  };
}

function openHome(desk: Desk, { rpc = {}, askedCard = null }: { rpc?: Handlers; askedCard?: string | null } = {}) {
  let ask: (key: string | null) => void = () => undefined;
  const onOpenTask = vi.fn();
  function Host() {
    const ui = useBoardUi();
    const [asked, setAsked] = useState(askedCard);
    ask = setAsked;
    return (
      <HomePage
        snapshot={ui.snapshot}
        queue={ownerQueue(ui.snapshot)}
        askedCard={asked}
        place={{}}
        projects={ui.snapshot.projects.filter((p) => !p.hidden)}
        busyProjectIds={NOBODY_WORKS}
        locale={ui.locale}
        onOpenTask={onOpenTask}
        onOpenResults={vi.fn()}
        onOpenProject={vi.fn()}
        onReorderPinned={vi.fn()}
        onOpenOtherProjects={vi.fn()}
        onNewProject={vi.fn()}
        onOpenChat={vi.fn()}
        onOpenOrder={vi.fn()}
        onWhenAsked={vi.fn()}
        onOpenReport={vi.fn()}
      />
    );
  }
  applySnapshot(desk.board(), { source: "rpc" });
  const view = renderSlot({ component: Host }, {}, {
    pluginId: "executive-center",
    rpc: { ...serverOf(desk), ...rpc } as never,
    sdk: { threads: { events: { list: async () => [] } } } as never,
  });
  const frame = () => view.getByRole("region", { name: /^(?:Needs you|يحتاجك)$/ });
  const card = () => within(frame());
  return {
    view,
    onOpenTask,
    frame,
    card,
    /** Nothing waits for him: the card is gone. */
    empty: () => view.queryByRole("region", { name: /^(?:Needs you|يحتاجك)$/ }) === null,
    text: () => frame().textContent ?? "",
    title: () => card().getByRole("heading", { level: 2 }).textContent,
    button: (name: string | RegExp) => card().getByRole("button", { name }),
    maybe: (name: string | RegExp) => card().queryByRole("button", { name }),
    /** The writing box of the page. */
    box: (name: string | RegExp) => view.getByRole("textbox", { name }) as HTMLTextAreaElement,
    /** Opens the fold with the other ways, and gives the one with this name. */
    other: (name: string | RegExp) => {
      const fold = card().getByRole("button", { name: /^(?:Something else|شيء آخر)$/ });
      if (fold.getAttribute("aria-expanded") !== "true") fireEvent.click(fold);
      const later = /Remind|ذكّرني/.test(String(name)) && card().getByRole("button", { name: /^(?:Later|لاحقاً)$/ });
      if (later && later.getAttribute("aria-expanded") !== "true") fireEvent.click(later);
      return card().getByRole("button", { name });
    },
    /** What reached the server, in the order it arrived. */
    sent: () => view.rpcCalls.filter((c) => c.method !== "getBoardSnapshot").map((c) => [c.method, c.input]),
    ask: (key: string | null) => act(() => ask(key)),
    /** A newer board from the server while he looks at the page. */
    news: () => act(() => void applySnapshot(desk.board(), { source: "realtime" })),
  };
}

const NOBODY_WORKS: ReadonlySet<string> = new Set();
/** Long enough that a click is meant for the card as it stands now. */
const pause = () => vi.setSystemTime(Date.now() + SETTLE_MS + 1);
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
/** A click with the mouse or a finger; `fireEvent.click` alone is one from the keyboard. */
const press = async (element: Element) => {
  fireEvent.click(element, { detail: 1 });
  await settle();
};
/** The second click of a double click, on whatever stands there by then. */
const pressAgain = async (element: Element) => {
  fireEvent.click(element, { detail: 2 });
  await settle();
};
const told = (kind: "success" | "info" | "warning" | "error") => vi.mocked(toast[kind]).mock.calls.map(([text]) => text);
/** The words are still in one of the places where he left them. */
const kept = (words: string) => [...keptState.values()].some((v) => typeof v === "string" && v.includes(words));
/** A press that the server holds until he can no longer take it back. */
const held = (kind: OwnerAct["kind"], id: string, more: object = {}) => ["holdOwnerAction", { kind, id, ...more }];

const command = (line: string, more: object = {}) => ({ kind: "approval", subject: { kind: "command", command: line, cwd: "/work/nova" }, ...more });

beforeEach(() => {
  // The clock stands still between two clicks, so nothing here depends on how busy the computer is.
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const kind of ["success", "info", "warning", "error"] as const) vi.spyOn(toast, kind).mockImplementation(() => "");
});

afterEach(() => {
  const praise = told("success");
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetUiStateForTest();
  keptState.clear();
  // The page shows what he did and lets him take it back. A notice is for what did not work, and for a
  // permission: that is given at once and leaves nothing on the page.
  const permission = ["You allowed it.", "You refused it.", "سمحت بالطلب.", "رفضت الطلب."];
  expect(praise.filter((text) => !permission.includes(text as string))).toEqual([]);
});

describe("a second click decides nothing he has not seen", () => {
  it("does not approve finished work that is only being opened", async () => {
    const desk = newDesk();
    const work = desk.task("Draw the menu", { stage: "review", reviewLane: "owner" });
    const home = openHome(desk);
    expect(home.maybe("Approve the work")).toBeNull();
    const [first] = home.card().getAllByRole("button");
    await press(home.button("Open the result"));
    // Whatever stands where he pressed, now that the card has changed.
    await pressAgain(home.card().getAllByRole("button")[0]!);
    expect(first!.textContent).toBe("Open the result");
    await pressAgain(home.button("Approve the work"));
    expect(home.sent()).toEqual([]);
    expect(home.onOpenTask).toHaveBeenCalledWith(work.id);

    pause();
    await press(home.button("Approve the work"));
    expect(home.sent()).toEqual([held("approve", work.id)]);
    expect(home.empty()).toBe(true);
  });

  it("does not hand the work back to the agent when he only starts the step", async () => {
    const desk = newDesk();
    const work = desk.task("Sign in to the store", { stage: "doing", activeThreadId: "thr_sign" });
    const session = desk.db.createTakeoverSession({ projectId: NOVA, taskId: work.id, threadId: "thr_sign", kind: "browser_auth", summary: "", instructionsEn: "Sign in to the store" });
    const home = openHome(desk);
    await press(home.button("Start the step"));
    await pressAgain(home.button("Done"));
    expect(home.sent()).toEqual([["markTakeoverHumanActive", { takeoverId: session.id }]]);

    pause();
    await press(home.button("Done"));
    expect(home.sent().slice(1)).toEqual([held("hand_back", session.id)]);
  });

  it("does not tick the step that moves up into the place of the one he ticked", async () => {
    const desk = newDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    const [read, sign] = ["Read the contract", "Sign the contract", "Send the contract"].map((title) =>
      desk.db.createSubtask({ taskId: work.id, title, ownerKind: "human" }),
    );
    const home = openHome(desk);
    await press(home.button("Done: Read the contract"));
    await pressAgain(home.button("Done: Sign the contract"));
    expect(home.sent()).toEqual([held("step_done", read!.id)]);

    pause();
    await press(home.button("Done: Sign the contract"));
    expect(home.sent().slice(1)).toEqual([held("step_done", sign!.id)]);
  });

  it("does not answer the card that comes after the one he puts off", async () => {
    const desk = newDesk();
    desk.request(ask({ id: "q1", prompt: "Which font?", options: [option("a", "Classic"), option("b", "Modern")] }), { id: "int_1" });
    vi.setSystemTime(Date.now() + 1);
    desk.request(command("npm run build"), { id: "int_2" });
    const home = openHome(desk);
    expect(home.title()).toBe("Which font?");
    await press(home.other("Remind me in 2 hours"));
    expect(home.text()).toContain("npm run build");
    await pressAgain(home.button("Allow once"));
    expect(home.sent()).toEqual([["remindMeLater", { key: "interaction_int_1", until: Date.now() + 2 * 3_600_000 }]]);

    pause();
    await press(home.button("Allow once"));
    expect(home.sent().slice(1)).toEqual([
      ["respondPendingInteraction", { threadId: "thr_int_2", interactionId: "int_2", category: "provider_approval", decision: "allow_once" }],
    ]);
  });
});

const approval = (subject: object, more: object = {}) => ({ kind: "approval", subject, ...more });
const computerUse = {
  origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
  payload: { title: "Allow this thread to use Computer Use?", data: { app: { name: "Photoshop" }, tool: "left_click", purpose: "Export the logo" } },
};

describe("an agent asks for permission in the middle of its work", () => {
  it.each([
    ["en", "The agent wants to run this command", "Allow once", "Refuse", "Allow for this whole chat", "Draw the menu"],
    ["ar", "يريد الوكيل تنفيذ هذا الأمر", "اسمح مرة", "ارفض", "اسمح لهذه المحادثة كلها", "Draw the menu"],
  ] as const)("shows the whole command and suggests nothing (%s)", async (locale, title, allow, refuse, whole, work) => {
    const desk = newDesk(locale);
    desk.request(command("npm test", { reason: "to check the menu" }), { task: desk.task("T2.1: Draw the menu") });
    const home = openHome(desk);
    expect(home.title()).toBe(title);
    expect(home.text()).toContain("npm test (/work/nova) — to check the menu");
    expect(home.text()).toContain(work);
    expect(home.text()).not.toMatch(/T2\.1|approval/i);
    // Two equal buttons: neither is the bright one.
    expect(home.button(allow).className).toBe(home.button(refuse).className);
    expect(home.frame().querySelector(".cc-answer-main")).toBeNull();
    expect(home.maybe(whole)).toBeNull();
    expect(home.other(whole)).toBeTruthy();

    await press(home.button(refuse));
    expect(home.sent()).toEqual([
      ["respondPendingInteraction", { threadId: "thr_int_1", interactionId: "int_1", category: "provider_approval", decision: "deny" }],
    ]);
    expect(home.empty()).toBe(true);
    expect(told("success")).toEqual([locale === "ar" ? "رفضت الطلب." : "You refused it."]);
  });

  it.each([
    ["en", "live_public_release", "This changes what people see or use. It does not happen without your yes.", "Allow once", "Yes, do it", "You allowed it."],
    ["ar", "live_public_release", "هذا يغيّر ما يراه الناس أو يستخدمونه، ولا يحدث بلا موافقتك.", "اسمح مرة", "نعم، نفّذه", "سمحت بالطلب."],
    ["en", "approval", "Only you decide this.", "Allow once", "Yes, do it", "You allowed it."],
  ] as const)("asks once more before it allows what only he may allow (%s: %s)", async (locale, ownerGate, why, allow, yes, done) => {
    const desk = newDesk(locale);
    desk.request(command("npm publish --access public"), { ownerGate });
    const home = openHome(desk);
    await press(home.button(allow));
    expect(home.sent()).toEqual([]);
    const confirm = home.card().getByRole("group", { name: /^(?:Confirm|تأكيد)$/ });
    expect(confirm.textContent).toContain(why);
    expect(confirm.textContent).toContain("npm publish --access public");
    pause();
    await press(home.button(yes));
    expect(home.sent()).toEqual([
      ["respondPendingInteraction", { threadId: "thr_int_1", interactionId: "int_1", category: "provider_approval", decision: "allow_once" }],
    ]);
    expect(told("success")).toEqual([done]);
  });

  it("allows once, or for the whole chat when he looks for that", async () => {
    const decide = async (more: object, choose: (home: ReturnType<typeof openHome>) => HTMLElement) => {
      const desk = newDesk();
      desk.request(command("npm test", more));
      const home = openHome(desk);
      await press(choose(home));
      const decision = (home.sent()[0]![1] as { decision: string }).decision;
      cleanup();
      resetUiStateForTest();
      return decision;
    };
    expect(await decide({}, (home) => home.button("Allow once"))).toBe("allow_once");
    expect(await decide({}, (home) => home.other("Allow for this whole chat"))).toBe("allow_for_session");
    // The agent offers nothing smaller: then the button says so.
    const only = { availableDecisions: ["allow_for_session", "deny"] };
    expect(await decide(only, (home) => home.button("Allow for this chat"))).toBe("allow_for_session");
  });

  /** Nothing on the card allows the request: he reads it in the chat, or refuses it. */
  const onlyInTheChat = async (home: ReturnType<typeof openHome>, id = "int_1") => {
    home.other("Open the agent's chat");
    expect(home.maybe(/allow/i)).toBeNull();
    expect(home.text()).toContain("This is not the whole request.");
    await press(home.button("Read all of it"));
    expect(home.view.navigateCalls).toEqual([{ method: "toThread", threadId: `thr_${id}`, options: { split: true } }]);
    expect(home.sent()).toEqual([]);
    await press(home.button("Refuse"));
    expect(home.sent()).toEqual([
      ["respondPendingInteraction", { threadId: `thr_${id}`, interactionId: id, category: "provider_approval", decision: "deny" }],
    ]);
  };

  it("does not let him allow a command that is cut", async () => {
    const desk = newDesk();
    const long = `node publish.js ${"--file page.html ".repeat(30)}--delete-everything`;
    desk.request(command(long));
    const home = openHome(desk);
    expect(home.text()).toContain("node publish.js");
    expect(home.text()).not.toContain("--delete-everything");
    await onlyInTheChat(home);
  });

  it.each([
    ["a request without a word about what it is", approval({})],
    ["a file change that names no file", approval({ kind: "file_change" })],
    ["a wider permission, of which the board knows only the tool", approval({ kind: "permission_grant", toolName: "WebFetch" })],
    ["a request that offers no way to allow it", command("npm test", { availableDecisions: ["deny"] })],
  ])("does not let him allow %s", async (_what, payload) => {
    const desk = newDesk();
    desk.request(payload);
    await onlyInTheChat(openHome(desk));
  });

  it.each([
    ["en", "The team wants to use \u2068Photoshop\u2069 on your computer", "Open the chat and finish it there"],
    ["ar", "يريد الفريق استعمال \u2068Photoshop\u2069 على جهازك", "افتح المحادثة وأكملها هناك"],
  ] as const)("leads to the chat when an agent wants to control the computer (%s)", async (locale, title, chat) => {
    // Cloudroom takes this answer only from its own card in the chat, so a button here could never work.
    const desk = newDesk(locale);
    desk.request(computerUse.payload, { origin: computerUse.origin });
    const home = openHome(desk);
    expect(home.title()).toBe(title);
    // The buttons over there are English on every board, so the card names them as they are.
    expect(home.text()).toContain("Allow for this thread");
    expect(home.text()).toContain("Deny");
    expect(home.text()).not.toMatch(/left_click|Tool:|Purpose:|Computer Use|Export the logo/);
    expect(home.maybe(/allow|refuse|اسمح|ارفض/i)).toBeNull();
    await press(home.button(chat));
    expect(home.view.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_int_1", options: { split: true } }]);
    expect(home.sent()).toEqual([]);
  });

  it("leads to the chat for a step that another plugin shows there", async () => {
    const desk = newDesk();
    desk.request({ title: "Save the key of the shop" }, { origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-form" } });
    const home = openHome(desk);
    expect(home.title()).toBe("The agent needs a step from you in its chat");
    expect(home.text()).toContain("Save the key of the shop");
    expect(home.text()).not.toMatch(/thread pane|secrets step/);
    await press(home.button("Open the chat and finish it there"));
    expect(home.view.navigateCalls).toHaveLength(1);
  });

  it("says in plain words what every kind of request is about", () => {
    const requests: [payload: object, origin?: object][] = [
      [command("npm test")],
      [approval({ kind: "file_change", paths: ["menu.html"] })],
      [approval({ kind: "tool_use", tool: "mcp__github__create_issue", args: { title: "Menu" } })],
      [approval({ kind: "plan", plan: "1. Draw 2. Print" })],
      [approval({ kind: "permission_grant", toolName: "WebFetch" })],
      [approval({})],
      [computerUse.payload, computerUse.origin],
      [{ data: {} }, computerUse.origin],
      [{}, { kind: "plugin", pluginId: "secrets", rendererId: "x" }],
    ];
    for (const locale of ["en", "ar"] as const) {
      const titles = requests.map(([payload, origin = null]) => {
        const desk = newDesk(locale);
        desk.request(payload, { origin });
        const title = openHome(desk).title()!;
        cleanup();
        resetUiStateForTest();
        return title;
      });
      expect(new Set(titles).size).toBe(titles.length);
      for (const title of titles) {
        expect(title).toMatch(locale === "ar" ? /الوكيل|الفريق/ : /^The (?:agent|team) /);
        expect(title).not.toMatch(/approval|grant|required|computer use|secrets|mcp/i);
      }
    }
  });
});

const ask = (...questions: object[]) => ({ kind: "user_question", questions });
const option = (value: string, label: string, description?: string) => ({ value, label, ...(description ? { description } : {}) });

describe("an agent asks something in the middle of its work", () => {
  it("one press answers one question, and every option says what it means", async () => {
    const desk = newDesk();
    const work = desk.task("Draw the menu");
    desk.request(ask({ id: "q1", prompt: "Which font?", options: [option("serif", "Classic", "Like a printed book"), option("sans", "Modern")] }), { task: work });
    const home = openHome(desk);
    expect(home.title()).toBe("Which font?");
    expect(home.text()).toContain("Draw the menu");
    expect(home.button(/^Classic/).textContent).toContain("Like a printed book");
    await press(home.button("Modern"));
    expect(home.sent()).toEqual([
      ["respondPendingInteraction", { threadId: "thr_int_1", interactionId: "int_1", category: "user_question", answers: { q1: { selected: ["sans"] } } }],
    ]);
    expect(home.empty()).toBe(true);
  });

  it("takes his own words from the writing box, where the agent accepts them", async () => {
    const desk = newDesk();
    desk.task("Draw the menu");
    desk.request(ask({ id: "q1", prompt: "Which font?", options: [option("a", "Classic"), option("b", "Modern")] }));
    const home = openHome(desk);
    await press(home.other("Answer in my own words"));
    fireEvent.change(home.box("Your answer"), { target: { value: "The one of our old logo" } });
    await press(home.view.getByRole("button", { name: "Send" }));
    expect(home.sent()).toEqual([
      [
        "respondPendingInteraction",
        { threadId: "thr_int_1", interactionId: "int_1", category: "user_question", answers: { q1: { selected: [], freeText: "The one of our old logo" } } },
      ],
    ]);
    expect(home.box("Message to the manager").value).toBe("");
  });

  it("does not offer his own words where the agent takes only one of its options", () => {
    const desk = newDesk();
    desk.request(ask({ id: "q1", prompt: "Which font?", allowFreeText: false, options: [option("a", "Classic"), option("b", "Modern")] }));
    const home = openHome(desk);
    expect(home.other("Open the agent's chat")).toBeTruthy();
    expect(home.maybe("Answer in my own words")).toBeNull();
  });

  it.each([
    ["en", "The agent asks you 3 questions", "Send"],
    ["ar", "يسألك الوكيل 3 أسئلة", "أرسل"],
  ] as const)("sends several answers together, once every question has one (%s)", async (locale, title, send) => {
    const desk = newDesk(locale);
    desk.request(
      ask(
        { id: "q1", prompt: "Which font?", options: [option("a", "Classic"), option("b", "Modern")] },
        { id: "q2", prompt: "Which pages?", multiSelect: true, options: [option("x", "Start"), option("y", "Menu"), option("z", "Map")] },
        { id: "q3", prompt: "Which name?", options: [] },
      ),
    );
    desk.request(command("npm test"), { id: "int_2" });
    const home = openHome(desk);
    expect(home.title()).toBe(title);
    const button = () => home.button(send) as HTMLButtonElement;
    expect(within(home.card().getByRole("radiogroup", { name: "Which font?" })).getAllByRole("radio")).toHaveLength(2);
    fireEvent.click(home.card().getByRole("radio", { name: "Classic" }));
    // One stop for the Tab key, and the arrows choose, in the direction of the page.
    const fonts = ["Classic", "Modern"].map((name) => home.card().getByRole("radio", { name }));
    fonts[0]!.focus();
    fireEvent.keyDown(fonts[0]!, { key: locale === "ar" ? "ArrowLeft" : "ArrowRight" });
    expect([document.activeElement, ...fonts.map((font) => [font.getAttribute("aria-checked"), font.tabIndex])]).toEqual([fonts[1], ["false", -1], ["true", 0]]);
    for (const page of ["Start", "Menu", "Map", "Start"]) fireEvent.click(home.card().getByRole("checkbox", { name: page }));
    expect(button().disabled).toBe(true);
    fireEvent.change(home.card().getByRole("textbox", { name: "Which name?" }), { target: { value: "Nora " } });
    expect(button().disabled).toBe(false);

    // What he has begun is still there when he looks at another card in between.
    fireEvent.click(home.button(/^(?:Next|التالي)$/));
    fireEvent.click(home.button(/^(?:Previous|السابق)$/));
    await press(button());
    expect(home.sent()).toEqual([
      [
        "respondPendingInteraction",
        {
          threadId: "thr_int_1",
          interactionId: "int_1",
          category: "user_question",
          answers: { q1: { selected: ["b"] }, q2: { selected: ["y", "z"] }, q3: { selected: [], freeText: "Nora" } },
        },
      ],
    ]);
  });

  it("shows what was sent until it arrived, and gives it back when it did not", async () => {
    const desk = newDesk();
    desk.request(ask({ id: "q1", prompt: "Which name?", options: [] }));
    let fail: () => void = () => undefined;
    const home = openHome(desk, {
      rpc: { respondPendingInteraction: () => new Promise((_, reject) => (fail = () => reject(new TypeError("Failed to fetch")))) },
    });
    const field = () => home.card().getByRole("textbox", { name: "Which name?" }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "Nora" } });
    await press(home.button("Send"));
    // Words added now would go nowhere: the answer has left without them.
    expect(field().readOnly).toBe(true);
    expect((home.button("Send") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => fail());
    await settle();
    expect(told("error")).toHaveLength(1);
    expect(field().readOnly).toBe(false);
    expect(field().value).toBe("Nora");
  });

  it("does not throw away what he writes while his answer is on its way", async () => {
    const desk = newDesk();
    desk.task("Open the shop");
    desk.request(ask({ id: "q1", prompt: "Which size?", options: [option("s", "Small"), option("l", "Large")] }));
    let arrive: () => void = () => undefined;
    const home = openHome(desk, {
      rpc: {
        respondPendingInteraction: () =>
          new Promise((resolve) => {
            arrive = () => {
              desk.settled("int_1");
              resolve({ ok: true, snapshot: desk.board() });
            };
          }),
      },
    });
    await press(home.other("Answer in my own words"));
    fireEvent.change(home.box("Your answer"), { target: { value: "Medium" } });
    await press(home.button("Small"));
    fireEvent.change(home.box("Your answer"), { target: { value: "With a red button" } });
    await act(async () => arrive());
    await settle();
    expect(home.empty()).toBe(true);
    expect(kept("With a red button")).toBe(true);
  });

  it("does not repeat the only question under its own title", () => {
    const desk = newDesk();
    desk.request(ask({ id: "q1", prompt: "Which pages?", multiSelect: true, options: [option("x", "Start"), option("y", "Menu")] }));
    const home = openHome(desk);
    expect(home.title()).toBe("Which pages?");
    expect(home.text().split("Which pages?")).toHaveLength(2);
    expect(home.card().getByRole("group", { name: "Which pages?" })).toBeTruthy();
  });

  it("leads to the chat when the question cannot be shown here", async () => {
    const desk = newDesk();
    desk.request(ask({ id: "", prompt: "" }));
    const home = openHome(desk);
    expect(home.maybe("Send")).toBeNull();
    await press(home.button("Open the chat and finish it there"));
    expect(home.view.navigateCalls).toHaveLength(1);
  });

  describe("about money", () => {
    const domain = () => {
      const desk = newDesk();
      desk.task("Open the shop");
      desk.request(ask({ id: "q1", prompt: "Shall I buy the domain nova.app for 12 USD a year?", options: [option("yes", "Yes, buy it"), option("no", "No")] }));
      return openHome(desk);
    };
    const answered = (answer: object) => [
      ["respondPendingInteraction", { threadId: "thr_int_1", interactionId: "int_1", category: "user_question", answers: { q1: answer } }],
    ];

    it("repeats his answer and waits for a second press", async () => {
      const home = domain();
      await press(home.button("Yes, buy it"));
      expect(home.sent()).toEqual([]);
      const confirm = within(home.card().getByRole("group", { name: "Confirm" }));
      expect(home.text()).toContain("Your answer: Yes, buy itAfter you confirm: the agent goes on with your answer");
      // The second click of a double click does not confirm either.
      await pressAgain(confirm.getByRole("button", { name: "Yes, do it" }));
      expect(home.sent()).toEqual([]);
      pause();
      await press(home.button("Back"));
      expect(home.maybe("Yes, do it")).toBeNull();
      expect(home.frame().contains(document.activeElement)).toBe(true);
      pause();
      await press(home.button("Yes, buy it"));
      pause();
      await press(home.button("Yes, do it"));
      expect(home.sent()).toEqual(answered({ selected: ["yes"] }));
    });

    it("sends a refusal at once", async () => {
      const home = domain();
      await press(home.button("No"));
      expect(home.sent()).toEqual(answered({ selected: ["no"] }));
    });

    it.each(["No, buy the cheaper one", "Not now, buy it on Monday", "Do not buy it for a year buy it for a month", "Reject the delay"])("asks once more for “%s”, which is more than a no", async (label) => {
      const desk = newDesk();
      desk.request(ask({ id: "q1", prompt: "Shall I buy the domain nova.app for 12 USD a year?", options: [option("a", label), option("b", "No.")] }));
      const home = openHome(desk);
      await press(home.button(label));
      expect(home.sent()).toEqual([]);
      expect(home.text()).toContain(`Your answer: ${label}`);
      // Escape leaves the second look as well, and the keyboard stays on the card.
      fireEvent.keyDown(home.button("Back"), { key: "Escape" });
      expect(home.maybe("Yes, do it")).toBeNull();
      expect(home.frame().contains(document.activeElement)).toBe(true);
      pause();
      await press(home.button("No."));
      expect(home.sent()).toHaveLength(1);
    });

    it("asks once more when a question starts with a no, not his answer", async () => {
      const desk = newDesk();
      desk.request(
        ask(
          { id: "q1", prompt: "No logo yet. Shall I buy one for 20 USD?", options: [option("yes", "Yes"), option("no", "No")] },
          { id: "q2", prompt: "Which colour?", options: [option("a", "Blue"), option("b", "Red")] },
        ),
      );
      const home = openHome(desk);
      fireEvent.click(home.card().getByRole("radio", { name: "Yes" }));
      fireEvent.click(home.card().getByRole("radio", { name: "Blue" }));
      await press(home.button("Send"));
      expect(home.sent()).toEqual([]);
      expect(home.text()).toContain("Your answer: No logo yet. Shall I buy one for 20 USD? Yes\nWhich colour? Blue");
      pause();
      await press(home.button("Yes, do it"));
      expect(home.sent()).toEqual([
        [
          "respondPendingInteraction",
          { threadId: "thr_int_1", interactionId: "int_1", category: "user_question", answers: { q1: { selected: ["yes"] }, q2: { selected: ["a"] } } },
        ],
      ]);
    });

    it.each([
      ["Don't buy it", 1],
      ["Don't buy the yearly one buy the monthly one", 0],
      ["Wait until I have asked my partner", 0],
    ])("typed “%s” is only sent at once when it is a plain no", async (words, sent) => {
      const home = domain();
      await press(home.other("Answer in my own words"));
      fireEvent.change(home.box("Your answer"), { target: { value: words } });
      await press(home.view.getByRole("button", { name: "Send" }));
      expect(home.sent()).toHaveLength(sent);
    });

    it("repeats his own words too, and they reach nobody but the agent", async () => {
      const home = domain();
      await press(home.other("Answer in my own words"));
      fireEvent.change(home.box("Your answer"), { target: { value: "Yes, for 3 years" } });
      await press(home.view.getByRole("button", { name: "Send" }));
      expect(home.sent()).toEqual([]);
      expect(home.text()).toContain("Your answer: Yes, for 3 years");
      pause();
      await press(home.button("Yes, do it"));
      expect(home.sent()).toEqual(answered({ selected: [], freeText: "Yes, for 3 years" }));
      expect(home.box("Message to the manager").value).toBe("");
      expect(kept("3 years")).toBe(false);
    });

    it("repeats the whole of his words when he goes on writing before he confirms", async () => {
      const home = domain();
      await press(home.other("Answer in my own words"));
      fireEvent.change(home.box("Your answer"), { target: { value: "Yes, for 3 years" } });
      await press(home.view.getByRole("button", { name: "Send" }));
      fireEvent.change(home.box("Your answer"), { target: { value: "Yes, for 3 years, but at most 50 USD" } });
      expect(home.maybe("Yes, do it")).toBeNull();
      pause();
      await press(home.view.getByRole("button", { name: "Send" }));
      expect(home.sent()).toEqual([]);
      expect(home.text()).toContain("Your answer: Yes, for 3 years, but at most 50 USD");
      pause();
      await press(home.button("Yes, do it"));
      expect(home.sent()).toEqual(answered({ selected: [], freeText: "Yes, for 3 years, but at most 50 USD" }));
    });
  });
});

const TAKEOVERS = TAKEOVER_KINDS;
/** The host as far as a hand-off needs it: nothing is running, so there is nothing to stop or to open. */
const quietRoom = { pluginId: "executive-center", log: { info: () => {}, warn: () => {}, error: () => {} }, realtime: { publish: () => {} }, sdk: {} } as never;

describe("a step that needs the owner's own hands", () => {
  /** An agent asks for his hands, through the code of the real server. */
  const handOff = async (kind: TakeoverKind, { locale = "en" as BoardLocale, words = "", summary = "The store wants to see a person", url = null as string | null, thread = "thr_sign" as string | null, app = null as string | null } = {}) => {
    const desk = newDesk(locale);
    const work = desk.task("T4.2: Publish the shop", { stage: "doing", activeThreadId: thread });
    const session = await requestAgentTakeoverHandoff(quietRoom, desk.db, { taskId: work.id, kind, summary, instructionsForHuman: words, targetUrl: url, desktopAppName: app });
    return { desk, work, session };
  };
  const failing = (message: string) => async () => {
    throw new Error(message);
  };

  it.each([
    ["en", "Start the step", "Done"],
    ["ar", "ابدأ الخطوة", "أنهيت"],
  ] as const)("has one main button in each state (%s)", async (locale, start, done) => {
    const { desk, session } = await handOff("browser_auth", { locale, words: "Sign in to the store" });
    const home = openHome(desk);
    const main = () => [...home.frame().querySelectorAll(".cc-answer-main")].map((b) => b.textContent);
    expect(home.title()).toBe("Sign in to the store");
    expect(main()).toEqual([start]);
    await press(home.button(start));
    expect(main()).toEqual([done]);
    expect(home.text()).toContain(locale === "ar" ? "التحكم بيدك الآن" : "You have control now");
    expect(home.view.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_sign", options: { split: true } }]);
    expect(home.sent()).toEqual([["markTakeoverHumanActive", { takeoverId: session.id }]]);
  });

  it.each(["en", "ar"] as const)("says in its own words how every kind of step ends (%s)", async (locale) => {
    const hints = new Set<string>();
    for (const kind of TAKEOVERS) {
      const { desk } = await handOff(kind, { locale, words: "Please look at the store" });
      const home = openHome(desk);
      const text = home.text();
      // No names of buttons that this page does not have, and nothing only a specialist understands.
      expect(text).not.toMatch(/resume|استئناف|2FA|CAPTCHA|UAC|Computer Use|API|OS\/|thread|elevated/i);
      const end = kind === "computer_use_grant" ? /أمام جهازك|at your computer/ : /«أنهيت»|“Done”/;
      expect(text).toMatch(end);
      hints.add([...home.frame().querySelectorAll(".cc-owner-card-note")].map((n) => n.textContent).find((t) => end.test(t!))!);
      cleanup();
      resetUiStateForTest();
    }
    expect(hints.size).toBe(TAKEOVERS.length);
  });

  describe("a team that wants to use his computer", () => {
    /** What the agent of a real project wrote: it names windows and tools he has never heard of. */
    const orders = "In the Cloudroom request of this thread, allow Computer Use to control the window";

    it.each([
      ["en", "nova.exe", "The team wants to try \u2068Nova\u2069 on your computer"],
      ["ar", "Nova Launcher.exe", "يريد الفريق تجربة \u2068Nova\u2069 على جهازك"],
      ["ar", "Unity Hub", "يريد الفريق استعمال \u2068Unity Hub\u2069 على جهازك"],
      ["en", null, "The team wants to use your computer"],
    ] as const)("says what it is for from his side, and keeps the agent's words for specialists (%s, %s)", async (locale, app, title) => {
      const { desk } = await handOff("computer_use_grant", { locale, app, words: orders, summary: "Needs the desktop grant" });
      const home = openHome(desk);
      expect(home.title()).toBe(title);
      expect(home.text()).not.toMatch(/Computer Use|desktop grant/);
      home.other(locale === "ar" ? "افتح تفاصيل العمل" : "Open the details of the work");
      fireEvent.click(home.button(locale === "ar" ? "التفاصيل التقنية" : "Technical details"));
      expect(home.text()).toContain(orders);
      expect(home.text()).toContain("Needs the desktop grant");
    });

    it.each([
      ["en", "waiting_human", "Start now", "No, go on without my computer"],
      ["ar", "waiting_human", "ابدأ الآن", "لا، أكملوا بدون جهازي"],
      // Cards from before had a first step that opened a chat without any request in it.
      ["ar", "human_active", "ابدأ الآن", "لا، أكملوا بدون جهازي"],
    ] as const)("asks one thing, which he answers on the card itself (%s, %s)", async (locale, status, start, no) => {
      for (const [answer, extra] of [[start, {}], [no, { note: expect.stringMatching(/do not allow|لا أسمح/) }]] as const) {
        const { desk, session } = await handOff("computer_use_grant", { locale, app: "nova.exe", words: orders });
        desk.db.updateTakeoverSession(session.id, { status });
        const home = openHome(desk);
        expect([...home.frame().querySelectorAll(".cc-answers button")].map((b) => b.textContent)).toEqual([start, no]);
        expect([...home.frame().querySelectorAll(".cc-answer-main")].map((b) => b.textContent)).toEqual([start]);
        // The request he would look for in the chat has long ended, and there is nothing for him to finish.
        expect(home.text()).not.toMatch(/You have control now|التحكم بيدك الآن|chat|محادثة|Done|أنهيت|understand|أفهم/);
        await press(home.button(answer));
        expect(home.view.navigateCalls).toEqual([]);
        expect(home.sent()).toEqual([held("hand_back", session.id, extra)]);
        expect(home.empty()).toBe(true);
        cleanup();
        resetUiStateForTest();
        keptState.clear();
      }
    });
  });

  it.each([
    ["en", "I don't understand this", /did not understand.*nothing yet/s],
    ["ar", "لم أفهم السؤال", /لم أفهم.*لم أنفّذ شيئاً/s],
  ] as const)("goes back to the agent when he does not understand it, and says that nothing was done (%s)", async (locale, way, note) => {
    for (const kind of ["desktop_app_uac", "browser_auth"] as const) {
      const { desk, session } = await handOff(kind, { locale, words: "Allow the elevated prompt" });
      const home = openHome(desk);
      await press(home.other(way));
      expect(home.sent()).toEqual([held("hand_back", session.id, { note: expect.stringMatching(note) })]);
      expect(home.empty()).toBe(true);
      cleanup();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it("does not ask whether he understands a step he took himself, nor throws away what he writes about one", async () => {
    const desk = newDesk();
    await takeOverTaskLive(quietRoom, desk.db, desk.task("Publish the shop", { stage: "doing" }).id);
    const own = openHome(desk);
    own.other("Open the details of the work");
    expect(own.maybe("I don't understand this")).toBeNull();
    cleanup();
    resetUiStateForTest();

    const { desk: another } = await handOff("browser_auth");
    const home = openHome(another);
    await press(home.other("Done, with a note for the agent"));
    fireEvent.change(home.box("Your answer"), { target: { value: "The code is in the safe" } });
    expect(home.maybe("I don't understand this")).toBeNull();
  });

  it.each(["en", "ar"] as const)("does not show the line about an old button that a stored one still carries (%s)", (locale) => {
    const desk = newDesk(locale);
    const work = desk.task("Publish the shop", { stage: "doing" });
    desk.db.createTakeoverSession({
      projectId: NOVA, taskId: work.id, threadId: "thr_sign", kind: "browser_auth", summary: "",
      instructionsAr: "Open the store\nسجّل دخولك في تبويب المتصفح المفتوح ثم اضغط «أنهيت — استئناف الوكيل».",
      instructionsEn: "Open the store\nSign in inside the open browser tab, then click 'Done — Resume Agent'.",
    });
    const home = openHome(desk);
    expect(home.title()).toBe("Open the store");
    expect(home.text()).not.toMatch(/resume|استئناف|browser tab|تبويب/i);
  });

  it("names the work it belongs to, and leads to it", async () => {
    const { desk, work } = await handOff("payment_or_store", { words: "Pay the yearly fee" });
    const home = openHome(desk);
    expect(home.text()).toContain("While working on: Publish the shop");
    expect(home.text()).not.toContain("T4.2");
    fireEvent.click(home.other("Open the details of the work"));
    expect(home.onOpenTask).toHaveBeenCalledWith(work.id);
    // How the agent put it stands in the last fold.
    fireEvent.click(home.button("Technical details"));
    expect(home.text()).toContain("The store wants to see a person");
  });

  it("keeps every line the agent wrote for him", async () => {
    const { desk } = await handOff("browser_auth", { words: "Sign in to the store\nUse the account of the shop\nLeave the window open" });
    const home = openHome(desk);
    expect(home.title()).toBe("Sign in to the store");
    for (const line of ["Use the account of the shop", "Leave the window open"]) expect(home.text()).toContain(line);
  });

  it("is named after the work when he took it over himself", async () => {
    const desk = newDesk("ar");
    const work = desk.task("T4.2: تجهيز المتجر", { stage: "doing" });
    await takeOverTaskLive(quietRoom, desk.db, work.id);
    const home = openHome(desk);
    expect(home.title()).toBe("تجهيز المتجر");
    expect(home.text().split("تجهيز المتجر")).toHaveLength(2);
    expect(home.text()).toContain("حين تنتهي اضغط «أنهيت»");
    // No agent worked on it, so there is no chat to open.
    home.other("افتح تفاصيل العمل");
    expect(home.maybe("افتح محادثة الوكيل")).toBeNull();
  });

  it("opens the chat again while he has control", async () => {
    const { desk } = await handOff("browser_auth");
    const home = openHome(desk);
    home.other("Open the details of the work");
    expect(home.maybe("Open the agent's chat")).toBeNull();
    await press(home.button("Start the step"));
    fireEvent.click(home.other("Open the agent's chat"));
    expect(home.view.navigateCalls.map((c) => c.method)).toEqual(["toThread", "toThread"]);
  });

  it("opens a link outside, and only a link to a web page", async () => {
    const { desk, session } = await handOff("manual_override", { url: "https://store.example.com/sign-in" });
    const home = openHome(desk);
    const link = home.card().getByRole("link", { name: /store\.example\.com/ });
    expect(link.getAttribute("href")).toBe("https://store.example.com/sign-in");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    // An older board may still hold something else.
    for (const bad of ["javascript:alert(1)", "file:///C:/keys.txt", "store.example.com", "data:text/html,x"]) {
      desk.db.updateTakeoverSession(session.id, { targetUrl: bad });
      home.news();
      expect(home.card().queryByRole("link")).toBeNull();
      expect(home.frame().querySelector("a")).toBeNull();
      expect(home.text()).toContain(bad);
    }
  });

  it("warns while the agent has not confirmed that it stopped", async () => {
    const { desk, session } = await handOff("browser_auth", { locale: "ar" });
    const home = openHome(desk, {
      rpc: {
        markTakeoverHumanActive: async () => ({
          session: desk.db.updateTakeoverSession(session.id, { status: "human_active" })!,
          threadId: "thr_sign",
          stopUnconfirmed: true,
          snapshot: desk.board(),
        }),
      },
    });
    await press(home.button("ابدأ الخطوة"));
    expect(told("warning")).toEqual([expect.stringContaining("لم يؤكد الوكيل توقفه بعد")]);
    expect(home.view.navigateCalls).toMatchObject([{ method: "toThread", threadId: "thr_sign" }]);
  });

  it.each([
    ["en", "Start the step", "This request is already settled. The agent is not waiting for you."],
    ["ar", "ابدأ الخطوة", "انتهى هذا الطلب من قبل، والوكيل لا ينتظرك."],
  ] as const)("opens nothing for a step that was settled before the press, and says so (%s)", async (locale, start, text) => {
    const { desk, session } = await handOff("browser_auth", { locale });
    const home = openHome(desk, {
      rpc: {
        markTakeoverHumanActive: async () => ({
          session: desk.db.updateTakeoverSession(session.id, { status: "resumed", resolvedAt: 1 })!,
          threadId: "thr_sign",
          stopUnconfirmed: false,
          snapshot: desk.board(),
        }),
      },
    });
    await press(home.button(start));
    expect(told("info")).toEqual([text]);
    expect(home.view.navigateCalls).toEqual([]);
    expect(home.empty()).toBe(true);
  });

  it("says why it could not give him the session", async () => {
    const { desk } = await handOff("browser_auth");
    const home = openHome(desk, { rpc: { markTakeoverHumanActive: failing("TASK_FINISHED: this task is approved and closed") } });
    await press(home.button("Start the step"));
    expect(told("error")).toEqual(["This task is finished, so there is no agent to take over from."]);
    expect(home.button("Start the step")).toBeTruthy();
  });

  it.each([
    ["en", "The agent stopped with an error. When you press “Done”, a new agent goes on from there."],
    ["ar", "توقف الوكيل بخطأ. عند الضغط على «أنهيت» يبدأ وكيل جديد من حيث وصلت."],
  ] as const)("says in plain words that the agent stopped with an error, and what happens next (%s)", async (locale, text) => {
    const { desk, session } = await handOff("browser_auth", { locale });
    desk.db.updateTakeoverSession(session.id, { status: "human_active", agentError: "429 rate limit exceeded" });
    const home = openHome(desk);
    expect(home.card().getByText(text)).toBeTruthy();
    expect(home.text()).not.toContain("429");
  });

  describe("hands the work back", () => {
    it.each([
      ["en", "Done"],
      ["ar", "أنهيت"],
    ] as const)("without a note (%s)", async (locale, done) => {
      const { desk, session } = await handOff("browser_auth", { locale });
      const home = openHome(desk);
      await press(home.button(done));
      expect(home.sent()).toEqual([held("hand_back", session.id)]);
      expect(home.empty()).toBe(true);
    });

    it.each([
      ["en", "Done, with a note for the agent", "Your answer", "Send"],
      ["ar", "أنهيت، ومعي ملاحظة للوكيل", "ردّك", "إرسال"],
    ] as const)("with a note from the writing box (%s)", async (locale, way, field, send) => {
      const { desk, session } = await handOff("browser_auth", { locale });
      const home = openHome(desk);
      await press(home.other(way));
      expect(home.sent()).toEqual([]);
      expect(home.box(field).maxLength).toBe(FIELD_LIMITS.handBackNote);
      fireEvent.change(home.box(field), { target: { value: "The code is in the safe" } });
      await press(home.view.getByRole("button", { name: send }));
      expect(home.sent()).toEqual([held("hand_back", session.id, { note: "The code is in the safe" })]);
      expect(home.empty()).toBe(true);
    });

    it.each([
      ["en", "Done, with a note for the agent", "Your answer", "Done", "Done, without a note"],
      ["ar", "أنهيت، ومعي ملاحظة للوكيل", "ردّك", "أنهيت", "أنهيت، بلا ملاحظة"],
    ] as const)("without the note he is writing only when he says so (%s)", async (locale, way, field, done, without) => {
      const { desk, session } = await handOff("browser_auth", { locale });
      desk.db.updateTakeoverSession(session.id, { status: "human_active" });
      const home = openHome(desk);
      expect(home.frame().querySelector(".cc-answer-main")!.textContent).toBe(done);
      await press(home.other(way));
      fireEvent.change(home.box(field), { target: { value: "The code is in the safe" } });
      // The button beside his note says what becomes of it, and is no longer the one that is suggested.
      expect(home.maybe(done)).toBeNull();
      expect(home.frame().querySelector(".cc-answer-main")).toBeNull();
      await press(home.button(without));
      expect(home.sent()).toEqual([held("hand_back", session.id, { note: "" })]);
      expect(home.empty()).toBe(true);
      // Nothing of it turns up in his next message.
      expect(kept("in the safe")).toBe(false);
    });

    it.each([
      ["en", "Publish it"],
      ["ar", "انشروه"],
      ["ar", "لا تنشر على iOS انشر على Google Play"],
    ] as const)("with a note that orders one of the 5 matters only when he says yes once more (%s: %s)", async (locale, note) => {
      const [way, field, send, yes] =
        locale === "ar"
          ? ["أنهيت، ومعي ملاحظة للوكيل", "ردّك", "إرسال", "نعم، نفّذه"]
          : ["Done, with a note for the agent", "Your answer", "Send", "Yes, do it"];
      const { desk, session } = await handOff("browser_auth", { locale });
      const home = openHome(desk);
      await press(home.other(way));
      fireEvent.change(home.box(field), { target: { value: note } });
      await press(home.view.getByRole("button", { name: send }));
      expect(home.sent()).toEqual([]);
      pause();
      await press(home.button(yes));
      expect(home.sent()).toEqual([held("hand_back", session.id, { note })]);
    });

    it("without throwing away what he writes after that", async () => {
      const { desk } = await handOff("browser_auth");
      let arrive: () => void = () => undefined;
      const { holdOwnerAction } = serverOf(desk);
      const home = openHome(desk, {
        rpc: { holdOwnerAction: (pressed: never) => new Promise((resolve) => (arrive = () => resolve(holdOwnerAction!(pressed)))) },
      });
      await press(home.other("Done, with a note for the agent"));
      await press(home.button("Done"));
      fireEvent.change(home.box("Your answer"), { target: { value: "The code is in the safe" } });
      await act(async () => arrive());
      await settle();
      expect(home.empty()).toBe(true);
      expect(kept("The code is in the safe")).toBe(true);
    });

    it("once, also when his note comes while the button's answer is still on its way", async () => {
      const { desk } = await handOff("browser_auth");
      const home = openHome(desk, { rpc: { holdOwnerAction: () => new Promise(() => undefined) } });
      await press(home.other("Done, with a note for the agent"));
      fireEvent.change(home.box("Your answer"), { target: { value: "The code is in the safe" } });
      await press(home.button("Done, without a note"));
      await press(home.view.getByRole("button", { name: "Send" }));
      expect(home.sent()).toHaveLength(1);
      expect(home.box("Your answer").value).toBe("The code is in the safe");
    });

    describe("and it did not reach the agent", () => {
      /** As the real server does it: the card opens again, and his note is saved with it. */
      const notReached = async (note = "The code is in the safe") => {
        const { desk, session } = await handOff("browser_auth");
        const home = openHome(desk);
        await press(home.other("Done, with a note for the agent"));
        fireEvent.change(home.box("Your answer"), { target: { value: note } });
        await press(home.view.getByRole("button", { name: "Send" }));
        expect(home.empty()).toBe(true);
        const [pressed] = desk.db.claimDueActions(Date.now() + UNDO_MS);
        desk.db.updateTakeoverSession(session.id, { status: "human_active", ownerNote: note });
        desk.db.failHeldAction(pressed!.key, "The hand-back did not reach the agent.");
        home.news();
        pause();
        return { desk, session, home, button: (name: string) => home.view.getByRole("button", { name }) };
      };

      it("the card and his note are back, once, and go out again together", async () => {
        const { home, session, button } = await notReached();
        expect(home.box("Your answer").value).toBe("The code is in the safe");
        // It stands in the box, so the card does not repeat it.
        expect(home.text()).not.toContain("The code is in the safe");
        await press(button("Send"));
        expect(home.sent().slice(1)).toEqual([held("hand_back", session.id, { note: "The code is in the safe" })]);
        expect(home.empty()).toBe(true);
      });

      it("the saved note goes along when he closes the box, and only then", async () => {
        const { home, session, button } = await notReached();
        fireEvent.change(home.box("Your answer"), { target: { value: "" } });
        await press(button("Cancel"));
        expect(home.text()).toContain("Your note for the agent: The code is in the safe");
        await press(home.button("Done"));
        expect(home.sent().slice(1)).toEqual([held("hand_back", session.id)]);

        cleanup();
        resetUiStateForTest();
        keptState.clear();
        const again = await notReached();
        await press(again.home.button("Done, without a note"));
        expect(again.home.sent().slice(1)).toEqual([held("hand_back", again.session.id, { note: "" })]);
      });
    });
  });
});

describe("finished work", () => {
  const ready = (locale: BoardLocale = "en", patch: Partial<TaskItem> = {}) => {
    const desk = newDesk(locale);
    const work = desk.task("T3.4: Draw the menu", { stage: "review", reviewLane: "owner", targetOutcome: "Every dish has a picture", ...patch });
    return { desk, work };
  };

  it.each([
    ["en", "Open the result", "Approve the work", "Every dish of the menu has its picture now.", "All 24 pages were looked at on a phone."],
    ["ar", "افتح النتيجة", "اعتمد العمل", "لكل طبق في القائمة صورته الآن.", "راجعنا الصفحات الـ24 كلها على هاتف."],
  ] as const)("says what was done, is opened first and approved after that (%s)", async (locale, open, approve, first, rest) => {
    const { desk, work } = ready(locale);
    const attachments = [{ id: "att_1", kind: "image", label: "", path: "C:/nova/menu.png", url: null, mimeType: null, sizeBytes: null, caption: "" }] as const;
    desk.db.addEvidence({ taskId: work.id, summary: `PASS: 24/24 tests, commit 3f2a.\n${first} ${rest}`, attachments: [...attachments] });
    const home = openHome(desk);
    expect(home.title()).toBe("Draw the menu");
    expect(home.text()).toContain(first);
    // The report says it, so the goal need not. The rest of the report is for whoever wants to know more.
    for (const more of ["Every dish has a picture", rest, "3f2a"]) expect(home.text()).not.toContain(more);
    expect(home.maybe(approve)).toBeNull();
    // The picture opens it as well as the button.
    const [picture, button] = home.card().getAllByRole("button", { name: open });
    expect(picture!.querySelector("img")!.getAttribute("src")).toContain(encodeURIComponent("C:/nova/menu.png"));
    await press(picture!);
    expect(home.onOpenTask).toHaveBeenCalledWith(work.id);
    expect(button!.isConnected).toBe(true);
    pause();
    // It is the bright one: the team has written what it did.
    expect(home.button(approve).className).toContain("cc-answer-main");
    await press(home.button(approve));
    expect(home.sent()).toEqual([held("approve", work.id)]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["en", "The goal: \u2068Every dish has a picture\u2069", "Notes from the team:", "The prices are missing.", "We checked 139 places, 65/65 in each language.", "Both paths return the HTML of the start page."],
    ["ar", "الهدف: \u2068لكل طبق صورة\u2069", "ملاحظات الفريق:", "الأسعار غير موجودة بعد.", "راجعنا 139 موضعاً و65/65 لكل لغة.", "المساران يعيدان HTML الرئيسية."],
  ] as const)("says what it was meant to do when the report has no sentence for him, and what is still open (%s)", (locale, goal, open, missing, count, code) => {
    const { desk, work } = ready(locale, { targetOutcome: goal.split(": ")[1]!.slice(1, -1) });
    desk.db.addEvidence({ taskId: work.id, summary: `PASS: 24/24 tests, commit 3f2a. ${count}`, caveats: [`${code} ${missing}`, "lint: 2 warnings"] });
    const home = openHome(desk);
    expect(home.text()).toContain(goal);
    expect(home.text()).toContain(`${open}${missing}`);
    expect(home.text()).not.toMatch(/PASS|3f2a|lint|65|HTML/);
    fireEvent.click(home.other(locale === "ar" ? "التفاصيل التقنية" : "Technical details"));
    expect(home.text()).toContain("lint: 2 warnings");
    // No sentence stands on the card a second time.
    expect(home.text().split(missing)).toHaveLength(2);
  });

  it.each([
    ["en", "The team did not describe the result in everyday words. Open it to see for yourself.", "Both paths return to root 56dbc94ec72f, 618/618 files match.", "Pay 40 USD for the API of the shop."],
    ["ar", "لم يصف الفريق النتيجة بكلمات يومية. افتحها لتراها بنفسك.", "تحقّق من أن المسارين يرجعان إلى الجذر 56dbc94ec72f وتطابق 618/618 ملفًا.", "ادفع 40 دولارًا مقابل API المتجر."],
  ] as const)("a goal in words of the trade is not put before him, unless one of his decisions is in it (%s)", (locale, says, trade, money) => {
    const first = ready(locale, { targetOutcome: trade });
    first.desk.db.addEvidence({ taskId: first.work.id, summary: "PASS: 24/24 tests." });
    const home = openHome(first.desk);
    expect(home.text()).toContain(says);
    expect(home.text()).not.toMatch(/56dbc94ec72f|618/);
    cleanup();
    const second = ready(locale, { targetOutcome: `${trade} ${money}` });
    second.desk.db.addEvidence({ taskId: second.work.id, summary: "PASS: 24/24 tests." });
    expect(openHome(second.desk).text()).toContain(money);
  });

  it.each([
    ["en", "Read the rest", "Show the other 3", (n: number) => `Page ${n} has no prices. ${"The shop has not sent them yet. ".repeat(30)}Ask on day ${n}.`],
    ["ar", "اقرأ الباقي", "أظهر الباقي (3)", (n: number) => `الصفحة ${n} بلا أسعار. ${"لم يرسلها المتجر بعد. ".repeat(40)}اسأل في اليوم ${n}.`],
  ] as const)("shows the beginning of what is still open, and the rest when he asks (%s)", (locale, rest, others, point) => {
    const { desk, work } = ready(locale);
    const points = [1, 2, 3, 4, 5, 6].map((n) => point(n).slice(-1000));
    desk.db.addEvidence({ taskId: work.id, summary: "PASS: 24/24 tests.", caveats: points });
    const home = openHome(desk);
    const said = (text: string) => home.text().includes(text);
    expect(points.map(said)).toEqual(Array(6).fill(false));
    expect(home.text().length).toBeLessThan(1500);
    for (const button of home.card().getAllByRole("button", { name: rest })) fireEvent.click(button);
    expect(points.map(said)).toEqual([true, true, true, false, false, false]);
    fireEvent.click(home.button(others));
    for (const button of home.card().getAllByRole("button", { name: rest })) fireEvent.click(button);
    expect(points.map(said)).toEqual(Array(6).fill(true));
  });

  it.each([
    ["en", "Open the result", "Approve the work", "The team has written no report about this work."],
    ["ar", "افتح النتيجة", "اعتمد العمل", "لم يكتب الفريق تقريراً عن هذا العمل."],
  ] as const)("without a report is not suggested for approval (%s)", async (locale, open, approve, says) => {
    const { desk } = ready(locale);
    const home = openHome(desk);
    expect(home.text()).toContain(says);
    await press(home.button(open));
    expect(home.button(approve).className).not.toContain("cc-answer-main");
  });

  it.each([
    ["en", "Open the result", "The result could not be opened.", /Approve/, ["Ask for a change", "Let the manager decide"]],
    ["ar", "افتح النتيجة", "تعذّر فتح النتيجة.", /اعتمد/, ["اطلب تعديلاً", "دع المدير يقرر"]],
  ] as const)("is not approved blindly when the result did not open (%s)", async (locale, open, says, approve, ways) => {
    const { desk } = ready(locale);
    const home = openHome(desk);
    home.onOpenTask.mockReturnValue(false);
    await press(home.button(open));
    expect(home.text()).toContain(says);
    expect(home.maybe(approve)).toBeNull();
    for (const way of ways) expect(home.button(way)).toBeTruthy();
    // The card says it, so no notice says it again.
    expect(told("error")).toEqual([]);

    pause();
    home.onOpenTask.mockReturnValue(true);
    await press(home.button(open));
    expect(home.text()).not.toContain(says);
    expect(home.button(approve)).toBeTruthy();
  });

  it.each([
    ["en", "Ask for a change", "Your answer", "Send"],
    ["ar", "اطلب تعديلاً", "ردّك", "إرسال"],
  ] as const)("goes back to the team with his note from the writing box (%s)", async (locale, back, field, send) => {
    const { desk, work } = ready(locale);
    const home = openHome(desk);
    await press(home.other(back));
    expect(home.sent()).toEqual([]);
    expect(home.box(field).maxLength).toBe(FIELD_LIMITS.changeRequest);
    fireEvent.change(home.box(field), { target: { value: "The soup is missing" } });
    await press(home.view.getByRole("button", { name: send }));
    expect(home.sent()).toEqual([held("changes", work.id, { feedback: "The soup is missing" })]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["en", "Message to the manager", "Where your words go", "A change to this work", "Your answer", "Send", "The soup is missing"],
    ["ar", "رسالة إلى المدير", "إلى أين تذهب كلماتك", "تعديل على هذا العمل", "ردّك", "إرسال", "الحساء ناقص"],
  ] as const)("takes what he has already written in the box below it, so that it reaches this work (%s)", async (locale, box, where, change, field, send, words) => {
    const { desk, work } = ready(locale);
    const home = openHome(desk);
    fireEvent.change(home.box(box), { target: { value: words } });
    await press(within(home.view.getByRole("group", { name: where })).getByRole("button", { name: change }));
    expect(home.box(field).value).toBe(words);
    await press(home.view.getByRole("button", { name: send }));
    expect(home.sent()).toEqual([held("changes", work.id, { feedback: words })]);
  });

  it.each([
    ["The soup is missing. Buy 200 printed copies for 90 USD.", true],
    ["Do not buy the printed copies yet, the soup is missing", false],
  ])("asks once more about a note that orders one of the 5 matters: %s", async (note, asks) => {
    const { desk, work } = ready();
    const home = openHome(desk);
    await press(home.other("Ask for a change"));
    fireEvent.change(home.box("Your answer"), { target: { value: note } });
    await press(home.view.getByRole("button", { name: "Send" }));
    if (asks) {
      expect(home.sent()).toEqual([]);
      expect(within(home.card().getByRole("group", { name: "Confirm" })).getByText(note)).toBeTruthy();
      pause();
      await press(home.button("Yes, do it"));
    }
    expect(home.sent()).toEqual([held("changes", work.id, { feedback: note })]);
  });

  it.each([
    ["en", "Publish the shop in the app store", "Open the result", "Approve the work", "We ask you once more before it happens", "Yes, do it", "Back"],
    ["ar", "نشر المتجر في متجر التطبيقات", "افتح النتيجة", "اعتمد العمل", "نسألك مرة ثانية قبل التنفيذ", "نعم، نفّذه", "رجوع"],
  ] as const)("that goes out to people is approved only after a second look (%s)", async (locale, title, open, approve, line, yes, back) => {
    const desk = newDesk(locale);
    const work = desk.task(title, { stage: "review", reviewLane: "owner", targetOutcome: "Nova 1.0" });
    const missing = locale === "ar" ? "الصور صغيرة على الهاتف" : "The pictures are small on a phone";
    desk.db.addEvidence({ taskId: work.id, summary: "The shop", caveats: [missing] });
    const home = openHome(desk);
    await press(home.button(open));
    pause();
    expect(home.text()).toContain(line);
    await press(home.button(approve));
    expect(home.sent()).toEqual([]);
    const confirm = home.card().getByRole("group", { name: /^(?:Confirm|تأكيد)$/ }).textContent;
    // What his yes does, and what is still missing. The goal would promise what has not happened.
    for (const text of [title, missing]) expect(confirm).toContain(text);
    expect(confirm).toContain(locale === "ar" ? "يُغلق هذا العمل كما هو الآن" : "This work is closed as it stands now");
    expect(confirm).not.toContain("Nova 1.0");
    expect(within(home.card().getByRole("group", { name: /^(?:Confirm|تأكيد)$/ })).getAllByRole("button").map((b) => b.textContent)).toEqual([yes, back]);
    expect(document.activeElement!.textContent).toBe(back);
    pause();
    await press(home.button(yes));
    expect(home.sent()).toEqual([held("approve", work.id)]);
  });

  it("stays opened while he looks at another card", async () => {
    const { desk } = ready();
    vi.setSystemTime(Date.now() + 1);
    desk.task("Print the menu", { stage: "review", reviewLane: "owner" });
    const home = openHome(desk);
    await press(home.button("Open the result"));
    pause();
    await press(home.button("Next"));
    expect(home.title()).toBe("Print the menu");
    expect(home.maybe("Approve the work")).toBeNull();
    await press(home.button("Previous"));
    expect(home.button("Approve the work")).toBeTruthy();
  });

  it.each([
    ["the check says something else about it", (desk: Desk, id: string) => desk.db.updateTask(id, { criticSummary: "Another page" }, "owner")],
    ["it has new proof", (desk: Desk, id: string) => desk.db.addEvidence({ taskId: id, summary: "The second page" })],
    [
      "it was handed in again",
      (desk: Desk, id: string) => {
        desk.db.updateTask(id, { stage: "doing" }, "owner");
        desk.db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
      },
    ],
  ])("is opened again when %s after he looked", async (_what, change) => {
    const { desk, work } = ready();
    const home = openHome(desk);
    await press(home.button("Open the result"));
    pause();
    expect(home.button("Approve the work")).toBeTruthy();
    change(desk, work.id);
    home.news();
    expect(home.maybe("Approve the work")).toBeNull();
    expect(home.text()).toContain("The work has changed since you opened it. Open it again.");
    pause();
    await press(home.button("Open the result"));
    expect(home.button("Approve the work")).toBeTruthy();
    expect(home.text()).not.toContain("has changed since");
  });

  it("need not be opened again for a change that has nothing to do with the result", async () => {
    const { desk, work } = ready();
    const home = openHome(desk);
    await press(home.button("Open the result"));
    vi.setSystemTime(Date.now() + 60_000);
    desk.db.updateTask(work.id, { progressPct: 95 }, "owner");
    home.news();
    expect(home.button("Approve the work")).toBeTruthy();
  });

  it.each([
    ["en", "The team attached nothing that proves this work.", "Yes, do it", "Approved by the owner without attached proof.", "Open the result", "Approve the work"],
    ["ar", "لم يرفق الفريق ما يثبت أن هذا العمل تم.", "نعم، نفّذه", "اعتمدها المالك بلا دليل مرفق.", "افتح النتيجة", "اعتمد العمل"],
  ] as const)("without proof says what is missing and is approved only when he says so again (%s)", async (locale, missing, yes, note, open, approve) => {
    const { desk, work } = ready(locale);
    const home = openHome(desk, {
      rpc: {
        holdOwnerAction: async (pressed: { note?: string }) =>
          pressed.note ? serverOf(desk).holdOwnerAction!(pressed as never) : { outcome: "no_proof", snapshot: desk.board() },
      },
    });
    await press(home.button(open));
    pause();
    await press(home.button(approve));
    expect(home.text()).toContain(missing);
    // Asked on the card, where he is looking, and the second tap agrees to nothing.
    await pressAgain(home.button(yes));
    expect(home.sent()).toEqual([held("approve", work.id)]);
    expect((["info", "warning", "error"] as const).flatMap(told)).toEqual([]);

    pause();
    await press(home.button(yes));
    expect(home.sent().slice(1)).toEqual([held("approve", work.id, { note })]);
    expect(home.empty()).toBe(true);
  });

  it("keeps its card when the approval did not arrive", async () => {
    const { desk } = ready();
    const home = openHome(desk, {
      rpc: {
        holdOwnerAction: async () => {
          throw new Error("database is locked");
        },
      },
    });
    await press(home.button("Open the result"));
    pause();
    await press(home.button("Approve the work"));
    expect(told("error")).toEqual(["Could not save. Please try again."]);
    expect(home.button("Approve the work")).toBeTruthy();
    // It may have arrived all the same, so the page asks for the newest board.
    expect(home.view.rpcCalls.filter((c) => c.method === "getBoardSnapshot").length).toBeGreaterThan(0);
  });

  it.each([
    ["en", "HOLD: the page does not open on the phone.", "Work with something missing", "Something in this work is still missing or did not pass its check.", "Open the result", "Let the manager decide"],
    ["ar", "فشل اختبار الهاتف", "عمل ينقصه شيء", "ما زال شيء ناقصاً في هذا العمل أو لم يجتز فحصه.", "افتح النتيجة", "دع المدير يقرر"],
  ] as const)("that failed its check is not offered as ready (%s)", async (locale, criticSummary, kind, why, open, manager) => {
    const { desk, work } = ready(locale, { criticVerdict: "revise", criticSummary });
    const home = openHome(desk);
    expect(home.text()).toContain(kind);
    expect(home.text()).toContain(why);
    // The words of the check are for the specialists in the panel beside it.
    expect(home.text()).not.toMatch(/HOLD|GM|Critic|revise/i);
    await press(home.button(open));
    pause();
    expect(home.maybe(/Approve|اعتمد/)).toBeNull();
    await press(home.button(manager));
    expect(home.sent()).toEqual([held("to_manager", work.id)]);
    expect(home.empty()).toBe(true);
  });

  it("is not offered as ready when its own proof speaks of a failed test", () => {
    const { desk, work } = ready();
    desk.db.addEvidence({ taskId: work.id, summary: "The menu", caveats: ["2 failing tests on the phone"] });
    expect(openHome(desk).button("Let the manager decide")).toBeTruthy();
  });

  it("can be left to the manager, who stays the second choice for ready work", async () => {
    const { desk, work } = ready("en", { criticVerdict: "pass", criticSummary: "Everything is there" });
    const home = openHome(desk, {
      rpc: {
        holdOwnerAction: async () => {
          throw new Error("no manager thread");
        },
      },
    });
    expect(home.maybe("Let the manager decide")).toBeNull();
    await press(home.other("Let the manager decide"));
    expect(home.sent()).toEqual([held("to_manager", work.id)]);
    expect(told("error")).toEqual(["Could not save. Please try again."]);
    expect(home.title()).toBe("Draw the menu");
  });

  it("comes after his own steps in it, which an approval would close undone", async () => {
    const { desk, work } = ready();
    const step = desk.db.createSubtask({ taskId: work.id, title: "Sign the contract with the printer", ownerKind: "human" });
    const home = openHome(desk);
    expect(home.text()).toContain("A step for you");
    expect(home.maybe("Open the result")).toBeNull();
    await press(home.button("Done: Sign the contract with the printer"));
    expect(home.sent()).toEqual([held("step_done", step.id)]);
    // He can still take that back, so nothing asks him to approve the work yet.
    expect(home.empty()).toBe(true);
    desk.carryOut();
    home.news();
    expect(home.text()).toContain("Work to review");
    expect(home.button("Open the result")).toBeTruthy();
  });
});

describe("a step of his own", () => {
  /** Only he can do it, and the server knows that. */
  const signing = { title: "Sign the contract with the printer", humanOnlyReason: "payment_legal_or_owner_signoff", humanOnlyJustification: "Your name stands in the contract" } as const;
  const steps = (desk: Desk, work: TaskItem, ...wanted: ({ title: string; ownerKind?: "human" | "agent" } & Partial<Omit<typeof signing, "title">>)[]) =>
    wanted.map((step) => desk.db.createSubtask({ taskId: work.id, ownerKind: "human", ...step }));

  it.each([
    ["en", "A step for you", "Done: ", "Let the team do it"],
    ["ar", "خطوة لك", "أنهيت: ", "سلّمها للفريق"],
  ] as const)("inside the work of the team is named, with why it is his (%s)", async (locale, kind, done, handOver) => {
    const desk = newDesk(locale);
    const work = desk.task("T2.1: Print the menu", { stage: "doing", description: "Run the print pipeline and attach the receipt" });
    const [sign] = steps(desk, work, { ...signing, title: `S2.1b · ${signing.title}` }, { title: "Check the proof sheet", ownerKind: "agent" });
    const home = openHome(desk);
    expect(home.text()).toContain(kind);
    expect(home.title()).toBe("Print the menu");
    expect(home.text()).toContain(signing.title);
    expect(home.text()).toContain("Your name stands in the contract");
    // What the agents are told and what they do themselves is not his step.
    expect(home.text()).not.toMatch(/S2\.1b|print pipeline|proof sheet/);
    expect(home.maybe(handOver)).toBeNull();
    await press(home.button(done + signing.title));
    expect(home.sent()).toEqual([held("step_done", sign!.id)]);
    expect(home.empty()).toBe(true);
    // The work itself is still the team's.
    expect(desk.db.getTask(work.id)!.stage).toBe("doing");
  });

  it.each([
    ["en", "Done: "],
    ["ar", "أنهيت: "],
  ] as const)("ends his own work with the last one (%s)", async (locale, done) => {
    const desk = newDesk(locale);
    const work = desk.task("Open the shop", { ownerKind: "human", description: "Everything the city hall asks for" });
    const [paper] = steps(desk, work, { title: "Bring the papers" }, { title: "Get the key" });
    const home = openHome(desk);
    expect(home.text()).toContain("Everything the city hall asks for");
    await press(home.button(`${done}Bring the papers`));
    expect(home.sent()).toEqual([held("step_done", paper!.id)]);
    expect(home.maybe(`${done}Bring the papers`)).toBeNull();

    desk.carryOut();
    home.news();
    pause();
    await press(home.button(`${done}Get the key`));
    expect(home.sent().slice(1)).toEqual([held("done", work.id)]);
    expect(home.empty()).toBe(true);
  });

  it("does not end his own work while he can still take back a step of it", async () => {
    const desk = newDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    const [paper, key] = steps(desk, work, { title: "Bring the papers" }, { title: "Get the key" });
    const home = openHome(desk);
    await press(home.button("Done: Bring the papers"));
    pause();
    await press(home.button("Done: Get the key"));
    expect(home.sent()).toEqual([held("step_done", paper!.id), held("step_done", key!.id)]);
    // He takes the first one back: it stands there again, and the work is not finished.
    desk.db.takeBackHeldAction(`step_${paper!.id}`);
    home.news();
    expect(home.button("Done: Bring the papers")).toBeTruthy();
    expect(home.maybe("Done: Get the key")).toBeNull();
    expect(desk.db.getTask(work.id)!.stage).toBe("backlog");
  });

  it("leaves the rest to the team when the last step was his and theirs are open", async () => {
    const desk = newDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    const [sign] = steps(desk, work, signing, { title: "Write the opening hours", ownerKind: "agent" });
    const home = openHome(desk);
    await press(home.button(`Done: ${signing.title}`));
    expect(home.sent()).toEqual([held("step_done", sign!.id)]);
    pause();
    await press(home.button("Let the team do it"));
    expect(home.sent().slice(1)).toEqual([held("hand_over", work.id)]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["en", "Let the team do it", "Done"],
    ["ar", "سلّمها للفريق", "أنهيتها"],
  ] as const)("goes to the team first when the team can do it, and he can say that it is done (%s)", async (locale, handOver, done) => {
    const desk = newDesk(locale);
    const upload = desk.task("Upload the menu to the storage", { ownerKind: "human" });
    const home = openHome(desk);
    expect(home.card().getAllByRole("button").map((b) => b.textContent).slice(0, 2)).toEqual([handOver, done]);
    await press(home.button(handOver));
    expect(home.sent()).toEqual([held("hand_over", upload.id)]);
    expect(home.empty()).toBe(true);

    const second = desk.task("Upload the pictures to the storage", { ownerKind: "human" });
    home.news();
    pause();
    await press(home.button(done));
    expect(home.sent().slice(1)).toEqual([held("done", second.id)]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["en", "Let the team do what it can", "Done: "],
    ["ar", "دع الفريق يقوم بما يستطيع", "أنهيت: "],
  ] as const)("does not promise that the team does all of it when a part is only his (%s)", async (locale, handOver, done) => {
    const desk = newDesk(locale);
    const work = desk.task("Print the menu", { stage: "doing" });
    steps(desk, work, signing, { title: "Upload the menu to the storage" });
    const home = openHome(desk);
    await press(home.button(handOver));
    expect(home.sent()).toEqual([held("hand_over", work.id)]);
    expect(home.empty()).toBe(true);
    desk.carryOut();
    home.news();
    // What stays is named, and nothing on the card offers the same again.
    expect(home.button(done + signing.title)).toBeTruthy();
    expect(home.text()).not.toContain("Upload the menu");
    expect(home.maybe(handOver)).toBeNull();
  });

  it("goes to the team all the same when he says so, and he can take that back too", async () => {
    const desk = newDesk();
    const work = desk.task("Print the menu", { stage: "doing" });
    steps(desk, work, signing, { ...signing, title: "Pay the printer with your credit card" });
    const home = openHome(desk);
    expect(home.maybe("Let the team do it")).toBeNull();
    await press(home.other("Let the team do it"));
    // One press for all of it, and until the seconds are over it is still his.
    expect(home.sent()).toEqual([["holdOwnerAction", { kind: "hand_over", id: work.id, all: true }]]);
    expect(desk.board().subtasks.map((s) => s.ownerKind)).toEqual(["human", "human"]);
    expect(home.empty()).toBe(true);
  });

  it("hands his own work over with its steps when he says so", async () => {
    const desk = newDesk();
    const work = desk.task("Rent the shop", { ownerKind: "human" });
    steps(desk, work, signing);
    const home = openHome(desk);
    await press(home.other("Let the team do it"));
    expect(home.sent()).toEqual([["holdOwnerAction", { kind: "hand_over", id: work.id, all: true }]]);
    expect(home.empty()).toBe(true);
  });

  it("only he can do as a whole is not offered to the team first", async () => {
    const desk = newDesk();
    const work = desk.db.createTask({ projectId: NOVA, ownerKind: "human", ...signing });
    const home = openHome(desk);
    expect(home.maybe("Let the team do it")).toBeNull();
    expect(home.button("Done")).toBeTruthy();
    await press(home.other("Let the team do it"));
    expect(home.sent()).toEqual([held("hand_over", work.id)]);
  });

  it("asks only whether the work is finished when every step was ticked elsewhere", async () => {
    const desk = newDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    const [paper] = steps(desk, work, { title: "Bring the papers" });
    desk.db.updateSubtask(paper!.id, { status: "done" });
    const home = openHome(desk);
    expect(home.maybe("Let the team do it")).toBeNull();
    await press(home.button("Done"));
    expect(home.sent()).toEqual([held("done", work.id)]);
  });

  it.each([
    ["holdOwnerAction", "Done: Upload the menu to the storage", { title: "Upload the menu to the storage" }, "Could not save. Please try again."],
    ["holdOwnerAction", "Let the team do it", { title: "Upload the menu to the storage" }, "Could not save. Please try again."],
    ["holdOwnerAction", "Let the team do it", signing, "Could not save. Please try again."],
  ])("keeps its card when %s did not arrive (%s)", async (method, name, step, failed) => {
    const desk = newDesk();
    steps(desk, desk.task("Print the menu", { stage: "doing" }), step);
    const home = openHome(desk, {
      rpc: {
        [method]: async () => {
          throw new Error("SqliteError: database is locked");
        },
      },
    });
    await press(home.maybe(name) ?? home.other(name));
    expect(told("error")).toEqual([failed]);
    expect(home.button(name)).toBeTruthy();
    expect((home.button(name) as HTMLButtonElement).disabled).toBe(false);
  });

  it("leads to the details of the work", async () => {
    const desk = newDesk();
    const work = desk.task("Print the menu", { stage: "doing" });
    steps(desk, work, signing);
    const home = openHome(desk);
    await press(home.other("Open the details of the work"));
    expect(home.onOpenTask).toHaveBeenCalledWith(work.id);
    expect(home.sent()).toEqual([]);
  });
});

describe("work that stands still", () => {
  /** The manager put it off until the owner says something, and no question asks him. */
  const putOff = (desk: Desk, retryAt: number | null = null, more: Partial<TaskItem> = {}) => {
    const work = desk.task("T5.2: Print the menu", more);
    desk.db.setTaskStartWait(work.id, waitReason("held", "أجّلها مدير المشروع: ينتظر الشعار من المالك", "Put off by the project manager: the owner has the logo", { retryAt }));
    return work;
  };
  const stopped = (desk: Desk, patch: Partial<TaskItem>) => {
    desk.db.updateProjectProfile({ projectId: NOVA, autonomyMode: "supervised" });
    return desk.task("Print the menu", { stage: "blocked", ...patch });
  };

  it.each([
    ["en", "Put off until you say so", "Put off by the project manager: the owner has the logo", "Start now"],
    ["ar", "عمل مؤجل ينتظر كلمتك", "أجّلها مدير المشروع: ينتظر الشعار من المالك", "ابدأ الآن"],
  ] as const)("says why it was put off and starts on his word (%s)", async (locale, kind, why, start) => {
    const desk = newDesk(locale);
    const work = putOff(desk);
    const home = openHome(desk);
    expect(home.text()).toContain(kind);
    expect(home.title()).toBe("Print the menu");
    expect(home.text()).toContain(why);
    await press(home.button(start));
    expect(home.sent()).toEqual([["dispatchTask", { taskId: work.id, force: true }]]);
    expect(told("info")).toEqual([]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["en", "holds up 1 task"],
    ["ar", "يعطّل عملاً واحداً"],
  ] as const)("is his only when it was put off for his word, together with what waits behind it (%s)", (locale, behind) => {
    const desk = newDesk(locale);
    const android = desk.task("Android build");
    desk.db.setTaskStartWait(android.id, waitReason("held", "أجّلها مدير المشروع: بانتظار الواجهة", "Put off by the project manager: waits for the design"));
    desk.db.setTaskStartWait(desk.task("Ship it").id, waitReason("waiting_tasks", "ينتظر", "waits", { taskIds: [android.id] }));
    const home = openHome(desk);
    expect(home.empty()).toBe(true);
    desk.db.setTaskStartWait(android.id, waitReason("held", "أجّلها مدير المشروع: حتى يرفع المالك التعليق", "Put off by the project manager: the owner paused it"));
    home.news();
    expect(home.title()).toBe("Android build");
    expect(home.frame().querySelector("header")!.textContent).toContain(behind.replace(/(\d) /g, "$1\u00a0"));
  });

  it("names the time it goes on by itself, with the day when that is not today", () => {
    vi.setSystemTime(new Date(2027, 0, 4, 9, 0));
    const shown = (locale: BoardLocale, retryAt: Date) => {
      const desk = newDesk(locale);
      putOff(desk, retryAt.getTime());
      const text = openHome(desk).text();
      cleanup();
      return text;
    };
    expect(shown("en", new Date(2027, 0, 4, 14, 30))).toContain("the owner has the logo (goes on at 02:30 PM)");
    expect(shown("en", new Date(2027, 0, 5, 14, 30))).toContain("Tuesday, January 5");
    const arabic = shown("ar", new Date(2027, 0, 5, 14, 30));
    expect(arabic).toContain("ينتظر الشعار من المالك (تُستأنف");
    expect(arabic).toContain("02:30");
    expect(arabic).not.toMatch(/[٠-٩۰-۹]/);
    // The moment has come: the reason stays until the queue has looked at the task again.
    expect(shown("en", new Date(2027, 0, 4, 8, 59))).not.toContain("goes on at");
  });

  it.each([
    ["en", "Start now", "It waits its turn and starts by itself", 'Waiting for "Help page" to finish'],
    ["ar", "ابدأ الآن", "ينتظر دوره ويبدأ وحده", "بانتظار اكتمال «Help page»"],
  ] as const)("leaves him in peace when it now waits for something else, and says for what (%s)", async (locale, start, queued, why) => {
    const desk = newDesk(locale);
    const work = putOff(desk);
    const home = openHome(desk, {
      rpc: {
        dispatchTask: async () => {
          desk.db.setTaskStartWait(work.id, waitReason("waiting_tasks", "بانتظار اكتمال «Help page»", 'Waiting for "Help page" to finish', { asked: true }));
          return { snapshot: desk.board() };
        },
      },
    });
    await press(home.button(start));
    // He asked for it now, and it comes later.
    expect(told("info")).toEqual([queued]);
    expect(vi.mocked(toast.info).mock.calls[0]![1]).toMatchObject({ description: why });
    expect(home.empty()).toBe(true);
  });

  it("does not call him back when it now waits for something else", async () => {
    const desk = newDesk();
    const work = putOff(desk);
    for (const title of ["Read the contract", "Sign the contract"]) {
      vi.setSystemTime(Date.now() + 1);
      desk.task(title, { ownerKind: "human" });
    }
    let queue: () => void = () => undefined;
    const home = openHome(desk, {
      rpc: {
        dispatchTask: () =>
          new Promise((resolve) => {
            queue = () => {
              desk.db.setTaskStartWait(work.id, waitReason("waiting_tasks", "بانتظار اكتمال «Help page»", 'Waiting for "Help page" to finish', { asked: true }));
              resolve({ snapshot: desk.board() });
            };
          }),
      },
    });
    await press(home.button("Start now"));
    await press(home.button("Next"));
    await press(home.button("Next"));
    expect(home.title()).toBe("Sign the contract");
    await act(async () => queue());
    await settle();
    expect(home.title()).toBe("Sign the contract");
  });

  it.each([
    ["en", "Stopped work", "The printer did not answer", "Try again"],
    ["ar", "عمل متوقف", "لم تُجب الطابعة", "جرّب مرة أخرى"],
  ] as const)("says why it stopped and tries again on his word (%s)", async (locale, kind, blockedReason, again) => {
    const desk = newDesk(locale);
    const work = stopped(desk, { blockedReason });
    const home = openHome(desk);
    expect(home.text()).toContain(kind);
    expect(home.text()).toContain(blockedReason);
    await press(home.button(again));
    expect(home.sent()).toEqual([["dispatchTask", { taskId: work.id, force: true }]]);
    expect(told("info")).toEqual([]);
    expect(home.empty()).toBe(true);
  });

  it.each([
    ["Error: spawn EPERM at ChildProcess._handle.onexit (node:internal/child_process:285:19)\n    at onErrorNT src/server/worker.ts"],
    ["Worker became inactive past stale threshold. Owner review or retry needed."],
    ["Watchdog recovery failed: SqliteError: database is locked"],
    ["Provider turn failed with status 429"],
    [""],
  ])("says in his words that it did not finish, not in those of a program (%s)", (lastError) => {
    for (const [locale, says, again] of [
      ["en", "The work stopped before it was finished. Try again, or open its details to see why.", "Try again"],
      ["ar", "توقف العمل قبل أن يكتمل. جرّب مرة أخرى، أو افتح تفاصيله لترى السبب.", "جرّب مرة أخرى"],
    ] as const) {
      const desk = newDesk(locale);
      stopped(desk, { lastError });
      const home = openHome(desk);
      expect(home.text()).toContain(says);
      expect(home.text()).not.toMatch(/Error|EPERM|spawn|node:|onexit|threshold|Watchdog/);
      expect(home.button(again)).toBeTruthy();
      cleanup();
    }
  });

  it("shows a sentence that was written for him as it is", () => {
    const desk = newDesk("ar");
    stopped(desk, { lastError: "رُفضت هذه المهمة لأسباب تتعلق بالسلامة (Codex). يقرر مدير المشروع الخطوة التالية." });
    expect(openHome(desk).text()).toContain("رُفضت هذه المهمة لأسباب تتعلق بالسلامة (Codex).");
  });

  it("does not ask him about work he stopped himself: it rests where he can take it up again", () => {
    const desk = newDesk();
    const work = stopped(desk, { blockedKind: "owner_hold", blockedReason: "Stopped by the owner. It goes on only when the owner starts it again." });
    expect(openHome(desk).empty()).toBe(true);
    expect(ownerQueue(desk.board()).later).toMatchObject([{ kind: "blocked", taskId: work.id, why: "his_answer" }]);
  });

  it("work that he has put off opens with a press on its name", () => {
    const desk = newDesk();
    const work = stopped(desk, { title: "Draw the start page", blockedKind: "owner_hold", blockedReason: "Stopped by the owner. It goes on only when the owner starts it again." });
    const [onOpenTask, snapshot] = [vi.fn(), desk.board()];
    const Part = () => <LaterMatters items={ownerQueue(snapshot).later} snapshot={snapshot} locale="en" onShowCard={vi.fn()} onOpenTask={onOpenTask} />;
    const view = renderSlot({ component: Part }, {}, { pluginId: "executive-center", rpc: serverOf(desk) as never });
    fireEvent.click(view.getByRole("button", { name: "Put off (1)" }));
    fireEvent.click(view.getByRole("button", { name: /^Draw the start page/ }));
    expect(onOpenTask.mock.calls).toEqual([[work.id]]);
  });

  it.each([
    ["en", "Buy the domain nova.app", "Try again", "We ask you once more before it happens", "Yes, do it"],
    ["ar", "شراء النطاق nova.app", "جرّب مرة أخرى", "نسألك مرة ثانية قبل التنفيذ", "نعم، نفّذه"],
  ] as const)("starts only after a second look when it is one of the 5 matters (%s)", async (locale, title, start, line, yes) => {
    for (const kind of ["stopped", "put off"] as const) {
      const desk = newDesk(locale);
      const work = kind === "stopped" ? stopped(desk, { title, targetOutcome: "12 USD a year" }) : putOff(desk, null, { title, targetOutcome: "12 USD a year" });
      const home = openHome(desk);
      const button = home.button(kind === "stopped" ? start : locale === "ar" ? "ابدأ الآن" : "Start now");
      expect(home.text()).toContain(line);
      await press(button);
      expect(home.sent()).toEqual([]);
      const confirm = home.card().getByRole("group", { name: /^(?:Confirm|تأكيد)$/ }).textContent;
      for (const text of [title, "12 USD a year"]) expect(confirm).toContain(text);
      await pressAgain(home.button(yes));
      expect(home.sent()).toEqual([]);
      pause();
      await press(home.button(yes));
      expect(home.sent()).toEqual([["dispatchTask", { taskId: work.id, force: true }]]);
      cleanup();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it.each(["put off", "stopped"])("comes back to him when the start did not work, also when he went on meanwhile (%s)", async (kind) => {
    const desk = newDesk();
    if (kind === "stopped") stopped(desk, { blockedReason: "The printer did not answer" });
    else putOff(desk);
    vi.setSystemTime(Date.now() + 1);
    desk.task("Upload the menu to the storage", { ownerKind: "human" });
    let fail: (err: Error) => void = () => undefined;
    const home = openHome(desk, { rpc: { dispatchTask: () => new Promise((_, reject) => (fail = reject)) } });
    while (home.title() !== "Print the menu") await press(home.button("Next"));
    await press(home.button(/^(?:Start now|Try again)$/));
    await press(home.button(/^(?:Next|Previous)$/));
    expect(home.title()).toBe("Upload the menu to the storage");
    await act(async () => fail(new Error("SqliteError: disk I/O error at prepare")));
    await settle();
    expect(told("error")).toEqual(["Could not start the task. Please try again."]);
    expect(home.title()).toBe("Print the menu");
    expect(home.button(/^(?:Start now|Try again)$/)).toBeTruthy();
  });

  it("stays when the work stopped again at once, with the new reason", async () => {
    const desk = newDesk();
    const work = stopped(desk, { blockedReason: "The printer did not answer" });
    const home = openHome(desk, {
      rpc: {
        dispatchTask: async () => {
          desk.db.updateTask(work.id, { blockedReason: "There is no paper in the printer" }, "owner");
          return { snapshot: desk.board() };
        },
      },
    });
    await press(home.button("Try again"));
    expect(home.text()).toContain("There is no paper in the printer");
    expect(home.button("Try again")).toBeTruthy();
  });

  it("leads to the details of the work", async () => {
    const desk = newDesk();
    const work = putOff(desk);
    const home = openHome(desk);
    await press(home.other("Open the details of the work"));
    expect(home.onOpenTask).toHaveBeenCalledWith(work.id);
    expect(home.sent()).toEqual([]);
  });
});

/** One matter of every kind of card in this file, in one project. */
function everyCard(desk: Desk, projectId = NOVA) {
  const { db } = desk;
  const work = (title: string, patch: Partial<TaskItem> = {}) => desk.task(title, patch, projectId);
  desk.request(command("npm test", { reason: "to check the menu" }), { id: "int_command", task: work("T2.1: Draw the menu") });
  desk.request(approval({ kind: "file_change", changes: [{ path: "menu.html" }] }), { id: "int_files", projectId });
  desk.request(computerUse.payload, { id: "int_computer", projectId, origin: computerUse.origin });
  desk.request(ask({ id: "colour", prompt: "Which colour?", options: [option("blue", "Blue", "Like the sea"), option("red", "Red")] }), { id: "int_question", projectId });
  for (const [i, kind] of TAKEOVERS.entries()) {
    const hands = work(`Room ${i + 1}`, { stage: "doing", activeThreadId: `thr_${kind}` });
    db.createTakeoverSession({ projectId, taskId: hands.id, threadId: `thr_${kind}`, kind, summary: "Sign in", targetUrl: "https://example.com/login" });
  }
  work("Draw the poster", { stage: "review", reviewLane: "owner" });
  work("Draw the flag", { stage: "review", reviewLane: "owner", criticVerdict: "revise", criticSummary: "The colour is missing" });
  work("Read the contract", { ownerKind: "human" });
  const shop = work("Open the shop");
  for (const title of ["Sign the contract", "Pay the rent"]) db.createSubtask({ taskId: shop.id, title, ownerKind: "human", humanOnlyReason: "payment_legal_or_owner_signoff" });
  db.updateProjectProfile({ projectId, autonomyMode: "supervised" });
  work("Print the menu", { stage: "blocked", blockedReason: "The printer did not answer" });
  db.setTaskStartWait(work("Load test").id, waitReason("held", "أجّلها المدير حتى يأذن المالك", "Put off until the owner allows it"));
}

describe("every card", () => {
  /** What stands under "Something else", from what he does to what he only opens. */
  const IN_ORDER = [
    /own words|with a note|Ask for a change|whole chat|Let the team|بكلماتي|ملاحظة|اطلب تعديلاً|كلها|للفريق/,
    /manager decide|المدير يقرر/,
    /don't understand|لم أفهم/,
    /^(?:Later|لاحقاً)$/,
    /agent's chat|محادثة الوكيل/,
    /details of the work|تفاصيل العمل/,
  ];
  /** Words of the team. Only the text of a command and the last fold may hold them. */
  const TEAM_WORDS =
    /تحقق|\b(?:2FA|CAPTCHA|UAC|admin|grants?|merge[ds]?|branch|worktree|evidence|critic|escalation|payload|takeover|subtask|npm|L[1-4])\b|\b(?:thr|proj|task|int)_/i;
  it.each(["en", "ar"] as const)("is built so that a finger, the keyboard and a screen reader can use it (%s)", async (locale) => {
    const desk = newDesk(locale);
    everyCard(desk);
    const home = openHome(desk);
    const [next, more, technical, later] =
      locale === "ar" ? ["التالي", "شيء آخر", "التفاصيل التقنية", "لاحقاً"] : ["Next", "Something else", "Technical details", "Later"];
    const { waiting } = ownerQueue(desk.board());
    const total = waiting.length;
    expect(total).toBe(4 + TAKEOVERS.length + 6);
    for (const [i, item] of waiting.entries()) {
      if (home.maybe(more)) fireEvent.click(home.button(more));
      const where = `${i + 1}: ${home.title()}`;
      const ways = [...home.frame().querySelectorAll(".cc-other-ways > button")].map((b) => b.querySelector(".cc-answer-title")!.textContent!);
      const places = ways.map((way) => IN_ORDER.findIndex((kind) => kind.test(way)));
      expect(places, `${where}: ${ways.join(" | ")}`).toEqual([...places].sort((a, b) => a - b));
      expect(places, where).not.toContain(-1);
      // An agent in the middle of its work cannot wait until tomorrow for a permission.
      expect(home.maybe(later) !== null, where).toBe(item.kind !== "interaction" || item.interaction.category === "user_question");
      const read = home.frame().cloneNode(true) as HTMLElement;
      read.querySelector(".cc-command-text")?.remove();
      expect(read.textContent, where).not.toMatch(TEAM_WORDS);
      if (home.maybe(technical)) {
        expect(home.card().getAllByRole("button").at(-1), where).toBe(home.button(technical));
        fireEvent.click(home.button(technical));
        expect(home.button(technical).nextElementSibling?.textContent?.trim(), where).toBeTruthy();
      }
      const said = [...home.frame().querySelectorAll("h2, p, li, .cc-answer-title, .cc-answer-note")].map((e) => e.textContent!.trim());
      expect(said.filter((text, at) => said.indexOf(text) !== at), where).toEqual([]);
      const controls = [...home.frame().querySelectorAll<HTMLElement>("button, a, input, textarea, select")];
      for (const control of controls) {
        expect(control.querySelector("button, a, input, textarea, select"), where).toBeNull();
        expect(control.getAttribute("aria-label") ?? control.textContent, where).toMatch(/\p{L}/u);
      }
      const names = controls.map((c) => c.getAttribute("aria-label") ?? c.textContent);
      expect(new Set(names).size, `${where}: ${names.join(" | ")}`).toBe(names.length);
      for (const group of home.frame().querySelectorAll(".cc-answers, .cc-other-ways")) expect(group.children.length, where).toBeGreaterThan(0);
      // One thing at most is suggested, and it stands before everything else he could do.
      expect(home.frame().querySelectorAll(".cc-answer-main").length, where).toBeLessThanOrEqual(1);
      expect(home.text(), where).not.toMatch(/[٠-٩۰-۹]|undefined|null|NaN|\[object|_[a-z]+_|T2\.1/);
      if (locale === "ar") expect(home.text().replace(/Nova|npm test[^.]*|example\.com\/login/g, ""), where).toMatch(/\p{Script=Arabic}/u);
      if (i < total - 1) {
        pause();
        await press(home.button(next));
      }
    }
    expect((home.button(next) as HTMLButtonElement).disabled).toBe(true);
    expect(home.sent()).toEqual([]);
  });

  it.each(["en", "ar"] as const)("has one name: in the list, on the card, in a notice and wherever else he finds it (%s)", async (locale) => {
    const desk = newDesk(locale);
    everyCard(desk);
    desk.request(ask({ id: "cloth", prompt: "Which cloth?" }, { id: "size", prompt: "Which size?" }), { id: "int_two", task: desk.task("Print the shirts") });
    desk.db.askDecision({ projectId: NOVA, prompt: "Do we open on Sunday?", choices: ["Yes", "No"] });
    desk.db.createEscalation({ projectId: NOVA, taskId: desk.task("Bake the bread").id, level: "human", obstacleSummary: "The oven is cold" });
    const home = openHome(desk);
    const board = desk.board();
    const { waiting } = ownerQueue(board);
    const names = waiting.map((item) => nameOf(item, board, locale === "ar"));
    expect(waiting.map((item) => noticeWords({} as never, item, board, locale === "ar").title)).toEqual(names);

    const list = () => fireEvent.click(home.button(/, show all|، أظهر الكل/));
    list();
    const rows = () => [...home.frame().querySelectorAll<HTMLElement>(".cc-matter-row")];
    expect(rows().map((row) => row.querySelector(".cc-matter-about")!.textContent)).toEqual(names);
    for (const [i, name] of names.entries()) {
      fireEvent.click(rows()[i]!);
      expect(home.title()).toBe(name);
      list();
    }
  });

  it.each([
    ["en", ["Question", "Work to review", "Obstacle"], ", "],
    ["ar", ["سؤال", "عمل للمراجعة", "عائق"], "، "],
  ] as const)("the list says before each line what it is, in the words of its card, and which project it is from (%s)", (locale, kinds, comma) => {
    const desk = newDesk(locale);
    desk.db.askDecision({ projectId: NOVA, prompt: "Do we open on Sunday?", choices: ["Yes", "No"] });
    desk.task("The menu of the bakery", { stage: "review", reviewLane: "owner" });
    desk.db.createEscalation({ projectId: NOVA, taskId: desk.task("Bake the bread").id, level: "human", obstacleSummary: "The oven is cold" });
    const home = openHome(desk);
    fireEvent.click(home.button(/, show all|، أظهر الكل/));
    const project = desk.db.getProject(NOVA)!.name;
    const said = [...home.frame().querySelectorAll(".cc-matter-from")].map((from) => from.textContent);
    expect([...said].sort()).toEqual(kinds.map((kind) => `${kind}${comma}${project}`).sort());
  });

  it("a long name in the list ends at a whole word, and no rule cuts it anywhere else", () => {
    const desk = newDesk("ar");
    const prompt = "كيف نكمل الفحص على جهازك الآن؟ يحتاج التحديث الأخير إلى إعادة تشغيل Windows مرة واحدة قبل أن يكمل الفريق فحص اللعبة على الشاشة الكبيرة وعلى الهاتف وبعد ذلك على التلفاز";
    desk.db.askDecision({ projectId: NOVA, prompt, choices: ["نعم", "لا"] });
    desk.db.askDecision({ projectId: NOVA, prompt: "أي لون؟", choices: ["أزرق", "أخضر"] });
    const home = openHome(desk);
    fireEvent.click(home.button(/، أظهر الكل/));
    const about = [...home.frame().querySelectorAll<HTMLElement>(".cc-matter-about")].find((name) => name.textContent!.includes("Windows"))!;
    expect(about.textContent).toMatch(/\p{L}…$/u);
    expect(prompt).toContain(`${about.textContent!.slice(0, -1)} `);
    expect(about.classList).toContain("cc-row-whole");
  });

  it("stays away while its project is hidden, and comes back with it", () => {
    const desk = newDesk();
    desk.task("Draw the logo");
    everyCard(desk, "proj_atlas");
    const total = ownerQueue(desk.board()).waiting.length;
    desk.db.updateProjectProfile({ projectId: "proj_atlas", hidden: true });
    const home = openHome(desk);
    expect(home.empty()).toBe(true);
    expect(home.view.container.querySelector("h1")!.textContent).toContain("Nothing waits for you.");
    desk.db.updateProjectProfile({ projectId: "proj_atlas", hidden: false });
    home.news();
    expect(home.view.container.querySelector("h1")!.textContent).toContain(`${total} things wait for you.`);
    expect(home.text()).toContain("Atlas");
  });
});

describe("one matter at a time", () => {
  /** Work of his own, the oldest first. */
  const chores = (desk: Desk, ...titles: string[]) =>
    titles.map((title) => {
      vi.setSystemTime(Date.now() + 1);
      return desk.task(title, { ownerKind: "human" });
    });
  /** Where he is, as it is read aloud. */
  const place = (home: ReturnType<typeof openHome>) =>
    home.frame().querySelector(".cc-owner-card-place")?.getAttribute("aria-label")?.split(/[,،]/)[0] ?? null;
  const focused = () => document.activeElement;
  /** Presses what has the focus, as Enter does it. */
  const enter = async (element: HTMLElement) => {
    element.focus();
    expect(focused()).toBe(element);
    fireEvent.click(element);
    await settle();
  };

  it.each([
    ["en", "Next", "Previous", (n: number) => `${n} of 3`],
    ["ar", "التالي", "السابق", (n: number) => `${n} من 3`],
  ] as const)("goes forward and back, and says where he is (%s)", async (locale, next, previous, at) => {
    const desk = newDesk(locale);
    chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    expect(home.card().getAllByRole("heading").map((h) => h.textContent)).toEqual(["Read the contract"]);
    expect(place(home)).toBe(at(1));
    expect(home.maybe(previous)).toBeNull();
    await press(home.button(next));
    expect([home.title(), place(home)]).toEqual(["Sign the contract", at(2)]);
    await press(home.button(next));
    expect([home.title(), place(home)]).toEqual(["Send the contract", at(3)]);
    expect((home.button(next) as HTMLButtonElement).disabled).toBe(true);
    await press(home.button(previous));
    expect([home.title(), place(home)]).toEqual(["Sign the contract", at(2)]);
    expect((home.button(next) as HTMLButtonElement).disabled).toBe(false);
    expect(home.sent()).toEqual([]);
  });

  it.each([
    ["en", "Next", (n: number) => `${n} of 3, show all`, "Close the list", "A step for you, Nova"],
    ["ar", "التالي", (n: number) => `${n} من 3، أظهر الكل`, "إغلاق القائمة", "خطوة لك، Nova"],
  ] as const)("shows all of them in a list, and leads to the one he chooses (%s)", async (locale, next, show, close, from) => {
    const desk = newDesk(locale);
    chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    await press(home.button(next));
    await enter(home.button(show(2)));
    expect(home.button(close).getAttribute("aria-expanded")).toBe("true");
    const rows = () => within(home.card().getByRole("list")).getAllByRole("button");
    expect(rows().map((row) => [...row.children].map((line) => line.textContent))).toEqual([
      [from, "Read the contract"],
      [from, "Sign the contract"],
      [from, "Send the contract"],
    ]);
    expect(rows().map((row) => row.getAttribute("aria-current"))).toEqual([null, "true", null]);
    // Only the list is there: nothing can be decided from it.
    expect(home.card().queryByRole("heading")).toBeNull();
    expect(home.card().getAllByRole("button")).toEqual([home.button(close), ...rows()]);

    fireEvent.keyDown(focused()!, { key: "Escape" });
    expect([home.title(), focused()]).toEqual(["Sign the contract", home.button(show(2))]);
    await enter(home.button(show(2)));
    await enter(rows()[2]!);
    expect([home.title(), place(home)]).toEqual(["Send the contract", show(3).split(/[,،]/)[0]]);
    expect(home.frame().contains(focused())).toBe(true);
    expect(home.sent()).toEqual([]);
  });

  it("shows each one from its beginning, and does not move the page while he reads further down", async () => {
    const desk = newDesk();
    const [, sign] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    const page = document.scrollingElement ?? document.documentElement;
    const cardReaches = (top: number, bottom: number) =>
      vi.spyOn(home.frame(), "getBoundingClientRect").mockReturnValue({ top, bottom } as DOMRect);
    page.scrollTop = 500;
    cardReaches(-400, 300);
    await press(home.button("Next"));
    expect([home.title(), page.scrollTop]).toEqual(["Sign the contract", 92]);

    page.scrollTop = 900;
    cardReaches(-800, -100);
    desk.db.updateTask(sign!.id, { stage: "done" }, "owner");
    home.news();
    expect([home.title(), page.scrollTop]).toEqual(["Send the contract", 900]);

    page.scrollTop = 40;
    cardReaches(60, 500);
    pause();
    await press(home.button("Previous"));
    expect([home.title(), page.scrollTop]).toEqual(["Read the contract", 40]);
  });

  it.each(["his answer", "the arrow", "a row of the list"])("a short card that takes the place of a long one does not stay above the screen (%s)", async (way) => {
    const desk = newDesk();
    chores(desk, "Read the contract", "Sign the contract");
    const home = openHome(desk);
    const page = document.scrollingElement ?? document.documentElement;
    /** He has scrolled down 800. What stands there ends below the upper edge, and the short card above it. */
    vi.spyOn(home.frame(), "getBoundingClientRect").mockImplementation(() => {
      const isShort = home.card().queryByRole("heading", { level: 2 })?.textContent === "Sign the contract";
      return { top: 100 - page.scrollTop, bottom: (isShort ? 500 : 1200) - page.scrollTop } as DOMRect;
    });
    page.scrollTop = 800;
    if (way === "his answer") await press(home.button("Done"));
    else if (way === "the arrow") await press(home.button("Next"));
    else {
      await press(home.button("1 of 2, show all"));
      pause();
      page.scrollTop = 800;
      await press(within(home.card().getByRole("list")).getAllByRole("button")[1]!);
    }
    expect([home.title(), page.scrollTop]).toEqual(["Sign the contract", 92]);
  });

  it("keeps the list of all matters up to date, and closes it when only one is left", async () => {
    const desk = newDesk();
    const [read, sign] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    await enter(home.button("1 of 3, show all"));
    desk.db.updateTask(read!.id, { stage: "done" }, "owner");
    home.news();
    expect(home.card().getAllByRole("listitem").map((row) => row.textContent)).toEqual(["A step for you, NovaSign the contract", "A step for you, NovaSend the contract"]);
    desk.db.updateTask(sign!.id, { stage: "done" }, "owner");
    home.news();
    expect(home.card().queryByRole("list")).toBeNull();
    expect(home.title()).toBe("Send the contract");
    expect(home.frame().contains(focused())).toBe(true);
  });

  it("offers no way to another one when only one thing waits", () => {
    const desk = newDesk();
    chores(desk, "Read the contract");
    const home = openHome(desk);
    expect(place(home)).toBeNull();
    expect(home.other("Open the details of the work")).toBeTruthy();
    for (const name of ["Next", "Previous"]) expect(home.maybe(name)).toBeNull();
  });

  it.each([
    ["en", "Remind me in 2 hours", "Previous", (n: number, of: number) => `${n} of ${of}`],
    ["ar", "ذكّرني بعد ساعتين", "السابق", (n: number, of: number) => `${n} من ${of}`],
  ] as const)("goes away until the time he chose, and comes back then (%s)", async (locale, later, previous, at) => {
    const desk = newDesk(locale);
    const [read] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    const until = Date.now() + 2 * 3_600_000;
    await press(home.other(later));
    expect(home.sent()).toEqual([["remindMeLater", { key: `own_step_${read!.id}`, until }]]);
    expect([home.title(), place(home)]).toEqual(["Sign the contract", at(1, 2)]);

    vi.setSystemTime(until);
    home.news();
    // He stays on what he looks at.
    expect([home.title(), place(home)]).toEqual(["Sign the contract", at(2, 3)]);
    await press(home.button(previous));
    expect(home.title()).toBe("Read the contract");
  });

  it("leaves him in peace when he has put off everything", async () => {
    const desk = newDesk();
    const work = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    for (const { title } of work) {
      pause();
      expect(home.title()).toBe(title);
      await press(home.other("Remind me tomorrow morning"));
    }
    expect(home.empty()).toBe(true);
    expect(ownerQueue(desk.board()).later).toMatchObject([{ why: "postponed" }, { why: "postponed" }, { why: "postponed" }]);
  });

  it("begins with what holds up most work, in the words written for him", async () => {
    const desk = newDesk("ar");
    const handOver = (title: string, summary: string, instructionsAr: string) => {
      const work = desk.task(title, { stage: "doing", activeThreadId: `thr_${title}` });
      desk.db.createTakeoverSession({ projectId: NOVA, taskId: work.id, threadId: `thr_${title}`, kind: "manual_override", summary, instructionsAr });
      return work;
    };
    handOver("Sign in to the store", "session_expired=true", "سجّل دخولك إلى المتجر\nثم اضغط «أنهيت».");
    vi.setSystemTime(Date.now() + 1);
    const asks = handOver("Try the game window", "approval_pending allowedInThisThread=false", "اسمح للوكيل برؤية نافذة اللعبة\nثم اضغط «أنهيت».");
    const fix = desk.task("Fix the back button");
    desk.db.setTaskStartWait(fix.id, waitReason("path_busy", "ينتظر", "waits", { taskIds: [asks.id] }));
    desk.db.setTaskStartWait(desk.task("Ship it").id, waitReason("waiting_tasks", "ينتظر", "waits", { taskIds: [fix.id] }));
    const home = openHome(desk);
    expect(home.title()).toBe("اسمح للوكيل برؤية نافذة اللعبة");
    expect(home.frame().querySelector("header")!.textContent).toContain("عطّل عملين");
    // The agent's own words are there for whoever wants them, folded away.
    fireEvent.click(home.button("شيء آخر"));
    expect(home.text()).not.toContain("approval_pending");
    fireEvent.click(home.button("التفاصيل التقنية"));
    expect(home.text()).toContain("approval_pending");
    await press(home.button("التالي"));
    expect(home.title()).toBe("سجّل دخولك إلى المتجر");
    expect(home.frame().querySelector("header")!.textContent).not.toMatch(/عطّل/);
  });

  it("stays on what he looks at when something more urgent comes in", async () => {
    const desk = newDesk();
    chores(desk, "Read the contract", "Sign the contract");
    const home = openHome(desk);
    desk.request(command("npm test"));
    home.news();
    expect([home.title(), place(home)]).toEqual(["Read the contract", "2 of 3"]);
    await press(home.button("Previous"));
    expect(home.text()).toContain("npm test");
  });

  it("shows the next one when the team settled it, and ignores the click that was meant for it", async () => {
    const desk = newDesk();
    const [, sign, send] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk);
    await press(home.button("Next"));
    desk.db.updateTask(sign!.id, { stage: "done" }, "owner");
    home.news();
    expect([home.title(), place(home)]).toEqual(["Send the contract", "2 of 2"]);
    await press(home.button("Done"));
    expect(home.sent()).toEqual([]);
    pause();
    await press(home.button("Done"));
    expect(home.sent()).toEqual([held("done", send!.id)]);
    expect(home.title()).toBe("Read the contract");
  });

  it("goes away with the last thing that waited", () => {
    const desk = newDesk();
    const [only] = chores(desk, "Read the contract");
    const home = openHome(desk);
    desk.db.updateTask(only!.id, { stage: "done" }, "owner");
    home.news();
    expect(home.empty()).toBe(true);
    // The next matter is shown again.
    chores(desk, "Sign the contract");
    home.news();
    expect(home.title()).toBe("Sign the contract");
  });

  it("shows the one a notice is about, and lets him go on from there", async () => {
    const desk = newDesk();
    const [read, , send] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
    const home = openHome(desk, { askedCard: `own_step_${send!.id}` });
    expect([home.title(), place(home)]).toEqual(["Send the contract", "3 of 3"]);
    expect(focused()).toBe(home.frame());
    pause();
    await press(home.button("Previous"));
    home.news();
    expect(home.title()).toBe("Sign the contract");
    home.ask(null);
    expect(home.title()).toBe("Sign the contract");
    // A notice while the page is open.
    home.ask(`own_step_${read!.id}`);
    expect(home.title()).toBe("Read the contract");
    expect(focused()).toBe(home.frame());
  });

  it("shows what waits when the matter of the notice is settled already", () => {
    const desk = newDesk();
    const [read] = chores(desk, "Read the contract", "Sign the contract");
    desk.db.updateTask(read!.id, { stage: "done" }, "owner");
    const home = openHome(desk, { askedCard: `own_step_${read!.id}` });
    expect(home.title()).toBe("Sign the contract");
  });

  describe("says how many other tasks wait for it", () => {
    const waits = { en: [/holds up/, "holds up 1 task", "holds up 2 tasks"], ar: [/عطّل/, "عطّل عملاً واحداً", "عطّل عملين"] } as const;
    const behind = (desk: Desk, work: TaskItem, ...titles: string[]) => {
      for (const title of titles) desk.db.setTaskDependencies(desk.task(title).id, [work.id]);
    };
    it.each(["en", "ar"] as const)("and nothing when no other task does (%s)", (locale) => {
      const [any, one, two] = waits[locale];
      const shown = (prepare: (desk: Desk) => void) => {
        const desk = newDesk(locale);
        prepare(desk);
        const text = openHome(desk).frame().querySelector("header")!.textContent!;
        cleanup();
        // The number never stands at the end of a line, away from its noun.
        return text.replaceAll("\u00a0", " ");
      };
      const ask = (desk: Desk, blocking: boolean) => {
        const work = desk.task("Draw the menu");
        return desk.db.askDecision({ projectId: NOVA, taskId: work.id, prompt: "Paper or cloth?", choices: ["Paper", "Cloth"], blocking })!;
      };
      const restFor = (desk: Desk, questionId: string) =>
        desk.db.setTaskStartWait(desk.task("Print the menu").id, waitReason("held", "أجّلها المدير", "Put off", { questionId }));

      expect(shown((desk) => chores(desk, "Read the contract"))).not.toMatch(any);
      expect(shown((desk) => behind(desk, chores(desk, "Read the contract")[0]!, "Open the shop"))).toContain(one);
      expect(shown((desk) => behind(desk, chores(desk, "Read the contract")[0]!, "Open the shop", "Invite the guests"))).toContain(two);
      // Finished work stands still for nobody but those behind it.
      expect(shown((desk) => void desk.task("Draw the menu", { stage: "review", reviewLane: "owner" }))).not.toMatch(any);
      expect(shown((desk) => behind(desk, desk.task("Draw the menu", { stage: "review", reviewLane: "owner" }), "Open the shop"))).toContain(one);
      // The card names the task that asks, so only the others are counted.
      expect(shown((desk) => void ask(desk, true))).not.toMatch(any);
      expect(shown((desk) => restFor(desk, ask(desk, true).id))).toContain(one);
      // The task that asked goes on without him; the other one rests until he answers.
      expect(shown((desk) => restFor(desk, ask(desk, false).id))).toContain(one);
    });
  });

  it.each([
    [3, "يعطّل 3 أعمال"],
    [11, "يعطّل 11 عملاً"],
  ])("counts %i works as Arabic counts them", (n, text) => {
    const desk = newDesk("ar");
    const work = desk.task("Draw the menu", { stage: "review", reviewLane: "owner" });
    for (let i = 0; i < n; i++) desk.db.setTaskDependencies(desk.task(`Print page ${i}`).id, [work.id]);
    expect(openHome(desk).frame().querySelector("header")!.textContent!.replaceAll("\u00a0", " ")).toContain(`عمل للمراجعة، ${text}`);
  });

  it("says of a step what is said of a step", () => {
    const desk = newDesk("ar");
    desk.db.setTaskDependencies(desk.task("Open the shop").id, [desk.task("Read the contract", { ownerKind: "human" }).id]);
    expect(openHome(desk).frame().querySelector("header")!.textContent!.replaceAll("\u00a0", " ")).toContain("خطوة لك، تعطّل عملاً واحداً");
  });

  it("sends an answer once, and he can go on with the next one meanwhile", async () => {
    const desk = newDesk();
    const [read, sign] = chores(desk, "Read the contract", "Sign the contract");
    const arrived: (() => void)[] = [];
    const { holdOwnerAction } = serverOf(desk);
    const home = openHome(desk, {
      rpc: { holdOwnerAction: (pressed: never) => new Promise((resolve) => arrived.push(() => resolve(holdOwnerAction!(pressed)))) },
    });
    const done = home.button("Done") as HTMLButtonElement;
    await press(done);
    expect(done.disabled).toBe(true);
    expect((home.button("Let the team do it") as HTMLButtonElement).disabled).toBe(true);
    await pressAgain(done);
    expect(home.sent()).toHaveLength(1);

    await press(home.button("Next"));
    expect(home.title()).toBe("Sign the contract");
    expect((home.button("Done") as HTMLButtonElement).disabled).toBe(false);
    await press(home.button("Done"));
    expect(home.sent()).toHaveLength(2);
    // The first answer arrives. He stays where he went, and its own answer is still on its way.
    await act(async () => arrived[0]!());
    await settle();
    expect([home.title(), place(home)]).toEqual(["Sign the contract", null]);
    expect((home.button("Done") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => arrived[1]!());
    await settle();
    expect(home.empty()).toBe(true);
    expect(desk.db.listHeldActions().map((a) => a.key)).toEqual([`own_step_${read!.id}`, `own_step_${sign!.id}`]);
  });

  describe("the keyboard stays with the cards", () => {
    it("after an answer, so that a second Enter answers nothing", async () => {
      const desk = newDesk();
      const [read] = chores(desk, "Read the contract", "Sign the contract");
      const home = openHome(desk);
      await enter(home.button("Done"));
      expect(home.title()).toBe("Sign the contract");
      expect(focused()).toBe(home.frame());
      fireEvent.click(focused()!);
      await settle();
      expect(home.sent()).toEqual([held("done", read!.id)]);
    });

    it("after he puts a matter off", async () => {
      const desk = newDesk();
      chores(desk, "Read the contract", "Sign the contract");
      const home = openHome(desk);
      await enter(home.other("Remind me in 2 hours"));
      expect(home.title()).toBe("Sign the contract");
      expect(focused()).toBe(home.frame());
    });

    it("at both ends", async () => {
      const desk = newDesk();
      chores(desk, "Read the contract", "Sign the contract", "Send the contract");
      const home = openHome(desk);
      await enter(home.button("Next"));
      // In the middle the button stays under his finger.
      expect(focused()).toBe(home.button("Next"));
      await enter(home.button("Next"));
      expect(focused()).toBe(home.frame());
      await enter(home.button("Previous"));
      expect(focused()).toBe(home.button("Previous"));
      await enter(home.button("Previous"));
      expect(home.title()).toBe("Read the contract");
      expect(focused()).toBe(home.frame());
    });

    it("when the team settles what he was about to answer", () => {
      const desk = newDesk();
      const [read] = chores(desk, "Read the contract", "Sign the contract");
      const home = openHome(desk);
      home.button("Done").focus();
      desk.db.updateTask(read!.id, { stage: "done" }, "owner");
      home.news();
      expect(home.title()).toBe("Sign the contract");
      expect(focused()).toBe(home.frame());
    });

    it("and is never taken from where he writes", async () => {
      const desk = newDesk();
      const [read] = chores(desk, "Read the contract", "Sign the contract", "Send the contract");
      const home = openHome(desk);
      const box = home.view.getAllByRole("textbox")[0]!;
      box.focus();
      desk.db.updateTask(read!.id, { stage: "done" }, "owner");
      home.news();
      expect(home.title()).toBe("Sign the contract");
      expect(focused()).toBe(box);
      // Nor given to the cards when nothing had it.
      box.blur();
      desk.db.updateTask(desk.board().tasks.find((t) => t.title === "Sign the contract")!.id, { stage: "done" }, "owner");
      home.news();
      expect(home.title()).toBe("Send the contract");
      expect(focused()).toBe(document.body);
    });
  });
});

describe("with the real server behind the cards", () => {
  const SLOW = 90_000;
  const cleanUp: (() => Promise<unknown>)[] = [];
  beforeEach(() => {
    vi.useRealTimers();
    // Time goes by as ever, only the seconds in which he can take a press back are skipped.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  });
  afterEach(async () => {
    while (cleanUp.length > 0) await cleanUp.pop()!();
  }, SLOW);

  /** The agents belong to Cloudroom: here they only get a number, and what they are told is kept. */
  async function realDesk(locale: BoardLocale = "en") {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-owner-cards-"));
    cleanUp.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const heard: { threadId: string; text: string }[] = [];
    const text = (input: unknown) => JSON.stringify(input);
    let started = 0;
    const thread = (id: string) => makeThreadResponse({ id, projectId: NOVA });
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () =>
            [NOVA, "proj_atlas"].map((id, i) => ({ id, name: i === 0 ? "Nova" : "Atlas", kind: "standard", gitRemoteUrl: null, createdAt: i + 1, updatedAt: i + 1 })),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
        threads: {
          spawn: async (args: { prompt?: string }) => {
            const id = `thr_new_${(started += 1)}`;
            heard.push({ threadId: id, text: text(args.prompt) });
            return thread(id);
          },
          get: async ({ threadId }: { threadId: string }) => thread(threadId),
          stop: async () => ({ ok: true }),
          send: async ({ threadId, input }: { threadId: string; input: unknown }) => {
            heard.push({ threadId, text: text(input) });
            return { ok: true };
          },
          output: async () => ({ output: "" }),
          experimental_findByRequestId: async () => ({ state: "none", threadId: null, thread: null }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
      } as never,
    });
    await plugin(bb);
    cleanUp.push(() => harness.lifecycle.dispose());
    const rpc = harness.behavior.callRpc;
    await rpc("getBoardSnapshot", null);
    const desk = newDesk(locale, new ExecutiveCenterDb(bb.storage.database()));
    const real = Object.fromEntries(Object.keys(serverOf(desk)).map((method) => [method, (input: never) => rpc(method, input)])) as Handlers;
    const task = (title: string) => desk.db.getSnapshot().tasks.find((t) => t.title === title)!;
    const step = (title: string) => desk.db.getSnapshot().subtasks.find((s) => s.title === title)!;
    return { ...desk, rpc, now: { task, step }, heard, open: () => openHome(desk, { rpc: real }) };
  }
  /** Enter on a button, and the answer of the server to it. */
  const choose = async (home: ReturnType<typeof openHome>, element: HTMLElement) => {
    const before = home.sent().length;
    // The page and the server have a clock each: what he does now is later than what he saw.
    vi.setSystemTime(Date.now() + 10);
    fireEvent.click(element);
    await waitFor(() => expect(home.sent().length).toBeGreaterThan(before));
    await waitFor(() => expect(home.empty() || !home.frame().querySelector(":disabled:not(.cc-round-btn)")).toBe(true), { timeout: 15_000 });
  };
  /** He does not take it back: the seconds pass, and the team hears of it. */
  const pass = async (desk: Desk, home: ReturnType<typeof openHome>) => {
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS + 1_000));
    await waitFor(() => expect(desk.db.listHeldActions()).toEqual([]), { timeout: 15_000 });
    home.news();
  };

  it("his own work ends with its last step", async () => {
    const desk = await realDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    for (const title of ["Read the contract", "Sign the contract"]) desk.db.createSubtask({ taskId: work.id, title, ownerKind: "human" });
    const home = desk.open();
    await choose(home, home.button("Done: Read the contract"));
    expect(desk.now.step("Read the contract").status).toBe("todo");
    await pass(desk, home);
    expect([desk.now.step("Read the contract").status, desk.now.task("Open the shop").stage]).toEqual(["done", "backlog"]);
    await choose(home, home.button("Done: Sign the contract"));
    expect(home.empty()).toBe(true);
    await pass(desk, home);
    expect([desk.now.step("Sign the contract").status, desk.now.task("Open the shop").stage]).toEqual(["done", "done"]);
    expect(home.empty()).toBe(true);
  }, SLOW);

  it("the team takes what it can, and what only he can do stays his until he gives that away too", async () => {
    const desk = await realDesk();
    const work = desk.task("Open the shop", { ownerKind: "human" });
    const only = { humanOnlyReason: "payment_legal_or_owner_signoff", humanOnlyJustification: "Only you may sign for the company" } as const;
    desk.db.createSubtask({ taskId: work.id, title: "Write the opening text", ownerKind: "human" });
    desk.db.createSubtask({ taskId: work.id, title: "Sign the contract with the bank", ownerKind: "human", ...only });
    desk.db.createSubtask({ taskId: work.id, title: "Sign the contract with the landlord", ownerKind: "human", ...only });
    const home = desk.open();
    await choose(home, home.button("Let the team do what it can"));
    await pass(desk, home);
    expect(desk.now.task("Open the shop").ownerKind).toBe("agent");
    expect(desk.now.step("Write the opening text").ownerKind).toBe("agent");
    const steps = () => home.card().getAllByRole("listitem").map((row) => row.querySelector(".cc-answer-title")!.textContent);
    expect(steps()).toEqual(["Sign the contract with the bank", "Sign the contract with the landlord"]);

    await choose(home, home.button("Done: Sign the contract with the bank"));
    expect(steps()).toEqual(["Sign the contract with the landlord"]);
    await pass(desk, home);
    expect(steps()).toEqual(["Sign the contract with the landlord"]);
    await choose(home, home.other("Let the team do it"));
    expect(desk.now.step("Sign the contract with the landlord").ownerKind).toBe("human");
    await pass(desk, home);
    expect(desk.now.step("Sign the contract with the landlord")).toMatchObject({ ownerKind: "agent", status: "todo" });
    expect(home.empty()).toBe(true);
    // His last step was not the end of the work.
    expect(desk.now.task("Open the shop").stage).not.toBe("done");
  }, SLOW);

  it("work without proof is finished only when he says so a second time", async () => {
    const desk = await realDesk();
    desk.task("Draw the menu", { stage: "review", reviewLane: "owner" });
    const home = desk.open();
    fireEvent.click(home.button("Open the result"));
    await choose(home, home.button("Approve the work"));
    expect(home.text()).toContain("The team attached nothing that proves this work.");
    expect(desk.db.listHeldActions()).toEqual([]);
    await choose(home, home.button("Yes, do it"));
    expect(home.empty()).toBe(true);
    await pass(desk, home);
    expect(desk.now.task("Draw the menu").stage).toBe("done");
    // What the board keeps does not claim a proof.
    expect(desk.db.listEvidenceForTask(desk.now.task("Draw the menu").id).map((e) => e.summary)).toEqual([
      expect.stringContaining("Approved by the owner without attached proof."),
    ]);
  }, SLOW);

  it("what he takes back never reaches the team, and stands there again as he left it", async () => {
    const desk = await realDesk();
    const work = desk.task("Sign in to the store", { stage: "doing", activeThreadId: "thr_sign" });
    desk.db.createTakeoverSession({ projectId: NOVA, taskId: work.id, threadId: "thr_sign", kind: "browser_auth", summary: "", instructionsEn: "Sign in to the store" });
    const home = desk.open();
    fireEvent.click(home.other("Done, with a note for the agent"));
    fireEvent.change(home.box("Your answer"), { target: { value: "The code is in the safe" } });
    await choose(home, home.view.getByRole("button", { name: "Send" }));
    expect(home.empty()).toBe(true);
    expect(home.box("Message to the manager").value).toBe("");

    const [pressed] = desk.db.listHeldActions();
    expect(await desk.rpc("undoOwnerAction", { key: pressed!.key })).toMatchObject({ undone: true });
    home.news();
    expect(home.title()).toBe("Sign in to the store");
    expect(home.box("Your answer").value).toBe("The code is in the safe");
    await pass(desk, home);
    expect(desk.heard.map((h) => h.text).join("\n")).not.toContain("The code is in the safe");
    expect(home.title()).toBe("Sign in to the store");
  }, SLOW);

  it("a decision he leaves to the manager is with the manager", async () => {
    const desk = await realDesk();
    desk.task("Draw the menu", { stage: "review", reviewLane: "owner", criticVerdict: "revise", criticSummary: "HOLD: a page is missing" });
    const home = desk.open();
    await choose(home, home.button("Let the manager decide"));
    expect(desk.now.task("Draw the menu").reviewLane).toBe("owner");
    await pass(desk, home);
    expect(desk.now.task("Draw the menu")).toMatchObject({ stage: "review", reviewLane: expect.not.stringMatching(/^owner$/) });
    expect(desk.heard.map((h) => h.text).join("\n")).toContain("Draw the menu");
    expect(home.empty()).toBe(true);
  }, SLOW);

  it("his note goes to the agent together with the work", async () => {
    const desk = await realDesk();
    const work = desk.task("Sign in to the store", { stage: "doing", activeThreadId: "thr_sign" });
    desk.db.createTakeoverSession({ projectId: NOVA, taskId: work.id, threadId: "thr_sign", kind: "browser_auth", summary: "", instructionsEn: "Sign in to the store" });
    const home = desk.open();
    await choose(home, home.button("Start the step"));
    expect(home.view.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_sign", options: { split: true } }]);
    expect(home.text()).toContain("You have control now.");
    fireEvent.click(home.other("Done, with a note for the agent"));
    fireEvent.change(home.box("Your answer"), { target: { value: "The code is in the safe" } });
    await choose(home, home.view.getByRole("button", { name: "Send" }));
    expect(home.empty()).toBe(true);
    await pass(desk, home);
    expect(desk.heard.map((h) => h.text).join("\n")).toContain("The code is in the safe");
    expect(home.empty()).toBe(true);
  }, SLOW);

  it("work he starts begins, or says at once what it waits for", async () => {
    const desk = await realDesk();
    desk.db.updateProjectProfile({ projectId: NOVA, autonomyMode: "supervised" });
    desk.task("Print the menu", { stage: "blocked", blockedReason: "The printer did not answer" });
    const home = desk.open();
    await choose(home, home.button("Try again"));
    expect(desk.now.task("Print the menu")).toMatchObject({ stage: "doing", activeThreadId: expect.stringMatching(/^thr_new_/) });
    expect(told("info")).toEqual([]);
    expect(home.empty()).toBe(true);

    const poster = desk.task("Hang the poster");
    desk.db.setTaskDependencies(poster.id, [desk.now.task("Print the menu").id]);
    desk.db.setTaskStartWait(poster.id, waitReason("held", "أجّلها المدير حتى يأذن المالك", "Put off until the owner allows it"));
    home.news();
    await choose(home, home.button("Start now"));
    expect(desk.now.task("Hang the poster")).toMatchObject({ stage: "backlog", startWait: { code: "waiting_tasks", asked: true } });
    expect(vi.mocked(toast.info).mock.calls).toEqual([["It waits its turn and starts by itself", { description: 'Waiting for "\u2068Print the menu\u2069" to finish' }]]);
    expect(home.empty()).toBe(true);
  }, SLOW);
});
