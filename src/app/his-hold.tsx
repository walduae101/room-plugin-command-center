import { isHeldByOwner } from "../shared/governance-policy";
import { answerInWords } from "../shared/owner-meaning";
import type { DecisionCard, TaskItem } from "../shared/ui-model";
import { agoText, shortened, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

/** What he answered, in the words of the buttons he pressed and his own. */
export const answerOf = (card: DecisionCard, ar: boolean): string =>
  answerInWords(card, ar) || (card.answer ?? "");

/** The two sentences of `ownerHoldReason`. The agents read them, and the work keeps the one of the language the board had then. */
const HIS_DECISION = /^(?:قرار المالك: «|The owner's decision: ")(.+)[»"]\. /su;

export type HisHold = { words: string; at: number };

/**
 * His own words about work that rests because of them, and when he said them. Without words he stopped it with a
 * button. Null for work that rests for another reason.
 */
export function hisHold(task: TaskItem, decisions: readonly DecisionCard[], ar: boolean): HisHold | null {
  const card = decisions.find((d) => task.startWait?.code === "held" && d.id === task.startWait.questionId && d.status === "answered");
  if (card) return { words: answerOf(card, ar), at: card.answeredAt ?? task.updatedAt };
  if (!isHeldByOwner(task)) return null;
  return { words: HIS_DECISION.exec(task.blockedReason)?.[1] ?? "", at: task.updatedAt };
}

/** The same sentence wherever such work stands, in the language of the page. */
export function HisHoldText({ hold: { words, at }, ar }: { hold: HisHold; ar: boolean }) {
  const ago = agoText(at, Date.now(), ar);
  if (!words) return ar ? arabic`أوقفته ${ago}` : `You stopped it ${ago}`;
  return (
    <>
      {ar ? arabic`قلت ${ago}: «` : `You said ${ago}: “`}
      <OwnDir>{shortened(words, 120)}</OwnDir>
      {ar ? "»" : "”"}
    </>
  );
}

export const startAgain = (ar: boolean): string => (ar ? arabic`ابدأ العمل` : "Start the work");
