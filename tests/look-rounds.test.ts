// @vitest-environment node
/** A task can ask him about more than one screen. Only cards about the same screen take the place of each other. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCapabilityCacheForTest } from "../src/server/capability-registry";
import { DESIGN_WAITS_MS } from "../src/server/design-choice";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  resetCapabilityCacheForTest();
  while (cleanups.length > 0) await cleanups.pop()!();
});
const start = () => startDesignBoard(cleanups);
type Board = Awaited<ReturnType<typeof start>>;

const MINUTE = 60_000;
const HOME = "How shall the first screen look?";
const CHECKOUT = "How shall the checkout page look?";
const ANOTHER = "The checkout is a part of its own.";
const others = async (b: Board, name: string, titles = ["Dark board", "Big map"]) =>
  b.options(await b.picture(`${name}-1.png`), await b.picture(`${name}-2.png`)).map((option, i) => ({ ...option, title: titles[i]! }));
const openCards = (b: Board) => b.db.listOpenDecisions().filter((d) => d.category === "design");
const cardOf = (b: Board, prompt: string) => openCards(b).find((d) => d.prompt === prompt);
/** The home screen and the checkout of one task, both waiting for him. */
async function bothAsked(b: Board) {
  await b.propose();
  vi.setSystemTime(Date.now() + MINUTE);
  expect(await b.propose({ prompt: CHECKOUT, options: await others(b, "checkout"), newLookBecause: ANOTHER })).toMatchObject({ waitsForOwner: true });
  expect(openCards(b).map((d) => d.prompt).sort()).toEqual([CHECKOUT, HOME]);
  vi.setSystemTime(Date.now() + MINUTE);
  return { home: cardOf(b, HOME)!.id, checkout: cardOf(b, CHECKOUT)!.id };
}

describe("two screens of one task", () => {
  it.each([
    ["presses an option", ["Bright cards"], null],
    ["writes", [], "الثاني بس بلون أفتح"],
  ] as const)("when he %s about the home screen, the card about the checkout stays, and the work waits for it", async (_name, selected, words) => {
    const b = await start();
    const { home, checkout } = await bothAsked(b);
    const before = b.startsOf(b.screen).length;
    await b.answer(home, [...selected], words);
    expect(b.db.getDecision(checkout)).toMatchObject({ status: "open", blocking: true });
    expect(b.gmHeard("Taken back")).toEqual([]);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    await b.answer(checkout, ["Big map"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    const prompt = b.startsOf(b.screen).at(-1)!;
    expect(prompt).toContain('"Big map"');
    expect(prompt).toContain(words ?? '"Bright cards": Large cards');
  });

  it("whichever he answers first, the work waits for the other", async () => {
    const b = await start();
    const { home, checkout } = await bothAsked(b);
    const before = b.startsOf(b.screen).length;
    await b.answer(checkout, ["Big map"]);
    expect(b.db.getDecision(home)).toMatchObject({ status: "open" });
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", startWait: { questionId: home } });
    await b.answer(home, ["Bright cards"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    for (const look of ['"Big map"', '"Bright cards": Large cards']) expect(b.startsOf(b.screen).at(-1)).toContain(look);
  });

  it("who wants to choose one of them later has nothing of it built when the other is settled", async () => {
    const b = await start();
    const { home, checkout } = await bothAsked(b);
    const before = b.startsOf(b.screen).length;
    await b.rpc("holdOwnerAction", { kind: "answer", id: home, selectedChoices: [], manualAnswer: "Wait for me", pressed: { meant: "wait", matter: "none" } });
    await b.later(MINUTE);
    await vi.waitFor(() => expect(b.db.getDecision(home)).toMatchObject({ status: "answered" }), 5000);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]), 5000);
    await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(b.db.getDecision(checkout)).toMatchObject({ blocking: false, appliedChoice: "Dark board" });
    expect(b.startsOf(b.screen)).toHaveLength(before);
    await b.answer(checkout, ["Big map"]);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", startWait: { questionId: home } });
  });

  it("better pictures for one of them take the place of that card only", async () => {
    const b = await start();
    const { home, checkout } = await bothAsked(b);
    expect(await b.propose({ options: await others(b, "better", ["Soft waves", "Two columns"]) })).toMatchObject({ waitsForOwner: true });
    expect(b.db.getDecision(home)).toBeNull();
    expect(b.db.getDecision(checkout)).toMatchObject({ status: "open" });
    expect(cardOf(b, HOME)!.choices).toEqual(expect.arrayContaining(["Soft waves", "Two columns"]));
  });

  it("a question in other words with other options takes nothing back: the manager says which screen it is about", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    const { error } = await b.propose({ prompt: CHECKOUT, options: await others(b, "checkout") });
    expect(error).toContain("LOOK_IS_BEING_CHOSEN");
    expect(error).toContain("with the same prompt");
    expect(openCards(b).map((d) => d.id)).toEqual([id]);
  });

  it("two parts of a game that are no screens do not take the place of each other either", async () => {
    const b = await start();
    const taskId = await b.newTask("Prepare the first draft");
    await b.propose({ taskId, prompt: "Which hero for our game?" });
    const hero = b.card()!.id;
    await b.propose({ taskId, prompt: "Which track for our game?", options: await others(b, "track") });
    expect(openCards(b)).toHaveLength(2);
    await b.answer(hero, ["Bright cards"]);
    expect(openCards(b).map((d) => d.prompt)).toEqual(["Which track for our game?"]);
  });

  it("a next round about the same screen goes when he answers the one before, also when it was asked in other words", async () => {
    const b = await start();
    await b.propose();
    const first = b.card()!.id;
    vi.setSystemTime(Date.now() + MINUTE);
    await b.answer(first, [], "مو حلوين");
    // Every screen of a task can have its own next round, so he is told how this one is known.
    expect(b.gmHeard("once more for the same task and with the same prompt")).toHaveLength(1);
    await b.propose({ prompt: "Which of these new ones do you like?", options: await others(b, "second") });
    const second = b.card()!.id;
    vi.setSystemTime(Date.now() + MINUTE);
    await b.propose({ prompt: CHECKOUT, options: await others(b, "checkout", ["Slow lane", "One step"]), newLookBecause: ANOTHER });
    const checkout = cardOf(b, CHECKOUT)!.id;
    vi.setSystemTime(Date.now() + MINUTE);
    await b.answer(first, ["Bright cards"]);
    expect(b.db.getDecision(second)).toBeNull();
    expect(b.db.getDecision(checkout)).toMatchObject({ status: "open" });
  });
});
