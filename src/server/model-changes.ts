import { isDeepStrictEqual } from "node:util";
import type { ProjectProfile } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import type { ModelsChange } from "./rpc-contract";

/** Agents, managers and projects with models of their own. */
export type WithOwnModels = {
  seats: string[];
  overrides: Array<{ projectId: string; seatId: string }>;
  managers: string[];
  projects: string[];
  allManagers: boolean;
};

const HERE = ["modelMode", "modelPool", "poolStrategy", "permissionMode"] as const;
const SEAT = [...HERE, "providerId", "model", "reasoningLevel"] as const;
const PROJECT = ["gmMode", "gmProviderId", "gmModel", "gmReasoningLevel", "gmPermissionMode", "gmModelPool", "gmPoolStrategy", "ownModels"] as const;

type Row = Record<string, unknown>;
/** As they look after their way to the board and back. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));
const isSame = (a: unknown, b: unknown): boolean => isDeepStrictEqual(plain(a), plain(b));
const only = <T extends object, K extends keyof T>(row: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.map((key) => [key, row[key] ?? null])) as unknown as Pick<T, K>;

/** `getProject` fills in what is optional in its type. */
const modelsOfProject = (project: ProjectProfile) => only(project, PROJECT) as ModelsChange["projects"][number]["now"];

/** Everything that decides which models are used, each with a name of its own. */
function modelsNow(db: ExecutiveCenterDb) {
  return {
    seats: new Map(db.listSeats().map((s) => [s.id, only(s, SEAT)])),
    overrides: new Map(db.listProjectSeatOverrides().map((o) => [JSON.stringify([o.projectId, o.seatId]), only(o, HERE)])),
    projects: new Map(db.listProjects().map((p) => [p.projectId, modelsOfProject(p)])),
    managers: db.getAllProjectsGmDefault(),
  };
}

/** The rows that are not the same any more. One that is missing on a side is null there. */
function changedRows<T>(was: ReadonlyMap<string, T>, now: ReadonlyMap<string, T>): Array<{ key: string; was: T | null; now: T | null }> {
  return [...new Set([...was.keys(), ...now.keys()])]
    .map((key) => ({ key, was: was.get(key) ?? null, now: now.get(key) ?? null }))
    .filter((row) => !isSame(row.was, row.now));
}

/** Runs all of `run` or nothing of it, and answers with what that has changed about the models. */
export function changeModels(db: ExecutiveCenterDb, run: () => void): ModelsChange {
  return db.atOnce(() => {
    const was = modelsNow(db);
    run();
    const now = modelsNow(db);
    return {
      seats: changedRows(was.seats, now.seats).map(({ key, ...row }) => ({ id: key, was: row.was!, now: row.now! })),
      overrides: changedRows(was.overrides, now.overrides).map(({ key, ...row }) => {
        const [projectId, seatId] = JSON.parse(key) as [string, string];
        return { projectId, seatId, ...row };
      }),
      projects: changedRows(was.projects, now.projects).map(({ key, ...row }) => ({ projectId: key, was: row.was!, now: row.now! })),
      managers: isSame(was.managers, now.managers) ? null : { was: was.managers, now: now.managers },
    };
  });
}

/** What has to stand there after the undo. Null when something else than the press has left stands there by now. */
function takenBack<T extends object>({ was, now }: { was: T; now: T }, current: T): T | null {
  const touched = (Object.keys(was) as Array<keyof T>).filter((key) => !isSame(was[key], now[key]));
  if (!touched.every((key) => isSame(current[key], now[key]))) return null;
  return { ...current, ...Object.fromEntries(touched.map((key) => [key, was[key]])) };
}

/** For `changeModels`: only what the press has changed goes back, and only where that still stands. */
export function takeBackModels(db: ExecutiveCenterDb, { seats, overrides, projects, managers }: ModelsChange): void {
  for (const { id, ...change } of seats) {
    const seat = db.getSeat(id);
    const next = seat && takenBack(change, only(seat, SEAT));
    if (next) db.upsertSeat({ id, ...next });
  }
  for (const { projectId, ...change } of projects) {
    const project = db.getProject(projectId);
    const next = project && takenBack(change, modelsOfProject(project));
    if (next) db.updateProjectProfile({ projectId, ...next });
  }
  for (const { projectId, seatId, was, now } of overrides) {
    const own = db.getProjectSeatOverride(projectId, seatId);
    const current = own && only(own, HERE);
    if (!was || !now || !current) {
      if (!isSame(current, now)) continue;
      if (!was) db.resetProjectSeatOverrides(projectId, seatId);
      // An agent or a project that is gone by now does not come back with it.
      else if (db.getSeat(seatId) && db.getProject(projectId)) db.upsertProjectSeatOverride({ projectId, seatId, ...was });
      continue;
    }
    const next = takenBack({ was, now }, current);
    if (next) db.upsertProjectSeatOverride({ projectId, seatId, ...next });
  }
  if (managers) {
    const next = takenBack(managers, db.getAllProjectsGmDefault());
    if (next) db.setAllProjectsGmDefault(next);
  }
}

/** For `changeModels`: the manager and every agent of a project work like the project itself. */
export function followProject(db: ExecutiveCenterDb, projectId: string): void {
  for (const { id } of db.listSeats().filter((s) => s.scope === "project" && s.projectId === projectId && !s.archived && s.lifecycleStatus !== "retired" && s.modelMode === "custom")) {
    db.upsertSeat({ id, modelMode: "auto" });
  }
  db.resetProjectSeatOverrides(projectId);
  const { gmMode, gmModelPool } = db.getProject(projectId)!;
  // Without the pool the models that are saved for this manager would be deleted.
  if (gmMode !== "inherit") db.updateProjectProfile({ projectId, gmMode: "inherit", gmModelPool });
}

/** For `changeModels`: these follow his list. Their own models stay saved. */
export function followHisList(db: ExecutiveCenterDb, who: WithOwnModels): void {
  for (const id of who.seats) if (db.getSeat(id)) db.upsertSeat({ id, modelMode: "auto" });
  for (const { projectId, seatId } of who.overrides) {
    if (db.getProjectSeatOverride(projectId, seatId)) db.upsertProjectSeatOverride({ projectId, seatId, modelMode: "auto" });
  }
  for (const projectId of who.managers) {
    const project = db.getProject(projectId);
    if (project) db.updateProjectProfile({ projectId, gmMode: "auto", gmModelPool: project.gmModelPool });
  }
  for (const projectId of who.projects) {
    const own = db.getProject(projectId)?.ownModels;
    if (own) db.updateProjectProfile({ projectId, ownModels: { ...own, on: false } });
  }
  if (who.allManagers) db.setAllProjectsGmDefault({ mode: "auto" });
}
