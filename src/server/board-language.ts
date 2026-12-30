import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { redactError } from "./redaction";

export type Say = (ar: string, en: string) => string;

/** Picks each text in the language the owner uses on the board. */
export function sayInBoardLanguage(db: ExecutiveCenterDb): Say {
  const arabic = db.getLocale() === "ar";
  return (ar, en) => (arabic ? ar : en);
}

/** Its message is a sentence for the owner, in his language. */
export class OwnerError extends Error {}

export const folderNotUsable = (say: Say) =>
  new OwnerError(
    say(
      "اختر مجلداً خاصاً بالمشروع واكتب مساره كاملاً، مثل C:\\work\\my-project. لا تصلح مجلدات النظام ولا المجلدات الرئيسية.",
      "Choose a folder of the project's own and write its full path, like C:\\work\\my-project. System folders and main folders do not work.",
    ),
  );

export const folderNotWritable = (say: Say) =>
  new OwnerError(
    say("لا يمكن حفظ شيء في هذا المجلد. اختر مجلداً آخر.", "Nothing can be saved in this folder. Choose another one."),
  );

export const noComputerConnected = (say: Say) =>
  new OwnerError(say("لا يوجد كمبيوتر متصل بـ Cloudroom.", "No computer is connected to Cloudroom."));

/** Why work rests that the manager put off without a word of his own. */
export const putOffByManager = (say: Say) =>
  say("وضعه المدير جانباً حتى يأتي ما ينتظره.", "The manager put it off until what it waits for is there.");

/** What the diary says of a piece of work in more than one place. */
export const workNews = (say: Say, title: string) => ({
  waitsForApproval: say(`اكتمل العمل وينتظر اعتمادك: ${title}`, `The work is finished and waits for your approval: ${title}`),
  approvedByTeam: say(`فحص الفريق هذا العمل واعتمده: ${title}`, `The team checked this work and approved it: ${title}`),
  putOff: say(
    `وضع المدير هذا العمل جانباً حتى يأتي ما ينتظره: ${title}`,
    `The manager put this work off until what it waits for is there: ${title}`,
  ),
});

/** The problem of a piece of work that stands still while nothing says why. */
export const stoodStill = (say: Say, title: string) =>
  say(`توقف هذا العمل دون سبب معروف: ${title}`, `This work stopped, and nothing says why: ${title}`);

/** Whether a stored problem is only that one, in either language or in the words of an earlier version. */
export const isStoodStill = (problem: string, title: string) =>
  [stoodStill((ar) => ar, title), stoodStill((_, en) => en, title), `Blocked task needs recovery: ${title}`].includes(problem);

/** The SDK stopped waiting. Cloudroom may still finish the request. */
export const isUnanswered = (err: unknown): boolean => err instanceof Error && err.name === "RoomRequestTimeoutError";

/**
 * Runs a request of a project dialog. The log keeps what went wrong; the owner gets `text`, or
 * `unanswered` when the SDK stopped waiting, because Cloudroom may still finish such a request.
 */
export async function orSay<T>(
  room: RoomPluginApi,
  say: Say,
  text: string | ((err: unknown) => string),
  request: () => Promise<T>,
  unanswered = say(
    "لم يرد Cloudroom بعد، وقد يُكمل الطلب وحده. انتظر دقيقة وانظر إلى مشاريعك قبل أن تعيد المحاولة.",
    "Cloudroom has not answered yet and may still finish this by itself. Wait a minute and look at your projects before you try again.",
  ),
): Promise<T> {
  try {
    return await request();
  } catch (err) {
    room.log.warn(`A request of a project dialog failed: ${redactError(err)}`);
    if (isUnanswered(err)) throw new OwnerError(unanswered);
    throw new OwnerError(typeof text === "string" ? text : text(err));
  }
}
