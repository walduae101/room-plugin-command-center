// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { HELD_ACTION_KINDS, UNDO_MS, type HeldAction } from "../src/shared/held-action";
import { emptyBoardSnapshot } from "../src/shared/ui-model";

installTestPluginRuntime();
const { HeldStrip, useTold } = await import("../src/app/HeldStrip");
const { resetUiStateForTest, SETTLE_MS } = await import("../src/app/store");
const { keptState } = await import("../src/app/ui");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

const T0 = 1_000_000;
const held = (patch: Partial<HeldAction> = {}): HeldAction => ({
  key: "decision_1", kind: "answer", state: "held", projectId: "p", label: "Blue", error: null, createdAt: T0, ...patch,
});

function strip(acts: HeldAction[], { boardTime = T0, locale = "en" as "ar" | "en", undone = true, rpc = {} } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const calls: Array<[string, unknown]> = [];
  const answer = (name: string, more: object = {}) => async (input: unknown) => {
    calls.push([name, input]);
    return { ...more, snapshot: { ...emptyBoardSnapshot(), locale } };
  };
  const onTakenBack = vi.fn();
  let tell: ReturnType<typeof useTold>[1] = () => undefined;
  const slot = {
    component: (props: Parameters<typeof HeldStrip>[0]) => {
      [, tell] = useTold();
      return <HeldStrip {...props} />;
    },
  };
  const props = { acts, boardTime, locale, onTakenBack };
  const view = renderSlot(slot as never, props as never, {
    pluginId: "executive-center",
    rpc: { undoOwnerAction: answer("undo", { undone }), repeatOwnerAction: answer("repeat"), ...rpc } as never,
  });
  const line = () => view.container.querySelector(".cc-held-row");
  const text = () => line()?.textContent ?? "";
  const press = async (name: RegExp) => {
    fireEvent.click(view.getByRole("button", { name }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
  };
  const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const newer = (patch: Partial<typeof props>) => view.rerender(<slot.component {...props} {...patch} />);
  /** A card says what became of a press that is done at once. */
  const told = (said: { ar: string; en: string }, undoKey?: string) => act(() => tell(() => ({ said, undoKey, at: performance.now() })));
  return { view, line, text, press, later, newer, told, calls, onTakenBack };
}

describe("the line that takes back what he pressed", () => {
  it("shows what he pressed for 8 seconds, then nothing", async () => {
    const s = strip([held()]);
    expect(s.text()).toBe("Your answer: BlueUndo");
    expect(s.view.getByRole("status").contains(s.line())).toBe(true);
    await s.later(UNDO_MS - 1);
    expect(s.line()).not.toBeNull();
    await s.later(1);
    expect(s.line()).toBeNull();
  });

  it("counts from the press, also in a window that opens later", async () => {
    const s = strip([held()], { boardTime: T0 + 5_000 });
    await s.later(UNDO_MS - 5_000 - 1);
    expect(s.line()).not.toBeNull();
    await s.later(1);
    expect(s.line()).toBeNull();
  });

  it.each([
    ["it came in time", true, ""],
    ["it came too late", false, "This was carried out before your Undo arrived: \u2068Blue\u2069"],
  ])("an Undo without an answer is asked again until he knows: %s", async (_, undone, says) => {
    let offline = true;
    const asked: unknown[] = [];
    const s = strip([held()], {
      rpc: {
        undoOwnerAction: async (input: unknown) => {
          asked.push(input);
          if (offline) throw new Error("Failed to fetch");
          return { undone, snapshot: emptyBoardSnapshot() };
        },
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await s.press(/Undo/);
    expect(s.text()).toBe("Your Undo has not arrived yet. Trying again: Blue");
    await s.later(UNDO_MS + 4_000);
    // The time is over and the board does not list it any more: he still does not know.
    s.newer({ acts: [] });
    expect(s.text()).toContain("Trying again");
    offline = false;
    await s.later(3_000);
    expect(s.text()).toBe(says);
    expect(s.onTakenBack).toHaveBeenCalledTimes(undone ? 1 : 0);
    const times = asked.length;
    await s.later(20_000);
    expect(asked).toHaveLength(times);
    expect(s.line()).toBeNull();
  });

  it("does not take back a newer answer from another window", async () => {
    const asked: unknown[] = [];
    const s = strip([held()], { rpc: { undoOwnerAction: async (input: unknown) => (asked.push(input), Promise.reject(new Error("Failed to fetch"))) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await s.press(/Undo/);
    s.newer({ acts: [held({ label: "Red", createdAt: T0 + 30_000 })], boardTime: T0 + 30_000 });
    await s.later(5_000);
    expect(asked).toHaveLength(1);
    expect(s.text()).toBe("Your answer: RedUndo");
  });

  it("goes on counting when he turns to another page, and a newer board does not hurry it", async () => {
    const s = strip([held()]);
    await s.later(5_000);
    const gone = () => s.view.container.querySelector<HTMLElement>(".cc-held-bar-fill")!.style.animationDelay;
    expect(gone()).toBe("0ms");
    s.newer({ boardTime: T0 + 5_000 });
    expect(gone()).toBe("0ms");

    s.view.unmount();
    const again = renderSlot(
      { component: () => <HeldStrip acts={[held()]} boardTime={T0} locale="en" onTakenBack={s.onTakenBack} /> } as never,
      {} as never,
      { pluginId: "executive-center", rpc: {} as never },
    );
    const line = () => again.container.querySelector(".cc-held-row");
    expect(again.container.querySelector<HTMLElement>(".cc-held-bar-fill")!.style.animationDelay).toBe("-5000ms");
    await s.later(UNDO_MS - 5_000 - 1);
    expect(line()).not.toBeNull();
    await s.later(1);
    expect(line()).toBeNull();
  });

  it("the newest press comes first", () => {
    const s = strip([held(), held({ key: "review_7", kind: "approve", label: "Shop window", createdAt: T0 + 500 })], { boardTime: T0 + 500 });
    expect(s.text()).toBe("Approved: Shop windowUndo");
  });

  it("what was done at once stands there as long, and gives way to a newer press", async () => {
    const s = strip([held()]);
    await s.later(3_000);
    s.told({ ar: "سنذكّرك بعد ساعتين", en: "We will remind you in 2 hours" }, "decision_2");
    expect(s.text()).toBe("We will remind you in 2 hoursUndo");
    // The board that brings it is no newer press.
    s.newer({ boardTime: T0 + 3_000 });
    expect(s.text()).toBe("We will remind you in 2 hoursUndo");
    await s.later(1_000);
    s.newer({ acts: [held(), held({ key: "decision_3", label: "Red", createdAt: T0 + 4_000 })], boardTime: T0 + 4_000 });
    expect(s.text()).toBe("Your answer: RedUndo");
    s.newer({ acts: [], boardTime: T0 + 4_100 });
    expect(s.text()).toBe("We will remind you in 2 hoursUndo");
    await s.later(UNDO_MS - 1_001);
    expect(s.line()).not.toBeNull();
    await s.later(1);
    expect(s.line()).toBeNull();
  });

  it("brings back what he had put off, and says so when that did not work", async () => {
    const error = vi.spyOn(toast, "error");
    let works = false;
    const asked: unknown[] = [];
    const remindMeLater = async (input: unknown) => {
      asked.push(input);
      if (!works) throw new Error("lost");
      return { snapshot: emptyBoardSnapshot() };
    };
    const s = strip([], { rpc: { remindMeLater } });
    s.told({ ar: "سنذكّرك غداً صباحاً", en: "We will remind you tomorrow morning" }, "decision_2");
    await s.press(/^Undo$/);
    expect(error).toHaveBeenCalledTimes(1);
    expect(s.onTakenBack).not.toHaveBeenCalled();
    expect(s.text()).toContain("We will remind you");
    works = true;
    await s.later(SETTLE_MS);
    await s.press(/^Undo$/);
    expect(asked).toEqual([{ key: "decision_2", until: null }, { key: "decision_2", until: null }]);
    expect(s.onTakenBack).toHaveBeenCalledTimes(1);
    expect(s.onTakenBack.mock.calls[0]![0]).toMatchObject({ key: "decision_2" });
    expect(s.line()).toBeNull();
  });

  it("takes it back and says which", async () => {
    const act = held();
    const s = strip([act]);
    await s.press(/undo/i);
    expect(s.calls).toEqual([["undo", { key: "decision_1" }]]);
    expect(s.onTakenBack).toHaveBeenCalledWith(act);
  });

  it("comes up under his finger without taking back what a double tap has just said", async () => {
    const s = strip([]);
    s.newer({ acts: [held()] });
    const tap = () => fireEvent.click(s.view.getByRole("button", { name: "Undo" }), { detail: 2 });
    tap();
    expect(s.calls).toEqual([]);
    await s.later(SETTLE_MS);
    tap();
    expect(s.calls).toEqual([["undo", { key: "decision_1" }]]);
  });

  it("says so when it had already begun, and brings nothing back", async () => {
    const said = vi.spyOn(toast, "info");
    const s = strip([held()], { undone: false });
    await s.press(/undo/i);
    expect(said).toHaveBeenCalledWith("This has already begun, so it cannot be taken back.");
    expect(s.onTakenBack).not.toHaveBeenCalled();
  });

  it("says why something did not work, tries it again, and can be hidden", async () => {
    const s = strip([held({ state: "failed", error: "NOT_DONE" })]);
    expect(s.text()).toContain("Your answer: Blue");
    expect(s.text()).toContain("This did not work. Please try again.");
    expect(s.view.queryByRole("button", { name: /undo/i })).toBeNull();
    await s.press(/try again/i);
    await s.press(/hide/i);
    expect(s.calls).toEqual([["repeat", { key: "decision_1" }], ["undo", { key: "decision_1" }]]);
    expect(s.onTakenBack).not.toHaveBeenCalled();
  });

  it("a sentence of the server stands there as it is, a code never does", () => {
    const own = "هذا المجلد يخص مشروعاً موجوداً: «متجر». افتح ذلك المشروع أو اختر مجلداً آخر.";
    expect(strip([held({ kind: "new_project", state: "failed", error: own })], { locale: "ar" }).text()).toContain(own);
    cleanup();
    vi.useRealTimers();
    const cut = strip([held({ kind: "new_project", projectId: null, state: "failed", error: "CUT_OFF" })], { locale: "ar" });
    expect(cut.text()).toContain("توقف ذلك في منتصفه");
    expect(cut.text()).not.toMatch(/[A-Z]_[A-Z]/);
    // The server finds what was begun, so he does not have to look for it first.
    expect(cut.text()).toContain("حاول مرة أخرى وسيكتمل.");
    expect(cut.view.getByRole("button", { name: "حاول مرة أخرى" })).toBeTruthy();
  });

  it("a project that is being made stays until it is there", async () => {
    const act = held({ key: "project_1", kind: "new_project", projectId: null, label: "Perfume shop" });
    const s = strip([act]);
    expect(s.text()).toBe("New project: Perfume shopUndo");
    await s.later(UNDO_MS);
    expect(s.text()).toBe("Creating: Perfume shop");
  });

  it.each([
    ["ar", "لديك «\u2068Honey\u2069» من قبل. تصل كلماتك إلى مديره.", "تراجع"],
    ["en", 'You already have "\u2068Honey\u2069". Your words go to its manager.', "Undo"],
  ] as const)("words for a project that he has are no new project, so the sentence about them stands alone (%s)", async (locale, label, undo) => {
    const s = strip([held({ key: "project_1", kind: "new_project", projectId: "honey", label })], { locale });
    expect(s.text()).toBe(label + undo);
    await s.later(UNDO_MS);
    expect(s.text()).toBe(label);
  });

  it("work that runs says nothing, it is over in a moment", () => {
    expect(strip([held({ state: "running" })]).line()).toBeNull();
  });

  it.each(["ar", "en"] as const)("every kind of press has words of its own language (%s)", (locale) => {
    for (const kind of HELD_ACTION_KINDS) {
      const text = strip([held({ kind, projectId: kind === "new_project" ? null : "p", label: "7" })], { locale }).text();
      expect(text).toMatch(locale === "ar" ? /^[؀-ۿ ]+: 7تراجع$/ : /^[A-Za-z ]+: 7Undo$/);
      cleanup();
      vi.useRealTimers();
    }
  });
});
