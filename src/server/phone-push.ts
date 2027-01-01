import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { heldKey } from "../shared/held-action";
import type { OwnerQueueItem } from "../shared/owner-queue";
import { localDayKey } from "../shared/local-day";
import { isBudgetPause, isMergeUnderWay, makeId, type PhonePushSettings } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { queueOf } from "./live-board";
import { redactSensitiveText } from "./redaction";

export type PhonePushCategory =
  | "takeover"
  | "interaction"
  | "escalation"
  | "merge_conflict"
  | "milestone"
  | "morning_handover";

/**
 * What an alert is about. Only such an alert is held during the quiet hours, right after another one or while
 * the phone cannot be reached. A matter of the owner rings only as long as its card waits for him.
 */
export type PhonePushSubject = {
  /**
   * The id is the one of the escalation, decision, takeover session or pending interaction, the key of a card,
   * or for news the one of the merge item, project, night or day.
   */
  kind: "question" | "decision" | "takeover" | "approval" | "card" | "merge" | "budget" | "report" | "day";
  id: string;
};

type HeldAlert = {
  category: PhonePushCategory;
  about: PhonePushSubject;
  threadId: string | null;
  title: string;
  text: string;
};

const COOLDOWN_MS = 60_000;
const lastSentByKey = new BoundedMap<string, number>(500);

const TITLE_MAX = 120;
const TEXT_MAX = 260;
const HELD_ALERTS_KEY = "held_phone_alerts";
const MAX_HELD_ALERTS = 50;
/** How long to wait after the phone could not be reached, so that not every look of the watchdog tries again. */
const HELD_RETRY_MS = 10 * 60_000;
let heldRetryAt = 0;
let sendingHeld = false;

export function clearPhonePushCooldowns(): void {
  lastSentByKey.clear();
  heldRetryAt = 0;
}

/**
 * Pure check for whether `now` falls inside the configured local Quiet Hours window.
 * Supports wrap-around across midnight (e.g. 23:00 -> 07:00).
 */
export function isWithinQuietHours(
  settings: PhonePushSettings,
  now = Date.now(),
): boolean {
  if (!settings.quietHoursEnabled) return false;
  const start = Math.max(0, Math.min(23, Math.round(settings.quietStartHour ?? 23)));
  const end = Math.max(0, Math.min(23, Math.round(settings.quietEndHour ?? 7)));
  if (start === end) return false;
  const hour = new Date(now).getHours();
  return start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

function wantsAlert(settings: PhonePushSettings, category: PhonePushCategory): boolean {
  switch (category) {
    case "takeover":
      return settings.onTakeover;
    case "interaction":
      return settings.onInteraction;
    case "escalation":
      return settings.onEscalation;
    case "merge_conflict":
      return settings.onMergeConflict;
    case "milestone":
      return settings.onMilestone;
    case "morning_handover":
      return settings.onMorningHandover !== false;
  }
}

function readHeldAlerts(db: ExecutiveCenterDb): HeldAlert[] {
  try {
    const stored: unknown = JSON.parse(db.getMeta(HELD_ALERTS_KEY) ?? "[]");
    return Array.isArray(stored) ? (stored as HeldAlert[]) : [];
  } catch {
    return [];
  }
}

function storeHeldAlerts(db: ExecutiveCenterDb, alerts: HeldAlert[]): void {
  db.setMeta(HELD_ALERTS_KEY, alerts.length > 0 ? JSON.stringify(alerts.slice(-MAX_HELD_ALERTS)) : null);
}

const subjectKey = ({ about }: HeldAlert): string => `${about.kind}:${about.id}`;

/** News has no card. It has a place of its own on the first page. */
const isNews = ({ kind }: PhonePushSubject): boolean => kind === "merge" || kind === "budget" || kind === "report" || kind === "day";

const CARD_KEYS: Partial<Record<PhonePushSubject["kind"], (id: string) => string>> = {
  question: heldKey.solution,
  decision: heldKey.answer,
  takeover: heldKey.handBack,
  approval: (id) => `interaction_${id}`,
  card: (id) => id,
};

/** The card a matter has among those that wait for the owner. */
function cardOf({ kind, id }: PhonePushSubject, waiting: readonly OwnerQueueItem[]): OwnerQueueItem | undefined {
  const key = CARD_KEYS[kind]?.(id);
  // He is not called to work that he has already taken over.
  const isBusyWith = (item: OwnerQueueItem) => item.kind === "takeover" && item.session.status !== "waiting_human";
  return waiting.find((item) => item.key === key && !isBusyWith(item));
}

/**
 * Whether the owner may hear of a matter now: its card waits for him. It does not when the matter is settled,
 * nor when he has just pressed an answer or put it off. `waiting` is what waits for him, for one who has it.
 */
export const waitsForOwner = (
  db: ExecutiveCenterDb,
  about: PhonePushSubject,
  now = Date.now(),
  waiting = queueOf(db, now).waiting,
): boolean => isNews(about) || cardOf(about, waiting) !== undefined;

/** The card or the news that a held alert is about, or null once he need not hear of it. */
function openSubject(db: ExecutiveCenterDb, alert: HeldAlert, waiting: readonly OwnerQueueItem[], now: number): string | null {
  const { kind, id } = alert.about;
  if (!isNews(alert.about)) return cardOf(alert.about, waiting)?.key ?? null;
  const open = (projectId: string) => (db.getProject(projectId)?.hidden ? null : subjectKey(alert));
  switch (kind) {
    case "merge": {
      const item = db.getMergeItem(id);
      return item && item.status !== "merged" && !isMergeUnderWay(item.status) ? open(item.projectId) : null;
    }
    case "budget": {
      const project = db.getProject(id);
      return project && isBudgetPause(project) ? open(id) : null;
    }
    case "report": {
      const report = db.getMorningHandover();
      return report && !report.readAt && String(report.missionStartedAt) === id ? subjectKey(alert) : null;
    }
    case "day":
      return id === localDayKey(now) ? subjectKey(alert) : null;
    default:
      return null;
  }
}

/** One line for each alert, as many as fit, and how many of `total` have none. */
function listAlerts(alerts: HeldAlert[], total: number): string {
  const lines: string[] = [];
  for (const { title, text } of alerts) {
    const full = text ? `${title}: ${text}` : title;
    const line = full.length > 84 ? `${full.slice(0, 83)}…` : full;
    if ([...lines, line].join("\n").length > TEXT_MAX - 5) break;
    lines.push(line);
  }
  return [...lines, ...(total > lines.length ? [`+${total - lines.length}`] : [])].join("\n");
}

/**
 * When the quiet hours are over, tells the owner in one message what still needs him. What was
 * settled meanwhile is left out, and nothing is forgotten while the phone cannot be reached.
 * The number is the one of the board, whichever of its cards he hears of now.
 */
export async function sendHeldPhoneAlerts(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  now = Date.now(),
): Promise<void> {
  const settings = db.getPhonePushSettings();
  if (sendingHeld || now < heldRetryAt || isWithinQuietHours(settings, now)) return;
  const held = readHeldAlerts(db);
  if (held.length === 0) return;
  sendingHeld = true;
  try {
    const { waiting } = queueOf(db, now);
    const open = new Map<string, HeldAlert>();
    for (const alert of held) {
      if (!settings.enabled || !wantsAlert(settings, alert.category)) continue;
      const subject = openSubject(db, alert, waiting, now);
      if (subject) open.set(subject, alert);
    }
    const cards = [...open.values()].filter((alert) => !isNews(alert.about));
    const news = [...open.values()].filter((alert) => isNews(alert.about));
    // His message of the day says itself how much waits for him.
    const day = news.find((alert) => alert.about.kind === "day");
    const alerts = day ? [day, ...news.filter((alert) => alert !== day)] : [...cards, ...news];
    const [first] = alerts;
    if (first) {
      const say = sayInBoardLanguage(db);
      const number = say(`أمور تنتظرك: ${waiting.length}`, `Waiting for you: ${waiting.length}`);
      const total = cards.length > 0 ? waiting.length + news.length : news.length;
      const endsWithNumber = first.about.kind === "report" && waiting.length > 0;
      const { sent, reason } = await ringPhone(
        room,
        alerts.length === 1
          ? {
              ...first,
              threadId: first.threadId ?? db.getGmThreadId(),
              text: endsWithNumber ? `${first.text} ${number}.` : first.text,
            }
          : day
            ? { ...day, threadId: day.threadId ?? db.getGmThreadId(), text: [day.text, ...alerts.slice(1).map(({ title }) => title)].join("\n").slice(0, TEXT_MAX) }
            : {
                category: first.category,
                threadId: db.getGmThreadId() ?? first.threadId,
                title: cards.length > 0 ? number : say(`أخبار من فرقك: ${total}`, `News from your teams: ${total}`),
                text: listAlerts(alerts, total),
              },
        now,
      );
      if (!sent) {
        heldRetryAt = now + (reason === "cooldown" ? COOLDOWN_MS : HELD_RETRY_MS);
        return;
      }
    }
    const told = new Set(held.map(subjectKey));
    storeHeldAlerts(db, readHeldAlerts(db).filter((alert) => !told.has(subjectKey(alert))));
  } finally {
    sendingHeld = false;
  }
}

/** An alert opens a chat. Without one of its own, that is the owner's with his manager. */
const forPhone = (db: ExecutiveCenterDb, { category, threadId, title, text }: Omit<HeldAlert, "about">) => ({
  category,
  threadId: threadId ?? db.getGmThreadId(),
  title: redactSensitiveText(title).slice(0, TITLE_MAX),
  text: redactSensitiveText(text).slice(0, TEXT_MAX),
});

/** Keeps an alert for the next look of the watchdog, which sends all that wait in one message. */
export function holdPhoneAlert(db: ExecutiveCenterDb, alert: HeldAlert): void {
  const subject = subjectKey(alert);
  const others = readHeldAlerts(db).filter((other) => subjectKey(other) !== subject);
  storeHeldAlerts(db, [...others, { ...forPhone(db, alert), about: alert.about }]);
}

/**
 * Relays urgent Executive Center alerts to paired mobile phones via Cloudroom's official
 * `room.sdk.cloudroom.phonePush` API. Respects owner preferences, Quiet Hours, & 60s cooldown.
 * An alert that says what it is about is held during the quiet hours, in that cooldown and when the phone
 * cannot be reached (see `sendHeldPhoneAlerts`); every other one is routine and is not sent then. An alert
 * about a matter without a card is not sent at all.
 */
export async function sendPhonePushAlert(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    category: PhonePushCategory;
    about?: PhonePushSubject;
    threadId: string | null;
    title: string;
    text: string;
    now?: number;
  },
): Promise<{ sent: boolean; reason?: string }> {
  const settings = db.getPhonePushSettings();
  if (!settings.enabled) return { sent: false, reason: "disabled" };
  if (!wantsAlert(settings, input.category)) return { sent: false, reason: "category_disabled" };

  const now = input.now ?? Date.now();
  if (input.about && !waitsForOwner(db, input.about, now)) return { sent: false, reason: "no_card" };
  const alert = forPhone(db, input);
  const isQuiet = isWithinQuietHours(settings, now);
  if (!input.about) {
    return isQuiet ? { sent: false, reason: "quiet_hours" } : ringPhone(room, alert, now);
  }
  const mine: HeldAlert = { ...alert, about: input.about };
  const subject = subjectKey(mine);
  if (now - (lastSentByKey.get(subject) ?? -Infinity) < COOLDOWN_MS) return { sent: false, reason: "cooldown" };
  const answer = !isQuiet && readHeldAlerts(db).length === 0 ? await ringPhone(room, alert, now) : null;
  if (answer?.sent) lastSentByKey.set(subject, now);
  if (answer && answer.reason !== "host_error" && answer.reason !== "cooldown") return answer;
  holdPhoneAlert(db, mine);
  // The watchdog sends it with all others that wait: after the cooldown, or when the phone may be back.
  const retryAt = now + (answer?.reason === "host_error" ? HELD_RETRY_MS : COOLDOWN_MS);
  heldRetryAt = answer ? retryAt : Math.min(heldRetryAt, retryAt);
  return { sent: false, reason: "held" };
}

async function ringPhone(
  room: RoomPluginApi,
  { category, threadId, title, text }: Omit<HeldAlert, "about">,
  now: number,
): Promise<{ sent: boolean; reason?: string }> {
  if (typeof room.sdk?.cloudroom?.phonePush !== "function") {
    return { sent: false, reason: "unavailable" };
  }
  const thread = threadId?.trim();
  if (!thread || thread.startsWith("detached_")) {
    return { sent: false, reason: "no_thread" };
  }

  const key = `${category}:${thread}`;
  const prev = lastSentByKey.get(key) ?? 0;
  if (prev > 0 && now - prev < COOLDOWN_MS) {
    return { sent: false, reason: "cooldown" };
  }

  const kind: "error" | "finished" | "question" =
    category === "milestone" || category === "morning_handover"
      ? "finished"
      : category === "merge_conflict"
        ? "error"
        : "question";

  try {
    await room.sdk.cloudroom.phonePush({
      request_id: makeId("push"),
      thread,
      kind,
      title,
      text,
    });
    lastSentByKey.set(key, now);
    return { sent: true };
  } catch {
    return { sent: false, reason: "host_error" };
  }
}
