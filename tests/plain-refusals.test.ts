import { describe, expect, it } from "vitest";
import { agreedTo, buildOwnerCardLayout, buildQuestionLayout, EMPTY_ANSWER_DRAFT, pickOption, resolveOwnerAnswer, writtenAnswer } from "../src/app/owner-answer";
import { ownerGateOf, type OwnerQueueItem } from "../src/shared/owner-queue";
import type { DecisionCard, EscalationItem } from "../src/shared/ui-model";

type Asked = { prompt: string; ownerGate?: "live_public_release" | "financial_spend"; choices?: string[]; stopsWork?: string[] };
const PUBLISH: Asked = { prompt: "هل ننشر تحديث «مريديان» للاعبين الآن؟", ownerGate: "live_public_release" };
const PAY: Asked = { prompt: "هل نشترك في خدمة الصوت بـ 22 دولارًا في الشهر؟", ownerGate: "financial_spend" };

const question = ({ prompt, ownerGate, choices = [], stopsWork }: Asked) =>
  ({
    kind: "decision",
    card: { id: "d", prompt, choices, stopsWork, ownerGate, category: "direction", recommendedChoices: [], recommendation: "", designOptions: [], selectionMode: "single", allowManual: true },
  }) as unknown as OwnerQueueItem & { kind: "decision"; card: DecisionCard };
const obstacle = ({ prompt, ownerGate, choices = [], stopsWork }: Asked) =>
  ({
    kind: "escalation",
    esc: { id: "e", plainSummary: prompt, obstacleSummary: prompt, whyHumanNeeded: "", recommendedAction: "", choices, stopsWork, ownerGate, researchSolutions: [], attempts: [] },
  }) as unknown as OwnerQueueItem & { kind: "escalation"; esc: EscalationItem };

const asksAgain = (item: OwnerQueueItem, answer: Parameters<typeof agreedTo>[0]) => agreedTo(answer).some((text) => ownerGateOf(item, text) !== "none");
/** He types it in the box of the card. */
const typed = (about: Asked, words: string) => {
  const item = question(about);
  return asksAgain(item, writtenAnswer(buildQuestionLayout(item.card, "ar"), words, words, {}));
};
/** It stands on the card as an option, of a question or of an obstacle, and nobody has marked it. */
const pressed = (about: Asked, option: string) => {
  const asked = { ...about, choices: [option, "شيء آخر تماماً"] };
  const [first, second] = [question(asked), obstacle(asked)];
  const answers = [buildQuestionLayout(first.card, "ar"), buildOwnerCardLayout(second.esc, "", "ar")].map(
    (layout) => resolveOwnerAnswer(layout, pickOption(layout, EMPTY_ANSWER_DRAFT, layout.options.find((o) => o.value === option)!.id)).answer!,
  );
  return [asksAgain(first, answers[0]!), asksAgain(second, answers[1]!)];
};

/** Each of these went out with one press although it agrees. */
const AGREES: [Asked, string[]][] = [
  [
    PUBLISH,
    [
      "لا تنشر على iOS انشر على Google Play", "بدون نشر الكود أطلق التطبيق", "دون شراء إعلانات نطلق اللعبة اليوم", "لا تنشره للجميع انشره لنصف اللاعبين",
      "انتظر ساعتين بعدها انشر", "انتظر حتى ينجح الفحص فانشر", "لا تكمل الفحص انشر الآن", "أرفض التأجيل", "أرفض الانتظار", "أوقف التأجيل",
      "Don't publish on iOS publish on Google Play", "Without buying ads launch the game", "Reject the delay", "Wait no longer", "Hold nothing back",
      "No approval needed", "Wait for the tests to pass so it goes live tonight",
    ],
  ],
  [
    PAY,
    [
      "لا تدفع السنوي ادفع الشهري", "اترك الخطة الحالية وخذ السنوية", "لا تشترِ الخطة الكبيرة اشترِ الصغيرة", "لا تجدد الشهري جدد السنوي", "لا تكمل بالمجاني اشترك",
      "Leave the free plan for the paid one", "Don't pay yearly pay monthly", "Keep the current plan for $22 a month",
    ],
  ],
];
/** The same mistake, in sentences that were written down before the rule was. */
const AGREES_TOO: [Asked, string[]][] = [
  [
    PUBLISH,
    [
      "لا تنتظر المراجع خلاص نزلها المتجر", "مو الآن بكرة الصبح انشروها", "لا داعي للتأجيل", "ليس الآن بل الليلة", "أوقفوا الانتظار وانشروا", "ألغِ التأجيل",
      "لا تنشر قبل ما تصلح الخطأ وبعدين على طول نزلها", "don't wait for me just ship it", "no more delays", "not now tonight at 9", "stop waiting",
      "later today is fine go ahead", "never mind the tests release it", "cancel the delay",
    ],
  ],
  [
    PAY,
    [
      "لا تجدد الاشتراك القديم خذ الجديد بـ 30 دولار", "لا تدفع أكثر من 20 دولار", "لاحقا ادفع الباقي والآن ادفع النصف", "don't pay more than 20 dollars",
      "no problem pay it", "hold off on the ads but buy the domain",
    ],
  ],
];
/** "أجل" is written like "postpone" and means "yes", "no publish it" is "no, publish it", and "as it is" can be what he pays for. */
const READS_BOTH_WAYS: [Asked, string[]][] = [
  [PUBLISH, ["أجل", "أجل الآن", "أجل نعم", "أجل انشرها", "لا انشرها", "لا نفذ", "خلها الحين", "no publish it", "no release it now", "not at all", "nothing", "no wait", "wait yes"]],
  [PAY, ["لا ادفع", "no pay it", "leave the free plan", "بدون دفع", "without payment", "أبقِ الاشتراك الحالي", "ابقِ الخدمة كما هي", "Leave the service as it is", "Keep the current subscription", "Reject the monthly one for the yearly one"]],
];

const REFUSES: [Asked, string[]][] = [
  [
    PUBLISH,
    [
      "لا", "لا تنشر الآن", "أجّل النشر إلى الغد", "إرجاء النشر", "ليس الآن", "أوقف النشر", "إلغاء", "لا أوافق", "انتظر حتى الغد",
      "Not now", "Don't publish", "Keep it private", "Postpone the launch", "Reject", "Leave it",
    ],
  ],
  [PAY, ["لا تدفع شيئاً", "ابقِ على الخطة المجانية", "لا أريد الاشتراك", "No payment", "Stay on the free plan", "Do not buy anything"]],
];
/** What the team writes so is clear. Typed, it holds more than a plain "no" and is asked about. */
const REFUSES_AT_LENGTH: [Asked, string[]][] = [
  [PUBLISH, ["لا تنشر، وتابع باقي العمل", "Wait, and go on with the rest"]],
  [PAY, ["انتظر تجدد الحصة المجانية", "Wait until the free quota renews"]],
];
/** As he types on a phone: no marks, no commas, no apostrophe. */
const REFUSES_ON_A_PHONE: [Asked, string[]][] = [
  [
    PUBLISH,
    [
      "لا مو الآن", "لا شكرا", "خلها بعدين", "أجلها لبكرة", "أجل النشر", "لا تنشرها الآن", "لا أوافق", "ما أوافق", "مو موافق", "ما ابغى", "لاتنشر", "لاحقا", "بعدين", "انتظر", "اجلوها", "رجاء لا تنشروها اليوم",
      "no thanks", "don't publish it yet", "please wait", "leave it for now", "no, later", "dont publish it", "not now please", "postpone it", "wait", "later",
    ],
  ],
  [PAY, ["لا تشتري", "لا تدفع", "لا تجدد", "dont pay", "don't buy it", "no don't", "never"]],
];

const list = (...groups: [Asked, string[]][][]) => groups.flat().flatMap(([about, texts]) => texts.map((text) => [text, about] as const));

describe("the second look at his 5 matters", () => {
  it.each(list(AGREES, AGREES_TOO, READS_BOTH_WAYS))("asks about “%s”, typed or as an option", (text, about) => {
    expect(typed(about, text)).toBe(true);
    // The question itself names the matter as well, when nobody has stored it.
    expect(typed({ prompt: about.prompt }, text)).toBe(true);
    expect(pressed(about, text)).toEqual([true, true]);
  });

  it.each(list(REFUSES, REFUSES_ON_A_PHONE))("a plain no or not now goes out with one press: “%s”", (text, about) => {
    expect(typed(about, text)).toBe(false);
  });

  it.each(list(REFUSES, REFUSES_AT_LENGTH))("an option that refuses goes out with one press: “%s”", (text, about) => {
    expect(pressed(about, text)).toEqual([false, false]);
  });

  it.each(list(REFUSES_AT_LENGTH))("typed, more than a plain no is asked about: “%s”", (text, about) => {
    expect(typed(about, text)).toBe(true);
  });
});
