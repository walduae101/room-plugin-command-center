// @vitest-environment jsdom
/**
 * The seams of the first page, looked at from the owner's side. Every case says how it should be and fails today:
 * `it.fails` turns red as soon as the defect is gone, then the case becomes an ordinary one.
 */
import { useMemo } from "react";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { HeldAction } from "../src/shared/held-action";
import { questionsNow } from "../src/app/chat-suggestions";
import { findOwnerGate } from "../src/shared/owner-gates";
import { ownerQueue } from "../src/shared/owner-queue";
import {
  emptyBoardSnapshot,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type PendingInteractionSummary,
} from "../src/shared/ui-model";
import { makeProject, makeTask } from "./shell-fixture";

const NOW = Date.now();
let boardTime = NOW;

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
    recommendedChoices: [],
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

const obstacle = (patch: Partial<EscalationItem> = {}): EscalationItem => ({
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
});

const agentAsks = (questions: Array<{ id: string; prompt: string; options: Array<{ id: string; label: string }> }>): PendingInteractionSummary =>
  ({
    id: "int_1",
    threadId: "thr_w1",
    taskId: "t_1",
    projectId: "p_nova",
    taskTitle: "Set up the site",
    category: "user_question",
    pluginId: null,
    rendererId: null,
    title: "Question",
    detail: "",
    availableDecisions: [],
    createdAt: NOW,
    expiresAt: null,
    questions: questions.map((q) => ({ ...q, multiSelect: false, allowFreeText: true })),
  }) as never;

const heldAct = (key: string, patch: Partial<HeldAction> = {}): HeldAction => ({
  key,
  kind: "answer",
  state: "held",
  projectId: "p_nova",
  label: "",
  error: null,
  createdAt: Date.now(),
  ...patch,
});

type Handlers = Record<string, (input: never) => unknown>;
const pass = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** The whole page as Cloudroom loads it. Every call is a page that was opened anew; the device keeps its storage. */
async function openPage(snapshot: BoardSnapshot, { rpc = {} }: { rpc?: Handlers } = {}) {
  vi.resetModules();
  installTestPluginRuntime();
  const store = await import("../src/app/store");
  const module = await import("../app");
  const app = await loadPluginApp(async () => module);
  let now = snapshot;
  store.applySnapshot(snapshot, { source: "rpc" });
  store.setActiveTab("focus");
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
    rpc: {
      getBoardSnapshot: () => ({ snapshot: now }),
      getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
      ...rpc,
    } as never,
    experimental_openFixedTab: () => true,
  });
  await pass(900);
  return {
    store,
    view,
    show: async (next: BoardSnapshot) => {
      now = next;
      act(() => store.applySnapshot(next, { source: "rpc" }));
      await pass(900);
    },
    card: () => view.container.querySelector<HTMLElement>(".cc-owner-card")!,
    heading: () => view.container.querySelector(".cc-owner-card-title")?.textContent,
    box: () => view.container.querySelector<HTMLTextAreaElement>(".cc-ask textarea")!,
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
    button: (name: RegExp | string) => view.getByRole("button", { name }),
    press: async (name: RegExp | string) => {
      // The ways that are folded away count too.
      fireEvent.click(view.getByRole("button", { name, hidden: true }), { detail: 1 });
      await pass(900);
    },
  };
}

/** What the browser keeps. Node has a `localStorage` of its own that keeps nothing. */
beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
vi.setConfig({ testTimeout: 60_000 });

describe("money, publishing, keys, law and launch after one press", () => {
  const nova = { projects: [makeProject("p_nova", "Nova", { ultimateGoal: "A shop", gmThreadId: "thr_nova" })] };
  const approvesAtOnce = async (title: string) => {
    const task = makeTask("t_1", "p_nova", title, { stage: "review", reviewLane: "owner", criticVerdict: "pass" } as never);
    const evidence = [{ id: "ev_1", taskId: "t_1", summary: "Everything is prepared.", caveats: [], createdAt: NOW, tests: [], images: [] }] as never;
    const page = await openPage(board({ ...nova, tasks: [task], evidence }), {
      rpc: { holdOwnerAction: () => ({ outcome: "held", snapshot: board({ ...nova, tasks: [task], evidence, heldActions: [heldAct("review_t_1", { kind: "approve" })] }) }) },
    });
    await page.press("Open the result");
    await page.press(/^Approve the work/);
    const sent = page.calls("holdOwnerAction").length > 0;
    expect(page.view.queryByRole("group", { name: "Confirm" }) === null, title).toBe(sent);
    cleanup();
    return sent;
  };
  it("the approval of work that launches the product, pays or writes to all customers", async () => {
    const sent: string[] = [];
    for (const title of ["Launch the website", "إطلاق الموقع", "Send the newsletter to all customers", "Pay the invoice of the server"]) {
      if (await approvesAtOnce(title)) sent.push(title);
    }
    expect(sent).toEqual([]);
  });

  const answersAtOnce = async (prompt: string, choice: string, patch: Partial<DecisionCard> = {}) => {
    const card = question("dec_a", prompt, { choices: [choice, "Not now"], ...patch });
    const page = await openPage(board({ decisions: [card] }), {
      rpc: { holdOwnerAction: () => ({ outcome: "held", snapshot: board({ decisions: [card], heldActions: [heldAct("decision_dec_a")] }) }) },
    });
    fireEvent.click([...page.view.getByRole("group", { name: "Options" }).querySelectorAll("button")].find((b) => b.textContent!.includes(choice))!, { detail: 1 });
    await pass(400);
    const sent = page.calls("holdOwnerAction").length > 0;
    cleanup();
    return sent;
  };
  it("an answer that spends money in everyday words", async () => {
    const sent: string[] = [];
    for (const [prompt, choice] of [
      ["كيف نكمل العمل على الإعلان؟", "نعم، اصرف 50 درهماً"],
      ["How do we go on with the leaflets?", "Order 200 printed copies for 90 USD"],
      ["أي خطة نأخذ؟", "خذوا الخطة التي بـ 20 دولاراً"],
    ] as const) {
      if (await answersAtOnce(prompt, choice)) sent.push(choice);
    }
    expect(sent).toEqual([]);
  });
  it("an answer to a question that was read as harmless, when the answer itself launches", async () => {
    const sent: string[] = [];
    for (const [prompt, choice] of [
      ["ما الخطوة التالية للنسخة الجديدة؟", "أطلقه اليوم"],
      ["What do we do with the finished text?", "Send it to all customers"],
    ] as const) {
      if (await answersAtOnce(prompt, choice, { ownerGate: "none" } as never)) sent.push(choice);
    }
    expect(sent).toEqual([]);
  });
  it("a yes to a question that an AI has read wrongly as none of the five matters", async () => {
    const [prompt, choice] = ["Shall we publish the app on Google Play today?", "Yes"] as const;
    expect(findOwnerGate(prompt)).not.toBe("none");
    expect(await answersAtOnce(prompt, choice, { ownerGate: "none" } as never)).toBe(false);
  });
  it("an ordinary answer, or one that puts such a matter off, is asked only once", async () => {
    const twice: string[] = [];
    for (const [prompt, choice, patch] of [
      ["Which color do the buttons get?", "I tried it on my phone, blue looks better", {}],
      ["هل ننشر التطبيق على Google Play هذا الأسبوع؟", "إرجاء النشر إلى الأسبوع القادم", { ownerGate: "live_public_release" }],
      ["Shall we publish the app on Google Play this week?", "Postpone it until next week", { ownerGate: "live_public_release" }],
    ] as const) {
      if (!(await answersAtOnce(prompt, choice, patch as never))) twice.push(choice);
    }
    expect(twice).toEqual([]);
  });
  it("work about money, the public, keys or the law starts only after a second question, whichever button starts it", async () => {
    const publish = makeTask("t_1", "p_nova", "A3.1 · Publish the app on Google Play", { ownerTitle: "Last step", stage: "blocked", ownerKind: "agent", blockedReason: "Waits" } as never);
    const paint = makeTask("t_2", "p_nova", "Paint the button", { stage: "blocked", ownerKind: "agent", blockedReason: "Waits" } as never);
    const now = board({ ...nova, tasks: [publish, paint] });
    const page = await openPage(now);
    const { startTask } = await import("../src/app/StartWait");
    const sent: unknown[] = [];
    const rpc = { call: async (_: string, input: unknown) => (sent.push(input), { snapshot: now }) } as never;
    const start = async (id: string, opts?: { force?: boolean; asked?: boolean }) => {
      let ended = false;
      await act(async () => void startTask(rpc, id, false, opts).then(() => (ended = true)));
      return () => ended;
    };
    // Work of the team only begins.
    await start("t_2");
    expect(sent).toEqual([{ taskId: "t_2", force: true }]);

    let ended = await start("t_1", { force: false });
    const asks = page.view.getByRole("alertdialog", { name: "Start this work?" });
    // A harmless name does not hide what is published.
    expect(asks.textContent).toContain("Last step");
    expect(asks.textContent).toContain("Publish the app on Google Play");
    expect(asks.textContent).not.toContain("A3.1");
    expect(document.activeElement).toBe(within(asks).getByRole("button", { name: "Back" }));
    expect(ended()).toBe(false);
    // The second tap of a finger decides nothing.
    await page.press("Yes, start the work");
    expect(sent).toHaveLength(1);
    await pass(900);
    await page.press("Back");
    expect(ended()).toBe(true);
    expect(page.view.queryByRole("alertdialog")).toBeNull();
    expect(sent).toHaveLength(1);

    ended = await start("t_1", { force: false });
    await pass(900);
    await page.press("Yes, start the work");
    expect(ended()).toBe(true);
    expect(sent.slice(1)).toEqual([{ taskId: "t_1", force: false }]);
    // A card that has asked him itself does not ask again.
    await start("t_1", { asked: true });
    expect(sent.slice(2)).toEqual([{ taskId: "t_1", force: true }]);
  });
  it("the second question about work with a harmless name says what is paid or published", async () => {
    const task = makeTask("t_1", "p_nova", "Pay the invoice of the server, 99 USD", { ownerTitle: "Small fix", stage: "review", reviewLane: "owner", criticVerdict: "pass" } as never);
    const evidence = [{ id: "ev_1", taskId: "t_1", summary: "Everything is prepared.", caveats: [], createdAt: NOW, tests: [], images: [] }] as never;
    const page = await openPage(board({ ...nova, tasks: [task], evidence }));
    await page.press("Open the result");
    await page.press(/^Approve the work/);
    const asks = page.view.getByRole("group", { name: "Confirm" }).textContent;
    expect(asks).toMatch(/99 USD|invoice/);
  });
  it("«Allow once» for a command that publishes", async () => {
    const wants = { ...agentAsks([]), category: "provider_approval", title: "Run a command", detail: "npm publish --access public", ownerGate: "live_public_release", availableDecisions: ["allow_once", "allow_for_session", "deny"] } as never;
    const page = await openPage(board({ ...nova, tasks: [makeTask("t_1", "p_nova", "Release")], pendingInteractions: [wants] }), {
      rpc: { respondPendingInteraction: () => ({ ok: true, snapshot: board(nova) }) },
    });
    await page.press("Allow once");
    expect(page.calls("respondPendingInteraction")).toEqual([]);
  });
});

describe("the quick search says the same as the first page", () => {
  const openSearch = async (page: Awaited<ReturnType<typeof openPage>>) => {
    await act(async () => void fireEvent.keyDown(document.body, { key: "k", ctrlKey: true }));
    return page.view.findByRole("dialog");
  };
  it("a matter he has just answered, or put off until tomorrow, does not wait for him there", async () => {
    const answered = question("dec_a", "Which color?");
    const putOff = question("dec_b", "Which name?");
    const snapshot = board({
      decisions: [answered, putOff],
      heldActions: [heldAct("decision_dec_a")],
      postponed: [{ key: "decision_dec_b", since: NOW, until: Date.now() + 86_400_000 }],
    });
    expect(ownerQueue(snapshot).waiting).toEqual([]);
    const page = await openPage(snapshot);
    const dialog = await openSearch(page);
    expect(dialog.textContent).toContain("Nova");
    expect(dialog.textContent).not.toMatch(/Needs you|Which color|Which name/);
  });
  it("a question found there opens the question", async () => {
    const page = await openPage(board({ decisions: [question("dec_a", "Which color?"), question("dec_b", "Which name?")] }));
    const dialog = await openSearch(page);
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "Which name" } });
    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Enter" });
    await pass(800);
    expect(page.heading()).toContain("Which name?");
  });
  it("work that waits for his approval is found among what needs him", async () => {
    const task = makeTask("t_1", "p_nova", "Draw the logo", { stage: "review", reviewLane: "owner", criticVerdict: "pass" } as never);
    const snapshot = board({ tasks: [task] });
    expect(ownerQueue(snapshot).waiting).toHaveLength(1);
    const page = await openPage(snapshot);
    const dialog = await openSearch(page);
    expect(within(within(dialog).getByRole("group", { name: "Needs you" })).getByRole("option").textContent).toContain("Draw the logo");
  });
  it("settings, results and the name of a project in the other alphabet are found with everyday words", async () => {
    const done = makeTask("t_1", "p_nova", "Draw the logo", { stage: "done", finishedAt: NOW } as never);
    // The team writes his words in its work too.
    const other = makeTask("t_2", "p_nova", "The sound of the game, الصوت");
    const page = await openPage(board({ tasks: [done, other], projects: [makeProject("p_nova", "Meridian", { ultimateGoal: "A shop" })] }));
    for (const [words, first] of [
      // The words around the one he looks for hide nothing.
      ["my phone is too loud, sound", "Sounds"],
      ["sound", "Sounds"],
      ["الصوت", "Sounds"],
      ["slow computer", "Share of your computer"],
      ["ميزانية", "The settings of each project"],
      ["ميزانية Meridian", "Settings of Meridian"],
      ["logo", "Draw the logo"],
      ["مريديان", "Meridian"],
    ] as const) {
      const dialog = await openSearch(page);
      fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: words } });
      const found = within(dialog).queryAllByRole("option").map((row) => row.textContent);
      expect(found[0], words).toContain(first);
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    }
    const dialog = await openSearch(page);
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "sound" } });
    fireEvent.click(within(dialog).getAllByRole("option")[0]!);
    await pass(800);
    // The settings open at that setting, with the focus on it.
    expect(document.activeElement).toBe(page.view.getByRole("button", { name: /^Sounds/, expanded: true }));
    page.view.getByRole("switch", { name: "Sounds of this board" });
  });
});

describe("the quick search understands how he speaks", () => {
  /** What stands first for these words, and what the board does when he presses Enter. */
  async function lookFor(page: Awaited<ReturnType<typeof openPage>>, words: string, enter = false) {
    await act(async () => void fireEvent.keyDown(document.body, { key: "k", ctrlKey: true }));
    const dialog = await page.view.findByRole("dialog");
    const field = within(dialog).getByRole("combobox");
    fireEvent.change(field, { target: { value: words } });
    const rows = within(dialog).queryAllByRole("option");
    const found = rows.map((row) => row.querySelector(".cc-found-title")!.textContent!);
    expect(rows[0]?.getAttribute("aria-selected") ?? "true").toBe("true");
    if (enter) fireEvent.keyDown(field, { key: "Enter" });
    else fireEvent.click(within(dialog).getAllByRole("button")[0]!);
    await pass(enter ? 800 : 20);
    return found;
  }
  const busy = (locale: "ar" | "en") =>
    board({
      locale,
      projects: [makeProject("p_nova", "Meridian", { ultimateGoal: "لعبة مع دليل كامل. A game with a midnight mode" }), makeProject("p_sable", "Sable", { ultimateGoal: "A lamp" })],
      tasks: [
        makeTask("t_1", "p_nova", "اكتمل رسم الشعار", { stage: "done", finishedAt: NOW } as never),
        makeTask("t_2", "p_nova", "تحليل الصفحة", { stage: "done", finishedAt: NOW } as never),
      ],
    });

  it("a whole word comes before the beginning of one, and that before the middle of one, with its group", async () => {
    const page = await openPage(busy("ar"));
    for (const words of ["ليل", "الليل", "ليلة"]) expect((await lookFor(page, words))[0], words).toBe("الليل");
    // The goal with «دليل» and the work with «تحليل» are still found, only later.
    const found = await lookFor(page, "ليل");
    expect(found.indexOf("Meridian")).toBeGreaterThan(0);
    expect(found.indexOf("تحليل الصفحة")).toBeGreaterThan(found.indexOf("Meridian"));
    // A name he types to its end still leads to the project.
    expect((await lookFor(page, "Meridian"))[0]).toBe("Meridian");
    expect((await lookFor(page, ""))[0]).toBe("Meridian");
  });

  it("everyday words, also when he speaks of himself, lead to the place", async () => {
    const page = await openPage(busy("ar"));
    for (const [words, first] of [
      ["يسألني", "متى يسألك الفريق"],
      ["متى يسألني", "متى يسألك الفريق"],
      ["اكتم", "ساعات الهدوء"],
      ["اكتم الصوت", "الأصوات"],
      ["فلوس", "رصيد Cloudroom"],
      ["فلوس Meridian", "إعدادات Meridian"],
      ["رصيدي", "رصيد Cloudroom"],
      ["كم باقي", "رصيد Cloudroom"],
      ["كم صرفت", "رصيد Cloudroom"],
      ["لا تزعجني", "ساعات الهدوء"],
      ["حذف", "احذف Meridian أو أخفه"],
      ["حذف مشروع", "احذف Meridian أو أخفه"],
      ["إخفاء Sable", "احذف Sable أو أخفه"],
    ] as const) {
      expect((await lookFor(page, words))[0], words).toBe(first);
    }
  });

  it.each([
    [
      "ar",
      [
        ["الحد اليومي", "إعدادات كل مشروع"],
        ["حد يومي", "إعدادات كل مشروع"],
        ["الميزانية اليومية", "إعدادات كل مشروع"],
        ["ميزانيتي", "إعدادات كل مشروع"],
        ["سقف", "إعدادات كل مشروع"],
        ["وين أحط حد للفلوس", "إعدادات كل مشروع"],
        ["سقف مريديان", "إعدادات Meridian"],
        ["أوقف", "أوقف كل المشاريع أو استأنفها"],
        ["كيف أوقف كل شيء", "أوقف كل المشاريع أو استأنفها"],
        ["اوقف كل شي", "أوقف كل المشاريع أو استأنفها"],
        ["وقف الشغل", "أوقف كل المشاريع أو استأنفها"],
        ["كمّل الشغل", "أوقف كل المشاريع أو استأنفها"],
        ["وقّف مريديان", "أوقف Meridian أو استأنفه"],
        ["أوقف الإشعارات", "نبّهني على هاتفي"],
        ["ابدأ الليل", "الليل"],
        ["شغل بالليل", "الليل"],
        ["أوقف الليل", "الليل"],
        ["كيف أحذف مشروع", "احذف Meridian أو أخفه"],
        ["كل المشاريع", "كل المشاريع"],
      ],
    ],
    [
      "en",
      [
        ["daily limit", "The settings of each project"],
        ["limit", "The settings of each project"],
        ["how do I set a daily budget?", "The settings of each project"],
        ["stop", "Stop or resume all projects"],
        ["how do i stop everything", "Stop or resume all projects"],
        ["stop meridian", "Stop or resume Meridian"],
        ["start the night", "Night"],
        ["turn off notifications", "Alerts on my phone"],
        ["how do i delete a project", "Delete or hide Meridian"],
        ["projects", "All projects"],
        ["nothing like this", undefined],
      ],
    ],
  ] as const)("the words around what he looks for hide nothing, nor does work that has them too (%s)", async (locale, cases) => {
    const { tasks, ...rest } = busy(locale);
    const like = makeTask("t_3", "p_nova", "كيف نحفظ الحد اليومي بعد وقف الشغل", { targetOutcome: "How to stop everything and delete a project, or turn off notifications" } as never);
    const page = await openPage({ ...rest, tasks: [...tasks, like] });
    for (const [words, first] of cases) expect((await lookFor(page, words))[0], words).toBe(first);
  });

  it("«stop» leads to the question on the page of what stops, and stops nothing by itself", async () => {
    const page = await openPage(busy("ar"));
    const back = () => page.view.getByRole("button", { name: "رجوع" });
    await lookFor(page, "أوقف مريديان", true);
    expect(page.view.getByRole("group", { name: "تأكيد الإيقاف" }).textContent).toContain("أوقف \u2068Meridian\u2069 الآن؟");
    expect(document.activeElement).toBe(back());
    await lookFor(page, "أوقف كل شيء", true);
    expect(page.view.getByRole("group", { name: "تأكيد الإيقاف" }).textContent).toContain("أوقف كل المشاريع الآن؟");
    expect(document.activeElement).toBe(back());
    // Closed once, it does not come back by itself, and the same words lead there again.
    await page.press("رجوع");
    await pass(50);
    expect(page.view.queryByRole("group", { name: "تأكيد الإيقاف" })).toBeNull();
    await lookFor(page, "أوقف", true);
    expect(back()).toBeTruthy();
    expect(page.calls("pauseOrResumeProject")).toEqual([]);
  });

  it("where all work rests already, «stop» leads to the button that lets it go on, and resumes nothing", async () => {
    const at = busy("ar");
    const page = await openPage({ ...at, projects: at.projects.map((p) => ({ ...p, pausedByOwner: true, pauseReason: "all" as const })) });
    await lookFor(page, "أوقف كل شيء", true);
    expect(page.view.queryByRole("group", { name: "تأكيد الإيقاف" })).toBeNull();
    expect(page.view.getByRole("button", { name: "استئناف" })).toBeTruthy();
    expect(document.activeElement).not.toBe(document.body);
    expect(page.calls("pauseOrResumeProject")).toEqual([]);
  });

  it.each([
    ["ar", "حذف Sable"],
    ["en", "delete sable"],
  ] as const)("«delete» opens the window that asks before it deletes, and deletes nothing by itself (%s)", async (locale, words) => {
    const page = await openPage(busy(locale));
    await lookFor(page, words, true);
    const dialog = page.view.getByRole("dialog");
    expect(dialog.textContent).toContain("Sable");
    expect(dialog.textContent).toMatch(locale === "ar" ? /احذف|حذف/ : /[Dd]elete/);
    expect([...page.calls("deleteCloudroomProject"), ...page.calls("manageCloudroomProject")]).toEqual([]);
  });
});

describe("what stands beside the first page", () => {
  it("a phone has a button that opens the quick search, where he begins and where he looks for something", async () => {
    const page = await openPage(board({ decisions: [question("dec_a", "Which color?")] }));
    for (const tab of ["focus", "projects", "settings"] as const) {
      act(() => page.store.setActiveTab(tab));
      await pass(900);
      await page.press("Quick search");
      const dialog = within(page.view.getByRole("dialog", { name: "Quick search" }));
      expect(document.activeElement, tab).toBe(dialog.getByRole("combobox"));
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
      await pass(100);
    }
  });
  it("the night opens from the quick search too", async () => {
    const page = await openPage(board());
    await page.press("Quick search");
    const dialog = within(page.view.getByRole("dialog", { name: "Quick search" }));
    fireEvent.change(dialog.getByRole("combobox"), { target: { value: "sleep" } });
    expect(dialog.getAllByRole("option")[0]!.textContent).toBe("Night");
    fireEvent.click(dialog.getAllByRole("option")[0]!);
    await pass(100);
    expect(page.view.getByRole("dialog", { name: "Night" })).toBeTruthy();
  });
  it("a goal in the words of a program does not stand in the quick search", async () => {
    const goal = (ultimateGoal: string) => ({ ultimateGoal });
    const page = await openPage(board({ projects: [
      makeProject("p_nova", "Nova", goal("A shop for tea")),
      makeProject("p_atlas", "Atlas", goal("Finish `src/server/api.ts` with DATABASE_URL and exit code 0")),
      makeProject("p_basil", "Basil", goal("المشروع: Basil (proj_live_demo1)")),
    ] }));
    await page.press("Quick search");
    const rows = page.view.getAllByRole("option").map((row) => row.textContent);
    expect(rows).toContainEqual(expect.stringContaining("A shop for tea"));
    expect(rows).toContainEqual(expect.stringContaining("Atlas"));
    expect(rows.join()).not.toMatch(/api\.ts|proj_/);
  });
  it("has one search on the page of all projects, which goes on in the quick search with the same words", async () => {
    const projects = Array.from({ length: 8 }, (_, i) => makeProject(`p_${i}`, `Nova ${i}`, { ultimateGoal: "A shop" }));
    const page = await openPage(board({ projects, tasks: [makeTask("t_1", "p_3", "Paint the door")] }));
    act(() => page.store.setActiveTab("projects"));
    await pass(800);
    expect(page.view.queryByRole("button", { name: "Quick search" })).toBeNull();
    const elsewhere = () => page.view.queryByRole("button", { name: "Search the work and the settings too" });
    expect(elsewhere()).toBeNull();
    fireEvent.change(page.view.getByRole("searchbox", { name: "Search the projects" }), { target: { value: "paint" } });
    expect(page.view.getByText("Nothing found. Try another word.")).toBeTruthy();
    await page.press("Search the work and the settings too");
    const dialog = within(page.view.getByRole("dialog", { name: "Quick search" }));
    expect((dialog.getByRole("combobox") as HTMLInputElement).value).toBe("paint");
    expect(dialog.getAllByRole("option").map((row) => row.textContent)).toEqual([expect.stringContaining("Paint the door")]);
  });
  it("the suggestions in the manager's chat know of nothing that waits when the first page shows nothing", async () => {
    const snapshot = board({
      decisions: [question("dec_a", "Which color?"), question("dec_b", "Which name?"), question("dec_c", "Which font?", { blocking: false, appliedChoice: "Blue" })],
      heldActions: [heldAct("decision_dec_a")],
      postponed: [{ key: "decision_dec_b", since: NOW, until: Date.now() + 86_400_000 }],
    });
    const { waiting } = ownerQueue(snapshot);
    expect(waiting).toEqual([]);
    expect(questionsNow(snapshot, waiting.length, false).join()).not.toContain("waits for my decision");
  });
});

describe("his words", () => {
  it("in an agent's question with two parts are still there after the page was loaded again", async () => {
    const asks = agentAsks([
      { id: "q1", prompt: "What is the shop called?", options: [] },
      { id: "q2", prompt: "Which city?", options: [] },
    ]);
    const snapshot = () => board({ tasks: [makeTask("t_1", "p_nova", "Set up the site")], pendingInteractions: [asks] });
    const first = await openPage(snapshot());
    const fields = () => [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".cc-owner-card input, .cc-owner-card textarea")];
    expect(fields().length).toBeGreaterThan(1);
    fireEvent.change(fields()[0]!, { target: { value: "The honey house at the old harbour" } });
    await pass(300);
    first.view.unmount();
    await openPage(snapshot());
    expect(fields()[0]!.value).toBe("The honey house at the old harbour");
  });
  it("for two cards are both still there after the page was loaded again", async () => {
    const snapshot = () => board({ decisions: [question("dec_a", "Which color?"), question("dec_b", "Which name?")] });
    const writeOn = async (page: Awaited<ReturnType<typeof openPage>>, words: string) => {
      await page.press("Something else");
      await page.press("Answer in my own words");
      if (words) fireEvent.change(page.box(), { target: { value: words } });
      await pass(300);
      return page.box().value;
    };
    const first = await openPage(snapshot());
    const top = first.heading();
    await writeOn(first, "The blue of the sea in the evening");
    await first.press("Next");
    await writeOn(first, "Honey house");
    first.view.unmount();
    const again = await openPage(snapshot());
    expect(again.heading()).toBe(top);
    expect(await writeOn(again, "")).toBe("The blue of the sea in the evening");
  });
  it("that arrived although the connection broke do not stand in the box to be sent a second time", async () => {
    const card = question("dec_a", "Which color?");
    let down = false;
    const page = await openPage(board({ decisions: [card] }), {
      rpc: {
        holdOwnerAction: () => {
          down = true;
          throw new Error("Connection closed");
        },
        getBoardSnapshot: () => {
          if (down) throw new Error("Connection closed");
          return { snapshot: board({ decisions: [card] }) };
        },
      },
    });
    await page.press("Something else");
    await page.press("Answer in my own words");
    fireEvent.change(page.box(), { target: { value: "The blue of the sea" } });
    fireEvent.keyDown(page.box(), { key: "Enter" });
    await pass(500);
    expect(page.calls("holdOwnerAction")).toHaveLength(1);
    // The connection is back: the press had arrived, and the server has carried it out.
    await page.show(board({ decisions: [card], heldActions: [heldAct("decision_dec_a", { label: "The blue of the sea" })] }));
    await page.show(board({ decisions: [{ ...card, status: "answered", answer: "The blue of the sea", answeredAt: Date.now() }] }));
    expect(page.box().value).toBe("");
  });
});
