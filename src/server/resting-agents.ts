import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { agentsFillMemory } from "./machine-limit";
import type { ThreadEntry, ThreadOverview } from "./thread-overview";
import { isTeamChat } from "./workspaces";

/**
 * An agent that has answered keeps its programs open: about 20 of them and 1 GB with Codex. Cloudroom ends them after
 * half an hour. A manager who asks seven agents one short question so fills 8 GB for half an hour.
 *
 * Once the agents use half of the memory the owner allows them, the sessions of agents that have rested for a while end
 * earlier. Nothing is lost: the chat stays, and the next message opens its session again.
 */

const REST_MS = 5 * 60_000;
/** By then Cloudroom has ended the session itself. */
const ENDED_ALREADY_MS = 32 * 60_000;
/** Ending a session costs Windows some work, so a few at a time. */
const PER_CHECK = 4;

function rests(chat: ThreadEntry): boolean {
  return (
    chat.status === "idle" &&
    chat.runtime.displayStatus === "idle" &&
    chat.queuedWork === "none" &&
    !chat.hasPendingInteraction &&
    chat.executionTarget !== "cloud" &&
    Object.values(chat.activity).every((count) => count === 0)
  );
}

type Memory = {
  /** Chat to the moment of its last activity when its session was ended. */
  ended: Map<string, number>;
  busy: boolean;
};
const memories = new WeakMap<RoomPluginApi, Memory>();

/** Called with the chat list of each minute. */
export async function endRestingSessions(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  chats: ThreadOverview | null,
  now = Date.now(),
): Promise<void> {
  const memory = memories.get(room) ?? { ended: new Map(), busy: false };
  memories.set(room, memory);
  if (!chats || memory.busy || !agentsFillMemory()) return;
  // The owner writes with the Executive GM, and works himself in a session he has taken over.
  const keep = new Set<string | null>([
    db.getGmThreadId(),
    db.getExecutiveOpsThreadId(),
    ...db.listTakeoverSessions(null, true).map((session) => session.threadId),
  ]);
  const resting: { chat: ThreadEntry; since: number }[] = [];
  for (const chat of chats.values()) {
    const since = chat.lastActivityAt ?? chat.updatedAt;
    const rested = now - since;
    if (rested > ENDED_ALREADY_MS) memory.ended.delete(chat.id);
    if (rested < REST_MS || rested > ENDED_ALREADY_MS) continue;
    if (!isTeamChat(room, chat) || keep.has(chat.id)) continue;
    if (memory.ended.get(chat.id) !== since && rests(chat)) resting.push({ chat, since });
  }
  resting.sort((a, b) => a.since - b.since);
  memory.busy = true;
  try {
    for (const { chat, since } of resting.slice(0, PER_CHECK)) {
      // The list is some seconds old. Stopping an agent that has just got a message would break off its answer.
      const fresh = await room.sdk.threads.get({ threadId: chat.id }).catch(() => null);
      if (fresh?.status !== "idle" || fresh.updatedAt !== chat.updatedAt) continue;
      memory.ended.set(chat.id, since);
      await room.sdk.threads.stop({ threadId: chat.id }).catch(() => undefined);
    }
  } finally {
    memory.busy = false;
  }
}
