/** Titles of tasks that only move records about: receipts, handovers, rows in a register, a check of a check. */
const PAPERWORK = [
  /(?:توثيق|تسجيل|قيد) (?:ال)?(?:حجز|قرار|تسليم|اعتماد|قبول|استلام|ادله|مصدر|بصم)/,
  /ايصال/,
  /(?:في|من|الى|ب)\s?سجل (?:ال)?(?:تحقق|مدير|قرار|تسليم|جوله|ادله|حجز)/,
  /\b(?:register|record|log|document|file)\b.{0,40}\b(?:lock|lease|reservation|hand-?off|handover|decision|approval|evidence|fingerprint|hash)(?:s|es)?\b/i,
  /\b(?:receipts?|ledger)\b/i,
];

/**
 * True when a new task reads like paperwork. A feature can have such a name too (a receipt for a payment), so
 * whoever creates the task may say what it changes for users.
 */
export function looksLikePaperwork(title: string): boolean {
  const plain = title
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه");
  return !/^(?:اصلاح|fix|repair)/i.test(plain) && PAPERWORK.some((pattern) => pattern.test(plain));
}
