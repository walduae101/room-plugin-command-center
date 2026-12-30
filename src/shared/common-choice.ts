import {
  AUTO_APPROVE_RISK_CAPS,
  defaultCapabilityPolicyForMode,
  type AutonomyMode,
  type CapabilityPermissionMode,
  type ChoiceForAll,
  type ExecutionCapabilityPolicy,
  type OvernightMissionState,
  type ProjectProfile,
} from "./ui-model";

/** What the page marks for all projects, and what the server changes with one choice for all: both follow this file. */

/** How a new project works until he has chosen something else for all of them. */
export const MODE_OF_A_NEW_PROJECT: AutonomyMode = "full_autonomous";

const MODES: readonly AutonomyMode[] = ["supervised", "autopilot_gated", "full_autonomous"];
const PERMISSIONS: readonly CapabilityPermissionMode[] = ["accept-edits", "auto", "inherit", "full"];
const SWITCH = [false, true] as const;

export type PolicySetting = keyof ExecutionCapabilityPolicy;
const POLICY_SETTINGS = Object.keys(defaultCapabilityPolicyForMode("supervised")) as PolicySetting[];
export const isPolicySetting = (setting: string): setting is PolicySetting => (POLICY_SETTINGS as string[]).includes(setting);

/** What a press on his settings can change for a project. */
export const PRESSED_SETTINGS = [
  "autonomyMode",
  "designAutopilot",
  "mergePolicy",
  "autoApproveMaxRisk",
  "autoPublishSiteOnMilestone",
  "autoResearchBeforeHuman",
  ...POLICY_SETTINGS,
] as const;
export type PressedSetting = (typeof PRESSED_SETTINGS)[number];
/** Null: he has not chosen it. Then it follows from the mode. */
export type PressedValue = string | boolean | null;

/** From what allows the team the least to what allows it the most. The rest are switches. */
const LEAST_FIRST: Partial<Record<PressedSetting, readonly PressedValue[]>> = {
  autonomyMode: MODES,
  mergePolicy: ["branch_only", "auto_local"],
  autoApproveMaxRisk: AUTO_APPROVE_RISK_CAPS,
  defaultPermissionMode: PERMISSIONS,
};

export const isValueOf = (setting: PressedSetting, value: PressedValue): boolean =>
  value === null ? isPolicySetting(setting) || setting === "autonomyMode" : (LEAST_FIRST[setting] ?? SWITCH).includes(value as never);

/** Whether the first value allows the team more than the second. */
export function allowsMore(setting: PressedSetting, a: PressedValue, b: PressedValue): boolean {
  // Where the team looks for an answer first allows nothing.
  if (setting === "autoResearchBeforeHuman") return false;
  const order = LEAST_FIRST[setting] ?? SWITCH;
  return order.indexOf(a as never) > order.indexOf(b as never);
}

/** What holds for most. With a tie it is what he chose last for all of them, else what allows the team least. */
function commonOf<T>(values: readonly T[], chosen: T | undefined, leastFirst: readonly T[]): T | undefined {
  const count = (value: T) => values.filter((v) => v === value).length;
  const most = Math.max(...values.map(count));
  const tied = values.filter((value) => count(value) === most);
  return tied.find((value) => value === chosen) ?? leastFirst.find((value) => tied.includes(value)) ?? tied[0];
}

/** How a project works outside the night, which may let it work by itself until the morning. */
export function modeWithoutNight(
  { projectId, autonomyMode }: Pick<ProjectProfile, "projectId" | "autonomyMode">,
  night: OvernightMissionState | null | undefined,
): AutonomyMode {
  const tonight = night?.active ? night.changed?.projects.find((p) => p.projectId === projectId) : undefined;
  return (tonight?.night.autonomyMode === autonomyMode && tonight.before.autonomyMode) || autonomyMode;
}

export const policyInUse = (project: Pick<ProjectProfile, "capabilityPolicy" | "autonomyMode">): ExecutionCapabilityPolicy =>
  project.capabilityPolicy ?? defaultCapabilityPolicyForMode(project.autonomyMode);

export type CommonChoice = Required<ChoiceForAll> & { policy: ExecutionCapabilityPolicy };

/** Whether he has set this for the project himself, so that a choice for all leaves it alone. One project alone is no exception. */
export const isSetApart = (project: Pick<ProjectProfile, "ownSettings">, setting: PressedSetting, projects: number): boolean =>
  projects > 1 && project.ownSettings?.includes(setting) === true;

/** The settings that most of these projects have in common, without those that he has set apart. There is at least one project. */
export function commonChoice(
  projects: readonly ProjectProfile[],
  night: OvernightMissionState | null | undefined,
  chosen: ChoiceForAll = {},
): CommonChoice {
  const most = <T>(setting: PressedSetting, valueOf: (project: ProjectProfile) => T, last: T | undefined, leastFirst: readonly T[]): T => {
    // Where the mode is set apart, much of the permission only follows from it.
    const follow = projects.filter(
      (p) => !isSetApart(p, setting, projects.length) && !(isPolicySetting(setting) && isSetApart(p, "autonomyMode", projects.length)),
    );
    if (follow.length === 0 && last !== undefined) return last;
    return commonOf((follow.length > 0 ? follow : projects).map(valueOf), last, leastFirst)!;
  };
  const policy = Object.fromEntries(
    POLICY_SETTINGS.map((key) => [
      key,
      most<unknown>(key, (p) => policyInUse(p)[key], chosen.policy?.[key], key === "defaultPermissionMode" ? PERMISSIONS : SWITCH),
    ]),
  ) as ExecutionCapabilityPolicy;
  return {
    autonomyMode: most("autonomyMode", (p) => modeWithoutNight(p, night), chosen.autonomyMode, MODES),
    designAutopilot: most<boolean>("designAutopilot", (p) => p.designAutopilot, chosen.designAutopilot, SWITCH),
    policy,
  };
}
