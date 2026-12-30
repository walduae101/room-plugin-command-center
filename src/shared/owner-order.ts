import { taskName } from "./governance-policy";
import type { TaskItem } from "./ui-model";

/** Proposals beside each other in one chat: the one the manager recommends, and at most two others. */
export const MOST_PROPOSALS = 3;
export const MOST_ORDER_WORK = 6;
export const MOST_ORDER_TITLE = 80;
export const MOST_ORDER_OUTCOME = 240;
/** An offer he has not taken up by then no longer fits what stands on the board. */
export const PROPOSAL_KEPT_MS = 7 * 24 * 60 * 60_000;
/** Orders of one chat that he has given and not put away. */
const MOST_GIVEN = 4;

/** The chat with the Executive GM. Every other scope is the id of the project whose manager proposed it. */
export const EXECUTIVE_SCOPE = "executive";

/** `giving`: he has given it, and its work is being created or started. */
export type OwnerOrderState = "proposed" | "giving" | "given";

/** One piece of work in an order: a task of the board, or one that is created when he gives the order. */
export type OrderWork = {
  /** Null until the task exists. Kept at once, so that a restart in between creates nothing twice. */
  taskId: string | null;
  title: string;
  targetOutcome: string;
  description: string;
  ownedPaths: string[];
  /** The places in this list, counted from 0, of what has to be finished first. */
  after: number[];
};

/** An order as the server keeps it. */
export type OwnerOrder = {
  id: string;
  scope: string;
  projectId: string | null;
  title: string;
  /** What he gets from it. */
  outcome: string;
  /** What stays his decision, and is asked separately. */
  ownerKeeps: string | null;
  work: OrderWork[];
  /** Only without work of its own: the words that go to the manager. */
  message: string | null;
  state: OwnerOrderState;
  /** He asked for a change. The manager proposes it anew. */
  changeAsked: boolean;
  createdAt: number;
  givenAt: number | null;
};

/** An order as his windows get it. */
export type OwnerOrderCard = Omit<OwnerOrder, "work" | "message"> & {
  work: Array<{ taskId: string | null; title: string; done: boolean }>;
};

/** Orders with the same one are ways to the same: he gives one of them, and the others go. */
export const orderMatter = ({ scope, projectId }: Pick<OwnerOrder, "scope" | "projectId">): string => `${scope} ${projectId}`;

/**
 * What the board shows of the orders. How far one has come is read from its tasks and never told by an agent.
 * What has gone since then is left out, and an order of which nothing is left disappears.
 */
export function orderCards(orders: readonly OwnerOrder[], taskOf: (id: string) => TaskItem | null, now: number): OwnerOrderCard[] {
  return orders.flatMap((order): OwnerOrderCard[] => {
    const isProposed = order.state === "proposed";
    if (isProposed && now - order.createdAt > PROPOSAL_KEPT_MS) return [];
    const work = order.work.flatMap(({ taskId, title }) => {
      if (!taskId) return isProposed || order.state === "giving" ? [{ taskId, title, done: false }] : [];
      const task = taskOf(taskId);
      const done = task?.stage === "done";
      return !task || (isProposed && done) ? [] : [{ taskId, title: taskName(task), done }];
    });
    if (order.work.length > 0 && work.length === 0) return [];
    const { message: _, ...shown } = order;
    return [{ ...shown, work }];
  });
}

/** The newest orders first. What he has given stays until he puts it away, as far as there is room. */
export function keptOrders(orders: readonly OwnerOrder[], now: number): OwnerOrder[] {
  const given = new Map<string, number>();
  return orders.filter((order) => {
    if (order.state === "proposed") return now - order.createdAt <= PROPOSAL_KEPT_MS;
    const before = given.get(order.scope) ?? 0;
    given.set(order.scope, before + 1);
    return before < MOST_GIVEN;
  });
}

export const isFinishedOrder = (order: Pick<OwnerOrderCard, "state" | "work">): boolean =>
  order.state !== "proposed" && order.work.length > 0 && order.work.every((item) => item.done);
