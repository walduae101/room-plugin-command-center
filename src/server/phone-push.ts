import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { makeId, type PhonePushSettings } from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { BoundedMap } from "./bounded-map";
import { redactSensitiveText } from "./redaction";

export type PhonePushCategory =
  | "takeover"
  | "interaction"
  | "escalation"
  | "merge_conflict"
  | "milestone"
  | "morning_handover";

const COOLDOWN_MS = 60_000;
const lastSentByKey = new BoundedMap<string, number>(500);

export function clearPhonePushCooldowns(): void {
  lastSentByKey.clear();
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

/**
 * Relays urgent Command Center alerts to paired mobile phones via Cloudroom's official
 * `room.sdk.cloudroom.phonePush` API. Respects owner preferences, Quiet Hours, & 60s cooldown.
 */
export async function sendPhonePushAlert(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    category: PhonePushCategory;
    threadId: string | null;
    title: string;
    text: string;
    now?: number;
    bypassQuietHours?: boolean;
  },
): Promise<{ sent: boolean; reason?: string }> {
  const settings = db.getPhonePushSettings();
  if (!settings.enabled) return { sent: false, reason: "disabled" };

  const allowed =
    (input.category === "takeover" && settings.onTakeover) ||
    (input.category === "interaction" && settings.onInteraction) ||
    (input.category === "escalation" && settings.onEscalation) ||
    (input.category === "merge_conflict" && settings.onMergeConflict) ||
    (input.category === "milestone" && settings.onMilestone) ||
    (input.category === "morning_handover" && settings.onMorningHandover !== false);
  if (!allowed) return { sent: false, reason: "category_disabled" };

  const now = input.now ?? Date.now();
  if (
    input.category !== "morning_handover" &&
    !input.bypassQuietHours &&
    isWithinQuietHours(settings, now)
  ) {
    return { sent: false, reason: "quiet_hours" };
  }

  if (typeof room.sdk?.cloudroom?.phonePush !== "function") {
    return { sent: false, reason: "unavailable" };
  }
  const thread = input.threadId?.trim();
  if (!thread || thread.startsWith("detached_")) {
    return { sent: false, reason: "no_thread" };
  }

  const key = `${input.category}:${thread}`;
  const prev = lastSentByKey.get(key) ?? 0;
  if (prev > 0 && now - prev < COOLDOWN_MS) {
    return { sent: false, reason: "cooldown" };
  }

  const kind: "error" | "finished" | "question" =
    input.category === "milestone" || input.category === "morning_handover"
      ? "finished"
      : input.category === "merge_conflict"
        ? "error"
        : "question";

  try {
    await room.sdk.cloudroom.phonePush({
      request_id: makeId("push"),
      thread,
      kind,
      title: redactSensitiveText(input.title).slice(0, 120),
      text: redactSensitiveText(input.text).slice(0, 260),
    });
    lastSentByKey.set(key, now);
    return { sent: true };
  } catch {
    return { sent: false, reason: "host_error" };
  }
}
