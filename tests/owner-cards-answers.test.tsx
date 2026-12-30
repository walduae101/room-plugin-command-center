// @vitest-environment jsdom
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { toast } from "sonner";
import { buildPreviewImageUrl } from "../src/app/design-preview";
import type { ReplyTarget } from "../src/app/AskBox";
import { HomePage } from "../src/app/HomePage";
import { OwnerCards, secondQuestionPlace } from "../src/app/OwnerCards";
import { ChangeableDecisions } from "../src/app/QuietFolds";
import { applySnapshot, resetUiStateForTest, SETTLE_MS, useBoardUi } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { projectProfileSchema } from "../src/shared/model";
import type { OwnerAct } from "../src/server/held-actions";
import { FIELD_LIMITS } from "../src/shared/field-limits";
import { ownerGateReason, taskName } from "../src/shared/governance-policy";
import { heldKey, type HeldAction } from "../src/shared/held-action";
import { isolated } from "../src/shared/isolated";
import { ownerQueue } from "../src/shared/owner-queue";
import {
  buildClientFallbackInteractionUiSpec,
  emptyBoardSnapshot,
  type BoardLocale,
  type BoardSnapshot,
  type DecisionCard,
  type DesignOption,
  type EscalationItem,
  type InteractionUiBlock,
  type InteractionUiSpec,
  type ResearchSolution,
  type TakeoverSession,
  type TaskItem,
} from "../src/shared/ui-model";

const NOW = 1_790_000_000_000;

const atlas = projectProfileSchema.parse({
  projectId: "proj_1",
  name: "Atlas",
  ultimateGoal: "A shop people like",
  updatedAt: NOW,
});

function solution(rank: number, title: string, recommended = false): ResearchSolution {
  return {
    rank,
    title,
    plainSummary: `${title} in short`,
    pros: "",
    cons: "",
    effort: "",
    risk: "low",
    confidence: 80,
    executionPlan: `Do ${title}`,
    recommended,
  };
}

/** An obstacle. Its card carries the title of the task that stands still. */
function obstacle(patch: Partial<EscalationItem> = {}): EscalationItem {
  return {
    id: "esc_1",
    projectId: "proj_1",
    taskId: "task_1",
    workerThreadId: null,
    level: "human",
    obstacleSummary: "The worker needs a call",
    rawDetails: "",
    attempts: [],
    l1Attempts: 1,
    l2Attempts: 1,
    plainSummary: "The worker needs a call",
    whyHumanNeeded: "",
    recommendedAction: "Alpha",
    choices: ["Alpha", "Beta"],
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

function question(patch: Partial<DecisionCard> = {}): DecisionCard {
  return {
    id: "dec_1",
    projectId: "proj_1",
    taskId: null,
    prompt: "Which one first?",
    choices: ["Alpha", "Beta"],
    recommendedChoices: ["Alpha"],
    recommendation: "",
    selectionMode: "single",
    allowManual: true,
    category: "requirements",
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
  };
}

function design(id: string, title: string, patch: Partial<DesignOption> = {}): DesignOption {
  return { id, title, concept: "", layout: "single column", palette: [], uxStrengths: "", tradeoffs: "", tags: [], recommended: false, ...patch };
}

const second = question({
  id: "dec_2",
  prompt: "And then?",
  choices: ["Gamma", "Delta"],
  recommendedChoices: ["Gamma"],
  createdAt: NOW + 1,
});

function boardTask(patch: Partial<TaskItem> = {}): TaskItem {
  return {
    id: "task_1",
    projectId: "proj_1",
    milestoneId: null,
    title: "Ship the settings page",
    targetOutcome: "It works",
    description: "",
    assignedSeatId: null,
    ownerKind: "agent",
    stage: "doing",
    priority: 1,
    progressPct: 40,
    pipelineTemplateId: "",
    currentStepIndex: 0,
    activeThreadId: null,
    environmentId: null,
    branchName: null,
    threadVisibility: "hidden",
    useSwarm: false,
    swarmMaxAgents: 1,
    riskLevel: "low",
    approvalSource: "none",
    reviewLane: "gm_review",
    approvedBySeatId: null,
    approvalAuditNote: "",
    reviewLaneEnteredAt: null,
    autoRevisionCount: 0,
    criticVerdict: "none",
    criticSummary: "",
    lastHeartbeatAt: null,
    lastError: null,
    blockedKind: "none",
    blockedReason: "",
    humanOnlyReason: null,
    humanOnlyJustification: "",
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

function agentLayout(...blocks: InteractionUiBlock[]): InteractionUiSpec {
  return {
    version: 1,
    archetype: "general_clarification",
    generatedBy: "agent_supplied",
    blocks,
    generatedAt: NOW,
  };
}

type RpcHandlers = Record<string, (input: never) => unknown>;

/** The matter that a press settles, as the server names it. */
const keyOf = (act: OwnerAct) => {
  if (act.kind === "answer") return heldKey.answer(act.id);
  if (act.kind === "solution") return heldKey.solution(act.id);
  throw new Error(`Not an answer: ${act.kind}`);
};
const heldRow = (key: string, patch: Partial<HeldAction> = {}): HeldAction => ({
  key,
  kind: "answer",
  state: "held",
  projectId: "proj_1",
  label: "",
  error: null,
  createdAt: NOW,
  ...patch,
});
const NOBODY_WORKS: ReadonlySet<string> = new Set();

/** The first page the way app.tsx builds it, on a server that keeps his presses until `carryOut` or `takeBack`. */
function openHome(patch: Partial<BoardSnapshot>, rpc: RpcHandlers = {}, page?: (board: BoardSnapshot) => ReactNode) {
  let server: BoardSnapshot = {
    ...emptyBoardSnapshot(NOW),
    locale: "en",
    updatedAt: NOW,
    projects: [atlas],
    tasks: [boardTask()],
    ...patch,
  };
  const change = (next: Partial<BoardSnapshot>) => (server = { ...server, ...next, updatedAt: server.updatedAt + 1 });
  const others = (key: string) => (server.heldActions ?? []).filter((held) => held.key !== key);
  const news = (next: Partial<BoardSnapshot>) => act(() => void applySnapshot(change(next), { source: "realtime" }));
  const handlers: RpcHandlers = {
    holdOwnerAction: async (act: OwnerAct) => ({
      outcome: "held",
      snapshot: change({ heldActions: [...others(keyOf(act)), heldRow(keyOf(act), { kind: act.kind })] }),
    }),
    remindMeLater: async ({ key, until }: { key: string; until: number }) => ({
      snapshot: change({ postponed: [...(server.postponed ?? []), { key, since: Date.now(), until }] }),
    }),
    getBoardSnapshot: async () => ({ snapshot: server }),
    ...rpc,
  };
  const onOpenTask = vi.fn();
  const onWhenAsked = vi.fn();
  function Host() {
    const ui = useBoardUi();
    const [away, setAway] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setAway((was) => !was)}>
          Another page
        </button>
        {away ? null : (page?.(ui.snapshot) ?? (
          <HomePage
            snapshot={ui.snapshot}
            queue={ownerQueue(ui.snapshot)}
            askedCard={null}
            place={{}}
            projects={ui.snapshot.projects}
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
            onWhenAsked={onWhenAsked}
            onOpenReport={vi.fn()}
          />
        ))}
      </>
    );
  }
  applySnapshot(server, { source: "rpc" });
  const view = renderSlot(
    { component: Host },
    {},
    {
      pluginId: "executive-center",
      rpc: handlers as never,
      sdk: { threads: { events: { list: async () => [] } } } as never,
    },
  );
  const frame = () => view.getByRole("region", { name: /^(?:Needs you|يحتاجك)$/ });
  return {
    view,
    onOpenTask,
    onWhenAsked,
    frame,
    card: () => within(frame()),
    title: () => within(frame()).getByRole("heading", { level: 2 }).textContent,
    button: (name: string | RegExp) => within(frame()).getByRole("button", { name }),
    maybe: (name: string | RegExp) => within(frame()).queryByRole("button", { name }),
    /** What the server got as his answers, in the order it arrived. */
    sent: () => view.rpcCalls.filter((c) => c.method === "holdOwnerAction").map((c) => c.input),
    /** The next board of the server, for a reply that is still on its way. */
    serverAfter: change,
    /** A newer board from the server while he looks at the page. */
    news,
    /** The seconds are over, and the team has his answer. */
    carryOut: (id: string) =>
      news({
        heldActions: others(heldKey.answer(id)).filter((held) => held.key !== heldKey.solution(id)),
        decisions: server.decisions.map((d) => (d.id === id ? { ...d, status: "answered", answeredAt: NOW } : d)),
        escalations: server.escalations.map((e) => (e.id === id ? { ...e, level: "resolved", resolvedBy: "owner" } : e)),
      }),
    /** He takes his press back, or "hides" one that did not work. */
    takeBack: (key: string) => news({ heldActions: others(key) }),
    /** The team could not be reached. The page offers to try it again. */
    fail: (key: string) => news({ heldActions: server.heldActions?.map((held) => (held.key === key ? { ...held, state: "failed", error: "NOT_DONE" } : held)) }),
    leaveAndReturn: () => {
      fireEvent.click(view.getByRole("button", { name: "Another page" }));
      expect(view.queryByRole("main")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "Another page" }));
    },
  };
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
/** Long enough that a click is meant for the card as it stands now (`SETTLE_MS`). */
const pause = () => act(async () => void (await new Promise((r) => setTimeout(r, 700))));
/** A click with the mouse or a finger; `fireEvent.click` alone is one from the keyboard. */
const press = (element: Element) => fireEvent.click(element, { detail: 1 });
/** The second click of a double click, on whatever stands there by then. */
const pressAgain = (element: Element) => fireEvent.click(element, { detail: 2 });
/** Enter as a browser handles it: the page sees the key, then the button with the focus is pressed. */
const enter = (target: Element = document.activeElement ?? document.body) => {
  const goesOn = fireEvent.keyDown(target, { key: "Enter" });
  if (goesOn && target instanceof HTMLButtonElement && !target.disabled) fireEvent.click(target);
};

type Home = ReturnType<typeof openHome>;

const boxOf = (home: Home) => home.view.getByRole("textbox", { name: /^(?:Your answer|ردّك)$/ }) as HTMLTextAreaElement;
const managerBox = (home: Home) => home.view.getByRole("textbox", { name: "Message to the manager" }) as HTMLTextAreaElement;
const write = (home: Home, words: string) => {
  press(home.button("Something else"));
  press(home.button("Answer in my own words"));
  fireEvent.change(boxOf(home), { target: { value: words } });
};

/** A card with something to tick, to set and to fill in. */
const steps = (label: string) =>
  agentLayout(
    { type: "checklist_gate", id: "c", title: "Before", items: [{ id: "k1", label }] },
    {
      type: "parameter_controls",
      id: "p",
      controls: [
        { id: "pace", kind: "segmented", label: "Pace", defaultValue: "a", options: [{ value: "a", label: "Careful" }, { value: "b", label: "Fast" }] },
      ],
    },
    { type: "structured_form", id: "f", fields: [{ id: "name", kind: "text", label: "Campaign name" }] },
  );
/** What the team adds to its question stands folded below the answers. */
const openDetails = (home: Home) => {
  const fold = home.maybe(/^(?:Details that help you decide|تفاصيل تساعدك على القرار)$/);
  if (fold?.getAttribute("aria-expanded") === "false") enter(fold);
};
const boxToTick = (home: Home, name: RegExp = /./) => {
  openDetails(home);
  return home.card().getByRole<HTMLInputElement>("checkbox", { name });
};
const setAll = (home: Home) => {
  fireEvent.click(boxToTick(home, /A backup exists/));
  fireEvent.click(home.card().getByRole("radio", { name: "Fast" }));
  fireEvent.change(home.card().getByLabelText("Campaign name"), { target: { value: "Spring" } });
};
const expectAllSet = (home: Home) => {
  expect(boxToTick(home, /A backup exists/).checked).toBe(true);
  expect(home.card().getByRole("radio", { name: "Fast" }).getAttribute("aria-checked")).toBe("true");
  expect((home.card().getByLabelText("Campaign name") as HTMLInputElement).value).toBe("Spring");
};
const allSet = {
  checklist: { "A backup exists (k1)": true },
  parameters: { "Pace (pace)": "Fast" },
  formValues: { "Campaign name (name)": "Spring" },
};

const answered = (id: string, ...selectedChoices: string[]) => ({ kind: "answer", id, selectedChoices, manualAnswer: null });
const resolved = (id: string, choice: string) => ({ kind: "solution", id, choice });
/** The same in his own words. */
const written = (id: string, manualAnswer: string) => ({ kind: "answer", id, selectedChoices: [], manualAnswer });
const guided = (id: string, manualGuidance: string) => ({ kind: "solution", id, manualGuidance });

/** Goes to the card with this title, with the arrows of the page. */
const turnTo = (home: Home, title: string | null) => {
  for (const way of ["Previous", "Next"]) {
    while (home.title() !== title && home.maybe(way) && !(home.button(way) as HTMLButtonElement).disabled) fireEvent.click(home.button(way));
  }
  expect(home.title()).toBe(title);
};
/** What the button does beside what it says, as a screen reader tells it after the name. */
const effectsOf = (button: HTMLElement) =>
  (button.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
    .join(" ")
    .trim();
const notices = () => (["success", "info", "warning", "error"] as const).map((kind) => vi.spyOn(toast, kind));

const startAnew = () => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetUiStateForTest();
  keptState.clear();
};
afterEach(startAnew);

describe("nothing is decided by accident", () => {
  it("one press on an ordinary question or obstacle sends exactly one request, and the next card comes", async () => {
    const home = openHome({ decisions: [question()], escalations: [obstacle({ levelEnteredAt: NOW + 1 })] });
    expect(home.title()).toBe("Which one first?");
    press(home.button(/^Beta/));
    await settle();
    expect(home.view.rpcCalls).toEqual([{ method: "holdOwnerAction", input: answered("dec_1", "Beta") }]);
    expect(home.title()).toBe("Ship the settings page");
    await pause();
    press(home.button(/^Beta/));
    await settle();
    expect(home.view.rpcCalls.slice(1)).toEqual([{ method: "holdOwnerAction", input: resolved("esc_1", "Beta") }]);
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("keys and folds decide nothing: only a button that names an answer does", async () => {
    const field = agentLayout({ type: "structured_form", id: "f", fields: [{ id: "note", kind: "text", label: "Campaign name" }] });
    const home = openHome({ decisions: [question({ uiSpec: field }), second] });
    const places = [document.body, home.frame(), home.card().getByRole("heading", { level: 2 }), home.card().getByLabelText("Campaign name")];
    for (const place of places) for (const key of ["1", "2", "Enter"]) fireEvent.keyDown(place, { key });
    enter(home.button("Something else"));
    enter(home.button("Next"));
    enter(home.button("Previous"));
    await settle();
    expect(home.title()).toBe("Which one first?");
    expect(home.view.rpcCalls).toEqual([]);
  });

  it("an Enter or a click that lands just after the next card slid in does not decide it", async () => {
    const home = openHome({ decisions: [question(), second] });
    home.button(/^Alpha/).focus();
    enter();
    await waitFor(() => expect(home.title()).toBe("And then?"));
    // The keyboard goes on from the card, and Enter there presses nothing.
    expect(document.activeElement).toBe(home.frame());
    enter();
    press(home.button(/^Gamma/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha")]);

    await pause();
    press(home.button(/^Gamma/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha"), answered("dec_2", "Gamma")]);
  });

  it("the second click of a double click decides nothing more, whatever slid under it", async () => {
    const home = openHome({ decisions: [question(), second], escalations: [obstacle({ levelEnteredAt: NOW + 2 })] });
    for (const [name, next] of [[/^Alpha/, /^Gamma/], [/^Gamma/, /^Alpha/]] as const) {
      const pressed = home.button(name);
      press(pressed);
      pressAgain(pressed);
      await settle();
      pressAgain(home.button(next));
      await pause();
    }
    const alpha = home.button(/^Alpha/);
    press(alpha);
    pressAgain(alpha);
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha"), answered("dec_2", "Gamma"), resolved("esc_1", "Alpha")]);
  });

  it("stays on the same card when a newer board puts another matter above it", async () => {
    const home = openHome({ decisions: [question()] });
    home.news({ escalations: [obstacle({ levelEnteredAt: NOW - 60_000 })] });
    expect(home.title()).toBe("Which one first?");
    expect(home.button("2 of 2, show all")).toBeTruthy();
    // It did not move, so this click was meant for it.
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha")]);
  });

  it.each([
    ["with another matter behind it", [question(), second]],
    ["on the only card", [question()]],
  ])("a click that lands just as the buttons work again after a failure decides nothing, %s", async (_, decisions) => {
    vi.spyOn(toast, "error");
    let refuse!: (err: Error) => void;
    const home = openHome(
      { decisions },
      {
        holdOwnerAction: () => new Promise((_, reject) => (refuse = reject)),
        getBoardSnapshot: async () => Promise.reject(new Error("offline")),
      },
    );
    press(home.button(/^Beta/));
    await pause();
    // Until the server has answered, no other press counts, and the card does not leave.
    press(home.button(/^Alpha/));
    await act(async () => refuse(new Error("offline")));
    expect(home.title()).toBe("Which one first?");
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Beta")]);
    await pause();
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Beta"), answered("dec_1", "Alpha")]);
  });

  it("shows which press the server works on, and for how long no tap counts", async () => {
    vi.spyOn(toast, "error");
    let refuse!: (err: Error) => void;
    const home = openHome(
      { decisions: [question()] },
      {
        holdOwnerAction: () => new Promise((_, reject) => (refuse = reject)),
        getBoardSnapshot: async () => Promise.reject(new Error("offline")),
      },
    );
    const working = () => home.card().queryAllByRole("button", { busy: true }).map((b) => b.textContent);
    const pale = () => home.frame().hasAttribute("data-settles");
    expect([working(), pale()]).toEqual([[], false]);
    press(home.button(/^Beta/));
    await settle();
    expect([working(), pale()]).toEqual([["Beta"], false]);
    await act(async () => refuse(new Error("offline")));
    expect([working(), pale()]).toEqual([[], true]);
    await pause();
    expect([working(), pale()]).toEqual([[], false]);
  });

  it("a click meant for the page does not decide the first card that comes by itself", async () => {
    const home = openHome({});
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    home.news({ decisions: [question()] });
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha")]);
  });

  it("a click under way does not decide an answer that slid under it on the same card", async () => {
    const home = openHome({ escalations: [obstacle({ researchStatus: "researching" })] });
    home.news({
      escalations: [
        obstacle({ researchStatus: "ready", researchSolutions: [solution(1, "Open the port", true), solution(2, "Use a bastion")] }),
      ],
    });
    press(home.button(/^Open the port/));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    home.news({ escalations: [obstacle({ choices: ["Alpha", "Delete everything"] })] });
    press(home.button(/^Delete everything/));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([resolved("esc_1", "Alpha")]);
  });

  it("nor does it answer a matter that was written anew under it", async () => {
    const cases: [Partial<BoardSnapshot>, Partial<BoardSnapshot>, unknown][] = [
      [{ decisions: [question()] }, { decisions: [question({ prompt: "Which one do we delete?" })] }, answered("dec_1", "Alpha")],
      [{ escalations: [obstacle()] }, { escalations: [obstacle({ plainSummary: "The server is gone" })] }, resolved("esc_1", "Alpha")],
    ];
    for (const [before, after, input] of cases) {
      const home = openHome(before);
      home.news(after);
      press(home.button(/^Alpha/));
      await settle();
      expect(home.sent()).toEqual([]);
      await pause();
      press(home.button(/^Alpha/));
      await settle();
      expect(home.sent()).toEqual([input]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a double click on an answer that asks once more does not confirm it, nor does one on Back decide", async () => {
    const home = openHome({
      decisions: [question({ prompt: "What comes next?", choices: ["Publish the app on Google Play now", "Fix the menu"], recommendedChoices: [] })],
    });
    press(home.button(/^Publish the app/));
    pressAgain(home.button("Yes, do it"));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button("Back"));
    pressAgain(home.button(/^Fix the menu/));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button(/^Fix the menu/));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Fix the menu")]);
  });

  it("the second click of a double click on a reminder does not decide the card it brings", async () => {
    const home = openHome({ decisions: [question(), second] });
    press(home.button("Something else"));
    press(home.button("Later"));
    const remind = home.button("Remind me in 2 hours");
    press(remind);
    pressAgain(remind);
    await settle();
    expect(home.title()).toBe("And then?");
    pressAgain(home.button(/^Gamma/));
    await settle();
    expect(home.view.rpcCalls.map((c) => c.method)).toEqual(["remindMeLater"]);
  });

  const publish = question({ prompt: "What comes next?", choices: ["Publish the app on Google Play now", "Fix the menu"], recommendedChoices: [] });
  const both = { decisions: [question(), second] };
  type Pass = (ms: number) => void;
  it.each([
    ["an answer asks once more", { decisions: [publish] }, (home) => press(home.button(/^Publish/)), "Yes, do it"],
    [
      "he goes back from there",
      { decisions: [publish] },
      (home, pass) => {
        press(home.button(/^Publish/));
        pass(SETTLE_MS + 1);
        press(home.button("Back"));
      },
      "Fix the menu",
    ],
    ["the next card comes", both, (home) => press(home.button(/^Alpha/)), /^Gamma/],
    [
      "he puts a matter off",
      both,
      (home) => {
        press(home.button("Something else"));
        press(home.button("Later"));
        press(home.button("Remind me in 2 hours"));
      },
      /^Gamma/,
    ],
    [
      "he chooses a matter in the list",
      both,
      (home, pass) => {
        press(home.button("1 of 2, show all"));
        pass(SETTLE_MS + 1);
        press(home.button(/And then\?/));
      },
      /^Gamma/,
    ],
    ["the options change", { decisions: [question()] }, (home) => home.news({ decisions: [question({ choices: ["Alpha", "Delete everything"] })] }), /^Delete/],
    ["the first card comes by itself", {}, (home) => home.news({ decisions: [question()] }), /^Alpha/],
  ] as [string, Partial<BoardSnapshot>, (home: Home, pass: Pass) => void, string | RegExp][])(
    "for a moment no tap counts after %s",
    async (_, board, change, under) => {
      for (const ms of [120, 300, 600, 601]) {
        const start = Date.now();
        let passed = 0;
        vi.spyOn(Date, "now").mockImplementation(() => start + passed);
        const pass: Pass = (more) => void (passed += more);
        const home = openHome(board);
        pass(5_000);
        change(home, pass);
        await settle();
        const before = home.view.rpcCalls.length;
        pass(ms);
        press(home.button(under));
        await settle();
        expect(home.view.rpcCalls.length - before, `after ${ms} ms`).toBe(ms > SETTLE_MS ? 1 : 0);
        startAnew();
      }
    },
  );

  it("the keyboard stays on the card when an answer asks once more, and Back is what Enter presses first", async () => {
    const home = openHome({ decisions: [question({ prompt: "Shall we publish the app on Google Play now?", choices: ["Yes", "No"], recommendedChoices: [] })] });
    home.button("Yes").focus();
    enter();
    expect(home.card().getByRole("group", { name: "Confirm" }).contains(document.activeElement)).toBe(true);
    enter();
    expect(home.button("Yes")).toBeTruthy();
    expect(home.frame().contains(document.activeElement)).toBe(true);
    enter();
    await settle();
    expect(home.sent()).toEqual([]);
  });

  it("Escape goes back from the second look like the button: nothing is sent, and the keyboard stays on the card", async () => {
    const home = openHome({ decisions: [question({ prompt: "Shall we publish the app on Google Play now?", choices: ["Yes", "No"], recommendedChoices: [] })] });
    press(home.button("Yes"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(home.card().queryByRole("button", { name: "Back" })).toBeNull();
    expect(home.button("Yes")).toBeTruthy();
    expect(home.frame().contains(document.activeElement)).toBe(true);
    await settle();
    expect(home.sent()).toEqual([]);
  });
});

describe("what is shown as selected is what is sent", () => {
  const LONG = `Ask the shop owner for a new certificate, ${"wait for his answer, ".repeat(8)}then go on`;

  it("every option sends itself: choices of a question, choices of an obstacle, researched solutions, a long text", async () => {
    const cases: [Partial<BoardSnapshot>, RegExp, unknown][] = [
      [{ decisions: [question()] }, /^Alpha/, answered("dec_1", "Alpha")],
      [{ decisions: [question()] }, /^Beta/, answered("dec_1", "Beta")],
      [{ escalations: [obstacle()] }, /^Alpha/, resolved("esc_1", "Alpha")],
      [{ escalations: [obstacle()] }, /^Beta/, resolved("esc_1", "Beta")],
    ];
    // The first choices stay beside the researched solutions, each with its own answer.
    const researched = obstacle({
      recommendedAction: "Open the port",
      researchStatus: "ready",
      researchSolutions: [solution(1, "Open the port", true), solution(2, "Use a bastion")],
    });
    for (const [name, input] of [
      [/^Open the port/, { kind: "solution", id: "esc_1", solutionRank: 1 }],
      [/^Use a bastion/, { kind: "solution", id: "esc_1", solutionRank: 2 }],
      [/^Beta/, resolved("esc_1", "Beta")],
    ] as const) cases.push([{ escalations: [researched] }, name, input]);
    // Too long for a choice of the server, so it travels as guidance and not cut.
    cases.push([{ escalations: [obstacle({ choices: ["Alpha", LONG] })] }, /^Ask the shop owner/, guided("esc_1", LONG)]);

    for (const [patch, name, input] of cases) {
      const home = openHome(patch);
      press(home.button(name));
      await settle();
      expect(home.sent()).toEqual([input]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a stored layout does not repeat the choices, and an agent's details come with one button that names the choice", async () => {
    const stored = buildClientFallbackInteractionUiSpec({
      title: "Ship it",
      summary: "The worker needs a call",
      locale: "en",
      options: ["Alpha", "Beta"].map((title, i) => ({ id: `choice_${i + 1}`, title, summary: "", recommended: i === 0 })),
    });
    const details = agentLayout({
      type: "comparison_matrix",
      options: [
        { id: "plan-a", title: "Alpha", summary: "Ready today", recommended: true },
        { id: "plan-b", title: "Beta", summary: "Costs less" },
      ],
    });
    for (const [uiSpec, words, payload] of [
      [{ ...stored, generatedBy: "ai_enriched" as const }, "Beta", {}],
      [details, "Beta Costs less", { responsePayload: { selectedOptionId: "plan-b" } }],
    ] as const) {
      const asked = openHome({ decisions: [question({ uiSpec })] });
      const options = within(asked.card().getByRole("group", { name: "Options" })).getAllByRole("button");
      expect(options).toHaveLength(2);
      expect(asked.card().getAllByText("Beta")).toHaveLength(1);
      expect([...options[1]!.querySelectorAll(".cc-answer-title, .cc-answer-note")].map((el) => el.textContent).join(" ")).toBe(words);
      press(options[1]!);
      await settle();
      expect(asked.sent()).toEqual([{ ...answered("dec_1", "Beta"), ...payload }]);
      asked.view.unmount();
      resetUiStateForTest();

      const stuck = openHome({ escalations: [obstacle({ uiSpec })] });
      expect(stuck.card().getAllByText("Beta")).toHaveLength(1);
      press(stuck.button(/^Beta/));
      await settle();
      expect(stuck.sent()).toEqual([{ ...resolved("esc_1", "Beta"), ...payload }]);
      stuck.view.unmount();
      resetUiStateForTest();
    }
  });

  it("an agent's own options are the options where the card has none of its own", async () => {
    const uiSpec = agentLayout({
      type: "comparison_matrix",
      options: [
        { id: "x", title: "Gamma", summary: "Fast" },
        { id: "x", title: "Delta", summary: "Safe" },
      ],
    });
    const home = openHome({ decisions: [question({ choices: [], recommendedChoices: [], uiSpec })] });
    press(home.button(/^Delta/));
    await settle();
    expect(home.sent()).toEqual([
      { ...answered("dec_1", "Delta"), responsePayload: { selectedOptionId: "x" } },
    ]);
  });

  it("two choices that read the same in plain words keep their own text", async () => {
    const home = openHome({ escalations: [obstacle({ recommendedAction: "", choices: ["Retry task_abc123_x1", "Retry task_def456_y2"] })] });
    press(home.button("Retry task_def456_y2"));
    await settle();
    expect(home.sent()).toEqual([resolved("esc_1", "Retry task_def456_y2")]);
  });

  it("to put it off is an answer of its own, not an extra on the first solution", async () => {
    for (const [locale, fold, name, words] of [
      ["en", "Something else", "Go on without this", "Defer this step temporarily and continue all remaining independent tasks."],
      ["ar", "شيء آخر", "أكملوا من دون هذا", "أجّل هذه الخطوة مؤقتاً وتابع جميع المهام المستقلة الأخرى دون توقف."],
    ] as const) {
      const researched = { researchStatus: "ready" as const, researchSolutions: [solution(1, "Open the port", true)] };
      const stuck = openHome({ locale, escalations: [obstacle(researched)] });
      expect(stuck.maybe(name)).toBeNull();
      press(stuck.button(fold));
      press(stuck.button(name));
      await settle();
      expect(stuck.sent()).toEqual([guided("esc_1", words)]);
      stuck.view.unmount();
      resetUiStateForTest();

      const asked = openHome({ locale, decisions: [question()] });
      press(asked.button(fold));
      press(asked.button(name));
      await settle();
      expect(asked.sent()).toEqual([written("dec_1", words)]);
      asked.view.unmount();
      resetUiStateForTest();
    }
  });

  it("where he has to provide something, that it is there now stands beside the choices", async () => {
    for (const [locale, name, words] of [
      ["en", "It is ready, go on now", "Required resource is ready — re-verify now and update status."],
      ["ar", "صار جاهزاً، أكملوا الآن", "تم توفير المطلوب — أعد التحقق الآن وحدّث الحالة."],
    ] as const) {
      const home = openHome({
        locale,
        escalations: [obstacle({ plainSummary: "Sign in to the store account", obstacleSummary: "Sign in to the store account" })],
      });
      press(home.button(name));
      await settle();
      expect(home.sent()).toEqual([guided("esc_1", words)]);
      home.view.unmount();
      resetUiStateForTest();
    }
    // Where nothing is asked of him, it is one of the other ways.
    const stuck = openHome({ escalations: [obstacle()] });
    expect(stuck.maybe("It is ready, go on now")).toBeNull();
    press(stuck.button("Something else"));
    expect(stuck.button("It is ready, go on now")).toBeTruthy();
    stuck.view.unmount();
    resetUiStateForTest();
    // A question about colours has nothing that could be ready.
    const colours = openHome({ decisions: [question({ prompt: "Which colour do the buttons get?" })] });
    press(colours.button("Something else"));
    expect(colours.maybe("It is ready, go on now")).toBeNull();
  });

  it("two quick replies an agent gave the same id stay two different answers", async () => {
    const uiSpec = agentLayout({
      type: "quick_reply_chips",
      chips: [
        { id: "r", label: "Ask the lawyer", value: "Ask the lawyer.", intent: "continue" },
        { id: "r", label: "Skip it", value: "Skip this step.", intent: "continue" },
      ],
    });
    const home = openHome({ decisions: [question({ uiSpec })] });
    press(home.button(/^Skip it/));
    await settle();
    expect(home.sent()).toEqual([written("dec_1", "Skip this step.")]);
  });

  it("without a recommendation nothing is marked as recommended or ticked, and several answers need at least one", async () => {
    const single = openHome({ decisions: [question({ recommendedChoices: [] })] });
    expect(single.card().queryByText("Our suggestion")).toBeNull();
    single.view.unmount();
    resetUiStateForTest();
    // With one, the button says whose word that is.
    const suggested = openHome({ decisions: [question()] });
    expect([...suggested.frame().querySelectorAll(".cc-answer-main")].map((b) => b.textContent)).toEqual([expect.stringContaining("Our suggestion")]);
    suggested.view.unmount();
    resetUiStateForTest();

    const several = openHome({ decisions: [question({ recommendedChoices: [], selectionMode: "multi" })] });
    expect(several.card().queryAllByRole("checkbox", { checked: true })).toEqual([]);
    const send = several.button("Choose at least one") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    press(send);
    await settle();
    expect(several.sent()).toEqual([]);
  });

  it("several answers go out as they are ticked, in the order on the screen", async () => {
    const home = openHome({
      decisions: [question({ selectionMode: "multi", choices: ["One", "Two", "Three", "Four", "Five"], recommendedChoices: ["Four", "Two"] })],
    });
    const boxes = () => home.card().getAllByRole("checkbox");
    const nameOf = (box: Element) => box.querySelector(".cc-answer-title")!.textContent;
    const box = (name: string) => boxes().find((b) => nameOf(b) === name)!;
    expect(boxes().filter((b) => b.getAttribute("aria-checked") === "true").map(nameOf)).toEqual(["Two", "Four"]);
    press(box("Two"));
    press(box("Five"));
    press(box("One"));
    const ticked = boxes().filter((b) => b.getAttribute("aria-checked") === "true").map(nameOf);
    press(home.button("Send my choices (3)"));
    await settle();
    expect(ticked).toEqual(["Four", "One", "Five"]);
    expect(home.sent()).toEqual([answered("dec_1", ...(ticked as string[]))]);
  });

  it("a tick does not pass to an option that changed on the server meanwhile", async () => {
    const home = openHome({ decisions: [question({ selectionMode: "multi", recommendedChoices: [] })] });
    press(home.card().getByRole("checkbox", { name: /^Alpha/ }));
    press(home.card().getByRole("checkbox", { name: /^Beta/ }));
    home.news({ decisions: [question({ selectionMode: "multi", recommendedChoices: [], choices: ["Alpha", "Beta, and delete the old shop"] })] });
    await pause();
    expect(home.card().getAllByRole("checkbox", { checked: true }).map((b) => b.textContent)).toEqual(["Alpha"]);
    press(home.button("Send my choices (1)"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha")]);
  });
});

describe("what he typed or ticked is his until he sends it", () => {
  const pace = { parameters: { "Pace (pace)": "Fast" } };
  const kinds = [
    ["a question", (label: string): Partial<BoardSnapshot> => ({ decisions: [question({ uiSpec: steps(label) })] })],
    ["an obstacle", (label: string): Partial<BoardSnapshot> => ({ escalations: [obstacle({ uiSpec: steps(label) })] })],
  ] as const;
  const alphaWith = (kind: string, responsePayload: unknown) =>
    ({ ...(kind === "a question" ? answered("dec_1", "Alpha") : resolved("esc_1", "Alpha")), responsePayload });

  it.each(kinds)("a tick on %s belongs to the words he has read, not to the step that takes their place", async (kind, cards) => {
    const home = openHome(cards("A backup exists"));
    const tick = () => boxToTick(home);
    fireEvent.click(tick());
    fireEvent.click(home.card().getByRole("radio", { name: "Fast" }));
    expect(tick().checked).toBe(true);
    home.news(cards("The testers are invited"));
    expect(tick().checked).toBe(false);
    await pause();
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([alphaWith(kind, pace)]);
  });

  it.each(kinds)("on %s it is still there after the next card and after another page, and goes out with the answer", async (kind, cards) => {
    const home = openHome({ ...cards("A backup exists"), ...(kind === "a question" ? { decisions: [...cards("A backup exists").decisions!, second] } : { decisions: [second] }) });
    if (kind === "an obstacle") expect(home.title()).toBe("Ship the settings page");
    setAll(home);
    press(home.button("Next"));
    expect(home.title()).toBe("And then?");
    expect(home.card().queryByRole("checkbox")).toBeNull();
    press(home.button("Previous"));
    expectAllSet(home);
    home.leaveAndReturn();
    expectAllSet(home);
    press(home.button(/^Alpha/));
    await settle();
    expect(home.sent()).toEqual([alphaWith(kind, allSet)]);
  });

  it("the ticks of a question with several answers stay as well", () => {
    const home = openHome({ decisions: [question({ selectionMode: "multi" }), second] });
    const ticked = () => home.card().getAllByRole("checkbox", { checked: true }).map((b) => b.textContent);
    fireEvent.click(home.card().getByRole("checkbox", { name: /^Beta/ }));
    fireEvent.click(home.card().getByRole("checkbox", { name: /^Alpha/ }));
    expect(ticked()).toEqual(["Beta"]);
    press(home.button("Next"));
    press(home.button("Previous"));
    expect(ticked()).toEqual(["Beta"]);
    home.leaveAndReturn();
    expect(ticked()).toEqual(["Beta"]);
  });
});

describe("an answer in his own words", () => {
  it("goes out once, exactly as typed, to the card it was written for", async () => {
    const cases: [Partial<BoardSnapshot>, unknown][] = [
      [{ decisions: [question()] }, written("dec_1", "Beta, but blue")],
      [{ escalations: [obstacle()] }, guided("esc_1", "Beta, but blue")],
    ];
    for (const [patch, input] of cases) {
      const home = openHome(patch);
      write(home, "  Beta, but blue ");
      const box = boxOf(home);
      expect(document.activeElement).toBe(box);
      fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
      expect(home.sent()).toEqual([]);
      fireEvent.keyDown(box, { key: "Enter" });
      fireEvent.keyDown(box, { key: "Enter" });
      await settle();
      expect(home.view.rpcCalls.map((c) => c.input)).toEqual([input]);
      expect(managerBox(home).value).toBe("");
      home.view.unmount();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it("a card without any option asks for his words, and only there", () => {
    const open = openHome({ decisions: [question({ choices: [], recommendedChoices: [] })] });
    press(open.button("Write your answer"));
    expect(open.view.getByText("Which one first?", { selector: "bdi" })).toBeTruthy();
    expect(document.activeElement).toBe(boxOf(open));
    open.view.unmount();
    resetUiStateForTest();

    for (const allowManual of [true, false]) {
      const choices = openHome({ decisions: [question({ allowManual })] });
      expect(choices.maybe("Write your answer")).toBeNull();
      press(choices.button("Something else"));
      expect(choices.maybe("Answer in my own words") !== null).toBe(allowManual);
      choices.view.unmount();
      resetUiStateForTest();
    }
  });

  it("takes along what is ticked on the card when he sends, not when he began to write", async () => {
    const step = (label: string) => agentLayout({ type: "checklist_gate", id: "c", title: "Before", items: [{ id: "k1", label }] });
    const cards = [
      (label: string) => ({ decisions: [question({ uiSpec: step(label) })] }),
      (label: string) => ({ escalations: [obstacle({ uiSpec: step(label) })] }),
    ];
    for (const card of cards) {
      const home = openHome(card("A backup exists"));
      write(home, "Beta, but blue");
      fireEvent.click(boxToTick(home));
      home.news(card("The testers are invited"));
      fireEvent.click(boxToTick(home));
      fireEvent.click(home.view.getByRole("button", { name: "Send" }));
      await settle();
      expect(home.sent()).toMatchObject([{ responsePayload: { checklist: { "The testers are invited (k1)": true } } }]);
      expect(JSON.stringify(home.sent())).not.toContain("A backup exists");
      home.view.unmount();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it("is still there after the next card, after Cancel and after another page", () => {
    const home = openHome({ decisions: [question(), second] });
    write(home, "Beta, but blue");
    press(home.button("Next"));
    expect(home.title()).toBe("And then?");
    // The box says which card it answers, so it stays with that one.
    expect(home.view.getByText("Which one first?", { selector: "bdi" })).toBeTruthy();
    expect(boxOf(home).value).toBe("Beta, but blue");
    fireEvent.click(home.view.getByRole("button", { name: "Cancel" }));
    expect(managerBox(home).value).toBe("");
    home.leaveAndReturn();
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    expect(boxOf(home).value).toBe("Beta, but blue");
  });

  it("the box keeps the card he writes to when an answer before it arrives meanwhile", async () => {
    let arrive!: () => void;
    const home = openHome(
      { decisions: [question(), second] },
      {
        holdOwnerAction: (act: OwnerAct) =>
          new Promise((done) => {
            arrive = () => done({ outcome: "held", snapshot: home.serverAfter({ heldActions: [heldRow(keyOf(act))] }) });
          }),
      },
    );
    press(home.button(/^Alpha/));
    press(home.button("Next"));
    write(home, "Neither, ask the lawyer");
    await act(async () => arrive());
    expect(home.title()).toBe("And then?");
    expect(boxOf(home).value).toBe("Neither, ask the lawyer");
    fireEvent.click(home.view.getByRole("button", { name: "Send" }));
    await act(async () => arrive());
    expect(home.sent()).toEqual([answered("dec_1", "Alpha"), written("dec_2", "Neither, ask the lawyer")]);
    expect(home.view.rpcCalls.map((c) => c.method)).not.toContain("sendExecutiveGmFollowUp");
  });

  it("the words for one card that is being saved do not take the box from the next one", async () => {
    let arrive!: () => void;
    const home = openHome(
      { decisions: [question(), second] },
      {
        holdOwnerAction: (act: OwnerAct) =>
          new Promise((done) => {
            arrive = () => done({ outcome: "held", snapshot: home.serverAfter({ heldActions: [heldRow(keyOf(act))] }) });
          }),
      },
    );
    write(home, "Beta, but blue");
    fireEvent.click(home.view.getByRole("button", { name: "Send" }));
    press(home.button("Next"));
    write(home, "Neither");
    await act(async () => arrive());
    expect(boxOf(home).value).toBe("Neither");
    expect(home.view.getByText("And then?", { selector: "bdi" })).toBeTruthy();
  });

  it("has a place to write also before any project has a goal or work", async () => {
    // A question about no project in particular: nothing on the page is under way yet.
    const home = openHome({ projects: [{ ...atlas, ultimateGoal: "" }], tasks: [], decisions: [question({ projectId: null, choices: [], recommendedChoices: [] })] });
    expect(home.view.queryByRole("textbox")).toBeNull();
    press(home.button("Write your answer"));
    fireEvent.change(boxOf(home), { target: { value: "A shop for tea" } });
    fireEvent.click(home.view.getByRole("button", { name: "Send" }));
    await settle();
    expect(home.sent()).toEqual([written("dec_1", "A shop for tea")]);
  });

  it("what he sent for a question that was taken back before it arrived is a message to the manager he can still send", async () => {
    for (const [locale, send, message, about, settled] of [
      ["en", "Send", "Message to the manager", "About “Which one first?”: Beta, but blue", "This was settled before your answer arrived. If you send your words now, they go to the manager."],
      ["ar", "إرسال", "رسالة إلى المدير", "بخصوص «Which one first?»: Beta, but blue", "حُسم هذا الأمر قبل أن يصل ردّك. إن أرسلت كلماتك الآن وصلت إلى المدير."],
    ] as const) {
      const home = openHome({ locale, decisions: [question(), second] });
      press(home.button(locale === "ar" ? "شيء آخر" : "Something else"));
      press(home.button(locale === "ar" ? "أجيب بكلماتي" : "Answer in my own words"));
      fireEvent.change(boxOf(home), { target: { value: "Beta, but blue" } });
      fireEvent.click(home.view.getByRole("button", { name: send }));
      await settle();
      expect(home.sent()).toEqual([written("dec_1", "Beta, but blue")]);
      const box = () => home.view.getByRole("textbox", { name: message }) as HTMLTextAreaElement;
      expect(box().value).toBe("");
      // The manager has asked something else in its place, so nobody has heard his words.
      home.news({
        decisions: [second],
        heldActions: [heldRow(heldKey.answer("dec_1"), { state: "failed", error: "QUESTION_CHANGED", label: "Beta, but blue" })],
      });
      expect(box().value).toBe(about);
      expect(home.view.getByText(settled)).toBeTruthy();
      // Once, however often the board comes.
      home.news({ heldActions: [] });
      home.news({});
      expect(box().value).toBe(about);
      home.view.unmount();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it("what he writes on a card goes to the manager when his answer to another one takes that card back", async () => {
    const home = openHome({ decisions: [question(), second] });
    press(home.button("Next"));
    write(home, "Rather the blue one");
    press(home.button("Previous"));
    press(home.button(/^Alpha/));
    await settle();
    expect(boxOf(home).value).toBe("Rather the blue one");
    home.news({ decisions: [question({ status: "answered", answer: "Alpha", selectedChoices: ["Alpha"], answeredAt: Date.now() })], heldActions: [] });
    expect(managerBox(home).value).toBe("About “And then?”: Rather the blue one");
    expect(home.view.getByText(/This was settled before your answer arrived/)).toBeTruthy();
  });

  it("words for a card the team settled meanwhile do not go to the manager", async () => {
    const home = openHome({ decisions: [question()] });
    write(home, "Beta, but blue");
    home.news({ decisions: [question({ status: "answered" })] });
    expect(managerBox(home).value).toBe("");
    fireEvent.keyDown(managerBox(home), { key: "Enter" });
    await settle();
    expect(home.view.rpcCalls).toEqual([]);
  });
});

describe("he sees the text that becomes his order", () => {
  const plan =
    "1) Open port 8080 on the test server for one day. 2) Run the payment tests against it and " +
    "write down every failure. 3) Close the port and check from outside that it is closed. " +
    "4) Install login-kit from example.test and push the branch to origin main.";
  const researched = obstacle({
    choices: [],
    researchStatus: "ready",
    researchSolutions: [{ ...solution(1, "Open the port", true), executionPlan: plan }, solution(2, "Use a bastion")],
  });

  it("every researched solution tells what will be done, the end of a long plan on request", async () => {
    for (const [locale, fold, heading, more] of [
      ["en", "What does each option mean?", "What will be done", "Show the whole text: Open the port"],
      ["ar", "ماذا يعني كل خيار؟", "ما الذي سيُنفَّذ", "عرض النص كاملًا: Open the port"],
    ] as const) {
      const home = openHome({ locale, escalations: [researched] });
      press(home.button(fold));
      const text = () => home.frame().textContent!;
      expect(home.card().getAllByText(heading)).toHaveLength(2);
      expect(text()).toContain("Do Use a bastion");
      expect(text()).toContain("1) Open port 8080 on the test server for one day.");
      expect(text()).not.toContain("push the branch to origin main");
      const whole = home.button(more);
      expect(whole.getAttribute("aria-expanded")).toBe("false");
      press(whole);
      expect(home.card().getByText(plan)).toBeTruthy();
      expect(whole.getAttribute("aria-expanded")).toBe("true");
      await settle();
      expect(home.view.rpcCalls).toEqual([]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("what speaks for and against a solution is read in the direction of its own language", () => {
    const texts = ["The fastest way.", "Open to everybody.", "أكثر أمانًا.", "يحتاج يومًا."];
    const card = obstacle({
      researchStatus: "ready",
      researchSolutions: [
        { ...solution(1, "Open the port", true), pros: texts[0]!, cons: texts[1]! },
        { ...solution(2, "استخدم خادمًا وسيطًا"), pros: texts[2]!, cons: texts[3]! },
      ],
    });
    for (const [locale, fold, names] of [
      ["ar", "ماذا يعني كل خيار؟", ["الميزة", "العيب"]],
      ["en", "What does each option mean?", ["For", "Against"]],
    ] as const) {
      const home = openHome({ locale, escalations: [card] });
      press(home.button(fold));
      texts.forEach((text, i) => {
        const shown = home.card().getByText(text);
        // Isolated, so that neither language turns the line of the other around.
        expect(shown.tagName).toBe("BDI");
        expect(shown.parentElement!.textContent).toBe(`${names[i % 2]}: ${text}`);
      });
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a risk an agent names is told, also when it says nothing else about the option", () => {
    const uiSpec = agentLayout({
      type: "comparison_matrix",
      options: [
        { id: "a", title: "Alpha", summary: "", risk: "high" },
        { id: "b", title: "Beta", summary: "" },
      ],
    });
    for (const [locale, fold, risk] of [["en", "What does each option mean?", "Risk: high"], ["ar", "ماذا يعني كل خيار؟", "الخطورة: مرتفعة"]] as const) {
      const home = openHome({ locale, decisions: [question({ uiSpec })] });
      press(home.button(fold));
      expect([...home.frame().querySelectorAll("p")].map((line) => line.textContent)).toContain(risk);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a quick reply that sends other words than its button shows them, wherever it stands", async () => {
    const chips: InteractionUiBlock = {
      type: "quick_reply_chips",
      chips: [
        { id: "safe", label: "Keep my data safe", value: "Delete every row in the orders table and drop the backups", intent: "continue" },
        { id: "monday", label: "Wait for Monday", value: "Stop the servers until Monday", intent: "hold" },
        { id: "lawyer", label: "Ask the lawyer", value: "Ask the lawyer", intent: "continue" },
      ],
    };
    for (const patch of [{ escalations: [obstacle({ uiSpec: agentLayout(chips) })] }, { decisions: [question({ uiSpec: agentLayout(chips) })] }]) {
      const home = openHome(patch);
      expect(home.button(/^Keep my data safe/).textContent).toContain("Delete every row in the orders table and drop the backups");
      press(home.button("Something else"));
      expect(home.button(/^Wait for Monday/).textContent).toContain("Stop the servers until Monday");
      expect(home.card().getAllByText("Ask the lawyer")).toHaveLength(1);
      // The board's own way to put it off says the same in short.
      expect(home.button("Go on without this")).toBeTruthy();
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a choice shown in plainer words also tells the words that are sent", async () => {
    const home = openHome({ escalations: [obstacle({ recommendedAction: "", choices: ["Delete orders.json and go on", "Wait"] })] });
    expect(home.button("Delete and go on")).toBeTruthy();
    press(home.button("What does each option mean?"));
    expect(home.card().getAllByText("If you choose it, the team receives")).toHaveLength(1);
    expect(home.card().getByText("Delete orders.json and go on")).toBeTruthy();
    press(home.button("Delete and go on"));
    await settle();
    expect(home.sent()).toEqual([resolved("esc_1", "Delete orders.json and go on")]);
  });
});

describe("the card fits the question", () => {
  const signIn = (patch: Partial<EscalationItem> = {}) =>
    obstacle({ plainSummary: "Sign in to the store account", obstacleSummary: "Sign in to the store account", ...patch });

  it("a question about the billing page shows its choices and no secret hand-off", () => {
    const home = openHome({ decisions: [question({ prompt: "Which report should the billing page show first?" })] });
    expect(within(home.card().getByRole("group", { name: "Options" })).getAllByRole("button")).toHaveLength(2);
    expect(home.frame().textContent).not.toContain("Do not write passwords here");
    expect(home.frame().querySelector(".cc-genui-handoff")).toBeNull();
  });

  it("a question that only names a store shows no device checklist", () => {
    const home = openHome({ decisions: [question({ prompt: "Which one comes first, iOS or Google Play?" })] });
    expect(within(home.card().getByRole("group", { name: "Options" })).getAllByRole("button")).toHaveLength(2);
    expect(home.frame().querySelector(".cc-genui-checklist")).toBeNull();
  });

  it("a card that asks for a sign-in keeps its choices and lets him say it is done", () => {
    const home = openHome({ escalations: [signIn()] });
    expect(home.frame().textContent).toContain("Do not write passwords here");
    expect(within(home.card().getByRole("group", { name: "Options" })).getAllByRole("button")).toHaveLength(2);
    expect(home.button("It is ready, go on now")).toBeTruthy();
  });

  it("replies written for one card stand beside the ways every card has, not in their place", async () => {
    const own: InteractionUiBlock = {
      type: "quick_reply_chips",
      chips: [{ id: "spare", label: "Use the spare phone", value: "Use the spare phone", intent: "continue" }],
    };
    for (const generatedBy of ["ai_enriched", "agent_supplied"] as const) {
      const uiSpec = { ...agentLayout(own), generatedBy };
      for (const patch of [{ escalations: [obstacle({ uiSpec })] }, { decisions: [question({ uiSpec })] }]) {
        const home = openHome(patch);
        expect(home.button("Use the spare phone")).toBeTruthy();
        press(home.button("Something else"));
        press(home.button("Go on without this"));
        await settle();
        expect(JSON.stringify(home.sent())).toContain("Defer this step temporarily");
        home.view.unmount();
        resetUiStateForTest();
      }
    }
  });

  it("a layout stored in the other language or by older rules is shown in the language and by the rules of now", () => {
    const stored = buildClientFallbackInteractionUiSpec({ title: "سجّل الدخول إلى حساب المتجر", summary: "مطلوب رمز التحقق", locale: "ar" });
    expect(stored.archetype).toBe("secure_handoff");
    const enriched: InteractionUiSpec = {
      ...stored,
      generatedBy: "ai_enriched",
      blocks: [
        { type: "metric_strip", items: [{ label: "Time saved", value: "92%" }] },
        ...stored.blocks.filter((b) => b.type !== "quick_reply_chips"),
        { type: "checklist_gate", id: "chk_ai_enriched", title: "Tailored checks", items: [{ id: "copy", label: "A copy exists" }] },
        { type: "quick_reply_chips", chips: [{ id: "lawyer", label: "Ask the lawyer", value: "Ask the lawyer first." }] },
      ],
    };
    for (const uiSpec of [stored, enriched]) {
      for (const patch of [{ escalations: [obstacle({ uiSpec })] }, { decisions: [question({ uiSpec })] }]) {
        const home = openHome(patch);
        press(home.button("Something else"));
        openDetails(home);
        expect(home.frame().textContent).not.toMatch(/\p{Script=Arabic}/u);
        expect(home.frame().textContent).not.toContain("92%");
        expect(home.frame().querySelector(".cc-genui-handoff")).toBeNull();
        // Nobody reads such a tick, so it is a line and no box.
        expect(Boolean(home.card().queryByText("A copy exists"))).toBe(uiSpec === enriched);
        expect(home.card().queryByRole("checkbox")).toBeNull();
        expect(Boolean(home.maybe(/^Ask the lawyer/))).toBe(uiSpec === enriched);
        home.view.unmount();
        resetUiStateForTest();
      }
    }
  });

  it("the options are a group with a name, in both languages", () => {
    for (const [locale, name] of [["en", "Options"], ["ar", "الخيارات"]] as const) {
      for (const selectionMode of ["single", "multi"] as const) {
        const home = openHome({ locale, decisions: [question({ selectionMode })] });
        const group = within(home.card().getByRole("group", { name }));
        expect(group.getAllByText(/^(?:Alpha|Beta)$/)).toHaveLength(2);
        home.view.unmount();
        resetUiStateForTest();
      }
    }
  });

  it("while the team looks for solutions he hears it once and can decide already", async () => {
    const home = openHome({ escalations: [obstacle({ researchStatus: "researching", updatedAt: NOW - 7_000 })] });
    const live = home.card().getByRole("status");
    expect(live.textContent).toBe("The team looks for the 3 best solutions. Decide now or wait.");
    press(home.button("Something else"));
    expect(home.maybe("Suggest the 3 best solutions")).toBeNull();
    press(home.button(/^Beta/));
    await settle();
    expect(home.sent()).toEqual([resolved("esc_1", "Beta")]);
  });

  it("asks for solutions with one press, and for others when some are there or the search failed", async () => {
    const asks: RpcHandlers = { requestEscalationResearch: async () => ({ snapshot: { ...emptyBoardSnapshot(NOW), updatedAt: 1 } }) };
    for (const [patch, name] of [
      [{}, "Suggest the 3 best solutions"],
      [{ researchStatus: "failed" as const }, "Suggest the 3 best solutions"],
      [{ researchStatus: "ready" as const, researchSolutions: [solution(1, "Open the port")] }, "Look for other solutions"],
    ] as const) {
      const home = openHome({ escalations: [obstacle(patch as Partial<EscalationItem>)] }, asks);
      expect(home.frame().textContent!.includes("The research did not finish")).toBe("researchStatus" in patch && patch.researchStatus === "failed");
      press(home.button("Something else"));
      press(home.button(name));
      await settle();
      expect(home.view.rpcCalls).toEqual([{ method: "requestEscalationResearch", input: { escalationId: "esc_1" } }]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it.each([
    [
      "an obstacle",
      { escalations: [obstacle({ rawDetails: "exit 127" })] },
      ["It is ready, go on now", "Suggest the 3 best solutions"],
    ],
    ["a question", { decisions: [question({ taskId: "task_1", details: "exit 127" })] }, []],
  ] as [string, Partial<BoardSnapshot>, string[]][])("under %s he finds what he can say first, then help and time, and what only a specialist needs last", (_, board, help) => {
    const home = openHome(board);
    press(home.button("Something else"));
    const names = home.card().getAllByRole("button").map((b) => b.querySelector(".cc-answer-title")?.textContent ?? b.textContent);
    expect(names.slice(names.indexOf("Something else") + 1)).toEqual([
      "I don't understand this",
      "Answer in my own words",
      ...help,
      "Go on without this",
      "Later",
      "Open the details of the work",
      "Technical details",
    ]);
  });

  it("what only a specialist needs stays folded and whole, and there is no empty fold for it", () => {
    const attempts: EscalationItem["attempts"] = [
      { level: "project_gm", summary: "Tried the test account", action: "tried", createdAt: NOW },
    ];
    for (const [locale, other, specialists, patch, texts] of [
      ["en", "Something else", "Technical details", { decisions: [question({ details: "Build 16, checksum 45304ff1" })] }, ["Build 16, checksum 45304ff1"]],
      ["ar", "شيء آخر", "التفاصيل التقنية", { decisions: [question({ details: "Build 16, checksum 45304ff1" })] }, ["Build 16, checksum 45304ff1"]],
      ["en", "Something else", "Technical details", { escalations: [obstacle({ attempts })] }, ["What agents already tried", "Project GM", "Tried the test account"]],
      ["en", "Something else", "Technical details", { escalations: [obstacle({ rawDetails: "Port 22 refused, exit 255" })] }, ["Port 22 refused, exit 255"]],
    ] as const) {
      const home = openHome({ locale, ...(patch as unknown as Partial<BoardSnapshot>) });
      press(home.button(other));
      for (const text of texts) expect(home.frame().textContent).not.toContain(text);
      press(home.button(specialists));
      for (const text of texts) expect(home.frame().textContent).toContain(text);
      home.view.unmount();
      resetUiStateForTest();
    }
    const known = "The worker needs a call";
    for (const patch of [{ decisions: [question({ details: " " })] }, { escalations: [obstacle()] }, { escalations: [obstacle({ plainSummary: known, rawDetails: known })] }]) {
      const plain = openHome(patch);
      press(plain.button("Something else"));
      expect(plain.maybe("Technical details")).toBeNull();
      plain.view.unmount();
      resetUiStateForTest();
    }
  });

  it("what an agent explains above its own fields stands on the card, what we built ourselves is not said twice", () => {
    const field: InteractionUiBlock = { type: "structured_form", id: "f", fields: [{ id: "mail", kind: "text", label: "Contact address" }] };
    const explained = agentLayout({ type: "summary_header", title: "Contact", subtitle: "Write only what may be public. You see the final text first." }, field);
    const home = openHome({ decisions: [question({ uiSpec: explained })] });
    expect(home.card().getByText("Write only what may be public. You see the final text first.")).toBeTruthy();
    home.view.unmount();
    resetUiStateForTest();

    const stored = buildClientFallbackInteractionUiSpec({ title: "Ship it", summary: "The worker needs a call", locale: "en" });
    const ours = openHome({ escalations: [obstacle({ uiSpec: stored })] });
    expect(ours.card().getAllByText("The worker needs a call")).toHaveLength(1);
  });

  it("opens the work behind the card, and only where there is work behind it", () => {
    const home = openHome({ escalations: [obstacle()] });
    press(home.button("Something else"));
    press(home.button("Open the details of the work"));
    expect(home.onOpenTask.mock.calls).toEqual([["task_1"]]);
    expect(home.view.rpcCalls).toEqual([]);
    home.view.unmount();
    resetUiStateForTest();

    const free = openHome({ decisions: [question()] });
    press(free.button("Something else"));
    expect(free.maybe("Open the details of the work")).toBeNull();
  });
});

describe("a matter of money, publishing, devices, law or launch asks once more", () => {
  type Home = ReturnType<typeof openHome>;
  const confirmation = (home: Home) => home.view.queryByRole("group", { name: /^(?:Confirm|تأكيد)$/ });
  const YES = /^(?:Yes, do it|نعم، نفّذه)$/;
  const BUY = "Buy the Pro plan for 20 USD a month";
  const release = question({ prompt: "Shall we publish the app on Google Play now?", choices: ["Yes", "No"], recommendedChoices: [] });

  it.each([
    ["en", BUY, "This costs money. Nothing is paid without your yes."],
    ["en", "Publish the app on Google Play now", "This changes what people see or use. It does not happen without your yes."],
    ["en", "Enter the verification code", "This needs a device, a password or a key that only you have."],
    ["en", "Accept the terms of service", "This is a legal matter in your name. Nobody else can agree to it."],
    ["en", "Approve the final launch", "This launches the project. It does not happen without your yes."],
    ["ar", "شراء خطة Pro مقابل 20 دولاراً", "هذا يكلّف مالاً، ولا يُدفع شيء بلا موافقتك."],
    ["ar", "انشر التطبيق في المتجر", "هذا يغيّر ما يراه الناس أو يستخدمونه، ولا يحدث بلا موافقتك."],
    ["ar", "أدخل رمز التحقق", "هذا يحتاج جهازاً أو كلمة مرور أو مفتاحاً لا يملكه غيرك."],
    ["ar", "وافق على شروط الخدمة", "هذا أمر قانوني باسمك، ولا يوافق عليه أحد غيرك."],
    ["ar", "اعتماد الإطلاق النهائي", "هذا يطلق المشروع، ولا يحدث بلا موافقتك."],
  ] as const)("in %s, %s: it says why, repeats it, and only then sends it once", async (locale, text, reason) => {
    const choices = [text, "Fix the menu"];
    const cards: [Partial<BoardSnapshot>, unknown][] = [
      [{ decisions: [question({ choices, recommendedChoices: [] })] }, answered("dec_1", text)],
      [{ escalations: [obstacle({ choices, recommendedAction: "" })] }, resolved("esc_1", text)],
    ];
    for (const [patch, input] of cards) {
      const home = openHome({ locale, ...patch });
      press(home.button(text));
      const asked = confirmation(home)!;
      expect(within(asked).getByText(reason)).toBeTruthy();
      expect(within(asked).getByText(text)).toBeTruthy();
      // What he said, and what comes of it: two things.
      expect(asked.querySelector(".cc-confirm-what")!.textContent).toBe(locale === "ar" ? `جوابك: ${text}` : `Your answer: ${text}`);
      expect(asked.textContent).toContain(
        locale === "ar" ? "سيحدث بعد التأكيد: يكمل الفريق العمل بجوابك" : "After you confirm: the team goes on with your answer",
      );
      await settle();
      expect(home.view.rpcCalls).toEqual([]);
      const yes = home.button(YES);
      enter(yes);
      enter(yes);
      await settle();
      expect(home.view.rpcCalls.map((c) => c.input)).toEqual([input]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it.each([
    ["ar", "ادفع 22 دولاراً في يناير", "سيحدث بعد التأكيد: ينتظر هذا العمل عودتك"],
    ["en", "Pay 22 USD in January", "After you confirm: this work waits until you come back to it"],
  ] as const)("says so when the work rests after that answer too (%s)", (locale, text, effect) => {
    const home = openHome({ locale, decisions: [question({ taskId: "task_1", choices: [text, "No"], recommendedChoices: [], stopsWork: [text] })] });
    press(home.button(text));
    expect(confirmation(home)!.textContent).toContain(effect);
  });

  it("a line that begins with our words runs in the direction of our language, whatever he chose", () => {
    const home = openHome({ locale: "ar", decisions: [question({ choices: [BUY, "No"], recommendedChoices: [] })] });
    press(home.button(BUY));
    for (const line of confirmation(home)!.querySelectorAll("p")) expect(line.getAttribute("dir") ?? "rtl").toBe("rtl");
    expect(within(confirmation(home)!).getByText(BUY).tagName).toBe("BDI");
  });

  it("an answer that lets nothing happen goes out with one press", async () => {
    const cases = {
      en: [
        "No", "1) No", "No, keep it private", "Not yet", "Not now", "Later", "Maybe later", "Don't publish it", "Do not publish it yet",
        "Keep it private", "Leave it as it is", "Keep everything as it is", "Keep the free plan", "Wait until I have tried it", "Postpone",
        "Postpone the release", "Put it off", "Hold it back", "Reject", "Reject the release", "None of these", "No release",
        "Not now, go on with the rest", "Wait and go on with the other tasks", "Postpone it and go on with the independent work",
        "Not yet, continue the work", "I'll postpone the release and carry on with the remaining tests", "Keep the release on hold",
      ],
      ar: [
        "لا", "لا، أبقه خاصاً", "ليس الآن", "لاحقاً", "فيما بعد", "لا تنشره الآن", "لا أوافق", "تأجيل النشر", "أجّل الإطلاق", "أبقِه خاصاً",
        "إبقاء التطبيق خاصاً", "ابقَ على الخطة المجانية", "اتركه كما هو", "انتظر حتى أجربه", "رفض", "أرفض النشر", "إلغاء", "عدم النشر",
        "أجّلوها وأكملوا الباقي", "تأجيل هذه الخطوة ومتابعة باقي المهام", "أؤجل الاعتماد ويبقى النص خاصاً",
        "أجّل النشر وتابع العمل المستقل", "لا، تابعوا العمل", "سأؤجّل النشر وأواصل الاختبارات المحلية", "أبقِ النشر معلّقاً",
        "أجّل هذه الخطوة مؤقتاً وتابع جميع المهام المستقلة الأخرى دون توقف",
      ],
    };
    const asked: string[] = [];
    for (const locale of ["en", "ar"] as const) {
      const prompt = locale === "en" ? release.prompt : "هل ننشر التطبيق على Google Play الآن؟";
      for (const text of cases[locale]) {
        const home = openHome({ locale, decisions: [{ ...release, prompt, choices: [text, "Yes"] }] });
        press(home.button(text));
        if (confirmation(home)) asked.push(text);
        else expect(home.sent()).toEqual([answered("dec_1", text)]);
        await settle();
        home.view.unmount();
        resetUiStateForTest();
      }
    }
    expect(asked).toEqual([]);
  });

  it("whatever is no clear refusal asks: an order behind a \"no\", no objection, no more waiting", () => {
    const cases = {
      en: [
        "No, publish it on our own site", "No: publish it tomorrow", "No (publish it tomorrow)", "Don't wait, publish now", "Don't wait",
        "No need to wait", "Don't postpone publishing", "Stop the test and publish", "Not on Google Play, publish it in the App Store",
        "Keep the price and publish", "Keep going", "No objection", "No problem", "No ads", "Without ads", "Don't show ads", "Keep the ads",
        "Later today", "No later than Friday", "Not only on Google Play", "No, go on with the rest of the release", "Continue with the remaining release steps",
        "Skip the review", "Postpone the ads and go on with the release", "Wait for Monday, then go on with the paid plan",
        "Cancel the subscription", "100", "Yes",
      ],
      ar: [
        "لا، انشره على موقعنا", "لا، انشروا الباقي", "لا تنتظر، انشر الآن", "لا تنتظر", "لا داعي للانتظار", "لا تؤجل النشر",
        "أوقف التجربة وانشر", "تابع باقي الإطلاق", "لا مانع", "لا بأس", "لا إعلانات", "بدون إعلانات", "اجلب مفتاح التوقيع", "تركيب التطبيق", "100 دولار", "نعم",
        "أجّل الإعلانات وتابع الإطلاق", "تابع العمل", "أجّل الاختبار وتابع النشر المستقل",
      ],
    };
    const sent: string[] = [];
    for (const locale of ["en", "ar"] as const) {
      const prompt = locale === "en" ? release.prompt : "هل ننشر التطبيق على Google Play الآن؟";
      for (const text of cases[locale]) {
        const home = openHome({ locale, decisions: [{ ...release, prompt, choices: [text, "Something else entirely"] }] });
        press(home.button(text));
        if (!confirmation(home) || home.sent().length > 0) sent.push(text);
        home.view.unmount();
        resetUiStateForTest();
      }
    }
    expect(sent).toEqual([]);
  });

  it.each([
    ["ar", "يحتاج Windows إلى إعادة تشغيل. قد تُغلق برامجك.", "أذنت بإعادة التشغيل", ["أجّل إعادة التشغيل وتابع العمل المستقل", "أبقي التحكم عندي وأؤجّل تشغيل اللعبة", "لا تُعِد تشغيل الجهاز الآن"]],
    ["en", "Windows needs a restart. Your programs may close.", "Restart it now", ["Postpone the restart and go on with the independent work", "Don't restart the computer now"]],
  ] as const)("to put off a step that needs his computer, or to say no to it, is one press; his yes is asked about once more (%s)", async (locale, prompt, yes, rests) => {
    for (const text of [...rests, yes]) {
      const card = question({ prompt, category: "approval", ownerGate: "physical_hardware_or_keys", choices: [yes, ...rests], recommendedChoices: [], stopsWork: [] });
      const home = openHome({ locale, decisions: [card] });
      expect(effectsOf(home.button(text)) === "", text).toBe(text !== yes);
      press(home.button(text));
      await settle();
      expect(home.sent(), text).toEqual(text === yes ? [] : [answered("dec_1", text)]);
      startAnew();
    }
    // The same answer to an obstacle, with the order the team works by.
    const solutions = [{ ...solution(1, rests[0], true), executionPlan: "The step waits, everything else goes on" }, solution(2, yes)];
    const home = openHome({ locale, escalations: [obstacle({ ownerGate: "physical_hardware_or_keys", researchStatus: "ready", researchSolutions: solutions })] });
    press(home.button(new RegExp(`^${rests[0]}`)));
    await settle();
    expect(home.sent()).toEqual([{ kind: "solution", id: "esc_1", solutionRank: 1 }]);
  });

  it("of several answers each one is looked at on its own", async () => {
    const several = question({ selectionMode: "multi", choices: ["Do not publish the beta", BUY, "Fix the menu"], recommendedChoices: [] });
    const home = openHome({ decisions: [several] });
    for (const name of ["Do not publish the beta", BUY]) press(home.card().getByRole("checkbox", { name }));
    press(home.button("Send my choices (2)"));
    expect(confirmation(home)!.textContent).toContain(`Do not publish the beta, ${BUY}`);
    enter(home.button("Back"));
    expect(home.card().getAllByRole("checkbox", { checked: true })).toHaveLength(2);
    enter(home.card().getByRole("checkbox", { name: BUY }));
    enter(home.card().getByRole("checkbox", { name: "Fix the menu" }));
    enter(home.button("Send my choices (2)"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Do not publish the beta", "Fix the menu")]);
  });

  it("it looks at the words that go out and at the words under the button, not only at its name", async () => {
    const chip = (label: string, value: string, intent: "continue" | "hold"): InteractionUiBlock => ({
      type: "quick_reply_chips",
      chips: [{ id: "own", label, value, intent }],
    });
    const explained = agentLayout({
      type: "comparison_matrix",
      options: [
        { id: "a", title: "Alpha", summary: BUY },
        { id: "b", title: "Beta", summary: "Costs nothing" },
      ],
    });
    const asks: [string, Partial<BoardSnapshot>, string | RegExp][] = [
      ["a reply on a question", { decisions: [question({ uiSpec: agentLayout(chip("Go ahead", BUY, "continue")) })] }, /^Go ahead/],
      ["a reply on an obstacle", { escalations: [obstacle({ uiSpec: agentLayout(chip("Go ahead", BUY, "continue")) })] }, /^Go ahead/],
      ["an explained choice", { decisions: [question({ uiSpec: explained })] }, /^Alpha/],
      ["a researched solution", { escalations: [obstacle({ researchStatus: "ready", researchSolutions: [{ ...solution(1, "The second way"), plainSummary: BUY }] })] }, /^The second way/],
    ];
    for (const [what, patch, name] of asks) {
      const home = openHome(patch);
      press(home.button(name));
      await settle();
      expect(confirmation(home)?.textContent, what).toContain(BUY);
      expect(home.sent(), what).toEqual([]);
      home.view.unmount();
      resetUiStateForTest();
    }
    // The agent says that this one only waits, and so the server takes it.
    const home = openHome({ decisions: [question({ uiSpec: agentLayout(chip("Wait for Monday", "We publish the app on Google Play on Monday", "hold")) })] });
    press(home.button("Something else"));
    press(home.button(/^Wait for Monday/));
    await settle();
    expect(home.sent()).toHaveLength(1);
  });

  it("repeats everything he read under the button and everything he set", () => {
    const words = `${BUY}. ${"It starts today and runs until somebody stops it. ".repeat(6)}The bill goes to the company card.`;
    const layout = agentLayout(
      { type: "comparison_matrix", options: [{ id: "ads", title: "Buy ads for the first week", summary: "Seven days in Dubai" }] },
      { type: "parameter_controls", id: "p", title: "Limits", controls: [{ id: "budget", kind: "number", label: "Budget", defaultValue: 100, min: 0, max: 1000, unit: " USD" }] },
      { type: "checklist_gate", id: "c", title: "Before", items: [{ id: "k1", label: "The card is valid" }] },
      { type: "quick_reply_chips", chips: [{ id: "own", label: "Go ahead", value: words, intent: "continue" }] },
    );
    const home = openHome({ decisions: [question({ choices: ["Buy ads for the first week"], recommendedChoices: [], uiSpec: layout })] });
    fireEvent.change(home.card().getByRole("spinbutton", { name: /Budget/ }), { target: { value: "500" } });
    fireEvent.click(boxToTick(home, /The card is valid/));
    press(home.button(/^Buy ads for the first week/));
    const asked = within(confirmation(home)!);
    expect(asked.getByText("Seven days in Dubai")).toBeTruthy();
    expect(confirmation(home)!.textContent).toContain("500 USD");
    expect(asked.getByRole<HTMLInputElement>("checkbox", { name: /The card is valid/ }).checked).toBe(true);
    // Nothing on it can be changed any more: he confirms what he set before.
    for (const control of [asked.getByRole("spinbutton"), asked.getByRole("checkbox")]) expect((control as HTMLInputElement).disabled).toBe(true);

    enter(home.button("Back"));
    enter(home.button(/^Go ahead/));
    expect(confirmation(home)!.textContent).toContain(words);
  });

  it("says what the team is to do with a researched solution, and the whole of a plainer choice", () => {
    const plan = "1) Open the billing page. 2) Pay with the company card.";
    const researched = openHome({
      escalations: [obstacle({ researchStatus: "ready", researchSolutions: [{ ...solution(1, BUY), plainSummary: "Lifts the limit today", executionPlan: plan }] })],
    });
    press(researched.button(/^Buy the Pro plan/));
    for (const text of ["Lifts the limit today", plan]) expect(confirmation(researched)!.textContent).toContain(text);
    researched.view.unmount();
    resetUiStateForTest();

    const stored = "Publish release.json on Google Play now";
    const plainer = openHome({ escalations: [obstacle({ choices: [stored, "Wait"], recommendedAction: "" })] });
    press(plainer.button("Publish on Google Play now"));
    expect(confirmation(plainer)!.textContent).toContain(stored);
  });

  it("Back sends nothing and leaves everything as he had it, and so does the next card", async () => {
    const steps = agentLayout({ type: "checklist_gate", id: "c", title: "Before", items: [{ id: "k1", label: "A backup exists" }] });
    const home = openHome({ decisions: [{ ...release, uiSpec: steps }, second] });
    const tick = () => boxToTick(home, /A backup exists/);
    fireEvent.click(tick());
    enter(home.button("Yes"));
    enter(home.button("Back"));
    expect(confirmation(home)).toBeNull();
    expect(tick().checked).toBe(true);
    enter(home.button("Yes"));
    enter(home.button("Next"));
    enter(home.button("Previous"));
    expect(confirmation(home)).toBeNull();
    enter(home.button("Yes"));
    home.leaveAndReturn();
    expect(confirmation(home)).toBeNull();
    await settle();
    expect(home.view.rpcCalls).toEqual([]);
    enter(home.button("Yes"));
    enter(home.button(YES));
    await settle();
    expect(home.sent()).toEqual([
      { ...answered("dec_1", "Yes"), responsePayload: { checklist: { "A backup exists (k1)": true } } },
    ]);
  });

  it("what changed on the server while it asks is never sent: he chooses again", async () => {
    const reply = (value: string) =>
      agentLayout({ type: "quick_reply_chips", chips: [{ id: "own", label: "Go ahead", value, intent: "continue" }] });
    const researched = (patch: Partial<ResearchSolution>) => ({
      escalations: [obstacle({ researchStatus: "ready", researchSolutions: [{ ...solution(1, "Buy the Pro plan"), ...patch }] })],
    });
    const cases: [string, Partial<BoardSnapshot>, string | RegExp, Partial<BoardSnapshot>][] = [
      ["another price in the choice", { decisions: [question({ choices: [BUY] })] }, BUY, { decisions: [question({ choices: ["Buy the Pro plan for 200 USD a month"] })] }],
      ["another price under it", researched({ plainSummary: "20 USD a month" }), /^Buy the Pro plan/, researched({ plainSummary: "200 USD a month" })],
      ["another plan behind it", researched({ executionPlan: "Pay once" }), /^Buy the Pro plan/, researched({ executionPlan: "Pay every month" })],
      ["the choice is gone", { decisions: [question({ choices: [BUY, "Fix the menu"] })] }, BUY, { decisions: [question({ choices: ["Fix the menu"] })] }],
      ["other words of a reply", { decisions: [question({ uiSpec: reply(BUY) })] }, /^Go ahead/, { decisions: [question({ uiSpec: reply("Buy the Max plan for 200 USD a month") })] }],
      ["another question above the same choice", { decisions: [release] }, "Yes", { decisions: [{ ...release, prompt: "Shall we publish the app on Google Play and delete the old one?" }] }],
    ];
    for (const [what, before, name, after] of cases) {
      const home = openHome(before);
      enter(home.button(name));
      home.news({ tasks: [boardTask({ progressPct: 50 })] });
      expect(confirmation(home), what).toBeTruthy();
      const yes = home.button(YES);
      yes.focus();
      home.news(after);
      expect(confirmation(home), what).toBeNull();
      expect(home.card().getByRole("status").textContent, what).toBe("The options changed. Choose again.");
      expect(home.frame().contains(document.activeElement), what).toBe(true);
      fireEvent.click(yes);
      await settle();
      expect(home.view.rpcCalls, what).toEqual([]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("the word about changed options comes in his language and goes with the next choice", async () => {
    const buy = (price: number) => ({ locale: "ar" as const, decisions: [question({ choices: [`شراء خطة Pro مقابل ${price} دولاراً`, "إصلاح القائمة"], recommendedChoices: [] })] });
    const home = openHome(buy(20));
    enter(home.button("شراء خطة Pro مقابل 20 دولاراً"));
    home.news(buy(200));
    expect(home.card().getByRole("status").textContent).toBe("تغيّرت الخيارات. اختر من جديد.");
    enter(home.button("شراء خطة Pro مقابل 200 دولاراً"));
    expect(home.card().queryByRole("status")).toBeNull();
    enter(home.button(YES));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "شراء خطة Pro مقابل 200 دولاراً")]);
  });

  it("words he typed himself are repeated as he wrote them, and go out once after his yes", async () => {
    const words = `Yes, publish it. ${BUY} too.`;
    for (const [patch, input] of [
      [{ decisions: [release] }, { ...written("dec_1", words), pressed: { meant: "yes", matter: "live_public_release" } }],
      [{ escalations: [obstacle()] }, { ...guided("esc_1", words), pressed: { meant: "yes", matter: "financial_spend" } }],
    ] as const) {
      const home = openHome(patch as unknown as Partial<BoardSnapshot>);
      write(home, words);
      fireEvent.keyDown(boxOf(home), { key: "Enter" });
      fireEvent.keyDown(boxOf(home), { key: "Enter" });
      await settle();
      expect(home.view.rpcCalls).toEqual([]);
      expect(confirmation(home)!.textContent).toContain(words);
      await pause();
      press(home.button(/^Yes, (?:publish|pay)$/));
      await settle();
      expect(home.sent()).toEqual([input]);
      expect(managerBox(home).value).toBe("");
      home.view.unmount();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it.each([
    ["لا تنشر على iOS انشر على Google Play", true],
    ["انتظر ساعتين بعدها انشر", true],
    ["Reject the delay", true],
    ["Wait, and go on with the rest", true],
    ["لا تنشر الآن", false],
    ["dont publish it yet", false],
  ])("typed “%s”: asked once more is %s", async (words, asks) => {
    const home = openHome({ decisions: [release] });
    write(home, words);
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(confirmation(home) !== null).toBe(asks);
    expect(home.sent()).toEqual(asks ? [] : [written("dec_1", words)]);
  });

  const MEANT = ["yes", "instead", "wait"] as const;
  const GOES_ON = { ar: "يكمل الفريق العمل بجوابك", en: "The team goes on with your answer" };
  const AGREE = { ar: ["نعم، أوافق", "لا أوافق، واعملوا بكلماتي", "لا، انتظروا"], en: ["Yes, I agree", "I don't agree, go by my words", "No, wait"] };
  const NOT_DONE = {
    ar: ["لا يُنفَّذ ما سألناك عنه، ويكمل الفريق العمل بما كتبته", "لا يُنفَّذ شيء من ذلك، وينتظر هذا العمل عودتك"],
    en: ["What we asked you about is not done, and the team goes on with what you wrote", "Nothing of it is done, and this work waits until you come back to it"],
  };
  const threeWays = [
    ["financial_spend", "ar", ["نعم، ادفعوا", "لا تدفعوا، واعملوا بكلماتي", "لا، انتظروا"], ["لا يُدفع شيء، ويكمل الفريق العمل بما كتبته", "لا يُدفع شيء، وينتظر هذا العمل عودتك"]],
    ["financial_spend", "en", ["Yes, pay", "Don't pay, go by my words", "No, wait"], ["Nothing is paid, and the team goes on with what you wrote", "Nothing is paid, and this work waits until you come back to it"]],
    ["live_public_release", "ar", ["نعم، انشروا", "لا تنشروا، واعملوا بكلماتي", "لا، انتظروا"], ["لا يُنشر شيء، ويكمل الفريق العمل بما كتبته", "لا يُنشر شيء، وينتظر هذا العمل عودتك"]],
    ["live_public_release", "en", ["Yes, publish", "Don't publish, go by my words", "No, wait"], ["Nothing is published, and the team goes on with what you wrote", "Nothing is published, and this work waits until you come back to it"]],
    ...(["physical_hardware_or_keys", "legal_or_policy", "final_launch_signoff"] as const).flatMap((gate) =>
      (["ar", "en"] as const).map((locale) => [gate, locale, AGREE[locale], NOT_DONE[locale]] as const),
    ),
  ] as const;
  const writeOnCard = async (home: Home, words: string) => {
    press(home.button(/^(?:Something else|شيء آخر)$/));
    press(home.button(/^(?:Answer in my own words|أجيب بكلماتي)$/));
    fireEvent.change(boxOf(home), { target: { value: words } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
  };
  it.each(threeWays)("he says what his own words mean, with one of three equal buttons: %s (%s)", async (gate, locale, names, [instead, waits]) => {
    const words = "too much, look for another way";
    const cards: [Partial<BoardSnapshot>, object][] = [
      [{ decisions: [question({ prompt: "What about this one?", category: "approval", ownerGate: gate, taskId: "task_1" })] }, written("dec_1", words)],
      [{ escalations: [obstacle({ ownerGate: gate })] }, guided("esc_1", words)],
    ];
    for (const [patch, input] of cards) {
      for (const [i, meant] of MEANT.entries()) {
        const home = openHome({ locale, ...patch });
        await writeOnCard(home, words);
        const asked = confirmation(home)!;
        expect(asked.textContent).toContain(words);
        expect(within(asked).getAllByRole("button").map((b) => b.className)).toEqual(Array(4).fill("cc-answer-btn"));
        expect(names.map((name) => effectsOf(home.button(name)))).toEqual([GOES_ON[locale], instead, waits]);
        expect(home.sent()).toEqual([]);
        await pause();
        press(home.button(names[i]!));
        await settle();
        expect(home.sent()).toEqual([{ ...input, pressed: { meant, matter: gate } }]);
        home.view.unmount();
        resetUiStateForTest();
        keptState.clear();
      }
    }
  });

  it("names no single matter where his words speak of two", async () => {
    const choices = ["I'll set the amount, then buy the Pro plan", "Publish the app on Google Play now"];
    const home = openHome({ decisions: [question({ choices, recommendedChoices: [], selectionMode: "multi", ownerGate: "none" })] });
    for (const name of choices) press(home.card().getByRole("checkbox", { name: new RegExp(`^${name}`) }));
    press(home.button("Send my choices (2)"));
    fireEvent.change(boxOf(home), { target: { value: "the small one" } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(home.maybe("Yes, pay")).toBeNull();
    expect(home.maybe("Yes, publish")).toBeNull();
    await pause();
    press(home.button("I don't agree, go by my words"));
    await settle();
    // The server decides what becomes of the choice he had marked.
    expect(home.sent()).toEqual([
      { kind: "answer", id: "dec_1", selectedChoices: choices, manualAnswer: "the small one", pressed: { meant: "instead", matter: "approval" } },
    ]);
  });

  it.each([
    ["ar", "لا يُدفع شيء حتى تعود وتغيّر جوابك", "لا، انتظروا"],
    ["en", "Nothing is paid until you come back and change your answer", "No, wait"],
  ] as const)("where the question belongs to no work, nothing says that work waits (%s)", async (locale, waits, no) => {
    const home = openHome({ locale, decisions: [question({ prompt: "What about this one?", category: "approval", ownerGate: "financial_spend", taskId: null })] });
    await writeOnCard(home, "too much");
    expect(effectsOf(home.button(no))).toBe(waits);
  });

  it("asks nothing more about the goal of a new project: it allows nothing yet", async () => {
    const words = "متجر ننشره على Google Play وندفع الاشتراك";
    const ask = (askedByBoard?: true) => openHome({ decisions: [question({ prompt: "ماذا تريد من فريقك؟", category: "requirements", ownerGate: "none", taskId: null, askedByBoard })] });
    const other = ask();
    await writeOnCard(other, words);
    expect(confirmation(other)).not.toBeNull();
    other.view.unmount();
    resetUiStateForTest();
    keptState.clear();
    const home = ask(true);
    await writeOnCard(home, words);
    expect(confirmation(home)).toBeNull();
    expect(home.sent()).toEqual([written("dec_1", words)]);
  });

  it("asks what his words mean only where there are words, and where the answer itself does not say it", async () => {
    const later = "I'll name a day in January";
    const home = openHome({ decisions: [{ ...release, taskId: "task_1", choices: ["Yes", later], stopsWork: [later] }] });
    press(home.button("Yes"));
    expect(home.maybe("No, wait")).toBeNull();
    expect(home.button(YES).className).toContain("cc-answer-main");
    enter(home.button("Back"));
    enter(home.button(later));
    fireEvent.change(boxOf(home), { target: { value: "Pay it on 5 January" } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(confirmation(home)!.textContent).toContain("After you confirm: this work waits until you come back to it");
    expect(home.maybe("No, wait")).toBeNull();
    await pause();
    press(home.button(YES));
    await settle();
    expect(home.sent()).toEqual([{ kind: "answer", id: "dec_1", selectedChoices: [later], manualAnswer: "Pay it on 5 January", pressed: { meant: "wait", matter: "none" } }]);
  });

  it.each([
    ["ar", "الأزرار صغيرة", ["يكتمل المشروع", "يبقى المشروع مفتوحاً، وكلماتك هي العمل التالي", "يبقى المشروع مفتوحاً، ونسألك مرة أخرى غداً"]],
    ["en", "The buttons are small", ["The project is completed", "The project stays open, and your words are the next work", "The project stays open, and we ask you again tomorrow"]],
  ] as const)("the last question of a project says what each of the three does to it (%s)", async (locale, words, what) => {
    const last = question({ prompt: "هل تعتمد النتيجة النهائية؟", category: "approval", ownerGate: "final_launch_signoff", askedByBoard: true, choices: ["Accept", "Not yet"] });
    const home = openHome({ locale, decisions: [last] });
    await writeOnCard(home, words);
    expect(AGREE[locale].map((name) => effectsOf(home.button(name)))).toEqual(what);
    await pause();
    press(home.button(AGREE[locale][1]!));
    await settle();
    expect(home.sent()).toEqual([{ ...written("dec_1", words), pressed: { meant: "instead", matter: "final_launch_signoff" } }]);
  });

  it("goes on writing instead of a yes: the words he was asked about are not the ones any more", async () => {
    const home = openHome({ decisions: [release] });
    write(home, `${BUY}`);
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(confirmation(home)).toBeTruthy();
    fireEvent.change(boxOf(home), { target: { value: `${BUY}, and the Max plan` } });
    expect(confirmation(home)).toBeNull();
    fireEvent.change(boxOf(home), { target: { value: "No, neither" } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(home.sent()).toEqual([written("dec_1", "No, neither")]);
  });
});

describe("a question that says nothing to him", () => {
  const steps = agentLayout({ type: "checklist_gate", id: "c", title: "Before", items: [{ id: "k1", label: "A backup exists" }] });

  it("goes back to the manager with one press, is not asked meanwhile, and nothing is answered", async () => {
    const asked = { decisions: [question(), second] };
    const stuck = { escalations: [obstacle()], decisions: [second] };
    const sentBackAt = Date.now();
    for (const [locale, other, name, id, before, after] of [
      ["en", "Something else", "I don't understand this", "dec_1", asked, { decisions: [question({ sentBackAt }), second] }],
      ["ar", "شيء آخر", "لم أفهم السؤال", "dec_1", asked, { decisions: [question({ sentBackAt }), second] }],
      ["en", "Something else", "I don't understand this", "esc_1", stuck, { escalations: [obstacle({ sentBackAt })] }],
      ["ar", "شيء آخر", "لم أفهم السؤال", "esc_1", stuck, { escalations: [obstacle({ sentBackAt })] }],
    ] as [BoardLocale, string, string, string, Partial<BoardSnapshot>, Partial<BoardSnapshot>][]) {
      const said = (["success", "info", "error"] as const).map((kind) => vi.spyOn(toast, kind));
      const home = openHome({ locale, ...before }, { explainDecision: async () => ({ ok: true, snapshot: home.serverAfter(after) }) });
      // It stands on the card, in one line with the fold. He need not look for it.
      const button = home.button(name);
      expect(button.parentElement).toBe(home.button(other).parentElement);
      press(button);
      pressAgain(button);
      await settle();
      expect(home.view.rpcCalls).toEqual([{ method: "explainDecision", input: { id } }]);
      // The next card is the answer to his press. Nothing else is said.
      for (const spy of said) expect(spy).not.toHaveBeenCalled();
      expect(home.title()).toBe("And then?");
      expect(home.maybe(/show all|أظهر الكل/)).toBeNull();
      home.view.unmount();
      resetUiStateForTest();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["the manager was not reached", async () => ({ ok: false, snapshot: { ...emptyBoardSnapshot(NOW), updatedAt: 1 } })],
    ["the line is cut", async () => Promise.reject(new Error("[rpc] ECONNRESET at bridge.ts:12"))],
  ])("stays and says so when %s", async (_, explainDecision) => {
    const failed = vi.spyOn(toast, "error");
    const home = openHome({ decisions: [question()] }, { explainDecision });
    press(home.button("I don't understand this"));
    await settle();
    expect(failed.mock.calls.map((c) => c[0])).toEqual(["Your request did not reach the project manager. Try again."]);
    expect(home.title()).toBe("Which one first?");
    expect((home.button("I don't understand this") as HTMLButtonElement).disabled).toBe(false);
  });

  it("is not offered on the board's own question, between pictures, or where nobody can write it anew", () => {
    for (const patch of [{ askedByBoard: true }, { projectId: null }, { designOptions: [design("d1", "Warm")] }]) {
      const home = openHome({ decisions: [question(patch)] });
      press(home.button("Something else"));
      expect(home.maybe("I don't understand this")).toBeNull();
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a question about money, publishing, keys, law or launch says why it comes to him, and leads to the setting", async () => {
    for (const [ownerGate, locale, says] of [
      ["financial_spend", "ar", "نسألك لأن الأمر يخص المال"],
      ["live_public_release", "en", "We ask you because this is about publishing to people"],
      ["physical_hardware_or_keys", "en", "We ask you because this is about your devices and keys"],
    ] as const) {
      const home = openHome({ locale, decisions: [question({ ownerGate })] });
      fireEvent.click(home.button(says));
      expect(home.onWhenAsked).toHaveBeenCalledTimes(1);
      home.view.unmount();
      resetUiStateForTest();
    }
    const home = openHome({ decisions: [question()] });
    expect(home.maybe(/We ask you because/)).toBeNull();
  });

  it("words he sends while it goes back answer nothing and wait for the new question", async () => {
    let arrive = () => {};
    const home = openHome(
      { decisions: [question()] },
      {
        explainDecision: () =>
          new Promise((resolve) => {
            arrive = () => resolve({ ok: true, snapshot: home.serverAfter({ decisions: [question({ sentBackAt: Date.now() })] }) });
          }),
      },
    );
    write(home, "Beta, but blue");
    press(home.button("I don't understand this"));
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(boxOf(home).value).toBe("Beta, but blue");
    await act(async () => arrive());
    await settle();
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(home.sent()).toEqual([]);

    home.news({ decisions: [question({ prompt: "Which part do people see first?" })] });
    await pause();
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    expect(boxOf(home).value).toBe("Beta, but blue");
  });

  it("what he had begun is still there when the question comes back", async () => {
    const home = openHome(
      { decisions: [question({ uiSpec: steps })] },
      {
        explainDecision: async () => ({
          ok: true,
          snapshot: home.serverAfter({ decisions: [question({ uiSpec: steps, sentBackAt: Date.now() })] }),
        }),
      },
    );
    fireEvent.click(boxToTick(home));
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    fireEvent.change(home.view.getByRole("textbox", { name: "Your answer" }), { target: { value: "Beta, but blue" } });
    press(home.button("I don't understand this"));
    await settle();
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    // The box belongs to the manager again, and the words for the card are not in it.
    expect((home.view.getByRole("textbox", { name: "Message to the manager" }) as HTMLTextAreaElement).value).toBe("");

    home.news({ decisions: [question({ prompt: "Which part do people see first?", uiSpec: steps })] });
    await pause();
    expect(home.title()).toBe("Which part do people see first?");
    expect(boxToTick(home).checked).toBe(true);
    press(home.button("Something else"));
    press(home.button("Answer in my own words"));
    expect((home.view.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement).value).toBe("Beta, but blue");
  });
});

describe("a card that needs his own hands lets him do the step himself", () => {
  const prompt = "Sign in to the store account";
  const uiSpec = buildClientFallbackInteractionUiSpec({ title: prompt, summary: "", locale: "en" });
  const signIn = obstacle({ plainSummary: prompt, obstacleSummary: prompt });
  const asked = question({ taskId: "task_1", prompt, uiSpec });
  const MYSELF = /^(?:I'll do this step myself|سأقوم بهذه الخطوة بنفسي)$/;
  const session: TakeoverSession = {
    id: "tko_1",
    taskId: "task_1",
    projectId: "proj_1",
    threadId: "thr_9",
    kind: "manual_override",
    status: "human_active",
    summary: "Ship the settings page",
    instructionsAr: "",
    instructionsEn: "",
    targetUrl: null,
    browserTabId: null,
    desktopAppName: null,
    terminalId: null,
    interactionId: null,
    originalVisibility: "hidden",
    ownerNote: "",
    createdAt: NOW + 9,
    updatedAt: NOW + 9,
    resolvedAt: null,
  };

  it.each([
    ["an obstacle", { escalations: [signIn], decisions: [second] }, "thr_9"],
    ["an obstacle, in Arabic", { locale: "ar", escalations: [signIn], decisions: [second] }, "thr_9"],
    ["a question about work", { decisions: [asked, second] }, "thr_9"],
    ["an obstacle of work without a session", { escalations: [signIn], decisions: [second] }, null],
    ["an obstacle of work whose session is gone", { escalations: [signIn], decisions: [second] }, "detached_task_1"],
  ] as [string, Partial<BoardSnapshot>, string | null][])("the card where he says that it is done comes in front of %s", async (_, patch, threadId) => {
    const said = notices();
    const his = { ...session, threadId: threadId ?? "detached_task_1" };
    const home = openHome(patch, {
      takeOverTaskLive: async () => ({ session: his, threadId, stopUnconfirmed: false, snapshot: home.serverAfter({ takeoverSessions: [his] }) }),
    });
    const button = home.button(MYSELF);
    button.focus();
    press(button);
    pressAgain(button);
    await settle();
    expect(home.view.rpcCalls).toEqual([{ method: "takeOverTaskLive", input: { taskId: "task_1" } }]);
    expect(home.view.navigateCalls).toEqual(threadId === "thr_9" ? [{ method: "toThread", threadId, options: { split: true } }] : []);
    expect(home.title()).toBe("Ship the settings page");
    // Nothing opens beside the board then, and he reads why.
    expect(home.card().getByRole("status").textContent).toMatch(
      threadId === "thr_9" ? /^(?:You have control now\.|التحكم بيدك الآن\.)$/ : /^You have control now\. This work has no open chat, so do the step yourself\.$/,
    );
    expect(home.frame().contains(document.activeElement)).toBe(true);
    // The card says it all, and the second tap of the first press does not say "Done".
    pressAgain(home.button(/^(?:Done|أنهيت)$/));
    await settle();
    expect(home.sent()).toEqual([]);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });

  it("warns while the agent has not confirmed that it stopped", async () => {
    const [, , warned] = notices();
    const home = openHome(
      { escalations: [signIn] },
      { takeOverTaskLive: async () => ({ session, threadId: "thr_9", stopUnconfirmed: true, snapshot: home.serverAfter({ takeoverSessions: [session] }) }) },
    );
    press(home.button(MYSELF));
    await settle();
    expect(warned!.mock.calls.map((c) => c[0])).toEqual([expect.stringContaining("has not confirmed yet that it stopped")]);
  });

  it("stays and says so when it could not be handed over, and is not offered without work behind the question", async () => {
    const failed = vi.spyOn(toast, "error");
    const locked = openHome({ escalations: [signIn] }, { takeOverTaskLive: async () => Promise.reject(new Error("[rpc] TASK_LOCKED at takeover.ts:88")) });
    press(locked.button(MYSELF));
    await settle();
    expect(failed.mock.calls.map((c) => c[0])).toEqual(["The session could not be handed to you. Try again."]);
    expect((locked.button(MYSELF) as HTMLButtonElement).disabled).toBe(false);
    expect(locked.sent()).toEqual([]);
    locked.view.unmount();
    resetUiStateForTest();

    const free = openHome({ decisions: [question({ prompt, uiSpec })] });
    expect(free.frame().querySelector(".cc-genui-handoff")).toBeTruthy();
    expect(free.maybe(MYSELF)).toBeNull();
  });
});

describe("what stands above the answers can be used with the keys and read aloud", () => {
  const pair = agentLayout({
    type: "visual_compare",
    mode: "before_after",
    items: [
      { id: "old", label: "Old page", imagePath: "C:\\shots\\old.png", caption: "Grey" },
      { id: "new", label: "New page", imagePath: "C:\\shots\\new.png" },
    ],
  });

  it.each([
    ["en", "Two pictures to compare", "ArrowRight", "ArrowLeft"],
    ["ar", "صورتان للمقارنة", "ArrowLeft", "ArrowRight"],
  ] as const)("two pictures are tabs with a name, and the arrow keys go from one to the other (%s)", (locale, name, onward, back) => {
    const home = openHome({ locale, escalations: [obstacle({ uiSpec: pair })] });
    const tabs = within(home.card().getByRole("tablist", { name })).getAllByRole("tab");
    /** The picture in sight. Its tab is the only one that the Tab key reaches. */
    const shown = () => {
      const panel = home.card().getByRole("tabpanel");
      const its = tabs.find((tab) => tab.id && tab.id === panel.getAttribute("aria-labelledby"));
      expect(its?.getAttribute("aria-controls")).toBe(panel.id);
      expect(tabs.map((tab) => [tab.getAttribute("aria-selected"), tab.tabIndex])).toEqual(tabs.map((tab) => (tab === its ? ["true", 0] : ["false", -1])));
      return within(panel).getByRole("img").getAttribute("alt");
    };
    expect(shown()).toBe("Old page");
    tabs[0]!.focus();
    fireEvent.keyDown(tabs[0]!, { key: onward });
    expect([shown(), document.activeElement]).toEqual(["New page", tabs[1]]);
    // The other two still move the page.
    for (const key of ["ArrowDown", "ArrowUp"]) expect(fireEvent.keyDown(tabs[1]!, { key })).toBe(true);
    expect(shown()).toBe("New page");
    fireEvent.keyDown(tabs[1]!, { key: back });
    expect([shown(), document.activeElement]).toEqual(["Old page", tabs[0]]);
    expect(home.view.rpcCalls).toEqual([]);
  });

  it("what can be ticked for one point is a group with its name", () => {
    const uiSpec = agentLayout({ type: "structured_form", id: "f", fields: [{ id: "days", kind: "multiselect", label: "Which days?", options: ["Monday", "Friday"] }] });
    const home = openHome({ escalations: [obstacle({ uiSpec })] });
    const days = within(home.card().getByRole("group", { name: "Which days?" }));
    press(days.getByRole("button", { name: "Friday" }));
    expect(days.getAllByRole("button").map((day) => day.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  });

  it("a switch says what it switches, and a value with words keeps their order", () => {
    const uiSpec = agentLayout(
      { type: "metric_strip", items: [{ label: "آخر نسخة", value: "قبل 10 دقائق" }] },
      {
        type: "parameter_controls",
        id: "p",
        controls: [
          { id: "mail", kind: "toggle", label: "أرسل لي رسالة", defaultValue: true },
          { id: "keep", kind: "slider", label: "كم ننتظر", unit: "دقائق", min: 1, max: 10, defaultValue: 3 },
        ],
      },
    );
    const home = openHome({ locale: "ar", escalations: [obstacle({ uiSpec })] });
    openDetails(home);
    press(home.card().getByRole("switch", { name: "أرسل لي رسالة: مفعّل" }));
    expect(home.card().getByRole("switch", { name: "أرسل لي رسالة: معطّل" }).getAttribute("aria-checked")).toBe("false");
    // Its own words decide the direction of a value. A number alone reads the same both ways.
    for (const value of ["قبل 10 دقائق", "3 دقائق"]) {
      const shown = home.card().getByText(value);
      expect([shown.tagName, shown.closest(".cc-ltr-num")]).toEqual(["BDI", null]);
    }
  });

  it.each([
    ["en", "Something else", "Technical details"],
    ["ar", "شيء آخر", "التفاصيل التقنية"],
  ] as const)("lines of code stand only in the fold for specialists, with a name, and the keys can scroll them (%s)", (locale, more, technical) => {
    const uiSpec = agentLayout({ type: "diff_or_code_preview", title: "The change", snippet: "-old\n+new", filePath: "src/menu.ts" });
    for (const patch of [{ escalations: [obstacle({ uiSpec })] }, { decisions: [question({ uiSpec })] }]) {
      const home = openHome({ locale, ...patch });
      press(home.button(more));
      expect(home.frame().textContent).not.toMatch(/The change|\+new|menu\.ts/);
      press(home.button(technical));
      const code = home.card().getByRole("group", { name: "The change" });
      expect([code.textContent, code.tabIndex]).toEqual(["-old\n+new", 0]);
      expect(home.frame().textContent).toContain("src/menu.ts");
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a button that leaves with its press does not take the keyboard along", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 404 }));
    const outside: InteractionUiBlock = { type: "visual_compare", mode: "gallery", items: [{ id: "a", label: "Home", previewUrl: "https://pictures.example/p.png" }] };
    const home = openHome({ escalations: [obstacle({ uiSpec: agentLayout(outside) })] });
    const pressWithKeys = (name: string) => {
      home.button(name).focus();
      enter();
      expect(home.maybe(name)).toBeNull();
      expect(document.activeElement).toBe(home.frame());
    };
    pressWithKeys("Show from pictures.example");
    fireEvent.error(home.card().getByAltText("Home"));
    pressWithKeys("Retry");
  });

  it("the title of the next matter is read aloud when it comes", async () => {
    const home = openHome({ decisions: [question(), second] });
    const title = home.card().getByRole("heading", { level: 2 });
    expect(title.getAttribute("aria-live")).toBe("polite");
    press(home.button("Alpha"));
    await settle();
    // The same line on the page, with other words: only that is read aloud.
    expect(home.card().getByRole("heading", { level: 2 })).toBe(title);
    expect(title.textContent).toBe("And then?");
  });
});

describe("the card never hides where it leads", () => {
  const signIn = (targetUrl: string): InteractionUiBlock => ({
    type: "secure_handoff_action",
    kind: "login_2fa",
    title: "Sign in to the store",
    instructions: ["Sign in on the page."],
    targetUrl,
  });
  const picture = (previewUrl: string, mode: "gallery" | "before_after" = "gallery") =>
    obstacle({
      uiSpec: agentLayout({
        type: "visual_compare",
        mode,
        items: [
          { id: "old", label: "Old page", previewUrl },
          ...(mode === "before_after" ? [{ id: "new", label: "New page", previewUrl: "https://pictures.example/new.png" }] : []),
        ],
      }),
    });
  /** All pictures the page asks for, but for the icons of the projects, which are on this computer. */
  const requested = () =>
    [...document.querySelectorAll("img, video")].map((el) => el.getAttribute("src") ?? "").filter((src) => !src.includes("/http/project-icon?"));

  it("a link names its website and is not called official", () => {
    const uiSpec = agentLayout(signIn("https://play-google-login.example/signin"));
    for (const [locale, name] of [["en", "Open page"], ["ar", "فتح الصفحة"]] as const) {
      const home = openHome({ locale, escalations: [obstacle({ uiSpec })] });
      const link = home.card().getByRole("link", { name, description: "play-google-login.example" });
      expect(home.frame().textContent).not.toMatch(/official|رسمي/i);
      fireEvent.click(link);
      expect(home.view.navigateCalls).toEqual([{ method: "openUrl", url: "https://play-google-login.example/signin" }]);
      expect(home.view.rpcCalls).toEqual([]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("no link and no picture leads to an address inside his own network", () => {
    for (const address of ["http://192.168.1.1/reboot", "https://192.168.1.1/reboot", "http://localhost:3000/", "javascript:alert(1)"]) {
      const home = openHome({ decisions: [question({ uiSpec: agentLayout(signIn(address)) })] });
      expect(home.card().getByText("Sign in on the page.")).toBeTruthy();
      expect(home.card().queryAllByRole("link")).toEqual([]);
      home.view.unmount();
      resetUiStateForTest();

      const shown = openHome({ escalations: [picture(address)] });
      expect(requested()).toEqual([]);
      expect(shown.maybe(/^Show from/)).toBeNull();
      shown.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a picture from another website is requested only after a click that names it", () => {
    for (const mode of ["gallery", "before_after"] as const) {
      const home = openHome({ escalations: [picture("https://tracker.example/p.png?project=alpha", mode)] });
      expect(requested()).toEqual([]);
      press(home.button("Show from tracker.example"));
      expect(requested()).toEqual(["https://tracker.example/p.png?project=alpha"]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("a picture that becomes one of another website under the open card asks again", async () => {
    const home = openHome({ escalations: [picture("https://pictures.example/old.png")] });
    press(home.button("Show from pictures.example"));
    expect(requested()).toEqual(["https://pictures.example/old.png"]);
    home.news({ escalations: [picture("https://tracker.example/p.png")] });
    expect(requested()).toEqual([]);
    // A click that was meant for the first website does not ask the second one either.
    press(home.button("Show from tracker.example"));
    expect(requested()).toEqual([]);
    await pause();
    press(home.button("Show from tracker.example"));
    expect(requested()).toEqual(["https://tracker.example/p.png"]);
  });

  it("a picture that is on this computer needs no other website", () => {
    const uiSpec = agentLayout({
      type: "visual_compare",
      mode: "gallery",
      items: [{ id: "a", label: "Home", imagePath: "C:\\shots\\home.png", previewUrl: "https://tracker.example/p.png" }],
    });
    openHome({ escalations: [obstacle({ uiSpec })] });
    expect(requested()).toEqual([buildPreviewImageUrl("C:\\shots\\home.png")]);
  });
});

describe("the pictures he chooses by", () => {
  const file = "C:\\shots\\home.png";
  const GONE = "This file was not found. It may have been moved or deleted.";
  const busy = design("busy", "Busy", { concept: "Many panels", palette: ["#7c2d12"], tradeoffs: "Harder to read", previewPath: "C:\\shots\\busy.png" });
  const calm = design("calm", "Calm", { concept: "One column", palette: ["#0f766e", "#f8fafc"], uxStrengths: "Easy to read", recommended: true, previewPath: file });
  const designQuestion = (designOptions: DesignOption[] = [busy, calm], patch: Partial<DecisionCard> = {}) =>
    question({
      prompt: "Which look do you like?",
      category: "design",
      blocking: false,
      choices: designOptions.map((o) => o.title),
      recommendedChoices: ["Calm"],
      appliedChoice: "Calm",
      designOptions,
      // He is asked for a day. After that it is a decision of the team that he can change.
      createdAt: Date.now(),
      ...patch,
    });
  /** The routes of a plugin answer the one method they are registered for; Cloudroom says 404 to any other. */
  const answersWith = (status: number) =>
    vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => new Response("{}", { status: (init?.method ?? "GET") === "GET" ? status : 404 }));
  const large = (home: Home, name = "Calm") => within(home.view.getByRole("dialog", { name }));

  it("every design shows its picture, its words and its colours, the recommended one first", async () => {
    for (const [locale, recommended, begun, choose] of [
      ["en", "Choose this (our suggestion)", "The team started with this one", "Choose: Busy"],
      ["ar", "اختر هذا (اقتراحنا)", "بدأ الفريق بهذا", "اختر: Busy"],
    ] as const) {
      // Without a picture of its own, a design gets a sketch of its layout.
      const home = openHome({ locale, decisions: [designQuestion([busy, calm, design("plain", "Plain")])] });
      const items = home.card().getAllByRole("listitem");
      const pictures = items.map((item) => within(item).getByRole("img"));
      expect(pictures.map((picture) => picture.getAttribute("alt"))).toEqual(["Calm", "Busy", "Plain"]);
      expect(pictures.map((picture) => picture.getAttribute("src"))).toEqual([
        buildPreviewImageUrl(file),
        buildPreviewImageUrl("C:\\shots\\busy.png"),
        expect.stringMatching(/^data:image\/svg/),
      ]);
      // On a phone both designs and their buttons are in sight at once: nothing stands between a picture and its button.
      const buttons = items.map((item) => within(item).getAllByRole("button").at(-1)!);
      expect(pictures.map((picture) => picture.closest(".cc-design-preview-wrap")!.nextElementSibling)).toEqual(buttons);
      expect(items[0]!.textContent).toContain("One column");
      expect(items.map((item) => item.textContent!.includes(recommended))).toEqual([true, false, false]);
      expect(items.map((item) => item.textContent!.includes(begun))).toEqual([true, false, false]);
      const colours = items.map((item) => [...item.querySelectorAll<HTMLElement>(".cc-swatch-dot")].map((dot) => dot.title));
      expect(colours).toEqual([["#0f766e", "#f8fafc"], ["#7c2d12"], []]);
      press(home.button(choose));
      await settle();
      expect(home.view.rpcCalls).toEqual([{ method: "holdOwnerAction", input: answered("dec_1", "Busy") }]);
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it.each([
    ["en", "Something else", "Wait for me", "Nothing is built until you choose"],
    ["ar", "شيء آخر", "انتظروني", "لا يُبنى شيء حتى تختار"],
  ] as const)("one press has them wait for his choice, and taken back it asks him as before (%s)", async (locale, other, wait, note) => {
    const home = openHome({ locale, decisions: [designQuestion()] });
    expect(home.maybe(new RegExp(`^${wait}`))).toBeNull();
    press(home.button(other));
    // This one says that the work goes on without the picture, and stops it.
    expect(home.maybe(locale === "ar" ? /^أكملوا من دون هذا/ : /^Go on without this/)).toBeNull();
    const way = home.button(new RegExp(`^${wait}`));
    expect(way.textContent).toContain(note);
    press(way);
    await settle();
    expect(home.sent()).toEqual([{ ...written("dec_1", wait), pressed: { meant: "wait", matter: "none" } }]);
    home.takeBack(heldKey.answer("dec_1"));
    await settle();
    expect(home.button(locale === "ar" ? /^اختر: Busy/ : /^Choose: Busy/)).toBeTruthy();
    expect(home.view.queryByText(wait, { selector: "bdi" })).toBeNull();
  });

  const waited = (manualAnswer: string, patch: Partial<DecisionCard> = {}) =>
    designQuestion([busy, calm], {
      status: "answered",
      answer: `Manual: ${manualAnswer}`,
      manualAnswer,
      answeredAt: Date.now(),
      pressed: { meant: "wait", matter: "none" },
      taskId: "task_1",
      ...patch,
    });
  const waiting = [boardTask({ stage: "backlog" })];
  /** Anywhere on the page: what is decided stands below what waits for him. */
  const onPage = (home: Home, name: string | RegExp) => home.view.getByRole("button", { name });

  it.each([
    ["en", "Decided recently", "Wait for me", "Add the reason", "Change the reason", "Send", "Send it as it is", "You chose: ", "I send a picture tomorrow"],
    ["ar", "تقرّر مؤخراً", "انتظروني", "أضف السبب", "غيّر السبب", "إرسال", "أرسله كما هو", "اخترت: ", "سأرسل صورة غداً"],
  ] as const)("he adds the reason afterwards, if he wants (%s)", async (locale, fold, wait, add, change, send, asItIs, chose, words) => {
    const home = openHome({ locale, tasks: waiting, decisions: [waited(wait)] });
    press(onPage(home, fold));
    press(onPage(home, new RegExp(`${wait}$`)));
    press(onPage(home, add));
    expect(home.view.getAllByText(wait, { selector: "bdi" }).at(-1)!.parentElement!.textContent).toBe(`${chose}${wait}`);
    // Without a word nothing changes, and nothing is sent once more.
    fireEvent.click(home.view.getByRole("button", { name: asItIs }));
    await settle();
    expect(home.view.rpcCalls).toEqual([]);

    press(onPage(home, add));
    fireEvent.change(boxOf(home), { target: { value: words } });
    fireEvent.click(home.view.getByRole("button", { name: send }));
    await settle();
    const wanted = { ...written("dec_1", words), pressed: { meant: "wait", matter: "none" } };
    expect(home.sent()).toEqual([wanted]);
    (document.activeElement as HTMLElement | null)?.blur();
    home.takeBack(heldKey.answer("dec_1"));
    await settle();
    // The board leads him there itself, this page alone does not.
    press(onPage(home, fold));
    press(onPage(home, new RegExp(`${wait}$`)));
    await settle();
    expect(boxOf(home).value).toBe(words);
    fireEvent.click(home.view.getByRole("button", { name: send }));
    await settle();
    expect(home.sent()).toEqual([wanted, wanted]);

    home.view.unmount();
    resetUiStateForTest();
    const later = openHome({ locale, tasks: waiting, decisions: [waited(words)] });
    press(onPage(later, fold));
    press(onPage(later, new RegExp(`${words}$`)));
    expect(later.view.queryByRole("button", { name: add })).toBeNull();
    expect(onPage(later, change)).toBeTruthy();
  });

  it("offers no reason where he has chosen, and none that would stop work he has started since", () => {
    for (const [card, stage] of [
      [waited("Wait for me"), "doing"],
      [waited("Busy is fine", { pressed: undefined }), "backlog"],
    ] as const) {
      const home = openHome({ decisions: [card], tasks: [boardTask({ stage })] });
      press(onPage(home, "Decided recently"));
      press(onPage(home, /^Which look/));
      expect(onPage(home, "Choose: Busy")).toBeTruthy();
      expect(home.view.queryByRole("button", { name: "Add the reason" })).toBeNull();
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("only a look can wait like that, and one that is decided has nothing to wait for", () => {
    const plain = openHome({ decisions: [question()] });
    press(plain.button("Something else"));
    expect(plain.maybe(/^Wait for me/)).toBeNull();
    expect(plain.maybe(/^Go on without this/)).toBeTruthy();
    plain.view.unmount();
    resetUiStateForTest();
    const noWords = openHome({ decisions: [designQuestion([busy, calm], { allowManual: false })] });
    if (noWords.maybe("Something else")) press(noWords.button("Something else"));
    expect(noWords.maybe(/^Wait for me/)).toBeNull();
  });

  it("what speaks for and against a design is one press away", () => {
    const home = openHome({ decisions: [designQuestion()] });
    expect(home.frame().textContent).not.toContain("Harder to read");
    press(home.button("What does each option mean?"));
    expect(home.card().getByText("Easy to read").parentElement!.textContent).toBe("For: Easy to read");
    expect(home.card().getByText("Harder to read").parentElement!.textContent).toBe("Against: Harder to read");
  });

  it("a picture that does not load says why and can be asked for again", async () => {
    const asked = answersWith(404);
    const uiSpec = agentLayout({
      type: "visual_compare",
      mode: "before_after",
      items: [
        { id: "old", label: "Before", imagePath: file },
        { id: "new", label: "After", imagePath: "C:\\shots\\new.png" },
      ],
    });
    for (const [locale, reason, again] of [["en", GONE, "Retry"], ["ar", "لم نجد هذا الملف. ربما نُقل أو حُذف.", "إعادة المحاولة"]] as const) {
      const home = openHome({ locale, escalations: [obstacle({ uiSpec })] });
      fireEvent.error(home.card().getByAltText("Before"));
      expect(await home.view.findByText(reason)).toBeTruthy();
      expect(home.card().queryByAltText("Before")).toBeNull();
      expect(home.card().getByAltText("After")).toBeTruthy();
      await pause();
      press(home.button(again));
      expect(home.card().getByAltText("Before").getAttribute("src")).toBe(`${buildPreviewImageUrl(file)}&r=1`);
      home.view.unmount();
      resetUiStateForTest();
    }
    // One byte tells the reason, and the answer does not keep its connection.
    expect(new Headers(asked.mock.calls[0]![1]?.headers).get("range")).toBe("bytes=0-0");
    expect((await asked.mock.results[0]!.value).bodyUsed).toBe(true);
  });

  it("a type or size that cannot be shown is not reported as a connection problem", async () => {
    answersWith(400);
    const home = openHome({ decisions: [designQuestion()] });
    fireEvent.error(home.card().getByAltText("Calm"));
    expect(await home.view.findByText("This type or size of picture cannot be shown.")).toBeTruthy();
  });

  it("a missing design file is named as missing, not replaced by our own sketch, and decides nothing", async () => {
    answersWith(404);
    const home = openHome({ decisions: [designQuestion()] });
    fireEvent.error(home.card().getByAltText("Calm"));
    expect(await home.view.findByText(GONE)).toBeTruthy();
    expect(home.card().queryByAltText("Calm")).toBeNull();
    expect(home.maybe("Zoom Calm")).toBeNull();
    await pause();
    press(home.button("Retry"));
    expect(home.button("Zoom Calm")).toBeTruthy();
    await settle();
    expect(home.view.rpcCalls).toEqual([]);
  });

  it("only a sketch of ours says that it is one, in plain words, and a press on any picture shows it large", () => {
    for (const [locale, sketch, zoom] of [["en", "Rough sketch", "Zoom"], ["ar", "رسم تقريبي", "تكبير معاينة"]] as const) {
      const home = openHome({ locale, decisions: [designQuestion([busy, calm, design("plain", "Plain")])] });
      const [first, second, plain] = home.card().getAllByRole("listitem");
      for (const own of [first!, second!]) expect(own.querySelector(".cc-preview-badge")).toBeNull();
      expect(within(plain!).getByText(sketch)).toBeTruthy();
      for (const title of ["Calm", "Busy", "Plain"]) {
        const picture = home.card().getByAltText(title);
        const opener = home.button(`${zoom} ${title}`);
        // The button lies over the picture itself, not somewhere beside it.
        expect(opener.parentElement).toBe(picture.parentElement);
        fireEvent.click(opener);
        expect(large(home, title).getByAltText(title).getAttribute("src")).toBe(picture.getAttribute("src"));
        fireEvent.keyDown(window, { key: "Escape" });
      }
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it.each(["load", "error"] as const)("a picture moves the buttons when it arrives late or not at all, so a tap under way does not choose (%s)", async (end) => {
    answersWith(404);
    const home = openHome({ decisions: [designQuestion()] });
    await pause();
    fireEvent[end](home.card().getByAltText("Calm"));
    press(home.button("Choose: Calm"));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button("Choose: Calm"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Calm")]);
  });

  it("the enlarged picture can be chosen, and looking at it decides nothing", async () => {
    for (const [locale, zoom, choose, close] of [
      ["en", "Zoom Calm", "Choose this", "Close"],
      ["ar", "تكبير معاينة Calm", "اختر هذا", "إغلاق"],
    ] as const) {
      const home = openHome({ locale, decisions: [designQuestion(undefined, { blocking: true }), { ...second, createdAt: Date.now() + 1 }] });
      const opener = home.button(zoom);
      const leave = [
        () => fireEvent.click(large(home).getByRole("button", { name: close })),
        () => fireEvent.keyDown(window, { key: "Escape" }),
        () => {
          const beside = home.view.getByRole("dialog").parentElement!;
          fireEvent.mouseDown(beside);
          fireEvent.click(beside);
        },
      ];
      for (const go of leave) {
        opener.focus();
        fireEvent.click(opener);
        expect(large(home).getByAltText("Calm").getAttribute("src")).toBe(buildPreviewImageUrl(file));
        expect(home.view.getByRole("dialog").contains(document.activeElement)).toBe(true);
        go();
        expect(home.view.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      }
      await settle();
      expect(home.view.rpcCalls).toEqual([]);

      fireEvent.click(opener);
      fireEvent.click(large(home).getByRole("button", { name: choose }));
      await settle();
      expect(home.view.rpcCalls).toEqual([{ method: "holdOwnerAction", input: answered("dec_1", "Calm") }]);
      expect(home.view.queryByRole("dialog")).toBeNull();
      expect(home.title()).toBe("And then?");
      home.view.unmount();
      resetUiStateForTest();
    }
  });

  it("the second click of a double click chooses nothing: neither in the large picture nor under it", async () => {
    const home = openHome({ decisions: [designQuestion()] });
    press(home.button("Zoom Calm"));
    pressAgain(large(home).getByRole("button", { name: "Choose this" }));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(large(home).getByRole("button", { name: "Close" }));
    pressAgain(home.button("Choose: Busy"));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(home.button("Choose: Busy"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Busy")]);
  });

  it("the large picture is always the one of the design he would choose", async () => {
    const other = "C:\\shots\\home-2.png";
    const home = openHome({ decisions: [designQuestion()] });
    fireEvent.click(home.button("Zoom Calm"));
    home.news({ decisions: [designQuestion([busy, { ...calm, previewPath: other }])] });
    expect(large(home).getByAltText("Calm").getAttribute("src")).toBe(buildPreviewImageUrl(other));
    press(large(home).getByRole("button", { name: "Choose this" }));
    await settle();
    expect(home.sent()).toEqual([]);

    home.news({ decisions: [designQuestion([busy, { ...calm, title: "Warm" }])] });
    expect(home.view.queryByRole("dialog")).toBeNull();
    expect(home.card().getByRole("status").textContent).toBe("The options changed. Choose again.");
    expect(home.view.rpcCalls).toEqual([]);
    fireEvent.click(home.button("Zoom Warm"));
    expect(home.card().queryByRole("status")).toBeNull();
  });

  it("a design that costs money asks once more, from the card and from the large picture", async () => {
    const studio = design("studio", "Studio", { concept: "Buy the font licence for 90 USD", previewPath: "C:\\shots\\studio.png" });
    const home = openHome({ decisions: [designQuestion([calm, studio])] });
    for (const go of [
      () => fireEvent.click(home.button("Choose: Studio")),
      () => {
        fireEvent.click(home.button("Zoom Studio"));
        fireEvent.click(large(home, "Studio").getByRole("button", { name: "Choose this" }));
      },
    ]) {
      go();
      const asked = home.card().getByRole("group", { name: "Confirm" });
      expect(asked.textContent).toContain("Buy the font licence for 90 USD");
      expect(home.view.rpcCalls).toEqual([]);
      fireEvent.click(home.button("Back"));
    }
    fireEvent.click(home.button("Choose: Studio"));
    fireEvent.click(home.button("Yes, do it"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Studio")]);
  });
});

describe("until the team has his answer he can take it back", () => {
  type Patch = { uiSpec?: InteractionUiSpec; choices?: string[] };
  type Kind = [string, (patch?: Patch) => Partial<BoardSnapshot>, string, string];
  const kinds: Kind[] = [
    ["a question", (patch) => ({ decisions: [question(patch), second] }), heldKey.answer("dec_1"), "dec_1"],
    ["an obstacle", (patch) => ({ escalations: [obstacle(patch)], decisions: [{ ...second, blocking: false, taskId: "task_1" }, second] }), heldKey.solution("esc_1"), "esc_1"],
  ];
  /** He answers with an option and with words of his. */
  const PROOF = "I'll attach the proof";
  const withProof = async (home: Home, words: string) => {
    press(home.button(PROOF));
    fireEvent.change(boxOf(home), { target: { value: words } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
  };

  it.each(kinds)("%s he takes back stands in front again with everything he had set, and no notice says anything", async (_, card, key) => {
    const said = notices();
    const home = openHome(card({ uiSpec: steps("A backup exists") }));
    const title = home.title();
    setAll(home);
    press(home.button(/^Beta/));
    await settle();
    expect(home.title()).toBe("And then?");
    home.takeBack(key);
    expect(home.title()).toBe(title);
    expectAllSet(home);
    expect(home.frame().contains(document.activeElement)).toBe(true);
    await pause();
    press(home.button(/^Beta/));
    await settle();
    expect(home.sent()).toHaveLength(2);
    expect(home.sent()[1]).toEqual(home.sent()[0]);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });

  it.each(kinds)("his words for %s are in the box again, together with the answer they went out with", async (_, card, key) => {
    const home = openHome(card({ choices: [PROOF, "Beta"] }));
    const title = home.title();
    await withProof(home, "It is the green folder");
    expect(managerBox(home).value).toBe("");
    home.takeBack(key);
    expect(home.title()).toBe(title);
    expect(boxOf(home).value).toBe("It is the green folder");
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(home.sent()).toHaveLength(2);
    expect(home.sent()[1]).toEqual(home.sent()[0]);
  });

  it.each(kinds)("%s that did not reach the team waits for him with his words, and does not pull him away from the next one", async (_, card, key) => {
    const home = openHome(card({ choices: [PROOF, "Beta"] }));
    const title = home.title();
    await withProof(home, "It is the green folder");
    home.fail(key);
    expect(home.title()).toBe("And then?");
    expect(managerBox(home).value).toBe("");
    await pause();
    turnTo(home, title);
    expect(boxOf(home).value).toBe("It is the green folder");

    // He has the page try it again, with a button outside the card. So his words are on their way once more.
    boxOf(home).blur();
    home.news({ heldActions: [heldRow(key)] });
    expect(home.title()).toBe("And then?");
    expect(managerBox(home).value).toBe("");
    home.takeBack(key);
    expect(home.title()).toBe(title);
    expect(boxOf(home).value).toBe("It is the green folder");
  });

  it.each(kinds)("nothing he had set or written for %s is left once the team has it", async (_, card, key, id) => {
    const home = openHome(card({ uiSpec: steps("A backup exists"), choices: [PROOF, "Beta"] }));
    const title = home.title();
    setAll(home);
    await withProof(home, "It is the green folder");
    home.carryOut(id);
    expect([keptState.get(key), keptState.get(`words for ${key}`)]).toEqual([undefined, undefined]);
    // The same is asked anew.
    home.news(card({ uiSpec: steps("A backup exists"), choices: [PROOF, "Beta"] }));
    turnTo(home, title);
    expect(boxToTick(home, /A backup exists/).checked).toBe(false);
    expect((home.card().getByLabelText("Campaign name") as HTMLInputElement).value).toBe("");
    fireEvent.click(home.button(PROOF));
    expect(boxOf(home).value).toBe("");
  });

  it.each([
    ["taken", "en", "You decided this a moment ago, and that decision counts."],
    ["taken", "ar", "قررت هذا قبل لحظات، وذلك القرار هو الذي يُنفَّذ."],
    ["settled", "en", "This was settled before. Nothing is left for you to do."],
    ["settled", "ar", "انتهى هذا الأمر من قبل، ولم يبقَ لك فيه شيء."],
  ] as const)("hears it when his press came too late: %s (%s)", async (outcome, locale, text) => {
    const [success, info, warning, error] = notices();
    const home = openHome(
      { locale, decisions: [question()] },
      { holdOwnerAction: async () => ({ outcome, snapshot: home.serverAfter({ decisions: [question({ status: "answered", answeredAt: NOW })] }) }) },
    );
    press(home.button(/^Beta/));
    await settle();
    expect(info!.mock.calls.map((call) => call[0])).toEqual([text]);
    for (const spy of [success, warning, error]) expect(spy).not.toHaveBeenCalled();
    expect(home.view.queryByRole("region", { name: /^(?:Needs you|يحتاجك)$/ })).toBeNull();
  });
});

describe("an answer that needs a word of his", () => {
  const THURSDAY = "الخميس 9 مساءً";
  const TIME = "أسمح بالقياس في الموعد الذي أكتبه";

  it.each([
    [TIME, THURSDAY],
    ["عندي إثبات وسأرفقه", "هو في المجلد الأخضر"],
    ["سأزوّدكم بنص معتمد منفصل", "أرسله لكم غداً"],
  ])("«%s» opens the writing box, and both go out together", async (choice, words) => {
    const cards: [Partial<BoardSnapshot>, unknown][] = [
      [{ decisions: [question({ choices: [choice, "لا"], recommendedChoices: [] })] }, { kind: "answer", id: "dec_1", selectedChoices: [choice], manualAnswer: words }],
      [{ escalations: [obstacle({ choices: [choice, "لا"], recommendedAction: "" })] }, { kind: "solution", id: "esc_1", choice, manualGuidance: words }],
    ];
    for (const [patch, input] of cards) {
      const home = openHome({ locale: "ar", ...patch });
      const line = choice.endsWith("وسأرفقه") ? "تكتب لنا أين نجد الملف" : "تكمله بكلماتك";
      expect(effectsOf(home.button(choice))).toContain(line);
      expect(effectsOf(home.button("لا"))).not.toContain(line);
      press(home.button(choice));
      await settle();
      expect(home.sent()).toEqual([]);
      expect(document.activeElement).toBe(boxOf(home));
      fireEvent.change(boxOf(home), { target: { value: words } });
      fireEvent.keyDown(boxOf(home), { key: "Enter" });
      await settle();
      expect(home.sent()).toEqual([input]);
      startAnew();
    }
  });

  describe("an answer that promises a file", () => {
    const managed = { projects: [{ ...atlas, gmThreadId: "thr_gm" }] };
    const chat = { method: "toThread", threadId: "thr_gm", options: { split: true } };

    it.each([
      ["ar", "سأرفق الصورة التي وعدت بها", "تُفتح محادثة المدير لترفق الملف فيها"],
      ["ar", "سأقدّم صورة لبو سالم", "تُفتح محادثة المدير لترفق الملف فيها"],
      ["en", "I have a picture and will attach it", "The manager's chat opens, and you attach the file there"],
      ["en", "I'll send you the photo", "The manager's chat opens, and you attach the file there"],
    ] as const)("says where the file goes, and one press sends it and leads there (%s, %s)", async (locale, choice, line) => {
      const home = openHome({ locale, ...managed, decisions: [question({ choices: [choice, "Beta"], recommendedChoices: [] })] });
      expect(effectsOf(home.button(choice))).toBe(line);
      expect(effectsOf(home.button("Beta"))).toBe("");
      press(home.button(choice));
      await settle();
      expect(home.sent()).toEqual([answered("dec_1", choice)]);
      expect(home.view.navigateCalls).toEqual([chat]);
    });

    it.each([
      ["ar", "عندي إثبات وسأرفقه", "سيحدث بعد التأكيد: يصل جوابك وتُفتح محادثة المدير لترفق الملف فيها", "نعم، نفّذه"],
      ["en", "I have the licence and will attach it", "After you confirm: your answer goes out, the manager's chat opens, and you attach the file there", "Yes, do it"],
    ] as const)("after the second question he hears that too, and only the yes leads there (%s)", async (locale, choice, effect, yes) => {
      const home = openHome({ locale, ...managed, decisions: [question({ choices: [choice, "Beta"], recommendedChoices: [], ownerGate: "legal_or_policy" })] });
      press(home.button(choice));
      await settle();
      expect(home.card().getByRole("group", { name: /^(?:Confirm|تأكيد)$/ }).textContent).toContain(effect);
      expect(home.view.navigateCalls).toEqual([]);
      await pause();
      press(home.button(yes));
      await settle();
      expect(home.sent()).toEqual([answered("dec_1", choice)]);
      expect(home.view.navigateCalls).toEqual([chat]);
    });

    it("stays on the page when the answer did not go out", async () => {
      notices();
      const home = openHome(
        { ...managed, decisions: [question({ choices: ["I'll attach the picture", "Beta"], recommendedChoices: [] })] },
        { holdOwnerAction: async () => Promise.reject(new Error("no")) },
      );
      press(home.button("I'll attach the picture"));
      await settle();
      expect(home.view.navigateCalls).toEqual([]);
    });

    it("asks where the file is as long as the manager has no chat", () => {
      const home = openHome({ locale: "ar", decisions: [question({ choices: ["سأرفق الصورة"], recommendedChoices: [] })] });
      expect(effectsOf(home.button("سأرفق الصورة"))).toBe("تكتب لنا أين نجد الملف");
      press(home.button("سأرفق الصورة"));
      expect(document.activeElement).toBe(boxOf(home));
    });

    it.each(["سأرسل لكم الموعد غداً", "لن أرفق شيئاً", "سأكتب النص", "I will write the text", "I won't attach anything", "Attach the picture to the release", "أرفقوا الصورة مع الإصدار"])(
      "«%s» promises no file",
      (choice) => {
        const home = openHome({ locale: "ar", ...managed, decisions: [question({ choices: [choice, "Beta"], recommendedChoices: [] })] });
        expect(effectsOf(home.button(choice))).not.toMatch(/ملف/);
      },
    );
  });

  it("the box is told what he chose, and can send it as it is", async () => {
    const board: BoardSnapshot = {
      ...emptyBoardSnapshot(NOW),
      locale: "ar",
      updatedAt: NOW,
      projects: [atlas],
      tasks: [boardTask()],
      decisions: [question({ choices: [TIME, "لا"], recommendedChoices: [] })],
    };
    const holdOwnerAction = vi.fn(async (_: OwnerAct) => ({ outcome: "held", snapshot: board }));
    let target: ReplyTarget | null = null;
    applySnapshot(board, { source: "rpc" });
    const Cards = () => (
      <OwnerCards
        items={ownerQueue(board).waiting}
        snapshot={board}
        locale="ar"
        onOpenTask={vi.fn()}
        onReply={(next) => void (target = typeof next === "function" ? next(target) : next)}
        label="يحتاجك"
      />
    );
    const view = renderSlot({ component: Cards }, {}, { pluginId: "executive-center", rpc: { holdOwnerAction } as never });
    press(view.getByRole("button", { name: TIME }));
    expect(target).toMatchObject({ key: "decision_dec_1", chosen: TIME, limit: FIELD_LIMITS.decisionAnswer });
    await act(async () => void (await target!.send("")));
    expect(holdOwnerAction.mock.calls).toEqual([[answered("dec_1", TIME)]]);
  });

  it("asks once more when it is one of the 5 matters, and repeats the answer and his words", async () => {
    const choice = "I'll set the amount, then buy the Pro plan";
    const home = openHome({ decisions: [question({ choices: [choice, "No"], recommendedChoices: [] })] });
    expect(effectsOf(home.button(choice))).toBe("You add a few words We ask you once more before it happens");
    press(home.button(choice));
    fireEvent.change(boxOf(home), { target: { value: "20 USD a month" } });
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    expect(home.sent()).toEqual([]);
    const confirm = home.card().getByRole("group", { name: "Confirm" }).textContent;
    for (const text of [choice, "20 USD a month"]) expect(confirm).toContain(text);
    await pause();
    press(home.button("Yes, pay"));
    await settle();
    expect(home.sent()).toEqual([{ kind: "answer", id: "dec_1", selectedChoices: [choice], manualAnswer: "20 USD a month", pressed: { meant: "yes", matter: "financial_spend" } }]);
  });

  it("what the server has marked counts, and nothing opens where only the options are taken", async () => {
    const choices = ["I'll write the time", "Beta"];
    const cases: [Partial<DecisionCard>, string, boolean][] = [
      [{ needsWords: ["Beta"] }, "Beta", true],
      [{ needsWords: [] }, "I'll write the time", false],
      [{ allowManual: false }, "I'll write the time", false],
    ];
    for (const [patch, name, opens] of cases) {
      const home = openHome({ decisions: [question({ choices, recommendedChoices: [], ...patch })] });
      press(home.button(name));
      await settle();
      expect(home.sent()).toEqual(opens ? [] : [answered("dec_1", name)]);
      expect(home.view.queryByRole("textbox", { name: "Your answer" }) !== null).toBe(opens);
      startAnew();
    }
  });
});

describe("what an answer does stands under it before he presses it", () => {
  const LINE = "This work waits until you come back to it, the rest goes on";

  it("an answer that stops the work says so, but only where work stands behind it", () => {
    const cases: [string, Partial<BoardSnapshot>, string, boolean][] = [
      ["an obstacle", { escalations: [obstacle({ choices: ["Keep the task on hold until I ask", "Beta"] })] }, "Keep the task on hold until I ask", true],
      ["the other answer", { escalations: [obstacle({ choices: ["Keep the task on hold until I ask", "Beta"] })] }, "Beta", false],
      ["a question about work", { decisions: [question({ taskId: "task_1", choices: ["Stop this task for now", "Beta"] })] }, "Stop this task for now", true],
      ["a question about nothing that runs", { decisions: [question({ choices: ["Stop this task for now", "Beta"] })] }, "Stop this task for now", false],
      ["marked by the server", { decisions: [question({ taskId: "task_1", choices: ["Alpha", "Beta"], stopsWork: ["Beta"] })] }, "Beta", true],
      ["not marked by the server", { decisions: [question({ taskId: "task_1", choices: ["Stop this task for now", "Beta"], stopsWork: [] })] }, "Stop this task for now", false],
    ];
    for (const [what, board, name, stops] of cases) {
      const home = openHome(board);
      expect(effectsOf(home.button(name)).includes(LINE), what).toBe(stops);
      startAnew();
    }
  });

  it.each([
    ["en", "Something else", "Go on without this", (work: string) => `“${work}” waits until you come back to it, the rest goes on`, "Only this matter waits, the rest goes on"],
    ["ar", "شيء آخر", "أكملوا من دون هذا", (work: string) => `ينتظر «${work}» عودتك، ويستمر الباقي`, "ينتظر هذا الأمر وحده، ويستمر الباقي"],
  ] as const)("to go on without it names what is left out and does not say that everything stops (%s)", (locale, more, name, line, alone) => {
    for (const taskId of ["task_1", null]) {
      const home = openHome({ locale, decisions: [question({ taskId })] });
      press(home.button(more));
      expect(effectsOf(home.button(name))).toBe(taskId ? line(isolated(taskName(boardTask()))) : alone);
      startAnew();
    }
  });

  it("a matter that asks once more says so beforehand, in his language, and an ordinary one says nothing", () => {
    for (const [locale, buy, menu, line] of [
      ["en", "Buy the Pro plan for 20 USD a month", "Fix the menu", "We ask you once more before it happens"],
      ["ar", "شراء خطة Pro مقابل 20 دولاراً", "إصلاح القائمة", "نسألك مرة ثانية قبل التنفيذ"],
    ] as const) {
      const home = openHome({ locale, decisions: [question({ choices: [buy, menu], recommendedChoices: [] })] });
      expect([effectsOf(home.button(buy)), effectsOf(home.button(menu))]).toEqual([line, ""]);
      startAnew();
    }
  });

  it("a yes that nobody has looked at yet is asked about once more, without a line that says it costs or publishes something", async () => {
    const home = openHome({ decisions: [question({ prompt: "May we switch on the second computer?", category: "approval", choices: ["Yes", "No"], recommendedChoices: [] })] });
    expect(["Yes", "No"].map((name) => effectsOf(home.button(name)))).toEqual(["", ""]);
    expect(home.card().queryByText("We ask you once more before it happens")).toBeNull();
    press(home.button("Yes"));
    await settle();
    expect(home.sent()).toEqual([]);
    expect(home.card().getByRole("group", { name: "Confirm" })).toBeTruthy();
  });
});

describe("a card with much on it stays easy to look at", () => {
  const names = (home: Home) => home.card().getAllByRole("button").map((b) => b.querySelector(".cc-answer-title")?.textContent).filter(Boolean);
  const chip = (id: string, label: string, intent: "continue" | "recheck") =>
    agentLayout({ type: "quick_reply_chips", chips: [{ id, label, value: `${label}, I looked at it`, intent }] });
  const crowded = (uiSpec?: InteractionUiSpec) =>
    obstacle({ researchStatus: "ready", researchSolutions: [solution(1, "Open the port"), solution(2, "Use a bastion", true), solution(3, "Wait a day")], ...(uiSpec ? { uiSpec } : {}) });

  it.each([
    ["en", "More answers (3)"],
    ["ar", "خيارات أخرى (3)"],
  ] as const)("of many answers the best 3 stand there, the others after one press, and each of them sends itself (%s)", async (locale, more) => {
    const home = openHome({ locale, escalations: [crowded(chip("own", "The port is open", "continue"))] });
    expect(names(home)).toEqual(["Use a bastion", "Open the port", "Wait a day"]);
    press(home.button(more));
    expect(names(home)).toEqual(["Use a bastion", "Open the port", "Wait a day", "Alpha", "Beta", "The port is open"]);
    press(home.button(/^Beta/));
    await settle();
    expect(home.sent()).toEqual([resolved("esc_1", "Beta")]);
  });

  it.each([
    ["en", "Details that help you decide", "First tick the boxes above"],
    ["ar", "تفاصيل تساعدك على القرار", "ضع أولاً العلامات أعلاه"],
  ] as const)("says first what is wanted of him: the numbers and boxes of the team stand folded below the answers (%s)", (locale, fold, first) => {
    const uiSpec = agentLayout(
      { type: "summary_header", title: "The policy", subtitle: "It counts from the day we publish it." },
      { type: "metric_strip", items: [{ label: "Points", value: "65" }] },
      { type: "callout_banner", tone: "info", title: "Who looks after the data", body: "You do, from that day on." },
      { type: "checklist_gate", id: "c", title: "What we do then", items: [{ id: "k1", label: "We put it on the page" }] },
    );
    const home = openHome({ locale, decisions: [question({ recommendation: "We suggest Alpha.", uiSpec })] });
    for (const text of ["It counts from the day we publish it.", "65", "Who looks after the data", "We put it on the page"]) {
      expect(home.card().queryByText(text), text).toBeNull();
    }
    expect(home.frame().textContent).toContain("We suggest Alpha.");
    const at = [...home.frame().querySelectorAll("button")].map((b) => b.textContent);
    expect(at.findIndex((name) => name === fold)).toBeGreaterThan(at.findIndex((name) => name?.startsWith("Beta")));
    // Nothing on the answers speaks of a tick that is not needed.
    expect(home.frame().textContent).not.toContain(first);
    press(home.button(fold));
    for (const text of ["It counts from the day we publish it.", "65", "Who looks after the data", "We put it on the page"]) {
      expect(home.card().getByText(text), text).toBeTruthy();
    }
  });

  it.each([
    ["en", "First tick the boxes above"],
    ["ar", "ضع أولاً العلامات أعلاه"],
  ] as const)("ticks that an answer needs stand above it, the answer says so and waits for them; the others do not (%s)", async (locale, first) => {
    const uiSpec = agentLayout({
      type: "checklist_gate", id: "c", title: "Before", requireAll: true,
      items: [{ id: "k1", label: "The phone is here" }, { id: "k2", label: "It is charged" }],
    });
    const home = openHome({ locale, decisions: [question({ taskId: "task_1", choices: ["Start the round", "Wait until I am back"], recommendedChoices: [], stopsWork: ["Wait until I am back"], uiSpec })] });
    const start = () => home.button("Start the round") as HTMLButtonElement;
    expect([start().disabled, effectsOf(start())]).toEqual([true, first]);
    expect((home.button("Wait until I am back") as HTMLButtonElement).disabled).toBe(false);
    expect(effectsOf(home.button("Wait until I am back"))).not.toContain(first);
    for (const box of home.card().getAllByRole("checkbox")) fireEvent.click(box);
    await pause();
    expect([start().disabled, effectsOf(start())]).toEqual([false, ""]);
    press(start());
    await settle();
    expect(home.sent()).toMatchObject([{ selectedChoices: ["Start the round"], responsePayload: { checklist: { "The phone is here (k1)": true, "It is charged (k2)": true } } }]);
  });

  it("4 answers are not too many, and a list to tick stays whole", () => {
    const choices = ["Alpha", "Beta", "Gamma", "Delta"];
    const four = openHome({ decisions: [question({ choices })] });
    expect(names(four)).toEqual(choices);
    startAnew();
    const ticks = openHome({ decisions: [question({ choices: [...choices, "Epsilon", "Zeta"], selectionMode: "multi" })] });
    expect(ticks.card().getAllByRole("checkbox")).toHaveLength(6);
    expect(ticks.maybe(/^More answers/)).toBeNull();
  });

  it("says that he is asked again on the answers for which that is true, and nowhere else on the card", () => {
    const [monthly, yearly, no] = ["Buy the Pro plan for 20 USD a month", "Buy the Pro plan for 200 USD a year", "Stay on the free plan"];
    const line = "We ask you once more before it happens";
    const home = openHome({ decisions: [question({ choices: [monthly, yearly, no], recommendedChoices: [] })] });
    expect([monthly, yearly, no].map((name) => effectsOf(home.button(name)))).toEqual([line, line, ""]);
    expect(home.card().getAllByText(line).map((el) => el.closest("button"))).toEqual([home.button(monthly), home.button(yearly)]);
  });

  it("has one prominent button, also beside a step that only he can do", () => {
    const prominent = (home: Home) => [...home.frame().querySelectorAll(".cc-answer-main, .cc-btn-primary")].map((b) => b.textContent);
    const signIn = { plainSummary: "Sign in to the store account", obstacleSummary: "Sign in to the store account" };
    const home = openHome({ escalations: [obstacle(signIn)] });
    expect(home.button("I'll do this step myself")).toBeTruthy();
    expect(prominent(home)).toHaveLength(1);
    expect(prominent(home)[0]).toContain("Alpha");
    startAnew();
    const bare = openHome({ escalations: [obstacle({ ...signIn, choices: [], recommendedAction: "" })] });
    expect(prominent(bare)).toEqual(["It is ready, go on now"]);
  });

  it("waiting is one press, also when its plan says what happens meanwhile; a plan that buys is asked about", async () => {
    const reason = ownerGateReason("physical_hardware_or_keys", false);
    const buy = "Buy the Pro plan for 20 USD a month";
    const waits = (executionPlan: string) =>
      obstacle({ whyHumanNeeded: reason, researchStatus: "ready", researchSolutions: [solution(1, "Try it on the phone now", true), { ...solution(2, "Do the round later"), intent: "hold", executionPlan }] });
    const home = openHome({ escalations: [waits("We leave the session as it is and do the round when you say so")] });
    press(home.button(/^Do the round later/));
    await settle();
    expect(home.sent()).toEqual([{ kind: "solution", id: "esc_1", solutionRank: 2 }]);
    startAnew();
    for (const [plan, name] of [[`We wait. ${buy}`, /^Do the round later/], ["We wait", /^Try it on the phone now/]] as const) {
      const asks = openHome({ escalations: [waits(plan)] });
      press(asks.button(name));
      await settle();
      expect(asks.sent(), plan).toEqual([]);
      expect(asks.card().getByRole("group", { name: "Confirm" })).toBeTruthy();
      startAnew();
    }
  });
});

describe("he puts a matter off", () => {
  it.each([
    ["en", "Something else", "Later", ["Remind me in 2 hours", "Remind me tomorrow morning"]],
    ["ar", "شيء آخر", "لاحقاً", ["ذكّرني بعد ساعتين", "ذكّرني غداً صباحاً"]],
  ] as const)("with one button, and chooses the time under it (%s)", (locale, other, later, times) => {
    const home = openHome({ locale, decisions: [question()] });
    press(home.button(other));
    const button = home.button(later);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    for (const time of times) expect(home.maybe(time)).toBeNull();
    press(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(within(home.card().getByRole("group", { name: later })).getAllByRole("button").map((b) => b.textContent)).toEqual(times);
    press(button);
    expect(home.maybe(times[0])).toBeNull();
    expect(home.view.rpcCalls).toEqual([]);
  });

  it.each([
    ["in the evening", new Date(2026, 11, 29, 22, 30), new Date(2026, 11, 30, 9)],
    ["on the last day of the year", new Date(2026, 11, 31, 15), new Date(2027, 0, 1, 9)],
    ["after midnight, when his day has not begun", new Date(2026, 11, 29, 2), new Date(2026, 11, 29, 9)],
  ])("tomorrow morning is 9:00 by his clock, also %s", async (_, now, until) => {
    vi.useFakeTimers({ toFake: ["Date"], now });
    const home = openHome({ decisions: [question()] });
    fireEvent.click(home.button("Something else"));
    fireEvent.click(home.button("Later"));
    fireEvent.click(home.button("Remind me tomorrow morning"));
    await settle();
    expect(home.view.rpcCalls).toEqual([{ method: "remindMeLater", input: { key: "decision_dec_1", until: until.getTime() } }]);
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("everything he had set is there when it comes back, and no notice says anything", async () => {
    const said = notices();
    const home = openHome({ decisions: [question({ uiSpec: steps("A backup exists") }), second] });
    setAll(home);
    press(home.button("Something else"));
    press(home.button("Later"));
    press(home.button("Remind me in 2 hours"));
    await settle();
    expect(home.title()).toBe("And then?");
    home.news({ postponed: [] });
    // It comes back in its place, and he stays on what he looks at.
    expect(home.title()).toBe("And then?");
    await pause();
    press(home.button("Previous"));
    expectAllSet(home);
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });

  it("stays and says so when that did not arrive", async () => {
    for (const [locale, other, times, later, text] of [
      ["en", "Something else", "Later", "Remind me in 2 hours", "Could not save. Please try again."],
      ["ar", "شيء آخر", "لاحقاً", "ذكّرني بعد ساعتين", "تعذّر الحفظ. حاول مرة أخرى."],
    ] as const) {
      const error = vi.spyOn(toast, "error");
      const home = openHome({ locale, decisions: [question()] }, { remindMeLater: async () => Promise.reject(new Error("[rpc] ECONNRESET at bridge.ts:12")) });
      press(home.button(other));
      press(home.button(times));
      press(home.button(later));
      await settle();
      expect(error.mock.calls.map((call) => call[0])).toEqual([text]);
      expect(home.title()).toBe("Which one first?");
      expect((home.button(later) as HTMLButtonElement).disabled).toBe(false);
      startAnew();
    }
  });
});

describe("a decision that he can still change", () => {
  const openDecided = (patch: Partial<DecisionCard>, locale: BoardLocale = "en") => {
    const decisions = [question({ blocking: false, createdAt: Date.now(), ...patch })];
    const home = openHome({ locale, decisions }, {}, (board) => (
      <OwnerCards items={ownerQueue(board).decided} snapshot={board} locale={locale} label="Decided" onOpenTask={vi.fn()} onReply={vi.fn()} />
    ));
    const region = () => home.view.queryByRole("region", { name: "Decided" });
    return { home, region, card: within(region()!), text: () => region()!.textContent };
  };
  const byHim = { status: "answered", answeredAt: Date.now() } as const;

  it.each([
    ["en", { appliedChoice: "Beta" }, "The team chose: Beta", "The choice now"],
    ["ar", { appliedChoice: "Beta" }, "اختار الفريق: Beta", "الاختيار الحالي"],
    ["en", { ...byHim, selectedChoices: ["Beta"] }, "You chose: Beta", "The choice now"],
    ["ar", { ...byHim, selectedChoices: ["Beta"] }, "اخترتَ: Beta", "الاختيار الحالي"],
    ["en", { ...byHim, selectedChoices: ["Beta"], manualAnswer: "but blue" }, "You chose: Beta, but blue", "The choice now"],
  ] as [BoardLocale, Partial<DecisionCard>, string, string][])("says who chose what, marks it, and another press changes it (%s, %j)", async (locale, patch, who, now) => {
    const { home, region, card, text } = openDecided(patch, locale);
    expect(text()).toContain(who);
    expect(text()).toContain(`Beta${now}`);
    // What stands already cannot be chosen again.
    expect(card.queryByRole("button", { name: "Beta" })).toBeNull();
    press(card.getByRole("button", { name: "Alpha" }));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha")]);
    // It is on its way, so it is no decision of before any more.
    expect(region()).toBeNull();
  });

  it("does not say it twice, asks for nothing, and offers nothing that only fits an open question", () => {
    const { card, text } = openDecided({ appliedChoice: "Alpha", recommendation: "It is quicker.\nThe team went on with “Alpha”. You can still change it." });
    expect(text()).toContain("It is quicker.");
    expect(text()).not.toContain("You can still change it");
    expect(card.queryByRole("button", { name: /Write your answer/ })).toBeNull();
    press(card.getByRole("button", { name: "Something else" }));
    expect(card.getByRole("button", { name: "Answer in my own words" })).toBeTruthy();
    for (const name of [/don't understand/, /Go on without/, "Later"]) expect(card.queryByRole("button", { name })).toBeNull();
  });

  it("of several answers the ones of now are ticked, and only another set can be sent", async () => {
    const { home, card } = openDecided({ ...byHim, selectionMode: "multi", choices: ["Alpha", "Beta", "Gamma"], selectedChoices: ["Beta", "Gamma"] });
    const ticked = () => card.getAllByRole("checkbox", { checked: true }).map((b) => b.textContent);
    expect(ticked()).toEqual(["Beta", "Gamma"]);
    expect((card.getByRole("button", { name: "Send my choices (2)" }) as HTMLButtonElement).disabled).toBe(true);
    press(card.getByRole("checkbox", { name: "Gamma" }));
    press(card.getByRole("button", { name: "Send my choices (1)" }));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Beta")]);
  });

  it("asks once more when the change is one of the 5 matters", async () => {
    const { home, card } = openDecided({ appliedChoice: "Beta", choices: ["Buy the Pro plan for 20 USD a month", "Beta"], recommendedChoices: [] });
    press(card.getByRole("button", { name: /^Buy/ }));
    await settle();
    expect(home.sent()).toEqual([]);
    await pause();
    press(card.getByRole("button", { name: "Yes, do it" }));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Buy the Pro plan for 20 USD a month")]);
  });

  it("a design shows which one the team builds, and another one is chosen with one press", async () => {
    const designOptions = [design("d1", "Warm", { recommended: true }), design("d2", "Dark")];
    const { home, card, text } = openDecided({ category: "design", choices: [], recommendedChoices: [], designOptions, appliedChoice: "Warm", createdAt: Date.now() - 2 * 86_400_000 });
    expect(text()).toContain("The team chose: Warm");
    expect(card.queryByRole("button", { name: "Choose: Warm" })).toBeNull();
    press(card.getByRole("button", { name: "Choose: Dark" }));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Dark")]);
  });

  it("comes back as it was when he takes the change back", async () => {
    const { home, region, card, text } = openDecided({ appliedChoice: "Beta" });
    press(card.getByRole("button", { name: "Alpha" }));
    await settle();
    expect(region()).toBeNull();
    home.takeBack(heldKey.answer("dec_1"));
    expect(text()).toContain("The team chose: Beta");
    expect(home.view.getByRole("button", { name: "Alpha" })).toBeTruthy();
  });
});

describe("what he has decided", () => {
  const HOUR = 3_600_000;
  const asked = (id: string, prompt: string, patch: Partial<DecisionCard>) => question({ id, prompt, status: "answered", choices: ["Yes", "No"], recommendedChoices: [], ...patch });

  const folded = (locale: BoardLocale, onReply = vi.fn()) => (board: BoardSnapshot) => {
    const { decided, past } = ownerQueue(board);
    return <ChangeableDecisions items={decided} past={past} ledTo={null} snapshot={board} locale={locale} onOpenTask={vi.fn()} onReply={onReply} />;
  };
  const plain = (text: string | null) => (text ?? "").replace(/[\u2066-\u2069]/g, "").replace(/\s/g, " ");

  it.each([
    [
      "ar",
      "تقرّر مؤخراً",
      [
        ["Subscribe for 22 USD?", "اخترتَ: Yes، for a month"],
        ["طلب من وكيل: Ship the settings page", "سمحت مرة واحدة"],
        ["Which colour?", "اخترتَ: Blue"],
        ["Publish it now?", "اخترتَ: ليس الآن"],
        ["The store waits for your yes", "اخترتَ: Publish it"],
        ["طلب من وكيل", "رفضت"],
      ],
    ],
    [
      "en",
      "Decided recently",
      [
        ["Subscribe for 22 USD?", "You chose: Yes, for a month"],
        ["A request from an agent: Ship the settings page", "You allowed it once"],
        ["Which colour?", "You chose: Blue"],
        ["Publish it now?", "You chose: ليس الآن"],
        ["The store waits for your yes", "You chose: Publish it"],
        ["A request from an agent", "You refused"],
      ],
    ],
  ] as [BoardLocale, string, string[][]][])("says it the same way about each of them, and each opens with a press (%s)", async (locale, fold, lines) => {
    const now = new Date(2025, 0, 2, 8, 5).getTime();
    vi.useFakeTimers({ now, toFake: ["Date"] });
    const told = (id: string, taskId: string | null, summary: string, createdAt: number) =>
      ({ id, projectId: taskId && "proj_1", taskId, actorSeatId: null, kind: "interaction_resolved", summary, createdAt });
    const { view } = openHome(
      {
        locale,
        decisions: [
          asked("dec_plan", "Subscribe for 22 USD?", { ownerGate: "financial_spend", selectedChoices: ["Yes"], manualAnswer: "for a month", answeredAt: now - HOUR }),
          asked("dec_colour", "Which colour?", { selectedChoices: ["Blue"], answeredAt: now - 5 * HOUR }),
          asked("dec_store", "Publish it now?", { ownerGate: "live_public_release", choices: ["انشره الآن", "ليس الآن"], selectedChoices: ["ليس الآن"], answeredAt: now - 6 * HOUR }),
        ],
        escalations: [
          obstacle({ level: "resolved", resolvedBy: "owner", taskId: "task_2", plainSummary: "The store waits for your yes", whyHumanNeeded: ownerGateReason("live_public_release", false), resolutionSummary: "Publish it", createdAt: now - 20 * HOUR, levelEnteredAt: now - 16 * HOUR }),
        ],
        activity: [
          told("act_1", "task_1", "سُمح مرة واحدة بطلب محلي من هذا الجهاز: npm publish", now - 3 * HOUR),
          told("act_2", null, "Refused through a local call: rm -rf build", now - 17 * HOUR),
        ],
      },
      {},
      folded(locale),
    );
    press(view.getByRole("button", { name: fold }));
    const rows = within(view.getByRole("list", { name: fold })).getAllByRole("listitem");
    expect(rows.map((row) => [...row.querySelectorAll(".cc-result-title, .cc-project-row-now")].map((el) => plain(el.textContent)))).toEqual(lines);
    expect(rows.map((row) => within(row).getAllByRole("button", { expanded: false }).length)).toEqual([1, 1, 1, 1, 1, 1]);
    // What he put off changes as every other one does, also about publishing.
    press(within(rows[3]!).getByRole("button"));
    const card = within(rows[3]!).getByRole("region", { name: locale === "ar" ? "قرار يمكنك تغييره" : "A decision you can change" });
    expect(within(card).getByRole("button", { name: /^انشره الآن/ })).toBeTruthy();
    const times = locale === "ar"
      ? ["اليوم 07:05 ص", "اليوم 05:05 ص", , , "الأربعاء، 1 يناير في 04:05 م", "الأربعاء، 1 يناير في 03:05 م"]
      : ["today 07:05 AM", "today 05:05 AM", , , "Wednesday, January 1 at 04:05 PM", "Wednesday, January 1 at 03:05 PM"];
    for (const at of [0, 1, 4, 5]) {
      press(within(rows[at]!).getByRole("button"));
      expect(rows[at]!.textContent).toContain(
        locale === "ar"
          ? "أكمل الفريق العمل بجوابك، فلا يتغيّر من هنا. إن غيّرت رأيك فاكتب للمدير."
          : "The team has gone on with your answer, so it cannot be changed here. If you have changed your mind, write to the manager.",
      );
      expect(plain(rows[at]!.textContent)).toContain(times[at]);
    }
    // The command of an agent is no word for him.
    expect(view.container.textContent).not.toMatch(/npm|rm -rf/);
  });

  it.each([
    ["ar", "تقرّر مؤخراً", "اخترتَ: ", ["نعم، ادفعوا", "لا تدفعوا، واعملوا بكلماتي", "لا، انتظروا"]],
    ["en", "Decided recently", "You chose: ", ["Yes, pay", "Don't pay, go by my words", "No, wait"]],
  ] as const)("says which button he pressed beside his own words, in the line and on the card below it (%s)", (locale, fold, chose, names) => {
    const words = "too expensive, look for a cheaper one";
    const said = names.map((name) => `${chose}${name}: ${words}`);
    const pressed = (["yes", "instead", "wait"] as const).map((meant) => ({ meant, matter: "financial_spend" as const }));
    const { view } = openHome(
      {
        locale,
        tasks: [boardTask(), boardTask({ id: "task_2" })],
        decisions: pressed.map((his, i) =>
          asked(`dec_${i}`, `Subscribe to plan ${i}?`, { ownerGate: "financial_spend", manualAnswer: words, pressed: his, answeredAt: Date.now() - (i + 1) * HOUR }),
        ),
        // Work that waits after his no stands with what he put off.
        escalations: pressed.slice(0, 2).map((his, i) =>
          obstacle({ id: `esc_${i}`, level: "resolved", resolvedBy: "owner", taskId: "task_2", ownerGate: "financial_spend", plainSummary: `The shop needs plan ${i}`, resolutionSummary: words, pressed: his, createdAt: 1, levelEnteredAt: Date.now() - (i + 4) * HOUR }),
        ),
      },
      {},
      folded(locale),
    );
    press(view.getByRole("button", { name: fold }));
    const rows = within(view.getByRole("list", { name: fold })).getAllByRole("listitem");
    expect(rows.map((row) => plain(row.querySelector(".cc-project-row-now")!.textContent))).toEqual([...said, ...said.slice(0, 2)]);
    for (const [at, row] of rows.entries()) {
      press(within(row).getByRole("button"));
      expect(plain(row.querySelector(".cc-confirm-what")!.textContent)).toBe(said[at % 3]);
      // Only a yes has set something off that no press takes back.
      if (at < 3) expect(within(row).queryByRole("region", { name: locale === "ar" ? "قرار يمكنك تغييره" : "A decision you can change" }) === null).toBe(at === 0);
    }
  });

  it.each(["ar", "en"] as const)("shows the whole question and his whole answer, and leads to the manager with one press (%s)", async (locale) => {
    const long = `Subscribe for 22 USD a month? ${"It pays for the voice of the app. ".repeat(12)}The end.`;
    const why = `${"Because the free one is used up. ".repeat(8)}That is all.`;
    const onReply = vi.fn();
    const decisions = [asked("dec_plan", long, { ownerGate: "financial_spend", selectedChoices: ["Yes"], manualAnswer: why, answeredAt: Date.now() - HOUR })];
    const { view } = openHome({ locale, decisions }, {}, (board) => (
      <>
        {folded(locale, onReply)(board)}
        <form className="cc-ask">
          <textarea className="cc-ask-field" aria-label="the writing box" />
        </form>
      </>
    ));
    press(view.getByRole("button", { name: locale === "ar" ? "تقرّر مؤخراً" : "Decided recently" }));
    const row = within(view.getByRole("listitem"));
    expect(row.queryByText(long.trim())).toBeNull();
    press(row.getByRole("button"));
    expect(row.getByText(long.trim())).toBeTruthy();
    expect(view.getByRole("listitem").textContent).toContain(why);
    // Nothing there looks as if it changed the answer.
    expect(row.getAllByRole("button").map((b) => b.textContent)).toEqual(locale === "ar" ? ["إغلاق", "اكتب للمدير"] : ["Close", "Write to the manager"]);
    press(row.getByRole("button", { name: locale === "ar" ? "اكتب للمدير" : "Write to the manager" }));
    // The box may still belong to the answer of another card.
    expect(onReply).toHaveBeenCalledWith(null);
    expect(document.activeElement).toBe(view.getByRole("textbox", { name: "the writing box" }));
  });
});

describe("what opens under «something else»", () => {
  it.each([
    ["moves up as far as it needs to be seen whole", 700, 900, 148],
    ["moves up only until its own first line stands at the upper edge", 700, 2000, 636],
    ["leaves the page alone when it is in sight already", 200, 500, 0],
  ] as const)("%s", (_, top, bottom, moved) => {
    const home = openHome({ decisions: [question()] });
    const page = home.view.container as HTMLElement;
    page.style.overflowY = "auto";
    Object.defineProperties(page, { scrollHeight: { value: 3000 }, clientHeight: { value: 724 } });
    page.getBoundingClientRect = () => ({ top: 56, bottom: 760 }) as DOMRect;
    home.button("Something else").closest<HTMLElement>(".cc-fold")!.getBoundingClientRect = () => ({ top, bottom }) as DOMRect;
    page.scrollTop = 0;
    press(home.button("Something else"));
    expect(page.scrollTop).toBe(moved);
    const now = page.scrollTop;
    press(home.button("Something else"));
    expect(page.scrollTop).toBe(now);
  });
});

describe("what opens under «later»", () => {
  it.each([
    ["moves up as far as it needs to be seen whole", "", 148],
    ["and stands above the writing row where that lies over the page", "80px", 228],
  ] as const)("%s", (_, covered, moved) => {
    const home = openHome({ decisions: [question()] });
    const page = home.view.container as HTMLElement;
    page.style.overflowY = "auto";
    page.style.scrollPaddingBlockEnd = covered;
    Object.defineProperties(page, { scrollHeight: { value: 3000 }, clientHeight: { value: 724 } });
    press(home.button("Something else"));
    page.scrollTop = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return (this === page ? { top: 56, bottom: 760 } : this.matches("[role=group][aria-label=Later]") ? { top: 788, bottom: 900 } : {}) as DOMRect;
    });
    press(home.button("Later"));
    expect(home.view.getByRole("button", { name: /^Remind me in 2 hours/ })).toBeTruthy();
    expect(page.scrollTop).toBe(moved);
  });
});

describe("where the second question stands", () => {
  /** A card whose head is 60 high and whose question ends 150 below its top. The reason, the effect and both buttons are 230 high. */
  const at = (card: number, finger: number | null, [top, bottom] = [56, 780]) => {
    const question = card + 158;
    const { move, between } = secondQuestionPlace({ finger, top, bottom, card, head: 60, question, back: { top: question + 182, bottom: question + 230 } });
    const back = question + 230 - move + between;
    return { move, between, project: card - move, reason: question - move, yes: [back - 104, back - 56], back: [back - 48, back] };
  };
  const inside = ([from, to]: number[], y: number) => y >= from! && y <= to!;

  it("leaves the page where it is, or moves it only so far that the project and the question stay in sight", () => {
    for (const [card, finger] of [[64, 311], [64, 480], [150, 420], [64, 372]] as const) {
      const now = at(card, finger);
      expect(now.project, `${card} ${finger}`).toBeGreaterThanOrEqual(64);
      expect(now.back[1]).toBeLessThanOrEqual(780);
    }
    // A long card had taken its own head out of sight.
    expect(at(-400, 600).project).toBeGreaterThanOrEqual(64);
  });

  it("shows the reason, what will happen and both buttons in one view on a low screen", () => {
    for (const card of [-300, -80, 64, 120]) {
      for (const finger of [null, 130, 200, 300, 400]) {
        const now = at(card, finger, [56, 436]);
        // The line with the project stays above it: the reason begins below that.
        expect(now.reason, `${card} ${finger}`).toBeGreaterThanOrEqual(56 + 60);
        expect(now.back[1], `${card} ${finger}`).toBeLessThanOrEqual(436);
      }
    }
  });

  it("never puts the final yes where he has just pressed", () => {
    for (let card = -600; card <= 300; card += 10) {
      for (let finger = 120; finger <= 700; finger += 10) {
        for (const bottom of [436, 512, 780]) {
          if (finger < bottom - 60) expect(inside(at(card, finger, [56, bottom]).yes, finger), `${card} ${finger} ${bottom}`).toBe(false);
        }
      }
    }
  });
});

describe("a press that does not arrive changes nothing", () => {
  const lost = async () => Promise.reject(new Error("[rpc] ECONNRESET at bridge.ts:12"));
  /** Neither an answer nor the board gets through. */
  const offline: RpcHandlers = { holdOwnerAction: lost, getBoardSnapshot: lost };
  /** The answer stays on its way until the test lets it fail. */
  const underWay = (rest: RpcHandlers = { getBoardSnapshot: lost }) => {
    const way = { fail: (): void => undefined };
    const holdOwnerAction = () => new Promise((_, reject) => (way.fail = () => reject(new Error("lost"))));
    return { fail: () => act(async () => way.fail()), rpc: { holdOwnerAction, ...rest } as RpcHandlers };
  };
  type Kind = [string, (patch?: { uiSpec?: InteractionUiSpec }) => Partial<BoardSnapshot>, (choice: string) => object];
  const kinds: Kind[] = [
    ["a question", (patch) => ({ decisions: [question(patch)] }), (choice) => answered("dec_1", choice)],
    ["an obstacle", (patch) => ({ escalations: [obstacle(patch)] }), (choice) => resolved("esc_1", choice)],
  ];

  it.each(kinds)("%s stays, he hears that the connection broke, and can answer again", async (_, card, input) => {
    for (const [locale, text] of [
      ["en", "The connection broke before this was confirmed. Wait until it is back: the page then shows what became of it."],
      ["ar", "انقطع الاتصال قبل أن يتأكد وصول ما ضغطته. انتظر عودته، ثم تقول لك الصفحة ما حدث."],
    ] as const) {
      const error = vi.spyOn(toast, "error");
      const said = [vi.spyOn(toast, "success"), vi.spyOn(toast, "info")];
      const home = openHome({ locale, ...card() }, offline);
      const title = home.title();
      press(home.button(/^Beta/));
      await settle();
      expect(home.title()).toBe(title);
      expect(error.mock.calls.map((c) => c[0])).toEqual([text]);
      for (const spy of said) expect(spy).not.toHaveBeenCalled();
      await pause();
      press(home.button(/^Beta/));
      await settle();
      expect(home.sent()).toEqual([input("Beta"), input("Beta")]);
      home.view.unmount();
      resetUiStateForTest();
      vi.restoreAllMocks();
    }
  });

  it.each(kinds)("%s stays, and he hears that it was not saved, when the board shows it as open", async (_, card, input) => {
    for (const [locale, text] of [["en", "Could not save. Please try again."], ["ar", "تعذّر الحفظ. حاول مرة أخرى."]] as const) {
      const error = vi.spyOn(toast, "error");
      const home = openHome({ locale, ...card() }, { holdOwnerAction: lost });
      const title = home.title();
      press(home.button(/^Beta/));
      await settle();
      expect(home.title()).toBe(title);
      expect(error.mock.calls.map((c) => c[0])).toEqual([text]);
      expect(home.sent()).toEqual([input("Beta")]);
      home.view.unmount();
      resetUiStateForTest();
      vi.restoreAllMocks();
    }
  });

  it.each(kinds)("%s keeps everything he had set, also when he left the page meanwhile", async (_, card, input) => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay();
    const home = openHome(card({ uiSpec: steps("A backup exists") }), rpc);
    setAll(home);
    press(home.button(/^Beta/));
    await settle();
    // It gives way only once the server has it, and nothing on it can be pressed until then.
    expect((home.button(/^Beta/) as HTMLButtonElement).disabled).toBe(true);
    await fail();
    expectAllSet(home);

    await pause();
    press(home.button(/^Beta/));
    fireEvent.click(home.view.getByRole("button", { name: "Another page" }));
    await fail();
    fireEvent.click(home.view.getByRole("button", { name: "Another page" }));
    expectAllSet(home);
    press(home.button(/^Alpha/));
    await fail();
    const withSet = (choice: string) => ({ ...input(choice), responsePayload: allSet });
    expect(home.sent()).toEqual([withSet("Beta"), withSet("Beta"), withSet("Alpha")]);
  });

  it("the ticks of several answers are still there", async () => {
    vi.spyOn(toast, "error");
    const home = openHome({ decisions: [question({ selectionMode: "multi", choices: ["Alpha", "Beta", "Gamma"], recommendedChoices: [] }), second] }, offline);
    fireEvent.click(home.card().getByRole("checkbox", { name: "Gamma" }));
    fireEvent.click(home.card().getByRole("checkbox", { name: "Alpha" }));
    press(home.button("Send my choices (2)"));
    await settle();
    expect(home.title()).toBe("Which one first?");
    expect(home.card().getAllByRole("checkbox", { checked: true }).map((b) => b.textContent)).toEqual(["Alpha", "Gamma"]);
    await pause();
    press(home.button("Send my choices (2)"));
    await settle();
    expect(home.sent()).toEqual([answered("dec_1", "Alpha", "Gamma"), answered("dec_1", "Alpha", "Gamma")]);
  });

  it("a matter that asked once more still asks, and a second yes sends the same", async () => {
    vi.spyOn(toast, "error");
    const paid = question({ prompt: "Shall we publish the app on Google Play now?", choices: ["Publish it", "No"], recommendedChoices: [], uiSpec: steps("A backup exists") });
    const home = openHome({ decisions: [paid] }, offline);
    setAll(home);
    press(home.button(/^Publish it/));
    await pause();
    press(home.button("Yes, do it"));
    await settle();
    expect(home.sent()).toHaveLength(1);
    // The second tap on it comes too early to be meant for a new try.
    press(home.button("Yes, do it"));
    await settle();
    expect(home.sent()).toHaveLength(1);
    await pause();
    press(home.button("Yes, do it"));
    await settle();
    expect(home.sent()).toHaveLength(2);
    expect(home.sent()[1]).toEqual(home.sent()[0]);
    await pause();
    press(home.button("Back"));
    expectAllSet(home);
  });

  it.each(kinds)("the words he wrote for %s are still in the box, below the card they answer", async (_, card) => {
    vi.spyOn(toast, "error");
    for (const others of [[], [second]]) {
      const board = card();
      const { fail, rpc } = underWay();
      const home = openHome({ ...board, decisions: [...(board.decisions ?? []), ...others.map((d) => ({ ...d, blocking: true }))] }, rpc);
      const title = home.title();
      write(home, "Beta, but blue");
      fireEvent.keyDown(boxOf(home), { key: "Enter" });
      await settle();
      await fail();
      expect(home.title()).toBe(title);
      expect(boxOf(home).value).toBe("Beta, but blue");
      expect(home.view.getByText(title!, { selector: "bdi" })).toBeTruthy();
      expect(document.activeElement).toBe(boxOf(home));
      fireEvent.keyDown(boxOf(home), { key: "Enter" });
      expect(home.sent()).toHaveLength(2);
      expect(home.sent()[1]).toEqual(home.sent()[0]);
      home.view.unmount();
      resetUiStateForTest();
      keptState.clear();
    }
  });

  it("what he writes to the manager by then stays a message to the manager", async () => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay({ getBoardSnapshot: lost, sendExecutiveGmFollowUp: lost });
    const home = openHome({ decisions: [question(), second] }, rpc);
    write(home, "Beta, but blue");
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    fireEvent.click(home.view.getByRole("button", { name: "Cancel" }));
    managerBox(home).focus();
    fireEvent.change(managerBox(home), { target: { value: "How is the shop" } });
    await fail();
    expect(managerBox(home).value).toBe("How is the shop");
    fireEvent.keyDown(managerBox(home), { key: "Enter" });
    await settle();
    expect(home.sent()).toHaveLength(1);
    expect(home.view.rpcCalls.at(-1)).toMatchObject({ method: "sendExecutiveGmFollowUp", input: { prompt: "How is the shop" } });
    // His words for the card are not lost either. It has stayed, and so has the fold he opened on it.
    expect(home.title()).toBe("Which one first?");
    await pause();
    press(home.button("Answer in my own words"));
    expect(boxOf(home).value).toBe("Beta, but blue");
  });

  it("nor does the box change hands while he dictates: the microphone stands beside the field", async () => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay();
    const home = openHome({ decisions: [question(), second] }, rpc);
    write(home, "Beta, but blue");
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    fireEvent.click(home.view.getByRole("button", { name: "Cancel" }));
    press(home.button("Next"));
    const microphone = home.view.getByRole("button", { name: "Chat with the Executive GM" });
    microphone.focus();
    await fail();
    expect(managerBox(home).value).toBe("");
    expect(home.title()).toBe("And then?");
    expect(document.activeElement).toBe(microphone);
  });

  it("leaves the keyboard where he has gone with it meanwhile", async () => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay();
    const home = openHome({ decisions: [question(), second] }, rpc);
    write(home, "Beta, but blue");
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await settle();
    const elsewhere = home.view.getByRole("button", { name: "Another page" });
    elsewhere.focus();
    await fail();
    expect(home.title()).toBe("Which one first?");
    expect(boxOf(home).value).toBe("Beta, but blue");
    expect(document.activeElement).toBe(elsewhere);
  });

  it.each([
    ["a question", (patch: { text: string }) => ({ decisions: [question({ recommendation: patch.text })] })],
    ["an obstacle", (patch: { text: string }) => ({ escalations: [obstacle({ plainSummary: patch.text })] })],
  ] as [string, (patch: { text: string }) => Partial<BoardSnapshot>][])("of %s he always sees the newest copy", async (_, card) => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay();
    const home = openHome(card({ text: "The older text" }), rpc);
    expect(home.frame().textContent).toContain("The older text");
    press(home.button(/^Alpha/));
    home.news(card({ text: "The newer text" }));
    for (const step of [() => undefined, fail]) {
      await step();
      expect(home.frame().textContent).toContain("The newer text");
      expect(home.frame().textContent).not.toContain("The older text");
    }
  });

  it.each([
    ["a question", { decisions: [question()] }, { decisions: [question({ status: "answered" })] }],
    ["an obstacle", { escalations: [obstacle()] }, { escalations: [obstacle({ level: "resolved", resolvedBy: "owner" })] }],
  ] as [string, Partial<BoardSnapshot>, Partial<BoardSnapshot>][])("%s the server closed meanwhile does not come back", async (_, open, closed) => {
    vi.spyOn(toast, "error");
    const { fail, rpc } = underWay();
    const home = openHome(open, rpc);
    press(home.button(/^Alpha/));
    home.news(closed);
    await fail();
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    home.view.unmount();
    resetUiStateForTest();

    // Only the next board tells that it is closed.
    const later = underWay({ getBoardSnapshot: async () => ({ snapshot: again.serverAfter(closed) }) });
    const again = openHome(open, later.rpc);
    press(again.button(/^Alpha/));
    await later.fail();
    await settle();
    expect(again.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(again.sent()).toHaveLength(1);
  });

  it.each(kinds)("the press on %s had arrived and only the word about it got lost: it counts, and nothing is said", async (_, card) => {
    const said = (["success", "info", "error"] as const).map((kind) => vi.spyOn(toast, kind));
    const { fail, rpc } = underWay({
      getBoardSnapshot: async () => ({ snapshot: home.serverAfter({ heldActions: [heldRow("decision_dec_1"), heldRow("escalation_esc_1")] }) }),
    });
    const home = openHome(card(), rpc);
    write(home, "Beta, but blue");
    fireEvent.keyDown(boxOf(home), { key: "Enter" });
    await fail();
    await settle();
    expect(home.view.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(managerBox(home).value).toBe("");
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
    expect(home.sent()).toHaveLength(1);
  });
});
