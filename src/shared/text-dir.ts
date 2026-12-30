type Dir = "rtl" | "ltr";

const RTL_LETTERS = "\\u0590-\\u065F\\u066E-\\u06EF\\u06FA-\\u08FF\\uFB50-\\uFDFF\\uFE70-\\uFEFC";
const RTL_STRONG_CHAR_RE = new RegExp(`[${RTL_LETTERS}]`);
const LTR_STRONG_CHAR_RE = /[A-Za-z\u00C0-\u024F\u0370-\u052F]/;
const LEADING_TASK_CODE_RE = /^(?:[A-Z]{1,3}\d+(?:\.\d+)*)\s*[·•—–:\-]\s*/;

/**
 * Detects paragraph/input direction from the FIRST strong directional word/character,
 * skipping leading whitespace, BOM, Markdown markers, checkboxes, list numbers, emojis,
 * punctuation, Arabic-Indic digits, and short task-code prefixes such as `A3.2 · `.
 */
export function detectFirstWordDir(text: string, fallback: Dir = "rtl"): Dir {
  if (!text) return fallback;
  let s = text.replace(/^\uFEFF+/, "").trimStart();
  // Strip repeated Markdown block markers, emphasis wrappers, list bullets/numbers, quotes, and checkboxes.
  for (let i = 0; i < 8; i += 1) {
    const next = s
      .replace(/^(?:#{1,6}\s+|>\s*|[-*+•]\s+|\d+[.)]\s+|\[[ xX]\]\s*|(?:\*\*|__|~~)+|["'`*_~«»“”‘’(\[]+)/, "")
      .trimStart();
    if (next === s) break;
    s = next;
  }
  s = s.replace(LEADING_TASK_CODE_RE, "").trimStart();
  for (const ch of s) {
    if (RTL_STRONG_CHAR_RE.test(ch)) return "rtl";
    if (LTR_STRONG_CHAR_RE.test(ch)) return "ltr";
  }
  return fallback;
}

const RTL_WORD_RE = new RegExp(`[${RTL_LETTERS}]{2,}`, "g");
/** A word of an English sentence. A name or a step has a capital letter, and a path, an address or an option has signs in it. */
const PLAIN_ENGLISH_WORD_RE = /(?<![\w./@:-])[a-z][a-z'’]+(?![\w./@-])/g;
/** What `isolated` has put in between: the name of something, which says nothing about the sentence around it. */
const NAME_IN_BETWEEN_RE = /[\u2066-\u2068][^\u2069]*\u2069/g;
const hasLetters = (text: string) => RTL_STRONG_CHAR_RE.test(text) || LTR_STRONG_CHAR_RE.test(text);

/**
 * How a text that the board shows runs: an Arabic one from the right, also when it begins with an English name
 * ("Meridian: أصلح شاشة الدخول"). What somebody types goes by its first word, with `detectFirstWordDir`.
 */
export function shownTextDir(text: string, fallback: Dir): Dir {
  const line = text.split("\n").find(hasLetters) ?? "";
  const around = line.replace(NAME_IN_BETWEEN_RE, " ");
  const sentence = hasLetters(around) ? around : line;
  if (detectFirstWordDir(sentence, fallback) === "rtl") return "rtl";
  const count = (words: RegExp) => sentence.match(words)?.length ?? 0;
  return count(RTL_WORD_RE) > count(PLAIN_ENGLISH_WORD_RE) ? "rtl" : hasLetters(sentence) ? "ltr" : fallback;
}
