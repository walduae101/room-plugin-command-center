import type { EvidenceItem, TaskItem } from "../shared/ui-model";
import { plainSentences } from "./what-changed";

/** How the board records what he asked to be changed (`changeRequestLabel`), also from before it was switched to the other language. */
const HIS_REQUEST = /^(?:طلب المالك تعديلات|Owner requested changes): /;

/**
 * An agent on this computer can send work back over the same call, and the record names the owner for both.
 * Its orders are full of the words of the trade, or only "check", and he never wrote them.
 */
const readsLikeHim = (words: string): boolean => {
  // Each line for itself: a ready reason stands in the language of the board, and he goes on in any other.
  const plain = words.split("\n").flatMap((line) => plainSentences(line, /[\u0600-\u06ff]/.test(line)));
  return words !== "check" && plain.join(" ").length > words.length * 0.9;
};

/** Words that sent the work back as his. They are no result of it. */
export const isHisRequest = (e: Pick<EvidenceItem, "authorSeatId" | "summary">): boolean =>
  e.authorSeatId === null && HIS_REQUEST.test(e.summary);

/** The team has handed something over. Before that nothing can be approved or go into the project. */
export const hasHandedOver = (task: Pick<TaskItem, "stage">, evidence: readonly EvidenceItem[]): boolean =>
  task.stage === "done" || task.stage === "review" || evidence.some((e) => !isHisRequest(e));

/** From here on the board cuts the title of a report. */
const WHOLE_TITLE = 120;

/**
 * His request to its end. A part of one is no request: only the whole shows whether the words are his, and it
 * would stand there broken off in the middle of a word.
 */
const wholeRequest = ({ details, summary }: EvidenceItem): string =>
  details.trim() || (summary.length < WHOLE_TITLE ? summary.replace(HIS_REQUEST, "") : "");

/** What he asked for when he last sent this work back. Null when he never did, and once it is finished. */
export function lastWish(task: Pick<TaskItem, "id" | "stage">, evidence: readonly EvidenceItem[]): string | null {
  if (task.stage === "done") return null;
  const [newest] = evidence
    .filter((e) => e.taskId === task.id && isHisRequest(e))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(wholeRequest)
    .filter(readsLikeHim);
  return newest ?? null;
}
