/** What the owner pressed when he was asked what his own words mean, and how that is shown to him. Free of zod: the page reads it. */
import { sameText } from "./generative-ui-model";
import type { ConfirmedMatter } from "./governance-policy";
import { arabic } from "./arabic";

/** `yes`: he agrees to what he was asked. `instead`: he does not, and his words are done instead. `wait`: he does not, and the work waits. */
export const OWNER_MEANINGS = ["yes", "instead", "wait"] as const;
export type OwnerMeaning = (typeof OWNER_MEANINGS)[number];

/** `matter`: what the buttons were named after. "none": he pressed another button that says it by itself, like "Wait for me". */
export type HisPress = { meant: OwnerMeaning; matter: ConfirmedMatter };

/** Only "yes" agrees to anything. */
export const saidNo = (pressed: HisPress | undefined): boolean => pressed !== undefined && pressed.meant !== "yes";

type Words = readonly [ar: string, en: string];
const NO_WAIT: Words = [arabic`لا، انتظروا`, "No, wait"];
const IN_GENERAL: Record<OwnerMeaning, Words> = {
  yes: [arabic`نعم، أوافق`, "Yes, I agree"],
  instead: [arabic`لا أوافق، واعملوا بكلماتي`, "I don't agree, go by my words"],
  wait: NO_WAIT,
};
const NAMED: Partial<Record<ConfirmedMatter, Record<OwnerMeaning, Words>>> = {
  financial_spend: {
    yes: [arabic`نعم، ادفعوا`, "Yes, pay"],
    instead: [arabic`لا تدفعوا، واعملوا بكلماتي`, "Don't pay, go by my words"],
    wait: NO_WAIT,
  },
  live_public_release: {
    yes: [arabic`نعم، انشروا`, "Yes, publish"],
    instead: [arabic`لا تنشروا، واعملوا بكلماتي`, "Don't publish, go by my words"],
    wait: NO_WAIT,
  },
};

/** The words on the button. */
export const meaningLabel = ({ meant, matter }: HisPress, ar: boolean): string => (NAMED[matter] ?? IN_GENERAL)[meant][ar ? 0 : 1];

export const waitForMeLabel = (ar: boolean): string => (ar ? arabic`انتظروني` : "Wait for me");

/** An answer of his as the reason of work that it has stopped quotes it. */
export const quotedInReason = (answer: string): string =>
  answer.replace(/\s+/g, " ").trim().replace(/[.!؟?]+$/, "").slice(0, 240);

type HisAnswer = { selectedChoices: readonly string[]; manualAnswer?: string | null; pressed?: HisPress };

/** "Wait for me" itself, in either language, is no word of his. */
const saysOnlyThat = (words: string): boolean => [true, false].some((ar) => sameText(words, waitForMeLabel(ar)));

/** He pressed "Wait for me", and chose nothing. `reason`: his words about it, if he has written any. */
export function hisWait({ selectedChoices, manualAnswer, pressed }: HisAnswer): { reason: string } | null {
  if (pressed?.meant !== "wait" || pressed.matter !== "none" || selectedChoices.length > 0) return null;
  const words = manualAnswer?.trim() ?? "";
  return { reason: saysOnlyThat(words) ? "" : words };
}

/** What he answered as he reads it afterwards: his choice and his words, behind the button that says what they mean. */
export function answerInWords({ selectedChoices, manualAnswer, pressed }: HisAnswer, ar: boolean): string {
  const words = manualAnswer?.trim();
  // What he had marked before he said no is what he refuses.
  const chosen = words && saidNo(pressed) && pressed?.matter !== "none" ? [] : selectedChoices;
  const said = [...chosen, words].filter(Boolean).join(ar ? arabic`، ` : ", ");
  // A choice that lets the work wait says so itself.
  const label = !pressed ? "" : pressed.matter !== "none" ? meaningLabel(pressed, ar) : chosen.length === 0 ? waitForMeLabel(ar) : "";
  if (!label) return said;
  return !said || saysOnlyThat(said) ? label : `${label}: ${said}`;
}
