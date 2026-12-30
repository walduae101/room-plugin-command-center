import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ChoiceForAll, ProjectProfile } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import {
  handOverReviews,
  kickAutoSwarmQueue,
  publishSnapshot,
  retriageFullAutonomousReviews,
  triageAutonomousBlockedTasks,
} from "./orchestrator";
import { deliverOwnerDirective } from "./owner-directives";
import { applyDueSettings, chooseEverywhere, chooseHere, takeBack, type SettingsBefore, type Wanted } from "./pressed-settings";
import { redactError } from "./redaction";

/** Runs one change of his settings. The managers hear of each project that works in another mode from now on. */
function tellOfModes<T>(room: RoomPluginApi, db: ExecutiveCenterDb, change: () => T): { result: T; modeChanged: ProjectProfile[] } {
  const { result, modeChanged, directive } = db.atOnce(() => {
    const before = new Map(db.listProjects().map((p) => [p.projectId, p.autonomyMode]));
    const result = change();
    const modeChanged = db.listProjects().filter((p) => before.has(p.projectId) && before.get(p.projectId) !== p.autonomyMode);
    const together = modeChanged.length > 1 ? ", together with other projects" : "";
    const details = modeChanged.length > 1 ? `Now: ${modeChanged.map((p) => `${p.name} ${p.autonomyMode}`).join(", ")}` : "";
    const directives = modeChanged.map(({ projectId, autonomyMode }) => {
      db.logActivity({
        projectId,
        taskId: null,
        actorSeatId: null,
        kind: "autonomy_updated",
        summary: `Autonomy updated (${autonomyMode}${together}).`,
      });
      const summary = `Autonomy mode ${autonomyMode} (before: ${before.get(projectId)})`;
      return db.recordOwnerDirective({ projectId, sourceKind: "autonomy", actionKind: "set_autonomy", summary, details });
    });
    return { result, modeChanged, directive: directives.at(-1) };
  });
  for (const { projectId } of modeChanged) handOverReviews(room, db, projectId);
  if (directive) {
    // One click is one message to the managers, however many projects it covers.
    const isOneMode = new Set(modeChanged.map((p) => p.autonomyMode)).size === 1;
    const summary = isOneMode ? `Autonomy mode ${modeChanged[0]!.autonomyMode}` : "Autonomy mode changed, see details";
    deliverOwnerDirective(room, db, modeChanged.length > 1 ? { ...directive, summary } : directive, modeChanged);
  }
  return { result, modeChanged };
}

/** What he chooses for one project. What allows the team more counts later. */
export function chooseForProject(room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string, wanted: Wanted): SettingsBefore {
  if (Object.values(wanted).every((value) => value === undefined)) return { projects: [] };
  return tellOfModes(room, db, () => chooseHere(db, projectId, wanted)).result;
}

/** One choice for all projects, or back to what one press had changed. */
export function chooseForAllProjects(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  { back, exceptionsToo, ...choice }: ChoiceForAll & { exceptionsToo?: boolean; back?: SettingsBefore },
): { before: SettingsBefore; hadCounted?: true; modeChanged: ProjectProfile[] } {
  const { result, modeChanged } = tellOfModes(room, db, () => {
    if (!back) return { before: chooseEverywhere(db, choice, exceptionsToo) };
    return { before: { projects: [] }, ...(takeBack(db, back) ? { hadCounted: true as const } : {}) };
  });
  return { ...result, modeChanged };
}

/** Lets the choices count whose time to take them back is over, each once. The answer comes when the work goes on. */
export function letSettingsCount(room: RoomPluginApi, db: ExecutiveCenterDb, isDisposed: () => boolean): Promise<void> {
  if (db.nextComingSettingAt() === null) return Promise.resolve();
  const { result, modeChanged } = tellOfModes(room, db, () => applyDueSettings(db, Date.now()));
  if (result) publishSnapshot(room, db);
  return followModes(room, db, modeChanged, isDisposed);
}

/** What waits for him in these projects, and what may start by itself now. Takes longer than his press may wait. */
export async function followModes(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projects: readonly ProjectProfile[],
  isDisposed: () => boolean,
): Promise<void> {
  for (const { projectId } of projects) {
    if (isDisposed()) return;
    // He may have chosen something else meanwhile.
    const mode = db.getProject(projectId)?.autonomyMode;
    if (!mode || mode === "supervised") continue;
    try {
      if (mode === "full_autonomous") await retriageFullAutonomousReviews(room, db, { projectId, notifyGm: true });
      await triageAutonomousBlockedTasks(room, db, { projectId });
      await kickAutoSwarmQueue(room, db, projectId);
    } catch (err) {
      if (!isDisposed()) room.log.warn(`Work of ${projectId} did not go on after its mode changed: ${redactError(err)}`);
    }
  }
  if (projects.length > 0 && !isDisposed()) publishSnapshot(room, db);
}
