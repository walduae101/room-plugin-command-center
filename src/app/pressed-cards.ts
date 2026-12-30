/**
 * What the owner pressed on a card, for as long as he can take it back. The card is gone from the page by
 * then, so this keeps what it needs to come back as he left it.
 */
import { heldKey } from "../shared/held-action";
import { ownerQueue, type OwnerQueueItem } from "../shared/owner-queue";
import type { BoardSnapshot } from "../shared/ui-model";
import { keptState } from "./ui";

/** He types there, or dictates: the microphone of the writing box is one of its other controls. */
const TYPING = "input:not([type='checkbox']), select, textarea, [contenteditable='true'], .cc-ask *";
export const isTyping = () => document.activeElement?.matches(TYPING) ?? false;

/** The place of his words in the writing box, as the box itself names it. */
export const wordsFor = (card: string) => `words for ${card}`;
export const askedAgainOn = (card: string) => `asked once more on ${card}`;
export const wordsInBox = (card: string) => String(keptState.get(wordsFor(card)) ?? "").trim();

type Pressed = {
  card: string;
  /** How the matter stood. It stands like that again after he has taken his press back. */
  stood: string;
  /** The one step of a task that he finished. */
  step: string | null;
  words: string;
  chosen: readonly string[];
  /** It did not work. His words are in their box again, and the page offers to repeat it. */
  failed: boolean;
  /** He has taken it back himself, so nobody has heard his words. */
  takenBack?: boolean;
  /**
   * The connection broke before the server had said that it arrived: the time of the board he saw then. His words
   * stay in the box until a newer board tells.
   */
  unsure?: number;
};
const PRESSED = "what he pressed";
const pressesSoFar = () => (keptState.get(PRESSED) as Record<string, Pressed> | undefined) ?? {};

/** He has pressed something on this card in this window, and nobody knows yet what comes of it. */
export const isPressedHere = (card: string): boolean => Object.values(pressesSoFar()).some((press) => press.card === card && !press.failed);

/** Before the board comes on which his press is gone: that board alone does not tell this from a press that was carried out. */
export function markTakenBack(key: string): void {
  const press = pressesSoFar()[key];
  if (press) keptState.set(PRESSED, { ...pressesSoFar(), [key]: { ...press, takenBack: true } });
}

/** A press that did not count after all. `atOnce`: he took it back himself, so he wants to see its card. */
export type Returned = { writes: boolean; chosen: readonly string[]; atOnce: boolean };
export const RETURNED = "cards that came back";

const standOf = (item: OwnerQueueItem): string =>
  JSON.stringify([item.since, item.kind === "own_step" ? item.steps.map((step) => step.id) : []]);

export function matterOn(board: BoardSnapshot, card: string): OwnerQueueItem | undefined {
  const { waiting, decided } = ownerQueue(board);
  return [...waiting, ...decided].find((item) => item.key === card);
}

/**
 * What stood in the writing box when he pressed leaves it, whether it went out or he pressed a button instead.
 * What he wrote after that stays.
 */
export function clearBox(card: string, stood: string): void {
  const inBox = wordsInBox(card);
  if (inBox.startsWith(stood)) keptState.set(wordsFor(card), inBox.slice(stood.length).trimStart());
}

/** Before the board shows it: what still stands in the box of a card that is gone becomes a message to the manager. */
export function rememberPress(
  key: string,
  { matter, step, words, chosen, unsure }: { matter: OwnerQueueItem; step: string | null; words: string; chosen: readonly string[]; unsure?: number },
): void {
  const card = matter.key;
  // Until it is certain, all he sees stays: a second yes sends the same, and the server takes only one.
  if (unsure === undefined) {
    clearBox(card, words);
    keptState.delete(askedAgainOn(card));
  }
  keptState.set(PRESSED, { ...pressesSoFar(), [key]: { card, stood: standOf(matter), step, words, chosen, failed: false, unsure } });
}

/** Whether his answer in these words has reached the question. */
const isAnsweredWith = (board: BoardSnapshot, card: string, words: string): boolean =>
  board.decisions.some((d) => heldKey.answer(d.id) === card && [d.manualAnswer, d.answer].some((said) => said?.includes(words)));

/**
 * What came of his presses. What was carried out is forgotten with all he had set and written for it. What
 * was not has his words in the writing box again. `sent`: the cards whose words have left the box since.
 */
export function followUp(board: BoardSnapshot): { returned: Record<string, Returned>; sent: readonly string[] } {
  const pressed: Record<string, Pressed> = {};
  const returned: Record<string, Returned> = {};
  const sent: string[] = [];
  for (const [key, was] of Object.entries(pressesSoFar())) {
    const { card, words, step, chosen, unsure, ...rest } = was;
    const row = board.heldActions?.find((held) => held.key === key);
    if (unsure !== undefined) {
      if (row) pressed[key] = { ...rest, card, words, step, chosen, failed: row.state === "failed" };
      else if (board.updatedAt === unsure) pressed[key] = was;
      const arrived = row ? row.state !== "failed" : words !== "" && isAnsweredWith(board, card, words);
      if (!arrived) continue;
      clearBox(card, words);
      sent.push(card);
      continue;
    }
    if (row && row.state !== "failed") {
      // He had it tried again. What he changed in the box by then was not a part of it.
      const goesAgain = was.failed && wordsInBox(card) === words;
      if (goesAgain) {
        keptState.delete(wordsFor(card));
        sent.push(card);
      }
      pressed[key] = was.failed ? { ...was, words: goesAgain ? words : "", failed: false } : was;
      continue;
    }
    if (row) pressed[key] = { ...was, failed: true };
    if (was.failed) continue;
    const item = matterOn(board, card);
    const stands = step ? item?.kind === "own_step" && item.steps.some(({ id }) => id === step) : item && standOf(item) === was.stood;
    if (!row && !stands && !was.takenBack) {
      keptState.delete(card);
      keptState.delete(wordsFor(card));
      continue;
    }
    if (words) keptState.set(wordsFor(card), [words, wordsInBox(card)].filter(Boolean).join("\n"));
    returned[card] = { writes: words !== "", chosen, atOnce: !row && !isTyping() };
  }
  keptState.set(PRESSED, pressed);
  return { returned, sent };
}
