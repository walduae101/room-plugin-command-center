// @vitest-environment jsdom
import { cleanup, within } from "@testing-library/react";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { UsageAndQuality } from "../src/app/UsageAndQuality";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { ExecutiveCenterDb } from "../src/server/db";
import { boardSnapshotSchema } from "../src/shared/model";
import type { BoardSnapshot, QualityDay } from "../src/shared/ui-model";

const DAY = 86_400_000;
/** Noon here, so that no time zone of the computer moves a day. */
const NOON = new Date(2026, 11, 30, 12).getTime();

function makeBoard() {
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  db.syncProjects([
    { id: "p_garden", name: "Garden", kind: "standard" },
    { id: "p_notes", name: "Notes", kind: "standard" },
  ]);
  let n = 0;
  const task = (projectId: string, finishedAt: number | null, rounds = 0) =>
    sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, title, stage, auto_revision_count, finished_at, created_at, updated_at)
         VALUES (?, ?, 'T', ?, ?, ?, 0, 0)`,
      )
      .run(`t${(n += 1)}`, projectId, finishedAt === null ? "doing" : "done", rounds, finishedAt);
  const ask = (projectId: string, at: number, sentBackAt: number | null = null) =>
    sqlite
      .prepare("INSERT INTO decisions (id, project_id, prompt, choices_json, created_at, sent_back_at) VALUES (?, ?, 'Q', '[]', ?, ?)")
      .run(`d${(n += 1)}`, projectId, at, sentBackAt);
  const card = (at: number, level: string, resolvedBy = "none") =>
    sqlite
      .prepare(
        `INSERT INTO escalations (id, project_id, task_id, level, resolved_by, obstacle_summary, level_entered_at, created_at, updated_at)
         VALUES (?, 'p_garden', 't1', ?, ?, 'O', 0, ?, 0)`,
      )
      .run(`e${(n += 1)}`, level, resolvedBy, at);
  const rows = () => sqlite.prepare("SELECT * FROM quality_daily ORDER BY day, project_id").all() as Array<Record<string, unknown>>;
  return { db, sqlite, task, ask, card, rows };
}

describe("the numbers of each day", () => {
  it("count what was finished, how often at once, what it took and what reached the owner", () => {
    const { db, sqlite, task, ask, card, rows } = makeBoard();
    task("p_garden", NOON);
    task("p_garden", NOON + 1000, 1);
    task("p_garden", NOON + 2000, 5);
    task("p_notes", NOON);
    task("p_notes", null, 9);
    task("p_notes", NOON - DAY);
    ask("p_garden", NOON);
    // One the team took back did not take the owner's time; of the other cards only those that reached them count.
    ask("p_garden", NOON, NOON + 5);
    card(NOON, "human");
    card(NOON, "project_gm", "owner");
    card(NOON, "project_gm", "project_gm");
    sqlite
      .prepare("INSERT INTO task_cost_daily (date_utc, project_id, model_key, new_tokens, updated_at) VALUES ('2026-12-30', 'p_garden', ?, ?, 0)")
      .run("a/b", 700);
    db.quality.write(NOON + 3000);
    expect(rows()).toEqual([
      expect.objectContaining({ day: "2026-12-29", project_id: "p_notes", done: 1, first_attempt: 1 }),
      { day: "2026-12-30", project_id: "p_garden", done: 3, first_attempt: 1, long_rounds: 1, rounds: 6, tokens: 700, work_ms: 0, questions: 3 },
      expect.objectContaining({ day: "2026-12-30", project_id: "p_notes", done: 1, first_attempt: 1, questions: 0 }),
    ]);
    expect(db.quality.days(NOON)).toEqual([
      { day: "2026-12-30", done: 4, firstAttempt: 2, questions: 3 },
      { day: "2026-12-29", done: 1, firstAttempt: 1, questions: 0 },
    ]);
    expect(boardSnapshotSchema.shape.qualityDays.safeParse(db.quality.days(NOON)).success).toBe(true);
  });

  it("stay when old work is tidied up, and follow work that is reopened today", () => {
    const { db, sqlite, task } = makeBoard();
    task("p_garden", NOON - 5 * DAY);
    task("p_garden", NOON);
    db.quality.write(NOON);
    expect(db.quality.days(NOON).map((d) => d.done)).toEqual([1, 1]);
    sqlite.prepare("DELETE FROM tasks").run();
    // Not at every minute: the numbers change slowly.
    db.quality.write(NOON + 60_000);
    expect(db.quality.days(NOON)).toHaveLength(2);
    db.quality.write(NOON + 11 * 60_000);
    expect(db.quality.days(NOON).map((d) => d.day)).toEqual(["2026-12-25"]);
    expect(db.quality.days(NOON + 7 * DAY)).toEqual([]);
  });
});

describe("the days on the page", () => {
  afterEach(() => {
    cleanup();
    resetUiStateForTest();
  });
  const show = (locale: "ar" | "en", more: Partial<BoardSnapshot>) => {
    const { db } = makeBoard();
    db.setLocale(locale);
    applySnapshot({ ...db.getSnapshot(), qualityDays: undefined, ...more } as BoardSnapshot);
    return renderSlot({ component: UsageAndQuality }, { locale }, { pluginId: "executive-center", rpc: {} });
  };
  const days: QualityDay[] = [
    { day: "2026-12-30", done: 8, firstAttempt: 6, questions: 2 },
    { day: "2026-12-29", done: 0, firstAttempt: 0, questions: 1 },
  ];

  it.each([
    ["ar", "آخر الأيام", ["الأربعاء 30", "8", "75%", "2"]],
    ["en", "The last days", ["Wednesday 30", "8", "75%", "2"]],
  ] as const)("stand in a table with Western digits (%s)", (locale, name, first) => {
    const table = show(locale, { qualityDays: days }).getByRole("table", { name });
    const [heads, ...rows] = within(table).getAllByRole("row");
    expect(within(heads!).getAllByRole("columnheader")).toHaveLength(4);
    const cells = (row: HTMLElement) => [...row.children].map((c) => c.textContent!.replace(/[،,]/g, "").replace(/^30 Wednesday$/, "Wednesday 30"));
    expect(cells(rows[0]!)).toEqual(first);
    // Where nothing was finished there is no share, not 0%.
    expect(cells(rows[1]!)[2]).toBe("–");
    expect(table.textContent).not.toMatch(/[٠-٩۰-۹]/);
  });

  it("wait until there are 2 of them, and the newest copy of the board stands there with its time", () => {
    const view = show("ar", { qualityDays: days.slice(0, 1), boardCopyAt: NOON });
    expect(view.queryByRole("table")).toBeNull();
    expect(view.container.textContent).toMatch(/تُحفظ نسخة من بيانات اللوحة كل يوم\. الأحدث: .*30/);
    cleanup();
    expect(show("ar", {}).container.textContent).not.toContain("نسخة من بيانات اللوحة");
  });
});
