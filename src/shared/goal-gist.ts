import { markdownToPlainText } from "./ui-model";

/** "Project: Meridian (`proj_…`)" and the like: says where the goal belongs, not what it is. */
const REFERENCE = /\b(?:proj|thr|dec|task|esc)_[a-z0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-/i;
const NAMES_THE_GOAL = /هدف|رؤية|غاية|\b(?:goal|vision|objective|aim)s?\b/i;
const MOST = 180;

/** A heading or a label like "The goal:" stands before the words that count. */
const isLabel = (line: string) => /^#{1,6}\s/.test(line) || /^(\*\*|__)[^*_]+\1:?$/.test(line) || /[:：]$/.test(line);

/**
 * What a project is for, in one sentence. Owners paste whole briefs as the goal, with headings, lists and
 * ids; the first sentence below the heading that names the goal says it, otherwise the first sentence of all.
 */
export function goalGist(goal: string): string {
  const lines = goal.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const says = (line: string) => !isLabel(line) && !REFERENCE.test(line);
  const label = lines.findIndex((line) => isLabel(line) && NAMES_THE_GOAL.test(line));
  const line = (label >= 0 ? lines.slice(label + 1).find(says) : undefined) ?? lines.find(says) ?? lines.find((l) => !isLabel(l)) ?? goal;
  const text = markdownToPlainText(line);
  // A dot inside a name or a version ends no sentence.
  const sentence = /^.{12,}?[.!?؟。](?=\s|$)/u.exec(text)?.[0] ?? text;
  if (sentence.length <= MOST) return sentence;
  const end = sentence.lastIndexOf(" ", MOST);
  return `${sentence.slice(0, end > 0 ? end : MOST).replace(/[\s،,;؛]+$/u, "")}…`;
}
