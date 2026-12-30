// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { finishedWork, ResultRows } from "../src/app/AllResults";
import { LatestResults } from "../src/app/LatestResults";
import { ExecutiveCenterDb } from "../src/server/db";
import { latestResults } from "../src/shared/latest-results";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const picture = (file: string) => ({
  id: file,
  kind: "image" as const,
  label: file,
  path: `C:\\shots\\${file}`,
  url: null,
  mimeType: null,
  sizeBytes: null,
  caption: "",
});

function board() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([
    { id: "proj_a", name: "Alpha" },
    { id: "proj_b", name: "Beta" },
  ]);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T10:00:00") });
  const finished = db.createTask({ projectId: "proj_a", title: "شاشة الدخول" });
  db.addEvidence({ taskId: finished.id, kind: "report", summary: "Old", attachments: [picture("old.png")] });
  vi.setSystemTime(Date.now() + 60_000);
  db.addEvidence({ taskId: finished.id, kind: "report", summary: "New", attachments: [picture("new.png"), picture("dark.png")] });
  db.updateTask(finished.id, { stage: "done" }, "owner");
  vi.setSystemTime(Date.now() + 60_000);
  const running = db.createTask({ projectId: "proj_b", title: "Game board" });
  db.updateTask(running.id, { stage: "doing" }, "owner");
  db.addEvidence({ taskId: running.id, kind: "report", summary: "Half way", attachments: [picture("board.png")] });
  const wordsOnly = db.createTask({ projectId: "proj_b", title: "Only words" });
  db.addEvidence({ taskId: wordsOnly.id, kind: "report", summary: "No picture", details: 'It says "image" here' });
  return { db, finished, running };
}

describe("the newest pictures of real work", () => {
  it("come from finished and running tasks, one each, newest first", () => {
    const { db, finished, running } = board();
    const all = latestResults(db.getSnapshot(), { limit: 5 });
    expect(all.map((r) => [r.taskId, r.stage])).toEqual([
      [running.id, "doing"],
      [finished.id, "done"],
    ]);
    expect(all[1]!.images.map((path) => path.split("\\").pop())).toEqual(["new.png", "dark.png", "old.png"]);
    expect(latestResults(db.getSnapshot(), { limit: 5, finishedOnly: true })).toHaveLength(1);
    expect(latestResults(db.getSnapshot(), { projectId: "proj_b", limit: 5 }).map((r) => r.taskId)).toEqual([running.id]);
    db.updateProjectProfile({ projectId: "proj_a", hidden: true });
    expect(latestResults(db.getSnapshot(), { limit: 5 }).map((r) => r.taskId)).toEqual([running.id]);
  });

  it("say what state the task is in, open it, and mark what came since the last visit", () => {
    const { db, finished, running } = board();
    const onInspectTask = vi.fn();
    const show = () =>
      render(<LatestResults snapshot={db.getSnapshot()} projectId={null} locale="ar" onInspectTask={onInspectTask} />);
    const first = show();
    expect(first.container.textContent).toContain("آخر ما أنجزه فريقك");
    expect(first.container.textContent).toContain("قيد العمل");
    expect(first.container.textContent).toContain("أُنجزت");
    // The board has not all pictures of finished work, so it does not say how many there are.
    expect(first.container.textContent).not.toMatch(/صور/);
    expect(first.container.textContent).not.toContain("جديد");
    expect(first.container.textContent).not.toMatch(/[٠-٩۰-۹]/);
    fireEvent.click(first.getByRole("button", { name: /شاشة الدخول/ }));
    expect(onInspectTask).toHaveBeenCalledWith(finished.id);
    cleanup();

    vi.setSystemTime(Date.now() + 60_000);
    db.addEvidence({ taskId: running.id, kind: "report", summary: "More", attachments: [picture("win.png")] });
    const later = show();
    expect(later.getAllByText("جديد")).toHaveLength(1);
    expect(later.container.querySelector(".cc-result-new img")?.getAttribute("src")).toContain("win.png");
  });

  it("stand in the order in which the work was finished, however late something is noted on it", () => {
    const { db } = board();
    const second = db.createTask({ projectId: "proj_a", title: "The list" });
    db.addEvidence({ taskId: second.id, kind: "report", summary: "Done", attachments: [picture("list.png")] });
    db.updateTask(second.id, { stage: "done" }, "owner");
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    const first = db.getSnapshot().tasks.find((t) => t.title === "شاشة الدخول")!;
    db.updateTask(first.id, { mergeStatus: "merged" }, "owner");

    const snapshot = db.getSnapshot();
    const newest = render(<LatestResults snapshot={snapshot} projectId={null} finishedOnly locale="en" onInspectTask={vi.fn()} />);
    const all = render(<ResultRows results={finishedWork(snapshot)} locale="en" onOpenTask={vi.fn()} />);
    for (const { container } of [newest, all]) {
      const rows = [...container.querySelectorAll("li")].map((li) => li.textContent);
      expect(rows).toEqual([expect.stringMatching(/The list.*3 hours ago/), expect.stringMatching(/شاشة الدخول.*3 hours ago/)]);
    }
  });

  it("nothing is shown for a team without pictures; a lost file gives way to the next one, then to the project's sign", () => {
    const { db } = board();
    const older = render(<LatestResults snapshot={db.getSnapshot()} projectId="proj_a" locale="en" onInspectTask={vi.fn()} />);
    fireEvent.error(older.container.querySelector("img[src*='new.png']")!);
    const next = older.container.querySelector<HTMLImageElement>("img[src*='dark.png']")!;
    Object.defineProperties(next, { naturalWidth: { value: 390, configurable: true }, naturalHeight: { value: 780 } });
    fireEvent.load(next);
    expect(next.className).toBe("cc-result-phone");
    Object.defineProperty(next, "naturalWidth", { value: 1440 });
    fireEvent.load(next);
    expect(next.className).toBe("");
    cleanup();
    const lost = render(<LatestResults snapshot={db.getSnapshot()} projectId="proj_b" locale="en" onInspectTask={vi.fn()} />);
    fireEvent.error(lost.container.querySelector("img[src*='board.png']")!);
    expect(lost.container.querySelector("img[src*='board.png']")).toBeNull();
    expect(lost.container.textContent).toContain("Game board");
    cleanup();
    const none = render(
      <LatestResults snapshot={{ ...db.getSnapshot(), evidence: [] }} projectId={null} locale="en" onInspectTask={vi.fn()} />,
    );
    expect(none.container.innerHTML).toBe("");
  });
});
