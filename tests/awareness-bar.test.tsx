// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AwarenessTopBanner } from "../src/app/NotificationCenter";
import { isAwarenessBarOnScreen, pushAwarenessEvent, resetAwarenessStoreForTest } from "../src/app/notifications-store";
import type { OwnerQueueItem } from "../src/shared/owner-queue";
import { emptyBoardSnapshot } from "../src/shared/ui-model";

const bar = <AwarenessTopBanner snapshot={emptyBoardSnapshot(1)} queue={{ waiting: [], decided: [], past: [], later: [] }} atHome locale="en" />;
/** News that asks him nothing. */
const push = (title: string, createdAt: number) =>
  act(() => void pushAwarenessEvent({ kind: "harness", projectId: "p1", projectName: "Atlas", title, createdAt }, { skipSound: true }));

beforeEach(() => {
  vi.useFakeTimers();
  resetAwarenessStoreForTest();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("the bar leaves by itself, but not while the owner is on it", () => {
  render(bar);
  push("Review build", 10_000);
  const shown = screen.getByText("Review build").closest(".cc-awareness-banner")!;
  fireEvent.pointerEnter(shown);
  act(() => void vi.advanceTimersByTime(60_000));
  expect(screen.queryByText("Review build")).not.toBeNull();
  fireEvent.pointerLeave(shown);
  act(() => void vi.advanceTimersByTime(11_000));
  expect(screen.queryByText("Review build")).not.toBeNull();
  act(() => void vi.advanceTimersByTime(1_100));
  expect(screen.queryByText("Review build")).toBeNull();
});

it("what no longer waits for him is not said any more, also when it was his only for a moment", () => {
  const task = { id: "t1", projectId: "p1", title: "Basket" };
  const item = { kind: "review", task, held: false, key: "review_t1", id: "t1", projectId: "p1", taskId: "t1", since: 1, holds: 0 } as unknown as OwnerQueueItem;
  const page = (waiting: OwnerQueueItem[]) => (
    <AwarenessTopBanner snapshot={emptyBoardSnapshot(1)} queue={{ waiting, decided: [], past: [], later: [] }} atHome={false} locale="en" />
  );
  const { rerender } = render(page([]));
  act(() => void pushAwarenessEvent({ kind: "approval", projectId: "p1", projectName: "Atlas", taskId: "t1", title: "Basket", createdAt: 10_000, key: "review_t1" }, { skipSound: true }));
  rerender(page([item]));
  expect(screen.getByRole("status").textContent).toContain("Waits for you in");
  act(() => void vi.advanceTimersByTime(1_000));
  rerender(page([]));
  expect(screen.getByRole("status").textContent).toBe("");
  act(() => void vi.advanceTimersByTime(5_000));
  expect(screen.getByRole("status").textContent).toBe("");
});

it("newer news gets its own time", () => {
  render(bar);
  push("First", 10_000);
  act(() => void vi.advanceTimersByTime(9_000));
  push("Second", 20_000);
  act(() => void vi.advanceTimersByTime(9_000));
  expect(screen.queryByText("Second")).not.toBeNull();
  act(() => void vi.advanceTimersByTime(3_100));
  expect(screen.queryByText("Second")).toBeNull();
});

it("the page knows whether the bar can say it", () => {
  expect(isAwarenessBarOnScreen()).toBe(false);
  const { unmount } = render(bar);
  expect(isAwarenessBarOnScreen()).toBe(true);
  unmount();
  expect(isAwarenessBarOnScreen()).toBe(false);
});
