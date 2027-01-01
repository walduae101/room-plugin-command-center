import type Database from "better-sqlite3";
import { localDayKey } from "../shared/local-day";
import type { QualityDay } from "../shared/ui-model";

const DAY_MS = 86_400_000;
/** A task that came back this often cost more than the rest of the work on it. */
const LONG_ROUNDS = 4;
/** Numbers of a day still move for a while after it: work is reopened, and a chat reports what it used later. */
const OPEN_DAYS = 2;
const SHOWN_DAYS = 7;
const REFRESH_MS = 10 * 60_000;

const dayOf = (column: string) => `strftime('%Y-%m-%d', ${column} / 1000, 'unixepoch', 'localtime')`;

/** Each source gives the columns of the table below; those it knows nothing about are 0. */
const SOURCES = [
  `SELECT ${dayOf("finished_at")} AS day, project_id, 1 AS done, auto_revision_count = 0 AS first_attempt,
          auto_revision_count >= ${LONG_ROUNDS} AS long_rounds, auto_revision_count AS rounds, 0 AS tokens, 0 AS work_ms, 0 AS questions
     FROM tasks WHERE stage = 'done' AND finished_at IS NOT NULL`,
  `SELECT date_utc, project_id, 0, 0, 0, 0, new_tokens, 0, 0 FROM task_cost_daily`,
  `SELECT ${dayOf("created_at")}, project_id, 0, 0, 0, 0, 0, COALESCE(duration_ms, 0), 0 FROM model_outcomes`,
  // What the team settled by itself or got back did not take the owner's time.
  `SELECT ${dayOf("created_at")}, project_id, 0, 0, 0, 0, 0, 0, 1 FROM decisions WHERE sent_back_at IS NULL`,
  `SELECT ${dayOf("created_at")}, project_id, 0, 0, 0, 0, 0, 0, 1 FROM escalations
    WHERE sent_back_at IS NULL AND (level = 'human' OR resolved_by = 'owner')`,
];

/**
 * One row for each project and day: how much was finished, how much of it at the first attempt, what it took.
 * Tasks and questions go when a project is tidied up; these rows stay, so that a change can be judged by them.
 */
export class QualityLog {
  private writtenAt = 0;

  constructor(private readonly db: Database.Database) {}

  init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quality_daily (
        day TEXT NOT NULL,
        project_id TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        first_attempt INTEGER NOT NULL DEFAULT 0,
        long_rounds INTEGER NOT NULL DEFAULT 0,
        rounds INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        work_ms INTEGER NOT NULL DEFAULT 0,
        questions INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, project_id)
      );
    `);
  }

  /** Brings the days that can still change up to date; the first time every day there is something about. */
  write(now = Date.now()): void {
    if (now - this.writtenAt < REFRESH_MS && now >= this.writtenAt) return;
    this.writtenAt = now;
    const isNew = this.db.prepare("SELECT 1 FROM quality_daily LIMIT 1").get() === undefined;
    const since = isNew ? "" : localDayKey(now - (OPEN_DAYS - 1) * DAY_MS);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM quality_daily WHERE day >= ?").run(since);
      this.db
        .prepare(
          `INSERT INTO quality_daily (day, project_id, done, first_attempt, long_rounds, rounds, tokens, work_ms, questions)
           SELECT day, project_id, SUM(done), SUM(first_attempt), SUM(long_rounds), SUM(rounds), SUM(tokens), SUM(work_ms), SUM(questions)
             FROM (${SOURCES.join(" UNION ALL ")})
            WHERE day >= ? AND project_id IS NOT NULL
            GROUP BY day, project_id`,
        )
        .run(since);
    })();
  }

  /** The last days on which something was finished or asked, all projects together, newest first. */
  days(now = Date.now()): QualityDay[] {
    return this.db
      .prepare(
        `SELECT day, SUM(done) AS done, SUM(first_attempt) AS firstAttempt, SUM(questions) AS questions
           FROM quality_daily WHERE day > ? GROUP BY day HAVING SUM(done) > 0 OR SUM(questions) > 0 ORDER BY day DESC`,
      )
      .all(localDayKey(now - SHOWN_DAYS * DAY_MS)) as QualityDay[];
  }
}
