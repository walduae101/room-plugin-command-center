// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import type { ComponentType } from "react";
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import ExecutiveCenterPlugin from "../app";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { emptyBoardSnapshot, type BoardSnapshot, type OvernightMissionState } from "../src/shared/ui-model";

const WAKE = new Date(2026, 11, 29, 7).getTime();
const NIGHT = {
  active: true, startedAt: WAKE - 8 * 3_600_000, endedAt: null, wakeAt: WAKE, wakeUpHour: 7, keepAwakeStatus: "always",
  autoCompactEnabled: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7, projectIds: [], checkpoints: [],
  providerFailovers: 0, autoDecomposedTasks: 0, morningPushSentAt: null,
} satisfies OvernightMissionState;

const isNight = () => document.body.dataset.ccOvernight === "true";
const board = (night: OvernightMissionState | null, updatedAt: number): BoardSnapshot => ({ ...emptyBoardSnapshot(), overnightMission: night, updatedAt });
const show = (night: OvernightMissionState | null, updatedAt: number) => act(async () => void applySnapshot(board(night, updatedAt), { source: "realtime" }));

let leave: () => void;
const close = () => act(async () => leave());
function openPage(load: () => Promise<{ snapshot: BoardSnapshot }> = () => new Promise(() => undefined)) {
  let page: ComponentType | undefined;
  let overlay: ComponentType | undefined;
  (ExecutiveCenterPlugin as unknown as { setup(app: unknown): void }).setup({
    slots: {
      experimental_appOverlay: (slot: { component: ComponentType }) => (overlay = slot.component),
      experimental_threadHeaderAction: () => undefined,
      navPanel: (slot: { component: ComponentType }) => (page = slot.component),
    },
  });
  // Cloudroom shows both: the part that is always there, and the page of the board.
  const Page = page!;
  const Overlay = overlay!;
  leave = renderSlot({ component: () => <><Overlay /><Page /></> }, {}, { rpc: { getBoardSnapshot: load } as never }).lifecycle.unmount;
}

/** A browser that can fade from one picture of the page to the next. */
function withTransitions(reduced = false) {
  const steps: Array<() => void> = [];
  const start = vi.fn((change: () => void) => {
    const finished = new Promise<void>((done) => steps.push(() => (change(), done())));
    // The next fade takes the place of this one.
    return { ready: Promise.reject(new Error("skipped")), finished };
  });
  Object.assign(document, { startViewTransition: start });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduced && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  return { start, draw: () => act(async () => steps.shift()!()) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: WAKE - 3_600_000 });
  // Node has a `localStorage` of its own that keeps nothing.
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
});
afterEach(async () => {
  await close();
  delete (document as { startViewTransition?: unknown }).startViewTransition;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetUiStateForTest();
});

describe("The look of the night", () => {
  it("lies on the whole body while a night runs, so on every page, window and menu, and goes with the night", async () => {
    applySnapshot(board(NIGHT, 1), { source: "rpc" });
    openPage();
    expect(isNight()).toBe(true);
    await show({ ...NIGHT, active: false }, 2);
    expect(isNight()).toBe(false);
    await show(NIGHT, 3);
    expect(isNight()).toBe(true);
    await show({ ...NIGHT, active: false, stopped: true }, 4);
    expect(isNight()).toBe(false);
    await show(NIGHT, 5);
    await close();
    expect(isNight()).toBe(false);
  });

  it("has every part that is drawn beside the page: windows, menus, the chat and the bar at the top", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
    const code = ["app.tsx", ...fs.readdirSync(path.join(root, "src/app")).map((file) => `src/app/${file}`)].map(read).join("\n");
    const menus = [...code.matchAll(/<Popover\.Content[^>]*?className="([\w-]+)/g)].map((found) => found[1]!);
    expect(menus.length).toBe(code.split("<Popover.Content").length - 1);
    const themed = /\[data-cc-overnight="true"\] :is\(([^)]+)\) \{\s*color-scheme: dark;/.exec(read("app.css"))![1]!.split(", ");
    expect(themed).toEqual(expect.arrayContaining([...menus, "cc-shell", "cc-window-layer", "cc-fixed-flush", "cc-link-context-menu", "cc-update-bar-host"].map((name) => `.${name}`)));
  });

  it("is there already while the board loads, and not once the hour of the end has passed", async () => {
    applySnapshot(board(NIGHT, 1), { source: "rpc" });
    openPage();
    await close();
    resetUiStateForTest();

    const { start } = withTransitions();
    let answer!: (board: { snapshot: BoardSnapshot }) => void;
    openPage(() => new Promise((resolve) => (answer = resolve)));
    expect(document.querySelector(".cc-btn-overnight")).toBeNull();
    expect(isNight()).toBe(true);
    await act(async () => answer({ snapshot: board(NIGHT, 2) }));
    expect(isNight()).toBe(true);
    // Nothing has changed, so nothing fades.
    expect(start).not.toHaveBeenCalled();
    delete (document as { startViewTransition?: unknown }).startViewTransition;
    await close();
    resetUiStateForTest();

    openPage(() => new Promise((resolve) => (answer = resolve)));
    expect(isNight()).toBe(true);
    // It ended while this window was closed.
    await act(async () => answer({ snapshot: board({ ...NIGHT, active: false }, 3) }));
    expect(document.querySelector(".cc-btn-overnight")).not.toBeNull();
    expect(isNight()).toBe(false);
    await close();
    resetUiStateForTest();
    openPage();
    expect(isNight()).toBe(false);
    await close();

    applySnapshot(board(NIGHT, 4), { source: "rpc" });
    openPage();
    await close();
    resetUiStateForTest();
    vi.setSystemTime(WAKE + 60_000);
    openPage();
    expect(isNight()).toBe(false);
  });

  it("fades in and out while he looks at the page", async () => {
    const { start, draw } = withTransitions();
    applySnapshot(board(null, 1), { source: "rpc" });
    openPage();
    await show(NIGHT, 2);
    expect(start).toHaveBeenCalledOnce();
    // The browser takes a picture of the day first.
    expect(isNight()).toBe(false);
    expect(document.documentElement.hasAttribute("data-cc-night-fades")).toBe(true);
    await draw();
    expect(isNight()).toBe(true);
    expect(document.documentElement.hasAttribute("data-cc-night-fades")).toBe(false);
    await show({ ...NIGHT, active: false }, 3);
    expect(isNight()).toBe(true);
    await draw();
    expect(isNight()).toBe(false);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("ends right when it changes twice during one fade", async () => {
    const { draw } = withTransitions();
    applySnapshot(board(null, 1), { source: "rpc" });
    openPage();
    await show(NIGHT, 2);
    await show({ ...NIGHT, active: false }, 3);
    await draw();
    expect(isNight()).toBe(false);
  });

  it.each([
    ["he wants less motion", () => withTransitions(true)],
    ["nobody sees the page", () => (vi.spyOn(document, "hidden", "get").mockReturnValue(true), withTransitions())],
  ] as const)("changes at once when %s", async (_, given) => {
    const { start } = given();
    applySnapshot(board(null, 1), { source: "rpc" });
    openPage();
    await show(NIGHT, 2);
    expect(isNight()).toBe(true);
    await show({ ...NIGHT, active: false }, 3);
    expect(isNight()).toBe(false);
    expect(start).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
