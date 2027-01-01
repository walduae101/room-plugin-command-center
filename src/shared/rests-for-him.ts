import type { OwnerQueue, OwnerQueueItem } from "./owner-queue";
import { decisionWaitsForOwner, type BoardSnapshot } from "./ui-model";

type Queue = Pick<OwnerQueue, "waiting" | "later">;

/** An agent works on beside a question that holds nothing up, and beside a step the owner does himself. */
const stopsAgent = (item: OwnerQueueItem) => item.kind !== "own_step" && (item.kind !== "decision" || decisionWaitsForOwner(item.card));

/**
 * All work that rests because of him: it waits for him, or he has put it off. The one answer to that question, so
 * that every page, row, chat and message says the same about who works.
 */
export function restsForHim(board: Pick<BoardSnapshot, "tasks">, { waiting, later }: Queue): ReadonlySet<string> {
  const doing = new Set(board.tasks.flatMap((t) => (t.stage === "doing" ? [t.id] : [])));
  // What he said about blocked work, or work that has not begun, stands in its own words.
  const putOff = later.filter(({ kind, why }) => why !== "rewriting" && kind !== "blocked" && kind !== "put_off");
  return new Set(
    [...waiting, ...putOff].flatMap((item) => {
      const tasks = item.kind === "sign_in" ? item.signIn.taskIds : item.taskId ? [item.taskId] : [];
      return stopsAgent(item) ? tasks : tasks.filter((id) => !doing.has(id));
    }),
  );
}

/** The same, with everything he has put off himself: the team is not late with any of it. */
export const upToHim = (board: Pick<BoardSnapshot, "tasks">, queue: Queue): ReadonlySet<string> =>
  new Set([...restsForHim(board, queue), ...queue.later.flatMap(({ taskId, why }) => (taskId && why !== "rewriting" ? [taskId] : []))]);
