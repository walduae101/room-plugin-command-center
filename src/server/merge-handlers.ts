import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";

/**
 * What the orchestrator does for the merge train. The two files need each other and either may be loaded
 * first, so the handlers live here, in a file that needs neither.
 */
type MergeReopenHandler = (
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
  feedback: string,
) => Promise<void>;

/** What goes on in a project once a merge has an outcome: tasks that waited for it, milestones, the board. */
type MergeSettledHandler = (room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string) => Promise<void>;

/** They stay registered when the plugin shuts down, so an in-process reload keeps them. */
export const mergeHandlers: { reopen: MergeReopenHandler | null; settled: MergeSettledHandler | null } = {
  reopen: null,
  settled: null,
};

export function registerMergeReopenHandler(handler: MergeReopenHandler | null): void {
  mergeHandlers.reopen = handler;
}

export function registerMergeSettledHandler(handler: MergeSettledHandler | null): void {
  mergeHandlers.settled = handler;
}
