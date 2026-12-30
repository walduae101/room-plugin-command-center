import type { FileErrorCode } from "../shared/file-errors";
import { arabic } from "../shared/arabic";

/**
 * What the owner reads when something fails: plain words in his language.
 * The raw error text (English, codes, stack traces) never reaches the screen.
 */
export type OwnerText = { ar: string; en: string };

const FILE_ERRORS: Record<FileErrorCode, OwnerText> = {
  FILE_PATH_INVALID: {
    ar: arabic`هذا المسار لا يشير إلى ملف أو مجلد على الكمبيوتر.`,
    en: "This path does not lead to a file or folder on your computer.",
  },
  FILE_OUTSIDE_PROJECTS: {
    ar: arabic`هذا الملف أو المجلد خارج مجلدات مشاريعك، لذلك لم يُفتح.`,
    en: "This file or folder is outside your project folders, so it was not opened.",
  },
  FILE_PROTECTED: {
    ar: arabic`قد يحتوي هذا الملف على كلمات مرور أو مفاتيح سرية، لذلك لم يُفتح.`,
    en: "This file may hold passwords or secret keys, so it was not opened.",
  },
  FILE_NOT_FOUND: {
    ar: arabic`الملف أو المجلد غير موجود على الكمبيوتر. ربما حُذف أو نُقل.`,
    en: "The file or folder is not on your computer. It may have been deleted or moved.",
  },
  FILE_TYPE_NOT_SHOWN: {
    ar: arabic`لا يمكن عرض هذا النوع من الملفات هنا. أظهره في مجلده وافتحه من هناك.`,
    en: "This kind of file cannot be shown here. Show it in its folder and open it from there.",
  },
  FILE_UNREADABLE: {
    ar: arabic`تعذّرت قراءة الملف. ربما يستخدمه برنامج آخر الآن.`,
    en: "The file could not be read. Another program may be using it.",
  },
  LINK_NOT_A_WEB_PAGE: {
    ar: arabic`هذا الرابط لا يقود إلى صفحة ويب.`,
    en: "This link does not lead to a web page.",
  },
  LINK_TARGET_UNKNOWN: {
    ar: arabic`لا تذكر الرسالة إلى أين يقود هذا الرابط.`,
    en: "The message does not say where this link leads.",
  },
};

/** The server writes these itself, in the language of the board, because trying again would be wrong. */
const SERVER_SENTENCES: OwnerText[] = [
  {
    ar: arabic`لم يعد هذا الحل بين الحلول المقترحة، فلم يُنفَّذ. انظر الحلول الجديدة واختر منها.`,
    en: "This solution is no longer among the suggested ones, so nothing was done. See the new ones and choose again.",
  },
  {
    ar: arabic`انتهت ميزانية اليوم لهذا المشروع، فلا يبدأ فيه أحد. استأنفه أو انتظر الغد.`,
    en: "Today's budget of this project is used up, so nobody starts there. Resume it, or wait until tomorrow.",
  },
  {
    ar: arabic`هذا المشروع متوقف، فلا يبدأ فيه أحد حتى تستأنفه.`,
    en: "This project is stopped. Nobody starts there until you resume it.",
  },
  {
    ar: arabic`لم يُحفظ شيء، لأن أحد أوامر الفحص يحتوي على كلمة مرور أو مفتاح. تظهر هذه الأوامر على اللوحة ويقرؤها الوكلاء. ضع المفتاح في ملف أو متغير بيئة واكتب الأمر من دونه.`,
    en: "Nothing was saved, because one of the check commands contains a password or a key. The board shows these commands and agents read them. Put the key in a file or an environment variable and write the command without it.",
  },
  {
    ar: arabic`توقف التخطيط لأن المشروع أُوقف أو أُخفي أو حُذف.`,
    en: "Planning stopped because the project was paused, hidden or deleted.",
  },
  {
    ar: arabic`لم يصل التسليم إلى الوكيل. البطاقة ما زالت مفتوحة وملاحظتك محفوظة، فجرّب مرة أخرى.`,
    en: "The hand-back did not reach the agent. The card is still open and your note is saved. Try again.",
  },
  {
    ar: arabic`لم يُجب Cloudroom عن قائمة المشاريع، فبقيت كما هي. حاول بعد قليل.`,
    en: "Cloudroom did not answer with its project list, so nothing was changed. Try again in a moment.",
  },
  {
    ar: arabic`لم يحفظ Cloudroom التغيير. حاول مرة أخرى.`,
    en: "Cloudroom did not save the change. Try again.",
  },
  {
    ar: arabic`هذا المشروع لم يعد موجوداً.`,
    en: "This project no longer exists.",
  },
  {
    ar: arabic`حُذف هذا المشروع من Cloudroom.`,
    en: "This project was deleted in Cloudroom.",
  },
];

/** The same with the name of a manager in it: his message may have arrived, so it must not go out twice. */
const NOT_CONFIRMED = /(?:لم يتأكد وصول رسالتك إلى|We could not confirm that) .+/;

const DAMAGED_PICTURE: OwnerText = {
  ar: arabic`هذه الصورة تالفة أو تحتوي على أوامر برمجية، لذلك لم تُضف.`,
  en: "This picture is damaged or contains program code, so it was not added.",
};

const LINK_NOT_COMPLETE: OwnerText = {
  ar: arabic`اكتب رابطاً كاملاً يبدأ بـ https://`,
  en: "Enter a full link that starts with https://",
};

/** Failures with a reason that the owner can act on, by their code or by the words of the server. */
const KNOWN: Record<string, OwnerText> = {
  ...FILE_ERRORS,
  ...Object.fromEntries(SERVER_SENTENCES.flatMap((text) => [[text.ar, text], [text.en, text]])),
  CUT_OFF: {
    ar: arabic`توقف ذلك في منتصفه لأن البرنامج أُعيد تشغيله. حاول مرة أخرى وسيكتمل.`,
    en: "This stopped half-way because the program was restarted. Try again and it will be completed.",
  },
  QUESTION_CHANGED: {
    ar: arabic`تغيّر سؤال قبل وصول إجابتك، فلم تُحفظ إجابته. أجب عن صيغته الجديدة.`,
    en: "A question changed before your answer arrived, so that answer was not saved. Please answer the new version.",
  },
  EVIDENCE_REQUIRED: {
    ar: arabic`لا يوجد دليل على إنجاز هذه المهمة بعد. اكتب ملاحظة اعتماد في تفاصيلها، أو اطلب من الفريق إرفاق دليل.`,
    en: "There is no proof of this work yet. Write an approval note in its details, or ask the team to attach proof.",
  },
  TASK_FINISHED: {
    ar: arabic`هذه المهمة انتهت، فلا يوجد وكيل تتسلّم منه.`,
    en: "This task is finished, so there is no agent to take over from.",
  },
  MODEL_LISTS_NOT_READ: {
    ar: arabic`لم تصل قوائم النماذج من المزوّدين بعد، فلم يتغير شيء. حاول بعد قليل.`,
    en: "The providers have not sent their lists of models yet, so nothing was changed. Try again in a moment.",
  },
  "Dependency cycle detected": {
    ar: arabic`لم يُحفظ: ستنتظر هذه المهام بعضها بعضًا، فلا تبدأ أي منها.`,
    en: "Not saved: these tasks would wait for each other, so none of them could start.",
  },
  NIGHT_ALREADY_ON: {
    ar: arabic`الوضع الليلي يعمل بالفعل.`,
    en: "Overnight mode is already on.",
  },
  NIGHT_WITHOUT_PROJECTS: {
    ar: arabic`لن يعمل أي مشروع الليلة بهذا الاختيار، لذلك لم يبدأ الوضع الليلي.`,
    en: "With this choice no project would work tonight, so overnight mode was not started.",
  },
  SEAT_HAS_ACTIVE_TASKS: {
    ar: arabic`لا يمكن إخراج هذا الوكيل من الفريق الآن لأن لديه عملاً لم يكتمل.`,
    en: "This agent cannot leave the team now because it still has unfinished work.",
  },
  PROJECT_SEAT_CAP_REACHED: {
    ar: arabic`وصل هذا المشروع إلى أكبر عدد من الوكلاء. أخرج وكيلاً آخر من الفريق أولاً.`,
    en: "This project has as many agents as it can hold. Take another one off the team first.",
  },
  "no healthy provider among": {
    ar: arabic`لا يوجد الآن نموذج متاح من النماذج التي تسمح بها. انتظر حتى يعود أحدها، أو اسمح بنموذج آخر في الإعدادات.`,
    en: "None of the models you allow can work right now. Wait until one is back, or allow another one in Settings.",
  },
  "No Cloudroom project available to host": {
    ar: arabic`لا يوجد مشروع بعد. أضف مشروعاً أولاً ثم حاول مرة أخرى.`,
    en: "There is no project yet. Add a project first, then try again.",
  },
  "Sites & files plugin must be activated": {
    ar: arabic`فعّل إضافة Sites & files أولاً ثم انشر الموقع.`,
    en: "Turn on Sites & files first, then publish the site.",
  },
  "Human-owned tasks cannot be dispatched": {
    ar: arabic`هذه المهمة بيدك أنت. حوّلها إلى وكيل حتى يبدأ العمل عليها.`,
    en: "This task is yours. Hand it off to an agent so that work on it can start.",
  },
  "no active worker thread to steer": {
    ar: arabic`لا يعمل أحد على هذه المهمة الآن. شغّلها ثم أرسل التوجيه.`,
    en: "Nobody is working on this task right now. Start it, then send your guidance.",
  },
  "Blocked or unsafe file type": {
    ar: arabic`لا يُقبل هذا النوع من الملفات لأسباب أمنية.`,
    en: "This kind of file is not accepted for safety reasons.",
  },
  "must be between 1 byte and 15 MiB": {
    ar: arabic`لا يُقبل ملف فارغ أو ملف أكبر من 15 ميغابايت.`,
    en: "An empty file or a file larger than 15 MB is not accepted.",
  },
  "SVG contains disallowed active content": DAMAGED_PICTURE,
  "bytes do not match declared image MIME type": DAMAGED_PICTURE,
  "valid http:// or https:// URL": LINK_NOT_COMPLETE,
  "Only http:// and https:// links": LINK_NOT_COMPLETE,
  "Project reference limit reached": {
    ar: arabic`وصل هذا المشروع إلى أكبر عدد من المراجع. احذف مرجعاً ثم أضف الجديد.`,
    en: "This project has as many references as it can hold. Delete one, then add the new one.",
  },
  "Project reference storage limit reached": {
    ar: arabic`امتلأت مساحة مراجع هذا المشروع (100 ميغابايت). احذف مرجعاً كبيراً ثم أضف الجديد.`,
    en: "The space for references of this project is full (100 MB). Delete a large one, then add the new one.",
  },
};

const GONE = /\b(task|subtask|project|decision|escalation|seat|queue item|takeover session) not found\b/i;

const NO_LONGER_THERE: OwnerText = {
  ar: arabic`لم يعد هذا موجوداً. ربما حُذف أو تغيّر من نافذة أخرى.`,
  en: "This is no longer there. It may have been deleted or changed in another window.",
};

const NOT_ACCEPTED: OwnerText = {
  ar: arabic`لم تُقبل هذه البيانات. اختصر النصوص الطويلة ثم حاول مرة أخرى.`,
  en: "These entries were not accepted. Shorten long texts, then try again.",
};

/** The work may be done although the answer is lost, so the owner looks at the board first. */
const NO_ANSWER: OwnerText = {
  ar: arabic`لم يصل رد من Cloudroom. تأكد من الاتصال وانظر إلى اللوحة، ثم حاول مرة أخرى.`,
  en: "Cloudroom did not answer. Check the connection and the board, then try again.",
};

export const NOT_DONE: OwnerText = {
  ar: arabic`لم ينجح ذلك. حاول مرة أخرى.`,
  en: "This did not work. Please try again.",
};

export const NOT_SAVED: OwnerText = {
  ar: arabic`تعذّر الحفظ. حاول مرة أخرى.`,
  en: "Could not save. Please try again.",
};

export const NOT_DELETED: OwnerText = {
  ar: arabic`تعذّر الحذف. حاول مرة أخرى.`,
  en: "Could not delete it. Please try again.",
};

export const NOT_SENT: OwnerText = {
  ar: arabic`تعذّر الإرسال. حاول مرة أخرى.`,
  en: "Could not send it. Please try again.",
};

export const ORDER_NOT_SAVED: OwnerText = {
  ar: arabic`تعذّر حفظ الترتيب. حاول مرة أخرى.`,
  en: "The order could not be saved. Try again.",
};

export const NOT_APPROVED: OwnerText = {
  ar: arabic`تعذّر اعتماد المهمة. حاول مرة أخرى.`,
  en: "Could not approve the task. Please try again.",
};

export const NOT_TAKEN_OVER: OwnerText = {
  ar: arabic`تعذّر تسليمك الجلسة الآن. جرّب مرة أخرى.`,
  en: "The session could not be handed to you. Try again.",
};

export const NOT_STARTED: OwnerText = {
  ar: arabic`تعذّر تشغيل المهمة. حاول مرة أخرى.`,
  en: "Could not start the task. Please try again.",
};

export const NOT_STOPPED: OwnerText = {
  ar: arabic`تعذّر الإيقاف. حاول مرة أخرى.`,
  en: "Could not stop it. Please try again.",
};

export const NOT_HANDED_OFF: OwnerText = {
  ar: arabic`تعذّر التحويل إلى الوكيل. حاول مرة أخرى.`,
  en: "Could not hand it off to an agent. Please try again.",
};

export const CHAT_NOT_OPENED: OwnerText = {
  ar: arabic`تعذّر فتح محادثة الوكيل. حاول مرة أخرى.`,
  en: "Could not open the agent's chat. Please try again.",
};

export const MANAGER_NOT_STARTED: OwnerText = {
  ar: arabic`تعذّر تشغيل المدير. حاول مرة أخرى.`,
  en: "Could not start the manager. Please try again.",
};

export const FILE_NOT_OPENED: OwnerText = {
  ar: arabic`تعذّر فتح الملف.`,
  en: "Could not open the file.",
};

export const FOLDER_NOT_OPENED: OwnerText = {
  ar: arabic`تعذّر فتح المجلد.`,
  en: "Could not open the folder.",
};

export const LINK_NOT_OPENED: OwnerText = {
  ar: arabic`تعذّر فتح الرابط.`,
  en: "Could not open the link.",
};

export const UNDO_FAILED: OwnerText = {
  ar: arabic`تعذّر التراجع الآن.`,
  en: "Could not undo right now.",
};

/** What the server or the connection says about a failure; undefined when the reason is not a known one. */
function knownReason(err: unknown): OwnerText | undefined {
  const raw = err instanceof Error ? err.message : String(err);
  const known = Object.keys(KNOWN).find((code) => raw.includes(code));
  if (known) return KNOWN[known];
  const [notConfirmed] = NOT_CONFIRMED.exec(raw) ?? [];
  if (notConfirmed) return { ar: notConfirmed, en: notConfirmed };
  if (GONE.test(raw)) return NO_LONGER_THERE;
  const code = err instanceof Error && "code" in err ? err.code : undefined;
  if (code === "invalid_input") return NOT_ACCEPTED;
  const unreadable = code === "invalid_output" || code === "non_json_result";
  // A lost connection reaches us as the browser's own error, a broken answer without a message as "(HTTP 502)".
  if (unreadable || err instanceof TypeError || /\(HTTP \d+\)$|\btimed out\b/.test(raw)) return NO_ANSWER;
  return undefined;
}

/** Nobody knows whether it was done: only the answer may have been lost. */
export const isAnswerLost = (err: unknown): boolean => knownReason(err) === NO_ANSWER;

/** Around projects the server answers in the owner's words. Without its answer nobody knows what happened. */
export function projectErrorText(err: unknown, ar: boolean): string {
  const code = err instanceof Error && "code" in err ? err.code : null;
  if (code === "handler_error") return (err as Error).message.slice(0, 300);
  if (code) {
    return ar
      ? arabic`لم تُقبل هذه البيانات. اختصر النصوص الطويلة ثم حاول مرة أخرى.`
      : "These entries were not accepted. Shorten long texts and try again.";
  }
  return ar
    ? arabic`لم يصل رد من Cloudroom. تأكد من الاتصال ثم حاول مرة أخرى.`
    : "No answer from Cloudroom. Check the connection and try again.";
}

/** The explanation of a known failure, otherwise the given sentence about what did not happen. */
export function ownerErrorText(err: unknown, otherwise: OwnerText, ar: boolean): string {
  const text = knownReason(err) ?? otherwise;
  return ar ? text.ar : text.en;
}

/** Why something he pressed was not carried out: a code of the server, or a sentence it wrote for him. */
export function heldErrorText(error: string | null, ar: boolean): string {
  if (error && !/^[A-Z_]+$/.test(error)) return error;
  return ownerErrorText(new Error(error ?? ""), NOT_DONE, ar);
}
