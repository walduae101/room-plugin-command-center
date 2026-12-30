import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";

export type ThreadEntry = Awaited<ReturnType<RoomPluginApi["sdk"]["threads"]["list"]>>[number];

/** All open chats by id, as of one moment. An agent started since then is missing. */
export type ThreadOverview = ReadonlyMap<string, ThreadEntry>;

const PAGE = 500;

/**
 * One question about all chats, so that the check of each minute does not ask for every single one.
 * Null when Cloudroom has no answer; a chat that is not in the list has to be asked for by itself.
 */
export async function readThreadOverview(room: RoomPluginApi): Promise<ThreadOverview | null> {
  if (typeof room.sdk?.threads?.list !== "function") return null;
  const chats = new Map<string, ThreadEntry>();
  try {
    for (let beforeId: string | undefined; ; ) {
      const page = await room.sdk.threads.list({
        archived: false,
        includeHidden: true,
        sort: "id",
        limit: PAGE,
        ...(beforeId ? { beforeId } : {}),
      });
      for (const chat of page) chats.set(chat.id, chat);
      const last = page.at(-1)?.id;
      if (page.length < PAGE || !last || last === beforeId) return chats;
      beforeId = last;
    }
  } catch {
    return null;
  }
}
