import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CcAwarenessKind } from "../shared/sound-catalog";

export type ScreenNotice = {
  /** Of its card on his page. Null for news, which asks him nothing and has no card. */
  key: string | null;
  kind: CcAwarenessKind | "decision";
  projectId: string | null;
  projectName: string;
  taskId: string | null;
  title: string;
  reason: string;
  createdAt: number;
  /** Where a click leads when it is neither a task nor a project. */
  opens?: "morning_report" | "home";
};

/** Comes up at once wherever he has Cloudroom open. */
export function sendScreenNotice(room: RoomPluginApi, notice: ScreenNotice): void {
  room.realtime.publish("owner-attention", notice);
}
