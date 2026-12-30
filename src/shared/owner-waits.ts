import type { DecisionCard, TakeoverSession, TaskItem } from "./ui-model";
import { arabic } from "./arabic";

/** After this long without a sign of its agent, a task that asked the owner for something rests. */
export const RESTS_FOR_OWNER_AFTER_MS = 10 * 60_000;

/** True when nobody works on the task: it asked the owner for something and has been quiet since. */
export function restsForOwner(
  session: Pick<TakeoverSession, "status" | "updatedAt">,
  lastHeartbeatAt: number | null | undefined,
  now: number,
): boolean {
  return (
    session.status === "waiting_human" &&
    now - Math.max(session.updatedAt, lastHeartbeatAt ?? 0) >= RESTS_FOR_OWNER_AFTER_MS
  );
}

type Waiting = Pick<TaskItem, "id" | "stage" | "startWait" | "dependsOn">;

/**
 * Reads once which task waits for which. The answer holds the given tasks and every open task that cannot go on
 * before them, directly or through other tasks.
 */
export function readWaiters(tasks: readonly Waiting[]): (taskIds: Iterable<string>) => Set<string> {
  const waitersOf = new Map<string, string[]>();
  for (const { id, stage } of tasks) if (stage !== "done") waitersOf.set(id, []);
  for (const task of tasks) {
    if (task.stage !== "backlog" && task.stage !== "blocked") continue;
    for (const id of [...(task.dependsOn ?? []), ...(task.startWait?.taskIds ?? [])]) waitersOf.get(id)?.push(task.id);
  }
  return (taskIds) => {
    const held = new Set(taskIds);
    // The loop also comes to those that are added in it.
    for (const id of held) for (const waiter of waitersOf.get(id) ?? []) held.add(waiter);
    return held;
  };
}

/** The open tasks that cannot go on before `taskId` does. */
export function tasksBehind(tasks: readonly Waiting[], taskId: string): Set<string> {
  const behind = readWaiters(tasks)([taskId]);
  behind.delete(taskId);
  return behind;
}

/** Queued tasks the project manager put off. They start again when the owner or the manager says so. */
export function putOffTasks<T extends Pick<TaskItem, "stage" | "startWait">>(tasks: readonly T[]): T[] {
  return tasks.filter((t) => t.stage === "backlog" && t.startWait?.code === "held");
}

/** Put off until the owner answers one question (this one, if given): no time starts it, his answer does. */
export function restsUntilAnswer(wait: TaskItem["startWait"], questionId = wait?.questionId): boolean {
  return wait?.code === "held" && wait.retryAt === null && Boolean(questionId) && wait.questionId === questionId;
}

/**
 * An open question that keeps the task it names waiting. Whatever this task is stuck on is asked with it and
 * settled by its answer, so it is no matter of its own. A choice between looks is about something else.
 */
export function standsForObstacle(
  card: Pick<DecisionCard, "id" | "status" | "taskId" | "category" | "designOptions" | "blocking">,
  tasks: readonly Pick<TaskItem, "stage" | "startWait">[],
): boolean {
  if (card.status !== "open" || !card.taskId || card.category === "design" || card.designOptions.length > 0) return false;
  return card.blocking || tasks.some((t) => t.stage === "backlog" && restsUntilAnswer(t.startWait, card.id));
}

/** Tasks whose obstacle is asked with a question: it waits for the owner, and none of the managers can settle it. */
export const tasksInQuestion = (
  decisions: readonly Parameters<typeof standsForObstacle>[0][],
  tasks: Parameters<typeof standsForObstacle>[1],
): Set<string> => new Set(decisions.flatMap((d) => (standsForObstacle(d, tasks) ? [d.taskId!] : [])));

/** How managers write that only the owner can let the work go on. Without vowel signs and with a plain alef. */
const OWNERS_WORD =
  /المالك|للمالك|ماذون|قرار[^.،]{0,30} مخول|اذن (?:صريح|جديد)|توجيه صريح|\bowner\b|explicit (?:permission|approval|authori[sz]ation)|authori[sz]ed (?:decision|window)/i;

export function needsOwnersWord(reason: string): boolean {
  return OWNERS_WORD.test(reason.replace(/[\u064B-\u0652\u0640]/g, "").replace(/[أإآ]/g, arabic`ا`));
}

const saysOwner = (task: Pick<TaskItem, "startWait">) =>
  needsOwnersWord(`${task.startWait?.ar ?? ""} ${task.startWait?.en ?? ""}`);

/** Put off until the owner says something, whether or not a question asks him. */
export function putOffForOwner<T extends Pick<TaskItem, "stage" | "startWait">>(tasks: readonly T[]): T[] {
  return putOffTasks(tasks).filter((t) => t.startWait?.questionId || saysOwner(t));
}
