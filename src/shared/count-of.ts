import { arabic } from "./arabic";

/** A number with what it counts, in the form that Arabic has for it. */
export function countOf(
  n: number,
  ar: boolean,
  words: { one: string; two: string; few: string; many: string; hundred?: string; en: [one: string, many: string] },
): string {
  if (!ar) return `${n} ${words.en[n === 1 ? 0 : 1]}`;
  if (n === 1) return words.one;
  if (n === 2) return words.two;
  const rest = n % 100;
  return `${n} ${rest < 3 ? words.hundred ?? words.many : rest <= 10 ? words.few : words.many}`;
}

/** As the subject of its sentence. */
export const worksText = (n: number, ar: boolean): string =>
  countOf(n, ar, {
    one: arabic`عمل واحد`,
    two: arabic`عملان`,
    few: arabic`أعمال`,
    many: arabic`عملاً`,
    hundred: arabic`عمل`,
    en: ["task", "tasks"],
  });

/** A length of time in whole words, as it stands after "since" or before "ago". */
export function lengthOfTime(ms: number, ar: boolean): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (minutes < 60) return countOf(minutes, ar, { one: arabic`دقيقة`, two: arabic`دقيقتين`, few: arabic`دقائق`, many: arabic`دقيقة`, en: ["minute", "minutes"] });
  if (hours < 24) return countOf(hours, ar, { one: arabic`ساعة`, two: arabic`ساعتين`, few: arabic`ساعات`, many: arabic`ساعة`, en: ["hour", "hours"] });
  return countOf(Math.floor(hours / 24), ar, { one: arabic`يوم`, two: arabic`يومين`, few: arabic`أيام`, many: arabic`يوماً`, hundred: arabic`يوم`, en: ["day", "days"] });
}
