import { normalizeForMatching, SIGNING_RULE, wordsBesidesSigning } from "../shared/owner-gates";
import type { ExecutiveCenterDb } from "./db";

/** What its manager reads instead of an answer. It tells how the question still reaches him. */
export const SIGN_IT_YOURSELF = `SIGN_IT_YOURSELF: The owner has not seen this question. ${SIGNING_RULE} Have it signed now and go on. If one of these exceptions is the case, ask again and say only that, in plain words.`;

/** "The update of Atlas": one word more may be there, the name that stands at the app. Not one that hides a step. */
const NAME_RE = new RegExp(
  `(?:تحديث|نسخه|تطبيق|لعبه|مفتاح) (?![وف])([\\p{L}]{3,})|(?:sign|the) ([\\p{L}]{3,}) (?:app|apk|update|build|game)`,
  "u",
);
const HIDES_A_STEP_RE = new RegExp(`نشر|رفع|طرح|طلق|رسل|وزع|شارك|سلم|جديد|بديل|عقد|اتفاق|شراك|ايجار|بيع|صفق|publish|upload|releas|launch|submit|ship|send|share|new|other|contract|lease|rent|sale|sell|deal|loan`, "u");

/** Whether he is only asked if an app may be signed. */
export function asksOnlyToSign(text: string): boolean {
  const others = [...new Set(wordsBesidesSigning(text) ?? ["not about it"])];
  if (others.length === 0) return true;
  const named = NAME_RE.exec(normalizeForMatching(text));
  return others.length === 1 && (named?.[1] ?? named?.[2]) === others[0] && !HIDES_A_STEP_RE.test(others[0]!);
}

/** So often in a row such a question goes back, and then no more: the count has no end, however seldom it is asked. */
const GOES_BACK = 3;
const countKey = (projectId: string | null) => `sign_it:${projectId ?? "board"}`;

/**
 * Sends a question that only asks whether an app may be signed back to its manager. After three the next one goes on
 * as every question, until one has reached the owner (`hasAskedToSign`). It decides nothing: no choice is applied.
 */
export function signItYourself(db: ExecutiveCenterDb, projectId: string | null, asksToSign: boolean): string | null {
  const count = asksToSign ? Number(db.getMeta(countKey(projectId)) ?? 0) : GOES_BACK;
  if (count >= GOES_BACK) return null;
  db.setMeta(countKey(projectId), String(count + 1));
  return SIGN_IT_YOURSELF;
}

/** It has reached the owner: the next one goes back again. */
export function hasAskedToSign(db: ExecutiveCenterDb, projectId: string | null, asksToSign: boolean): void {
  if (asksToSign) db.setMeta(countKey(projectId), null);
}
