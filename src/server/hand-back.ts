import type { PluginThreadEventPayloads, RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TakeoverSession, TaskItem } from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { markFeedbackHeard } from "./task-start";

/** The first words of every hand-back message, by which it is found in Cloudroom's queue. */
export const HAND_BACK_MARK = "[OWNER TAKEOVER COMPLETED]";

/** An owner's hand-back whose agent has not finished a turn with it yet. */
export type HandBack = {
  /** The card as it was before the owner pressed. */
  card: TakeoverSession;
  /** The agent does not have it: Cloudroom has not answered yet, or it waits behind an earlier turn. */
  waits: boolean;
  /** The task's waiting instructions that go along. They stay on the task until the agent has the message. */
  feedbackIds: readonly string[];
  queuedMessageId: string | null;
  /** Set when it must not start the agent any more, although it may already be on its way. */
  overtakenBy: "owner" | "agent-error" | null;
};

/** threadId -> its hand-back. */
export const handBacks = new BoundedMap<string, HandBack>(500);

/** The owner is in the task's session, or his hand-back has not reached its agent yet. */
export function isOwnersSession(
  db: ExecutiveCenterDb,
  task: Pick<TaskItem, "id" | "activeThreadId">,
): boolean {
  return (
    db.findOpenTakeoverByTask(task.id) !== null ||
    (task.activeThreadId !== null && handBacks.get(task.activeThreadId)?.waits === true)
  );
}

/** The agent has the message, and with it the instructions that waited on the task. */
export function noteHandBackArrived(db: ExecutiveCenterDb, threadId: string, handBack: HandBack): void {
  handBack.waits = false;
  const task = db.getTask(handBack.card.taskId);
  if (task) markFeedbackHeard(db, task, threadId, handBack.feedbackIds);
}

/** False when the message is not in the queue any more, so the agent has it. */
export async function removeFromQueue(
  room: RoomPluginApi,
  threadId: string,
  queuedMessageId: string,
): Promise<boolean> {
  try {
    await room.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId });
    return true;
  } catch {
    return false;
  }
}

export function hasOpenWork(db: ExecutiveCenterDb, taskId: string): boolean {
  const task = db.getTask(taskId);
  return task !== null && task.stage !== "done";
}

/** Opens the card of a hand-back that did not get through. A newer card of the task takes its note. */
export function reopenCard(db: ExecutiveCenterDb, card: TakeoverSession): TakeoverSession | null {
  if (!hasOpenWork(db, card.taskId)) return null;
  const open = db.findOpenTakeoverByTask(card.taskId);
  if (!open || open.id === card.id) {
    return db.updateTakeoverSession(card.id, { status: card.status, resolvedAt: null });
  }
  const note = db.getTakeoverSession(card.id)?.ownerNote ?? "";
  db.updateTakeoverSession(open.id, { ownerNote: open.ownerNote || note });
  db.updateTakeoverSession(card.id, { resolvedAt: Date.now() });
  return null;
}

/**
 * The owner stops the task, finishes it or steps in again: a hand-back that the agent does not have
 * yet must not reach it any more, and its card opens again.
 */
export async function callOffHandBack(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
): Promise<void> {
  const handBack = handBacks.get(threadId);
  handBacks.delete(threadId);
  if (!handBack?.waits) return;
  handBack.overtakenBy = "owner";
  if (
    handBack.queuedMessageId &&
    !(await removeFromQueue(room, threadId, handBack.queuedMessageId))
  ) {
    noteHandBackArrived(db, threadId, handBack);
    return;
  }
  reopenCard(db, handBack.card);
}

type QueuedMessage = PluginThreadEventPayloads["message.dispatched"]["entry"];

/** Cloudroom gave a message from its queue to the agent. */
export function noteMessageDispatched(db: ExecutiveCenterDb, message: QueuedMessage): void {
  const handBack = handBacks.get(message.threadId);
  const isHandBack = message.content.some(
    (part) => part.type === "text" && part.text.startsWith(HAND_BACK_MARK),
  );
  if (handBack?.waits && isHandBack) noteHandBackArrived(db, message.threadId, handBack);
}

/** True when a message that was taken out of the queue was the hand-back, so its card is open again. */
export function noteMessageCancelled(db: ExecutiveCenterDb, message: QueuedMessage): boolean {
  const handBack = handBacks.get(message.threadId);
  if (handBack?.queuedMessageId !== message.id) return false;
  handBacks.delete(message.threadId);
  return goesOnIn(db, handBack, message.threadId) && reopenCard(db, handBack.card) !== null;
}

/**
 * The agent failed before it got through the hand-back. Opens the card again, so that it takes the
 * error, and names it when the hand-back can go to a new agent right away.
 */
export function reopenHandBackCutByError(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
): string | null {
  const handBack = handBacks.get(threadId);
  if (!handBack) return null;
  if (handBack.waits && !handBack.queuedMessageId) {
    // Cloudroom has not answered yet: the owner's press itself goes on with a new agent.
    handBack.overtakenBy = "agent-error";
    return null;
  }
  handBacks.delete(threadId);
  if (handBack.waits) void removeFromQueue(room, threadId, handBack.queuedMessageId!);
  const card = goesOnIn(db, handBack, threadId) ? reopenCard(db, handBack.card) : null;
  return card && !db.getProject(card.projectId)?.pausedByOwner ? card.id : null;
}

function goesOnIn(db: ExecutiveCenterDb, handBack: HandBack, threadId: string): boolean {
  const task = db.getTask(handBack.card.taskId);
  return task?.stage === "doing" && task.activeThreadId === threadId;
}
