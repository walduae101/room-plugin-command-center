import type Database from "better-sqlite3";
import { makeId, type ModelOutcomeStat, type RiskLevel } from "../shared/ui-model";
import type { TaskReviewState } from "./review-rounds";

/** So many results of the same risk a model needs before they say anything about it. */
export const RESULTS_NEEDED = 10;
/** The better of two models gets this much more work through at once before the order follows it. */
const CLEAR_DIFFERENCE = 0.25;
/** Models on neighbouring places of a list are at most this far apart in the score. */
const NEXT_PLACE = 150;

export type ModelResult = {
  passed: number;
  /** Sent back after the review. */
  revised: number;
  failed: number;
  /** The results that say something about the model itself. */
  counted: number;
  /** The share of `counted` that was accepted. */
  rate: number;
};

/** Stored keys carry the effort or a note ("codex/x (high) [project override]"): one model. */
export const modelOfKey = (key: string): string => key.replace(/(?:\s+(?:\([^()]*\)|\[[^[\]]*\]))+$/, "");

/** What became of the work of each model. */
export class ModelResults {
  constructor(private readonly db: Database.Database) {}

  record(input: {
    projectId: string;
    taskId: string;
    seatId?: string | null;
    modelKey: string;
    outcome: "passed" | "revised" | "failed";
    durationMs?: number | null;
  }): void {
    const key = input.modelKey.trim().slice(0, 180);
    if (!key) return;
    this.db
      .prepare(
        `INSERT INTO model_outcomes (id, project_id, task_id, seat_id, model_key, outcome, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        makeId("mout"),
        input.projectId,
        input.taskId,
        input.seatId ?? null,
        key,
        input.outcome,
        input.durationMs ?? null,
        Date.now(),
      );
  }

  /**
   * The work was accepted or sent back: that goes to every model that worked on it since the last time, for
   * each step to the one that finished it.
   */
  recordVerdict(
    task: { id: string; projectId: string },
    outcome: "passed" | "revised",
    workers: TaskReviewState["workers"],
    handedInAt: number,
  ): void {
    const { last } = this.db
      .prepare("SELECT MAX(created_at) AS last FROM model_outcomes WHERE task_id = ? AND outcome != 'failed'")
      .get(task.id) as { last: number | null };
    const steps = new Set<number>();
    for (const [i, worker] of workers.entries()) {
      const { at = 0, step, providerId, model, seatId } = worker;
      if (at <= (last ?? 0) || !model || steps.has(step)) continue;
      steps.add(step);
      const end = workers[i - 1]?.at ?? handedInAt;
      this.record({
        projectId: task.projectId,
        taskId: task.id,
        seatId,
        modelKey: `${providerId}/${model}`,
        outcome,
        durationMs: end > at ? end - at : null,
      });
    }
  }

  list(projectId?: string | null): ModelOutcomeStat[] {
    const rows = this.db
      .prepare(
        `SELECT model_key,
                COUNT(*) as total,
                SUM(CASE WHEN outcome = 'passed' THEN 1 ELSE 0 END) as passed,
                SUM(CASE WHEN outcome = 'revised' THEN 1 ELSE 0 END) as revised,
                SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) as failed
         FROM model_outcomes
         WHERE ? IS NULL OR project_id = ?
         GROUP BY model_key
         ORDER BY total DESC
         LIMIT 16`,
      )
      .all(projectId || null, projectId || null) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      modelKey: String(r.model_key),
      total: Number(r.total ?? 0),
      passed: Number(r.passed ?? 0),
      revised: Number(r.revised ?? 0),
      failed: Number(r.failed ?? 0),
    }));
  }

  /** By model, of the last `windowDays`. With `risk` only work of that risk, because hard work comes back more often. */
  byModel(seatId?: string | null, windowDays = 14, risk?: RiskLevel): Map<string, ModelResult> {
    const since = Date.now() - Math.max(1, windowDays) * 86_400_000;
    const rows = this.db
      .prepare(
        `SELECT o.model_key, o.outcome, o.duration_ms
         FROM model_outcomes o LEFT JOIN tasks t ON t.id = o.task_id
         WHERE o.created_at >= ? AND (? IS NULL OR o.seat_id = ?) AND (? IS NULL OR t.risk_level = ?)
         ORDER BY o.created_at DESC LIMIT 400`,
      )
      .all(since, seatId || null, seatId || null, risk ?? null, risk ?? null) as Array<{
      model_key: string;
      outcome: string;
      duration_ms: number | null;
    }>;
    const map = new Map<string, ModelResult>();
    for (const r of rows) {
      const key = modelOfKey(String(r.model_key));
      const cur = map.get(key) ?? { passed: 0, revised: 0, failed: 0, counted: 0, rate: 0.5 };
      if (r.outcome === "passed") cur.passed += 1;
      else if (r.outcome === "revised") cur.revised += 1;
      else if (r.outcome === "failed") cur.failed += 1;
      // Older failures were also written down for a used-up quota, and have no duration.
      if (r.outcome !== "failed" || r.duration_ms !== null) cur.counted += 1;
      cur.rate = cur.counted > 0 ? cur.passed / cur.counted : 0.5;
      map.set(key, cur);
    }
    return map;
  }
}

/**
 * The order of the list with what the results say about it: two neighbours change places when both have
 * enough results and the second is clearly better. None moves further than one place, so one good or bad
 * week never turns the owner's list around.
 */
export function followClearResults<T extends { score: number; entry: { providerId: string; model: string } }>(
  ordered: readonly T[],
  results: ReadonlyMap<string, ModelResult>,
): T[] {
  const out = [...ordered];
  const of = ({ entry }: T) => results.get(`${entry.providerId}/${entry.model}`);
  for (let i = 0; i + 1 < out.length; i += 1) {
    const [first, second] = [out[i]!, out[i + 1]!];
    const [a, b] = [of(first), of(second)];
    if (!a || !b || a.counted < RESULTS_NEEDED || b.counted < RESULTS_NEEDED) continue;
    if (first.score - second.score > NEXT_PLACE || b.rate - a.rate < CLEAR_DIFFERENCE) continue;
    out[i] = second;
    out[i + 1] = first;
    i += 1;
  }
  return out;
}
