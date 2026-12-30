import { plainTitle, type BoardLocale } from "../shared/ui-model";
import { isolated } from "./ui";
import { plainSentences } from "./what-changed";
import { arabic } from "../shared/arabic";

/** How `project-memory.ts` writes his decisions down for the agents, also from before the board was switched to the other language. */
const HIS_WORDS =
  /^(?:(قرار المالك|Owner decision)|طلب المالك تعديلاً|Owner asked for a change): (.*?)(?: \((?:(السؤال|question)|المهمة|task): (.*)\))?$/su;
const OLDER_TASKS = /^(?:مهام منجزة أقدم|Older finished tasks): (\d+)$/u;
/** That finished work is in the project goes without saying. */
const ARRIVED = / \((?:دخل في المشروع|in the project)\)$/u;
const NOT_ARRIVED = / \((?:لم يُسجَّل دخوله في المشروع|not recorded as in the project)\)$/u;

const ARABIC = /[\u0600-\u06ff]/;
/** An address inside the board, such as "[message from thread:…]", starts what a program wrote. */
const FROM_A_PROGRAM = /^\s*\[/;
/** What only the memory of a project speaks of, more than `plainSentences` knows. */
const BEHIND_THE_APP = [
  /(?<![\p{L}\p{N}])(?:Firebase|Firestore|Cloud Run|Secret Manager|TypeScript|JavaScript|Flutter|Unity|RTL|LTR|UI|UX|CLI|GitHub|PowerShell|LambdaTest)(?![\p{L}\p{N}])/iu,
  // A folder or a file, but no address.
  /(?<![\w:/])(?:[A-Za-z]:[\\/]|[\w.-]*\/[\w.-]+\/)|\w\.(?:py|cmd|ps1|exe|ya?ml|css|zip)(?!\w)/u,
  // The names of states, the number of an account, and the full number of a version.
  /(?<![\p{L}\p{N}])(?:[A-Z]{4,}|\d{9,}|\d+\.\d+\.\d+)(?![\p{L}\p{N}])|\d\.\.\d|0-9/u,
];

const plainParts = (text: string): string[] =>
  FROM_A_PROGRAM.test(text) ? [] : plainSentences(text, ARABIC.test(text)).filter((sentence) => !BEHIND_THE_APP.some((words) => words.test(sentence)));
/** What is left where `plainTitle` took an id out of the middle of a sentence: empty marks, or the rest of a longer id. */
const HOLE = /``|`-|-`|(?<!\S)-\w|\w-(?!\S)/;
/** Marks and spaces may differ between a text and its sentences, but no words. */
const isWhole = (told: string, text: string): boolean => told.length >= text.length * 0.9;

/** Whether he can read all of it: no ids, no paths and no words of programs. */
export const isPlain = (text: string): boolean => !HOLE.test(text) && isWhole(plainParts(text).join(" "), text);

/** The memory keeps the first part of a longer text. A sentence that breaks off goes, or ends at a whole word when it is the only one. */
const wholeWords = (text: string): string => {
  if (!/(?:\.\.\.|…)$/u.test(text)) return text;
  const kept = text.replace(/(?:\.\.\.|…)$/u, "");
  const whole = /^.*[.!?؟](?=\s)/su.exec(kept)?.[0];
  return whole ?? `${kept.replace(/\s+\S*$/u, "")}…`;
};

export type MemoryLine = {
  text: string;
  /** What his words were about, or what is still open about finished work. */
  note?: string;
};

/** One line of the memory in plain words to him. `technical` when some of it stands only under the technical details. */
function told(line: string, ar: boolean): { plain: MemoryLine | null; technical: boolean } {
  const his = HIS_WORDS.exec(line);
  if (his) {
    const [, decision, stored = "", question, about = ""] = his;
    const words = wholeWords(stored);
    const matter = question ? wholeWords(about) : plainTitle(wholeWords(about));
    const said = plainParts(words).join(" ");
    const asked = plainParts(matter).join(" ");
    const start = decision ? (ar ? arabic`قلت: ` : "You said: ") : ar ? arabic`طلبت تعديلاً: ` : "You asked for a change: ";
    return {
      plain: said ? { text: start + isolated(said), note: asked ? `${ar ? arabic`عن: ` : "About: "}${isolated(asked)}` : undefined } : null,
      technical: !isWhole(said, words) || !isWhole(asked, matter),
    };
  }
  const older = OLDER_TASKS.exec(line)?.[1];
  if (older) return { plain: { text: ar ? arabic`مهام منجزة أقدم: ${older}` : `Older finished tasks: ${older}` }, technical: false };
  const title = plainTitle(line.replace(ARRIVED, "").replace(NOT_ARRIVED, ""));
  const text = plainParts(title).join(" ");
  // A note without one of its sentences, or without the id it speaks of, would say something else.
  if (!text || !isWhole(text, title) || HOLE.test(title)) return { plain: null, technical: true };
  const open = NOT_ARRIVED.test(line);
  return { plain: { text, note: open ? (ar ? arabic`لم يُسجَّل دخوله في المشروع.` : "Not recorded as in the project.") : undefined }, technical: false };
}

/** What the team remembers, in plain words to him, and the lines that he finds under the technical details. */
export function memoryForHim(lines: readonly string[], locale: BoardLocale): { plain: MemoryLine[]; technical: string[] } {
  const all = lines.map((line) => ({ line, ...told(line, locale === "ar") }));
  return {
    plain: all.flatMap(({ plain }) => plain ?? []),
    technical: all.filter(({ technical }) => technical).map(({ line }) => line),
  };
}
