import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { saveCopyOfTheDay } from "./safety-copies";

const HOUR_MS = 3_600_000;
const EVERY_MS = 23 * HOUR_MS;
/** A copy that failed is tried again earlier. */
const RETRY_MS = 6 * HOUR_MS;

/** A copy a day of the projects whose folder is too large for a copy before every start; one after the other. */
export function createDailyCopies(room: RoomPluginApi, db: ExecutiveCenterDb, isStopped: () => boolean) {
  const triedAt = new Map<string, number>();
  let isRunning = false;
  const isDue = (projectId: string, now: number): boolean => {
    const memory = db.getProjectMemory(projectId);
    if (memory?.safetyStore !== "private" || !(memory.safetyGaps || memory.safetyProblem === "too_large")) return false;
    const tried = triedAt.get(projectId) ?? 0;
    if (memory.safetyProblem) return now - tried >= RETRY_MS;
    return now - Math.max(tried, memory.checkpointCreatedAt ?? 0) >= EVERY_MS;
  };
  return {
    /** Never rejects. A start of the plugin does not wait for it. */
    async tick(now = Date.now()): Promise<void> {
      if (isRunning) return;
      isRunning = true;
      try {
        for (const { projectId, hidden } of db.listProjects()) {
          if (isStopped()) return;
          if (hidden || !isDue(projectId, now)) continue;
          triedAt.set(projectId, now);
          await saveCopyOfTheDay(room, db, projectId, isStopped);
        }
      } catch (err) {
        if (!isStopped()) room.log.warn(`The copies of the day could not be made: ${String(err)}`);
      } finally {
        isRunning = false;
      }
    },
  };
}
