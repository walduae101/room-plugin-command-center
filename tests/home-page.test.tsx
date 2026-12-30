// @vitest-environment jsdom
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { act, cleanup, configure, createEvent, fireEvent, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { AllResults } from "../src/app/AllResults";
import { AskBox, useAnswerOffer, type ReplyTarget } from "../src/app/AskBox";
import { ModalPortal } from "../src/app/ModalPortal";
import { resetAwarenessStoreForTest } from "../src/app/notifications-store";
import { applySnapshot, getUiState, resetUiStateForTest, setActiveTab, SETTLE_MS } from "../src/app/store";
import { isolated, keptState } from "../src/app/ui";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import { ownerHoldReason } from "../src/server/orchestrator";
import { ownerGateReason } from "../src/shared/governance-policy";
import {
  ownerTime,
  type BoardLocale,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type ProjectProfile,
  type TaskItem,
} from "../src/shared/ui-model";
import { managerChats, type ListArgs } from "./manager-chat";
import { boardFeed, makeProject, makeTask } from "./shell-fixture";
import { actsOn, letCount } from "./by-hand";

// A busy computer needs more than the default times; a wait still ends as soon as it is over.
vi.setConfig({ testTimeout: 90_000 });
configure({ asyncUtilTimeout: 15_000 });

type Handlers = Record<string, (input: never) => unknown>;

beforeEach(() => {
  // Node has a `localStorage` of its own that keeps nothing and hides the one of the test browser.
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
});
const leftOvers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  cleanup();
  resetAwarenessStoreForTest();
  while (leftOvers.length > 0) await leftOvers.pop()!();
  wholeClock = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetUiStateForTest();
  keptState.clear();
});

const settle = () => act(async () => void (wholeClock ? await vi.advanceTimersByTimeAsync(20) : await new Promise((r) => setTimeout(r, 20))));
/** Until a press is meant for what stands there now. */
const untilSettled = () => act(async () => void (await new Promise((r) => setTimeout(r, SETTLE_MS + 50))));

/** The clock and the page's own rounds are in the hands of the test; everything else runs as always. */
const holdTheClock = () => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: new Date("2026-12-28T10:00:00") });
/** The waits of the page itself too, such as the 12 seconds of a notice. */
let wholeClock = false;
const holdTheWholeClock = () => {
  wholeClock = true;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-28T10:00:00") });
};
const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes" });

const question = (id: string, patch: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  projectId: "p_shop",
  taskId: null,
  prompt: "Which color should the page have?",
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
  ...patch,
});

/** Nothing waits for him, and nobody works. */
const SENTENCE_OF_REST = { ar: "لا شيء ينتظرك. لا يعمل فريقك الآن.", en: "Nothing waits for you. Your team is not working right now." };

/** A chat in the side bar of Cloudroom. */
const sideChat = (projectId: string, patch: object = {}) => ({ id: `thr_${projectId}`, projectId, status: "active", isArchived: false, updatedAt: 1, ...patch });

/** The whole page on a stand-in of the server that keeps one board and the manager's chat. */
async function openHome(base: Partial<BoardSnapshot> = {}, rpc: Handlers = {}, sideBar: ReturnType<typeof sideChat>[] = [], chat = managerChats()) {
  const next = boardFeed({ projects: [shop], gmThreadId: "thr_gm", ...base });
  const changes: Partial<BoardSnapshot> = {};
  const board = () => next(changes);
  /** The thread that takes his next message, and what stands in its way. */
  const line = { threadId: "thr_gm", fault: null as Error | null, held: null as Promise<void> | null };
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(board(), { source: "rpc" });
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    pluginId: "executive-center",
    // There is room beside the page for the details of a piece of work.
    experimental_openFixedTab: ({ tabId }) => tabId === "agent-inspector",
    sdk: { threads: { events: { list: (args: ListArgs) => chat.list(args) } } } as never,
    sidebarThreads: { threads: sideBar } as never,
    rpc: {
      getBoardSnapshot: () => ({ snapshot: board() }),
      getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
      getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      focusGmProject: () => ({ ok: true }),
      sendExecutiveGmFollowUp: async ({ prompt }: { prompt: string }) => {
        await line.held;
        if (line.fault) throw line.fault;
        chat.hears(prompt, line.threadId);
        return { ok: true, threadId: line.threadId, snapshot: board() };
      },
      submitDecisionAnswers: ({ answers }: { answers: { id: string }[] }) => {
        const ids = answers.map((a) => a.id);
        changes.decisions = board().decisions.map((d) => (ids.includes(d.id) ? { ...d, status: "answered" } : d));
        return { ok: true, resumedProjects: [], snapshot: board() };
      },
      // The server keeps an answer for the seconds in which he can take it back.
      holdOwnerAction: ({ id }: { id: string }) => {
        const held = { key: `decision_${id}`, kind: "answer" as const, state: "held" as const, projectId: "p_shop", label: "", error: null, createdAt: Date.now() };
        changes.heldActions = [...(board().heldActions ?? []), held];
        return { outcome: "held", snapshot: board() };
      },
      ...rpc,
    } as never,
  });
  await settle();
  const ar = base.locale === "ar";
  return {
    view,
    chat,
    line,
    /** The board of an answer of the server, after a change. */
    board: (change: Partial<BoardSnapshot>) => (Object.assign(changes, change), board()),
    /** The team changed something, and the board says so by itself. */
    live: async (change: Partial<BoardSnapshot>) => {
      Object.assign(changes, change);
      await act(async () => applySnapshot(board(), { source: "realtime" }));
    },
    /** The box when it writes to the manager. */
    box: () => view.getByRole("textbox", { name: ar ? "رسالة إلى المدير" : "Message to the manager" }) as HTMLTextAreaElement,
    /** The box when it answers a card. */
    answerBox: () => view.getByRole("textbox", { name: ar ? "ردّك" : "Your answer" }) as HTMLTextAreaElement,
    send: () => view.getByRole("button", { name: ar ? "إرسال" : "Send" }) as HTMLButtonElement,
    press: async (name: string | RegExp) => {
      fireEvent.click(view.getByRole("button", { name }));
      await settle();
    },
    toManager: () => view.rpcCalls.filter((c) => c.method === "sendExecutiveGmFollowUp").map((c) => (c.input as { prompt: string }).prompt),
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
    /** Every answer he gave to a question, whether its card saves it at once or has the server hold it first. */
    answers: () =>
      view.rpcCalls.flatMap(({ method, input }) =>
        method === "submitDecisionAnswers" ? (input as { answers: unknown[] }).answers : method === "holdOwnerAction" ? [input] : [],
      ),
  };
}

/** The page is gone with all it had in its memory. Only this device still knows something. */
function closePage({ view }: Awaited<ReturnType<typeof openHome>>) {
  // A browser says so before the page is gone.
  window.dispatchEvent(new Event("pagehide"));
  view.unmount();
  keptState.clear();
  resetUiStateForTest();
}

const write = (field: HTMLElement, value: string) => void fireEvent.change(field, { target: { value } });
/** False when the page took the key for itself. */
const enter = (field: HTMLElement, init: object = {}) => fireEvent.keyDown(field, { key: "Enter", keyCode: 13, ...init });

/** Nothing sent and nothing swallowed: the browser does with the key what it always does. */
function expectUntouched(field: HTMLElement, init: object) {
  const key = createEvent.keyDown(field, { key: "Enter", keyCode: 13, ...init });
  fireEvent(field, key);
  expect(key.defaultPrevented).toBe(false);
}

const SAID = {
  ar: {
    arrived: "وصلت رسالتك. سيظهر رد المدير هنا.",
    late: "لا رد بعد 10 دقائق. تجده في المحادثة حين يصل.",
    inChat: "وصلت رسالتك. تجد رد المدير في المحادثة.",
    open: "افتح المحادثة",
    notSent: "تعذّر الإرسال. حاول مرة أخرى.",
  },
  en: {
    arrived: "Your message arrived. The manager's reply appears here.",
    late: "No reply after 10 minutes. You find it in the chat when it comes.",
    inChat: "Your message arrived. You find the manager's reply in the chat.",
    open: "Open the chat",
    notSent: "Could not send it. Please try again.",
  },
};

describe("the box he writes in", () => {
  it.each(["ar", "en"] as const)("takes his words to the Executive GM once, with Enter or with the button (%s)", async (locale: BoardLocale) => {
    const { view, box, send, toManager, calls } = await openHome({ locale });
    write(box(), "  Start with the shop  ");
    expect(enter(box())).toBe(false);
    await settle();
    expect(calls("sendExecutiveGmFollowUp")).toEqual([{ prompt: "Start with the shop", includeLivePulse: false }]);
    expect(box().value).toBe("");
    expect(view.getByText(SAID[locale].arrived).closest('[role="status"]')).not.toBeNull();

    write(box(), "Then the blog");
    // A press with a finger or the mouse leaves the cursor, and the keyboard of a phone, as they are.
    expect(fireEvent.mouseDown(send())).toBe(false);
    // With the Tab key the button has the focus, and it leaves with the words.
    send().focus();
    fireEvent.click(send());
    await settle();
    expect(toManager()).toEqual(["Start with the shop", "Then the blog"]);
    expect(box().value).toBe("");
    expect(document.activeElement === box()).toBe(true);
  });

  it("opens the manager's chat when it is empty, and sends nothing but words", async () => {
    const { view, box, press, toManager } = await openHome();
    act(() => box().focus());
    write(box(), "   \n ");
    enter(box());
    await press("Chat with the Executive GM");
    expect(view.experimental_fixedTabOpenCalls).toMatchObject([{ tabId: "gm-chat" }]);
    expect(getUiState().gmChatScope).toBe("executive");
    expect(toManager()).toEqual([]);
  });

  it("stands alone until he comes into it, and the second tap of that finger does not open the chat beside it", async () => {
    const { view, box } = await openHome();
    const chat = () => view.queryByRole("button", { name: "Chat with the Executive GM" });
    expect(chat()).toBeNull();
    act(() => box().focus());
    fireEvent.click(chat()!, { detail: 2 });
    expect(view.experimental_fixedTabOpenCalls).toEqual([]);
    await untilSettled();
    fireEvent.click(chat()!, { detail: 1 });
    expect(view.experimental_fixedTabOpenCalls).toMatchObject([{ tabId: "gm-chat" }]);
  });

  it("offers one way to the chat, not two, once his message is out", async () => {
    const { view, box } = await openHome();
    act(() => box().focus());
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    expect(view.getByRole("button", { name: SAID.en.open })).toBeTruthy();
    expect(view.queryByRole("button", { name: "Chat with the Executive GM" })).toBeNull();
  });

  it("starts a new line with Shift+Enter, and leaves Enter to an input method that still writes", async () => {
    const { box, toManager } = await openHome();
    write(box(), "かい");
    expectUntouched(box(), { shiftKey: true });
    expectUntouched(box(), { isComposing: true });
    // Safari ends the writing first and reports the key after that, with the code of the input method.
    expectUntouched(box(), { isComposing: false, keyCode: 229 });
    await settle();
    expect(toManager()).toEqual([]);
    enter(box());
    await settle();
    expect(toManager()).toEqual(["かい"]);
  });

  it("waits with Enter and with the button until the voice input has written what it heard", async () => {
    installTestPluginRuntime();
    type Voice = { value: string; onValueChange: (value: string) => void; onVoiceInputActiveChange?: (active: boolean) => void };
    type Runtime = { __roomPluginRuntime: { pluginSdkApp: { experimental_VoiceInputTextarea: (props: Voice) => ReactNode } } };
    const { pluginSdkApp } = (globalThis as unknown as Runtime).__roomPluginRuntime;
    vi.spyOn(pluginSdkApp, "experimental_VoiceInputTextarea").mockImplementation(({ onValueChange, onVoiceInputActiveChange, ...rest }) => (
      <>
        <textarea {...rest} onChange={(e) => onValueChange(e.target.value)} />
        <button type="button" onClick={() => onVoiceInputActiveChange?.(true)}>Speak</button>
        <button type="button" onClick={() => onValueChange(`${rest.value} the red shoes`)}>Written</button>
        <button type="button" onClick={() => onVoiceInputActiveChange?.(false)}>Done speaking</button>
      </>
    ));
    const { box, send, press, toManager } = await openHome();
    write(box(), "Show");
    await press("Speak");
    enter(box());
    expect(send().disabled).toBe(true);
    fireEvent.click(send());
    await press("Written");
    enter(box());
    await settle();
    expect(toManager()).toEqual([]);
    await press("Done speaking");
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Show the red shoes"]);
  });

  it("sends once when Enter comes twice, and keeps what he writes while the message is on its way", async () => {
    const { box, line, toManager } = await openHome();
    let arrive = () => {};
    line.held = new Promise((done) => (arrive = done));
    write(box(), "Build the blog");
    act(() => {
      enter(box());
      enter(box());
    });
    await settle();
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog"]);

    write(box(), "Build the blog and then the shop");
    line.held = null;
    arrive();
    await settle();
    expect(box().value.trim()).toBe("and then the shop");
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog", "and then the shop"]);
  });

  it.each(["ar", "en"] as const)("keeps his words and says why when they could not be sent, also after a look at a project (%s)", async (locale: BoardLocale) => {
    const { view, box, line, press, toManager } = await openHome({ locale });
    line.fault = new Error("The manager's chat is closed");
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    expect(box().value).toBe("Start with the shop");
    expect(view.getByRole("alert").textContent).toBe(SAID[locale].notSent);
    expect(view.queryByText(SAID[locale].arrived)).toBeNull();

    await press(/^Shop/);
    // The box there writes to the manager of that project.
    const { name } = shop;
    const shopBox = view.getByRole("textbox", { name: locale === "ar" ? `رسالة إلى مدير ${isolated(name)}` : `Message to the manager of ${isolated(name)}` });
    expect((shopBox as HTMLTextAreaElement).value).toBe("");
    await press(locale === "ar" ? "رجوع إلى الرئيسية" : "Back to the home page");
    expect(box().value).toBe("Start with the shop");

    line.fault = null;
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Start with the shop", "Start with the shop"]);
    expect(box().value).toBe("");
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("looks in the chat when the connection broke, and does not offer the same words again when they are there", async () => {
    holdTheClock();
    const { view, box, line, toManager } = await openHome({ decisions: [question("dec_color")] });
    // The manager has the message, and only the answer of the server got lost.
    line.fault = new TypeError("Failed to fetch");
    write(box(), "Build the blog");
    enter(box());
    await settle();
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByText("Checking that your message arrived.")).toBeTruthy();
    expect(box().value).toBe("Build the blog");
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog"]);
  });

  it.each([
    ["ar", "نتأكد من وصول رسالتك.", "لم يتأكد وصول رسالتك. انظر في المحادثة قبل أن ترسلها مرة أخرى."],
    ["en", "Checking that your message arrived.", "We could not confirm that your message arrived. Look in the chat before you send it again."],
  ] as const)("says that it does not know when the chat shows no message after a broken connection (%s)", async (locale, looks, unsure) => {
    holdTheClock();
    // A question on the page offers to take his words. What he has to know about them comes first.
    const { view, box, line, send, toManager } = await openHome({ locale, decisions: [question("dec_color")] });
    line.fault = new Error("RPC timed out after 75000ms");
    write(box(), "Build the blog");
    enter(box());
    await settle();
    expect(view.getByText(looks)).toBeTruthy();
    expect(send().disabled).toBe(true);
    await later(64_000);
    expect(view.getByText(unsure)).toBeTruthy();
    expect(box().value).toBe("Build the blog");

    line.fault = null;
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog", "Build the blog"]);
    expect(view.getByText(SAID[locale].arrived)).toBeTruthy();
    expect(box().value).toBe("");
  });

  it("cannot send the same words again when he comes back before they arrived", async () => {
    const { view, box, line, press, toManager } = await openHome();
    let arrive = () => {};
    line.held = new Promise((done) => (arrive = done));
    write(box(), "Build the blog");
    enter(box());
    await press(/^Shop/);
    await press("Back to the home page");
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog"]);
    arrive();
    await settle();
    expect(box().value).toBe("");
    expect(view.getByText(SAID.en.arrived)).toBeTruthy();
  });

  it("tells him when the message is as long as it can be", async () => {
    const { view, box, toManager } = await openHome();
    expect(box().maxLength).toBe(8000);
    write(box(), "x".repeat(7999));
    expect(view.queryByRole("alert")).toBeNull();
    write(box(), "x".repeat(8000));
    expect(view.getByRole("alert").textContent).toContain("8000");
    enter(box());
    await settle();
    expect(toManager()[0]).toHaveLength(8000);
  });
});

describe("the manager's reply", () => {
  it.each(["ar", "en"] as const)("appears above the box in plain words, and only what he said after the message (%s)", async (locale) => {
    holdTheClock();
    const { view, chat, box, press } = await openHome({ locale });
    chat.says("Old news from this morning.");
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    await later(4_000);
    expect(view.getByText(SAID[locale].arrived)).toBeTruthy();

    chat.thinks("The owner wants the shop first.");
    chat.says("**Good.** I start the [shop](https://example.com/plan) now.\n\n- `Ada` builds the page");
    await later(4_000);
    const line = view.getByText(/I start the shop now/);
    expect(line.textContent).not.toMatch(/[*`[\]]|example\.com/);
    expect(line.closest('[role="status"]')).not.toBeNull();
    expect(view.queryByText(/Old news/)).toBeNull();
    // While he goes on, the last words count.
    chat.says("Ada has begun with the first page.");
    chat.rests();
    chat.says("Atlas needs a new picture.");
    await later(4_000);
    expect(view.getByText("Ada has begun with the first page.")).toBeTruthy();
    expect(view.queryByText(/I start the shop now/)).toBeNull();

    // Nothing is left to ask for.
    const asked = chat.asked.length;
    await later(60_000);
    expect(chat.asked).toHaveLength(asked);
    // The line has done its work when he goes there.
    await press(SAID[locale].open);
    expect(view.experimental_fixedTabOpenCalls).toMatchObject([{ tabId: "gm-chat" }]);
    expect(view.queryByText(/Ada has begun/)).toBeNull();
  });

  describe("above the box", () => {
    const withReply = async (base: Partial<BoardSnapshot> = {}) => {
      holdTheClock();
      const home = await openHome({ decisions: [question("d_color")], ...base });
      write(home.box(), "Start with the shop");
      enter(home.box());
      await settle();
      home.chat.says("The shop comes first.");
      await later(4_000);
      const reply = () => home.view.queryByRole("button", { name: /The shop comes first/ });
      return { ...home, reply };
    };

    it("says who speaks, and becomes one line as soon as he touches something else", async () => {
      const { view, reply } = await withReply();
      expect(reply()!.textContent).toBe("You: Start with the shopManager: The shop comes first.");
      expect(reply()!.getAttribute("aria-expanded")).toBe("true");
      fireEvent.pointerDown(view.getByRole("heading", { name: /Which color/ }));
      expect(reply()!.getAttribute("aria-expanded")).toBe("false");
      expect(view.queryByRole("button", { name: SAID.en.open })).toBeNull();
      // A press on the line opens it again.
      fireEvent.pointerDown(reply()!);
      fireEvent.click(reply()!);
      expect(reply()!.getAttribute("aria-expanded")).toBe("true");
      expect(view.getByRole("button", { name: SAID.en.open })).toBeTruthy();
      act(() => view.getByRole("button", { name: "Settings" }).focus());
      expect(reply()!.getAttribute("aria-expanded")).toBe("false");
    });

    it("goes away with one press and stays away", async () => {
      const home = await withReply();
      await home.press("Put the reply away");
      expect(home.reply()).toBeNull();
      expect(document.activeElement).toBe(home.box().form);
      closePage(home);
      const again = await openHome({ decisions: [question("d_color")] });
      expect(again.view.queryByText(/The shop comes first/)).toBeNull();
    });

    it("is one line from the start on a low screen and when he opens the page again", async () => {
      vi.stubGlobal("innerHeight", 568);
      const home = await withReply();
      expect(home.reply()!.getAttribute("aria-expanded")).toBe("false");
      vi.stubGlobal("innerHeight", 844);
      closePage(home);
      const again = await openHome({ decisions: [question("d_color")] });
      expect(again.view.getByRole("button", { name: /The shop comes first/ }).getAttribute("aria-expanded")).toBe("false");
    });
  });

  it("comes from the new chat when the manager's chat was replaced", async () => {
    holdTheClock();
    const { view, chat, line, box } = await openHome();
    chat.says("The old chat says something late.");
    line.threadId = "thr_gm_2";
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    chat.says("The old chat says something late, again.");
    chat.says("The new manager is on it.", "thr_gm_2");
    await later(4_000);
    expect(view.getByText("The new manager is on it.")).toBeTruthy();
    expect(view.queryByText(/old chat/)).toBeNull();
  });

  it("sends the message also when the chat does not answer", async () => {
    holdTheWholeClock();
    const chat = managerChats();
    const { view, box, toManager } = await openHome({}, {}, [], { ...chat, list: () => new Promise<never>(() => {}) });
    write(box(), "Start with the shop");
    enter(box());
    await later(100);
    expect(view.getByText("Your message is on its way.")).toBeTruthy();
    await later(3_000);
    expect(toManager()).toEqual(["Start with the shop"]);
    expect(view.getByText(SAID.en.inChat)).toBeTruthy();
  });

  it("does not hold up the message, and never shows an older one as the reply, when the chat cannot be read", async () => {
    holdTheClock();
    const { view, chat, box, toManager } = await openHome();
    chat.says("Old news from this morning.");
    chat.lost = true;
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Start with the shop"]);
    chat.lost = false;
    await later(20_000);
    expect(view.queryByText(/Old news/)).toBeNull();
    expect(view.getByText(SAID.en.inChat)).toBeTruthy();

    // One that breaks later is asked again.
    write(box(), "Then the blog");
    enter(box());
    await settle();
    chat.lost = true;
    await later(20_000);
    expect(view.getByText(SAID.en.arrived)).toBeTruthy();
    expect(view.queryByRole("alert")).toBeNull();
    chat.lost = false;
    chat.says("The blog comes next.");
    await later(4_000);
    expect(view.getByText("The blog comes next.")).toBeTruthy();
  });

  it.each(["ar", "en"] as const)("is looked for during 10 minutes; after that the line says where it is (%s)", async (locale) => {
    holdTheClock();
    const { view, chat, box } = await openHome({ locale });
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    await later(9 * 60_000);
    expect(view.getByText(SAID[locale].arrived)).toBeTruthy();
    await later(70_000);
    expect(view.queryByText(SAID[locale].arrived)).toBeNull();
    expect(view.getByText(SAID[locale].late)).toBeTruthy();
    const asked = chat.asked.length;
    await later(30 * 60_000);
    expect(chat.asked).toHaveLength(asked);
  });

  it("is not looked for while nobody sees the window, and is there when he comes back, however late", async () => {
    holdTheClock();
    const { view, chat, box, press } = await openHome();
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const asked = chat.asked.length;
    chat.says("The shop is on its way.");
    await later(45 * 60_000);
    expect(chat.asked).toHaveLength(asked);
    seen.mockReturnValue("visible");
    await later(4_000);
    expect(view.getByText("The shop is on its way.")).toBeTruthy();

    // The same for the time he spends on another page of the board.
    write(box(), "Then the blog");
    enter(box());
    await settle();
    await press(/^Shop/);
    chat.says("The blog comes next.");
    await later(45 * 60_000);
    await press("Back to the home page");
    await later(4_000);
    expect(view.getByText("The blog comes next.")).toBeTruthy();
  });

  it("is there when he turns to the page again, although it took longer than 10 minutes", async () => {
    holdTheClock();
    const { view, chat, box } = await openHome();
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    await later(11 * 60_000);
    expect(view.getByText(SAID.en.late)).toBeTruthy();
    chat.says("The shop is on its way.");
    chat.rests();
    fireEvent(document, new Event("visibilitychange"));
    await settle();
    expect(view.getByText("The shop is on its way.")).toBeTruthy();
  });

  it("is asked for once at a time, also when Cloudroom takes long to answer", async () => {
    holdTheClock();
    const { chat, box } = await openHome();
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    const asked = chat.asked.length;
    vi.spyOn(chat, "list").mockImplementation((args) => {
      chat.asked.push(args);
      return new Promise(() => {});
    });
    await later(60_000);
    expect(chat.asked).toHaveLength(asked + 1);
  });
});

describe("the box as the answer to a card", () => {
  const color = question("dec_color");
  const HIS = {
    ar: {
      own: ["شيء آخر", "أجيب بكلماتي"],
      to: "ردّك على: Which color should the page have?",
      settled: "حُسم هذا الأمر قبل أن يصل ردّك. إن أرسلت كلماتك الآن وصلت إلى المدير.",
      words: "بخصوص «Which color should the page have?»: Purple like",
    },
    en: {
      own: ["Something else", "Answer in my own words"],
      to: "Your answer to: Which color should the page have?",
      settled: "This was settled before your answer arrived. If you send your words now, they go to the manager.",
      words: "About “Which color should the page have?”: Purple like",
    },
  };
  const inOwnWords = async (home: Awaited<ReturnType<typeof openHome>>, locale: BoardLocale = "en") => {
    for (const name of HIS[locale].own) await home.press(name);
  };

  it("keeps the answer and the message to the manager apart, and sends each to its own place", async () => {
    const home = await openHome({ decisions: [color] });
    const { view, box, answerBox, press, toManager, answers } = home;
    write(box(), "Start with the shop");
    await inOwnWords(home);
    expect(view.getByText(/Your answer to:/).textContent).toBe(HIS.en.to);
    expect(answerBox().value).toBe("");
    expect(answerBox().maxLength).toBe(1000);
    expect(document.activeElement === answerBox()).toBe(true);
    write(answerBox(), "Purple");

    await press("Cancel");
    expect(box().value).toBe("Start with the shop");
    // The begun answer waits where he left it. Asked for again, the cursor is in the field each time.
    await press("Answer in my own words");
    expect(answerBox().value).toBe("Purple");
    answerBox().blur();
    await press("Answer in my own words");
    expect(document.activeElement === answerBox()).toBe(true);
    await press(/^Shop/);
    await press("Back to the home page");
    await inOwnWords(home);
    expect(answerBox().value).toBe("Purple");

    enter(answerBox());
    await settle();
    expect(answers()).toMatchObject([{ id: "dec_color", manualAnswer: "Purple" }]);
    expect(view.queryByText(/Your answer to:/)).toBeNull();
    expect(box().value).toBe("Start with the shop");
    // The second Enter of an impatient finger was meant for the answer.
    enter(box());
    fireEvent.click(home.send());
    await untilSettled();
    expect(toManager()).toEqual([]);
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Start with the shop"]);
  });

  it.each(["ar", "en"] as const)("his words stay in front of him when the question was answered in another window (%s)", async (locale) => {
    const home = await openHome({ locale, decisions: [color] });
    await inOwnWords(home, locale);
    write(home.answerBox(), "Purple like");
    await home.live({
      heldActions: [{ key: "decision_dec_color", kind: "answer", state: "held", projectId: "p_shop", label: "Blue", error: null, createdAt: Date.now() }],
    });
    expect(home.box().value).toBe(HIS[locale].words);
    expect(home.view.getByText(HIS[locale].settled)).toBeTruthy();
    expect(document.activeElement === home.box()).toBe(true);
  });

  it("says about each of the two only what happened to it", async () => {
    const home = await openHome({ decisions: [color] });
    const { view, box, answerBox, line, press } = home;
    line.fault = new Error("The manager's chat is closed");
    write(box(), "Start with the shop");
    enter(box());
    await settle();
    expect(view.getByRole("alert")).toBeTruthy();
    await inOwnWords(home);
    expect(view.queryByRole("alert")).toBeNull();
    write(answerBox(), "Purple");
    expect(home.send().disabled).toBe(false);
    await press("Cancel");
    expect(view.getByRole("alert").textContent).toBe(SAID.en.notSent);
  });

  it("keeps the card and his answer when it could not be saved", async () => {
    const failed = vi.spyOn(toast, "error");
    let answer = () => {};
    const home = await openHome(
      { decisions: [color] },
      {
        holdOwnerAction: async () => {
          await new Promise<void>((done) => (answer = done));
          throw new TypeError("Failed to fetch");
        },
      },
    );
    const { view, box, answerBox, toManager } = home;
    write(box(), "Start with the shop");
    await inOwnWords(home);
    write(answerBox(), "Purple");
    enter(answerBox());
    await settle();
    // On its way: the card leaves only when the server has the answer.
    expect(view.getByRole("heading", { name: color.prompt })).toBeTruthy();
    expect(answerBox().value).toBe("Purple");
    expect(view.queryByText(HIS.en.settled)).toBeNull();
    answer();
    await settle();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(answerBox().value).toBe("Purple");
    expect(toManager()).toEqual([]);

    // The team settled the card while his answer was on its way in vain.
    enter(answerBox());
    await settle();
    await home.live({ decisions: [] });
    expect(box().value).toBe("Start with the shop");
    answer();
    await settle();
    expect(box().value).toBe("Start with the shop\nAbout “Which color should the page have?”: Purple");
    expect(view.getByText(HIS.en.settled)).toBeTruthy();
  });

  it("stays with the message he writes meanwhile when his answer could not be saved", async () => {
    let answer = () => {};
    const home = await openHome(
      { decisions: [color] },
      {
        holdOwnerAction: async () => {
          await new Promise<void>((done) => (answer = done));
          throw new TypeError("Failed to fetch");
        },
      },
    );
    const { view, box, answerBox, press, answers } = home;
    await inOwnWords(home);
    write(answerBox(), "Purple");
    enter(answerBox());
    await settle();
    // He does not wait for the server, and turns to his team.
    await press("Cancel");
    write(box(), "Start with the sh");
    const row = within(view.getByRole("region", { name: "Your projects" })).getByRole("button", { name: /^Shop/ });
    row.focus();
    answer();
    await settle();
    expect(view.getByRole("heading", { name: color.prompt })).toBeTruthy();
    expect(box().value).toBe("Start with the sh");
    expect(document.activeElement === row).toBe(true);
    write(box(), "Start with the shop");

    // His answer waits at the card, which has stayed as he left it, and goes out from there.
    await press("Answer in my own words");
    expect(answerBox().value).toBe("Purple");
    await press("Cancel");
    expect(box().value).toBe("Start with the shop");
    await press("Answer in my own words");
    enter(answerBox());
    await settle();
    expect(answers()).toHaveLength(2);
    answer();
    await settle();
    expect(answerBox().value).toBe("Purple");
  });

  it("stays open for the card he turned to while an earlier answer was on its way", async () => {
    let arrive = () => {};
    const card = (key: string, send: ReplyTarget["send"]): ReplyTarget => ({ key, about: key, limit: 100, send });
    const props = { managerThreadId: "thr_gm", onTargetDone: vi.fn(), onOpenChat: () => {}, locale: "en" as const };
    const first = card("decision_1", () => new Promise((done) => (arrive = () => done(true))));
    const view = renderSlot({ component: AskBox }, { ...props, target: first });
    write(view.getByRole("textbox"), "Purple");
    enter(view.getByRole("textbox"));
    view.rerender(<AskBox {...props} target={card("decision_2", async () => true)} />);
    write(view.getByRole("textbox"), "Round");
    arrive();
    await settle();
    expect(props.onTargetDone).not.toHaveBeenCalled();
    enter(view.getByRole("textbox"));
    await settle();
    expect(props.onTargetDone).toHaveBeenCalledTimes(1);
  });

  it("comes into sight as a whole when it opens below a card", () => {
    const shown = vi.fn();
    HTMLFormElement.prototype.scrollIntoView = shown;
    leftOvers.push(async () => delete (HTMLFormElement.prototype as Partial<HTMLFormElement>).scrollIntoView);
    const props = { managerThreadId: "thr_gm", onTargetDone: () => {}, onOpenChat: () => {}, locale: "en" as const };
    const target: ReplyTarget = { key: "decision_1", about: "Which color?", limit: 100, send: async () => true };
    const view = renderSlot({ component: AskBox }, { ...props, target });
    expect(shown.mock.contexts).toEqual([view.getByRole("textbox").closest("form")]);
  });

  it("loses neither an answer that an agent did not get, nor what he adds while the agent gets it", async () => {
    let fault: Error | null = new TypeError("Failed to fetch");
    let arrive = () => {};
    const asks = {
      id: "ask_1", threadId: "thr_ada", taskId: null, projectId: "p_shop", taskTitle: null, category: "user_question" as const,
      pluginId: null, rendererId: null, title: "Question", detail: "", availableDecisions: [], createdAt: 1, expiresAt: null,
      questions: [{ id: "q1", prompt: "Which size?", options: [{ id: "s", label: "Small" }], multiSelect: false, allowFreeText: true }],
    };
    const home = await openHome({ pendingInteractions: [asks as never] }, {
      respondPendingInteraction: async () => {
        if (fault) throw fault;
        await new Promise<void>((done) => (arrive = done));
        return { ok: true, snapshot: home.board({ pendingInteractions: [] }) };
      },
    });
    const { view, box, answerBox, calls } = home;
    await inOwnWords(home);
    write(answerBox(), "Large");
    enter(answerBox());
    await settle();
    expect(answerBox().value).toBe("Large");
    fault = null;
    enter(answerBox());
    await settle();
    write(answerBox(), "Large\nWith a red button");
    arrive();
    await settle();
    expect(calls("respondPendingInteraction")).toMatchObject([1, 2].map(() => ({ answers: { q1: { freeText: "Large" } } })));
    expect(box().value).toBe("About “Which size?”: With a red button");
    expect(view.getByText(HIS.en.settled)).toBeTruthy();
  });

  it.each(["ar", "en"] as const)("turns his words into a message to the manager when the team settles the card while he writes (%s)", async (locale) => {
    const home = await openHome({ locale, decisions: [color] });
    const { view, box, answerBox, live, toManager, answers } = home;
    await inOwnWords(home, locale);
    expect(view.getByText(HIS[locale].to.split(":")[0]!, { exact: false }).textContent).toBe(HIS[locale].to);
    write(answerBox(), "Purple like");
    // On a busy computer the steps below take longer than the moment in which a press does not count.
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
    await live({ decisions: [] });
    expect(box().value).toBe(HIS[locale].words);
    expect(document.activeElement === box()).toBe(true);
    expect(view.getByText(HIS[locale].settled).closest('[role="status"]')).not.toBeNull();
    // He types on and presses what was the answer a moment ago.
    write(box(), `${box().value} the logo`);
    enter(box());
    clock.mockRestore();
    await untilSettled();
    expect(answers()).toEqual([]);
    expect(toManager()).toEqual([]);

    enter(box());
    await settle();
    expect(toManager()).toEqual([`${HIS[locale].words} the logo`]);
    expect(box().value).toBe("");
    expect(view.queryByText(HIS[locale].settled)).toBeNull();
    expect(view.getByText(SAID[locale].arrived)).toBeTruthy();
  });

  it("puts such words below a message he had begun, and they are still there after a look at a project", async () => {
    const home = await openHome({ decisions: [color] });
    const { box, answerBox, live, press } = home;
    write(box(), "Start with the shop");
    await inOwnWords(home);
    write(answerBox(), "Purple like");
    await live({ decisions: [] });
    expect(box().value).toBe(`Start with the shop\n${HIS.en.words}`);
    await press(/^Shop/);
    await press("Back to the home page");
    expect(box().value).toBe(`Start with the shop\n${HIS.en.words}`);
  });

  it("does the same when the card is settled while he looks at a project, unless he had cancelled the answer", async () => {
    const home = await openHome({ decisions: [color, question("dec_font", { prompt: "Which font?", createdAt: 2 })] });
    const { view, box, answerBox, live, press } = home;
    const awayUntil = async (change: Partial<BoardSnapshot>) => {
      await press(/^Shop/);
      await live(change);
      await press("Back to the home page");
    };
    await inOwnWords(home);
    write(answerBox(), "Purple like");
    await awayUntil({});
    expect(view.queryByText(HIS.en.settled)).toBeNull();
    await awayUntil({ decisions: [question("dec_font", { prompt: "Which font?", createdAt: 2 })] });
    expect(box().value).toBe(HIS.en.words);
    expect(view.getByText(HIS.en.settled)).toBeTruthy();

    write(box(), "");
    await inOwnWords(home);
    write(answerBox(), "Handwriting");
    await press("Cancel");
    await awayUntil({ decisions: [] });
    expect(box().value).toBe("");
    expect(view.queryByText(HIS.en.settled)).toBeNull();
  });

  it("gives the box back without a word when he had written nothing, or pressed one of the answers himself", async () => {
    const font = question("dec_font", { prompt: "Which font?", choices: ["Round", "Sharp"], recommendedChoices: [] });
    const home = await openHome({ decisions: [color, font] });
    const { view, box, answerBox, live, press, answers } = home;
    write(box(), "Start with the shop");
    await inOwnWords(home);
    write(answerBox(), "Purple like");
    await press(/^Green/);
    expect(answers()).toMatchObject([{ id: "dec_color", selectedChoices: ["Green"] }]);
    expect(box().value).toBe("Start with the shop");
    expect(view.queryByText(HIS.en.settled)).toBeNull();
    // The board keeps only the newest answers. When this one has left it, it was still his own.
    await live({ decisions: [font] });
    await press(/^Shop/);
    await press("Back to the home page");
    expect(box().value).toBe("Start with the shop");
    expect(view.queryByText(HIS.en.settled)).toBeNull();

    await inOwnWords(home);
    expect(view.getByText(/Your answer to:/).textContent).toBe("Your answer to: Which font?");
    await live({ decisions: [] });
    expect(box().value).toBe("Start with the shop");
    expect(view.queryByText(HIS.en.settled)).toBeNull();
  });

  it.each(["question", "obstacle"] as const)("keeps his words at the %s while its manager writes it again for him", async (kind) => {
    const stuck: EscalationItem = {
      id: "esc_bank",
      projectId: "p_shop",
      taskId: "task_bank",
      workerThreadId: null,
      level: "human",
      obstacleSummary: "The bank asks for a code",
      rawDetails: "",
      attempts: [],
      l1Attempts: 2,
      l2Attempts: 1,
      plainSummary: "The bank asks for a code",
      whyHumanNeeded: "",
      recommendedAction: "",
      choices: ["Wait", "Skip it"],
      researchStatus: "idle",
      researchThreadId: null,
      researchSolutions: [],
      resolutionSummary: "",
      resolvedBy: "none",
      levelEnteredAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const boardWith = (sentBackAt: number | null): Partial<BoardSnapshot> =>
      kind === "question" ? { decisions: [{ ...color, sentBackAt }] } : { escalations: [{ ...stuck, sentBackAt }] };
    const { view, box, answerBox, live, press } = await openHome(boardWith(null));
    write(box(), "Start with the shop");
    await press("Something else");
    await press("Answer in my own words");
    write(answerBox(), "Purple like");
    await live(boardWith(Date.now()));
    expect(box().value).toBe("Start with the shop");
    expect(view.queryByText(HIS.en.settled)).toBeNull();
    await live(boardWith(null));
    await press("Something else");
    await press("Answer in my own words");
    expect(answerBox().value).toBe("Purple like");
  });
});

describe("what he wrote, after the page was closed", () => {
  it.each(["ar", "en"] as const)("his last message, the reply to it and the words he had begun are there again (%s)", async (locale) => {
    holdTheClock();
    const first = await openHome({ locale });
    const { chat } = first;
    write(first.box(), "Start with the shop");
    enter(first.box());
    await settle();
    write(first.box(), "And then the");
    closePage(first);

    const second = await openHome({ locale }, {}, [], chat);
    expect(second.box().value).toBe("And then the");
    expect(second.view.getByText(SAID[locale].arrived)).toBeTruthy();
    expect(second.view.getByText("Start with the shop")).toBeTruthy();
    chat.says("The shop is on its way.");
    chat.rests();
    await later(4_000);
    closePage(second);

    const asked = chat.asked.length;
    const third = await openHome({ locale }, {}, [], chat);
    expect(third.view.getByText("The shop is on its way.")).toBeTruthy();
    expect(chat.asked).toHaveLength(asked);
    closePage(third);

    // Tomorrow it is old news. What he has not sent is not.
    await later(24 * 3_600_000);
    const fourth = await openHome({ locale }, {}, [], chat);
    expect(fourth.view.queryByText("The shop is on its way.")).toBeNull();
    expect(fourth.box().value).toBe("And then the");
    expect(fourth.toManager()).toEqual([]);
  });

  it("a message that was on its way by then is looked up in the chat, and is not offered again when it is there", async () => {
    holdTheClock();
    const first = await openHome();
    first.line.held = new Promise(() => {});
    write(first.box(), "Build the blog");
    enter(first.box());
    await settle();
    expect(first.view.getByText("Your message is on its way.")).toBeTruthy();
    closePage(first);

    first.chat.hears("Build the blog");
    const second = await openHome({}, {}, [], first.chat);
    expect(second.view.getByText(SAID.en.arrived)).toBeTruthy();
    expect(second.box().value).toBe("");
    expect(second.toManager()).toEqual([]);
  });

  it("when such a message is not in the chat, his words stay in the box and he decides", async () => {
    holdTheClock();
    const first = await openHome();
    first.line.held = new Promise(() => {});
    write(first.box(), "Build the blog");
    enter(first.box());
    await settle();
    closePage(first);

    const { view, box, send, toManager } = await openHome({}, {}, [], first.chat);
    expect(view.getByText("Checking that your message arrived.")).toBeTruthy();
    expect(box().value).toBe("Build the blog");
    expect(send().disabled).toBe(true);
    await later(64_000);
    expect(view.getByText("We could not confirm that your message arrived. Look in the chat before you send it again.")).toBeTruthy();
    expect(toManager()).toEqual([]);
    enter(box());
    await settle();
    expect(toManager()).toEqual(["Build the blog"]);
    expect(view.getByText(SAID.en.arrived)).toBeTruthy();
  });

  it("an answer he had begun waits at its card, and becomes a message when the card is settled by then", async () => {
    const card = question("dec_color");
    const first = await openHome({ decisions: [card] });
    for (const name of ["Something else", "Answer in my own words"]) await first.press(name);
    write(first.answerBox(), "Purple like");
    closePage(first);

    const second = await openHome({ decisions: [card] });
    expect(second.box().value).toBe("");
    for (const name of ["Something else", "Answer in my own words"]) await second.press(name);
    expect(second.answerBox().value).toBe("Purple like");
    closePage(second);

    const third = await openHome({ decisions: [] });
    expect(third.box().value).toBe("About “Which color should the page have?”: Purple like");
    expect(third.view.getByText(/This was settled before your answer arrived/)).toBeTruthy();
    expect(third.toManager()).toEqual([]);
  });

  it("words he takes back are still his when their card has gone meanwhile", async () => {
    const card = question("dec_color");
    const home = await openHome({ decisions: [card] }, {
      undoOwnerAction: () => ({ undone: true, snapshot: home.board({ decisions: [], heldActions: [] }) }),
    });
    for (const name of ["Something else", "Answer in my own words"]) await home.press(name);
    write(home.answerBox(), "Purple like");
    enter(home.answerBox());
    await settle();
    expect(home.box().value).toBe("");
    await untilSettled();
    await home.press("Undo");
    expect(home.box().value).toBe("About “Which color should the page have?”: Purple like");
    expect(home.toManager()).toEqual([]);
  });
});

describe("an answer that goes out with his words", () => {
  const WORDS = {
    ar: { chose: "اخترت: أسمح في الوقت الذي أكتبه", alone: "أرسله كما هو", field: "ردّك", send: "إرسال" },
    en: { chose: "You chose: I allow it at the time I write", alone: "Send it as it is", field: "Your answer", send: "Send" },
  };
  const open = (locale: BoardLocale) => {
    const send = vi.fn(async (_: string) => true);
    const target: ReplyTarget = {
      key: "decision_1",
      about: "When may the shop close?",
      chosen: locale === "ar" ? "أسمح في الوقت الذي أكتبه" : "I allow it at the time I write",
      limit: 1000,
      send,
    };
    const view = renderSlot({ component: AskBox }, { managerThreadId: "thr_gm", target, onTargetDone: vi.fn(), onOpenChat: () => {}, locale });
    const button = (name: string) => view.queryByRole("button", { name }) as HTMLButtonElement | null;
    return { view, send, button, field: view.getByRole("textbox", { name: WORDS[locale].field }) };
  };

  it.each(["ar", "en"] as const)("stands above the box, and the two go together (%s)", async (locale) => {
    const { view, send, button, field } = open(locale);
    expect(view.container.textContent).toContain(WORDS[locale].chose);
    // An Enter in the empty box is no answer.
    enter(field);
    expect(button(WORDS[locale].send)!.disabled).toBe(true);
    await settle();
    expect(send).not.toHaveBeenCalled();
    write(field, "Tonight at 2");
    expect(button(WORDS[locale].alone)).toBeNull();
    enter(field);
    await settle();
    expect(send.mock.calls).toEqual([["Tonight at 2"]]);
  });

  it.each(["ar", "en"] as const)("goes alone when he has nothing to add (%s)", async (locale) => {
    const { send, button } = open(locale);
    fireEvent.click(button(WORDS[locale].alone)!);
    await settle();
    expect(send.mock.calls).toEqual([[""]]);
  });
});

describe("words he writes while a question stands on the page", () => {
  const WORDS = {
    ar: { team: "رسالة إلى المدير", hint: "رسالة إلى المدير", answer: "ردّ على السؤال", about: "ردّك على: Which size?", cancel: "إلغاء" },
    en: { team: "Message to the manager", hint: "Message", answer: "Answer the question", about: "Your answer to: Which size?", cancel: "Cancel" },
  };
  /** The page as far as it matters here: a question that takes own words, and the writing box. */
  const open = (locale: BoardLocale = "en") => {
    const send = vi.fn(async (_: string) => true);
    const message = vi.fn((_: { prompt: string }) => ({ ok: true, threadId: "thr_gm", snapshot: getUiState().snapshot }));
    const asked: ReplyTarget = { key: "decision_1", about: "Which size?", limit: 40, send };
    function Page() {
      const [target, setTarget] = useState<ReplyTarget | null>(null);
      useAnswerOffer(() => setTarget(asked));
      return <AskBox managerThreadId="thr_gm" target={target} onTargetDone={() => setTarget(null)} onOpenChat={() => {}} locale={locale} />;
    }
    const chat = managerChats();
    const view = renderSlot({ component: Page }, {}, {
      sdk: { threads: { events: { list: (args: ListArgs) => chat.list(args) } } } as never,
      rpc: { sendExecutiveGmFollowUp: message } as never,
    });
    return { view, send, message, box: () => view.getByRole("textbox") as HTMLTextAreaElement, button: (name: string) => view.getByRole("button", { name }) };
  };

  it.each(["ar", "en"] as const)("are a message to his team, unless he makes them the answer (%s)", async (locale) => {
    const { view, send, message, box, button } = open(locale);
    expect(view.queryByText(WORDS[locale].answer)).toBeNull();
    // Before and while he writes, for the eye and for the ear, it is the same person. The hint fits with large letters too.
    expect(box().placeholder).toBe(WORDS[locale].hint);
    expect(box().getAttribute("aria-label")).toBe(WORDS[locale].team);
    write(box(), "Large");
    expect(view.getByText(WORDS[locale].team)).toBeTruthy();
    enter(box());
    await settle();
    expect(message.mock.calls).toMatchObject([[{ prompt: "Large" }]]);
    expect(send).not.toHaveBeenCalled();

    write(box(), "Large");
    box().focus();
    // The keyboard of a phone stays open.
    expect(fireEvent.mouseDown(button(WORDS[locale].answer))).toBe(false);
    fireEvent.click(button(WORDS[locale].answer));
    expect(view.container.textContent).toContain(WORDS[locale].about);
    expect(box().value).toBe("Large");
    expect(document.activeElement === box()).toBe(true);
    enter(box());
    await settle();
    expect(send.mock.calls).toEqual([["Large"]]);
    expect(message).toHaveBeenCalledTimes(1);
    expect(box().value).toBe("");
  });

  it.each(["ar", "en"] as const)("go to the manager of the project on its page, and every line says so (%s)", (locale) => {
    const to = locale === "ar" ? `رسالة إلى مدير ${isolated("Shop")}` : `Message to the manager of ${isolated("Shop")}`;
    function Page() {
      useAnswerOffer(() => {});
      return <AskBox project={{ projectId: "p_shop", name: "Shop" }} managerThreadId={null} target={null} onTargetDone={() => {}} onOpenChat={() => {}} locale={locale} />;
    }
    const view = renderSlot({ component: Page }, {});
    const field = view.getByRole("textbox", { name: to }) as HTMLTextAreaElement;
    expect(field.placeholder).toBe(locale === "ar" ? "رسالة لمدير المشروع" : "Message");
    write(field, "Large");
    expect(view.getByText(to)).toBeTruthy();
  });

  it.each([
    ["ar", undefined, "ردّك على", "»", "اكتب ردّك…"],
    ["ar", "أزرق", "أضف كلماتك على", "»", "أضف كلماتك…"],
    ["en", undefined, "Your answer to", "”", "Your answer…"],
    ["en", "Blue", "Add words to", "”", "Add words…"],
  ] as const)("on a phone held sideways, where the line above it is out of sight, the field itself says which question it is (%s, %s)", (locale, chosen, begins, ends, upright) => {
    const field = (about: string) => {
      const target: ReplyTarget = { key: "decision_1", about, chosen, limit: 400, send: async () => true };
      const view = renderSlot({ component: AskBox }, { managerThreadId: "thr_gm", target, onTargetDone: () => {}, onOpenChat: () => {}, locale });
      const box = view.getByRole("textbox") as HTMLTextAreaElement;
      view.lifecycle.unmount();
      return box;
    };
    expect(field("Which color?").placeholder).toBe(upright);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(min-width: 480px) and (max-height: 479px)" }));
    leftOvers.push(async () => vi.unstubAllGlobals());
    expect(field("Which color?").placeholder).toContain(isolated("Which color?"));
    const long = field("Which color should the first page of the shop have from the first of May on?");
    expect(long.placeholder.startsWith(begins)).toBe(true);
    expect(long.placeholder).toContain("Which color should the first page");
    expect(long.placeholder.endsWith(ends)).toBe(true);
    expect(long.placeholder.length).toBeLessThan(70);
    // Its name stays short for the ear: the line above the field says the rest.
    expect(long.getAttribute("aria-label")).toBe(locale === "ar" ? "ردّك" : "Your answer");
  });

  it("the line above the box runs in the direction of the page, whatever language the question has", () => {
    const target: ReplyTarget = { key: "decision_1", about: "ما لون الصفحة؟", chosen: "أزرق", limit: 40, send: async () => true };
    const view = renderSlot({ component: AskBox }, { managerThreadId: "thr_gm", target, onTargetDone: () => {}, onOpenChat: () => {}, locale: "en" });
    for (const words of ["ما لون الصفحة؟", "أزرق"]) expect(view.getByText(words, { selector: "bdi" }).parentElement!.hasAttribute("dir")).toBe(false);
  });

  it("offer him no choice any more while they are on their way", async () => {
    const { view, message, box } = open();
    let arrive = () => {};
    message.mockImplementationOnce((() => new Promise((done) => (arrive = () => done({ ok: true, threadId: "thr_gm", snapshot: getUiState().snapshot })))) as never);
    write(box(), "Large");
    enter(box());
    await settle();
    expect(view.queryByRole("button", { name: WORDS.en.answer })).toBeNull();
    expect(view.getByRole("status").textContent).toContain("Your message is on its way.");
    arrive();
    await settle();
    expect(view.getByRole("status").textContent).toContain("Your message arrived.");
  });

  it("are his message again when he takes the choice back", async () => {
    const { send, message, box, button } = open();
    write(box(), "Large");
    fireEvent.click(button(WORDS.en.answer));
    write(box(), "Large, please");
    fireEvent.click(button(WORDS.en.cancel));
    expect(box().value).toBe("Large, please");
    enter(box());
    await settle();
    expect(message.mock.calls).toMatchObject([[{ prompt: "Large, please" }]]);
    expect(send).not.toHaveBeenCalled();
    // Nothing of it is left at the question.
    write(box(), "S");
    fireEvent.click(button(WORDS.en.answer));
    expect(box().value).toBe("S");
  });

  it("are not cut off when they are longer than an answer can be", async () => {
    const { view, send, box, button } = open();
    write(box(), "x".repeat(41));
    fireEvent.click(button(WORDS.en.answer));
    expect(box().value).toHaveLength(41);
    expect(view.getByRole("alert").textContent).toBe("The answer has room for 40 characters. Shorten it so that all of it arrives.");
    enter(box());
    await settle();
    expect(send).not.toHaveBeenCalled();
    write(box(), "x".repeat(39));
    enter(box());
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  // `OwnerCards` has to call `useAnswerOffer` for the question it shows.
  it("the question on the first page takes them", async () => {
    const { box, press, answerBox, answers, toManager } = await openHome({ decisions: [question("dec_color")] });
    write(box(), "Purple");
    await press("Answer the question");
    expect(answerBox().value).toBe("Purple");
    enter(answerBox());
    await settle();
    expect(answers()).toMatchObject([{ id: "dec_color", manualAnswer: "Purple" }]);
    expect(toManager()).toEqual([]);
  });
});

describe("the sentence at the top and the stop", () => {
  const COUNTS = [0, 1, 2, 3, 11, 100];
  const SENTENCES = {
    ar: [
      "لا شيء ينتظرك. لا يعمل فريقك الآن.",
      "أمر واحد ينتظرك. مشروع واحد يعمل الآن.",
      "أمران ينتظرانك. مشروعان يعملان الآن.",
      "3 أمور تنتظرك. 3 مشاريع تعمل الآن.",
      "11 أمراً ينتظرك. 11 مشروعاً يعمل الآن.",
      "100 أمر ينتظرك. 100 مشروع يعمل الآن.",
    ],
    en: [
      "Nothing waits for you. Your team is not working right now.",
      "1 thing waits for you. 1 project is running.",
      "2 things wait for you. 2 projects are running.",
      "3 things wait for you. 3 projects are running.",
      "11 things wait for you. 11 projects are running.",
      "100 things wait for you. 100 projects are running.",
    ],
  };
  const SAYS = {
    ar: {
      stop: "إيقاف", resume: "استئناف", yes: "نعم، أوقف الكل", back: "رجوع", question: "تأكيد الإيقاف", asks: "أوقف كل المشاريع الآن؟",
      stopping: "لا شيء ينتظرك. يتوقف العمل الآن، بقي في مشروع واحد.", stopped: "لا شيء ينتظرك. العمل متوقف.",
      works: "لا شيء ينتظرك. مشروع واحد يعمل الآن.",
    },
    en: {
      stop: "Stop", resume: "Resume", yes: "Yes, stop all", back: "Back", question: "Confirm the stop", asks: "Stop all projects now?",
      stopping: "Nothing waits for you. Work is stopping, 1 project is left.", stopped: "Nothing waits for you. Work is stopped.",
      works: "Nothing waits for you. 1 project is running.",
    },
  };
  /** The page with one project at work, and a server that stops and resumes it. */
  async function openWorking(locale: BoardLocale = "en") {
    const line = { fault: null as Error | null, held: null as Promise<void> | null };
    /** The agent of a stopped project still works until the server has ended it. */
    const stopped = (paused: boolean, ended = false) => ({
      projects: [{ ...shop, pausedByOwner: paused, pauseReason: "all" as const }],
      tasks: [makeTask("t_1", "p_shop", "Build the page", { stage: ended ? "backlog" : "doing" })],
    });
    const home = await openHome({ locale, tasks: [makeTask("t_1", "p_shop", "Build the page")] }, {
      pauseOrResumeProject: async ({ paused }: { paused: boolean }) => {
        await line.held;
        if (line.fault) throw line.fault;
        return { snapshot: home.board(stopped(paused)) };
      },
    });
    const says = SAYS[locale];
    return {
      ...home,
      says,
      server: line,
      /** Another window did it, and the agents have ended. */
      elsewhere: (paused: boolean) => home.live(stopped(paused, paused)),
      agentsEnded: () => home.live(stopped(true, true)),
      sentence: () => home.view.getByRole("heading", { level: 1 }).textContent,
      question: () => home.view.queryByRole("group", { name: says.question }),
      hasFocus: (name: string) => document.activeElement === home.view.getByRole("button", { name }),
      asked: () => home.calls("pauseOrResumeProject"),
    };
  }

  it.each(["ar", "en"] as const)("count what is at work and what waits in whole words (%s)", async (locale) => {
    const { view, live } = await openHome({ locale });
    for (const [i, n] of COUNTS.entries()) {
      const ids = Array.from({ length: n }, (_, k) => k);
      await live({
        projects: [shop, ...ids.map((k) => makeProject(`p_${k}`, `Project ${k}`, { ultimateGoal: "A goal" }))],
        tasks: ids.map((k) => makeTask(`t_${k}`, `p_${k}`, "Build it")),
        decisions: ids.map((k) => question(`dec_${k}`, { projectId: `p_${k}` })),
      });
      const heading = view.getByRole("heading", { level: 1 });
      expect(heading.textContent).toBe(SENTENCES[locale][i]);
      // Said aloud when it changes.
      expect(heading.closest('[role="status"]')).not.toBeNull();
    }
  });

  it.each([
    ["ar", "إيقاف", "نعم، أوقف الكل", "مشروعان يعملان الآن.", "يتوقف العمل الآن، بقي في مشروعين.", "يتوقف العمل الآن.", "العمل متوقف."],
    ["en", "Stop", "Yes, stop all", "2 projects are running.", "Work is stopping, 2 projects are left.", "Work is stopping.", "Work is stopped."],
  ] as const)("while all stops it counts what worked before his press, not every project he has (%s)", async (locale, stop, yes, running, stopping, soon, stopped) => {
    const ids = ["a", "b", "c", "d", "e"].map((k) => `p_${k}`);
    // One he had stopped before, and its agent still finishes there.
    const earlier = (id: string) => id === "p_e";
    const projects = (all: boolean) =>
      ids.map((id) => makeProject(id, id, { ultimateGoal: "A goal", pausedByOwner: all || earlier(id), pauseReason: earlier(id) ? "owner" : all ? "all" : "none" } as never));
    const tasks = (atWork: readonly string[]) => ids.map((id) => makeTask(`t_${id}`, id, "Build it", { stage: atWork.includes(id) ? "doing" : "backlog" }));
    const notLookedYet = ids.map((projectId) => ({ projectId, left: null, stuck: 0 }));
    const home = await openHome({ locale, projects: projects(false), tasks: tasks(["p_a", "p_b", "p_e"]) }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: projects(true), stopping: notLookedYet }) }),
    });
    const sentence = () => home.view.getByRole("heading", { level: 1 }).textContent!.replace(/^[^.]*\. /, "");
    const row = (id: string) => home.view.container.querySelector(`[data-project-id="${id}"] .cc-project-row-now`)!.textContent;
    expect(sentence()).toBe(running);
    await home.press(stop);
    await home.press(yes);
    expect(sentence()).toBe(stopping);
    // Nobody has looked there yet, so none of them is said to stand still already.
    for (const id of ids) expect(row(id), id).toBe(locale === "ar" ? "يتوقف الآن" : "Stops now");
    await home.live({ tasks: tasks([]) });
    expect(sentence()).toBe(soon);
    await home.live({ stopping: [{ projectId: "p_c", left: 1, stuck: 0 }] });
    expect(sentence()).toBe(locale === "ar" ? "يتوقف العمل الآن، بقي في مشروع واحد." : "Work is stopping, 1 project is left.");
    await home.live({ stopping: [] });
    expect(sentence()).toBe(stopped);
  });

  it("counts a project whose manager or an agent of another chat is at work, and none that he paused", async () => {
    const goal = { ultimateGoal: "A goal" };
    const projects = [
      makeProject("p_manager", "Manager at work", goal),
      makeProject("p_paused", "Paused", { ...goal, pausedByOwner: true, pauseReason: "owner" }),
      makeProject("p_idle", "Nobody there", goal),
      makeProject("p_archived", "Put away", goal),
      makeProject("p_new", "Without a goal"),
    ];
    const { view } = await openHome({ projects }, {}, [
      sideChat("p_manager"), sideChat("p_paused"), sideChat("p_idle", { hasPendingInteraction: true }), sideChat("p_archived", { isArchived: true }), sideChat("p_new"),
      sideChat("p_idle", { id: "thr_idle", status: "idle" }),
    ]);
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("Nothing waits for you. 1 project is running.");
  });

  it.each(["ar", "en"] as const)("stops everything after one question, once, and goes on with one press (%s)", async (locale) => {
    const good = vi.spyOn(toast, "success");
    const { view, says, press, sentence, question, hasFocus, asked, agentsEnded } = await openWorking(locale);
    expect(sentence()).toBe(says.works);
    await press(says.stop);
    expect(sentence()).toBe(says.asks);
    expect(question()).not.toBeNull();
    // The harmless answer is the one that Enter takes.
    expect(hasFocus(says.back)).toBe(true);
    await press(says.back);
    expect(sentence()).toBe(says.works);
    expect(hasFocus(says.stop)).toBe(true);
    expect(asked()).toEqual([]);

    await press(says.stop);
    const yes = view.getByRole("button", { name: says.yes });
    fireEvent.click(yes);
    fireEvent.click(yes);
    await settle();
    expect(asked()).toEqual([{ projectId: null, paused: true, stopActive: true }]);
    // Ending an agent takes a while, and until then it is not stopped.
    expect(sentence()).toBe(says.stopping);
    expect(hasFocus(says.resume)).toBe(true);
    await agentsEnded();
    expect(sentence()).toBe(says.stopped);
    expect(hasFocus(says.resume)).toBe(true);

    const resume = view.getByRole("button", { name: says.resume });
    fireEvent.click(resume);
    fireEvent.click(resume);
    await settle();
    expect(asked().slice(1)).toEqual([{ projectId: null, paused: false, stopActive: false }]);
    expect(sentence()).toBe(says.works);
    expect(question()).toBeNull();
    // The sentence says it. A second message about the same thing is only in his way.
    expect(good).not.toHaveBeenCalled();
  });

  it.each([
    ["ar", "لم يتوقف شيء بعد.", " لا يصل Cloudroom الآن.", "حاول مرة أخرى"],
    ["en", "Nothing has stopped yet.", " Cloudroom cannot be reached.", "Try again"],
  ] as const)("a stop that did not work keeps its question open, says so in it and can be tried again (%s)", async (locale, nothing, unreachable, again) => {
    const bad = vi.spyOn(toast, "error");
    const { view, says, server, press, sentence, question, asked } = await openWorking(locale);
    const line = () => within(question()!).getByRole("alert").textContent;
    server.fault = new Error("SqliteError: disk I/O error");
    await press(says.stop);
    await press(says.yes);
    expect(line()).toBe(nothing);
    expect(sentence()).toBe(says.asks);
    expect(question()!.contains(document.activeElement)).toBe(true);
    // Without the connection he reads why.
    server.fault = new TypeError("Failed to fetch");
    await press(again);
    expect(line()).toBe(nothing + unreachable);
    // One place says it: a message that vanishes would be the second.
    expect(bad).not.toHaveBeenCalled();

    // He closes it, and the page shows how it is.
    await press(says.back);
    expect(sentence()).toBe(says.works);
    await press(says.stop);
    expect(within(question()!).queryByRole("alert")).toBeNull();
    await press(says.yes);
    server.fault = null;
    await press(again);
    expect(asked()).toHaveLength(4);
    expect(question()).toBeNull();
    expect(view.getByRole("button", { name: says.resume })).toBeTruthy();
  });

  it("says when it did not go on, and shows how it is", async () => {
    const bad = vi.spyOn(toast, "error");
    const { says, server, press, sentence, elsewhere } = await openWorking();
    server.fault = new Error("SqliteError: disk I/O error");
    await elsewhere(true);
    await press(says.resume);
    expect(bad).toHaveBeenLastCalledWith("The work did not go on. Please try again.");
    expect(sentence()).toBe(says.stopped);
  });

  it.each([
    ["ar", "لا شيء ينتظرك. يستأنف فريقك العمل…", "لا شيء ينتظرك. لا يعمل فريقك الآن."],
    ["en", "Nothing waits for you. Your team is starting again…", "Nothing waits for you. Your team is not working right now."],
  ] as const)("after he let it go on the page says that it starts, until the first work runs or none came (%s)", async (locale, starts, rests) => {
    const waiting = (stage: TaskItem["stage"], paused = false) => ({
      projects: [{ ...shop, pausedByOwner: paused, pauseReason: "all" as const }],
      tasks: [makeTask("t_1", "p_shop", "Build the page", { stage })],
    });
    const home = await openHome({ locale, ...waiting("backlog", true) }, { pauseOrResumeProject: () => ({ snapshot: home.board(waiting("backlog")) }) });
    const says = SAYS[locale];
    const sentence = () => home.view.getByRole("heading", { level: 1 }).textContent;
    holdTheWholeClock();
    await home.press(says.resume);
    expect(sentence()).toBe(starts);
    await home.live(waiting("doing"));
    expect(sentence()).toBe(says.works);
    // The first one is through and the next has not begun: that is no start any more.
    await home.live(waiting("backlog"));
    expect(sentence()).toBe(rests);

    await home.live(waiting("backlog", true));
    await home.press(says.resume);
    expect(sentence()).toBe(starts);
    await later(100_000);
    expect(sentence()).toBe(rests);
  });

  it("follows another window: the question leaves when everything is stopped there, and does not come back", async () => {
    const { says, press, sentence, question, elsewhere, box, asked } = await openWorking();
    await press(says.stop);
    // He leaves the question open and writes to the manager.
    box().focus();
    await elsewhere(true);
    expect(question()).toBeNull();
    expect(sentence()).toBe(says.stopped);
    expect(document.activeElement === box()).toBe(true);
    await elsewhere(false);
    expect(question()).toBeNull();
    expect(sentence()).toBe(says.works);
    expect(asked()).toEqual([]);
  });
});

describe("where the page stands", () => {
  const three = ["Which color?", "Which size?", "Which name?"].map((prompt, i) => question(`dec_${i}`, { prompt, createdAt: i + 1 }));
  async function openThree() {
    const home = await openHome({ decisions: three }, {
      undoOwnerAction: () => ({ undone: true, snapshot: home.board({ heldActions: [] }) }),
    });
    const page = () => home.view.getByRole("main");
    return {
      ...home,
      card: () => home.view.getByRole("region", { name: "Needs you" }),
      asks: () => home.view.queryByRole("heading", { level: 2, name: /^Which/ })?.textContent ?? null,
      sentence: () => home.view.getByRole("heading", { level: 1 }).textContent,
      page,
      /** He has scrolled down, or back up. */
      scrollTo: (top: number) => void (page().scrollTop = top),
    };
  }

  it("begins again at its first sentence with each next card, and says at the last one that nothing waits", async () => {
    const { press, page, scrollTo, asks, sentence } = await openThree();
    for (const [next, says] of [["Which size?", /^2 things wait/], ["Which name?", /^1 thing waits/], [null, /^Nothing waits for you\./]] as const) {
      scrollTo(300);
      await press("Blue");
      expect(asks()).toBe(next);
      expect(page().scrollTop).toBe(0);
      expect(sentence()).toMatch(says);
      await untilSettled();
    }
  });

  it("begins again there after he has taken his answer back", async () => {
    const { press, page, scrollTo, asks } = await openThree();
    await press("Blue");
    await untilSettled();
    scrollTo(300);
    await press("Undo");
    expect(asks()).toBe("Which color?");
    expect(page().scrollTop).toBe(0);
  });

  it("does not move while he reads a card, or something further down", async () => {
    const { live, page, scrollTo, asks, card } = await openThree();
    scrollTo(300);
    // Another matter was settled, and one came.
    await live({ decisions: [three[0]!, three[2]!, question("dec_9", { prompt: "Which font?", createdAt: 9 })] });
    expect(asks()).toBe("Which color?");
    expect(page().scrollTop).toBe(300);
    vi.spyOn(card(), "getBoundingClientRect").mockReturnValue(new DOMRect(0, -500, 300, 400));
    await live({ decisions: [three[2]!] });
    expect(asks()).toBe("Which name?");
    expect(page().scrollTop).toBe(300);
  });
});

/** What a manager proposes. It begins only with his press. */
const order = (id: string, scope: string, title: string, patch: object = {}) => ({
  id, scope, projectId: scope === "executive" ? null : scope, title, outcome: "Shoppers see it at once.", ownerKeeps: null,
  work: [{ taskId: null, title: "Draw it", done: false }], state: "proposed" as const, changeAsked: false, createdAt: 1, givenAt: null, ...patch,
});

describe("the way back", () => {
  const goal = { ultimateGoal: "A goal" };
  const nine = Array.from({ length: 9 }, (_, i) => makeProject(`p_${i}`, `Project ${i}`, goal));
  const matters = ["Which color?", "Which size?", "Which name?"].map((prompt, i) => question(`dec_${i}`, { prompt, createdAt: i + 1, projectId: "p_1" }));
  /** The board in the hands of Cloudroom, which keeps the history and tells the board its address. */
  async function openInHost(base: Partial<BoardSnapshot> = {}, rpc: Handlers = {}) {
    const home = await openHome({ projects: nine, decisions: matters, ...base }, rpc);
    const Panel = (await loadPluginApp(() => import("../app"))).navPanels[0]!.component;
    const page = (name: string) => home.view.getByRole("main", { name });
    return {
      ...home,
      page,
      /** Every page it asked Cloudroom for. */
      steps: () => home.view.navigateCalls.map((call) => (call.method === "toPluginPanel" ? [call.options?.subPath, call.options?.replace ?? false] : call)),
      /** What Cloudroom does with a new address, whether the board or the gesture asked for it. */
      arriveAt: async (subPath: string) => {
        home.view.rerender(<Panel subPath={subPath} />);
        await settle();
      },
      asks: () => home.view.getByRole("heading", { level: 2, name: /^Which/ }).textContent,
      search: () => home.view.getByRole("searchbox") as HTMLInputElement,
    };
  }

  it("the gesture of the phone closes the page he opened, and he stands where he was, with the same matter", async () => {
    const { press, page, steps, arriveAt, asks } = await openInHost();
    await press("Next");
    await press("Next");
    page("Home").scrollTop = 240;
    await press(/^Project 4/);
    expect(steps()).toEqual([["project/p_4", false]]);
    await arriveAt("project/p_4");
    page("Project 4").scrollTop = 90;
    await arriveAt("");
    expect(asks()).toBe("Which name?");
    expect(page("Home").scrollTop).toBe(240);
    // The browser has gone back by itself: that is no new step.
    expect(steps()).toHaveLength(1);
    // Opened anew, a page begins at its top.
    await press(/^Project 4/);
    expect(page("Project 4").scrollTop).toBe(0);
  });

  it("from a project he found among all of them he comes back to the search with his word in it", async () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { view, press, page, steps, arriveAt, search } = await openInHost();
    await press(/^All projects/);
    await arriveAt("projects");
    write(search(), "project 7");
    page("All projects").scrollTop = 120;
    await press(/^Project 7/);
    await arriveAt("project/p_7");
    await press("Back to all projects");
    expect(search().value).toBe("project 7");
    expect(page("All projects").scrollTop).toBe(120);
    // The button closes the step that opening it was, so the gesture does not lead to the project again.
    expect(go.mock.calls).toEqual([[-1]]);
    expect(steps()).toHaveLength(2);
    await arriveAt("projects");
    await press("Back to the home page");
    await arriveAt("");
    expect(go.mock.calls).toEqual([[-1], [-1]]);
    expect(view.getByRole("main", { name: "Home" })).toBeTruthy();
  });

  it.each(["gesture", "button"])("from a project he opened with the keyboard he comes back to its row, not to the top of the page (%s)", async (way) => {
    vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { view, press, page, arriveAt } = await openInHost();
    await press(/^All projects/);
    await arriveAt("projects");
    const row = () => within(page("All projects")).getByRole("button", { name: /^Project 7/ });
    row().focus();
    await press(/^Project 7/);
    await arriveAt("project/p_7");
    if (way === "button") await press("Back to all projects");
    await arriveAt("projects");
    expect(document.activeElement).toBe(row());
    // Only on the way back from it: later the page begins at its title again.
    await press("Settings");
    await arriveAt("settings");
    await arriveAt("projects");
    expect(document.activeElement).toBe(view.getByRole("heading", { level: 1, name: "All projects" }));
  });

  it.each([0, 2])("back on the first page the keyboard goes on at the project he had opened, whichever matter he had in front of him (%s further)", async (further) => {
    const { press, page, arriveAt } = await openInHost();
    for (let i = 0; i < further; i++) await press("Next");
    const row = () => within(page("Home")).getByRole("button", { name: /^Project 4/ });
    row().focus();
    await press(/^Project 4/);
    await arriveAt("project/p_4");
    await arriveAt("");
    expect(document.activeElement).toBe(row());
  });

  it("on a phone held sideways, where the whole board scrolls, each page begins at its top and he comes back to his place", async () => {
    const { view, press, arriveAt } = await openInHost();
    const shell = view.container.querySelector(".cc-shell")!;
    shell.scrollTop = 500;
    await press(/^All projects/);
    await arriveAt("projects");
    expect(shell.scrollTop).toBe(0);
    shell.scrollTop = 300;
    await press(/^Project 7/);
    await arriveAt("project/p_7");
    expect(shell.scrollTop).toBe(0);
    await arriveAt("projects");
    expect(shell.scrollTop).toBe(300);
    await arriveAt("");
    expect(shell.scrollTop).toBe(500);
    // A page that keeps no place of its own.
    await press("Settings");
    await arriveAt("settings");
    expect(shell.scrollTop).toBe(0);
  });

  it("the field stays with his word in it when projects leave the board while he searches", async () => {
    const { live, press, page, search } = await openInHost();
    await press(/^All projects/);
    write(search(), "cars");
    expect(page("All projects").textContent).toContain("Nothing found. Try another word.");
    await live({ projects: nine.slice(0, 7) });
    expect(search().value).toBe("cars");
    write(search(), "");
    expect(within(page("All projects")).getAllByRole("button", { name: /^Project \d/ })).toHaveLength(7);
    expect(search()).toBeTruthy();
  });

  it("never goes back past a step that is not its own", async () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { press, steps, arriveAt } = await openInHost();
    await press(/^Project 4/);
    await arriveAt("project/p_4");
    window.history.pushState(null, "", "#elsewhere");
    await press("Back to the home page");
    expect(go).not.toHaveBeenCalled();
    expect(steps().at(-1)).toEqual(["", true]);
  });

  it("never goes back when the browser did not make the step it asked for", async () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { press, steps } = await openInHost();
    await press(/^Project 4/);
    // The address stays the one of the first page: one step back would leave the board.
    await act(async () => void fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
    await settle();
    expect(steps().at(-1)).toEqual(["project/p_4/~1", false]);
    await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
    await settle();
    expect(go).not.toHaveBeenCalled();
    expect(steps().at(-1)).toEqual(["project/p_4", true]);
  });

  it("the gesture closes a window that is open, and only that", async () => {
    const { view, press, steps, arriveAt, page, live } = await openInHost();
    await live({ tasks: [makeTask("t_1", "p_1", "Draw the page", { stage: "done", finishedAt: 5 })] });
    page("Home").scrollTop = 70;
    await press("All results (1)");
    expect(steps()).toEqual([["~1", false]]);
    await arriveAt("~1");
    expect(view.queryByRole("dialog", { name: /All results/ })).not.toBeNull();
    await arriveAt("");
    expect(view.queryByRole("dialog")).toBeNull();
    expect(page("Home").scrollTop).toBe(70);
    expect(steps()).toHaveLength(1);
    // The browser can go forward again, but the window is closed.
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    await arriveAt("~1");
    expect(go.mock.calls).toEqual([[-1]]);
    expect(page("Home")).toBeTruthy();
  });

  const paid = { ...matters[1]!, choices: ["Publish the app on Google Play now", "Wait"], recommendedChoices: [] };
  it.each([
    ["the list of what waits for him", { decisions: matters }, ["3 things wait for you."], "Close the list"],
    ["the question whether to stop everything", {}, ["Stop"], "Yes, stop all"],
    ["the second question of a matter", { decisions: [paid] }, [/^Publish the app/], "Yes, do it"],
    ["the answer in his own words", { decisions: [paid] }, ["Something else", "Answer in my own words"], "Cancel", ["~1"]],
    ["the other ways to answer", { decisions: [paid] }, ["Something else"], "Answer in my own words"],
    ["the list of the orders his managers propose", { orders: [order("o_1", "p_1", "Open the shop"), order("o_2", "p_2", "Write a page")] }, ["Orders your managers propose (2)"], /Open the shop/],
    ["the menu behind the dots", { selected: "p_1" }, ["Project options for Project 1"], /^Project settings/],
    ["the answers that are not in sight at first", { decisions: [{ ...matters[1]!, choices: ["One", "Two", "Three", "Four", "Five", "Six"], recommendedChoices: [] }] }, [/^More answers/], "Six"],
    ["what he has put off", { decisions: [matters[1]!], postponed: [{ key: `decision_${matters[1]!.id}`, since: 1, until: Date.now() + 108_000_000 }] }, ["Put off (1)"], /^Bring it back now/],
    ["what was decided", { decisions: [{ ...matters[1]!, status: "answered" as const, selectedChoices: ["Yes"], answer: "Yes", answeredAt: Date.now() - 3_600_000 }] }, ["Decided recently"], /You chose/],
  ])("the gesture closes %s, and only that", async (_, { selected, ...board }: Partial<BoardSnapshot> & { selected?: string }, presses, inside, below: string[] = []) => {
    const { view, press, steps, arriveAt, live, page } = await openInHost();
    await live({ decisions: [], ...board });
    const first = selected ? `project/${selected}` : "";
    if (selected) await arriveAt(first);
    const before = steps().length;
    /** What he opened before it, and where it lies itself. */
    const under = [first, ...below];
    const at = under.at(-1)!;
    const open = [first, `~${under.length}`].filter(Boolean).join("/");
    await untilSettled();
    for (const name of presses) await press(name);
    expect(view.getByRole("button", { name: inside })).toBeTruthy();
    const asked = [...below, open].map((address) => [address, false]);
    expect(steps().slice(before)).toEqual(asked);
    await arriveAt(open);
    expect(view.getByRole("button", { name: inside })).toBeTruthy();
    await untilSettled();
    await arriveAt(at);
    expect(view.queryByRole("button", { name: inside })).toBeNull();
    expect(page(selected ? "Project 1" : "Home")).toBeTruthy();
    expect(steps().slice(before)).toEqual(asked);
  });

  it.each([
    ["Something else", { decisions: [paid] }],
    ["Orders your managers propose (2)", { orders: [order("o_1", "p_1", "Open the shop"), order("o_2", "p_2", "Write a page")] }],
  ] as [string, Partial<BoardSnapshot>][])("he stands at «%s» again when the gesture closes it from further down", async (name, board) => {
    const shown = vi.fn();
    HTMLElement.prototype.scrollIntoView = shown;
    leftOvers.push(async () => delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView);
    const { view, press, arriveAt, live } = await openInHost();
    await live({ decisions: [], ...board });
    await untilSettled();
    await press(name);
    await arriveAt("~1");
    shown.mockClear();
    await arriveAt("");
    const line = view.getByRole("button", { name, expanded: false });
    expect(shown.mock.contexts.some((el) => (el as HTMLElement).contains(line) && !(el as HTMLElement).matches(".cc-fold"))).toBe(true);
  });

  it("the gesture closes the last thing first: the second question, then the box with his own words, which it keeps", async () => {
    const { view, press, arriveAt, live, steps, box, answerBox, send } = await openInHost();
    await live({ decisions: [paid] });
    const ownWords = async () => {
      for (const name of ["Something else", "Answer in my own words"]) await press(name);
    };
    await ownWords();
    await arriveAt("~2");
    write(answerBox(), "Publish the app on Google Play tomorrow");
    await untilSettled();
    fireEvent.click(send());
    await settle();
    expect(view.getByRole("button", { name: "Yes, publish" })).toBeTruthy();
    // The question stands in the place of the other ways, so it takes their step.
    expect(steps().at(-1)).toEqual(["~2", false]);
    // Only the "yes" of the question agrees now. Other words are asked about anew.
    expect(view.queryByRole("button", { name: "Send" })).toBeNull();
    write(answerBox(), "Publish the app on Google Play next week");
    expect(view.queryByRole("button", { name: "Yes, publish" })).toBeNull();
    expect(send().disabled).toBe(false);
    write(answerBox(), "Publish the app on Google Play tomorrow");
    expect(view.queryByRole("button", { name: "Send" })).toBeNull();
    await arriveAt("~1");
    expect(send().disabled).toBe(false);
    expect(view.queryByRole("button", { name: "Yes, publish" })).toBeNull();
    expect(answerBox().value).toBe("Publish the app on Google Play tomorrow");
    await arriveAt("");
    expect(box().value).toBe("");
    await untilSettled();
    await ownWords();
    expect(answerBox().value).toBe("Publish the app on Google Play tomorrow");
  });

  it("an answer that went out leaves no step behind", async () => {
    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    const { press, arriveAt, live, answerBox, send, answers, steps } = await openInHost();
    await live({ decisions: [matters[0]!] });
    await press("Something else");
    await arriveAt("~1");
    await press("Answer in my own words");
    await arriveAt("~2");
    write(answerBox(), "Green");
    fireEvent.click(send());
    await settle();
    expect(answers()).toMatchObject([{ manualAnswer: "Green" }]);
    expect(go.mock.calls).toEqual([[-2]]);
    expect(steps()).toHaveLength(2);
  });

  it("the gesture takes back the question whether put-off work shall start, and nothing starts", async () => {
    const { view, press, arriveAt, steps, calls } = await openInHost({
      decisions: [],
      tasks: [makeTask("t_store", "p_shop", "Publish the app on Google Play", { stage: "blocked", blockedKind: "owner_hold", blockedReason: ownerHoldReason("Wait", false) })],
      projects: [shop],
    });
    // The list is a step of its own, and stays open under the question.
    await press("Put off (1)");
    await arriveAt("~1");
    await press(/^Start the work/);
    expect(view.getByRole("button", { name: "Yes, start the work" })).toBeTruthy();
    expect(steps().at(-1)).toEqual(["~2", false]);
    await arriveAt("~2");
    await arriveAt("~1");
    expect(view.queryByRole("button", { name: "Yes, start the work" })).toBeNull();
    expect(view.getByRole("button", { name: /^Start the work/ })).toBeTruthy();
    expect(calls("dispatchTask")).toEqual([]);
  });

  it("a page he opens from a window takes the step of that window", async () => {
    const { view, press, steps, arriveAt } = await openInHost();
    await act(async () => void fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
    await settle();
    await arriveAt("~1");
    write(view.getByRole("combobox"), "Project 7");
    await act(async () => void fireEvent.keyDown(view.getByRole("combobox"), { key: "Enter" }));
    await settle();
    expect(view.getByRole("main", { name: "Project 7" })).toBeTruthy();
    expect(steps()).toEqual([["~1", false], ["project/p_7", true]]);
  });

  it("the settings of a project are a step of their own, and a link opens a page directly", async () => {
    const { view, arriveAt, page } = await openInHost();
    await arriveAt("project/p_4/settings");
    expect(view.getByRole("heading", { level: 1, name: "Settings of Project 4" })).toBeTruthy();
    await arriveAt("project/p_4");
    expect(page("Project 4")).toBeTruthy();
    await arriveAt("settings");
    expect(view.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
  });

  it.each([
    ["ar", "الرئيسية", "هذا المشروع لم يعد على اللوحة. تظهر الآن كل المشاريع.", "المشروع «Old shop» لم يعد على اللوحة. تظهر الآن كل المشاريع.", "المشروع «Garden» مخفي. تظهر الآن كل المشاريع.", "أظهره", "حسنًا"],
    ["en", "Home", "This project is no longer on the board. You now see all projects.", "“Old shop” is no longer on the board. You now see all projects.", "“Garden” is hidden. You now see all projects.", "Show again", "OK"],
  ] as const)("a link to a project that is gone or hidden says so, and the hidden one can be brought back (%s)", async (locale, first, gone, old, hidden, again, ok) => {
    const garden = { hidden: true, pausedByOwner: true, pauseReason: "hidden" as const };
    const home = await openInHost(
      { locale, projects: [...nine, makeProject("p_garden", "Garden", garden), makeProject("p_old", "Old shop", { ...garden, pauseReason: "removed" })] },
      { manageCloudroomProject: () => ({ snapshot: home.board({ projects: [...nine, makeProject("p_garden", "Garden")] }) }) },
    );
    const { view, press, arriveAt, page, calls } = home;
    const says = () => [...view.container.querySelectorAll(".cc-status-line > span")].map((el) => el.textContent);
    await arriveAt("project/p_gone");
    expect(page(first)).toBeTruthy();
    expect(says()).toEqual([gone]);
    await press(ok);
    expect(says()).toEqual([]);

    // Deleted in Cloudroom, while the board still has what was made there.
    await arriveAt("project/p_old");
    expect(says()).toEqual([old]);

    await arriveAt("project/p_garden");
    expect(page(first)).toBeTruthy();
    expect(says()).toEqual([hidden]);
    await press(again);
    expect(calls("manageCloudroomProject")).toEqual([{ projectId: "p_garden", hidden: false }]);
    expect(page("Garden")).toBeTruthy();
    expect(says()).toEqual([]);

    // Another page he opens is the end of it.
    await arriveAt("project/p_gone");
    await arriveAt("project/p_4");
    expect(says()).toEqual([]);
  });
});

describe("what the sentence at the top leads to", () => {
  const goal = { ultimateGoal: "A goal" };

  it.each([
    ["ar", "أمران ينتظرانك.", "أمر واحد ينتظرك.", "إغلاق القائمة"],
    ["en", "2 things wait for you.", "1 thing waits for you.", "Close the list"],
  ] as const)("a press on what waits for him opens the list of it, and one matter needs none (%s)", async (locale, waits, one, close) => {
    const colour = question("dec_1");
    const { view, press, live } = await openHome({ locale, decisions: [colour, question("dec_2", { prompt: "Which name?", createdAt: 2 })] });
    await press(waits);
    expect(document.activeElement).toBe(view.getByRole("button", { name: close }));
    expect(view.getByRole("button", { name: /Which name\?/ })).toBeTruthy();
    // It stays open: a second press is no way to lose it.
    await press(waits);
    expect(view.getByRole("button", { name: close })).toBeTruthy();
    await live({ decisions: [colour] });
    expect(view.getByRole("heading", { level: 1 }).textContent).toContain(one);
    expect(view.queryByRole("button", { name: one })).toBeNull();
  });

  it.each([
    ["ar", "لا شيء ينتظرك. يعمل فريقك الليلة على مشروع واحد حتى 07:00 ص.", "لا شيء ينتظرك. لا يعمل فريقك الآن، والليل مستمر حتى 07:00 ص.", "لا شيء ينتظرك. العمل متوقف، والليل متوقف معه حتى تستأنف."],
    ["en", "Nothing waits for you. Your team works on 1 project tonight, until 07:00 AM.", "Nothing waits for you. Your team is not working right now. The night goes on until 07:00 AM.", "Nothing waits for you. Work is stopped, and the night with it, until you resume."],
  ] as const)("says during the night until when it goes on, and that it rests with the work (%s)", async (locale, works, rests, stopped) => {
    const night = { active: true, startedAt: 1, endedAt: null, wakeAt: new Date("2026-12-29T07:00:00").getTime(), wakeUpHour: 7, projectIds: ["p_shop"], checkpoints: [] };
    const { view, live, board } = await openHome({ locale, overnightMission: night as never, tasks: [makeTask("t_1", "p_shop", "Build it")] });
    const sentence = () => view.getByRole("heading", { level: 1 }).textContent;
    expect(sentence()).toBe(works);
    await live({ tasks: [] });
    expect(sentence()).toBe(rests);
    const { projects } = board({});
    const asleep = projects.map((p) => ({ ...p, pausedByOwner: true, pauseReason: "all" as const }));
    await live({ overnightMission: { ...night, active: false, stopped: true } as never, projects: asleep });
    expect(sentence()).toBe(stopped);
    await live({ overnightMission: { ...night, active: false } as never, projects });
    expect(sentence()).toBe(SENTENCE_OF_REST[locale]);
  });

  it.each([
    ["ar", "إيقاف", "تأكيد الإيقاف", "ويتوقف الليل معه حتى تستأنف.", "أنهِ الليل فقط"],
    ["en", "Stop", "Confirm the stop", "The night stops with it until you resume.", "End only the night"],
  ] as const)("a stop in the night says what becomes of the night, and he can end that alone (%s)", async (locale, stop, question, says, only) => {
    const night = { active: true, startedAt: 1, endedAt: null, wakeAt: new Date("2026-12-29T07:00:00").getTime(), wakeUpHour: 7, projectIds: ["p_shop"], checkpoints: [] };
    const atWork = { locale, tasks: [makeTask("t_1", "p_shop", "Build it")] };
    const server = { fault: new Error("SqliteError: disk I/O error") as Error | null };
    const home = await openHome({ ...atWork, overnightMission: night as never }, {
      stopOvernightMission: () => {
        if (server.fault) throw server.fault;
        return { snapshot: home.board({ overnightMission: { ...night, active: false, endedAt: 2 } as never }) };
      },
    });
    const asks = () => home.view.queryByRole("group", { name: question });
    await home.press(stop);
    expect(asks()!.textContent).toContain(says);
    await untilSettled();
    // The night has not ended, so he can press again.
    await home.press(only);
    expect(asks()).not.toBeNull();
    server.fault = null;
    await home.press(only);
    expect(home.calls("stopOvernightMission")).toEqual([{ generateHandover: true }, { generateHandover: true }]);
    expect(home.calls("pauseOrResumeProject")).toEqual([]);
    // He has chosen: behind the report nothing asks him any more whether all shall stop.
    expect(asks()).toBeNull();
    expect(home.view.getByRole("heading", { level: 1, hidden: true }).textContent).toContain(locale === "ar" ? "لا شيء ينتظرك." : "Nothing waits for you.");
    home.view.unmount();

    // Without a night there is nothing to choose.
    const day = await openHome({ ...atWork, overnightMission: { ...night, active: false } as never });
    await day.press(stop);
    expect(day.view.getByRole("group", { name: question }).textContent).not.toContain(says);
    expect(day.view.queryByRole("button", { name: only })).toBeNull();
  });

  it("offers to go on with the projects he stopped together while others work, and with those only", async () => {
    const at = (id: string, patch: Partial<ProjectProfile>) => makeProject(id, id, { ...goal, ...patch });
    const paused = (pauseReason: ProjectProfile["pauseReason"]) => ({ pausedByOwner: true, pauseReason });
    const works = at("p_works", {});
    const alone = at("p_alone", paused("owner"));
    const home = await openHome({ projects: [works, alone, at("p_1", paused("all")), at("p_2", paused("all"))] }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: [works, alone, at("p_1", {}), at("p_2", {})] }) }),
    });
    expect(home.view.getByText("2 projects are stopped.")).toBeTruthy();
    await home.press("Resume");
    expect(home.calls("pauseOrResumeProject")).toEqual([{ projectId: null, paused: false, stopActive: false }]);
    // The one he had paused by itself goes on where he paused it: here the button would do nothing. The page names it.
    expect(home.view.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(home.view.getByText("Still stopped: \u2068p_alone\u2069 (You stopped it).")).toBeTruthy();
    expect(home.view.container.textContent).not.toMatch(/projects? (is|are) stopped/);
  });

  it.each([
    ["the limit stopped it", true, { pausedByOwner: true, pauseReason: "budget" as const }],
    ["he stopped it after it had reached the limit", false, { pausedByOwner: true, pauseReason: "all" as const, budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } }],
  ])("asks before going on spends more than the limit of the day: %s", async (_, comesBack, paused) => {
    const used = { todayTokens: 2000, totalTokens: 2000, estimatedCredits: 0, dailyLimit: 1000, budgetUsedPct: 200, byModel: [] };
    const home = await openHome({ projects: [{ ...shop, ...paused }], costSummaryByProject: { p_shop: used } }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: [shop] }) }),
    });
    await home.press("Resume");
    const asks = home.view.getByRole("group", { name: "Confirm going on" });
    expect(asks.textContent).toContain("spends more than the limit you set for the day");
    // What he stopped himself does not come back by itself, so the page does not say that it does.
    expect(asks.textContent!.includes("work goes on by itself tomorrow")).toBe(comesBack);
    expect(home.calls("pauseOrResumeProject")).toEqual([]);
    // The harmless answer is the one that Enter takes.
    expect(document.activeElement).toBe(home.view.getByRole("button", { name: "Back" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle();
    expect(document.activeElement).toBe(home.view.getByRole("button", { name: "Resume" }));
    await home.press("Resume");
    await home.press("Yes, go on today");
    expect(home.calls("pauseOrResumeProject")).toEqual([{ projectId: null, paused: false, stopActive: false }]);
    expect(home.view.queryByRole("group")).toBeNull();
  });

  it("names what stayed stopped after he let all go on, in Arabic, and keeps it short", async () => {
    const at = (id: string, patch: Partial<ProjectProfile>) => makeProject(id, id, { ...goal, ...patch });
    const alone = ["A", "B", "C", "D", "E"].map((id) => at(id, { pausedByOwner: true, pauseReason: "owner" }));
    const home = await openHome({ locale: "ar", projects: [at("p_1", { pausedByOwner: true, pauseReason: "all" }), ...alone] }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: [at("p_1", {}), ...alone] }) }),
    });
    const line = () => home.view.queryByText(/^بقيت متوقفة/)?.textContent;
    expect(line()).toBeUndefined();
    await home.press("استئناف");
    expect(line()).toBe("بقيت متوقفة: \u2068A\u2069 (أوقفته أنت)، \u2068B\u2069 (أوقفته أنت)، \u2068C\u2069 (أوقفته أنت)، ومشروعان آخران.");
  });

  it("goes on at once when the limit was reached on another day, or he has lifted it for today", async () => {
    const used = { todayTokens: 2000, totalTokens: 2000, estimatedCredits: 0, dailyLimit: 1000, budgetUsedPct: 200, byModel: [] };
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const paused = { ...shop, pausedByOwner: true, pauseReason: "all" as const, budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true, resumedOn: day } };
    const home = await openHome({ projects: [paused], costSummaryByProject: { p_shop: used } }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: [shop] }) }),
    });
    await home.press("Resume");
    expect(home.calls("pauseOrResumeProject")).toHaveLength(1);
  });

  it("a second tap on his answer does not press what comes in its place", async () => {
    const home = await openHome({ decisions: [question("dec_1")], tasks: [makeTask("t_1", "p_shop", "Build it")] }, {
      pauseOrResumeProject: () => ({ snapshot: home.board({ projects: [{ ...shop, pausedByOwner: true, pauseReason: "all" }] }) }),
    });
    const tap = (name: string | RegExp) => fireEvent.click(home.view.getByRole("button", { name }), { detail: 1 });
    vi.useFakeTimers({ toFake: ["performance"] });
    tap("Stop");
    // Under his finger there are other buttons now.
    tap("Yes, stop all");
    expect(home.calls("pauseOrResumeProject")).toEqual([]);
    vi.advanceTimersByTime(SETTLE_MS);
    tap("Yes, stop all");
    vi.useRealTimers();
    await settle();
    vi.useFakeTimers({ toFake: ["performance"] });
    expect(home.calls("pauseOrResumeProject")).toHaveLength(1);
    tap(/^Blue/);
    expect(home.answers()).toEqual([]);
  });
});

describe("an order that a manager proposes", () => {
  const plain = (text: string | null) => text!.replace(/[\u2068\u2069]/g, "");

  it.each([
    ["ar", "لا شيء ينتظرك.", "يقترح مدير Shop أمراً: A new shop window", "يقترح المدير التنفيذي أمراً: One look for all", "أوامر يقترحها مديروك (2)"],
    ["en", "Nothing waits for you.", "The manager of Shop proposes an order: A new shop window", "The Executive GM proposes an order: One look for all", "Orders your managers propose (2)"],
  ] as const)("is one quiet line that opens its chat, and no number counts it (%s)", async (locale, rest, ofShop, ofAll, fold) => {
    const shops = order("o_shop", "p_shop", "A new shop window");
    // The chat shows its newest order; the older one stands behind it there.
    const { view, live, press } = await openHome({ locale, orders: [shops, order("o_old", "p_shop", "An older one")] });
    const lines = () => view.queryAllByRole("button", { name: /أمراً: |proposes? an order: / }).map((line) => plain(line.textContent));
    expect(lines()).toEqual([ofShop]);
    expect(view.getByRole("heading", { level: 1 }).textContent).toContain(rest);
    expect(document.title).not.toContain("(");
    await press(new RegExp("A new shop window"));
    expect(getUiState().gmChatScope).toBe("p_shop");

    // Of several chats the page still says one line, until he opens it.
    await live({ orders: [order("o_all", "executive", "One look for all"), shops] });
    expect(lines()).toEqual([]);
    await press(fold);
    expect(lines()).toEqual([ofAll, ofShop]);
    await press(new RegExp("One look for all"));
    expect(getUiState().gmChatScope).toBe("executive");
  });

  it("counts every order that waits, also two for two projects out of one chat", async () => {
    const all = [
      order("o_a", "executive", "A phone version", { projectId: "p_shop" }),
      order("o_other", "executive", "Only the first screen", { projectId: "p_shop" }),
      order("o_b", "executive", "A calmer voice", { projectId: "p_blog" }),
      order("o_c", "p_blog", "A simpler start"),
    ];
    const { view, live, press } = await openHome({ projects: [shop, makeProject("p_blog", "Blog", { ultimateGoal: "Write" })], orders: all });
    const fold = () => view.queryByRole("button", { name: /^Orders your managers propose/ })?.textContent;
    const lines = () => view.queryAllByRole("button", { name: /proposes an order: / }).map((line) => plain(line.textContent));
    // The second way to the same stands in the chat behind the first one: he orders one of the two.
    expect(fold()).toBe("Orders your managers propose (3)");
    await press(/^Orders your managers propose/);
    expect(lines()).toEqual([
      "The Executive GM proposes an order: A phone version",
      "The Executive GM proposes an order: A calmer voice",
      "The manager of Blog proposes an order: A simpler start",
    ]);
    // While the first one is on its way the others still wait for him.
    const held = { key: "order_o_a", kind: "give_order" as const, state: "held" as const, projectId: "p_shop", label: "", error: null, createdAt: Date.now() };
    await live({ heldActions: [held as never] });
    expect(fold()).toBe("Orders your managers propose (2)");
  });

  it("goes when he has given it, asked for a change, or put its project away", async () => {
    const shops = order("o_shop", "p_shop", "A new shop window");
    const held = { key: "order_o_shop", kind: "give_order" as const, state: "held" as const, projectId: "p_shop", label: "", error: null, createdAt: Date.now() };
    const { view, live } = await openHome({ orders: [shops] });
    const line = () => view.queryByRole("button", { name: /proposes an order/ });
    expect(line()).not.toBeNull();
    for (const [name, change] of [
      ["pressed", { heldActions: [held as never] }],
      ["given", { heldActions: [], orders: [{ ...shops, state: "given" as const, givenAt: 2 }] }],
      ["a change is asked", { orders: [{ ...shops, changeAsked: true }] }],
      ["hidden", { orders: [shops], projects: [{ ...shop, hidden: true }] }],
    ] as const) {
      await live(change as never);
      expect(line(), name).toBeNull();
    }
  });
});

describe("his projects", () => {
  type Rows = { projects: ProjectProfile[]; tasks?: TaskItem[] } & Partial<BoardSnapshot>;
  async function openProjects(base: Rows, rpc: Handlers = {}, sideBar: ReturnType<typeof sideChat>[] = []) {
    const home = await openHome(base, rpc, sideBar);
    const list = () => within(home.view.getByRole("region", { name: base.locale === "ar" ? "مشاريعك" : "Your projects" }));
    const rows = () => list().getAllByRole("listitem");
    return {
      ...home,
      /** The names from top to bottom. */
      order: () => rows().map((row) => row.querySelector("bdi")!.textContent),
      row: (name: string) => rows().find((row) => row.querySelector("bdi")!.textContent === name)!,
      /** What stands under each name, with *stars* around what leads to a card. */
      sentences: () =>
        Object.fromEntries(
          rows().map((row) => {
            const [waits, now] = [".cc-project-row-waits", ".cc-project-row-now"].map((part) => [...row.querySelectorAll(part)].map((el) => el.textContent));
            return [row.querySelector("bdi")!.textContent, [...waits!.map((text) => `*${text}*`), ...now!].join(" / ")];
          }),
        ),
    };
  }
  const goal = { ultimateGoal: "A goal" };
  const askedForTool = (taskId: string, projectId: string) => ({
    id: `int_${taskId}`, threadId: `thr_${taskId}`, taskId, projectId, taskTitle: "The page", category: "provider_approval" as const, pluginId: null, rendererId: null,
    title: "Run a command", detail: "npm test", availableDecisions: ["allow_once", "deny"], questions: [], createdAt: 1, expiresAt: null,
  });
  const handedOver = (taskId: string, projectId: string) => ({
    id: `take_${taskId}`, taskId, projectId, threadId: `thr_${taskId}`, kind: "browser_auth" as const, status: "waiting_human" as const, summary: "Sign in",
    instructionsAr: "", instructionsEn: "", targetUrl: null, browserTabId: null, desktopAppName: null, terminalId: null, interactionId: null,
    originalVisibility: "hidden" as const, ownerNote: "", createdAt: 1, updatedAt: 1, resolvedAt: null,
  });

  /** A name inside a sentence keeps its own direction. */
  const iso = (name: string) => `\u2068${name}\u2069`;
  const queued = (code: string, patch: object) => ({ stage: "backlog" as const, startWait: { code, ar: "", en: "", taskIds: [], retryAt: null, asked: false, ...patch } as TaskItem["startWait"] });
  const NEXT_TRY = Date.now() + 20 * 60_000;
  const ONE_WAITS = { ar: "*أمر واحد ينتظرك*", en: "*1 thing waits for you*" };
  const waitsAnd = (ar: string, en: string) => ({ ar: `${ONE_WAITS.ar} / ${ar}`, en: `${ONE_WAITS.en} / ${en}` });
  /** Name → what holds there, and what the row says in Arabic and in English. */
  const STATES: Record<
    string,
    { patch?: Partial<ProjectProfile>; tasks?: Partial<TaskItem>[]; busy?: "manager" | "another chat"; stuck?: true; asks?: true | "tool" | "screen" | "put off" | "twice"; ar: string; en: string }
  > = {
    "Paused by him": { patch: { pausedByOwner: true, pauseReason: "owner" }, tasks: [{ stage: "backlog" }], ar: "أوقفته أنت", en: "You stopped it" },
    "Paused, and asks": { patch: { pausedByOwner: true, pauseReason: "owner" }, tasks: [{ stage: "backlog" }], asks: true, ...waitsAnd("أوقفته أنت", "You stopped it") },
    "Paused by the limit, and asks": {
      patch: { pausedByOwner: true, pauseReason: "budget" }, tasks: [{ stage: "backlog" }], asks: true,
      ...waitsAnd("متوقف حتى الغد: نفدت ميزانية اليوم", "Paused until tomorrow: today's budget is used up"),
    },
    "Still ending": { patch: { pausedByOwner: true, pauseReason: "all" }, tasks: [{}], ar: "يتوقف الآن", en: "Stops now" },
    "One does not end": {
      patch: { pausedByOwner: true, pauseReason: "all" }, tasks: [{}], stuck: true,
      ar: "بقي وكيل لم يتوقف. أعد تشغيل Cloudroom إن طال ذلك", en: "An agent has not stopped yet. Restart Cloudroom if this goes on",
    },
    "Stopped with all": { patch: { pausedByOwner: true, pauseReason: "all" }, tasks: [{ stage: "backlog" }], ar: "أوقفته أنت", en: "You stopped it" },
    "Paused by the limit": {
      patch: { pausedByOwner: true, pauseReason: "budget" }, tasks: [{ stage: "backlog" }],
      ar: "متوقف حتى الغد: نفدت ميزانية اليوم", en: "Paused until tomorrow: today's budget is used up",
    },
    "Paused by its manager": { patch: { status: "paused" }, tasks: [{ stage: "backlog" }], ar: "متوقف مؤقتاً", en: "Paused" },
    "One at work": { tasks: [{ title: "S4.14b · The page" }, { stage: "backlog" }], ar: `يعمل على: ${iso("The page")}`, en: `Working on: ${iso("The page")}` },
    "At work under his name": { tasks: [{ title: "Refactor cart_v2", ownerTitle: "سلة المتجر" }], ar: `يعمل على: ${iso("سلة المتجر")}`, en: `Working on: ${iso("سلة المتجر")}` },
    "At work, and asks": { tasks: [{}], asks: true, ...waitsAnd(`يعمل على: ${iso("The page")}`, `Working on: ${iso("The page")}`) },
    "Asks twice": { tasks: [{ stage: "backlog" }], asks: "twice", ar: "*أمران ينتظرانك*", en: "*2 things wait for you*" },
    "Two at work": { tasks: [{ title: "Older" }, { title: "Newer", updatedAt: 5 }], ar: `يعمل على: ${iso("Newer")}، وعمل آخر`, en: `Working on: ${iso("Newer")}, and 1 more` },
    "Three at work": { tasks: [{}, {}, {}], ar: `يعمل على: ${iso("The page")}، وعملان آخران`, en: `Working on: ${iso("The page")}, and 2 more` },
    "Four at work": { tasks: [{}, {}, {}, {}], ar: `يعمل على: ${iso("The page")}، و3 أعمال أخرى`, en: `Working on: ${iso("The page")}, and 3 more` },
    "Twelve at work": { tasks: Array.from({ length: 12 }, () => ({})), ar: `يعمل على: ${iso("The page")}، و11 عملاً آخر`, en: `Working on: ${iso("The page")}, and 11 more` },
    "Asks him": { tasks: [{ stage: "backlog" }], asks: true, ...ONE_WAITS },
    "Asks him, and its manager works": { tasks: [{ stage: "backlog" }], asks: true, busy: "manager", ...waitsAnd("المدير يرتّب الخطوة التالية", "The manager prepares the next step") },
    "Asks for a tool": { tasks: [{}], asks: "tool", ...ONE_WAITS },
    "Hands over the screen": { tasks: [{}], asks: "screen", ...ONE_WAITS },
    "His own work": { tasks: [{ ownerKind: "human" }], ...ONE_WAITS },
    "Finished, and asks": { tasks: [{ stage: "done" }], asks: true, ...ONE_WAITS },
    "He put it off": { tasks: [{}], asks: "put off", ar: "ينتظر ما أجّلته", en: "Waits for what you put off" },
    "He put it off, one works": { tasks: [{ updatedAt: 9 }, { title: "The shop" }], asks: "put off", ar: `يعمل على: ${iso("The shop")}`, en: `Working on: ${iso("The shop")}` },
    "Another chat at work": { tasks: [{ stage: "backlog" }], busy: "another chat", ar: "يعمل وكيل في إحدى محادثاته", en: "An agent is working in one of its chats" },
    "Manager at work": { tasks: [{ stage: "backlog" }], busy: "manager", ar: "المدير يرتّب الخطوة التالية", en: "The manager prepares the next step" },
    "Finished, and goes on": { tasks: [{ stage: "done" }], busy: "manager", ar: "المدير يرتّب الخطوة التالية", en: "The manager prepares the next step" },
    "Waits for its manager": {
      tasks: [{ stage: "blocked", blockedKind: "gm_recovering" }, { stage: "backlog" }],
      ar: "ينتظر أن يحلّ المدير ما أوقفه", en: "Waits for the manager to solve what stopped it",
    },
    "Manager helps": { tasks: [{ stage: "blocked", blockedKind: "gm_recovering" }, { stage: "backlog" }], busy: "manager", ar: "يحلّ المدير ما أوقف العمل", en: "The manager is solving what stopped the work" },
    "Next one": {
      tasks: [{ stage: "backlog", title: "Later", priority: 2 }, { stage: "backlog", title: "Newer", createdAt: 9 }, { stage: "backlog", title: "T3: Older", createdAt: 5 }, { stage: "done" }],
      ar: `التالي: ${iso("Older")}`, en: `Next: ${iso("Older")}`,
    },
    // On one page with the one above, whose work they wait for.
    "Same files": {
      tasks: [queued("path_busy", { taskIds: ["t_Next one_1"], ar: "x", en: "x" })],
      ar: `ينتظر اكتمال ${iso("Newer")}`, en: `Waits for ${iso("Newer")} to finish`,
    },
    "Another project first": {
      tasks: [{ stage: "backlog", dependsOn: ["t_Next one_0", "t_Next one_2"] }],
      ar: `ينتظر اكتمال ${iso("Later")} وعمل آخر`, en: `Waits for ${iso("Later")} and 1 more to finish`,
    },
    "Next that can start": {
      tasks: [
        { stage: "backlog", title: "Publish it", dependsOn: ["t_Next that can start_1"] },
        { stage: "backlog", title: "Build it", priority: 3 },
        { stage: "backlog", title: "Put off", startWait: { code: "held", ar: "", en: "", taskIds: [], retryAt: 9e15, asked: false } },
      ],
      ar: `التالي: ${iso("Build it")}`, en: `Next: ${iso("Build it")}`,
    },
    "Limit of the accounts": {
      tasks: [queued("provider_wait", {
        retryAt: NEXT_TRY,
        ar: "لا يتوفر أي نموذج قبل 02:00 م، لأن حصص النماذج نفدت. يستأنف العمل تلقائيًا بعد ذلك.",
        en: "No model can run before 02:00 PM: their quota is used up. Work resumes by itself then.",
      })],
      ar: "لا يتوفر أي نموذج قبل 02:00 م، لأن حصص النماذج نفدت", en: "No model can run before 02:00 PM: their quota is used up",
    },
    "Memory": {
      tasks: [queued("no_slot", { ar: "بانتظار الذاكرة: يستخدم الوكلاء كل ما سمحت به. تبدأ المهمة وحدها.", en: "Waiting for memory: the agents use all you allow. The task starts by itself." })],
      ar: "بانتظار الذاكرة: يستخدم الوكلاء كل ما سمحت به", en: "Waiting for memory: the agents use all you allow",
    },
    "Did not start": {
      tasks: [queued("start_failed", { retryAt: NEXT_TRY, ar: "ENOENT", en: "ENOENT" })],
      ar: `لم يبدأ العمل، والمحاولة التالية ${ownerTime(NEXT_TRY, Date.now(), "ar")}`, en: `Work did not start. The next try is at ${ownerTime(NEXT_TRY, Date.now(), "en")}`,
    },
    "On its way into the project": {
      tasks: [{ stage: "done", title: "The cart", mergeStatus: "queued" }, { stage: "backlog", dependsOn: ["t_On its way into the project_0"] }],
      ar: `ينتظر وصول ${iso("The cart")} إلى المشروع`, en: `Waits until ${iso("The cart")} is in the project`,
    },
    "Finished, and not arrived": {
      tasks: [{ stage: "done", mergeStatus: "conflict" }],
      ar: "عمل مكتمل لم يصل إلى المشروع بعد", en: "Finished work is not in the project yet",
    },
    "Put on hold": { tasks: [queued("held", {}), { stage: "done" }], ar: "أجّل المدير بقية الأعمال", en: "The manager put the rest of the work on hold" },
    "In review": { tasks: [{ stage: "review", reviewLane: "gm_review" }, { stage: "done" }], ar: "ينتظر مراجعة المدير", en: "Waits for the manager's review" },
    "Is reviewed": { tasks: [{ stage: "review", reviewLane: "gm_review" }, { stage: "done" }], busy: "manager", ar: "يراجع المدير العمل", en: "The manager reviews the work" },
    "Finished": { tasks: [{ stage: "done" }, { stage: "done" }], ar: "اكتملت كل الأعمال", en: "All work is finished" },
    "Closed without a task": { patch: { status: "completed" }, ar: "اكتملت كل الأعمال", en: "All work is finished" },
    "Gets its plan": { patch: { intakeStatus: "studying" }, ar: "يضع فريقك الخطة الآن", en: "Your team is making the plan now" },
    "Without a plan": { ar: "لا خطة له بعد", en: "It has no plan yet" },
    "Ready to begin": { tasks: [queued("owner_start", {}), queued("owner_start", {})], ...ONE_WAITS },
  };

  // The page shows 8 of them at a time.
  const names = Object.keys(STATES);
  const eights = Array.from({ length: Math.ceil(names.length / 8) }, (_, i) => names.slice(8 * i, 8 * i + 8));
  it.each((["ar", "en"] as const).flatMap((locale) => eights.map((some) => [locale, some] as const)))(
    "say in one sentence what happens in each of them (%s: %s)",
    async (locale, some) => {
      const id = (name: string) => `p_${name}`;
      const asking = (...kinds: unknown[]) => names.filter((name) => kinds.includes(STATES[name]!.asks));
      const { sentences } = await openProjects(
        {
          locale,
          projects: names.map((name) => makeProject(id(name), name, { ...goal, gmThreadId: `thr_gm_${name}`, ...STATES[name]!.patch, hidden: !some.includes(name) })),
          tasks: names.flatMap((name) => (STATES[name]!.tasks ?? []).map((task, i) => makeTask(`t_${name}_${i}`, id(name), "The page", task))),
          decisions: [...asking(true, "twice").map((name) => question(`dec_${name}`, { projectId: id(name) })), ...asking("twice").map((name) => question(`dec2_${name}`, { projectId: id(name) }))],
          pendingInteractions: asking("tool", "put off").map((name) => askedForTool(`t_${name}_0`, id(name))),
          postponed: asking("put off").map((name) => ({ key: `interaction_int_t_${name}_0`, since: 1, until: Date.now() + 60 * 60_000 })),
          takeoverSessions: asking("screen").map((name) => handedOver(`t_${name}_0`, id(name))),
          stopping: names.filter((name) => STATES[name]!.stuck).map((name) => ({ projectId: id(name), left: 1, stuck: 1 })),
        },
        {},
        names.filter((name) => STATES[name]!.busy).map((name) => sideChat(id(name), STATES[name]!.busy === "manager" ? { id: `thr_gm_${name}` } : {})),
      );
      expect(sentences()).toEqual(Object.fromEntries(some.map((name) => [name, STATES[name]![locale]])));
    },
  );

  it.each([
    ["ar", "أمران ينتظرانك", "يحتاجك"],
    ["en", "2 things wait for you", "Needs you"],
  ] as const)("what waits in a project leads to its first card, and the row to the project (%s)", async (locale, waits, needs) => {
    const { view, press, row, calls } = await openProjects({
      locale,
      projects: [shop, makeProject("p_blog", "Blog", goal)],
      decisions: [
        question("dec_shop", { createdAt: 1 }),
        question("dec_blog", { projectId: "p_blog", prompt: "Which name?", createdAt: 2 }),
        question("dec_blog2", { projectId: "p_blog", prompt: "Which font?", createdAt: 3 }),
      ],
    });
    // Its name says where, because there may be several of them on the page.
    const button = within(row("Blog")).getByRole("button", { name: `${waits} ${locale === "ar" ? "في" : "in"} ${iso("Blog")}` });
    fireEvent.click(button);
    await settle();
    const card = view.getByRole("region", { name: needs });
    expect(within(card).getByRole("heading").textContent).toBe("Which name?");
    expect(document.activeElement).toBe(card);
    expect(calls("focusGmProject")).toEqual([]);
    await press(/^Blog/);
    expect(calls("focusGmProject")).toEqual([{ projectId: "p_blog" }]);
  });

  it("shows at most 8 of them, and always a line that leads to all", async () => {
    const many = Array.from({ length: 40 }, (_, i) => makeProject(`p_${i}`, `Project ${i}`, { ...goal, pinned: i >= 30, pinOrder: i >= 30 ? i : null }));
    const { view, order, press, button, calls } = await (async () => {
      const home = await openProjects({ projects: [...many, makeProject("p_idea", "Without a goal"), makeProject("p_gone", "Hidden", { ...goal, hidden: true })] });
      return { ...home, button: (name: string) => within(home.row(name)).getAllByRole("button")[0]! };
    })();
    expect(order()).toEqual(Array.from({ length: 8 }, (_, i) => `Project ${30 + i}`));
    // The last one in sight does not leave it by a key, and what is saved names all pinned ones.
    fireEvent.keyDown(button("Project 37"), { key: "ArrowDown", altKey: true });
    await settle();
    expect(calls("updateProjectPinOrder")).toEqual([]);
    fireEvent.keyDown(button("Project 37"), { key: "ArrowUp", altKey: true });
    await settle();
    expect((calls("updateProjectPinOrder")[0] as { orderedPinnedIds: string[] }).orderedPinnedIds).toEqual([30, 31, 32, 33, 34, 35, 37, 36, 38, 39].map((i) => `p_${i}`));

    await press("All projects (41)");
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe("All projects");
    for (const name of ["Project 0", "Project 39", "Without a goal"]) expect(view.getByText(name)).toBeTruthy();
  });

  it("shows how far each one is: his pinned ones first, then those with work left, then the finished ones", async () => {
    const long = `Shop${" and a very long name".repeat(12)}`;
    const projects = [
      makeProject("p_old", "Old", { ...goal, lastActivityAt: 10 }),
      makeProject("p_new", long, { ...goal, lastActivityAt: 20 }),
      makeProject("p_chat", "Talked about", { ...goal, lastActivityAt: 1 }),
      makeProject("p_b", "Second", { pinned: true, pinOrder: 1, lastActivityAt: 99 }),
      makeProject("p_a", "First", { pinned: true, pinOrder: 0 }),
      makeProject("p_hidden", "Hidden", { ...goal, hidden: true, lastActivityAt: 50 }),
      makeProject("p_idea", "Without a goal", { lastActivityAt: 60 }),
      makeProject("p_work", "Without a goal, with work", { lastActivityAt: 5 }),
      makeProject("p_almost", "Almost done", { ...goal, lastActivityAt: 2 }),
    ];
    const { view, order, row, press, calls, live } = await openProjects(
      {
        projects,
        tasks: [
          makeTask("t_1", "p_new", "One", { stage: "done" }),
          makeTask("t_2", "p_new", "Two", { stage: "review", reviewLane: "gm_review" }),
          makeTask("t_3", "p_new", "Three"),
          makeTask("t_4", "p_old", "Four", { stage: "done" }),
          makeTask("t_5", "p_work", "Five"),
          ...Array.from({ length: 200 }, (_, i) => makeTask(`t_almost_${i}`, "p_almost", "Work", { stage: i === 0 ? "doing" : "done" })),
        ],
      },
      {},
      [sideChat("p_chat", { status: "idle", updatedAt: 30 })],
    );
    const inOrder = ["First", "Second", long, "Talked about", "Without a goal, with work", "Almost done", "Old"];
    expect(order()).toEqual(inOrder);
    const howFar = (name: string) => {
      // The number says it already, so the bar is there for the eyes only.
      const bar = within(row(name)).queryByRole("progressbar", { hidden: true, name: `Progress of ${name}` });
      return [within(row(name)).queryByText(/^\d+%$/)?.textContent, bar?.getAttribute("aria-valuenow"), within(row(name)).queryByText(/^\d+ of \d+ tasks?$/)?.textContent];
    };
    expect(howFar(long)).toEqual(["33%", "33", "1 of 3 tasks"]);
    expect(howFar("Old")).toEqual(["100%", "100", "1 of 1 task"]);
    expect(howFar("Without a goal, with work")).toEqual(["0%", "0", "0 of 1 task"]);
    expect(howFar("Almost done")).toEqual(["99%", "99", "199 of 200 tasks"]);
    // Nothing is planned yet, so there is nothing to measure.
    expect(howFar("First")).toEqual([undefined, undefined, undefined]);

    // Whatever happens in them, he finds each one where it was.
    await live({ projects: projects.map((p, i) => ({ ...p, lastActivityAt: 1000 + i })) });
    expect(order()).toEqual(inOrder);

    await press(new RegExp(`^${long}`));
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(long);
    expect(calls("focusGmProject")).toEqual([{ projectId: "p_new" }]);
    await press("Back to the home page");
    expect(order()).toHaveLength(7);
  });

  /** Three pinned projects, one that is not, and a server that keeps their order. */
  async function openPinned() {
    const line = { fault: null as Error | null, held: null as Promise<void> | null };
    const pinned = (ids: readonly string[]) => ["p_a", "p_b", "p_c"].map((id) => makeProject(id, id.slice(2).toUpperCase(), { ...goal, pinned: true, pinOrder: ids.indexOf(id) }));
    const all = (ids: readonly string[]) => ({ projects: [makeProject("p_d", "D", { ...goal, lastActivityAt: 9 }), ...pinned(ids)] });
    const home = await openProjects(all(["p_a", "p_b", "p_c"]), {
      updateProjectPinOrder: async ({ orderedPinnedIds }: { orderedPinnedIds: string[] }) => {
        await line.held;
        if (line.fault) throw line.fault;
        return { snapshot: home.board(all(orderedPinnedIds)) };
      },
    });
    const button = (name: string) => within(home.row(name)).getByRole("button");
    return {
      ...home,
      server: line,
      button,
      /** False when the page took the key for itself. */
      key: async (name: string, key: string, init: object = { altKey: true }) => {
        const left = fireEvent.keyDown(button(name), { key, ...init });
        await settle();
        return left;
      },
      saved: () => home.calls("updateProjectPinOrder").map((input) => (input as { orderedPinnedIds: string[] }).orderedPinnedIds.map((id) => id.slice(2).toUpperCase()).join("")),
    };
  }

  it("moves a pinned project with Alt and the arrow keys as far as he likes, and no other one", async () => {
    const { order, button, key, saved } = await openPinned();
    expect(order()).toEqual(["A", "B", "C", "D"]);
    button("A").focus();
    expect(await key("A", "ArrowDown")).toBe(false);
    expect(order()).toEqual(["B", "A", "C", "D"]);
    expect(document.activeElement === button("A")).toBe(true);
    await key("A", "ArrowDown");
    await key("A", "ArrowDown");
    expect(order()).toEqual(["B", "C", "A", "D"]);
    await key("C", "ArrowUp");
    await key("C", "ArrowUp");
    expect(order()).toEqual(["C", "B", "A", "D"]);
    expect(saved()).toEqual(["BAC", "BCA", "CBA"]);

    // The arrows alone scroll the page, and only pinned projects have a place of their own.
    expect(await key("B", "ArrowDown", {})).toBe(true);
    expect(await key("D", "ArrowUp")).toBe(true);
    expect(button("B").getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
    expect(button("D").getAttribute("aria-keyshortcuts")).toBeNull();
    expect(saved()).toHaveLength(3);
  });

  it("moves a pinned project with the mouse, above or below another pinned one", async () => {
    const { order, row, saved } = await openPinned();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { top: 100 * [...this.parentElement!.children].indexOf(this), height: 100 } as DOMRect;
    });
    /** `y` counts from the top of the list. True when the page takes what is dragged there. */
    const drag = (type: "dragStart" | "dragOver" | "drop" | "dragEnd", name: string, y = 0) => {
      const event = createEvent[type](row(name), { dataTransfer: { setData: () => undefined } });
      Object.defineProperty(event, "clientY", { value: y });
      fireEvent(row(name), event);
      return event.defaultPrevented;
    };
    expect(["A", "B", "C", "D"].map((name) => row(name).draggable)).toEqual([true, true, true, false]);

    drag("dragStart", "C");
    expect(drag("dragOver", "A", 20)).toBe(true);
    drag("drop", "A", 20);
    await settle();
    expect(order()).toEqual(["C", "A", "B", "D"]);
    drag("dragStart", "C");
    drag("dragOver", "A", 180);
    drag("drop", "A", 180);
    drag("dragEnd", "C");
    await settle();
    expect(order()).toEqual(["A", "C", "B", "D"]);
    expect(saved()).toEqual(["CAB", "ACB"]);

    // Let go over itself, over a project that is not pinned, or outside: everything stays as it was.
    drag("dragStart", "A");
    expect(drag("dragOver", "A", 80)).toBe(false);
    drag("drop", "A", 80);
    drag("dragStart", "A");
    expect(drag("dragOver", "D", 320)).toBe(false);
    drag("dragEnd", "A");
    // Something else, like a file, is not for this list.
    expect(drag("dragOver", "B", 220)).toBe(false);
    drag("drop", "B", 220);
    await settle();
    expect(order()).toEqual(["A", "C", "B", "D"]);
    expect(saved()).toHaveLength(2);
  });

  it("shows the new order at once, and saves the last one when he moves it further meanwhile", async () => {
    const { server, order, key, saved } = await openPinned();
    let save = () => {};
    server.held = new Promise((done) => (save = done));
    await key("C", "ArrowUp");
    await key("C", "ArrowUp");
    await key("A", "ArrowDown");
    expect(order()).toEqual(["C", "B", "A", "D"]);
    expect(saved()).toEqual(["ACB"]);
    save();
    await settle();
    expect(saved()).toEqual(["ACB", "CBA"]);
    expect(order()).toEqual(["C", "B", "A", "D"]);
  });

  it("goes back to the order that is saved when the new one could not be", async () => {
    const bad = vi.spyOn(toast, "error");
    const { server, order, key } = await openPinned();
    server.fault = new Error("SqliteError: disk I/O error");
    await key("C", "ArrowUp");
    expect(order()).toEqual(["A", "B", "C", "D"]);
    expect(bad).toHaveBeenCalledTimes(1);
    server.fault = null;
    await key("C", "ArrowUp");
    expect(order()).toEqual(["A", "C", "B", "D"]);
  });

  it("offers no move while only one project is pinned", async () => {
    const { row, view } = await openProjects({ projects: [makeProject("p_a", "A", { pinned: true, pinOrder: 0 }), makeProject("p_b", "B", goal)] });
    expect(row("A").draggable).toBe(false);
    const button = within(row("A")).getByRole("button");
    expect(button.getAttribute("aria-keyshortcuts")).toBeNull();
    expect(fireEvent.keyDown(button, { key: "ArrowDown", altKey: true })).toBe(true);
    expect(view.rpcCalls.filter((c) => c.method === "updateProjectPinOrder")).toEqual([]);
  });
});

describe("the bar of a project", () => {
  it.each([true, false])("grows visibly when work gets done while he looks, and keeps still when he wants no motion (%s)", async (moves) => {
    vi.stubGlobal("matchMedia", () => ({ matches: !moves, addEventListener: () => {}, removeEventListener: () => {} }));
    const grow = vi.fn();
    Element.prototype.animate = grow;
    onTestFinished(() => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(Element.prototype, "animate");
    });
    const one = makeTask("t_1", "p_shop", "The logo");
    const two = makeTask("t_2", "p_shop", "The cart");
    const { live } = await openHome({ tasks: [one, two] });
    expect(grow).not.toHaveBeenCalled();
    await live({ tasks: [{ ...one, stage: "done" }, two] });
    expect(grow).toHaveBeenCalledTimes(moves ? 1 : 0);
    // More work was planned: the share falls, which is nothing to celebrate.
    await live({ tasks: [{ ...one, stage: "done" }, two, makeTask("t_3", "p_shop", "The menu")] });
    expect(grow).toHaveBeenCalledTimes(moves ? 1 : 0);
  });
});

describe("what got finished", () => {
  const WORDS = {
    ar: { recent: "أُنجز مؤخراً", all: "كل النتائج", search: "ابحث في النتائج", none: "لا نتيجة بهذا الاسم. جرّب كلمة أخرى.", more: "أظهر المزيد", close: "إغلاق" },
    en: { recent: "Finished recently", all: "All results", search: "Search the results", none: "Nothing found. Try another word.", more: "Show more", close: "Close" },
  };
  const DAY = 24 * 60 * 60_000;
  const projects = [shop, makeProject("p_blog", "مدوّنة", { ultimateGoal: "Write" }), makeProject("p_secret", "Hidden", { ultimateGoal: "Hide", hidden: true })];
  /** Finished `ago` milliseconds before now. */
  const done = (id: string, title: string, ago = 0, patch: Partial<TaskItem> = {}) =>
    makeTask(id, "p_shop", title, { stage: "done", updatedAt: Date.now() - ago - 1000, ...patch });
  /** Pictures that an agent handed in with its work. */
  const shots = (taskId: string, files: string[], ago = 0) => ({
    id: `ev_${taskId}_${files[0]}`, taskId, subtaskId: null, authorSeatId: null, kind: "report" as const, summary: "Done", details: "", highlights: [], caveats: [],
    createdAt: Date.now() - ago,
    attachments: files.map((file) => ({ id: file, kind: "image" as const, label: file, path: `C:\\shots\\${file}`, url: null, mimeType: null, sizeBytes: null, caption: "" })),
  });
  const file = (picture: Element | null | undefined) => decodeURIComponent(picture?.getAttribute("src") ?? "").split("\\").pop();

  async function openResults(base: Partial<BoardSnapshot>) {
    const says = WORDS[base.locale === "ar" ? "ar" : "en"];
    const home = await openHome({ projects, ...base });
    const { view } = home;
    const recent = () => within(view.getByRole("region", { name: says.recent }));
    const list = () => within(view.getByRole("dialog", { name: says.all }));
    const titles = (rows: HTMLElement[]) => rows.map((row) => row.querySelector("[dir]")!.textContent);
    return {
      ...home,
      says,
      recent,
      list,
      /** The titles on the page and in the window, from the newest on. */
      shown: () => titles(recent().queryAllByRole("listitem")),
      listed: () => titles(list().queryAllByRole("listitem")),
      openAll: () => home.press(new RegExp(`^${says.all}`)),
      field: () => list().getByRole("searchbox", { name: says.search }) as HTMLInputElement,
      /** The task that the panel beside the page was asked to show last. */
      opened: () => (view.experimental_fixedTabOpenCalls.at(-1) as { tabId: string; target?: { taskId: string } } | undefined),
    };
  }

  it("shows pictures of finished work of the projects he sees, the newest first, and opens the work", async () => {
    const { recent, shown, press, opened } = await openResults({
      tasks: [
        done("t_old", "S2.1 · The cart", 3 * DAY),
        done("t_new", "The logo", 2 * 60 * 60_000, { projectId: "p_blog" }),
        makeTask("t_doing", "p_shop", "Not yet finished"),
        makeTask("t_review", "p_shop", "Still checked", { stage: "review", reviewLane: "gm_review" }),
        done("t_hidden", "Of a hidden project", 0, { projectId: "p_secret" }),
      ],
      evidence: [
        shots("t_old", ["cart.png"], 3 * DAY), shots("t_new", ["logo.png", "small.png"], 2 * 60 * 60_000),
        shots("t_doing", ["half.png"]), shots("t_review", ["check.png"]), shots("t_hidden", ["secret.png"]),
      ],
    });
    expect(shown()).toEqual(["The logo", "The cart"]);
    const [logo, cart] = recent().getAllByRole("listitem");
    expect([logo, cart].map((card) => file(card!.querySelector(".cc-result-picture > img")))).toEqual(["logo.png", "cart.png"]);
    expect(logo!.textContent).toContain("مدوّنة");
    expect(logo!.textContent).toContain("2 hours ago");
    expect(cart!.textContent).toContain("3 days ago");
    await press(/The cart/);
    expect(opened()).toMatchObject({ tabId: "agent-inspector", target: { taskId: "t_old", seatId: null } });
  });

  it("puts what was finished last first, however old its picture is, and tells the same time in both places", async () => {
    const { recent, shown, openAll, list, listed } = await openResults({
      tasks: [done("t_quick", "The logo", 5 * DAY), done("t_long", "S2.1 · The cart", DAY, { ownerTitle: "Paying in the shop" })],
      evidence: [shots("t_quick", ["logo.png"], 5 * DAY), shots("t_long", ["cart.png"], 9 * DAY)],
    });
    const first = (part: ReturnType<typeof within>) => part.getAllByRole("listitem")[0]!.textContent;
    expect(shown()).toEqual(["Paying in the shop", "The logo"]);
    expect(first(recent())).toContain("1 day ago");
    await openAll();
    expect(listed()).toEqual(["Paying in the shop", "The logo"]);
    expect(first(list())).toContain("1 day ago");
  });

  it("names the 3 newest when there is no picture, and nothing at all before the first work is finished", async () => {
    const { view, live, shown, press, opened } = await openResults({ tasks: [makeTask("t_1", "p_shop", "Not yet finished")] });
    expect(view.queryByRole("region", { name: WORDS.en.recent })).toBeNull();
    await live({ tasks: [done("t_4", "Four", 4 * DAY), done("t_2", "Two", 2 * DAY), done("t_1", "One", DAY), done("t_3", "Three", 3 * DAY)] });
    expect(shown()).toEqual(["One", "Two", "Three"]);
    expect(view.getByRole("button", { name: "All results (4)" })).toBeTruthy();
    await press(/^Two/);
    expect(opened()).toMatchObject({ target: { taskId: "t_2" } });
  });

  it.each(["ar", "en"] as const)("lists all finished work in a window, and opens one of it (%s)", async (locale) => {
    const { view, says, openAll, list, listed, press, opened } = await openResults({
      locale,
      tasks: [
        done("t_old", "The cart", 3 * DAY), done("t_new", "The logo", DAY), makeTask("t_doing", "p_shop", "Not yet finished"),
        done("t_hidden", "Of a hidden project", 0, { projectId: "p_secret" }),
      ],
      evidence: [shots("t_new", ["logo.png"])],
    });
    await openAll();
    expect(listed()).toEqual(["The logo", "The cart"]);
    const [logo, cart] = list().getAllByRole("listitem");
    expect(file(logo!.querySelector("img"))).toBe("logo.png");
    expect(cart!.querySelector(".cc-result-thumb")).toBeNull();
    expect(list().queryByRole("button", { name: says.more })).toBeNull();
    await act(async () => within(cart!).getByRole("button").click());
    expect(view.queryByRole("dialog")).toBeNull();
    expect(opened()).toMatchObject({ tabId: "agent-inspector", target: { taskId: "t_old", seatId: null } });

    await openAll();
    await press(says.close);
    expect(view.queryByRole("dialog")).toBeNull();
    await openAll();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(view.queryByRole("dialog")).toBeNull();
  });

  it("finds words in any order and spelling, with either kind of digits, also in the name of the project", async () => {
    const { says, openAll, list, listed, field } = await openResults({
      locale: "ar",
      tasks: [
        done("t_1", "شاشةُ الدُّخول إلى المتجر", DAY),
        done("t_2", "إصلاح 12 خطأ في الأسعار", 2 * DAY, { targetOutcome: "الدفع يعمل" }),
        done("t_3", "Login Screen for ٣ languages", 3 * DAY),
        done("t_4", "الصفحة الأولى", 4 * DAY, { projectId: "p_blog" }),
      ],
    });
    await openAll();
    const find = (words: string) => {
      write(field(), words);
      return listed();
    };
    expect(find("المتجر شاشه")).toEqual(["شاشةُ الدُّخول إلى المتجر"]);
    expect(find("الاسعار")).toEqual(["إصلاح 12 خطأ في الأسعار"]);
    expect(find("١٢")).toEqual(["إصلاح 12 خطأ في الأسعار"]);
    expect(find("الدفع")).toEqual(["إصلاح 12 خطأ في الأسعار"]);
    expect(find("3 LOGIN")).toEqual(["Login Screen for ٣ languages"]);
    expect(find("مدونه")).toEqual(["الصفحة الأولى"]);

    const said = list().getByRole("status");
    expect(said.textContent).toBe("");
    expect(find("لا شيء من هذا")).toEqual([]);
    // The same part of the page: a screen reader tells only what changes in a part that it knows.
    expect(list().getByRole("status")).toBe(said);
    expect(said.textContent).toBe(says.none);
    expect(find("   ")).toHaveLength(4);
    expect(said.textContent).toBe("");
  });

  it("finds a word without its article and in any form of the hamza, and a project by the sound of its name", async () => {
    const { openAll, listed, field } = await openResults({
      locale: "ar",
      projects: [makeProject("p_shop", "Meridian", { ultimateGoal: "Play" }), makeProject("p_blog", "Tandem App", { ultimateGoal: "Write" })],
      tasks: [
        done("t_1", "شعار جديد", DAY, { ownerTitle: "تسجيل دخول الضيوف" }),
        done("t_2", "إعادة بناء شؤون المسؤول", 2 * DAY),
        done("t_3", "أوّل شيء في القائمة", 3 * DAY, { projectId: "p_blog" }),
      ],
    });
    await openAll();
    expect(listed()).toEqual(["تسجيل دخول الضيوف", "إعادة بناء شؤون المسؤول", "أوّل شيء في القائمة"]);
    const find = (words: string) => {
      write(field(), words);
      return listed();
    };
    for (const words of ["تسجيل الدخول", "بالدخول", "للضيوف", "الشعار"]) expect(find(words), words).toEqual(["تسجيل دخول الضيوف"]);
    for (const words of ["البنا", "بناء", "المسوول", "اعاده"]) expect(find(words), words).toEqual(["إعادة بناء شؤون المسؤول"]);
    for (const words of ["شي", "شئ", "القائمه", "تاندم", "tandem", "التاندم شيء"]) expect(find(words), words).toEqual(["أوّل شيء في القائمة"]);
    for (const words of ["مريديان", "المريديان", "MERIDIAN"]) expect(find(words), words).toEqual(["تسجيل دخول الضيوف", "إعادة بناء شؤون المسؤول"]);
    expect(find("مريديان بناء")).toEqual(["إعادة بناء شؤون المسؤول"]);
    // No work has all of these words: then the one with the most of them. Words like "في" stand everywhere.
    expect(find("صفحة دخول الضيوف في التطبيق")).toEqual(["تسجيل دخول الضيوف"]);
    expect(find("مجلات في")).toEqual([]);
  });

  it("comes back to the words and the row he left when he opened a result, and begins anew after it was closed", async () => {
    const tasks = Array.from({ length: 95 }, (_, i) => done(`t_${i}`, i < 45 ? `Page ${i}` : `Text ${i}`, i * 1000));
    const { view, says, openAll, list, listed, field, live, press, opened } = await openResults({ tasks });
    const row = (name: string) => list().getByRole("button", { name: new RegExp(`^${name}(?!\\d)`) });
    await openAll();
    write(field(), "page");
    fireEvent.click(list().getByRole("button", { name: says.more }));
    // The first of the rows that came: with the keyboard he goes on there.
    expect(document.activeElement).toBe(row("Page 40"));
    expect(listed()).toHaveLength(45);
    row("Page 43").click();
    await settle();
    // The details stand beside the page, so the window goes out of their way.
    expect(view.queryByRole("dialog")).toBeNull();
    expect(opened()).toMatchObject({ target: { taskId: "t_43" } });

    await live({ tasks: [done("t_new", "Page of today"), ...tasks] });
    await openAll();
    expect(field().value).toBe("page");
    expect(listed()).toHaveLength(46);
    expect(listed()[0]).toBe("Page of today");
    expect(document.activeElement).toBe(row("Page 43"));

    await press(says.close);
    await openAll();
    expect(field().value).toBe("");
    expect(listed()).toHaveLength(40);
    expect(document.activeElement).toBe(view.getByRole("dialog"));
  });

  it.each(["ar", "en"] as const)("stands with the newest picture large where the questions were as soon as nothing waits, and gives way to the next one (%s)", async (locale) => {
    const { view, says, live, press, opened, openAll, field } = await openResults({
      locale,
      tasks: [done("t_new", "The logo", 1000), done("t_old", "The cart", 2000)],
      evidence: [shots("t_new", ["logo.png"]), shots("t_old", ["cart.png"])],
      decisions: [question("dec_1")],
    });
    const parts = () => view.getAllByRole("heading").map((h) => h.textContent).slice(1);
    const large = () => [...view.container.querySelectorAll(".cc-results-large li:first-child [dir]")].map((title) => title.textContent);
    const yours = locale === "ar" ? "مشاريعك" : "Your projects";
    expect(parts()).toEqual(["Which color should the page have?", yours, says.recent]);
    expect(large()).toEqual([]);
    await live({ decisions: [] });
    expect(parts()).toEqual([says.recent, yours]);
    expect(large()).toEqual(["The logo"]);
    await press(/The logo/);
    expect(opened()).toMatchObject({ target: { taskId: "t_new" } });
    // He searches in all results while his team asks something: the window stays.
    const all = view.getByRole("button", { name: new RegExp(`^${says.all}`) });
    all.focus();
    await openAll();
    write(field(), "cart");
    await live({ decisions: [question("dec_2", { prompt: "Which size?" })] });
    expect(field().value).toBe("cart");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle();
    expect(parts()).toEqual(["Which size?", yours, says.recent]);
    expect(document.activeElement).toBe(all);
  });

  it.each([
    ["ar", "النتائج"],
    ["en", "results"],
  ] as const)("are the first thing that the quick search finds under their name, also away from the first page (%s)", async (locale, word) => {
    const { view, says, press, list, listed } = await openResults({
      locale,
      projects: [makeProject("p_shop", "Shop", { ultimateGoal: `Show the results (النتائج) of every match` })],
      tasks: [done("t_1", "Page one")],
      decisions: [question("dec_1", { prompt: `Who may see the results, النتائج?` })],
    });
    act(() => setActiveTab("settings"));
    await settle();
    expect(view.queryByRole("main", { name: locale === "ar" ? "الرئيسية" : "Home" })).toBeNull();
    await press(locale === "ar" ? "بحث سريع" : "Quick search");
    const field = view.getByRole("combobox", { name: locale === "ar" ? "ابحث في كل شيء" : "Search everything" });
    fireEvent.change(field, { target: { value: word } });
    const rows = within(view.getByRole("dialog")).getAllByRole("option").map((row) => row.querySelector("[dir]")!.textContent);
    expect(rows[0]).toBe(says.all);
    expect(rows.length).toBeGreaterThan(1);
    fireEvent.keyDown(field, { key: "Enter" });
    await settle();
    expect(list().getByRole("heading", { level: 2 }).textContent).toBe(says.all);
    expect(listed()).toEqual(["Page one"]);
  });

  it("stays with his word and its rows behind the details that lie over it, as on a phone", async () => {
    const snapshot = boardFeed({ projects, tasks: [done("t_1", "Page one", 1000), done("t_2", "Text", 2000)] })();
    function Phone() {
      const [open, setOpen] = useState(true);
      const [details, setDetails] = useState<string | null>(null);
      return (
        <>
          <AllResults open={open} onClose={() => setOpen(false)} snapshot={snapshot} locale="en" onOpenTask={setDetails} />
          <ModalPortal open={details !== null} onClose={() => setDetails(null)}>
            <div role="dialog" aria-label="Details">{details}</div>
          </ModalPortal>
        </>
      );
    }
    const view = renderSlot({ component: Phone }, {}, { pluginId: "executive-center" });
    onTestFinished(() => view.lifecycle.unmount());
    const field = () => view.getByRole("searchbox", { name: "Search the results" }) as HTMLInputElement;
    write(field(), "page");
    const row = view.getByRole("button", { name: /^Page one/ });
    row.focus();
    fireEvent.click(row);
    await settle();
    expect(view.getByRole("dialog", { name: "Details" }).textContent).toBe("t_1");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle();
    expect(view.queryByRole("dialog", { name: "Details" })).toBeNull();
    expect(field().value).toBe("page");
    expect(document.activeElement).toBe(row);
  });

  it.each([
    ["en", ["Today", "This week", "Last week", "Older"]],
    ["ar", ["اليوم", "هذا الأسبوع", "الأسبوع الماضي", "أقدم"]],
  ] as const)("stands under the day or the week in which it was finished (%s)", async (locale, names) => {
    // A Wednesday.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 30, 9) });
    const at = (id: string, day: number, hour: number) => {
      const finishedAt = new Date(2026, 11, day, hour).getTime();
      // A later note about it does not make it new.
      return makeTask(id, "p_shop", id, { stage: "done", finishedAt, updatedAt: Date.now() });
    };
    const { list, openAll, says } = await openResults({
      locale,
      tasks: [at("today", 30, 0), at("yesterday", 29, 23), at("monday", 28, 0), at("sunday", 27, 23), at("last monday", 21, 0), at("before", 20, 23)],
    });
    await openAll();
    const groups = () => list().getAllByRole("region").map((g) => [within(g).getByRole("heading").textContent, within(g).getAllByRole("listitem").length]);
    expect(groups()).toEqual([[names[0], 1], [names[1], 2], [names[2], 2], [names[3], 1]]);
    write(list().getByRole("searchbox", { name: says.search }) as HTMLInputElement, "sunday");
    expect(groups()).toEqual([[names[2], 1]]);
  });

  it("shows 40 at a time, and starts again at the top for other words", async () => {
    const tasks = Array.from({ length: 95 }, (_, i) => done(`t_${i}`, i < 45 ? `Page ${i}` : `Text ${i}`, i * 1000));
    const { says, openAll, list, listed, field } = await openResults({ tasks });
    const more = () => list().queryByRole("button", { name: says.more });
    await openAll();
    expect(listed()).toHaveLength(40);
    fireEvent.click(more()!);
    expect(listed()).toHaveLength(80);
    fireEvent.click(more()!);
    expect(listed()).toHaveLength(95);
    expect(more()).toBeNull();
    write(field(), "page");
    expect(listed()).toHaveLength(40);
    expect(listed()[0]).toBe("Page 0");
    fireEvent.click(more()!);
    expect(listed()).toHaveLength(45);
  });

  it("puts another picture, and in the end the sign of the project, in the place of one that is lost", async () => {
    const { openAll, list } = await openResults({ tasks: [done("t_1", "The logo")], evidence: [shots("t_1", ["gone.png", "there.png"])] });
    await openAll();
    const picture = () => list().getByRole("listitem").querySelector(".cc-result-thumb");
    expect(file(picture())).toBe("gone.png");
    fireEvent.error(picture()!);
    expect(file(picture())).toBe("there.png");
    fireEvent.error(picture()!);
    expect(picture()).toBeNull();
    expect(list().getByRole("listitem").querySelector(".cc-proj-avatar")).not.toBeNull();
  });

  it("stays open when he marks his words with the mouse and lets go beside the window", async () => {
    const { view, openAll, field } = await openResults({ tasks: [done("t_1", "The logo")] });
    await openAll();
    const beside = view.getByRole("dialog").parentElement!;
    write(field(), "logo");
    fireEvent.mouseDown(field());
    fireEvent.mouseUp(beside);
    // The browser reports the click at the nearest part that holds both places.
    fireEvent.click(beside);
    expect(field().value).toBe("logo");
    fireEvent.mouseDown(beside);
    fireEvent.mouseUp(beside);
    fireEvent.click(beside);
    expect(view.queryByRole("dialog")).toBeNull();
  });

  it("says in right Arabic how long ago it was", async () => {
    const MINUTE = 60_000;
    const ages: [number, string][] = [
      [0, "الآن"], [5 * MINUTE, "قبل 5 دقائق"], [59 * MINUTE, "قبل 59 دقيقة"], [119 * MINUTE, "قبل ساعة"], [23 * 60 * MINUTE, "قبل 23 ساعة"], [47 * 60 * MINUTE, "قبل يوم"], [2 * DAY, "قبل يومين"], [3 * DAY, "قبل 3 أيام"], [10 * DAY, "قبل 10 أيام"],
      [11 * DAY, "قبل 11 يوماً"], [100 * DAY, "قبل 100 يوم"], [103 * DAY, "قبل 103 أيام"],
    ];
    const { openAll, list } = await openResults({ locale: "ar", tasks: ages.map(([ago], i) => done(`t_${i}`, `Work ${i}`, ago)) });
    await openAll();
    expect(list().getAllByRole("listitem").map((row) => row.querySelector(".cc-result-meta")!.lastElementChild!.textContent)).toEqual(ages.map(([, words]) => words));
  });
});

describe("what he has put off, and what he can still change", () => {
  const HOUR = 3_600_000;
  const NAMES = {
    ar: { fold: "مؤجل", decided: "تقرّر مؤخراً", back: "أعده الآن", start: "ابدأ العمل", change: "غيّر جوابك", yes: "نعم، ابدأ العمل", no: "رجوع", card: "قرار يمكنك تغييره" },
    en: { fold: "Put off", decided: "Decided recently", back: "Bring it back now", start: "Start the work", change: "Change your answer", yes: "Yes, start the work", no: "Back", card: "A decision you can change" },
  };
  const plain = (text: string | null | undefined) => (text ?? "").replace(/\s/g, " ");

  /** One matter of every kind that is not his now. */
  const everyKind = (ar: boolean): Partial<BoardSnapshot> => {
    const now = Date.now();
    const held = { code: "held" as const, ar: "", en: "", taskIds: [], retryAt: null, questionId: "dec_test", asked: true };
    return {
      locale: ar ? "ar" : "en",
      decisions: [
        question("dec_logo", { prompt: "Which logo?" }),
        question("dec_name", { prompt: "Which name?" }),
        question("dec_cache", { prompt: "What about the cache?", sentBackAt: now - 60_000 }),
        question("dec_test", { prompt: "Test it now?", status: "answered", category: "approval", selectedChoices: ["Not before I say so"], manualAnswer: "after the holidays", answer: "-", answeredAt: now - 3 * HOUR }),
      ],
      postponed: [
        { key: "decision_dec_logo", since: now - 1000, until: now + 30 * HOUR },
        { key: "decision_dec_name", since: now - 2000, until: now + 6 * HOUR },
      ],
      tasks: [
        makeTask("t_test", "p_shop", "S1.2 · Test it with people", { stage: "backlog", startWait: held, updatedAt: now - 2 * HOUR }),
        makeTask("t_news", "p_shop", "The newsletter", { stage: "blocked", blockedKind: "owner_hold", blockedReason: ownerHoldReason("Wait for «summer».", ar), updatedAt: now - 5 * HOUR }),
        makeTask("t_shop", "p_shop", "The old shop", { stage: "blocked", blockedKind: "owner_hold", blockedReason: ar ? "أوقفها المالك، ولا تعود إلى العمل إلا إذا شغّلها هو من جديد." : "Stopped by the owner. It goes on only when the owner starts it again.", updatedAt: now - 6 * HOUR }),
      ],
    };
  };
  const lines = (list: HTMLElement) => within(list).getAllByRole("listitem");

  it.each(["ar", "en"] as const)("names each matter and says when or why it comes back, and no number counts them (%s)", async (locale) => {
    holdTheClock();
    const ar = locale === "ar";
    const says = NAMES[locale];
    const { view, press } = await openHome(everyKind(ar));
    expect(view.getByRole("heading", { level: 1 }).textContent).toContain(ar ? "لا شيء ينتظرك." : "Nothing waits for you.");
    expect(document.title).not.toContain("(");
    expect(view.queryByText("Which logo?")).toBeNull();
    await press(`${says.fold} (6)`);
    expect(lines(view.getByRole("list", { name: `${says.fold} (6)` })).map((line) => [...line.querySelectorAll(".cc-result-title, .cc-result-meta > span, .cc-later-ways button")].map((el) => plain(el.textContent)))).toEqual(
      ar
        ? [
            ["Which logo?", "يعود إليك يوم الثلاثاء، 29 ديسمبر في 04:00 م", says.back],
            ["Which name?", "يعود إليك الساعة 04:00 م", says.back],
            ["What about the cache?", "يعيد المدير كتابة هذا السؤال"],
            ["Test it with people", "قلت قبل 3 ساعات: «Not before I say so، after the holidays»", says.start],
            ["The newsletter", "قلت قبل 5 ساعات: «Wait for «summer»»", says.start],
            ["The old shop", "أوقفته قبل 6 ساعات", says.start],
          ]
        : [
            ["Which logo?", "Comes back on Tuesday, December 29 at 04:00 PM", says.back],
            ["Which name?", "Comes back at 04:00 PM", says.back],
            ["What about the cache?", "Its manager is writing this question again"],
            ["Test it with people", "You said 3 hours ago: “Not before I say so, after the holidays”", says.start],
            ["The newsletter", "You said 5 hours ago: “Wait for «summer»”", says.start],
            ["The old shop", "You stopped it 6 hours ago", says.start],
          ],
    );
    // Read aloud, each button says what it is about.
    expect(view.getByRole("button", { name: `${says.back}: Which logo?` })).toBeTruthy();
  });

  it.each(["ar", "en"] as const)("what waits because he said so stands there also without work behind it, with the way to change that and no button that starts nothing (%s)", async (locale) => {
    holdTheClock();
    const says = NAMES[locale];
    const card = question("dec_go", {
      taskId: null, prompt: "Publish it now?", ownerGate: "live_public_release", status: "answered", answeredAt: Date.now() - 3 * HOUR,
      manualAnswer: "after the holidays", answer: "Manual: after the holidays", pressed: { meant: "wait", matter: "live_public_release" },
    });
    const { view, press } = await openHome({ locale, decisions: [card] });
    await press(`${says.fold} (1)`);
    const [line] = lines(view.getByRole("list", { name: `${says.fold} (1)` }));
    expect([...line!.querySelectorAll(".cc-result-title, .cc-result-meta > span, .cc-later-ways button")].map((el) => plain(el.textContent))).toEqual([
      "Publish it now?",
      locale === "ar" ? "قلت قبل 3 ساعات: «لا، انتظروا: after the holidays»" : "You said 3 hours ago: “No, wait: after the holidays”",
      says.change,
    ]);
    await press(`${says.change}: Publish it now?`);
    const opened = view.getByRole("region", { name: says.card });
    expect(opened.textContent).toContain(locale === "ar" ? "اخترتَ: لا، انتظروا: after the holidays" : "You chose: No, wait: after the holidays");
    expect(within(opened).getByRole("button", { name: /^Green/ })).toBeTruthy();
  });

  it.each(["ar", "en"] as const)("brings the question back on which work rests, and he answers it anew (%s)", async (locale) => {
    const says = NAMES[locale];
    const board = everyKind(locale === "ar");
    const decisions = board.decisions!.map((d) => (d.id === "dec_test" ? { ...d, category: "scope" as const, selectedChoices: ["Not now"], manualAnswer: null } : d));
    const { view, press, answers } = await openHome({ ...board, decisions });
    await press(`${says.fold} (6)`);
    expect(view.getAllByRole("button", { name: new RegExp(`^${says.change}`) })).toHaveLength(1);
    await press(`${says.change}: Test it with people`);
    const card = view.getByRole("region", { name: says.card });
    expect(within(card).getByRole("heading").textContent).toBe("Test it now?");
    expect(document.activeElement).toBe(card);
    fireEvent.click(within(card).getByRole("button", { name: /^Green/ }));
    await settle();
    expect(answers()).toMatchObject([{ id: "dec_test", selectedChoices: ["Green"] }]);
  });

  it.each(["ar", "en"] as const)("opens the work he has put off with a press on its name, on the page of its project too (%s)", async (locale) => {
    const says = NAMES[locale];
    for (const project of [null, "p_shop"]) {
      const { view, press } = await openHome(everyKind(locale === "ar"));
      if (project) await press(/^Shop/);
      await press(new RegExp(`^${says.fold} \\(`));
      const list = view.getByRole("list", { name: new RegExp(`^${says.fold}`) });
      fireEvent.click(within(list).getByRole("button", { name: /^Test it with people/ }));
      await settle();
      expect(view.experimental_fixedTabOpenCalls.at(-1)).toMatchObject({ tabId: "agent-inspector", target: { taskId: "t_test" } });
      cleanup();
    }
  });

  it("brings one back at once and leads to its card, or says that it did not come", async () => {
    const bad = vi.spyOn(toast, "error");
    const reply = { fault: null as Error | null };
    const home = await openHome(everyKind(false), {
      remindMeLater: () => {
        if (reply.fault) throw reply.fault;
        return { snapshot: home.board({ postponed: [] }) };
      },
    });
    const { view, press, calls } = home;
    await press("Put off (6)");
    reply.fault = new Error("SqliteError: disk I/O error");
    await press(/^Bring it back now: Which name\?/);
    expect(bad).toHaveBeenLastCalledWith("It did not come back. Please try again.");
    expect(view.queryByRole("region", { name: "Needs you" })).toBeNull();

    reply.fault = null;
    await press(/^Bring it back now: Which name\?/);
    expect(calls("remindMeLater").at(-1)).toEqual({ key: "decision_dec_name", until: null });
    const card = view.getByRole("region", { name: "Needs you" });
    expect(within(card).getByRole("heading").textContent).toBe("Which name?");
    expect(document.activeElement).toBe(card);
  });

  it("starts work he had put off with one press, and asks once more before money, the public, keys, the law or the launch", async () => {
    const rest = { stage: "blocked", blockedKind: "owner_hold", blockedReason: ownerHoldReason("Wait", false) } as const;
    const home = await openHome(
      { tasks: [makeTask("t_news", "p_shop", "The newsletter", rest), makeTask("t_store", "p_shop", "Publish the app on Google Play", rest)] },
      {
        dispatchTask: ({ taskId }: { taskId: string }) => ({
          snapshot: home.board({ tasks: home.board({}).tasks.map((t) => (t.id === taskId ? { ...t, stage: "doing", blockedKind: "none" } : t)) }),
        }),
      },
    );
    const { view, press, calls } = home;
    await press("Put off (2)");
    await press("Start the work: The newsletter");
    expect(calls("dispatchTask")).toEqual([{ taskId: "t_news", force: true }]);

    const list = view.getByRole("list", { name: "Put off (1)" });
    /** A tap; `fireEvent.click` alone is one from the keyboard. */
    const tap = (name: string | RegExp) => fireEvent.click(within(list).getByRole("button", { name }), { detail: 1 });
    const pass = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
    await pass(SETTLE_MS + 50);
    tap(/^Start the work/);
    await settle();
    expect(calls("dispatchTask")).toHaveLength(1);
    expect(list.textContent).toContain(ownerGateReason("live_public_release", false));
    expect(document.activeElement?.textContent).toBe("Back");
    // The second tap of a double tap decides nothing.
    tap("Yes, start the work");
    await settle();
    expect(calls("dispatchTask")).toHaveLength(1);

    await press("Back");
    expect(document.activeElement).toBe(within(list).getByRole("button", { name: /^Start the work/ }));
    await press(/^Start the work/);
    await press("Yes, start the work");
    // The function that starts work asks as well, but not when the fold has asked him already.
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(calls("dispatchTask").at(-1)).toEqual({ taskId: "t_store", force: true });
    expect(view.queryByRole("button", { name: /^Put off/ })).toBeNull();
  });

  const chosen = [
    question("dec_font", { prompt: "Which font?", blocking: false, appliedChoice: "Blue", createdAt: 3 }),
    question("dec_size", { prompt: "Which size?", status: "answered", selectedChoices: ["Green"], answer: "Green", answeredAt: Date.now() - 1000 }),
    question("dec_tone", { prompt: "Which tone?", status: "answered", selectedChoices: [], manualAnswer: "Warm", answer: "Manual: Warm", answeredAt: Date.now() - 2000 }),
  ];

  it.each(["ar", "en"] as const)("says who chose what, and opens the card of the one he looks at (%s)", async (locale) => {
    const ar = locale === "ar";
    const says = NAMES[locale];
    const { view, press, answers } = await openHome({ locale, decisions: chosen });
    await press(says.decided);
    const list = view.getByRole("list", { name: says.decided });
    expect(lines(list).map((line) => [...line.querySelectorAll("button > span > span")].map((el) => el.textContent))).toEqual([
      ["Which size?", ar ? "اخترتَ: Green" : "You chose: Green"],
      ["Which tone?", ar ? "اخترتَ: Warm" : "You chose: Warm"],
      ["Which font?", ar ? "اختار الفريق: Blue" : "The team chose: Blue"],
    ]);
    await press(/Which font\?/);
    const card = within(view.getByRole("region", { name: says.card }));
    expect(card.getByRole("heading").textContent).toBe("Which font?");
    // The question stands there once.
    expect(within(list).getAllByText("Which font?")).toHaveLength(1);
    // So does who chose.
    expect(within(list).getAllByText(ar ? /^اختار الفريق:/ : /^The team chose:/)).toHaveLength(1);
    fireEvent.click(card.getByRole("button", { name: /^Green/ }));
    await settle();
    expect(answers()).toMatchObject([{ id: "dec_font", selectedChoices: ["Green"] }]);
  });

  it.each(["ar", "en"] as const)("tells what he bought or allowed also when nothing else can be changed, and offers no other answer to it (%s)", async (locale) => {
    const bought = question("dec_plan", { prompt: "Buy the plan?", status: "answered", selectedChoices: ["Green"], answer: "Green", ownerGate: "financial_spend", answeredAt: Date.now() - 1000 });
    const { view, press } = await openHome({ locale, decisions: [bought] });
    await press(NAMES[locale].decided);
    const list = view.getByRole("list", { name: NAMES[locale].decided });
    expect(list.textContent).toContain("Buy the plan?");
    expect(list.textContent).toContain("Green");
    await press(/Buy the plan\?/);
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(locale === "ar" ? ["إغلاق", "اكتب للمدير"] : ["Close", "Write to the manager"]);
  });

  it.each([
    ["ar", "مؤجل (1)", "سجّل الدخول إلى Codex"],
    ["en", "Put off (1)", "Sign in to Codex"],
  ] as const)("a sign-in comes to him as soon as it is needed, and keeps its name when he puts it off (%s)", async (locale, fold, name) => {
    const { view, press, live } = await openHome({ locale });
    expect(view.queryByRole("region", { name: locale === "ar" ? "يحتاجك" : "Needs you" })).toBeNull();
    const signIns = [{ id: "provider:codex", kind: "provider" as const, ref: "codex", name: "Codex", since: Date.now(), stopsAll: false, taskIds: [] }];
    // Nothing else on the board has changed.
    await live({ signIns });
    expect(view.getByRole("region", { name: locale === "ar" ? "يحتاجك" : "Needs you" })).toBeTruthy();
    await live({ postponed: [{ key: "sign_in_provider:codex", since: Date.now(), until: Date.now() + HOUR }] });
    await press(fold);
    expect(view.getByRole("list", { name: fold }).textContent!.replace(/[\u2068\u2069]/g, "")).toContain(name);
  });

  it("stands open in front of him again when he takes back that he changed one", async () => {
    const act = { key: "decision_dec_size", kind: "answer" as const, state: "held" as const, projectId: "p_shop", label: "Blue", error: null, createdAt: Date.now() };
    const home = await openHome({ decisions: chosen, heldActions: [act] }, { undoOwnerAction: () => ({ undone: true, snapshot: home.board({ heldActions: [] }) }) });
    const { view, press } = home;
    expect(view.getByRole("button", { name: "Decided recently" })).toBeTruthy();
    await press("Undo");
    const card = view.getByRole("region", { name: "A decision you can change" });
    expect(within(card).getByRole("heading").textContent).toBe("Which size?");
    expect(document.activeElement).toBe(card);
  });
});

describe("what is done at once is said in the strip at the foot, like an answer", () => {
  const strip = (view: Awaited<ReturnType<typeof openHome>>["view"]) => view.container.querySelector<HTMLElement>(".cc-held-row");
  const two = [question("dec_a", { prompt: "Which colour?" }), question("dec_b", { prompt: "Which name?", createdAt: 2 })];

  it.each([
    ["ar", "شيء آخر", "لاحقاً", "ذكّرني غداً صباحاً", "سنذكّرك غداً صباحاً", "تراجع", "1 من 2"],
    ["ar", "شيء آخر", "لاحقاً", "ذكّرني بعد ساعتين", "سنذكّرك بعد ساعتين", "تراجع", "1 من 2"],
    ["en", "Something else", "Later", "Remind me tomorrow morning", "We will remind you tomorrow morning", "Undo", "1 of 2"],
    ["en", "Something else", "Later", "Remind me in 2 hours", "We will remind you in 2 hours", "Undo", "1 of 2"],
  ] as const)("a reminder, and taken back the card stands at its place again (%s, %s %s %s)", async (locale, other, later, time, says, undo, place) => {
    const home = await openHome({ locale, decisions: two }, {
      remindMeLater: ({ key, until }: { key: string; until: number | null }) => ({
        snapshot: home.board({ postponed: until === null ? [] : [{ key, since: Date.now(), until }] }),
      }),
    } as Handlers);
    const { view, press, calls } = home;
    for (const name of [other, later, time]) await press(name);
    expect(view.getByRole("heading", { level: 2, name: "Which name?" })).toBeTruthy();
    expect(strip(view)!.textContent).toBe(says + undo);
    await press(undo);
    expect(calls("remindMeLater").at(-1)).toEqual({ key: "decision_dec_a", until: null });
    expect(strip(view)).toBeNull();
    const card = view.getByRole("region", { name: locale === "ar" ? "يحتاجك" : "Needs you" });
    expect(within(card).getByRole("heading", { level: 2 }).textContent).toBe("Which colour?");
    expect(within(card).getByRole("button", { name: new RegExp(place) })).toBeTruthy();
    expect(document.activeElement).toBe(card);
  });

  it.each([
    ["ar", "شيء آخر", "لم أفهم السؤال", "سيكتبه المدير بكلام أوضح"],
    ["en", "Something else", "I don't understand this", "The manager will write it in clearer words"],
  ] as const)("a question he does not understand (%s)", async (locale, other, unclear, says) => {
    const home = await openHome({ locale, decisions: two }, {
      explainDecision: () => ({ ok: true, snapshot: home.board({ decisions: [{ ...two[0]!, sentBackAt: Date.now() }, two[1]!] }) }),
    } as Handlers);
    await home.press(other);
    await home.press(unclear);
    // Its manager has it already, so nothing offers to take it back.
    expect(strip(home.view)!.textContent).toBe(says);
    expect(within(strip(home.view)!).queryByRole("button")).toBeNull();
  });

  it("says nothing there when it did not work", async () => {
    vi.spyOn(toast, "error");
    const home = await openHome({ decisions: two }, {
      remindMeLater: () => Promise.reject(new Error("lost")),
      explainDecision: () => ({ ok: false, snapshot: home.board({}) }),
    } as Handlers);
    for (const name of ["Something else", "Later", "Remind me in 2 hours", "I don't understand this"]) await home.press(name);
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(strip(home.view)).toBeNull();
  });
});

describe("the page at different times", () => {
  const WORDS = {
    ar: {
      welcome: "ماذا نبني؟", create: "مشروع جديد", hidden: "مشاريع مخفية أو محذوفة", noGoal: "كل المشاريع (2)", all: "كل المشاريع", box: "رسالة إلى المدير",
      calm: SENTENCE_OF_REST.ar, needs: "يحتاجك", projects: "مشاريعك", recent: "أُنجز مؤخراً", decided: "تقرّر مؤخراً",
      back: "رجوع إلى الرئيسية", stop: "إيقاف", place: "1 من 7", next: "التالي",
    },
    en: {
      welcome: "What shall we build?", create: "New project", hidden: "Hidden or deleted projects", noGoal: "All projects (2)", all: "All projects", box: "Message to the manager",
      calm: SENTENCE_OF_REST.en, needs: "Needs you", projects: "Your projects", recent: "Finished recently", decided: "Decided recently",
      back: "Back to the home page", stop: "Stop", place: "1 of 7", next: "Next",
    },
  };
  beforeEach(() => void (document.title = "Cloudroom"));
  const asked = (n: number) => Array.from({ length: n }, (_, i) => question(`dec_${i}`, { prompt: `Question ${i}?`, createdAt: i + 1 }));

  it.each(["ar", "en"] as const)("asks what to build where there is no project, and offers nothing that would be empty (%s)", async (locale) => {
    const says = WORDS[locale];
    const { view, press } = await openHome({ locale, projects: [] });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.welcome);
    for (const name of [says.needs, says.projects, says.recent]) expect(view.queryByRole("region", { name })).toBeNull();
    expect(view.queryByRole("textbox")).toBeNull();
    expect(view.queryByRole("button", { name: says.stop })).toBeNull();
    expect(document.title).toBe("Cloudroom");
    // No number that counts nothing, and no words about hidden projects while there is none.
    expect(view.queryByRole("button", { name: says.hidden })).toBeNull();
    await press(says.all);
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.all);
    await press(says.back);
    await press(says.create);
    expect(view.getByRole("dialog")).toBeTruthy();
  });

  it.each(["ar", "en"] as const)("asks the same beside projects that have neither a goal nor work, and leads to them (%s)", async (locale) => {
    const says = WORDS[locale];
    const { view, press, live } = await openHome({ locale, projects: [makeProject("p_1", "Folder one"), makeProject("p_2", "Folder two"), makeProject("p_3", "Hidden", { hidden: true })] });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.welcome);
    await press(says.noGoal);
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.all);
    expect(view.getByText("Folder two")).toBeTruthy();
    await press(says.back);
    // The first goal makes it a project like the others.
    await live({ projects: [makeProject("p_1", "Folder one", { ultimateGoal: "A shop" })] });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.calm);
    expect(within(view.getByRole("region", { name: says.projects })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("a project that asks him something stands among his projects before it has a goal", async () => {
    const asks = question("dec_what", { projectId: "p_1", prompt: "What is this project for?" });
    const { view, live } = await openHome({ projects: [makeProject("p_1", "Folder one"), makeProject("p_2", "Folder two")], decisions: [asks] });
    const rows = () => within(view.getByRole("region", { name: "Your projects" })).getAllByRole("listitem");
    expect(rows().map((row) => row.querySelector("bdi")!.textContent)).toEqual(["Folder one"]);
    expect(rows()[0]!.textContent).toContain("1 thing waits for you");
    // Put off, it is still his to answer.
    await live({ postponed: [{ key: "decision_dec_what", since: 1, until: Date.now() + 60 * 60_000 }] });
    expect(rows()).toHaveLength(1);
  });

  it.each(["ar", "en"] as const)("is calm when nothing is to do: the sentence, his projects and the box (%s)", async (locale) => {
    const says = WORDS[locale];
    const { view } = await openHome({ locale });
    expect(view.getByRole("heading", { level: 1 }).textContent).toBe(says.calm);
    expect(view.getAllByRole("heading").map((h) => h.textContent)).toEqual([says.calm, says.projects]);
    expect(view.getByRole("textbox", { name: says.box })).toBeTruthy();
    expect(view.getByRole("button", { name: says.create })).toBeTruthy();
    expect(document.title).toBe("Cloudroom");
  });

  it.each(["ar", "en"] as const)("shows what waits one at a time, before everything else, and says how much it is (%s)", async (locale) => {
    const says = WORDS[locale];
    const { view, press, live } = await openHome({ locale, decisions: asked(1), tasks: [makeTask("t_1", "p_shop", "The logo", { stage: "done" })] });
    const card = () => within(view.getByRole("region", { name: says.needs }));
    expect(view.getAllByRole("heading").map((h) => h.textContent)).toEqual([expect.any(String), "Question 0?", says.projects, says.recent]);
    expect(card().queryByRole("button", { name: says.next })).toBeNull();
    expect(document.title).toBe("(1) Executive Center");

    await live({ decisions: asked(7) });
    expect(card().getAllByRole("heading").map((h) => h.textContent)).toEqual(["Question 0?"]);
    expect(card().getByText("1/7")).toBeTruthy();
    expect(view.getByRole("region", { name: says.needs }).innerHTML).toContain(says.place);
    expect(document.title).toBe("(7) Executive Center");
    await press(/^Blue/);
    expect(card().getByRole("heading").textContent).toBe("Question 1?");
    expect(document.title).toBe("(6) Executive Center");
  });

  it("counts in the title of the window only what waits for him, and gives the title back", async () => {
    const { view, live } = await openHome({
      projects: [shop, makeProject("p_hidden", "Hidden", { ultimateGoal: "Hide", hidden: true })],
      tasks: [makeTask("t_1", "p_shop", "The page"), makeTask("t_2", "p_shop", "The logo", { stage: "done" }), makeTask("t_3", "p_shop", "The cart", { stage: "backlog" })],
      decisions: [question("dec_team", { blocking: false }), question("dec_hidden", { projectId: "p_hidden" }), question("dec_done", { status: "answered" })],
    });
    expect(view.getByRole("button", { name: WORDS.en.decided })).toBeTruthy();
    expect(document.title).toBe("Cloudroom");
    await live({ decisions: asked(2) });
    expect(document.title).toBe("(2) Executive Center");
    await live({ decisions: [] });
    expect(document.title).toBe("Cloudroom");
    await live({ decisions: asked(3) });
    expect(document.title).toBe("(3) Executive Center");
    view.lifecycle.unmount();
    expect(document.title).toBe("Cloudroom");
  });
});

describe("a notice", () => {
  const WORDS = {
    ar: { open: /^افتح:/, away: "أغلق هذا الإشعار", needs: "يحتاجك", settings: "الإعدادات", waits: "ينتظرك في \u2068Shop\u2069" },
    en: { open: /^Open:/, away: "Close this notice", needs: "Needs you", settings: "Settings", waits: "Waits for you in \u2068Shop\u2069" },
  };
  const blog = makeProject("p_blog", "Blog", { ultimateGoal: "Write" });
  /** Finished work that waits for his word. */
  const ready = (id: string, title: string) => makeTask(id, "p_shop", title, { stage: "review", reviewLane: "owner" });
  type Heard = { title: string; projectId?: string | null; projectName?: string; taskId?: string | null; kind?: string; reason?: string; createdAt?: number; key?: string };

  /** The part of the plugin that hears the server on every page of Cloudroom. */
  async function openBridge() {
    const app = await loadPluginApp(() => import("../app"));
    const bridge = renderSlot({ component: app.appOverlays[0]!.component }, {}, { pluginId: "executive-center", rpc: {} as never });
    const hear = (notice: Heard) =>
      act(async () => {
        await bridge.behavior.emitRealtime("owner-attention", { kind: "approval", projectId: null, projectName: "Shop", taskId: null, reason: "", ...notice });
      });
    return { bridge, hear };
  }

  async function openNotices(base: Partial<BoardSnapshot>) {
    holdTheWholeClock();
    const home = await openHome({ projects: [shop, blog], ...base });
    const { view } = home;
    const says = WORDS[base.locale === "ar" ? "ar" : "en"];
    return {
      ...home,
      ...(await openBridge()),
      says,
      bar: () => view.queryByRole("button", { name: says.open })?.closest('[role="status"]')?.textContent ?? null,
      heading: () => view.getByRole("heading", { level: 1 }).textContent,
      frame: () => view.getByRole("region", { name: says.needs }),
      card: () => within(view.getByRole("region", { name: says.needs })).getByRole("heading").textContent,
    };
  }

  it.each(["ar", "en"] as const)("names its matter as the card does, and leads from any other page to that card and to no other (%s)", async (locale) => {
    const { view, says, press, hear, bar, heading, frame, card } = await openNotices({
      locale,
      tasks: [ready("t_1", "The logo"), ready("t_2", "The cart"), ready("t_3", "The menu")],
    });
    expect(card()).toBe("The logo");
    await press(says.settings);
    expect(heading()).toBe(says.settings);
    await hear({ title: "Merge gate L3: t_2", projectId: "p_shop", taskId: "t_2", key: "review_t_2" });
    expect(bar()).toContain("The cart");
    expect(bar()).toContain(says.waits);
    expect(bar()).not.toContain("L3");
    await press(says.open);
    expect(card()).toBe("The cart");
    expect(document.activeElement === frame()).toBe(true);
    expect(bar()).toBeNull();
    expect(view.experimental_fixedTabOpenCalls).toEqual([]);

    await press(says.settings);
    await hear({ title: "Look at the menu", projectId: "p_shop", taskId: "t_3", key: "review_t_3" });
    await press(says.open);
    expect(card()).toBe("The menu");
  });

  it("leads from the page of a project to its card, not back to the row of that project", async () => {
    const { press, says, hear, frame, card } = await openNotices({ tasks: [ready("t_1", "The logo"), ready("t_2", "The cart")] });
    await press(/^Blog/);
    await hear({ title: "The cart", projectId: "p_shop", taskId: "t_2", key: "review_t_2" });
    await press(says.open);
    expect(card()).toBe("The cart");
    expect(document.activeElement === frame()).toBe(true);
  });

  it("does not cover the first page when its card is there, or comes a moment later", async () => {
    const { live, press, says, hear, bar, card } = await openNotices({ tasks: [ready("t_1", "The logo")] });
    await hear({ title: "The logo", projectId: "p_shop", taskId: "t_1", key: "review_t_1" });
    await later(5_000);
    expect(bar()).toBeNull();

    // The server tells of it first and sends the board with its card after that.
    await hear({ title: "The cart", projectId: "p_shop", taskId: "t_2", key: "review_t_2" });
    expect(bar()).toBeNull();
    await live({ tasks: [ready("t_1", "The logo"), ready("t_2", "The cart")] });
    await later(5_000);
    expect(bar()).toBeNull();
    expect(card()).toBe("The logo");
    // He has seen it there, so no other page tells him again.
    await press(says.settings);
    await later(5_000);
    expect(bar()).toBeNull();
  });

  it("leads to the question it is about when its project asks two", async () => {
    const { says, press, hear, bar, card } = await openNotices({
      decisions: [
        question("dec_blog", { projectId: "p_blog", prompt: "What is the blog about?", createdAt: 2 }),
        question("dec_name", { projectId: "p_blog", prompt: "What is its name? It stands at the top of every page.", createdAt: 3 }),
      ],
    });
    await press(says.settings);
    await hear({ title: "What is its name?", projectId: "p_blog", projectName: "Blog", key: "decision_dec_name" });
    expect(bar()).toContain("What is its name? It stands at the top of every page.");
    await press(says.open);
    expect(card()).toBe("What is its name? It stands at the top of every page.");

    // That question is settled by now. The other one of this project is not what the notice was about.
    await press(says.settings);
    await hear({ title: "In which language?", projectId: "p_blog", projectName: "Blog", key: "decision_dec_gone" });
    expect(bar()).toBeNull();
    await later(1_500);
    expect(bar()).toContain("In which language?");
    expect(bar()).not.toContain("Waits for you");
  });

  it("without a card leads to the work, the project or the settings", async () => {
    const { view, says, press, hear, heading } = await openNotices({ tasks: [makeTask("t_1", "p_shop", "The logo"), ready("t_2", "The cart")] });
    await hear({ title: "Another model does the logo", kind: "harness", projectId: "p_shop", taskId: "t_1" });
    await later(1_500);
    await press(says.open);
    expect(view.experimental_fixedTabOpenCalls).toMatchObject([{ tabId: "agent-inspector", target: { taskId: "t_1", seatId: null } }]);

    await hear({ title: "80% of today's budget", kind: "escalation", projectId: "p_blog", projectName: "Blog" });
    await press(says.open);
    expect(heading()).toBe("Blog");

    await hear({ title: "No model can run now", kind: "harness" });
    await press(says.open);
    expect(heading()).toBe(says.settings);
    expect(view.experimental_fixedTabOpenCalls).toHaveLength(1);
  });

  it("takes neither his place nor his words, and leaves when he sends it away", async () => {
    const { says, press, box, hear, bar, card } = await openNotices({ tasks: [ready("t_1", "The logo"), ready("t_2", "The cart")] });
    box().focus();
    write(box(), "Start with the shop");
    await hear({ title: "80% of today's budget", kind: "escalation", projectId: "p_blog", projectName: "Blog", reason: "Work goes on." });
    expect(bar()).toContain("\u2068Blog\u2069: Work goes on.");
    expect(document.activeElement === box()).toBe(true);
    await press(says.away);
    expect(bar()).toBeNull();
    expect(card()).toBe("The logo");
    expect(box().value).toBe("Start with the shop");
  });

  it.each(["ar", "en"] as const)("in another part of Cloudroom it opens the board at its card (%s)", async (locale) => {
    holdTheWholeClock();
    const tasks = [ready("t_1", "The logo"), ready("t_2", "The cart")];
    applySnapshot(boardFeed({ projects: [shop, blog], tasks, locale })(), { source: "rpc" });
    const shown = vi.spyOn(toast, "warning");
    const { bridge, hear } = await openBridge();
    await hear({ title: "Merge gate L3: t_2", projectId: "p_shop", taskId: "t_2", key: "review_t_2" });
    await later(1_500);
    expect(shown).toHaveBeenCalledTimes(1);
    const [title, more] = shown.mock.calls[0]! as [string, { description: string; action: { label: string; onClick: () => void } }];
    expect([title, more.description, more.action.label]).toEqual(["The cart", WORDS[locale].waits, locale === "ar" ? "افتحه" : "Open it"]);
    act(() => more.action.onClick());
    expect(bridge.navigateCalls).toMatchObject([{ method: "toPluginPanel", path: "executive-center" }]);

    const { view } = await openHome({ projects: [shop, blog], tasks, locale });
    expect(within(view.getByRole("region", { name: WORDS[locale].needs })).getByRole("heading").textContent).toBe("The cart");
  });
});

/** The page on the real server. Ending an agent takes as long as the test wants, as it does on his computer. */
async function openRealHome(names: readonly string[]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-home-"));
  leftOvers.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const chats = new Map<string, { projectId: string; atWork: boolean }>();
  const cloudroom = { ending: null as Promise<void> | null, ended: [] as string[], heard: [] as string[] };
  const thread = (id: string) => {
    const chat = chats.get(id);
    return makeThreadResponse({ id, projectId: chat?.projectId ?? "proj_0", environmentId: `env_${id}`, status: chat?.atWork ? "active" : "idle" } as never);
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [] },
      projects: {
        list: async () => names.map((name, i) => ({ id: `proj_${i}`, name, kind: "standard", gitRemoteUrl: null, createdAt: i + 1, updatedAt: i + 1 })),
        update: async () => ({}),
      },
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      threads: {
        spawn: async ({ projectId, pluginMetadata }: { projectId: string; pluginMetadata?: { boardRole?: string } }) => {
          const id = `thr_${chats.size + 1}`;
          chats.set(id, { projectId, atWork: pluginMetadata?.boardRole === "worker" });
          return thread(id);
        },
        get: async ({ threadId }: { threadId: string }) => thread(threadId),
        stop: async ({ threadId }: { threadId: string }) => {
          cloudroom.ended.push(threadId);
          await cloudroom.ending;
          chats.get(threadId)!.atWork = false;
          return { ok: true };
        },
        send: async ({ input }: { input: { text?: string }[] }) => {
          cloudroom.heard.push(input[0]?.text ?? "");
          return { ok: true };
        },
        update: async ({ threadId }: { threadId: string }) => thread(threadId),
        archive: async () => ({ ok: true }),
        output: async () => ({ output: "" }),
        experimental_findByRequestId: async () => ({ state: "none", threadId: null, thread: null }),
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
      },
    } as never,
  });
  await plugin(bb);
  leftOvers.push(() => harness.lifecycle.dispose());
  const rpc = harness.behavior.callRpc;
  const db = new ExecutiveCenterDb(bb.storage.database());
  const load = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
  await load();
  await rpc("setLocale", { locale: "en" });
  const id = (name: string) => `proj_${names.indexOf(name)}`;
  /** Starts an agent on a task of the project. */
  const putToWork = async (name: string, title = `Work on ${name}`) => {
    await rpc("setProjectAutonomy", { projectId: id(name), autonomyMode: "full_autonomous", maxConcurrentSwarms: 1 });
    await letCount(bb);
    await actsOn(bb, db).createTask({ projectId: id(name), title, ownerKind: "agent", useSwarm: false });
    await waitFor(async () => expect((await load()).tasks.find((t) => t.title === title)?.stage).toBe("doing"));
  };
  const app = await loadPluginApp(() => import("../app"));
  let view: ReturnType<typeof renderSlot>;
  /** The part of the plugin that Cloudroom shows on every page. It hears what the server says. */
  let bridge: ReturnType<typeof renderSlot>;
  return {
    bb, harness, rpc, db, id, cloudroom, putToWork, load,
    project: (name: string) => db.getProject(id(name))!,
    task: (title: string) => db.getSnapshot().tasks.find((t) => t.title === title)!,
    atWork: () => [...chats.values()].filter((c) => c.atWork).map((c) => names[Number(c.projectId.slice(5))]),
    open: async () => {
      applySnapshot(await load(), { source: "rpc" });
      const client = new Proxy({} as Handlers, { get: (_none, method: string) => (input: unknown) => rpc(method, input) });
      bridge = renderSlot({ component: app.appOverlays[0]!.component }, {}, { pluginId: "executive-center", rpc: client as never });
      view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, { pluginId: "executive-center", rpc: client as never });
      await settle();
    },
    press: async (name: string) => {
      fireEvent.click(view.getByRole("button", { name }));
      await settle();
    },
    sentence: () => view.getByRole("heading", { level: 1 }).textContent,
    text: () => view.container.textContent,
    /** The page hears from the server that something changed, as in Cloudroom, and says so by itself. */
    shows: async (sentence: string) => {
      let heard = 0;
      await waitFor(async () => {
        const news = harness.inspection.realtimeSignals.slice(heard);
        // Counted first: more can come while these are passed on.
        heard += news.length;
        for (const { channel, payload } of news) await bridge.behavior.emitRealtime(channel, payload as never);
        expect(view.getByRole("heading", { level: 1 }).textContent).toBe(sentence);
      });
    },
  };
}

describe("the stop and the resume on the real server", () => {
  it("stops what he sees, and goes on without the project he had paused himself and the one he has hidden", async () => {
    const home = await openRealHome(["Alpha", "Beta", "Gamma", "Delta"]);
    for (const name of ["Alpha", "Beta", "Gamma", "Delta"]) await home.putToWork(name);
    await home.rpc("pauseOrResumeProject", { projectId: home.id("Gamma"), paused: true, stopActive: true });
    await home.rpc("manageCloudroomProject", { projectId: home.id("Delta"), hidden: true });
    await waitFor(() => expect(home.atWork()).toEqual(["Alpha", "Beta"]));
    const before = [home.project("Gamma"), home.project("Delta")];
    expect(before).toMatchObject([{ pauseReason: "owner" }, { pauseReason: "hidden", hidden: true }]);
    await home.rpc("ensureGmThread", {});
    await home.open();
    expect(home.sentence()).toBe("Nothing waits for you. 2 projects are running.");

    await home.press("Stop");
    await home.press("Yes, stop all");
    await home.shows("Nothing waits for you. Work is stopped.");
    expect(home.atWork()).toEqual([]);
    for (const name of ["Alpha", "Beta"]) expect(home.project(name)).toMatchObject({ pausedByOwner: true, pauseReason: "all" });

    await home.press("Resume");
    await home.shows("Nothing waits for you. 2 projects are running.");
    expect(home.atWork().sort()).toEqual(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) expect(home.project(name).pausedByOwner).toBe(false);
    expect([home.project("Gamma"), home.project("Delta")]).toEqual(before);
    // The manager hears it once each time, and which project it is not about.
    const heard = home.cloudroom.heard.filter((text) => /Action: (pause|resume)_project/.test(text));
    expect(heard).toEqual([expect.stringContaining("Action: pause_project"), expect.stringMatching(/Action: resume_project[^]*Still paused: Gamma$/m)]);
  });

  it("answers at once although an agent takes long to end, and a second press does not end it twice", async () => {
    const home = await openRealHome(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) await home.putToWork(name);
    await home.open();
    let end = () => {};
    home.cloudroom.ending = new Promise((done) => (end = done));
    await home.press("Stop");
    await home.press("Yes, stop all");
    expect(home.sentence()).toBe("Nothing waits for you. Work is stopping, 2 projects are left.");
    expect(home.atWork()).toEqual(["Alpha", "Beta"]);
    await waitFor(() => expect(home.cloudroom.ended).toHaveLength(2));

    // The same press in another window, which had not heard of the first one.
    const told = home.db.listOwnerDirectives().length;
    await home.rpc("pauseOrResumeProject", { projectId: null, paused: true, stopActive: true });
    await settle();
    expect(home.cloudroom.ended).toHaveLength(2);
    expect(home.db.listOwnerDirectives()).toHaveLength(told);

    end();
    await waitFor(() => expect(home.atWork()).toEqual([]));
    await waitFor(() => expect(home.task("Work on Beta")).toMatchObject({ stage: "backlog", activeThreadId: null, startWait: { code: "paused" } }));
    await home.shows("Nothing waits for you. Work is stopped.");
    expect(home.cloudroom.ended).toHaveLength(2);
  });

  it("starts the work again that he resumes while its agent is still ending", async () => {
    const home = await openRealHome(["Alpha"]);
    await home.putToWork("Alpha");
    await home.open();
    let end = () => {};
    home.cloudroom.ending = new Promise((done) => (end = done));
    await home.press("Stop");
    await home.press("Yes, stop all");
    await home.press("Resume");
    expect(home.sentence()).toBe("Nothing waits for you. 1 project is running.");
    end();
    home.cloudroom.ending = null;
    const first = home.cloudroom.ended[0]!;
    await waitFor(() => expect(home.task("Work on Alpha")).toMatchObject({ stage: "doing", activeThreadId: expect.not.stringMatching(first) }));
    expect(home.atWork()).toEqual(["Alpha"]);
  });

  it("a second resume leaves the project alone that he had paused himself", async () => {
    const home = await openRealHome(["Alpha", "Gamma"]);
    for (const name of ["Alpha", "Gamma"]) await home.putToWork(name);
    await home.rpc("pauseOrResumeProject", { projectId: home.id("Gamma"), paused: true, stopActive: true });
    await home.open();
    await home.press("Stop");
    await home.press("Yes, stop all");
    await home.shows("Nothing waits for you. Work is stopped.");
    // Another window was faster, and this one has not heard of it.
    await home.rpc("pauseOrResumeProject", { projectId: null, paused: false, stopActive: false });
    expect(home.sentence()).toBe("Nothing waits for you. Work is stopped.");
    await home.press("Resume");
    await home.shows("Nothing waits for you. 1 project is running.");
    expect(home.project("Alpha").pausedByOwner).toBe(false);
    expect(home.project("Gamma")).toMatchObject({ pausedByOwner: true, pauseReason: "owner" });
  });

  it("resumes all of them when he had paused each one by itself, also next to a project without a goal", async () => {
    const home = await openRealHome(["Alpha", "Beta", "Idea"]);
    for (const name of ["Alpha", "Beta"]) {
      await home.putToWork(name);
      await home.rpc("pauseOrResumeProject", { projectId: home.id(name), paused: true, stopActive: true });
    }
    await home.open();
    await home.shows("Nothing waits for you. Work is stopped.");
    await home.press("Resume");
    await waitFor(() => expect(home.atWork().sort()).toEqual(["Alpha", "Beta"]));
    expect(home.text()).not.toContain("Still stopped");
  });

  /** A project whose daily limit is reached: it is paused until tomorrow, and not by him. */
  async function useUpBudget(home: Awaited<ReturnType<typeof openRealHome>>, name: string) {
    home.db.updateProjectProfile({ projectId: home.id(name), budgetPolicy: { dailyTokenLimit: 1000, hardPauseOnCap: true } });
    await recordThreadUsageAndCheckBudget(home.bb, home.db, { projectId: home.id(name), threadId: `thr_used_${name}`, totalTokens: 2000 });
    expect(home.project(name)).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    await waitFor(() => expect(home.atWork()).not.toContain(name));
  }

  it("stops a project that waits for tomorrow's budget too, so nothing starts until he resumes", async () => {
    const home = await openRealHome(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) await home.putToWork(name);
    await useUpBudget(home, "Beta");
    await home.open();
    await home.press("Stop");
    await home.press("Yes, stop all");
    await waitFor(() => expect(home.atWork()).toEqual([]));

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000);
    await home.harness.behavior.runSchedule("executive-center-watchdog");
    await settle();
    expect(home.project("Beta").pausedByOwner).toBe(true);
    expect(home.atWork()).toEqual([]);
    await home.press("Resume");
    await waitFor(() => expect(home.atWork().sort()).toEqual(["Alpha", "Beta"]));
  });

  it("keeps his daily limit when he resumes everything on the same day", async () => {
    const home = await openRealHome(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) await home.putToWork(name);
    await useUpBudget(home, "Beta");
    await home.open();
    await home.press("Stop");
    await home.press("Yes, stop all");
    await home.press("Resume");
    await waitFor(() => expect(home.atWork()).toEqual(["Alpha"]));
    expect(home.project("Beta")).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    expect(home.text()).toContain("Still stopped: \u2068Beta\u2069 (Paused until tomorrow: today's budget is used up).");
    // Its manager is not left with "the owner paused this" for tomorrow, and does not read that it runs either.
    expect(home.db.listOwnerDirectives({ projectId: home.id("Beta") })[0]).toMatchObject({
      actionKind: "resume_project",
      summary: "Owner resumed project; it waits for tomorrow's budget",
    });
  });

  it("goes on in spite of the daily limit when that is all that holds his only project", async () => {
    const home = await openRealHome(["Beta"]);
    await home.putToWork("Beta");
    await useUpBudget(home, "Beta");
    await home.open();
    await home.shows("Nothing waits for you. Work is stopped until tomorrow: today's budget is used up.");
    // Money is spent only after he has read that it is more than he had allowed.
    await home.press("Resume");
    expect(home.project("Beta").pausedByOwner).toBe(true);
    await home.press("Yes, go on today");
    await waitFor(() => expect(home.atWork()).toEqual(["Beta"]));
  });

  it("leaves a project paused that its manager had paused", async () => {
    const home = await openRealHome(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) await home.putToWork(name);
    home.db.updateProjectProfile({ projectId: home.id("Beta"), status: "paused" });
    await home.open();
    await home.press("Stop");
    await home.press("Yes, stop all");
    await waitFor(() => expect(home.atWork()).toEqual([]));
    await home.press("Resume");
    await waitFor(() => expect(home.atWork()).toEqual(["Alpha"]));
    expect(home.project("Beta")).toMatchObject({ status: "paused", pausedByOwner: false });
  });

  it("writes down an agent that could not be ended, and ends the others all the same", async () => {
    const home = await openRealHome(["Alpha", "Beta"]);
    for (const name of ["Alpha", "Beta"]) await home.putToWork(name);
    await home.open();
    home.bb.storage.database().exec(
      `CREATE TRIGGER broken BEFORE UPDATE ON tasks WHEN OLD.title = 'Work on Alpha' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    );
    let end = () => {};
    home.cloudroom.ending = new Promise((done) => (end = done));
    await home.press("Stop");
    await home.press("Yes, stop all");
    expect(home.sentence()).toBe("Nothing waits for you. Work is stopping, 2 projects are left.");
    // He resumes meanwhile, and the other project goes on all the same.
    await home.press("Resume");
    end();
    const log = () => home.harness.inspection.logEntries.map((entry) => entry.message).filter((line) => line.startsWith("Not finished after"));
    await waitFor(() => expect(log()).toEqual(["Not finished after a pause of all projects: disk I/O error"]));
    const [, ended] = home.cloudroom.ended;
    expect(home.task("Work on Beta")).toMatchObject({ stage: "doing", activeThreadId: expect.not.stringMatching(ended!) });
  });
});
