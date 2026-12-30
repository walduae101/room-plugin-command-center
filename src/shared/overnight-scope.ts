import { isBudgetPause } from "./governance-policy";
import type { AutonomyMode, NightQuietHours, OvernightMissionState, ProjectProfile, TaskItem } from "./ui-model";

/**
 * Why a project does not work in a night: its mode waits for the owner, he paused it, it is finished, its daily
 * limit is used up, or it has nothing to do.
 */
export type NightAbsence = Exclude<AutonomyMode, "full_autonomous"> | "paused" | "completed" | "limit" | "no_work";

export type NightScope = {
  runs: ProjectProfile[];
  /** Those of `runs` that get full autonomy for this night only. */
  onlyTonight: ProjectProfile[];
  stays: { project: ProjectProfile; because: NightAbsence }[];
};

/**
 * Which projects work tonight and which do not. The board shows this before the start, and the
 * start uses the same answer. A project that its owner paused never runs, whatever he picks here, and
 * neither does one whose daily limit is used up: it goes on by itself with the new day, as he has set it.
 * Without a goal and without open work a team has nothing to do, so such a project runs only when he names it.
 */
export function planNight(
  projects: readonly ProjectProfile[],
  tasks: readonly Pick<TaskItem, "projectId" | "stage">[],
  isOverLimit: (project: ProjectProfile) => boolean,
  choice: { projectIds?: readonly string[]; includeOthers?: boolean } = {},
): NightScope {
  const scope: NightScope = { runs: [], onlyTonight: [], stays: [] };
  const asked = choice.projectIds?.length ? new Set(choice.projectIds) : null;
  const withOpenWork = new Set(tasks.flatMap((t) => (t.stage === "done" ? [] : [t.projectId])));
  for (const project of projects) {
    if (project.hidden || (asked && !asked.has(project.projectId))) continue;
    if (project.pausedByOwner && !isBudgetPause(project)) {
      scope.stays.push({ project, because: "paused" });
    } else if (project.status === "completed") {
      scope.stays.push({ project, because: "completed" });
    } else if (project.pausedByOwner || isOverLimit(project)) {
      scope.stays.push({ project, because: "limit" });
    } else if (!asked && !project.ultimateGoal.trim() && !withOpenWork.has(project.projectId)) {
      scope.stays.push({ project, because: "no_work" });
    } else if (project.autonomyMode === "full_autonomous") {
      scope.runs.push(project);
    } else if (choice.includeOthers) {
      scope.runs.push(project);
      scope.onlyTonight.push(project);
    } else {
      scope.stays.push({ project, because: project.autonomyMode });
    }
  }
  return scope;
}

/**
 * The quiet hours of a night that ends at `until`. His own ones stay on and never end earlier, so a night
 * makes his phone no louder than he has set it.
 */
export function quietTonight(own: NightQuietHours, until: number): NightQuietHours {
  const lasts = (end: number) => (end - own.quietStartHour + 24) % 24;
  const ownEndsLater = own.quietHoursEnabled && lasts(until) < lasts(own.quietEndHour);
  return { quietHoursEnabled: true, quietStartHour: own.quietStartHour, quietEndHour: ownEndsLater ? own.quietEndHour : until };
}

/** The night as the board shows it. While he has stopped all its projects it rests, and it goes on with them. */
export function nightOnBoard(
  mission: OvernightMissionState | null | undefined,
  projects: readonly ProjectProfile[],
): OvernightMissionState | null | undefined {
  if (!mission?.active) return mission;
  const works = projects.some(
    (p) => mission.projectIds.includes(p.projectId) && !p.hidden && !(p.pausedByOwner && !isBudgetPause(p)),
  );
  return works ? mission : { ...mission, active: false, stopped: true };
}
