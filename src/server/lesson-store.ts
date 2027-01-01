import type Database from "better-sqlite3";
import {
  LESSON_RULE_KINDS,
  LESSON_TRIGGER_KINDS,
  doOwnedPathsOverlap,
  makeId,
  type LessonRuleKind,
  type LessonTriggerKind,
  type ProjectLesson,
} from "../shared/ui-model";
import { cleanFreeText } from "./redaction";

type Row = Record<string, unknown>;

/** `digested_into` of a note that holds nothing to learn. The note itself stays in the table. */
const NOTHING = "nothing";
/** On the board and in the prompts: rules, the owner's own lessons, and notes that no rule has been made of yet. */
const SHOWN = "digested_into IS NULL";
const NEWEST_FIRST = "pinned DESC, hit_count DESC, last_used_at DESC";
/** So many rules of one kind go into a prompt, so that the commonest mistake leaves room for the others. */
const PER_KIND = 2;

const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);
const asPaths = (paths: readonly string[]) => [...new Set(paths.map((p) => p.trim().slice(0, 300)).filter(Boolean))].slice(0, 20);

function storedPaths(raw: unknown): string[] {
  try {
    const paths: unknown = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(paths) ? paths.map(String).slice(0, 20) : [];
  } catch {
    return [];
  }
}

function toLesson(r: Row): ProjectLesson {
  const rule = LESSON_RULE_KINDS.find((kind) => kind === r.rule_kind);
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    scopePaths: storedPaths(r.scope_paths_json),
    triggerKind: LESSON_TRIGGER_KINDS.find((kind) => kind === r.trigger_kind) ?? "manual",
    ...(rule ? { rule } : {}),
    antiPattern: String(r.anti_pattern ?? ""),
    fixPattern: String(r.fix_pattern ?? ""),
    hitCount: Math.max(1, Number(r.hit_count ?? 1) || 1),
    pinned: Number(r.pinned ?? 0) !== 0,
    lastUsedAt: Number(r.last_used_at ?? 0),
    createdAt: Number(r.created_at ?? 0),
  };
}

/**
 * What the team has learned in a project. Every failure leaves a note in its own words. `team-rules.ts` turns
 * the notes into rules: rows of the same table with a `rule_kind`, counted once for every note behind them.
 */
export class LessonStore {
  constructor(private readonly db: Database.Database) {}

  private get(id: string): ProjectLesson | null {
    const row = this.db.prepare("SELECT * FROM project_lessons WHERE id = ?").get(id) as Row | undefined;
    return row ? toLesson(row) : null;
  }

  private insert(lesson: Omit<ProjectLesson, "id" | "lastUsedAt" | "createdAt">, at = Date.now()): ProjectLesson {
    const id = makeId("lsn");
    this.db
      .prepare(
        `INSERT INTO project_lessons
         (id, project_id, scope_paths_json, trigger_kind, rule_kind, anti_pattern, fix_pattern, hit_count, pinned, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        lesson.projectId,
        JSON.stringify(asPaths(lesson.scopePaths)),
        lesson.triggerKind,
        lesson.rule ?? null,
        lesson.antiPattern,
        lesson.fixPattern,
        lesson.hitCount,
        lesson.pinned ? 1 : 0,
        at,
        at,
      );
    return this.get(id)!;
  }

  record(input: {
    projectId: string;
    scopePaths?: string[];
    triggerKind: LessonTriggerKind;
    antiPattern: string;
    fixPattern: string;
    pinned?: boolean;
  }): ProjectLesson {
    input = cleanFreeText(input);
    const antiPattern = oneLine(input.antiPattern, 320);
    const fixPattern = oneLine(input.fixPattern, 320);
    if (!antiPattern || !fixPattern) throw new Error("Lesson antiPattern and fixPattern are required.");
    const scopePaths = asPaths(input.scopePaths ?? []);
    const same = (
      this.db.prepare("SELECT * FROM project_lessons WHERE project_id = ? AND rule_kind IS NULL").all(input.projectId) as Row[]
    ).find(
      (r) =>
        oneLine(String(r.anti_pattern ?? ""), 320).toLowerCase() === antiPattern.toLowerCase() &&
        // What he tells the team himself never disappears behind a note that is already part of a rule.
        (input.triggerKind !== "manual" || r.digested_into === null),
    );
    if (!same) {
      return this.insert({ ...input, scopePaths, antiPattern, fixPattern, hitCount: 1, pinned: input.pinned ?? false });
    }
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE project_lessons SET scope_paths_json = ?, fix_pattern = ?, pinned = ?,
           hit_count = hit_count + 1, last_used_at = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(asPaths([...storedPaths(same.scope_paths_json), ...scopePaths])),
        fixPattern,
        Number(input.pinned ?? same.pinned),
        now,
        same.id,
      );
    this.db.prepare("UPDATE project_lessons SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?").run(now, same.digested_into);
    return this.get(String(same.id))!;
  }

  list(projectId?: string | null): ProjectLesson[] {
    const rows = projectId
      ? this.db.prepare(`SELECT * FROM project_lessons WHERE project_id = ? AND ${SHOWN} ORDER BY ${NEWEST_FIRST} LIMIT 80`).all(projectId)
      : this.db
          .prepare(
            `SELECT * FROM (
               SELECT *, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY ${NEWEST_FIRST}) AS place
               FROM project_lessons WHERE ${SHOWN}
             ) WHERE place <= 80 ORDER BY ${NEWEST_FIRST}`,
          )
          .all();
    return (rows as Row[]).map(toLesson);
  }

  /**
   * What the next agent hears: what the owner told or pinned, then what went wrong at least twice. Something
   * that happened once in other work only takes attention away from the task.
   */
  relevant(projectId: string, ownedPaths: readonly string[], limit = 5): ProjectLesson[] {
    const isHis = (l: ProjectLesson) => l.pinned || l.triggerKind === "manual";
    const score = (l: ProjectLesson) =>
      (l.pinned ? 200 : isHis(l) ? 100 : 0) +
      Math.min(30, l.hitCount) +
      (ownedPaths.length > 0 && l.scopePaths.length > 0 && doOwnedPathsOverlap(l.scopePaths, ownedPaths) ? 15 : 0);
    const ofKind = new Map<string, number>();
    return this.list(projectId)
      .filter((l) => isHis(l) || l.hitCount >= 2)
      .sort((a, b) => score(b) - score(a) || b.lastUsedAt - a.lastUsedAt)
      .filter((l) => {
        if (isHis(l) || !l.rule) return true;
        const before = ofKind.get(l.rule) ?? 0;
        ofKind.set(l.rule, before + 1);
        return before < PER_KIND;
      })
      .slice(0, limit);
  }

  setPinned(id: string, pinned: boolean): ProjectLesson | null {
    this.db.prepare("UPDATE project_lessons SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id);
    return this.get(id);
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM project_lessons WHERE id = ?").run(id);
  }

  /** Notes of the team without a rule, by project. What the owner told or pinned stays in his words. */
  waiting(): Array<{ projectId: string; count: number; oldest: number }> {
    return this.db
      .prepare(
        `SELECT project_id AS projectId, COUNT(*) AS count, MIN(created_at) AS oldest FROM project_lessons
         WHERE ${SHOWN} AND rule_kind IS NULL AND trigger_kind != 'manual' AND pinned = 0 GROUP BY project_id`,
      )
      .all() as Array<{ projectId: string; count: number; oldest: number }>;
  }

  /** The oldest of these notes. */
  notes(projectId: string, limit: number): ProjectLesson[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM project_lessons
         WHERE project_id = ? AND ${SHOWN} AND rule_kind IS NULL AND trigger_kind != 'manual' AND pinned = 0
         ORDER BY created_at, rowid LIMIT ?`,
      )
      .all(projectId, limit) as Row[];
    return rows.map(toLesson);
  }

  rules(projectId: string, limit: number): ProjectLesson[] {
    const rows = this.db
      .prepare(`SELECT * FROM project_lessons WHERE project_id = ? AND rule_kind IS NOT NULL ORDER BY ${NEWEST_FIRST} LIMIT ?`)
      .all(projectId, limit) as Row[];
    return rows.map(toLesson);
  }

  /** Puts notes behind a rule: one that is there, a new one, or none when there is nothing to learn from them. */
  digest(
    notes: readonly ProjectLesson[],
    into: { id: string } | { kind: LessonRuleKind; forOwner: string; rule: string } | null,
  ): void {
    if (notes.length === 0) return;
    this.db.transaction(() => {
      let ruleId = NOTHING;
      if (into) {
        const hits = notes.reduce((sum, n) => sum + n.hitCount, 0);
        const lastUsedAt = Math.max(...notes.map((n) => n.lastUsedAt));
        const before = "id" in into ? this.get(into.id) : null;
        // The owner struck it out in the meantime.
        if ("id" in into && !before) return;
        const rule =
          before ??
          this.insert({
            projectId: notes[0]!.projectId,
            scopePaths: [],
            triggerKind: notes[0]!.triggerKind,
            rule: "kind" in into ? into.kind : undefined,
            antiPattern: "kind" in into ? oneLine(into.forOwner, 320) : "",
            fixPattern: "kind" in into ? oneLine(into.rule, 320) : "",
            hitCount: hits,
            pinned: false,
          });
        ruleId = rule.id;
        this.db
          .prepare("UPDATE project_lessons SET hit_count = ?, scope_paths_json = ?, last_used_at = MAX(?, ?) WHERE id = ?")
          .run(
            before ? before.hitCount + hits : hits,
            JSON.stringify(asPaths([...rule.scopePaths, ...notes.flatMap((n) => n.scopePaths)])),
            before?.lastUsedAt ?? 0,
            lastUsedAt,
            ruleId,
          );
      }
      const put = this.db.prepare("UPDATE project_lessons SET digested_into = ? WHERE id = ?");
      for (const note of notes) put.run(ruleId, note.id);
    })();
  }
}
