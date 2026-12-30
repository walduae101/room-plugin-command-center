import { existsSync } from "node:fs";
import type { DecisionCard, DesignOption, PipelineStep, TaskItem } from "../shared/model";
import { isHeldByOwner } from "../shared/governance-policy";
import { AR, END, NOT_WORD, normalizeForMatching } from "../shared/owner-gates";
import { CHANGEABLE_FOR_MS, firstRoundOf } from "../shared/owner-queue";
import type { ExecutiveCenterDb } from "./db";
import { asHeMeant, decisionAnswerIntent, pressedToo } from "./owner-answers";

/**
 * The one source of what the team is told about things people see, hear and touch: which kind of work a
 * task is, the look the project has, and what each step needs to know for it. The kind is a guess from
 * words, so it only adds advice, and where words cannot tell two kinds apart, the agent hears both cases and
 * reads which one it is. The one thing it holds back is a change in a task that clearly forbids changes.
 */

export type TaskWords = Pick<TaskItem, "title" | "description" | "targetOutcome"> & { ownedPaths?: readonly string[] };

/** - `new`: an app or site that has no look yet. `follow`: a screen of a product. `repair`: one fault. `review`: change nothing. */
export type ScreenJob = "new" | "follow" | "repair" | "review";
export type ScreenKind = "work" | "public" | "form";
export type VisibleWork = {
  screen: {
    job: ScreenJob;
    kinds: ScreenKind[];
    replacesLook: boolean;
    /** The words fit these kinds too. Its agent reads which one it is, and is told what holds in each case. */
    mayBeReview: boolean;
    mayBeRepair: boolean;
    /** About the package of an app that is there, not about making the app. */
    mayBeFile: boolean;
  } | null;
  /** Motion, effects, artwork and games, or only what is heard. */
  media: "visual" | "sound" | null;
};

export const words = (list: string, flags = "u") => new RegExp(`(?:^|${NOT_WORD})(?:${list})${END}`, flags);

const SCREEN_EN =
  "ui|ux|user interfaces?|screens?|(?:web ?|home ?)?pages?|landing|web ?sites?|dashboards?|buttons?|dialogs?|modals?|pop-?ups?|menus?|navigation|nav ?bars?|side ?bars?|tool ?bars?|tab ?bars?|layouts?|themes?|dark mode|icons?|forms?|check ?boxes|(?:text|input) fields?|design systems?|design tokens?|wireframes?|mock-?ups?|tool ?tips?|(?:app|page|site|screen) (?:headers?|footers?|bars?)|footers?|hero sections?|(?:user|customer|check ?out|payment|booking|sign-?up|onboarding|shopping) (?:experience|journeys?)|(?:check ?out|payment|booking|sign-?up|onboarding) flow (?:easier|simpler|clearer|smoother|shorter)";
const FORM_AR =
  "(?:نموذج|نماذج) (?:ال)?(?:تسجيل|دخول|حجز|تواصل|اتصال|طلب|دفع|اشتراك|ادخال|اضافه|تعديل|بحث|تقييم)|استمار(?:ه|ات)";
/** "موقع" is a place as well as a site, so it counts only next to a word that says which one. */
const SITE_AR =
  "(?:صفحه|صفحات|تصميم|صمم|حسن|تحسين|جدد|تجديد|تطوير|طور|بناء|ابن|انشئ|انشاء|اطلق|محتوي) (?:لل|ال)?موقع|موقع[\\p{L}]* (?:ال)?(?:الكتروني|ويب|تعريفي|تسويقي|عام|شركه|موسسه|متجر|عياده|مطعم|مدرسه)|موقع[\\p{L}]* (?:علي|في) (?:ال)?(?:ويب|انترنت)";
const SCREEN_AR = `${AR}(?:شاش(?:ه|ات|ت(?:ه|ها|نا|ك|ي|ين))|صفح(?:ه|ات|ت(?:ه|ها|نا|ك|ي|ين))|واجه(?:ه|ات|ت(?:ه|ها|نا|ي|ين))|زرا?|ازرار|ايقون(?:ه|ات)|${SITE_AR}|سمه|سمات|لوحه (?:ال)?(?:تحكم|متابعه|قياده|معلومات)|قائمه (?:ال)?(?:جانبيه|منسدله|تنقل)|نافذه (?:ال)?منبثقه|الوضع (?:الداكن|الليلي)|تجربه (?:ال)?(?:مستخدم|مستخدمين|عميل|عملاء|زبون|شراء|دفع|حجز|تسوق)|${FORM_AR})`;
const SCREEN = words(`${SCREEN_EN}|${SCREEN_AR}`);

/** Words that sound like a screen and are none, and screens that only say what a database or an API is for. */
const NO_SCREEN = [
  words("(?:api )?pages?(?: (?:and|or) [a-z]+)? (?:sizes?|numbers?|counts?|tokens?|cursors?|limits?|param(?:eter)?s?|faults?)", "gu"),
  words(`(?:${SCREEN_EN})(?:'s)?(?: (?:ssl|tls))? (?:backups?|validators?|parsers?|serializers?|certificates?|certs?|dns|domains?|hosting|middleware|crawlers?|scrapers?)`, "gu"),
  words("(?:memory|data|files?|folder|directory|repo(?:sitory)?|project|disk|byte|keyboard) layouts?", "gu"),
  words("(?:in the )?form of|side effects?", "gu"),
  words(
    `(?:apis?|endpoints?|schemas?|databases?|tables?|quer(?:y|ies)|indexe?s?|migrations?|backend|servers?|services?|data models?) (?:for|of|behind|used by) (?:(?!and |or )[\\p{L}\\p{N}-]+ ){0,4}?(?:${SCREEN_EN}|apps?)`,
    "gu",
  ),
  words(`${AR}(?:حجم|رقم|ارقام|عدد|ترقيم) ${AR}صفح(?:ه|ات)`, "gu"),
  // Only next to a number: "on every page" alone is about screens.
  words("per page|\\p{N}+ (?:[\\p{L}-]+ ){0,2}?(?:(?:in|on|for) (?:each|every|one) page|(?:في |ل)كل صفحه)", "gu"),
  words(`${AR}واجه(?:ه|ات) ${AR}(?:برمج[\\p{L}]*|api)(?: ${AR}تطبيق[\\p{L}]*)?`, "gu"),
  words(
    `${AR}(?:api|مخطط|جدول|جداول|استعلام|استعلامات|قاعده (?:ال)?بيانات|خادم) (?:لل|ل|الخاصه? ب(?:ال)?)(?:شاش|صفح|واجه|لوح|نموذج|تطبيق|موقع)[\\p{L}]*`,
    "gu",
  ),
  words(
    `(?:تحديد|مشاركه|تتبع|اذن|صلاحيه) ${AR}موقع|${AR}موقع ${AR}(?:جغرافي|مستخدم|جهاز|هاتف|سائق|عميل|ملف|ملفات|مجلد|gps)`,
    "gu",
  ),
  words(`${AR}(?:حركه|حركات) ${AR}(?:مرور|بيانات|مخزون|حساب|حسابات|ماليه)`, "gu"),
];
const TECHNICAL = words(
  `databases?|schemas?|migrations?|apis?|endpoints?|back ?end|servers?|sql|quer(?:y|ies)|webhooks?|cron|ci|algorithms?|architecture|protocols?|cach(?:e|ing)|queues?|${AR}(?:قاعده|قواعد) (?:ال)?بيانات|${AR}(?:مخطط|خادم|خوادم|استعلام|استعلامات|خوارزميه|معماريه|بروتوكول)`,
);

const VISUAL_PARTS =
  `animat(?:ions?|ed|e)|motion|sfx|vfx|effects?|particles?|sprites?|shaders?|trailers?|logos?|illustrations?|artworks?|posters?|mascots?|avatars?|icons?|(?:boss|main|player|playable|enemy|npc|hero) characters?|characters? (?:designs?|art|models?|skins?)|(?:design|draw|sketch|sculpt)(?: [a-z-]+){0,3} characters?|${AR}(?:حركه|حركات|تحريك|متحركه?|مؤثر[\\p{L}]*|شعارا?|ملصقا?|بوستر|رسوم|رسومات|ايقون(?:ه|ات))|(?:صمم|تصميم|ارسم|رسم) (?:ال)?شخصي(?:ه|ات)|${AR}شخصي(?:ه|ات) (?:ال)?(?:زعيم|لاعب|لعبه|بطل|عدو|كرتونيه)`;
const VISUAL_MEDIA = words(`${VISUAL_PARTS}|games?|3d|${AR}(?:لعبه|هويه بصريه)`);
const SOUND_PARTS = `sounds?|sfx|music|songs?|soundtracks?|voice-?overs?|jingles?|${AR}(?:صوت[\\p{L}]*|اصوات|موسيقي)`;
const SOUND = words(SOUND_PARTS);

/** What is wrong with something people see, also when no screen is named: "a name is cut off". */
const SEEN_FAULT = words(
  `(?:clip(?:s|ped|ping)?|truncat[a-z]*|cuts? off|cutting off|overflow[a-z]*|overlap[a-z]*|misalign[a-z]*)[^\\n.]{0,60}?${NOT_WORD}(?:names?|texts?|labels?|titles?|rows?|words?|headings?|headers?|cards?|columns?|cells?|lines?)|(?:names?|texts?|labels?|titles?|rows?|words?|headings?|cards?)(?: [\\p{L}\\p{N}-]+){0,4}? (?:clipped|truncated|cut off|overflow[a-z]*|overlap[a-z]*|misaligned)|(?:names?|texts?|labels?|titles?|words?|headings?)(?: [\\p{L}\\p{N}-]+){0,3}? (?:gets?|is|are|being) cut|${AR}(?:اسم|اسماء|نص|نصوص|عنوان|عناوين|كلمه|كلمات)(?: [\\p{L}]+){0,3}? (?:مقصوص|مقطوع|مبتور|متداخل|معكوس|(?:تخرج|يخرج) (?:عن|خارج))[\\p{L}]{0,2}|(?:قص|انقصاص|اقتطاع|مقصوص|مقطوع|تداخل|تراكب|محاذاه) (?:[\\p{L}]+ ){0,2}?${AR}(?:اسم|اسماء|نص|نصوص|عنوان|عناوين|كلمه|كلمات|سطر|صف|صفوف|بطاقه|بطاقات|عمود|اعمده)`,
);

const REPAIR = words(
  `fix(?:es|ed|ing)?|repair(?:s|ed|ing)?|correct(?:s|ed|ing)?|bugs?|${AR}(?:اصلح[\\p{L}]*|اصلاح|اصلاحات|صحح[\\p{L}]*|تصحيح|عالج|معالجه|خلل|عطل)`,
);
/** The name of a screen or an order: "correct answer screen", "شاشة الإبلاغ عن عطل", but also "repair page header". */
const FAULT_AR = "(?:اصلاح|اصلاحات|تصحيح|معالجه|خلل|عطل|اعطال)";
const NAMED_AFTER_FAULT = words(
  `correct (?:answers?|options?|choices?|solutions?|words?)|repairs? (?:requests?|orders?|jobs?|shops?|services?|histor(?:y|ies)|status|bookings?|costs?|guides?|pages?|screens?|forms?|trackers?)|bugs? (?:reports?|reporting|trackers?|tracking|lists?|boards?|forms?|pages?|screens?)|${AR}(?:شاشه|شاشات|صفحه|صفحات|واجهه|نموذج|لوحه|قائمه|نافذه|سجل|طلب|طلبات|بلاغ|بلاغات|ابلاغ|تبليغ|اجابه|تطبيق|خدمه) (?:عن |ب|ل)?${AR}${FAULT_AR}`,
  "gu",
);
/** A complaint about something that is there already. */
const BROKEN = words(
  "(?:does|do|did) (?:nothing|not (?:work|open|close|respond|load|save|show|scroll))|(?:doesn't|don't|didn't) (?:work|open|close|respond|load|save|show|scroll)|not working|(?:is|are|looks?) broken|unreadable|unresponsive|crash(?:es|ed|ing)?|freez(?:es|ing)|لا (?:يعمل|تعمل|يفتح|تفتح|يغلق|تغلق|يستجيب|تستجيب|يحفظ|تحفظ|يظهر|تظهر)|(?:يتعطل|تتعطل|يتجمد|تتجمد)|keyboard (?:hides|covers)|(?:لوحه المفاتيح|الكيبورد) (?:تغطي|تخفي|تحجب|يغطي|يخفي|يحجب)|غير (?:مقروء|واضح)[\\p{L}]{0,2}",
);
const CREATE = words(
  `add(?:s|ed|ing)?|build(?:ing)?|creat(?:e|es|ed|ing)|design(?:ing)?|develop(?:ing)?|implement(?:ing)?|redesign(?:ing)?|rebuild|new|[وف]?(?:اضف|اضافه|ابن|ابني|بناء|انشئ|انشاء|صمم|تصميم|طور|تطوير|نفذ|تنفيذ)`,
);

/** What follows the name of a product; after "app" also comes "app password" or "app settings screen". */
const PRODUCT_ENDS = "(?=\\s*(?:$|[\\n.,;:!?()\"]| (?:for|to|that|which|where|with|in|on|from|by|and|so|like|called|named|using|mvp|prototype|demo)(?![\\p{L}\\p{N}])))";
const PRODUCT_EN = "(?:apps?|applications?|web ?sites?|sites?|portals?|web ?shops?|online (?:stores?|shops?))";
const PLAIN_WORDS = "(?:(?!(?:for|of|in|to|on|with|from|into|cli|console|command-line|server|backend|query|execution|build|job) )[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)* )";
const MAKE_AR =
  "(?:صمم|تصميم|انشئ|انشاء|ابن|ابني|اعمل|اعملي|نعمل|اصنع|طور|تطوير|بناء|سوي|سووا|نسوي|اسوي|اريد|نريد|نبي|ابي|ابغي|نبغي|بدي|بدنا|عايز|عاوز|عايزين|نحتاج|احتاج)";
const NEW_PRODUCT = [
  words(
    `(?:design|build|create|make|develop|start|ship|launch|want|need) (?:me |us )?(?:an?|our|new)(?: new)? ${PLAIN_WORDS}{0,4}?(?:${PRODUCT_EN}|trackers?|planners?|organi[sz]ers?|marketplaces?)${PRODUCT_ENDS}`,
  ),
  words(`(?:design|build|create|make|develop) the (?:whole |entire |complete |full )?${PRODUCT_EN}${PRODUCT_ENDS}`),
  words(
    `${MAKE_AR}(?: (?:لي|لنا|${MAKE_AR.slice(3)}){0,2} (?:تطبيقا?|ابليكيشن|موقعا?|متجرا?|منصه|بوابه)(?! (?:برمجي|خادم|api|ال(?:تحديث|ترحيل|هجره|تغيير|سياس|قواعد|خصم|اصلاح|تعديل))[\\p{L}]*)`,
  ),
  words("(?:تطبيق|ابليكيشن|موقع|متجر|منصه|بوابه) جديده?"),
];
/** It replaces the look a product has. */
const NEW_LOOK = words(
  "new (?:visual|brand) identity|rebrand(?:ing)?|redesign (?:the |our )?(?:whole |entire |complete )?(?:app|application|web ?site|product)|هويه بصريه جديده|(?:اعد|اعاده) تصميم (?:ال)?(?:تطبيق|موقع|منتج|متجر)(?: كامل[\\p{L}]*)?",
);
/** With these words "build an app" can also mean its file. */
const PACKAGE = words(
  "apks?|aab|ipa|gradle|bundles?|(?:release|debug|signed|store|production) (?:apps?|builds?|versions?|packages?|files?)|(?:نسخه|حزمه|ملف|نسخ) (?:[\\p{L}\\p{N}.-]+ ){0,2}?موقعه?",
);

/**
 * To be told to change nothing is the one thing here that stops work, so it needs a clear order. In doubt a
 * task may change things: "Audit log page" and "Review page for customers" are pages that somebody has to build.
 */
const START = "^(?:please |can you |could you |i want (?:you to |an? )?|من فضلك |رجاء |ارجو |اريد |نريد |ابي |ابغي |نبي |ممكن |هل يمكنك )?";
/** "A3.1 · Review the form": managers number their tasks. "Screen 2: Orders" is a screen, and "3D" no number. */
export const NUMBER =
  /^\s*[[(]?(?![23]d(?![\p{L}\p{N}]))(?:(?:step|task|phase|stage|milestone|no\.?|(?:ال)?(?:خطوه|مهمه|مرحله)|رقم) ?|[a-z]{1,3}[-.]?)?\p{N}+(?:[.\-/]\p{N}+)*[a-z]?[\])]?\s*(?:[·:|)–—•]|[.-](?=\s))\s*/u;
const THE = "(?:the|our|this|that|these|those|all|every|each|its)";
const OF_A_SCREEN = `(?:(?:من|لي|لنا|كل|جميع|محتوي|نصوص|الوان|اتاحه|سهوله) ){0,2}(?:${SCREEN_AR}|${AR}(?:تصميم|قائمه|نموذج|تطبيق|موقع|تقويم|جدول|لعبه|لوبي|ردهه|صوت|اصوات|موسيقي|مؤثر|مؤثرات)|hud|lobby|sfx|vfx)`;
const REVIEW = new RegExp(
  `${START}(?:(?:review|audit|critique) (?:${THE}|only)|(?:[a-z0-9-]+ ){0,3}(?:review|audit|critique) of|(?:راجع|راجعوا|قيم|قيموا) ${OF_A_SCREEN})${END}`,
  "u",
);
/** These often mean "and settle what you find", so they need a word that says otherwise. */
const LOOK_AT = new RegExp(
  `${START}(?:(?:check|inspect|assess|evaluate|test|look at|analy[sz]e|comment on) ${THE}|(?:give|write)(?: (?:me|us|down|your))* (?:feedback|notes|comments)|what do you think|(?:افحص|فحص|تحقق|دقق|تدقيق|مراجعه|تقييم|حلل|تحليل) ${OF_A_SCREEN}|(?:اكتب|قدم|اعط(?:ني|نا)?|قل|سجل)(?: (?:لي|لنا))? (?:ملاحظات|راي)[\\p{L}]*|ما رايك)${END}`,
  "u",
);
/** Also the name of a page: "Review summary page". Then only an order to change nothing makes it a review. */
const REVIEW_WORD = new RegExp(
  `${START}(?:(?:(?:quick|full|independent|expert|visual|design|ui|ux|usability|accessibility) ){0,3}(?:review|audit|critique|check|inspect|test)(?![\\p{L}\\p{N}-])|(?:راجع|مراجعه|افحص|فحص|دقق|تدقيق|قيم|تقييم)${END})`,
  "u",
);

/** "Review checkout page only": without "the", but "only" at the end can mean nothing else. "For staff only" can. */
const REVIEW_THIS_ONLY = new RegExp(
  `${START}(?:review|audit(?! (?:logs?|trails?|history))|critique|inspect|check(?! (?:in|out)${END}))(?![\\p{L}\\p{N}-])(?:(?! for )[^\\n])*$`,
  "u",
);
/** One thing to do, and "only" as its last word. Whatever else is said may be a second order, in words no list has. */
const ENDS_IN_ONLY = /(?<![\p{L}\p{N}])(?:only|فقط)[^\p{L}\p{N}]*$/u;
const HAS_MORE_PARTS = /[.,:;،؛\n](?=.*[\p{L}\p{N}])| (?:and|then|ثم|و(?!اجه|احد|صف|ضع|رق)[\p{L}]+)(?= )/u;

/** What a review hands in. Next to "only" it orders nothing else; any other words may, so they are left to a reader. */
const ONLY_FINDINGS = new RegExp(
  `^[^\\p{L}\\p{N}]*(?:$|(?:an? |the )?(?:(?:proposed|suggested) (?:fix(?:es)?|repairs?|changes?|improvements?)|(?:list|report|table|summary) of (?:the |all )?(?:faults|findings|issues|problems|defects|notes)|report|findings|notes)(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]| (?:for|of|with|about|on|per)(?![\\p{L}\\p{N}])))|(?:قائمه|جدول|تقرير)(?: (?:ب|بال|ال)?(?:عيوب|مشاكل|مشكلات|ملاحظات|نتائج|اخطاء))?(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]| (?:مع|عن|لكل|في|من)(?![\\p{L}\\p{N}])))|اقتراح (?:اصلاح|حل))`,
  "u",
);

/** The ban has to be about everything: "without changing the server" says that the rest may change. */
const ENDS = "(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]))";
const ENDS_OR_GOES_ON = "(?=\\s*(?:$|[^\\p{L}\\p{N}\\s]| (?:and|or|but|just|only|yet|without|و[\\p{L}]+|او|ثم|بل|فقط|دون|بدون)(?![\\p{L}\\p{N}])))";
const CHANGE_NOTHING = words(
  `(?:(?:without|no) (?:any |code |file )?(?:chang(?:es?|ing)|modif(?:ying|ications?)|edit(?:s|ing))|(?:دون|بدون|من غير|بلا) (?:اي )?(?:تعديل|تغيير)(?:ها|ه|هما|هم|ات)?|(?:دون|بدون|من غير|بلا) ان (?:تعدل|تغير|تصلح|تلمس)[\\p{L}]*|(?:لا|ولا) (?:تعدل|تغير|تصلح|تلمس))${ENDS}|(?:(?:change|modify|edit|fix|touch) nothing|(?:(?:do not|don't|never) (?:change|modify|edit|fix|touch)|without (?:changing|modifying|editing|fixing)) (?:anything|any files?|any code|the (?:code|app|product|project)|files|code|it)|(?:(?:لا|ولا|ان) (?:تعدل|تغير|تصلح|تلمس)[\\p{L}]*|(?:دون|بدون|من غير|بلا) (?:تعديل|تغيير)) (?:شيئا|شيء|اي شيء|اي ملف|الملفات|الشيفره|الكود|التطبيق|المشروع|المنتج)|(?:review|report|findings|notes) only|(?:راجع|مراجعه|تقرير|ملاحظات) فقط)${ENDS_OR_GOES_ON}`,
  "gu",
);
/** Of the work itself, and not "entries are read-only" or "a read-only mode". */
const READ_ONLY = /(?:^|[^\p{L}\p{N}\s'-])\s*(?:read-only|للقراءه فقط)(?=\s*(?:$|[^\p{L}\p{N}\s]))|(?:^|\s)read-only (?:review|audit|check|look|pass|task)(?![\p{L}\p{N}])/gmu;
const SUGGEST = words("(?:proposed|suggested|possible) (?:fix(?:es)?|repairs?|changes?)|و?(?:اصلاح|تحسين|تعديل)[\\p{L}]* (?:مقترح|محتمل)[\\p{L}]*|(?:suggest|propose|recommend|list|report|اقترح|اقتراح|اذكر|اكتب|سجل)(?= )(?:(?! (?:then|ثم) )[^.\\n])*", "gu");
/** Something found is to be settled. */
const ORDERS_SETTLING = new RegExp(
  `(?:^|[.;:،؛\\n])\\s*(?:handl(?:e|es|ed|ing)|resolv(?:e|es|ed|ing)|settl(?:e|es|ed|ing)|fix(?:es|ed|ing)?|correct(?:s|ed|ing)|repair(?:s|ed|ing)?|عالج|معالجه|صحح|تصحيح|اصلح|اصلاح)${END}`,
  "u",
);
/** A change that is asked for: at the start of a part of the sentence, so "review the edit page" asks for none. */
export const ORDERS_CHANGE = new RegExp(
  `(?:^|[.,;:،؛\\n]|(?:^|${NOT_WORD})(?:and|also|then|to|&|ثم|ايضا))\\s*(?:then )?(?:fix|repair|improve|change|update|add|remove|implement|build|create|replace|adjust|polish|redesign|refactor|rewrite|correct|clean|align|apply|simplify|اصلح|حسن|عدل|اضف|احذف|نفذ|ابن|انشئ|طبق|استبدل|صحح|اجعل)[\\p{L}]*|${NOT_WORD}[وف](?:اصلح|اصلاح|حسن|تحسين|عدل|تعديل|اضف|اضافه|احذف|حذف|نفذ|تنفيذ|ابن|انشئ|طبق|استبدل|صحح|تصحيح|اجعل)[\\p{L}]*`,
  "u",
);

const PUBLIC = words(
  `landing|web ?sites?|marketing|public (?:[a-z]+ )?(?:pages?|sites?)|home ?pages?|about(?: us)? page|pricing page|blog|portfolio|store ?front|${AR}(?:هبوط|تعريفيه?|(?:صفحه|صفحات) (?:ال)?(?:تعريف|عامه)|${SITE_AR}|مدونه|تسويقيه?|موقعا|من نحن)`,
);
const FORM = words(
  `forms?|settings|preferences|sign-?up|sign-?in|log-?in|regist(?:er|ration)|check ?out|(?:edit|create|add|booking|contact|profile)(?: [\\p{L}\\p{N}-]+){0,2}? (?:pages?|screens?|dialogs?)|${FORM_AR}|${AR}(?:اعدادات|تسجيل|تفضيلات)|(?:صفحه|شاشه|واجهه|نافذه) (?:ال)?(?:تعديل|اضافه|ادخال|حجز|انشاء|دخول)`,
);
const WORK = words(
  `apps?|application|dashboards?|admin|inbox|lists?|boards?|calendars?|schedules?|${AR}(?:تطبيق|تطبيقا|لوحه|قائمه|جدول|تقويم|اداره|متابعه)`,
);
const APP = words(`apps?|applications?|${AR}تطبيقا?`, "gu");

const SCREEN_FILES = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|less|xaml|storyboard|uxml|uss)$/i;
const SEEN_FILES = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|less|dart|swift|xaml|storyboard|shader|prefab|uxml|uss|svg|lottie|wav|ogg|mp3)$/i;
const TEST_FILES = /(^|[\\/])(tests?|__tests__)[\\/]|\.(test|spec)\./i;

const clean = (text: string | undefined) =>
  NO_SCREEN.reduce((rest, re) => rest.replace(re, " "), normalizeForMatching(text ?? "").replace(/[ \t]+/g, " ")).trim();

/** `goal` only helps to tell a public page from a work screen. */
export function visibleWorkOf(task: TaskWords, goal = ""): VisibleWork {
  const title = clean(task.title).replace(NUMBER, "");
  const [details, outcome] = [task.description, task.targetOutcome].map(clean) as [string, string];
  const more = `${details}\n${outcome}`;
  // A long description names many screens in passing. Unless the title is about one, only a screen that is
  // to be changed counts, and one in the outcome, except where the work is a database, a server or an API.
  const isTechnical = TECHNICAL.test(normalizeForMatching(task.title)) && !SCREEN.test(title);
  const changedScreens = more.split(/[.\n؛;]/).filter((part) => ORDERS_CHANGE.test(part.trim()) && SCREEN.test(part));
  const counted = SCREEN.test(title)
    ? `${title}\n${more}`
    : [title, ...changedScreens, isTechnical ? "" : outcome].join("\n");

  const replacesLook = title.search(REPAIR) !== 0 && NEW_LOOK.test(counted);
  const isNew = replacesLook || NEW_PRODUCT.some((re) => re.test(counted));
  const seenFault = SEEN_FAULT.test(counted);
  const ownsScreens = (task.ownedPaths ?? []).some((file) => SCREEN_FILES.test(file) && !TEST_FILES.test(file));
  const isScreen = isNew || seenFault || SCREEN.test(counted) || (ownsScreens && !isTechnical);
  const media = VISUAL_MEDIA.test(counted) ? "visual" : SOUND.test(counted) ? "sound" : null;
  if (!isScreen) return { screen: null, media };

  const kindsIn = (text: string): ScreenKind[] => [
    ...(PUBLIC.test(text) ? (["public"] as const) : []),
    ...(FORM.test(text) ? (["form"] as const) : []),
    ...(WORK.test(text) ? (["work"] as const) : []),
  ];
  // "The settings screen of the app" is a form, "the clinic app" a work screen.
  const titleKinds = kindsIn(title.replace(APP, " "));
  // Where the title does not say it, a text that names several kinds says nothing about this screen.
  const kinds =
    [titleKinds.length > 0 ? titleKinds : kindsIn(title), kindsIn(counted), kindsIn(clean(goal))].find((found, i) => (i === 0 ? found.length > 0 : found.length === 1)) ??
    (["work"] as const);
  const review = readReview(title, more);
  const { job, mayBeRepair } = jobOf(title, review, isNew, seenFault);
  return {
    screen: {
      job,
      kinds: [...kinds],
      replacesLook: job === "new" && replacesLook,
      mayBeReview: review === "maybe",
      mayBeRepair,
      mayBeFile: job === "new" && PACKAGE.test(`${title}\n${more}`),
    },
    media,
  };
}

/**
 * `only`: it says clearly that nothing may change. `maybe`: it can be meant as a review, and whether that is all,
 * only a reader can tell: "review the login screen only. Make it easier" has more words than any list.
 */
export function readReview(title: string, more: string): "only" | "maybe" | null {
  const all = `${title}\n${more}`;
  const withoutBan = all.replace(CHANGE_NOTHING, " ").replace(READ_ONLY, " ");
  const isBanned = withoutBan !== all;
  // "Review the order: summary page" names a page after what its users do there.
  const [asked, named] = title.split(":", 2) as [string, string?];
  const isName = named !== undefined && !SCREEN.test(asked) && !ENDS_IN_ONLY.test(asked);
  const asks = (part: string) => REVIEW.test(part) || LOOK_AT.test(part);
  const asksToLook = !isName && asks(title);
  const rest = withoutBan.replace(SUGGEST, " ");
  const forbids =
    ((REVIEW_WORD.test(title) && all.replace(CHANGE_NOTHING, " ") !== all) || (asksToLook && isBanned)) &&
    !ORDERS_CHANGE.test(rest) &&
    !ORDERS_SETTLING.test(rest);
  const isAll =
    more.split(/[.,:;،؛\n]| (?:and|then|ثم) /).every((part) => ONLY_FINDINGS.test(part)) &&
    !ORDERS_CHANGE.test(rest) &&
    ENDS_IN_ONLY.test(title) &&
    !HAS_MORE_PARTS.test(title) &&
    (asksToLook || REVIEW_THIS_ONLY.test(title));
  if (forbids || isAll) return "only";
  if (asksToLook || REVIEW_WORD.test(title)) return "maybe";
  // The title only names a screen, and the text says what to do with it.
  const order = title.replace(CHANGE_NOTHING, " ");
  const saysWhat = [CREATE, REPAIR, ORDERS_CHANGE].some((re) => re.test(order));
  return !saysWhat && (isBanned || more.split(/[.\n؛;]/).some((part) => asks(part.trim()))) ? "maybe" : null;
}

export function jobOf(title: string, review: "only" | "maybe" | null, isNew: boolean, seenFault: boolean): { job: ScreenJob; mayBeRepair: boolean } {
  if (review === "only") return { job: "review", mayBeRepair: false };
  if (isNew) return { job: "new", mayBeRepair: false };
  const withoutNames = title.replace(NAMED_AFTER_FAULT, (name) => " ".repeat(name.length));
  const repairAt = withoutNames.search(REPAIR);
  const createAt = title.search(CREATE);
  const isRepair = repairAt >= 0 ? createAt < 0 || repairAt < createAt : (seenFault || BROKEN.test(title)) && createAt < 0;
  return { job: isRepair ? "repair" : "follow", mayBeRepair: !isRepair && createAt < 0 && withoutNames !== title };
}

/** Whether a goal ends in screens that people use. "Ship a booking app" does; "a faster import" does not. */
export function goalHasScreens(goal: string): boolean {
  const { screen } = visibleWorkOf({ title: "", description: goal, targetOutcome: "" });
  return screen !== null || words(`apps?|${AR}(?:تطبيق|تطبيقا|متجر)`).test(clean(goal));
}

/** Without notes and pictures, which a review may leave behind. */
export const filesOfTheProject = (files: readonly string[]): string[] =>
  files.filter((file) => !/\.(md|txt|pdf|png|jpe?g|webp|gif|mp4|webm)$/i.test(file));

/**
 * Said to an agent that changed the interface and shows no picture of it. Asked once for a task: whatever comes
 * then is the answer, and the steps after it are not asked again.
 */
export function missingPictureNote(changedFiles: readonly string[], kinds: readonly string[], wasAsked: boolean): string | null {
  if (wasAsked || kinds.includes("image") || kinds.includes("video")) return null;
  if (!changedFiles.some((file) => SEEN_FILES.test(file) && !TEST_FILES.test(file))) return null;
  return "You changed what people see, and there is no picture. Submit evidence once more with real pictures of the running result, or name in caveats why it cannot be shown (\"no picture: ...\"). If your caveats say that already, nothing is missing.";
}

// ---------------------------------------------------------------------------------------------------------
// The look of a project: read from the owner's design cards, never kept a second time.

export type ProjectLook = {
  card: DecisionCard;
  /** `open`: he is choosing, now or later, and nothing of it is built yet. `words`: he answered in his own words, and only a reader knows what they mean. */
  by: "owner" | "team" | "open" | "words";
  option: DesignOption | null;
  words: string | null;
  /** Questions about the same matter that he answered before this one. */
  earlier: readonly DecisionCard[];
};

export const optionOf = (card: DecisionCard, title: string | null | undefined): DesignOption | null =>
  card.designOptions.find((option) => option.title === title) ?? null;

/** What he chose on a card: one of the options, his own words, or both. Only a press on an option is a choice for sure. */
export function choiceOn(card: DecisionCard, manual: string | null): { option: DesignOption | null; words: string | null } {
  const title = card.selectedChoices[0];
  const option = optionOf(card, title);
  return { option, words: [option ? "" : title, manual].filter(Boolean).join("\n") || null };
}

/** The order on his card, so that "the second" is the same one for him and for the team. */
export const inShownOrder = (options: readonly DesignOption[], recommended: readonly string[]): DesignOption[] => {
  const isAdvised = (option: DesignOption) => Number(option.recommended || recommended.includes(option.title));
  return [...options].sort((a, b) => isAdvised(b) - isAdvised(a));
};

const PLACE =
  `apps?|applications?|web ?sites?|sites?|games?|layouts?|screens?|pages?|interfaces?|ui|dashboards?|menus?|forms?|portals?|stores?|shops?|lobb(?:y|ies)|huds?|${AR}(?:لوبي|ردهه|تطبيق[\\p{L}]{0,3}|ابليكيشن|موقع[\\p{L}]{0,2}|متجر[\\p{L}]{0,2}|منصه|لعبه|العاب|شاش[\\p{L}]{1,4}|صفح[\\p{L}]{1,4}|واجه(?:ه|ات|ت[\\p{L}]{1,2})|لوحه|قائمه|تخطيط)`;
const OTHER_PARTS = `hero(?:es)?|characters?|enem(?:y|ies)|boss(?:es)?|levels?|weapons?|skins?|videos?|e-?mails?|newsletters?|flyers?|${AR}(?:بطل|عدو|اعداء|شخصيات|مرحله|سلاح|اسلحه|فيديو|بريد)`;
const THING = words(`(?<place>${PLACE})|(?:${SOUND_PARTS}|${VISUAL_PARTS}|${OTHER_PARTS})`, "gu");
/** Ends an English phrase, whose last word says what it is: a "music app" is an app, an "app icon" an icon. */
const PHRASE_END =
  /[\n.,;:!?()"،؛؟]|(?<![\p{L}\p{N}])(?:for|of|in|on|at|with|and|or|to|when|while|if|from|that|which|do|does|shall|should|would|will|can|is|are|be|has|have|you|he|we|fits?|suits?|looks?|like|best|better|designs?|styles?|versions?|options?|ideas?|templates?)(?![\p{L}\p{N}])/u;

/** "مشغل الصوت" and "التسجيل الصوتي" are no sounds: the word before says what it is, unless it is one of these. */
const OF_A_PART = /^[^\p{L}]*(?:و?ال|صوتي)/u;
const SAYS_NOTHING =
  /(?:^|[^\p{L}])(?:اي|ما|ماذا|كيف|هل|هو|هي|من|عن|في|هذا|هذه|(?:ال)?(?:شكل|تصميم|لون|الوان|نوع|نمط|نسخه)|[يت](?:بدو|كون|ريد|فضل|حب|ختار|عجبك)|صمم|ارسم|اضف|اضافه|غير|تغيير|بدل|استبدال|حسن|تحسين)$/u;

/** Whether a text is first of all about a sound, an effect, a logo: a part, which says nothing about how screens look. */
function isAboutPart(text: string): boolean | null {
  for (const phrase of clean(text).split(PHRASE_END)) {
    const things = [...phrase.matchAll(THING)];
    const isArabic = /\p{Script=Arabic}/u.test(phrase);
    const thing = isArabic ? things[0] : things.at(-1);
    if (!thing) continue;
    if (thing.groups?.place) return false;
    // "The music player", "the logo maker": what it is comes beside it, and no list knows it.
    const before = phrase.slice(0, thing.index).trim();
    const isOpen = isArabic
      ? OF_A_PART.test(thing[0]) && before !== "" && !SAYS_NOTHING.test(before)
      : /[a-z]/.test(phrase.slice(thing.index + thing[0].length));
    return isOpen ? null : true;
  }
  return null;
}

/** Whether a choice settles how screens look. In doubt it does: a look that is lost would go unnoticed. */
export function isLookOfScreens(prompt: string, task: Pick<TaskItem, "title"> | null): boolean {
  return !(isAboutPart(prompt) ?? (task && isAboutPart(task.title)) ?? false);
}

/** So long work waits for the owner's choice, or for the next options after his words. At night nothing waits. */
export const DESIGN_WAITS_MS = 2 * 60 * 60_000;

/** He wants to choose later. */
export const isOnHold = (db: ExecutiveCenterDb, card: DecisionCard): boolean =>
  card.status === "answered" && decisionAnswerIntent(db, card) === "hold";

/** His newest answer in these rounds says that he chooses later, so nothing of it goes on without him. */
export function choosesLater(db: ExecutiveCenterDb, rounds: readonly DecisionCard[]): boolean {
  const newest = rounds.find((card) => card.status === "answered");
  return newest !== undefined && isOnHold(db, newest);
}

type Round = Pick<DecisionCard, "id" | "projectId" | "taskId" | "prompt" | "lookOf">;
const plain = (text: string) => normalizeForMatching(text).trim();
/** A task can ask him about more than one screen, so the same task alone does not tell. */
const isSameMatter = (a: Round, b: Round): boolean =>
  a.taskId === b.taskId && (firstRoundOf(a) === firstRoundOf(b) || plain(a.prompt) === plain(b.prompt));

/** Without options it was an ordinary question. */
const designsOf = (db: ExecutiveCenterDb, projectId: string): DecisionCard[] =>
  db.listDesignDecisions(projectId).filter((card) => card.designOptions.length > 0);

/**
 * What he was shown so far about the same screen or part, answered or not. Newest first, by his answer, or by when
 * it came to him as long as he has given none.
 */
export const roundsOf = (db: ExecutiveCenterDb, about: Round): DecisionCard[] =>
  about.projectId ? designsOf(db, about.projectId).filter((card) => isSameMatter(card, about)) : [];

const nameOf = (option: DesignOption) => plain(option.title);
export const pictureFileOf = (option: DesignOption) => option.previewPath?.replaceAll("\\", "/").toLowerCase();
export const hasSameName = (a: DesignOption, b: DesignOption): boolean => nameOf(a) === nameOf(b);

/**
 * The question that this one goes on with, because it is about the same screen or part: the one with its wording.
 * In other words it is the same one with the same options, or the next round after an answer of his. A manager who
 * gives a reason for other words asks about something else. Null: about something else, or nobody can tell.
 */
export function roundBefore(
  db: ExecutiveCenterDb,
  about: { projectId: string; taskId: string | null; prompt: string; options: readonly DesignOption[]; hasReason: boolean },
): DecisionCard | null {
  const cards = designsOf(db, about.projectId).filter((card) => card.taskId === about.taskId);
  const same = cards.find((card) => plain(card.prompt) === plain(about.prompt));
  if (same || about.hasReason) return same ?? null;
  const showsTheSame = (card: DecisionCard) =>
    about.options.every((option) => card.designOptions.some((shown) => hasSameName(shown, option))) ||
    about.options.some((option) => option.previewPath && card.designOptions.some((shown) => pictureFileOf(shown) === pictureFileOf(option)));
  const task = about.taskId ? db.getTask(about.taskId) : null;
  const isNextLook = about.taskId !== null && isLookOfScreens(about.prompt, task);
  return cards.find((card) => (card.status === "open" ? showsTheSame(card) : isNextLook && isLookOfScreens(card.prompt, task))) ?? null;
}

/** Another screen or part of the same task that he has still to choose, now or later. */
export function stillToChoose(db: ExecutiveCenterDb, card: DecisionCard): DecisionCard | null {
  if (!card.projectId || !card.taskId) return null;
  const others = designsOf(db, card.projectId).filter((other) => other.taskId === card.taskId && !isSameMatter(other, card));
  const waits = (other: DecisionCard) =>
    other.status === "open" ? other.blocking : isOnHold(db, other) && choosesLater(db, roundsOf(db, other));
  return others.find(waits) ?? null;
}

/** What an answered card says about the look. */
export function lookOn(db: ExecutiveCenterDb, card: DecisionCard, manual = card.manualAnswer): ProjectLook {
  const choice = choiceOn(card, manual);
  if (choice.option) return { card, by: "owner", ...choice, earlier: [] };
  const rounds = roundsOf(db, card);
  return { card, by: "words", ...choice, earlier: rounds.slice(rounds.findIndex((round) => round.id === card.id) + 1) };
}

const MAX_LOOKS = 3;

/** A look that he wants to choose later. It stays open, unless he has started or stopped its work himself without a choice. */
function lookForLater(db: ExecutiveCenterDb, card: DecisionCard): ProjectLook[] {
  const open: ProjectLook = { card, by: "open", option: null, words: card.manualAnswer, earlier: [] };
  const task = card.taskId ? db.getTask(card.taskId) : null;
  // No work rests for it, so it is over once he can no longer choose there.
  if (!task || task.stage === "review" || task.stage === "done") return Date.now() - card.answeredAt! < CHANGEABLE_FOR_MS ? [open] : [];
  if (isHeldByOwner(task)) return [];
  if (db.getTaskStartState(task.id).retry?.questionId) return [open];
  return [{ ...open, by: "team", option: optionOf(card, card.appliedChoice ?? card.recommendedChoices[0]), words: null }];
}

/** The looks of screens that hold in this project now, newest first. A later card about the same screen takes the place of the earlier. */
export function projectLooks(db: ExecutiveCenterDb, projectId: string): ProjectLook[] {
  const seen: DecisionCard[] = [];
  const looks: ProjectLook[] = [];
  for (const card of designsOf(db, projectId)) {
    if (!isLookOfScreens(card.prompt, card.taskId ? db.getTask(card.taskId) : null)) continue;
    if (card.status === "open" && !card.blocking && !card.appliedChoice) continue;
    if (seen.some((newer) => isSameMatter(newer, card))) continue;
    seen.push(card);
    if (isOnHold(db, card)) looks.push(...lookForLater(db, card));
    else if (card.status === "answered") looks.push(lookOn(db, card));
    else if (card.blocking) looks.push({ card, by: "open", option: null, words: null, earlier: [] });
    else looks.push({ card, by: "team", option: optionOf(card, card.appliedChoice), words: null, earlier: [] });
  }
  return looks.slice(0, MAX_LOOKS);
}

const pictureOf = ({ previewPath }: DesignOption): string =>
  previewPath ? (existsSync(previewPath) ? `Picture: ${previewPath}` : "Its picture is gone. Go by these words and by the screens that exist; do not ask him again.") : "";

/** What he said to a card, or that he said nothing. */
export const answerTo = (card: DecisionCard): string =>
  card.status === "answered"
    ? `answered: "${asHeMeant([...card.selectedChoices, card.manualAnswer].filter(Boolean).join(", "), card.pressed, false).slice(0, 300)}"`
    : "did not answer";

/** The look itself, without who chose it. His own words come as they are, with what he saw when he wrote them. */
export function describeLook({ card, option, words: own, earlier }: Pick<ProjectLook, "card" | "option" | "words" | "earlier">): string {
  return [
    option ? `"${option.title}": ${option.concept}` : "",
    option?.layout ? `Layout: ${option.layout}` : "",
    option?.palette.length ? `Colours: ${option.palette.join(", ")}` : "",
    option ? pictureOf(option) : "",
    own ? `In his own words: ${asHeMeant(own, card.pressed, false)}` : "",
    // Words like "the second, and buy the font" read as an order. Where he has refused the purchase, that goes with them.
    own ? pressedToo(card.pressed) : "",
    own
      ? [
          "His card showed, in this order:",
          ...inShownOrder(card.designOptions, card.recommendedChoices).map((shown, i) =>
            `${i + 1}. "${shown.title}"${card.recommendedChoices.includes(shown.title) ? " (recommended)" : ""}: ${shown.concept.slice(0, 200)} ${pictureOf(shown)}`.trim(),
          ),
        ].join("\n")
      : "",
    ...earlier.map(
      (round) => `Shown to him before, so not again: ${round.designOptions.map((shown) => `"${shown.title}"`).join(", ")}. Then he ${answerTo(round)}`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

const IF_HE_NAMES_ONE =
  'If he names one, also with a change ("the second, but lighter"), mixes two ("the first with the colours of the third") or leaves it to you (then it is the recommended one),';
const IF_HE_WANTS_OTHERS = "If he wants none of them, something else or another try,";
/** For screens of other tasks, which only follow. */
export const FOLLOW_HIS_WORDS = `${IF_HE_NAMES_ONE} follow that with his changes. ${IF_HE_WANTS_OTHERS} follow none of them: unless your task is to make new ones, build only what every look needs until he has chosen.`;
/** For the task that asked him. A later step may find that an earlier one has sent the new ones. */
export const buildAfterHisWords = (isLaterStep = false): string =>
  `${IF_HE_NAMES_ONE} build that with his changes. ${IF_HE_WANTS_OTHERS} build none of them, also not further, and do not ask him what he means. ${
    isLaterStep ? "If the handoff says that new ones were sent, send none again and build only what every option needs. Otherwise first make" : "First make"
  } new ones after his words, clearly different from all he has seen: ${PREVIEWS}`;
/** For the manager. `resting`: the tasks that he had put off for this question, without the one that asked it. */
export const planAfterHisWords = (look: ProjectLook, resting: readonly string[]): string =>
  [
    `${IF_HE_NAMES_ONE} that is built with his changes. ${IF_HE_WANTS_OTHERS} none of them is built: the task of this question makes new ones after his words, and nobody asks him what he means.`,
    "When the new previews are here, call hq_propose_design_options once more for the same task and with the same prompt, but with nothing he has seen.",
    look.card.appliedChoice ? `Until now the work followed "${look.card.appliedChoice}".` : "",
    resting.length > 0
      ? `Still put off for this look: ${resting.join(", ")}. If he names one of the options, start them now with hq_dispatch_task. Otherwise leave them: they wait for your next question by themselves, and start after ${DESIGN_WAITS_MS / 3_600_000} hours if none comes.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

/** For the agents of a task about screens. `told`: what the same message says already. */
export function formatLooks(looks: readonly ProjectLook[], job: ScreenJob | null, told = "", taskId?: string): string {
  const lines = looks.flatMap((look) => {
    if (look.by === "open") {
      return job === "repair" || job === "review"
        ? []
        : [
            `The owner is choosing (${look.card.prompt}) between: ${look.card.choices.join(", ")}. Until then build only what every option needs, and do not ask again.`,
          ];
    }
    const what = describeLook(look);
    if (!what || told.includes(what)) return [];
    if (look.by === "words") {
      const isAsker = taskId !== undefined && look.card.taskId === taskId;
      return [`The owner answered the question about the look himself (${look.card.prompt}).\n${what}${isAsker ? "" : `\n${FOLLOW_HIS_WORDS}`}`];
    }
    return [
      look.by === "owner"
        ? `The owner chose this (${look.card.prompt}). Every screen it is about follows it:\n${what}`
        : `The team chose this for now (${look.card.prompt}). The owner can still choose another, so never call it his choice:\n${what}`,
    ];
  });
  const order = lines.length > 1 ? ["The newest comes first, and it holds where two are about the same screen."] : [];
  return lines.length > 0 ? ["## The look of this project", ...order, ...lines].join("\n") : "";
}

// ---------------------------------------------------------------------------------------------------------
// What each step is told.

export type VisibleRole = "plan" | "build" | "verify";

export function roleOfStep(step: Pick<PipelineStep, "seatId" | "name" | "roleHint"> | null): VisibleRole {
  const named = step ? `${step.seatId ?? ""} ${step.name} ${step.roleHint}`.toLowerCase() : "";
  if (/(?:^|[^a-z])(?:qa|verif|review|audit|test)/.test(named)) return "verify";
  return /(?:^|[^a-z])(?:plan|architect)/.test(named) ? "plan" : "build";
}

const BRIEF =
  "who uses it, what they came to do, what they have to see first, the main action, how they see that it worked, what can go wrong and the way back";

const KIND_RULES: Record<ScreenKind, string> = {
  work: "Work screen: what needs attention or action now comes first. From a list to a detail and back, search, selection, scroll position and focus stay. Frequent actions get more room than secondary numbers.",
  public:
    "Public page: what is offered, what the visitor can do here, and one concrete example of the product. Only texts, numbers and quotes the project can prove. It is no dashboard.",
  form: "Form or settings: fields grouped by the steps the person understands, an error next to what caused it, input kept when something fails, and a clear difference between saved and not saved.",
};
const PHONE =
  "On a phone: the keyboard covers nothing, safe areas, the system's own way back, main actions in reach of the thumb. The layout follows the width of its container; it is no shrunken desktop.";

/** Files that nobody commits still get into the product when the task's folder is saved, unless Git ignores them. */
const PICTURE_FOLDER = "in a folder .previews of this checkout whose own .gitignore says *, so that they never become part of the product";
export const PREVIEWS =
  `2 to 4 quick previews of the real screen: the same task, the same made-up sample content and the same size, but different in what comes first or in how the task gets done, not only in colours. Save a real screenshot of each as png ${PICTURE_FOLDER}, and send them to the Project GM, who shows them to the owner (hq_message_agent, toSeatId seat_gm, with the taskId): absolute path, what it gains, what it costs, and which one you recommend and why. If screenshots are impossible here, send the reason instead. Never invent a picture or his answer.`;
export const TEAM_CHOOSES = " The owner leaves the look to the team in this project: your recommendation gets built, so nothing waits for him.";

const FOLLOW =
  "The reference is what the project has: its instructions, the neighbouring screens, its components and tokens, and its DESIGN.md if there is one. No new identity, no options to choose from, no new component where one fits.";
const REPAIR_RULE =
  "This is a limited repair. Find the cause and change only that. The look stays, and there is no design question to ask. Try it with the longest real content, in each language that the product has and with enlarged text, and look whether anything beside it moved.";
export const REVIEW_RULE =
  `This task is a review only. Change, format, commit and merge nothing, also where this step says to implement something. The result is a list of findings, the worst first: where, what the person there experiences, the cause as far as you know it, and the smallest repair. Pictures of it go ${PICTURE_FOLDER}. What you did not look at, you name as not checked.`;

/** Two cases in one sentence each, where the words fit both. */
export const MAYBE_REVIEW_RULE =
  "This task may be a review. Read its title, its text and its outcome: where they order nothing but to look and report, change nothing in the project, also where this step says to implement something, and hand in the findings, the worst first, with the smallest repair for each. Where they order or describe something to build or to change, that is the task, and the following holds; a title that only names a page means that the page is to be built.";
export const MAYBE_REPAIR_RULE =
  "This may be a repair. If something that is there does not work or looks wrong, find the cause and change only that: the look stays, and there is no design question to ask. If this is a screen or a part that is to be built, the following holds.";
const MAYBE_FILE_RULE =
  "This may be about the file of an app that is there: to build, sign or hand over its package. Then only that is the task, with no previews and no change to its screens. If the app itself is to be made, the following holds.";

export const MEASURES =
  "Where the project's design system sets nothing else: 8 inside a group, 24 between groups, 16 as padding and as the margin on phones, touch targets at least 48 high and 8 apart, in the platform's units; inner corners fit the outer ones. No cards in cards, no ornaments, no heading twice, no status sign without real data behind it. Digits on the screen are 0-9; stored data and ids stay as they are.";
const CHECKS =
  "Run the screen and use it: the main path, the error and the way back from it. Then loading, empty, offline, long text, enlarged text, keyboard only, contrast, reduced motion, both themes if it has them, narrow and wide, and Arabic right to left, English left to right and mixed lines as far as the product has them. Attach pictures of this run without personal data. What you did not run goes into caveats as \"not checked: ...\" and is never reported as passed.";
const LIMITS =
  "Without a skill go on with the project's components and local tests. Install nothing, switch on no hooks, and send no code, pictures or customer data to an outside service.";
const UBER_DESIGNER =
  "UberDesigner is connected: browse_library with general words, brand_kit for the project's identity, get_template only after you have checked that its licence allows this use. Its app_store is only for iPhone work.";

const MEDIA_RULE = [
  "## What people hear and see move",
  "If this step changes any of it, make something its users would show to a friend. Follow the project's own style. Sound, motion and effects belong where the product lives from them, such as in a game or for a success, and answer at once. They can be switched off, and reduced motion is respected.",
  "Then play the running result yourself and improve what is not good yet before you hand it in. Attach a short recording, and real pictures when it is something to look at. What you did not play is a caveat, not a pass.",
].join("\n");

/** For the plan of a goal that has screens: the look is settled in one place, and all other work goes on. */
export function formatScreenPlanRule(looks: readonly ProjectLook[]): string {
  return [
    looks.length > 0
      ? "- The look of this project is chosen already, or the task that asked the owner settles it. No other task settles a look or an identity."
      : "- If the project has no screen yet, exactly one task builds the main screen and settles the look with it. Every other task that builds a screen names it in dependsOnTitles; work without a screen does not wait for it. If it has screens, they are the look, and no task settles a new one.",
    `- The outcome of a task about a screen says in one or two sentences: ${BRIEF}. No tasks of their own for mood boards, style guides or polishing.`,
  ].join("\n");
}

function leadSkill(job: ScreenJob, kinds: readonly ScreenKind[], role: VisibleRole): string {
  if (role === "verify" || job === "review") return "ui-anti-slop, and break-ui for hard cases";
  if (job === "repair") return "impeccable";
  if (kinds.includes("public")) return "design-taste-frontend or frontend-design";
  if (job === "follow") return "impeccable";
  return kinds.includes("work") ? "ui-ux-pro-max, or interface-design for a work board" : "ui-ux-pro-max";
}

/**
 * What one step is told about work that people see or hear; empty for all other work. The planner settles
 * what the screen is for, the builder gets measures and checks, the verifier tries it again himself.
 */
export function formatVisibleWork(input: {
  work: VisibleWork;
  taskId?: string;
  role: VisibleRole;
  /** No step before this one could have made previews. */
  isFirstStep?: boolean;
  looks: readonly ProjectLook[];
  /** What this message says already, such as the choice the owner has just made. */
  told?: string;
  isTeamsChoice?: boolean;
  hasUberDesigner?: boolean;
}): string {
  const { work, role } = input;
  // A task that shall replace the look, or that he has answered in his own words, goes only by its own question.
  const own = input.looks.filter((look) => look.card.taskId === input.taskId);
  const hisWords = own.find((look) => look.by === "words");
  const looks = work.screen?.replacesLook || hisWords ? own : input.looks;
  const isReplaced = Boolean(work.screen?.replacesLook);
  const media = work.media && work.screen?.job !== "review" ? MEDIA_RULE : "";
  if (!work.screen) {
    return [work.media === "visual" ? formatLooks(looks, null, input.told, input.taskId) : "", media].filter(Boolean).join("\n\n");
  }
  const { kinds } = work.screen;
  const { job } = work.screen;
  const hasLook = looks.length > 0;
  const kindRules = kinds.map((kind) => KIND_RULES[kind]);
  const extra =
    role === "build" && job !== "review"
      ? " Beside it only for a gap: typeui-fundamentals for hierarchy, vercel-composition-patterns in React where repeated components call for it."
      : "";
  const skill = `If your session lists it, use one skill to lead: ${leadSkill(job, kinds, role)}.${extra} ${LIMITS}`;
  const previews = `${PREVIEWS}${input.isTeamsChoice ? TEAM_CHOOSES : ""}`;

  const lines: string[] = [
    work.screen.mayBeReview ? MAYBE_REVIEW_RULE : "",
    work.screen.mayBeRepair ? MAYBE_REPAIR_RULE : "",
    work.screen.mayBeFile ? MAYBE_FILE_RULE : "",
  ];
  if (job === "review") {
    lines.push(REVIEW_RULE, ...kindRules, role === "plan" ? "" : `${MEASURES}\n${CHECKS}`, role === "plan" ? "" : skill);
  } else if (job === "repair") {
    lines.push(REPAIR_RULE, role === "plan" ? "" : `Attach pictures from before and after without personal data. What you did not try goes into caveats as "not checked: ...".`);
  } else {
    if (role === "plan") {
      lines.push(
        `Settle first, and put it into the handoffPacket for the builder: ${BRIEF}. Take it from the goal, the project's files and what the owner has said; ask only for what nobody can find out. As acceptance criteria name the main path, the error, the way back and the sizes it is used in.`,
      );
    } else if (role === "build") {
      lines.push(`Work from the brief in the handoff. Where it is missing, settle first: ${BRIEF}.`);
    } else {
      lines.push(`Do not take the builder's word for it. Judge whether a person gets done what they came for: ${BRIEF}.`);
    }
    lines.push(...kindRules, PHONE);
    if (role === "verify") {
      lines.push(
        hisWords
          ? "Judge the look by his words: the option he names, with his changes, or the recommended one if he leaves it to you. If he wants none of them, none of them may be built."
          : "It has to fit the look of the project and the neighbouring screens. Ask for no new look.",
      );
    } else {
      if (hisWords) {
        // The message that brought his words says it already.
        lines.push(input.told?.includes(PREVIEWS) ? "" : `${buildAfterHisWords(!input.isFirstStep)}${input.isTeamsChoice ? TEAM_CHOOSES : ""}`);
      } else if (job === "new" && !hasLook) {
        lines.push(
          `${isReplaced ? "This asks for a new look on purpose. Tell the Project GM so, because it replaces the look that the project may have." : "This is new and has no look yet."} How it looks is chosen once, before it is built. ${
            input.isFirstStep ? "Make" : "If the handoff says that previews were sent, send none again and build only what every option needs. Otherwise make"
          } ${previews}`,
          isReplaced ? "" : "If the project turns out to have screens already, follow those instead and ask nothing.",
        );
      } else {
        lines.push(
          FOLLOW,
          !hasLook && input.isFirstStep ? `Only if the project has no screen at all yet, this one sets its look. Then first make ${previews}` : "",
          hasLook && role === "build" ? "Colours, type, spacing and components of the look that the project does not have yet go into its own tokens and components once, not into each screen." : "",
        );
      }
    }
    if (role !== "plan") lines.push(MEASURES, CHECKS, skill);
    if (input.hasUberDesigner && role !== "verify") lines.push(UBER_DESIGNER);
  }
  return [
    formatLooks(looks, job, input.told, input.taskId),
    ["## What people see and use", ...lines.filter(Boolean)].join("\n"),
    media,
  ]
    .filter(Boolean)
    .join("\n\n");
}
