import { humanizeTechnicalText, markdownToPlainText, type EvidenceItem, type TaskItem } from "../shared/ui-model";
import { SHOWN } from "../shared/field-limits";
import { normalizeForMatching } from "../shared/owner-gates";
import { arabic } from "../shared/arabic";

/**
 * What the board writes itself among the reports of the team: requests for changes, and its own records.
 * None of it says what changed.
 */
const BOARD_RECORD = new RegExp(
  `^(?:${[
    arabic`طلب (?:المالك|مدير المشروع|المراجع(?: الآلي)?|الفحص الدوري الآلي) تعديلات`,
    arabic`فشل فحص المشروع ويحتاج إصلاحًا`,
    "Owner requested changes",
    "The (?:GM|manager|(?:AI )?reviewer|automatic board check) asked for changes",
    "A project check failed and needs a fix",
    arabic`اعتُمدت بطلب (?:محلي من هذا الجهاز|من الكمبيوتر)`,
    "Approved (?:through a local call|by a request from your computer)",
    "Owner approved",
    "Deferred by \\w+",
    "Set aside",
    "Live built-in browser capture",
  ].join("|")}):|^(?:${[
    "Queued revision \\(",
    "Code bug quarantined for Morning Handover after ",
    "Pipeline reached Owner Review gate\\.$",
    "Worker completed step; awaiting owner review\\.$",
    "Migrated from Command Center v1 checklist\\.$",
  ].join("|")})`,
);

const ARABIC = /[\u0600-\u06ff]/;
/** Words of the trade: a sentence with one of them stands only under the technical details. */
const TRADE_WORDS = [
  /\b(?:commits?|branch(?:es)?|merg(?:e|ed|ing)|rebased?|worktree|diff|repo|lint|typecheck|tests?|CI|PR|QA|GM|HQ|HOLD|PASS|FAIL|APIs?|SDK|JSON|HTML|SQL|APK|AAB|npm|git|Chromium|evidence|critic)\b/i,
  // A count of checks ("65/65"), the size of a screen ("360x720") and a number of the team ("S4.14b", "revision-3").
  /\d[/x]\d|\b[A-Z]{1,3}\d+(?:\.\d+)*[a-z]?\b|\b[a-z]+-\d/,
  // The number of a project ("proj_4x") and the long name of an app ("com.shop.app").
  /\b[a-z]+_\w|\bcom\.\w+\.\w/,
  /تحقّ?ق|تدقيق|بصم(?:ة|ات)|بادئ(?:ة|ات)|رمز \d|رقعة|انحدار|[إا]يصال|فاحص|دمج|تطابق|مطابق/,
];
/**
 * English words inside an Arabic sentence: the names of the team's steps, and all with a small letter. The
 * name of a product has a capital one, and an address has a dot.
 */
const FOREIGN_WORD = /(?<![\w./@:-])(?:[a-z][a-z0-9_-]{2,}|Plan|Implement|Build|Verify|Review|Handoff)(?![\w./@:-])/;

const isPlain = (sentence: string, ar: boolean): boolean =>
  !TRADE_WORDS.some((words) => words.test(sentence)) &&
  !humanizeTechnicalText(sentence, ar).hadJargon &&
  (!ar || (ARABIC.test(sentence) && !FOREIGN_WORD.test(sentence)));

/** A dot inside a number ends no sentence, and a headline is none. */
const sentencesOf = (text: string): string[] =>
  text
    .split(/\n+/)
    .filter((line) => !/^\s*#/.test(line))
    .flatMap((line) => markdownToPlainText(line).split(/(?<=[.!?؟])\s+/))
    .map((sentence) => sentence.replace(/^[\s•*-]+/, "").trim())
    .filter(Boolean);

/** The sentences of a report that he can read, in his language. */
export const plainSentences = (text: string, ar: boolean): string[] =>
  sentencesOf(text).filter((sentence) => isPlain(sentence, ar));

/** The first sentence of a goal says what comes out of the work. The others are conditions that say nothing alone. */
export function plainGoal(goal: string, ar: boolean): string {
  const [first = ""] = sentencesOf(goal);
  return isPlain(first, ar) ? first : "";
}

/** "Done." or "No release." alone tells him nothing about the result. */
const SAYS_SOMETHING = 20;

/** What was looked at, counted or left as it was: true, but no answer to "what changed?". */
const NOTHING_CHANGED = [
  /^و?(?:لم (?![يت]عد(?![\p{L}]))|(?:ما )?(?:زال|ظل|بقي)|لا |دون |بلا |قيود |(?:وُ?جد|رُ?صد|نجح|فشل|اجتاز|أعدت|أعدنا|احتفظ|طابق|تطابق|قيس|فحص|راجع|اختبر|كشف|أثبت)|اكتملت? (?:مرحلة|ال(?:تخطيط|تشخيص|فحص|مراجعة|مطابقة)))|نطاق/u,
  /\d\s*من\s*(?:أصل\s*)?\d|\b\d+ of \d+\b/,
  /^(?:no|not|nothing|still|unchanged|there (?:is|are|was|were) no|i (?:did not|didn't|only|changed nothing|checked|looked|reviewed|compared))\b|\b(?:passed|failed|unchanged)\b/i,
];
/** The report of somebody who only looked at the work of another. */
const ONLY_LOOKED = /لم (?:أ|ن)(?:غيّ?ر|عدّ?ل) (?:المصدر|ملف|أي|شيئ|ال?شجر)|لم تُ?عدَّ?ل (?:أي )?ملف|(?:لل|بال)قراءة فقط|تحق[ّ]?ق مستقل|read.only|(?:changed|modified) (?:nothing|no files)|no (?:files|source) (?:were |was )?changed/iu;
/** A report is read here up to a length, so the end of the last sentence can be missing. */
const isWhole = (sentence: string): boolean => /[.!?؟…»)"]$/u.test(sentence);

const SMALL_WORDS = /^(?:the|and|for|with|from|into|its|has|had|have|was|were|are|that|this|then|than|not|now|new|all|one|two|when|where|also|only)$/;
/** The beginnings of the words that carry the meaning, without "the", "and", "for" in front of the Arabic ones. */
const wordStems = (text: string): Set<string> =>
  new Set(
    (normalizeForMatching(text).match(/[a-z]{3,}|\p{L}{4,}/gu) ?? [])
      .filter((word) => !SMALL_WORDS.test(word))
      .map((word) => word.replace(/^[وف]?(?:[بكل]?ال|لل)(?=\p{L}{3})/u, "").slice(0, 4))
      .filter((stem) => stem.length > 2),
  );

/**
 * What the team wrote for him about its result. Without that, what its reports say: the newest first, those of somebody who only looked at it last.
 * Empty when nothing of it is written for him or says what is different now: better no word than one about
 * something else, so it has to speak of what the work is called after.
 */
export function whatChanged(
  task: Pick<TaskItem, "criticSummary"> & Partial<Pick<TaskItem, "title">>,
  evidence: readonly EvidenceItem[],
  ar: boolean,
): string[] {
  const written = [...evidence].sort((a, b) => b.createdAt - a.createdAt).find((e) => e.forOwner);
  if (written && ARABIC.test(written.forOwner!) === ar) return sentencesOf(written.forOwner!);
  const reports = evidence
    .filter((e) => !BOARD_RECORD.test(e.summary))
    .sort((a, b) => Number(ONLY_LOOKED.test(a.summary)) - Number(ONLY_LOOKED.test(b.summary)) || b.createdAt - a.createdAt)
    .map((report) => report.summary.slice(0, SHOWN.summary));
  const title = task.title ?? "";
  const subject = wordStems(title);
  const isAboutIt = (sentence: string) => ARABIC.test(title) !== ar || [...wordStems(sentence)].some((stem) => subject.has(stem));
  for (const text of [...reports, task.criticSummary]) {
    const read = plainSentences(text, ar).filter((sentence) => !NOTHING_CHANGED.some((words) => words.test(sentence)));
    const sentences = read.length > 1 && !isWhole(read.at(-1)!) ? read.slice(0, -1) : read;
    if (sentences.join(" ").length >= SAYS_SOMETHING && (!title || sentences.some(isAboutIt))) return sentences;
  }
  return [];
}
