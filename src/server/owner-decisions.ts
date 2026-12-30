import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { ownerGateReason, type OwnerGateCategory } from "../shared/governance-policy";
import { heldKey } from "../shared/held-action";
import type { DecisionCard, InteractionUiSpec } from "../shared/model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { buildDecisionUiSpec } from "./generative-ui";
import { sendPhonePushAlert, waitsForOwner } from "./phone-push";
import { sendScreenNotice } from "./screen-notice";

/** Tells the owner on the screen and on his phone that a card waits for him, unless he wants to see it later. */
export function callOwner(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  card: DecisionCard,
  { kind, reason, threadId }: { kind: "approval" | "decision"; reason: string; threadId?: string | null },
): void {
  const about = { kind: "decision", id: card.id } as const;
  if (!waitsForOwner(db, about)) return;
  const project = card.projectId ? db.getProject(card.projectId) : null;
  const projectName = project?.name ?? sayInBoardLanguage(db)("عام", "General");
  sendScreenNotice(room, {
    key: heldKey.answer(card.id),
    kind,
    projectId: card.projectId,
    projectName,
    taskId: card.taskId,
    title: card.prompt.slice(0, 160),
    reason,
    createdAt: card.createdAt,
  });
  void sendPhonePushAlert(room, db, {
    category: "escalation",
    about,
    threadId: threadId ?? project?.gmThreadId ?? db.getGmThreadId(),
    title: projectName,
    text: card.prompt,
  }).catch(() => undefined);
}

/**
 * Asks the owner about one of his 5 decisions. The card waits for him and nobody answers it in his
 * name, but it holds nothing else: only an open `requirements` question stops a whole project.
 */
export function askOwnerAboutGate(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: Omit<Parameters<ExecutiveCenterDb["askDecision"]>[0], "category" | "blocking" | "appliedChoice" | "ownerGate"> & {
    gate: OwnerGateCategory;
    /** The answers that mean nothing until he adds something, when somebody has read them. */
    needsWords?: readonly string[];
    uiSpec?: InteractionUiSpec | null;
    /** The session to open from the phone alert. */
    threadId?: string | null;
  },
): DecisionCard {
  const { gate, needsWords, uiSpec, threadId, ...fields } = input;
  const card = db.askDecision({ ...fields, category: "approval", blocking: true, ownerGate: gate });
  if (needsWords) db.setNeedsWords(card.id, needsWords);
  db.updateDecisionUiSpec(card.id, uiSpec ?? buildDecisionUiSpec(card, db.getLocale()));
  const ar = db.getLocale() === "ar";
  const reason = ownerGateReason(gate, ar) || (ar ? "بانتظار قرارك." : "Waiting for your decision.");
  callOwner(room, db, card, { kind: "approval", reason, threadId });
  return card;
}
