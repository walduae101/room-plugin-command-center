// @vitest-environment node
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { LOOP_LESSONS } from "../src/server/loop-guard";
import { captureLessonFromFailure, formatLessonsForPrompt } from "../src/server/project-playbook";
import { makeTeamRules } from "../src/server/team-rules";
import { projectLessonSchema } from "../src/shared/model";
import type { LessonTriggerKind } from "../src/shared/ui-model";

const HOUR = 60 * 60_000;

function board(answers: unknown[] = []) {
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  db.syncProjects([{ id: "p_shop", name: "Shop", gitRemoteUrl: null }]);
  const asked: string[] = [];
  const line = { isDown: false };
  const room = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    experimental_aiServices: {
      complete: async ({ prompt }: { prompt: string }) => {
        asked.push(prompt);
        if (line.isDown) throw new Error("down");
        return answers.shift();
      },
    },
  } as unknown as RoomPluginApi;
  const note = (antiPattern: string, more: { fixPattern?: string; triggerKind?: LessonTriggerKind; ownedPaths?: string[]; pinned?: boolean } = {}) =>
    captureLessonFromFailure(db, { projectId: "p_shop", triggerKind: "critic_revise", fixPattern: `Fix: ${antiPattern}`, ...more, antiPattern })!;
  return { db, sqlite, room, line, asked, note, notes: (count: number, from = 1) => Array.from({ length: count }, (_, i) => note(`Note ${from + i}`)) };
}

const TRY_IT = { kind: "untried", rule: "Before handing in, run the finished result the way it will be used.", forOwner: "لم يُجرَّب العمل كما سيُستعمل." };

describe("the team turns what went wrong into rules", () => {
  it("puts notes with one cause behind one rule, and forgets none of them", async () => {
    const { db, sqlite, room, asked, notes } = board([{ known: [], rules: [{ ...TRY_IT, notes: [1, 2, 3, 5, 8] }] }]);
    notes(8);
    expect(await makeTeamRules(room, db)).toBe(1);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("8. Note 8 -> Fix: Note 8");

    const [rule, ...others] = db.listProjectLessons("p_shop");
    expect(others).toEqual([]);
    expect(rule).toMatchObject({ rule: "untried", hitCount: 5, antiPattern: TRY_IT.forOwner, fixPattern: TRY_IT.rule, pinned: false });
    expect(projectLessonSchema.safeParse(rule).success).toBe(true);
    // The notes stay in the table, also those with nothing to learn.
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM project_lessons WHERE rule_kind IS NULL").get()).toEqual({ n: 8 });
  });

  it("counts a later note of the same meaning for the rule that is there", async () => {
    const { db, room, asked, notes, note } = board([
      { known: [], rules: [{ ...TRY_IT, notes: [1, 2, 3] }] },
      { known: [{ rule: 1, notes: [1, 4, 99] }], rules: [] },
    ]);
    notes(8);
    await makeTeamRules(room, db);
    notes(8, 20);
    expect(await makeTeamRules(room, db)).toBe(0);
    expect(asked[1]).toContain(`1. [untried] ${TRY_IT.rule}`);
    expect(db.listProjectLessons("p_shop").map((l) => l.hitCount)).toEqual([5]);
    // Word for word the same as an old note: no AI is needed to know the rule.
    note("Note 2");
    expect(db.listProjectLessons("p_shop").map((l) => l.hitCount)).toEqual([6]);
    expect(db.lessons.waiting()).toEqual([]);
  });

  it("asks for a handful of notes, or when one has waited half a day", async () => {
    const { db, room, asked, notes } = board([{ known: [], rules: [] }]);
    notes(3);
    await makeTeamRules(room, db);
    expect(asked).toHaveLength(0);
    await makeTeamRules(room, db, Date.now() + 13 * HOUR);
    expect(asked).toHaveLength(1);
    await makeTeamRules(room, db, Date.now() + 26 * HOUR);
    expect(asked).toHaveLength(1);
  });

  it("keeps the notes when no AI answers, and waits before it asks again", async () => {
    const { db, room, line, asked, notes } = board([{ known: [], rules: [{ ...TRY_IT, notes: [1, 2] }] }]);
    line.isDown = true;
    notes(8);
    expect(await makeTeamRules(room, db)).toBe(0);
    expect(db.lessons.waiting()).toMatchObject([{ projectId: "p_shop", count: 8 }]);
    const tried = asked.length;
    line.isDown = false;
    await makeTeamRules(room, db, Date.now() + 60_000);
    expect(asked).toHaveLength(tried);
    expect(await makeTeamRules(room, db, Date.now() + HOUR)).toBe(1);
  });

  it("takes no rule that speaks of one task only", async () => {
    const { db, room, notes } = board([
      { known: [], rules: [{ ...TRY_IT, rule: "Check cart.ts before handing in.", notes: [1] }, { ...TRY_IT, rule: "Run task_my5 again.", notes: [2] }, { ...TRY_IT, notes: [3, 4] }] },
    ]);
    notes(8);
    expect(await makeTeamRules(room, db)).toBe(1);
    expect(db.listProjectLessons("p_shop").map((l) => l.fixPattern)).toEqual([TRY_IT.rule]);
  });

  it("knows the sentences of the guard against loops without an AI", async () => {
    const { db, room, asked, note } = board();
    for (let i = 0; i < 9; i += 1) note(`Command ${i} kept failing`, { triggerKind: "loop_guard", fixPattern: LOOP_LESSONS.repeated_command_failure });
    note("cart.ts was changed 6 times", { triggerKind: "loop_guard", fixPattern: LOOP_LESSONS.file_oscillation });
    await makeTeamRules(room, db);
    expect(asked).toHaveLength(0);
    expect(db.listProjectLessons("p_shop").map((l) => [l.rule, l.hitCount])).toEqual([["stuck", 9], ["stuck", 1]]);
  });

  it("a rule the owner has struck out stays away, with everything behind it", async () => {
    const { db, room, notes, note } = board([{ known: [], rules: [{ ...TRY_IT, notes: [1, 2, 3, 4, 5, 6, 7, 8] }] }]);
    notes(8);
    await makeTeamRules(room, db);
    db.deleteProjectLesson(db.listProjectLessons("p_shop")[0]!.id);
    note("Note 1");
    expect(db.listProjectLessons("p_shop")).toEqual([]);
  });
});

describe("what the next agent hears of it", () => {
  it("is what happened twice, and what the owner told or pinned", async () => {
    const { db, room, note, notes } = board([
      { known: [], rules: [{ ...TRY_IT, notes: [1, 2] }, { ...TRY_IT, kind: "scope", rule: "Change only what was asked.", notes: [3] }] },
    ]);
    notes(8);
    await makeTeamRules(room, db);
    note("Happened once", { ownedPaths: ["src/cart"] });
    note("The owner pinned it", { pinned: true });
    // The owner's words are kept, even when an old note says the same.
    note("Note 5", { triggerKind: "manual", fixPattern: "Ask me first" });

    const heard = formatLessonsForPrompt(db.selectRelevantLessons("p_shop", ["src/cart"]));
    expect(heard.split("\n").slice(1)).toEqual([
      "- Avoid: The owner pinned it -> Do: Fix: The owner pinned it",
      "- Avoid: Note 5 -> Do: Ask me first",
      `- ${TRY_IT.rule}`,
    ]);
  });

  it("never holds half a rule, nor more than two of one kind", () => {
    const { db, note } = board();
    const rule = (kind: "proof" | "look", text: string, hits: number) =>
      db.lessons.digest(Array.from({ length: hits }, (_, i) => note(`${text} ${i}`)), { kind, rule: text, forOwner: text });
    for (const [i, hits] of [9, 8, 7].entries()) rule("proof", `Proof rule ${i}`, hits);
    rule("look", "Look rule", 2);
    expect(db.selectRelevantLessons("p_shop", []).map((l) => l.fixPattern)).toEqual(["Proof rule 0", "Proof rule 1", "Look rule"]);

    const long = Array.from({ length: 5 }, (_, i) => ({ ...db.listProjectLessons("p_shop")[0]!, fixPattern: `${i} ${"word ".repeat(39)}end` }));
    const lines = formatLessonsForPrompt(long).split("\n").slice(1);
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.every((line) => line.endsWith("end"))).toBe(true);
  });
});
