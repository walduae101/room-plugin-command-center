import { missingLine, wholeEntries } from "../shared/cut-text";
import type { TaskItem } from "../shared/model";
import type { ExecutiveCenterDb } from "./db";
import { wrapUntrustedData } from "./prompt-guard";
import { MAX_REPAIR_CYCLES } from "./review-rounds";

/**
 * What sends work back, in the same words for the agent that checks, the reviewer and the manager. Without it each round
 * looked at cases that nobody had asked about before, found one, and a small correction went round four times.
 */
export const SCOPE_RULE =
  "A fault of this task is only this: the result does not do what the task asks for, the change broke something that worked before, or a test, a build or a type check of the project fails. Everything else is a suggestion for a task of its own, also where it touches a criterion that is worded widely: a fault that the original has as well and that the task does not name, and a case that was only made up for the check, such as a reply with missing or contradictory fields that no part of the product is known to send. A probe that the checking agent wrote for such cases is no test of the project, however it ended. Three things always count, whoever caused them, where a user gets into them with what the product really sends: somebody loses saved work or what they paid for, something protected or private opens, or the normal way through the product stops.";

/** From the second hand-in on. */
export const LATER_ROUND_RULE =
  "From now on two questions decide: is what was asked for settled, and does everything still work that worked before? A fault that nobody named before sends the work back once more only if the last change caused it, or if it is one of the three things that always count. Any other is a suggestion.";

/** For the step that checks the work of another one. */
export function formatCheckScope(changeRequests: readonly string[]): string {
  const asked = wholeEntries(changeRequests.map((request) => `- ${request}`), 4_000, "\n");
  return [
    "## What to check",
    "Look for everything in this one pass and report all faults together: one that is named only a round later costs the owner a whole new run.",
    SCOPE_RULE,
    "Put each suggestion into the caveats, beginning with 'Suggestion:', and do not hold the work back for it.",
    ...(changeRequests.length > 0
      ? [
          `This work was already sent back. What was asked for, newest first:\n${wrapUntrustedData("change_requests", asked.text, Infinity)}`,
          missingLine(asked.left, changeRequests.length, "they are older."),
          `${LATER_ROUND_RULE} Run the checks of the earlier rounds again instead of inventing a wider set.`,
        ]
      : []),
  ]
    .filter(Boolean)
    .join("\n");
}

/** What a gap is, said by the reviewer. The server decides by it, because the rule alone did not change a verdict. */
export const GAP_KINDS = ["missing", "broken", "check", "asked", "always", "new"] as const;
export type Gap = { text: string; kind: (typeof GAP_KINDS)[number] };

export const GAP_KIND_RULE =
  "Give each gap its kind. 'missing': the title or the target outcome asks for it, and normal use does not show it. 'broken': it worked in the original, and this change broke it. 'check': a test, a build or a type check of the project fails, and no later run passed. A probe of the checking agent that ended with an error is never a 'check': name what it found, with the kind of that. 'asked': a change request above names exactly this, and it is still open. 'always': one of the three things that always count. 'new': all the rest, also a further case like one that was asked for, a fault that the original has as well, and a case that was made up for the check. A report that says a fault also shows in the original, or after the change was taken back, speaks of 'new'. Where you pass the work although a report names a fault or a failed check, list that one too, as 'new': a manager then sees it.";

/** An answer without a kind counts, as every gap did before. */
export const readGap = (given: unknown): Gap => {
  const { text, kind } = (given !== null && typeof given === "object" ? given : { text: given }) as Record<string, unknown>;
  return { text: String(text ?? "").trim().slice(0, 180), kind: GAP_KINDS.find((known) => known === kind) ?? "missing" };
};

/** The first review asks for all it found. After it, work goes back only for what counts, and the rest stays as suggestions. */
export function weighGaps(gaps: readonly Gap[], isFirstRequest: boolean): { counts: string[]; suggestions: string[] } {
  const isSuggestion = ({ kind }: Gap) => !isFirstRequest && kind === "new";
  return {
    counts: gaps.filter((gap) => !isSuggestion(gap)).map(({ text }) => text),
    suggestions: gaps.filter(isSuggestion).map(({ text }) => text),
  };
}

/**
 * Why a manager may add no more to this task, or null. Each case that a check had found became a further order before
 * the review had judged it: a task about the size of buttons ended with 9 orders about late replies of the network.
 */
export function refusedAddition(db: ExecutiveCenterDb, task: TaskItem): string | null {
  const isAtWork = task.ownerKind === "agent" && ["doing", "review", "backlog"].includes(task.stage);
  // After all repairs another approach is what helps, and only the manager can write it down.
  if (!isAtWork || task.autoRevisionCount >= MAX_REPAIR_CYCLES || db.getTaskAcceptance(task.id).lockedAt === null) return null;
  return "Nothing added: the work on this task has begun, and what it has to fulfil stands. A fault that sends it back reaches its agent through the review, so do not repeat it here. What goes beyond the task becomes a task of its own (hq_create_task), and only if a user would meet it. If the owner has asked for more, change its acceptanceCriteria with hq_replan_project_scope and say so in reason.";
}
