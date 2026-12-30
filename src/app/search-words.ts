import { normalizeForMatching } from "../shared/owner-gates";
import { arabic } from "../shared/arabic";

/** One spelling for each usual way to write a word. */
const oneSpelling = (text: string) => normalizeForMatching(text).replace(/ؤ/g, arabic`و`).replace(/ئ/g, arabic`ي`).replace(/ء/g, "");

/** Letters that take each other's place when a name goes from one alphabet to the other, the first one for all. */
const SOUNDS = new Map(
  [arabic`t th dh d ت ط د ض ث ذ ظ`, arabic`s sh ch z س ش ص ز`, arabic`j gh g ج غ`, arabic`k kh q c ك ق خ`, arabic`f ph v ف`, arabic`b p ب`, arabic`l ل`, arabic`m م`, arabic`n ن`, arabic`r ر`]
    .map((same) => same.split(" "))
    .flatMap((same) => same.map((letter) => [letter, same[0]!] as const)),
);
/** The consonants of a name: «مريديان» sounds like "Meridian". */
const soundOf = (word: string) => word.replace(/[tdscgkp]h|./gu, (letter) => SOUNDS.get(letter) ?? "");

/** What can be found: all that is written about it, and the names that are also found by their sound. */
export type Searchable = { text: string; sounds: readonly string[] };
export const searchable = (text: string, names = ""): Searchable => ({
  text: oneSpelling(`${names} ${text}`),
  sounds: oneSpelling(names).split(/[^\p{L}]+/u).map(soundOf),
});

/** The words of a question or a wish around what he looks for: «كيف أحذف مشروع», "how do I delete a project". */
const AROUND = new Set(
  arabic`a an the my me i we you it is are was be do does did can could should would will to of in on at for from with and or how what where when why which who please want need this that
  كيف شلون وين اين فين متي ليش ليه لماذا هل ما ماذا شو وش ايش من في علي عن الي مع هذا هذه هذي ابي ابغي ابغا بغيت اريد ودي اقدر ممكن لو سمحت عشان انا لي`.split(/\s+/),
);

/** «الدخول», «بالدخول» and «للدخول» look for «دخول». Marks around a word are no part of it: a phone makes a full stop of two spaces. */
export const searchWords = (query: string): string[] => {
  const words = oneSpelling(query).split(/\s+/).map((word) => word.replace(/^\p{P}+|\p{P}+$/gu, "")).filter(Boolean).map((word) => word.replace(/^(?:[وفبك]?ال|لل)(?=..)/, ""));
  const meant = words.filter((word) => !AROUND.has(word));
  return meant.length > 0 ? meant : words;
};

/** What may stand before a word that is written as one with it: «والليل», «بالليل», «لليل». */
const BEFORE_WORD = /(?:^|[^\p{L}\p{N}])(?:[وف]?(?:[بك]?ال|لل|[بكل])?)$/u;
const LETTER = /[\p{L}\p{N}]/u;

/** How well a word stands in the text: 3 as a whole word, 2 as the beginning of one, 1 in the middle of one, 0 not at all. */
function placeOf(text: string, word: string): number {
  let best = 0;
  for (let at = text.indexOf(word); at >= 0 && best < 3; at = text.indexOf(word, at + 1)) {
    const begins = BEFORE_WORD.test(text.slice(Math.max(0, at - 5), at));
    best = Math.max(best, !begins ? 1 : LETTER.test(text[at + word.length] ?? "") ? 2 : 3);
  }
  return best;
}

/** Another ending hides nothing: «يسألني» looks for «يسألك» too, «ميزانيتي» for «ميزانية», «اليومية» for «يومي», and "alerts" for "alert". */
const withoutEnding = (word: string): string[] =>
  [/ني$/, /تي$/, /ي$/, /ه$/, /s$/].filter((end) => end.test(word)).map((end) => word.replace(end, "")).filter((stem) => stem.length > 3);

/** How well a word fits what can be found, 0 when it does not: «ليل» fits the night better than a goal with a «دليل» in it. */
export function fitOf({ text, sounds }: Searchable, word: string): number {
  if (soundOf(word).length > 1 && sounds.includes(soundOf(word))) return 3;
  return Math.max(placeOf(text, word), ...withoutEnding(word).map((stem) => Math.min(2, placeOf(text, stem))));
}

export const hasWord = (found: Searchable, word: string): boolean => fitOf(found, word) > 0;
