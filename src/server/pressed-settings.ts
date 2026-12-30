import {
  allowsMore,
  commonChoice,
  isPolicySetting,
  isSetApart,
  modeWithoutNight,
  policyInUse,
  type PressedSetting,
  type PressedValue,
} from "../shared/common-choice";
import { HOLD_MS } from "../shared/held-action";
import {
  defaultCapabilityPolicyForMode,
  makeId,
  type AutonomyMode,
  type BoardSnapshot,
  type ChoiceForAll,
  type ProjectProfile,
} from "../shared/ui-model";
import { LATER_PROJECTS, policyFrom, savedPolicyForMode, type ComingSetting, type ExecutiveCenterDb, type SavedCapabilityPolicy } from "./db";
import {
  lowerMode,
  nightProjectOf,
  placeMode,
  putNightProjectBack,
  saveMode,
  type NightProject,
  type WorkSwitches,
} from "./night-settings";

/**
 * What the owner presses on his settings. A choice that allows the team less holds at once. One that allows it
 * more is only kept as coming, until the time in which he can take it back is over: the settings themselves,
 * which every reader on the server goes by, stay as they were until then. Only his pages show it already.
 */

export type Wanted = Partial<Record<PressedSetting, PressedValue>>;

/** One setting that a press has changed: what he saw there afterwards, and how it was before. */
type Change = {
  setting: PressedSetting;
  now: PressedValue;
  was: { value: PressedValue; coming?: Omit<ComingSetting, "projectId" | "setting">; isOwn?: true };
  /** It allows more, so it counts only when the time to take it back is over. */
  waits?: true;
};
/** What belongs to the mode, as it was before the press. */
type ModeBefore = {
  /** The mode it worked in, which a night may have given it. */
  worked: AutonomyMode;
  switches: WorkSwitches;
  tonight?: NightProject;
  /** Settings of his that an earlier version had set aside for full autonomy. */
  setAside?: SavedCapabilityPolicy["beforeFullAutonomy"];
};
export type ProjectBefore = { projectId: string; changes: Change[]; mode?: ModeBefore };
export type SettingsBefore = { press?: string; projects: ProjectBefore[] };

const WORKS_BY_ITSELF: WorkSwitches = { autoAdvancePipeline: true, autopilotEnabled: true };
const switchesOf = (mode: PressedValue): WorkSwitches => (mode === "supervised" ? {} : WORKS_BY_ITSELF);

const entriesOf = (wanted: Wanted) =>
  (Object.entries(wanted) as Array<[PressedSetting, PressedValue | undefined]>).flatMap(([setting, value]) =>
    value === undefined ? [] : [[setting, value] as const],
  );
/** The values for the permission, and the others. */
function split(wanted: Wanted): { policy: Record<string, PressedValue>; others: Record<string, PressedValue> } {
  const entries = entriesOf(wanted);
  return {
    policy: Object.fromEntries(entries.filter(([setting]) => isPolicySetting(setting))),
    others: Object.fromEntries(entries.filter(([setting]) => !isPolicySetting(setting))),
  };
}
const withoutNull = <T extends object>(values: T): T => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as T;

/** One project, or `LATER_PROJECTS`: what is saved there, and what is still coming. */
function readSettings(db: ExecutiveCenterDb, projectId: string) {
  const coming = new Map(db.listComingSettings().flatMap((c) => (c.projectId === projectId ? [[c.setting, c] as const] : [])));
  const project = projectId === LATER_PROJECTS ? null : db.getProject(projectId);
  const choice: ChoiceForAll = project
    ? { autonomyMode: modeWithoutNight(project, db.getOvernightMission()), policy: db.getSavedPolicy(projectId) }
    : db.getChoiceForNewProjects();
  const follows = defaultCapabilityPolicyForMode(choice.autonomyMode ?? "supervised");
  /** Null where he has chosen nothing. */
  const saved = (setting: PressedSetting): PressedValue =>
    isPolicySetting(setting)
      ? (choice.policy?.[setting] ?? null)
      : setting === "autonomyMode"
        ? (choice.autonomyMode ?? null)
        : (((project ?? choice) as Wanted)[setting] ?? null);
  /** What holds without a choice of his. */
  const given = (setting: PressedSetting): PressedValue =>
    isPolicySetting(setting) ? (follows[setting] ?? null) : setting === "autonomyMode" ? "supervised" : false;
  const shown = (setting: PressedSetting): PressedValue => (coming.has(setting) ? coming.get(setting)!.value : saved(setting));
  const allowsMoreNow = (setting: PressedSetting, next: PressedValue): boolean => {
    const has = saved(setting);
    // His permission also limits the agents that have one of their own. Without it nothing does.
    if (setting === "defaultPermissionMode" && next === null) return has !== null && has !== "full";
    return allowsMore(setting, next ?? given(setting), has ?? given(setting));
  };
  return { project, coming, saved, shown, allowsMoreNow };
}

/** Saves what counts from now on. Null takes a choice of his away. */
function writeSettings(db: ExecutiveCenterDb, projectId: string, wanted: Wanted): void {
  const { policy, others } = split(wanted);
  if (projectId === LATER_PROJECTS) {
    const { policy: hadPolicy, ...had } = db.getChoiceForNewProjects();
    const nextPolicy = withoutNull({ ...hadPolicy, ...policy });
    db.setChoiceForNewProjects({ ...withoutNull({ ...had, ...others }), ...(Object.keys(nextPolicy).length > 0 ? { policy: nextPolicy } : {}) });
    return;
  }
  const { autonomyMode, ...profile } = others;
  if (autonomyMode) saveMode(db, projectId, autonomyMode as AutonomyMode, switchesOf(autonomyMode));
  const hasPolicy = Object.keys(policy).length > 0;
  if (Object.keys(profile).length === 0 && !hasPolicy) return;
  db.updateProjectProfile({
    projectId,
    ...profile,
    ...(hasPolicy ? { savedPolicy: withoutNull({ ...db.getSavedPolicy(projectId), ...policy }) } : {}),
  });
}

type Press = Pick<ComingSetting, "press" | "dueAt">;
const newPress = (): Press => ({ press: makeId("press"), dueAt: Date.now() + HOLD_MS });

/** One press on some settings of a project. `setApart`: whether a choice for all has to leave them alone now; null where that stays. */
function pressOn(
  db: ExecutiveCenterDb,
  projectId: string,
  wanted: Wanted,
  { press, dueAt }: Press,
  setApart: (setting: PressedSetting) => boolean | null = () => null,
): ProjectBefore[] {
  const { project, coming, saved, allowsMoreNow } = readSettings(db, projectId);
  const tonight = project && nightProjectOf(db, projectId);
  const own = new Set(project?.ownSettings);
  const changes: Change[] = [];
  const atOnce: Wanted = {};
  let mode: ModeBefore | undefined;

  for (const [setting, next] of entriesOf(wanted)) {
    const has = saved(setting);
    const came = coming.get(setting);
    const wasOwn = own.has(setting);
    const isOwn = setApart(setting) ?? wasOwn;
    let waits = allowsMoreNow(setting, next);
    let isNew = has !== next || came !== undefined;
    if (setting === "autonomyMode" && project) {
      const switches: WorkSwitches = {
        autoAdvancePipeline: tonight?.before.autoAdvancePipeline ?? project.autoAdvancePipeline,
        autopilotEnabled: tonight?.before.autopilotEnabled ?? project.autopilotEnabled,
      };
      // Work that starts by itself belongs to these modes, also where it was switched off.
      waits ||= Object.keys(switchesOf(next)).some((key) => !switches[key as keyof WorkSwitches]);
      isNew ||= waits || project.autonomyMode !== next;
      const setAside = project.autonomyMode === "full_autonomous" && next !== "full_autonomous" ? db.getSavedPolicy(projectId).beforeFullAutonomy : undefined;
      if (isNew) {
        mode = {
          worked: project.autonomyMode,
          switches: { autoAdvancePipeline: project.autoAdvancePipeline, autopilotEnabled: project.autopilotEnabled },
          ...(tonight ? { tonight } : {}),
          ...(setAside ? { setAside } : {}),
        };
      }
      for (const [key, value] of Object.entries(setAside ?? {})) {
        // They come back with the end of full autonomy.
        if (!isPolicySetting(key) || saved(key) !== null || wanted[key] !== undefined) continue;
        changes.push({ setting: key, now: value, was: { value: null, ...(own.has(key) ? { isOwn: true as const } : {}) } });
      }
      if (waits && allowsMore(setting, project.autonomyMode, next)) lowerMode(db, project, next as AutonomyMode);
    }
    if (!isNew && !waits && isOwn === wasOwn) continue;
    changes.push({
      setting,
      now: next,
      was: {
        value: has,
        // The same choice twice is one choice: taking it back takes back both.
        ...(came && came.value !== next ? { coming: { value: came.value, press: came.press, dueAt: came.dueAt } } : {}),
        ...(wasOwn ? { isOwn: true as const } : {}),
      },
      ...(waits ? { waits: true as const } : {}),
    });
    if (waits) db.setComingSetting({ projectId, setting, value: next, press, dueAt });
    else {
      db.dropComingSetting(projectId, setting);
      if (isNew) atOnce[setting] = next;
    }
    if (isOwn) own.add(setting);
    else own.delete(setting);
  }
  if (changes.length === 0) return [];
  // What he chooses anew is not what he has taken back.
  keepTakenBack(db, readTakenBack(db).filter((old) => old.projectId !== projectId || !changes.some((c) => c.setting === old.setting && c.now === old.now)));
  if (project && atOnce.autonomyMode) {
    // Less than he wanted before holds tonight as well.
    db.updateProjectProfile({ projectId, autonomyMode: atOnce.autonomyMode as AutonomyMode });
    delete atOnce.autonomyMode;
  }
  writeSettings(db, projectId, atOnce);
  if (project) db.setOwnSettings(projectId, [...own]);
  return [{ projectId, changes, ...(mode ? { mode } : {}) }];
}

/** The board as his pages show it: also with what is still coming. */
export function asHeChose(
  db: ExecutiveCenterDb,
  board: Pick<BoardSnapshot, "projects" | "chosenForAll" | "overnightMission">,
): Pick<BoardSnapshot, "projects" | "chosenForAll" | "overnightMission"> {
  const byProject = new Map<string, Wanted>();
  for (const { projectId, setting, value } of db.listComingSettings()) {
    byProject.set(projectId, { ...byProject.get(projectId), [setting]: value });
  }
  if (byProject.size === 0) return board;
  let night = board.overnightMission;
  const projects = board.projects.map((project) => {
    const wanted = byProject.get(project.projectId);
    if (!wanted) return project;
    const { policy, others } = split(wanted);
    const { autonomyMode, ...profile } = others;
    let mode = project.autonomyMode;
    if (autonomyMode) {
      const changes = night?.active ? night.changed : null;
      const was = changes?.projects.find((change) => change.projectId === project.projectId) ?? null;
      const { works, tonight } = placeMode(project, was, autonomyMode as AutonomyMode);
      mode = works;
      if (tonight && tonight !== was) {
        night = { ...night!, changed: { ...changes!, projects: changes!.projects.map((change) => (change === was ? tonight : change)) } };
      }
    }
    const { ownPermissionMode: _, ...rest } = project;
    const saved = savedPolicyForMode(db.getSavedPolicy(project.projectId), project.autonomyMode, mode);
    return {
      ...rest,
      ...profile,
      autonomyMode: mode,
      ...policyFrom(mode, withoutNull({ ...saved, ...policy })),
    };
  });
  const { policy, others } = split(byProject.get(LATER_PROJECTS) ?? {});
  const chosen = { ...board.chosenForAll, ...others, policy: withoutNull({ ...board.chosenForAll?.policy, ...policy }) } as ChoiceForAll;
  if (Object.keys(chosen.policy!).length === 0) delete chosen.policy;
  return { projects, chosenForAll: chosen, overnightMission: night };
}

/** What he sees before he presses: the projects that a choice for all is about, and what they have in common. */
function readView(db: ExecutiveCenterDb) {
  const { projects, chosenForAll, overnightMission } = asHeChose(db, {
    projects: db.listProjects(),
    chosenForAll: db.getChoiceForNewProjects(),
    overnightMission: db.getOvernightMission(),
  });
  const seen = projects.filter((p) => !p.hidden);
  const inUse = (project: ProjectProfile, setting: PressedSetting): PressedValue =>
    setting === "autonomyMode"
      ? modeWithoutNight(project, overnightMission)
      : isPolicySetting(setting)
        ? (policyInUse(project)[setting] ?? null)
        : ((project as Wanted)[setting] ?? null);
  const commonOf = (some: readonly ProjectProfile[]) => (some.length > 0 ? commonChoice(some, overnightMission, chosenForAll) : null);
  const common = commonOf(seen);
  /** Undefined for a setting that has no choice for all projects. */
  const usual = (setting: PressedSetting): PressedValue | undefined =>
    !common
      ? undefined
      : isPolicySetting(setting)
        ? common.policy[setting]
        : setting === "autonomyMode" || setting === "designAutopilot"
          ? common[setting]
          : undefined;
  return { projects, seen, inUse, usual, commonOf };
}

const MARKED_ONCE = "own_settings_marked";

/** Earlier versions did not keep what he has set apart. So what differs now counts as that, once. */
function markWhatDiffers(db: ExecutiveCenterDb): void {
  if (db.getMeta(MARKED_ONCE)) return;
  const { projects, seen, inUse, usual, commonOf } = readView(db);
  if (seen.length === 0) return;
  for (const project of projects) {
    const differs = (["autonomyMode", "designAutopilot"] as const).filter((setting) => inUse(project, setting) !== usual(setting));
    // What only follows from the mode is no choice of his. A limit that he has set is one, also where no value holds for most.
    const others = commonOf(seen.filter((p) => p !== project))?.policy;
    const limits = Object.keys(db.getSavedPolicy(project.projectId))
      .filter(isPolicySetting)
      .filter((setting) => others && inUse(project, setting) !== others[setting]);
    if (differs.length + limits.length > 0) db.setOwnSettings(project.projectId, [...(project.ownSettings ?? []), ...differs, ...limits]);
  }
  db.setMeta(MARKED_ONCE, "1");
}

/** What he chooses for one project. Where that is not what the others have, the project is set apart. */
export function chooseHere(db: ExecutiveCenterDb, projectId: string, wanted: Wanted): SettingsBefore {
  markWhatDiffers(db);
  const { seen, usual } = readView(db);
  const press = newPress();
  const projects = pressOn(db, projectId, wanted, press, (setting) => {
    const others = usual(setting);
    return others === undefined ? null : seen.length > 1 && wanted[setting] !== others;
  });
  return { press: press.press, projects };
}

/**
 * One choice for the projects he sees and for those that come later. What he has set apart stays as it is, unless
 * he makes it like the others: that is about the exceptions only.
 */
export function chooseEverywhere(db: ExecutiveCenterDb, { policy, ...choice }: ChoiceForAll, exceptionsToo = false): SettingsBefore {
  markWhatDiffers(db);
  const { seen, inUse } = readView(db);
  const press = newPress();
  const wanted = { ...choice, ...policy } as Wanted;
  const projects = exceptionsToo ? [] : pressOn(db, LATER_PROJECTS, wanted, press);
  for (const project of seen) {
    const isApart = (setting: PressedSetting) => isSetApart(project, setting, seen.length);
    const mine: Wanted = {};
    for (const [setting, next] of entriesOf(wanted)) {
      if (exceptionsToo) {
        if (inUse(project, setting) !== next) mine[setting] = next;
      } else if (!isApart(setting)) {
        // In a mode of its own a project gets no more than that mode gives it.
        const given = isPolicySetting(setting) && isApart("autonomyMode") ? defaultCapabilityPolicyForMode(inUse(project, "autonomyMode") as AutonomyMode)[setting]! : next;
        if (!allowsMore(setting, next, given)) mine[setting] = next;
        else if (inUse(project, setting) !== next && readSettings(db, project.projectId).shown(setting) !== null) mine[setting] = null;
      }
    }
    projects.push(...pressOn(db, project.projectId, mine, press, exceptionsToo ? () => false : undefined));
  }
  return { press: press.press, projects };
}

/** What he took back while a newer press stood over it. When that one goes back too, what was before both holds. */
type TakenBack = Change & { projectId: string; press?: string; mode?: ModeBefore; at: number };
const TAKEN_BACK = "presses_taken_back_under_newer_ones";
/** Nobody can take back an older press than this any more. */
const TAKEN_BACK_FOR_MS = 10 * 60_000;
const readTakenBack = (db: ExecutiveCenterDb): TakenBack[] =>
  (JSON.parse(db.getMeta(TAKEN_BACK) ?? "[]") as TakenBack[]).filter(({ at }) => Date.now() - at < TAKEN_BACK_FOR_MS);
const keepTakenBack = (db: ExecutiveCenterDb, all: readonly TakenBack[]) => db.setMeta(TAKEN_BACK, JSON.stringify(all));

/**
 * Back to how it was before one press. Where something else stands now, that is not of this press and stays.
 * The answer: whether something that waits for the end of this time had counted already.
 */
export function takeBack(db: ExecutiveCenterDb, { press, projects }: SettingsBefore): boolean {
  let takenBack = readTakenBack(db);
  let hadCounted = false;
  for (const { projectId, changes, mode: itsMode } of projects) {
    const { project, coming, saved, shown } = readSettings(db, projectId);
    if (!project && projectId !== LATER_PROJECTS) continue;
    const own = new Set(project?.ownSettings);
    const back: Wanted = {};
    let modeBack: ModeBefore | undefined;
    for (const change of changes) {
      const { setting, now, waits } = change;
      const isUnder = (old: TakenBack) =>
        old.projectId === projectId && old.setting === setting && (change.was.coming ? change.was.coming.press === old.press : change.was.value === old.now);
      const under = takenBack.find(isUnder);
      const { was, mode } = under ?? { was: change.was, mode: itsMode };
      takenBack = takenBack.filter((old) => old !== under);
      if (shown(setting) !== now) {
        takenBack.push({ projectId, press, ...change, was, mode, at: Date.now() });
        continue;
      }
      hadCounted ||= Boolean(project && ((waits && !coming.has(setting)) || (under?.waits && !change.was.coming)));
      if (was.coming) db.setComingSetting({ projectId, setting, ...was.coming, dueAt: Date.now() + HOLD_MS });
      else db.dropComingSetting(projectId, setting);
      if (was.isOwn) own.add(setting);
      else own.delete(setting);
      const isSaved = saved(setting) !== was.value;
      if (setting === "autonomyMode" && project && mode) {
        modeBack = mode;
        // Less than the night had given it holds at once, also while the rest is still coming.
        const isLowered = nightProjectOf(db, projectId) !== null && project.autonomyMode !== mode.worked;
        if (isSaved || !coming.has(setting) || isLowered) putModeBack(db, projectId, was.value as AutonomyMode, mode);
      } else if (isSaved) back[setting] = was.value;
    }
    writeSettings(db, projectId, back);
    if (modeBack?.setAside) {
      db.updateProjectProfile({ projectId, savedPolicy: { ...db.getSavedPolicy(projectId), beforeFullAutonomy: modeBack.setAside } });
    }
    if (project) db.setOwnSettings(projectId, [...own]);
  }
  // Also for the projects that came while it was still coming.
  if (press) db.dropComingPress(press);
  keepTakenBack(db, takenBack);
  return hadCounted;
}

function putModeBack(db: ExecutiveCenterDb, projectId: string, own: AutonomyMode, { worked, switches, tonight }: ModeBefore): void {
  if (!tonight) return saveMode(db, projectId, own, switches);
  const isStillNight = db.getOvernightMission()?.active === true;
  const back = putNightProjectBack(db, tonight);
  db.updateProjectProfile({ projectId, ...switches, ...back, autonomyMode: isStillNight ? worked : own });
}

/** Lets everything count whose time to take it back is over. False when nothing was due. */
export function applyDueSettings(db: ExecutiveCenterDb, now: number): boolean {
  const byProject = new Map<string, Wanted>();
  for (const { projectId, setting, value } of db.takeDueSettings(now)) {
    byProject.set(projectId, { ...byProject.get(projectId), [setting]: value });
  }
  for (const [projectId, wanted] of byProject) {
    if (projectId === LATER_PROJECTS || db.getProject(projectId)) writeSettings(db, projectId, wanted);
  }
  return byProject.size > 0;
}
