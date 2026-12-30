/**
 * What an answer of the owner asks for. The intent is stored with every option when the card is made;
 * only a text he wrote himself, or an option nobody marked, is interpreted here.
 */
import { normalizeForMatching } from "./owner-gates";
import { arabic } from "./arabic";

/** Go on with it, leave the task on hold until he acts again, or check again first. */
export const OWNER_ANSWER_INTENTS = ["continue", "hold", "recheck"] as const;
export type OwnerAnswerIntent = (typeof OWNER_ANSWER_INTENTS)[number];

/** The same choice as a parameter of the tools and of the AI answers. It is here, because it is read while the server files load. */
export const ANSWER_INTENT_PARAMETER = {
  type: "string",
  enum: [...OWNER_ANSWER_INTENTS],
  description:
    "What this answer does with the work. continue: it goes on. hold: it stays on hold until the owner comes back. recheck: check first whether what was missing is there now.",
};

/**
 * - `task`: the answer to a card about a stuck task, so "defer it" means that task.
 * - `gate`: the answer to one of his 5 decisions, so a plain "no" keeps it on hold.
 * - `question`: any other question. "Pause it" may be about the product, so only clear words count.
 */
export type OwnerAnswerScope = "task" | "gate" | "question";

const START = "(?:^|[^\\p{L}\\p{N}])";
const END = "(?![\\p{L}\\p{N}])";
const re = (source: string, flags = "iu") => new RegExp(`${START}(?:${source})${END}`, flags);

const THIS_WORK_EN =
  "(?:(?:this|that|the|all|whole|entire|blocked) )*(?:task|step|work|job|project|part|everything|decision)";
const THIS_WORK_AR =
  arabic`(?:هذه |هذا |كل |جميع )?(?:ال)?(?:مهمه|خطوه|عمل|مشروع|اعمال|مهام|قرار|شيء|جزء)`;

/** The next step is his: "I'll tell you when it is connected", "I try it myself first". */
const HIS_TURN = [
  "(?:i will|i'll) (?:tell|let) you(?: know)? (?:when|once|as soon as|after|later)(?: [^\\s,;.]+){0,12}",
  "(?:i (?:try|test|check|read|look at) (?:it|this|that|them) )?myself first",
  arabic`(?:و)?سا(?:بلغ|خبر|علم)\\p{L}* (?:عند|عندما|حين|حالما|فور|متي|بعد|لما|لاحقا)(?: [^\\s،,;.]+){0,12}`,
  arabic`بنفسي اولا|اولا بنفسي`,
];

/** Clear in every context: the work itself is put on hold. */
const HOLD_ANYWHERE = [
  ...HIS_TURN,
  "(?:keep|put|leave|place|stay)(?:ing)?(?: [^\\s,.;]+){0,8}? (?:on hold|pending|parked|paused|suspended)",
  "on hold(?: for now)?|hold (?:off|everything|this|the (?:task|work|project))",
  `(?:defer|postpone|delay|pause|suspend|put off|park|shelve|stop|cancel|skip)(?: (?:working on|work on))? ${THIS_WORK_EN}`,
  "stop(?: here| now| working(?: on (?:it|this|that))?)",
  "(?:do not|don't) (?:start|begin|run|touch|continue|resume|proceed)(?: (?:it|this|that|anything|yet|now|with it|the task|the work|this task))*",
  "(?:i will |i'll )?(?:continue|resume|come back|decide)(?: (?:it|this|to it))? (?:it )?later",
  arabic`(?:ال)?(?:ابق|ابقي|ابقو|ابقوا|ابقاء|اترك|خل|خلي|خلو|ضع|وضع|حفظ|تثبيت)(?:ها|ه|هم)?(?: [^\\s،,.;]+){0,8}? (?:معلق\\p{L}*|متوقف\\p{L}*|موقوف\\p{L}*|(?:قيد |في |ب)الانتظار|(?:ال)?تعليق|(?:ال)?توقف|(?:ال)?انتظار|(?:on )?hold)`,
  arabic`(?:ال)?(?:تاجيل|اجل|اؤجل|نؤجل|ارجاء|[ان]رجئ|ايقاف|اوقف|نوقف|وقف|تعليق|علق|الغاء|الغ|الغي|تخطي|تخط)(?:ها|ه)? ${THIS_WORK_AR}`,
  arabic`لا (?:تبدا|تبداوا|تبدؤوا|تشغل|تكمل|تستانف|تتابع)\\p{L}*(?: (?:الان|بها|به|فيها|بعد|المهمه|العمل|شيئا|اي شيء))*`,
  arabic`ساتوقف(?: الان)?|(?:و)?(?:ا|سا)كمل\\p{L}* لاحقا`,
];

/** Enough when the card is about one stuck task or one decision. */
const HOLD_THIS = [
  // The object belongs to the word: "defer the public release" is one phrase, up to the next order.
  "(?:defer|postpone|delay|put off)(?:(?! (?:and|then|but) )[^,;.])*",
  "(?:stop|pause|wait|hold|suspend|park|cancel|skip)(?: (?:it|this|that|on|please|for now|a bit|a while))*(?=\\s*(?:$|[,;.]))",
  "(?:maybe )?later|not now|not yet|not today|another time|leave it(?: for now| as it is)?",
  arabic`(?:و)?(?:ال)?(?:تاجيل|اجل|اؤجل|نؤجل|ارجاء|[ان]رجئ)(?:وا)?(?:ها|ه)?(?:(?! (?:و\\p{L}{3,}|ثم|لكن|مع) )[^،,;.])*`,
  arabic`(?:ال)?(?:انتظر|انتظار|توقف|اوقف|ايقاف|علق|تعليق|الغ|الغاء|تخط)(?:ها|ه|وا|ي)?(?: (?:الان|قليلا|مؤقتا|رجاء))*(?=\\s*(?:$|[،,;.]))`,
  arabic`لاحقا|فيما بعد|بعدين|(?:ليس|مو|مش|مب) (?:الان|الحين|اليوم|بعد)|في وقت (?:لاحق|اخر)`,
];

/** "Stop the build until I have checked it": with "until I" also the stop of one thing is a hold. */
const HOLD_UNTIL_HIM = [
  "(?:stop|pause|hold|suspend)(?:(?! (?:and|then|but) )[^,;.])*",
  arabic`(?:و)?(?:ال)?(?:ايقاف|اوقف|نوقف|وقف|توقيف)(?:ها|ه)?(?:(?! (?:و\\p{L}{3,}|ثم|لكن|مع) )[^،,;.])*`,
];

/** A plain refusal of one of the 5 decisions. */
const REFUSAL = [
  "no|nope|never|reject(?:ed)?|decline(?:d)?|refuse(?:d)?|not approved|i (?:do not|don't) (?:approve|agree)",
  arabic`لا|كلا|ارفض|رفض|مرفوض|غير موافق|لا اوافق|لم اوافق`,
];

/** He waits for himself: "until I ask", "حتى أطلب". */
const UNTIL_HIM = re(
  arabic`(?:until|till|unless|before) (?:i|i'm|we|my)(?: [^\\s,;.]+){0,12}|(?:حتي|الي ان|الي حين ان|لحين ان|ريثما|الا اذا|قبل ان) (?:اطلب|اعود|اوافق|اكون|اراجع|اقرر|اقول|اخبر|ابلغ|ارجع|اتاكد|اوفر|اجهز|اسمح|اعطي|اؤكد|احدد|انتهي|ادفع|اتحقق|اتصل|اوصل|ارسل|انقل|اشتري|افحص|اجرب|اختبر|اختار|اكتب|احضر|احصل|استلم|اسال|افكر|ارد)\\p{L}*(?: [^\\s،,;.]+){0,12}`,
  "giu",
);
/** Any other end of the waiting. When the team has to reach it, the team has to work. */
const UNTIL_OTHER = re(
  arabic`(?:until|till|unless)(?: [^\\s,;.]+){0,16}|(?:حتي|الي ان|الي حين|لحين|ريثما|الا اذا|الي)(?: [^\\s،,;.]+){0,16}`,
  "giu",
);
const TEAM_WORK = re(
  arabic`fix(?:ed|es)?|correct(?:ed|ion)?|re-?built|re-?build|built|build|tests?|tested|verif(?:y|ied|ication)|finish(?:ed|es)?|complet(?:e|ed|es|ion)|done|merged?|report|(?:ال)?(?:تصحيح|اصلاح|اعاده|بناء\\p{L}*|يعاد|تعاد|اكتمال|يكتمل|تكتمل|انتهاء|ينتهي|تنتهي|اختبار|دمج|تقرير)`,
);

/** Work he wants to go on although this task waits. It says nothing about this task. */
const OTHER_WORK = re(
  arabic`(?:and |then |while |but )?(?:continue|continuing|proceed(?:ing)?|go(?:ing)? on|carry on|keep going|move on|work(?:ing)?|finish(?:ing)?|complet(?:e|ing)|ship|start)(?: [^\\s,;.]+){0,6}? (?:others?|the rest|remaining|everything else|independent)(?: [^\\s,;.]+){0,6}|(?:و|ثم |مع )?(?:تابع|متابعه|واصل|مواصله|اكمل|اكمال|استكمال|استمر|استمرار|انتقل)\\p{L}*(?: [^\\s،,;.]+){0,6}? ?(?:باقي|بقيه|(?:ال)?اخري|(?:ال)?باقيه|(?:ال)?متبقيه|(?:ال)?مستقله|سائر|غيرها)(?: [^\\s،,;.]+){0,6}`,
  "giu",
);

/** Anything else he wants done. With it the answer is an order, not only a hold. */
const OTHER_ORDER = re(
  arabic`continue|proceed|resume|go ahead|go on|carry on|keep (?:going|working)|start|begin|run|use|build|tests?|fix|make|prepare|finish|complete|ship|publish|release|approve|try|switch|check|review|first|then|instead|but|meanwhile|yes|(?:[وفل])?(?:ال)?(?:تابع|متابعه|واصل|مواصله|اكمل|اكمال|استكمال|استمر|استمرار|استانف|استئناف|ابدا|بدء|شغل|تشغيل|استخدم|استخدام|جهز|تجهيز|حضر|تحضير|اصلح|اصلاح|اختبر|اختبار\\p{L}*|نفذ|تنفيذ|ابن|بناء|انشر|نشر|اطلق|اطلاق|اعتمد|اعتماد|راجع|مراجعه|افحص|فحص|احاله|تنسيق|تقييم|فصل|اسحب|سحب|جرب|اولا|ثم|بدلا|لكن|بل|نعم|موافق|اكتف\\p{L}*|اكتفاء)(?:وا|و?(?:ها|هم|ه))?`,
);

const HIS_TURN_RE = re(HIS_TURN.join("|"));

const RECHECK = re(
  arabic`re-?verify|re-?check|(?:check|verify|try|test) (?:it )?again|(?:is|are) (?:ready|there|available|connected) now|(?:و)?(?:اعد|اعاده) (?:ال)?(?:تحقق|فحص|محاوله)|(?:تحقق|افحص|جرب) (?:مجددا|مره اخري|من جديد)|(?:تم|جري) (?:ال)?توفير\\p{L}*`,
);

const GOES_ON = re(
  arabic`continue|proceed|resume|go (?:ahead|on)|carry on|keep (?:going|working)|follow (?:it|this|that) up|(?:و)?(?:ال)?(?:تابع|متابعه|واصل|مواصله|اكمل|اكمال|استكمال|استمر|استمرار|استانف|استئناف|ابدا|بدء|نفذ|تنفيذ)(?:وا|و?(?:ها|ه))?`,
);
/** With one of these "go on" means later. */
const SOME_TIME = re(
  arabic`later|until|till|when|once|after|before|unless|tomorrow|next|on \\p{L}+day|لاحقا|حتي|الي ان|عند|عندما|حين|بعد|قبل|غدا|يوم|الاسبوع|الا اذا`,
);
/** With one of these beside it he may mean himself: "I go on with it on my own". */
const HIMSELF = re(arabic`i|i'll|i'm|my|myself|me|بنفسي|لي|معي|سا\\p{L}{3,}`);

const NEGATED = /(?:^|[^\p{L}\p{N}])(?:do not|don't|never|without|no need to|not|no|لا|لن|لم|دون|بدون|بلا|عدم|من غير|ليس|وليس)\s+$/iu;

/** Where the first hold phrase begins and what is left without them; "do not wait" is not one. */
function findHold(text: string, sources: readonly string[]): { at: number; rest: string } | null {
  let at = -1;
  const rest = text.replace(
    new RegExp(`(${START})(?:${sources.join("|")})${END}`, "giu"),
    (match: string, lead: string, offset: number) => {
      if (NEGATED.test(text.slice(0, offset + lead.length))) return match;
      if (at < 0) at = offset + lead.length;
      return `${lead} `;
    },
  );
  return at < 0 ? null : { at, rest };
}

/**
 * `written` is false for an option of a card: that names its order first, so "finish Android and
 * defer Apple" is work. In his own words the reason often comes first: "I have no Mac, defer it".
 */
export function classifyOwnerAnswerIntent(
  text: string,
  scope: OwnerAnswerScope = "question",
  written = true,
): OwnerAnswerIntent {
  const value = normalizeForMatching(text)
    .replace(/^\s*(?:\d+\s*[).:-]|[-•*])\s*/u, "")
    .replace(/\s+/g, " ")
    .trim();
  const forHim = value.replace(UNTIL_HIM, " ");
  const waitsForHim = forHim !== value || HIS_TURN_RE.test(value);
  const teamGetsThere = !waitsForHim && (value.match(UNTIL_OTHER) ?? []).some((tail) => TEAM_WORK.test(tail));
  const said = forHim.replace(OTHER_WORK, " ").replace(UNTIL_OTHER, " ");
  const hold = findHold(said, [
    ...HOLD_ANYWHERE,
    // Whoever writes "until I ask" speaks about his own answer, whatever the question was.
    ...(scope !== "question" || waitsForHim ? HOLD_THIS : []),
    ...(waitsForHim ? HOLD_UNTIL_HIM : []),
    ...(scope === "gate" ? REFUSAL : []),
  ]);
  if (
    hold &&
    !teamGetsThere &&
    !OTHER_ORDER.test(hold.rest) &&
    (written || waitsForHim || !/[\p{L}\p{N}]/u.test(said.slice(0, hold.at)))
  ) {
    return "hold";
  }
  return RECHECK.test(value) ? "recheck" : "continue";
}

/** "Defer the public release and go on with the trial": what it names waits, and not the work. */
const DEFERS_A_PART = re(
  arabic`(?:defer|postpone|delay|put off) (?!(?:it|this|that|them|these|those|all|everything)(?![\\p{L}\\p{N}]))(?:(?! (?:and|then|but) )[^,;.])+(?= (?:and|then|but) )|(?:ال)?(?:تاجيل|اجل|اؤجل|نؤجل|ارجاء|[ان]رجئ)(?:وا)? (?!(?:هذا|هذه|ذلك|تلك|كل|جميع)(?![\\p{L}\\p{N}]))(?:(?! (?:و\\p{L}{3,}|ثم|لكن) )[^،,;.])+(?= (?:و\\p{L}{3,}|ثم|لكن) )`,
  "giu",
);

/** What is left of an answer without what waits or is refused: "defer the release and test it" releases nothing. */
export const withoutPutOff = (answer: string): string =>
  answer
    .split("\n")
    .map((line) => normalizeForMatching(line).replace(/\s+/g, " ").replace(DEFERS_A_PART, " ").replace(LEFT_ALONE, " ").replace(ALONGSIDE, " "))
    .join("\n");

/** An order to go on now, without a word that puts it off. */
function clearlyGoesOn(choice: string): boolean {
  const value = normalizeForMatching(choice).replace(/\s+/g, " ").replace(OTHER_WORK, " ").replace(DEFERS_A_PART, " ");
  const order = GOES_ON.exec(value);
  if (!order || SOME_TIME.test(value) || findHold(value, [...HOLD_ANYWHERE, ...HOLD_THIS, ...HOLD_UNTIL_HIM])) return false;
  const before = value.slice(0, order.index + 1);
  return !NEGATED.test(before) && !HIMSELF.test(value.slice(before.search(/[^،,.;:؛!?؟]*$/u)));
}

/** A mark as it counts. "Follow it up yourselves" once stood on a card as an answer that stops the work. */
const markThatCounts = (choice: string, marked: OwnerAnswerIntent): OwnerAnswerIntent =>
  marked === "hold" && clearlyGoesOn(choice) ? "continue" : marked;

/**
 * What is stored for an option of a card. `stops` is what a reader in the owner's place says: with it
 * neither the manager's mark nor the words count. Without a reader the mark stands, unless the option
 * says the opposite.
 */
export function intentToStore(
  choice: string,
  scope: OwnerAnswerScope,
  marked?: OwnerAnswerIntent,
  stops?: boolean,
): OwnerAnswerIntent {
  if (stops) return "hold";
  const words = classifyOwnerAnswerIntent(choice, scope, false);
  if (stops === false) {
    if (marked === "recheck" || words === "recheck") return "recheck";
    // After a plain "no" to one of his decisions nothing happens, unless its manager can go on without it.
    return !marked && scope === "gate" && isBareRefusal(choice) ? "hold" : "continue";
  }
  if (!marked) return words;
  // "Pause it" may be about the product, so only clear words are stronger than the mark.
  if (classifyOwnerAnswerIntent(choice, "question", false) === "hold") return "hold";
  return markThatCounts(choice, marked);
}

const BARE_NO = [
  "no(?: way)?|nope|never|(?:no )?(?:do not|don'?t)|(?:no )?not (?:(?:right )?now|yet|today|for now|approved)|(?:maybe )?later|another time",
  "i (?:don't|do not) (?:agree|approve|want (?:it|this|that))|(?:reject|refuse|decline|cancel)(?:ed)?(?: (?:it|this|that))?|neither|none of (?:them|these)",
  arabic`لا|(?:لا|ما) (?:اوافق|اريد(?: (?:ذلك|هذا))?|ابغي|ابي)|كلا|ابدا|(?:لا )?(?:ليس|مو|مش|مب) (?:الان|الحين|اليوم|بعد)|لاحقا|فيما بعد|بعدين`,
  arabic`(?:ا|ن)?رفض(?:ه|ها)?|مرفوض(?:ه)?|(?:غير|مو|مش|مب) موافق|الغاء|الغ(?:ه|ها)`,
];
/** "اجل" without its marks means "yes" as well, so only "اجلها" and the like wait. */
const WAITS =
  arabic`(?:(?:i|we|i'll|we'll|i will|we will|let's) )?(?:wait|hold(?: on| off)?|pause|postpone|defer|delay|put (?:(?:it|this|that) )?off)|و?(?:(?:ال)?(?:انتظار|تاجيل|ارجاء)|(?:س|سوف )?[ان](?:نتظر|ؤجل|رجئ)|اجل(?=\\p{L}))(?:وا|و?(?:ه|ها))?`;
const NOT_YET =
  arabic`(?: (?:(?:for )?(?:it|this|that|them|anything|yet|now|today)|(?:until|till|to) tomorrow|الان|الحين|اليوم|حاليا|مؤقتا|لاحقا|بعدين|(?:اي )?شي(?:ء|ئا)?|(?:الي|حتي) الغد|ل(?:بكره|غد)))*(?: بعد)?`;
const OTHER_TASKS = [
  "(?:go on|carry on|move on|continue|proceed|keep working) (?:.+ )?(?:rest|others?|remaining|independent|work|tasks?|tests?)(?: .+)?",
  arabic`و?(?:[نسم]?تابع|[امن]?واصل|[ان]?كمل|استكمال|[ان]ستمر)\\p{L}* (?:.+ )?\\p{L}{0,3}(?:باقي|بقيه|اخر|عمل|مهمه|مهام|اختبار|مستقل|محلي)\\p{L}*(?: .+)?`,
];
/** To pay, publish, buy, sign, start or install. "The quota renews" is no order. */
const MATTER_EN = "(?:publish|releas|launch|deploy|submi|upload|ship|send|buy|purchas|pay|paid|spend|subscri|renew(?!s)|sign|start|restart|install|connect)\\p{L}*";
const MATTER_AR =
  arabic`\\p{L}{0,4}(?:نشر|طلق|طلاق|رفع|رسل|رسال|شتر|شراء|دفع|شترك|شتراك|(?<!ت)جدد|تجديد|وقع|توقيع|بدء|ثبت|ثبيت|شغل|شغيل|فعل|نفذ|نفيذ|وصيل)\\p{L}*`;
const ACT_AR = arabic`(?:ال)?(?:نشر|اطلاق|رفع|ارسال|شراء|دفع|اشتراك|تجديد|توقيع|بدء|تثبيت|تشغيل|تفعيل|تنفيذ|توصيل)(?:ه|ها)?`;
const anywhere = (...sources: string[]) => new RegExp(`(?<![\\p{L}\\p{N}'])(?:${sources.join("|")})(?!\\p{L})`, "gu");
/** Refused or put off, together with what it is about: "don't publish", "postpone the release", "keep it private". */
const LEFT_ALONE = anywhere(
  `(?:do not|don'?t|never)(?: want to)? ${MATTER_EN}|no ${MATTER_EN}(?= ?(?:$|[\\n,;.:(!?]))`,
  `(?:postpone|defer|delay|hold|put off|reject|decline|stop) (?:the ${MATTER_EN}|(?=${MATTER_EN})\\p{L}+ing)`,
  `(?:keep|leave|stay)(?: the \\p{L}+| (?!${MATTER_EN})\\p{L}+){0,2} (?:private|internal|closed|on hold|paused)|(?:keep|stay on)(?: the)? free(?: plan)?|(?:keep|leave) (?:it|everything) as it is`,
  arabic`و?(?:لا|لن) ?(?=[تي])(?:${MATTER_AR}|\\p{L}{0,3}جدد\\p{L}*|تعي?د\\p{L}* (?:ال)?تشغيل)`,
  arabic`و?(?:لا [ان]ريد|عدم|(?:ال)?(?:تاجيل|ارجاء|رفض|ايقاف)|(?:س|سوف )?[ان](?:ؤجل|رجئ|رفض)|اجل(?:وا)?|اوقف(?:وا)?)(?: اعاده)? ${ACT_AR}`,
  arabic`و?(?:(?:ال)?ابق|اترك|[ينت]بقي)\\p{L}*(?: ال\\p{L}+| (?!${MATTER_AR})\\p{L}+){0,2} (?:ال)?(?:خاص|داخلي|مغلق|معلق|م?توقف|مؤجل)\\p{L}*|(?:ال)?ابق\\p{L}* علي (?:ال)?خطه (?:ال)?مجانيه|(?:ابق|اترك)(?:ه|ها| كل شيء) كما ه[وي]`,
);
/** Goes along with a no, but is none by itself: "without paying" can be how he wants it done, "the service as it is" what he pays for. */
const ALONGSIDE = anywhere(
  arabic`without ${MATTER_EN}|و?(?:دون|بدون) ${ACT_AR}`,
  arabic`(?:keep|leave)(?: (?!${MATTER_EN})\\p{L}+){0,3} (?:with me|as (?:it|they) (?:is|are))|و?(?:(?:ال)?ابق|اترك)\\p{L}*(?: (?!${MATTER_AR})\\p{L}+){0,3} (?:كما ه[وي]|عندي|بيدي)`,
);
/** With one of these outside of what it refuses, an option agrees to something, or may: "do not publish except on Android". */
const ORDERS = new RegExp(
  arabic`(?<![\\p{L}\\p{N}])(?:${MATTER_EN}|(?:accept|agree|approv|yearly|annual|monthly|usd|aed|dollar)\\p{L}*|take|use|choose|switch|do it|yes|ok|نعم|(?:the|a|any|no|further) (?:delay|wait)|waiting|go(?:es)? (?:live|out|ahead)|nothing|no (?:longer|more)|except|unless|only|just|more|الا|غير|سوي|فقط|اكثر|${MATTER_AR}|\\p{L}{0,3}بدا(?:وا)?(?:ه|ها)?|(?<=\\p{L} )ال(?:تاجيل|تاخير|انتظار)|\\p{L}{0,2}(?:نزل|عتمد|وافق|خذ|اختر|استخدم|سنوي|شهري|دولار|درهم)\\p{L}*)(?!\\p{L})|[$€£]`,
  "u",
);
const NEXT_PART = /[\n,،;؛:!?؟()]|\.(?=\s|$)| [-–—]+ | (?:and|but|then|instead|ثم|بل|لكن|ولكن|بعدها|بعدين)(?= )| (?=و(?!ال)\p{L}{3})/u;

const whole = (...sources: string[]) => new RegExp(`^(?:${sources.join("|")})$`, "u");
const IS_BARE_NO = whole(...BARE_NO);
const IS_PLAIN_NO = whole(...BARE_NO, arabic`(?:${WAITS}|leave|stop|(?:اوقف|[ان]رفض|اترك)(?:وا|و?(?:ه|ها))?)${NOT_YET}|خل[يو]?(?:ه|ها) (?:بعدين|لاحقا|لبكره)`);
const IS_NO_AT_LENGTH = whole(...BARE_NO, `(?:${WAITS})(?: .+)?`, ...OTHER_TASKS);
const IS_OTHER_TASKS = whole(...OTHER_TASKS);

const asWords = (text: string) => normalizeForMatching(text.replace(/[اأ]ج[\u064b-\u0650]?\u0651[\u064b-\u0650]?ل/g, arabic`نؤجل`)).replace(/^\s*(?:\d+\s*[).:-]|[-•*])\s*/gmu, "").replace(/[^\S\n]+/g, " ");
const whatIsLeft = (text: string) => asWords(text).replace(LEFT_ALONE, "hold").replace(ALONGSIDE, " ").replace(/ +/g, " ");
/** Whether each part of it says one of these, whatever thanks stand beside it. */
function saysOnly(words: string, what: RegExp): boolean {
  const parts = words
    .replace(/(?<!\p{L})(?:please|thanks|thank you|شكرا|رجاء|من فضلك|لو سمحت)(?!\p{L})/gu, "")
    .split(NEXT_PART)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => what.test(part));
}

/** A no and nothing else: after it nothing happens. "No, buy the other one" and "no objection" are orders. */
export const isBareRefusal = (text: string): boolean => saysOnly(asWords(text), IS_BARE_NO);

/** The same with "not now", and with a "don't" to one of the 5 matters. The list is closed: whatever holds more is asked about once more. */
export const isPlainRefusal = (text: string): boolean => saysOnly(whatIsLeft(text), IS_PLAIN_NO);

/** An option of the team that lets none of the 5 matters happen: it can say until when, why, and what goes on. In doubt it is none. */
export function refuses(option: string): boolean {
  const rest = whatIsLeft(option);
  return saysOnly(rest, IS_PLAIN_NO) || (!ORDERS.test(rest) && saysOnly(rest, IS_NO_AT_LENGTH) && !saysOnly(rest, IS_OTHER_TASKS));
}

/** What the server has marked on a card. */
type MarkedChoices = { stopsWork?: readonly string[]; needsWords?: readonly string[] };

/** Not "until I name it", which only waits, and not "I'll choose later", which says all he has to say now. */
const NOT_UNTIL = arabic`(?<!(?:حتي|ان|ريثما|لحين|عندما|حين|لما|بعد ما) )`;
const NOT_LATER = arabic`(?![^،,.;؛]* (?:لاحقا|فيما بعد|عند|عندما|حين|حالما|لما|later|when|once|as soon as)(?![\\p{L}\\p{N}]))`;
const HE_ADDS_IT = [
  arabic`[وف]?سا(?:كتب|رفق|زود|قدم|حدد|رسل|عطي|ذكر|ختار|دخل|وفر|ضيف)\\p{L}*(?![^،,.;؛]* بنفسي)${NOT_LATER}`,
  arabic`(?:الذي|التي|ما|بما) (?:سا?)?(?:اكتب|احدد|ارفق|اختار|اذكر|ارسل|اقدم|اوفر|تكتب|تحدد|ترفق|تختار|تذكر|ترسل)\\p{L}*`,
  // "تعديلات أحددها", "نسخة تحددها": the ending points back to the thing.
  arabic`${NOT_UNTIL}(?:احدد|اقدم|اوفر|اختار|تحدد|تكتب|ترفق|تختار|ترسل|تذكر)(?:ه|ها|هم|هما)${NOT_LATER}`,
  arabic`^(?:احدد|ازودكم|ازودك) \\p{L}+|^اوفر (?:لكم |لك )?\\p{L}+ا`,
  arabic`ادناه|في الاسفل|بالاسفل`,
  `(?:i'll|i will|i am going to|i'm going to|^i(?: [^\\s,;.]+){1,8} and will) (?:write|type|attach|send(?![^,.;]* myself)|give|provide|name|specify|tell|enter|choose|pick|set|add|upload|paste|fill in)${NOT_LATER}`,
  "i (?:attach|enclose|provide) \\p{L}+",
  "(?:that|which|(?:a|an|the|my)(?: \\p{L}+){1,3}) (?:i|you) (?:write|type|give|name|attach|specify|send|provide)",
  "(?:date|time|day|name|text|amount|limit|price|place|file|changes) (?:that |which )?(?:i|you) (?:choose|pick|set|add)",
  // Nothing but "something else": he has to say what.
  "^(?:other|(?:some|any)thing else|another (?:name|text|title|word|colou?r|picture|file|link|address|account|date|day|place|amount|number|idea))(?=\\s*(?:$|[:(]))",
  arabic`^(?:غير ذلك|صوره اخري|(?:شيء|خيار|حل|اسم|نص|عنوان|لون|ملف|رابط|حساب|تاريخ|يوم|مكان|مسار|رقم|مبلغ) اخر)(?=\\s*(?:$|[:(]))|^(?:تحديد|كتابه)(?: \\p{L}+){1,3} اخري?`,
  "(?:my|the) (?:\\p{L}+ )?(?:data|details|text|words|information|answer|link|notes?) below",
].map((source) => re(source));

/** For an option that the server has not marked: he still has to add words, a time or a file himself. */
export function answerNeedsWords(text: string): boolean {
  const value = normalizeForMatching(text)
    .replace(/^\s*(?:\d+\s*[).:-]|[-•*])\s*/u, "")
    .replace(/\s+/g, " ");
  return HE_ADDS_IT.some((pattern) => pattern.test(value));
}

/** The answer means nothing until he adds something: it is not sent with one press. */
export const choiceNeedsWords = (card: MarkedChoices, choice: string): boolean =>
  card.needsWords ? card.needsWords.includes(choice) : answerNeedsWords(choice);

/** After this answer its work rests until he comes back to it. The card says so before he presses. */
export const choiceStopsWork = (card: MarkedChoices, choice: string, scope: OwnerAnswerScope): boolean =>
  card.stopsWork ? card.stopsWork.includes(choice) : classifyOwnerAnswerIntent(choice, scope, false) === "hold";
