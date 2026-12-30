import { isHeldByOwner } from "../shared/governance-policy";
import type { ExecutiveCenterDb } from "./db";
import { asHeMeant } from "./owner-answers";
import { findLookForLater } from "./task-start";

/**
 * What a manager's tool answers instead of moving a task that the owner stopped, put on hold or decides about at
 * this moment; null when he may act on it. `newLook`: he brings new options for it, which is what he waits with it for.
 */
export function ownerHoldRefusal(db: ExecutiveCenterDb, taskId: string, { newLook = false } = {}): string | null {
  const task = db.getTask(taskId);
  if (task && db.isOwnerDeciding(taskId)) {
    return `OWNER_IS_DECIDING: the owner has just pressed something about "${task.title}". Nothing was changed. The team gets it within 10 seconds: read the task again then, and do only what is still needed.`;
  }
  const later = task && !newLook ? findLookForLater(db, task) : null;
  if (later) {
    return [
      `WAITS_FOR_HIS_CHOICE: the owner wants to choose the look of "${task!.title}" later. ${JSON.stringify(asHeMeant(later.card.manualAnswer ?? "", later.card.pressed, false))} (question: ${later.card.prompt}).`,
      "Nothing was changed. It goes on by itself once he has chosen: do not start, finish, replace or copy it, and do not ask him to confirm. Go on with the other tasks.",
      later.asked
        ? `The new options are in front of him (${later.asked.id}).`
        : "Once he has sent what he speaks of, call hq_propose_design_options with options made after it, the same prompt and newLookBecause.",
    ].join(" ");
  }
  if (!task || !isHeldByOwner(task)) return null;
  return [
    `OWNER_STOPPED: "${task.title}" is on hold at the owner's own wish${task.blockedReason ? ` (${task.blockedReason})` : ""}.`,
    "Nothing was changed. Only his own click lets it go on: do not start, finish, replace or copy it, and do not ask him to confirm. Go on with the other tasks.",
  ].join(" ");
}
