import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { countOf, worksText } from "../shared/count-of";
import { cutAtWord } from "../shared/cut-text";
import { delayText, whatDelays, type Delay } from "../shared/finish";
import { isolated } from "../shared/isolated";
import { localDayKey } from "../shared/local-day";
import type { BoardSnapshot } from "../shared/model";
import type { OwnerQueue } from "../shared/owner-queue";
import { upToHim } from "../shared/rests-for-him";
import { taskName, type ProjectProfile } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { queueOf } from "./live-board";
import { holdPhoneAlert } from "./phone-push";
import { sendScreenNotice } from "./screen-notice";

const HOUR = 60 * 60_000;
/** Without quiet hours nobody has said when his day begins. */
const MORNING = 8;
const TOLD_KEY = "day_message_told";
/** One line of three on his phone. */
const LINE_MAX = 84;

const mattersText = (n: number, ar: boolean): string =>
  countOf(n, ar, { one: "أمر واحد", two: "أمران", few: "أمور", many: "أمراً", hundred: "أمر", en: ["matter", "matters"] });

/** What has held up one of his projects for the longest, in one line. Null when nothing is late. */
export function lateLine(db: ExecutiveCenterDb, now: number, snap: BoardSnapshot = db.getSnapshot(), queue: OwnerQueue = queueOf(db, now)): string | null {
  const ar = snap.locale === "ar";
  const his = upToHim(snap, queue);
  const [first] = snap.projects
    .filter((p) => !p.hidden)
    .flatMap((project): Array<{ project: ProjectProfile; delay: Delay }> => {
      const delay = whatDelays(snap, project, his, now);
      return delay ? [{ project, delay }] : [];
    })
    .sort((a, b) => b.delay.waiting.length - a.delay.waiting.length || a.delay.openSince - b.delay.openSince);
  if (!first) return null;
  const { project, delay } = first;
  const lead = ar ? `تأخر في ${isolated(project.name)}: ` : `Late in ${isolated(project.name)}: `;
  const said = (one: Delay) => `${lead}${delayText(one, now, ar)}.`;
  if (said(delay).length <= LINE_MAX) return said(delay);
  const name = taskName(delay.task);
  const alone = { ...delay, waiting: [] };
  const room = LINE_MAX - (said(alone).length - name.length);
  return said({ ...alone, task: { ...delay.task, ownerTitle: cutAtWord(name, Math.max(16, room)) } });
}

/**
 * What he reads once a day: what was finished, what is late, and what needs him. Null when only the last one is left
 * to say: each of those matters has rung by itself.
 */
export function dayMessage(db: ExecutiveCenterDb, now = Date.now()): { title: string; text: string } | null {
  const snap = db.getSnapshot();
  const say = sayInBoardLanguage(db);
  const queue = queueOf(db, now);
  const done = snap.projects
    .filter((p) => !p.hidden)
    .map(({ projectId, name }) => ({
      name: isolated(name),
      count: snap.tasks.filter((t) => t.projectId === projectId && t.stage === "done" && now - (t.finishedAt ?? 0) < 24 * HOUR).length,
    }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count);
  const total = done.reduce((sum, { count }) => sum + count, 0);
  const late = lateLine(db, now, snap, queue);
  const his = queue.waiting.length;
  if (total === 0 && !late) return null;
  const where = done.slice(0, 3).map(({ name, count }) => (done.length > 1 ? `${name} ${count}` : name));
  return {
    title: say("يوم فريقك في 3 أسطر", "Your team's day in 3 lines"),
    text: [
      total > 0
        ? say(`أُنجز: ${worksText(total, true)} (${where.join("، ")}).`, `Finished: ${worksText(total, false)} (${where.join(", ")}).`)
        : say("أُنجز: لا شيء منذ أمس.", "Finished: nothing since yesterday."),
      late ?? say("تأخر: لا شيء.", "Late: nothing."),
      his > 0 ? say(`يحتاجك: ${mattersText(his, true)}.`, `Needs you: ${mattersText(his, false)}.`) : say("يحتاجك: لا شيء.", "Needs you: nothing."),
    ].join("\n"),
  };
}

/**
 * Sends that message once a day, when his quiet hours are over. After a night its report has said the same. It comes
 * also when the computer was switched on later in the day, but not in the evening.
 */
export function sendDayMessage(room: RoomPluginApi, db: ExecutiveCenterDb, now = Date.now()): boolean {
  const today = localDayKey(now);
  if (db.getMeta(TOLD_KEY) === today) return false;
  const { quietHoursEnabled, quietEndHour, onMorningHandover } = db.getPhonePushSettings();
  const from = quietHoursEnabled ? (quietEndHour ?? 7) : MORNING;
  const hour = new Date(now).getHours();
  if (hour < from || hour >= Math.max(from + 1, 18)) return false;
  const night = db.getOvernightMission();
  if (night?.active) return false;
  db.setMeta(TOLD_KEY, today);
  if (onMorningHandover === false || (night?.endedAt && now - night.endedAt < 12 * HOUR)) return false;
  const message = dayMessage(db, now);
  if (!message) return false;
  const { title, text } = message;
  db.logActivity({ projectId: null, taskId: null, actorSeatId: null, kind: "day_message", summary: `${title}. ${text.replaceAll("\n", " ")}` });
  sendScreenNotice(room, { key: null, kind: "milestone", projectId: null, projectName: "", taskId: null, title, reason: text, opens: "home", createdAt: now });
  // An alert opens a chat. Without the owner's own, that is the one with the manager of a project.
  const threadId = db.getGmThreadId() ?? db.listProjects().find((p) => p.status === "active" && !p.hidden && p.gmThreadId)?.gmThreadId ?? null;
  holdPhoneAlert(db, { category: "morning_handover", about: { kind: "day", id: today }, threadId, title, text });
  return true;
}
