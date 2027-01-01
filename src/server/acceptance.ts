import type { HandoffPacket, PipelineStep, TaskItem } from "../shared/model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { implementStepIndex } from "./task-start";

/**
 * What a task has to fulfil, written down before the work begins. The worker and the reviewer read the same list, and
 * from the first change on only a manager can alter it. Without that the list moved with every hand-in, and a review
 * found something new each time.
 */

export type TaskAcceptance = {
  criteria: string[];
  /** Who wrote them down first. */
  by: "manager" | "planner" | "worker" | null;
  /** The work has begun. */
  lockedAt: number | null;
  /** Every later change with the list it replaced. */
  changes: Array<{ at: number; reason: string; before: string[] }>;
};

export const NO_ACCEPTANCE: TaskAcceptance = { criteria: [], by: null, lockedAt: null, changes: [] };

/** With "2 to 7" in the rule every list had 6 or 7, and work with so many was sent back three times as often as with 3 or 4. */
export const MOST_CRITERIA = 5;
/** An agent that names a few more has not lost its work. */
const MOST_PROPOSED = 10;
export const CRITERION_CHARS = 400;
const MOST_CHANGES = 10;

/** For everybody who writes them: a manager, the planner or the agent of the first step. */
export const CRITERIA_RULE =
  "2 to 4 acceptance criteria, the most important first; a small task needs only 2. Each names one thing that a user or the code does afterwards in normal use, and that a test, a command or a look at the result can settle here. Take them from what the task asks for, and do not add cases that it does not speak of. Leave out sweeping ones that no check can ever settle ('never', 'in every case', 'no late or incomplete reply', 'everything else stays as it was'), reports, logs and other paper, devices that may not be at hand, and who made a picture, sound or text. They are fixed when the work begins, and the review judges by them.";

/** The same text twice, an empty line or a list mark is no criterion of its own. */
export function cleanCriteria(given: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  return (given ?? [])
    .map((text) => text.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, "").replace(/\s+/g, " ").trim().slice(0, CRITERION_CHARS))
    .filter((text) => text.length > 0 && !seen.has(text.toLowerCase()) && Boolean(seen.add(text.toLowerCase())))
    .slice(0, MOST_PROPOSED);
}

/**
 * Writes them down for a task that has none yet. What stands there already stays. A list that is too long or has too
 * long texts is not fixed: it goes on in the packet, where nothing of it is lost.
 */
export function proposeCriteria(
  db: ExecutiveCenterDb,
  taskId: string,
  given: readonly string[] | undefined,
  by: NonNullable<TaskAcceptance["by"]>,
): boolean {
  const criteria = cleanCriteria(given);
  const now = db.getTaskAcceptance(taskId);
  if (criteria.length === 0 || now.criteria.length > 0) return false;
  if (given!.length > MOST_PROPOSED || given!.some((text) => text.trim().length > CRITERION_CHARS + 10)) return false;
  db.setTaskAcceptance(taskId, { ...now, criteria, by });
  return true;
}

/** A manager alters them, also during the work. The reason and the old list are kept. */
export function changeCriteria(db: ExecutiveCenterDb, task: TaskItem, given: readonly string[], reason: string): boolean {
  const criteria = cleanCriteria(given);
  const now = db.getTaskAcceptance(task.id);
  if (criteria.length === 0 || criteria.join("\n") === now.criteria.join("\n")) return false;
  if (now.criteria.length === 0) return proposeCriteria(db, task.id, criteria, "manager");
  const change = { at: Date.now(), reason: reason.slice(0, 300), before: now.criteria };
  db.setTaskAcceptance(task.id, { ...now, criteria, changes: [...now.changes, change].slice(-MOST_CHANGES) });
  if (now.lockedAt !== null) {
    db.logActivity({
      projectId: task.projectId,
      taskId: task.id,
      actorSeatId: "seat_gm",
      kind: "criteria_changed",
      summary: sayInBoardLanguage(db)(
        `غيّر المدير شروط قبول هذا العمل أثناء تنفيذه: ${task.title}`,
        `A manager changed what this work has to fulfil while it was being done: ${task.title}`,
      ),
    });
  }
  return true;
}

/** From the step that changes files on, they stand. */
export function lockCriteria(db: ExecutiveCenterDb, taskId: string, steps: readonly PipelineStep[], stepIndex: number): void {
  if (stepIndex < implementStepIndex(steps)) return;
  const now = db.getTaskAcceptance(taskId);
  if (now.lockedAt === null) db.setTaskAcceptance(taskId, { ...now, lockedAt: Date.now() });
}

/** For the prompt of an agent that works on the task. */
export function formatCriteriaForWorker(
  { criteria, changes }: TaskAcceptance,
  { stepIndex, steps }: { stepIndex: number; steps: readonly PipelineStep[] },
): string {
  const implementStep = implementStepIndex(steps);
  if (criteria.length === 0) {
    if (stepIndex > implementStep) return "";
    const when = stepIndex < implementStep ? "Write them in this step" : "Write them down before you change a file";
    return `## Acceptance criteria\nNone are written down yet. ${when} and hand them in as handoffPacket.acceptanceCriteria: ${CRITERIA_RULE}`;
  }
  const changed = changes.at(-1);
  return [
    "## Acceptance criteria",
    "The review judges by this list, by faults in the result and by checks that fail, and by nothing else.",
    ...criteria.map((text, i) => `${i + 1}. ${text}`),
    changed ? `A manager changed the list: ${changed.reason}` : "",
    stepIndex >= implementStep
      ? "Check each of them yourself before you hand in, and say for each how you did and what came out. If one cannot be fulfilled or is wrong, say so in the caveats; only a manager can change it."
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * What the last step named, as far as the fixed list does not hold it. A later step repeats the list in its own words
 * and says there what it found out, also that something is not met.
 */
export function criteriaOfHandoff({ criteria }: TaskAcceptance, packet: HandoffPacket): string[] {
  return packet.acceptanceCriteria.filter((text) => !criteria.includes(cleanCriteria([text])[0] ?? ""));
}
