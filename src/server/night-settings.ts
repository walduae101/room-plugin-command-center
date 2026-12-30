import { execFile } from "node:child_process";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  DEFAULT_PHONE_PUSH_SETTINGS,
  type AutonomyMode,
  type NightChanges,
  type NightProjectSettings,
  type NightQuietHours,
  type PhonePushSettings,
  type ProjectProfile,
} from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { handOverReviews, publishSnapshot } from "./orchestrator";
import { isWithinQuietHours } from "./phone-push";
import { detectProjectVerifyCommands, listOwnChecks, setFoundChecks } from "./verification-harness";

/**
 * What a night changes in the owner's settings, and how it comes back. The mission keeps the value
 * from before and the one of the night. When the night is over, a value is put back only if it is
 * still the night's, so nothing the owner chose meanwhile is lost.
 */

export function runCmdBestEffort(
  bin: string,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const isWinCmdShim = process.platform === "win32" && /\.cmd$/i.test(bin);
      const execBin = isWinCmdShim ? "cmd.exe" : bin;
      const execArgs = isWinCmdShim ? ["/d", "/s", "/c", bin, ...args] : [...args];
      execFile(
        execBin,
        execArgs,
        {
          cwd: opts?.cwd,
          ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
          timeout: opts?.timeoutMs ?? 5000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        },
        (err, stdout, stderr) => {
          resolve({
            ok: !err,
            stdout: String(stdout ?? "").trim(),
            stderr: String(stderr ?? err?.message ?? "").trim(),
          });
        },
      );
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: String(err) });
    }
  });
}

/* ── Cloudroom's own settings: auto-compact and keep-awake ───────────────── */

type HostCli = (args: readonly string[]) => Promise<{ ok: boolean; stdout: string }>;

const roomCli: HostCli = (args) =>
  runCmdBestEffort(process.platform === "win32" ? "room-cli.cmd" : "room-cli", args, { timeoutMs: 5000 });
/** No test may touch the Cloudroom of the person who runs it: here everything is on already. */
const untouchedHost: HostCli = async ([setting]) => ({
  ok: true,
  stdout: JSON.stringify(setting === "keep-awake" ? { level: "working" } : { enabled: true }),
});
let hostCli: HostCli = process.env.VITEST ? untouchedHost : roomCli;

export function setHostCliForTests(cli: HostCli | null): void {
  hostCli = cli ?? untouchedHost;
}

const HOST_RETRY_MS = 10 * 60_000;
/** After so many failures the owner hears of it, and from then on it is tried once a day. */
const HOST_TRIES = 6;
const DAY_MS = 24 * 60 * 60_000;
let hostTries = 0;
let hostRetryAt = 0;
let hostWork: Promise<unknown> = Promise.resolve();

export function clearNightSettingsState(): void {
  hostTries = 0;
  hostRetryAt = 0;
}

/** One after the other: a night that ends at once must not switch off what its start is still switching on. */
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = hostWork.then(work);
  hostWork = run.catch(() => undefined);
  return run;
}

/** Null where Cloudroom does not say. */
export type HostSettings = {
  autoCompact: boolean | null;
  keepAwake: "always" | "working" | "off" | null;
};

async function askHost(setting: string): Promise<Record<string, unknown>> {
  const { ok, stdout } = await hostCli([setting, "status", "--json"]);
  if (!ok) return {};
  try {
    const answer: unknown = JSON.parse(stdout);
    return answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function readHost(): Promise<HostSettings> {
  const [compact, awake] = await Promise.all([askHost("auto-compact"), askHost("keep-awake")]);
  const level = String(awake.level ?? "").toLowerCase();
  return {
    autoCompact: typeof compact.enabled === "boolean" ? compact.enabled : null,
    keepAwake: level === "always" || level === "working" || level === "off" ? level : null,
  };
}

export const readHostSettings = (): Promise<HostSettings> => inTurn(readHost);

/** Turns on what is asked for, and answers with what Cloudroom says afterwards. */
export function turnOnHostSettings(want: { autoCompact: boolean; keepAwake: boolean }): Promise<HostSettings> {
  return inTurn(async () => {
    await Promise.all([
      want.autoCompact && hostCli(["auto-compact", "on"]),
      want.keepAwake && hostCli(["keep-awake", "level", "working", "--json"]),
    ]);
    return readHost();
  });
}

/** Keeps with the night what Cloudroom said. What is off after all needs no turning off later. */
export function noteHostSettings(db: ExecutiveCenterDb, night: number | null, host: HostSettings): void {
  const mission = db.getOvernightMission();
  if (mission?.startedAt !== night) return;
  db.updateOvernightMission(night, { keepAwakeStatus: host.keepAwake ?? "unknown" });
  if (!mission.changed) return;
  saveChanges(db, night, {
    ...mission.changed,
    autoCompact: mission.changed.autoCompact && host.autoCompact !== false,
    keepAwake: mission.changed.keepAwake && host.keepAwake !== "off",
  });
}

/** Turns off what the night had turned on. What the owner changed meanwhile stays; a failure is tried again. */
function putHostBack(room: RoomPluginApi, db: ExecutiveCenterDb, night: number | null, now: number): Promise<void> {
  return inTurn(async () => {
    const pending = () => {
      const mission = db.getOvernightMission();
      return mission?.startedAt === night && !mission.active ? mission.changed : null;
    };
    const changed = pending();
    if (!changed || !(changed.autoCompact || changed.keepAwake) || now < hostRetryAt) return;
    const host = await readHost();
    const stillOn = {
      autoCompact:
        changed.autoCompact &&
        host.autoCompact !== false &&
        !(host.autoCompact && (await hostCli(["auto-compact", "off"])).ok),
      keepAwake:
        changed.keepAwake &&
        (host.keepAwake === null ||
          (host.keepAwake === "working" && !(await hostCli(["keep-awake", "level", "off", "--json"])).ok)),
    };
    const left = pending();
    if (!left) return;
    saveChanges(db, night, { ...left, ...stillOn });
    const failed = stillOn.autoCompact || stillOn.keepAwake;
    hostTries = failed ? hostTries + 1 : 0;
    hostRetryAt = failed ? now + (hostTries < HOST_TRIES ? HOST_RETRY_MS : DAY_MS) : 0;
    if (hostTries !== HOST_TRIES) return;
    warnOwner(db, night, nameHostSettingsStillOn(db, stillOn));
    publishSnapshot(room, db);
  });
}

function nameHostSettingsStillOn(db: ExecutiveCenterDb, on: { autoCompact: boolean; keepAwake: boolean }): string {
  const say = sayInBoardLanguage(db);
  const names = [
    on.autoCompact && say("اختصار المحادثات الطويلة", "shortening long chats"),
    on.keepAwake && say("منع نوم الجهاز", "keeping this computer awake"),
  ]
    .filter(Boolean)
    .join(say(" و", " and "));
  return say(
    `أوقف من إعدادات Cloudroom، إن أردت، ما بقي مشغّلاً بعد الليل: ${names}.`,
    `If you like, turn off in the settings of Cloudroom what stayed on after the night: ${names}.`,
  );
}

/* ── Projects and phone ──────────────────────────────────────────────────── */

export const quietHoursOf = (settings: PhonePushSettings): NightQuietHours => ({
  quietHoursEnabled: settings.quietHoursEnabled ?? false,
  quietStartHour: settings.quietStartHour ?? DEFAULT_PHONE_PUSH_SETTINGS.quietStartHour ?? 23,
  quietEndHour: settings.quietEndHour ?? DEFAULT_PHONE_PUSH_SETTINGS.quietEndHour ?? 7,
});

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What a night needs that this project does not have yet. A fully autonomous one becomes active by itself. */
function listProjectChanges(project: ProjectProfile): NightChanges["projects"] {
  const night: NightProjectSettings = {};
  if (project.autonomyMode !== "full_autonomous") {
    night.autonomyMode = "full_autonomous";
    if (project.status !== "active") night.status = "active";
    if (!project.autoAdvancePipeline) night.autoAdvancePipeline = true;
  }
  if (!project.autopilotEnabled) night.autopilotEnabled = true;
  if (!project.autoResearchBeforeHuman) night.autoResearchBeforeHuman = true;
  if (!project.scheduledQaIntervalHours) night.scheduledQaIntervalHours = 2;
  if (!project.verifyCommands?.length) {
    const found = detectProjectVerifyCommands(project.sourcePath);
    if (found.length > 0) night.verifyCommands = found;
  }
  const settings: NightProjectSettings = { verifyCommands: [], scheduledQaIntervalHours: 0, ...project };
  const before = Object.fromEntries(
    Object.keys(night).map((key) => [key, settings[key as keyof NightProjectSettings]]),
  ) as NightProjectSettings;
  return Object.keys(night).length > 0 ? [{ projectId: project.projectId, before, night }] : [];
}

/** Everything a night will change in the owner's settings. It is stored before `applyNightSettings` runs. */
export function listNightChanges(
  db: ExecutiveCenterDb,
  projects: readonly ProjectProfile[],
  quietHours: NightQuietHours,
): Pick<NightChanges, "phone" | "projects"> {
  const before = quietHoursOf(db.getPhonePushSettings());
  return {
    phone: isSame(before, quietHours) ? null : { before, night: quietHours },
    projects: projects.flatMap(listProjectChanges),
  };
}

export function applyNightSettings(db: ExecutiveCenterDb, changed: NightChanges): void {
  if (changed.phone) db.setPhonePushSettings(changed.phone.night);
  for (const { projectId, before, night } of changed.projects) {
    db.updateProjectProfile({ projectId, ...night });
    if (night.verifyCommands) setFoundChecks(db, projectId, night.verifyCommands);
    if (before.autonomyMode) logMode(db, projectId, true);
  }
}

function logMode(db: ExecutiveCenterDb, projectId: string, starts: boolean): void {
  const say = sayInBoardLanguage(db);
  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: null,
    kind: starts ? "night_mode_given" : "night_mode_ended",
    summary: starts
      ? say("الليلة فقط يعمل فريق هذا المشروع وحده.", "For this night only, the team of this project works by itself.")
      : say("انتهى الليل، وعاد المشروع يسألك كما اخترت.", "The night is over, and the project asks you again the way you chose."),
  });
}

/** Chosen together with the mode of a project. */
const MODE_SETTINGS = new Set<string>(["autonomyMode", "status", "autoAdvancePipeline", "autopilotEnabled"]);

function putProjectBack(db: ExecutiveCenterDb, { projectId, before, night }: NightProject): void {
  const project = db.getProject(projectId);
  if (!project) return;
  // Another mode than the one of the night or the one before it is the owner's, with all that belongs to it.
  const ownMode =
    night.autonomyMode !== undefined &&
    project.autonomyMode !== night.autonomyMode &&
    project.autonomyMode !== before.autonomyMode;
  const now: NightProjectSettings = project;
  const back = Object.fromEntries(
    Object.entries(before).filter(([key]) => {
      if (ownMode && MODE_SETTINGS.has(key)) return false;
      // The owner chose the same commands himself meanwhile.
      if (key === "verifyCommands" && listOwnChecks(db, projectId).length > 0) return false;
      return isSame(now[key as keyof NightProjectSettings], night[key as keyof NightProjectSettings]);
    }),
  ) as NightProjectSettings;
  if (Object.keys(back).length === 0) return;
  db.updateProjectProfile({ projectId, ...back });
  if (back.autonomyMode) logMode(db, projectId, false);
}

function putPhoneBack(db: ExecutiveCenterDb, { before, night }: NonNullable<NightChanges["phone"]>): void {
  if (isSame(quietHoursOf(db.getPhonePushSettings()), night)) db.setPhonePushSettings(before);
}

function saveChanges(db: ExecutiveCenterDb, night: number | null, changed: NightChanges): void {
  const { phone, projects, autoCompact, keepAwake } = changed;
  db.updateOvernightMission(night, {
    changed: phone || projects.length > 0 || autoCompact || keepAwake ? changed : null,
  });
}

/** Adds something the owner should read about this night. */
function warnOwner(db: ExecutiveCenterDb, night: number | null, warning: string): void {
  const warnings = db.getOvernightMission()?.warnings ?? [];
  if (!warnings.includes(warning)) db.updateOvernightMission(night, { warnings: [...warnings, warning] });
}

/**
 * Puts the projects and the phone back after a night. The phone stays quiet until the quiet hours
 * that are running end, unless the owner is there.
 */
export function putBoardSettingsBack(db: ExecutiveCenterDb, now: number, ownerIsThere: boolean): void {
  const mission = db.getOvernightMission();
  if (!mission?.changed || mission.active) return;
  const { changed, startedAt } = mission;
  for (const change of changed.projects) putProjectBack(db, change);
  const phoneCanWait = !ownerIsThere && isWithinQuietHours(db.getPhonePushSettings(), now);
  if (changed.phone && !phoneCanWait) putPhoneBack(db, changed.phone);
  saveChanges(db, startedAt, { ...changed, projects: [], phone: phoneCanWait ? changed.phone : null });
}

/** Puts back everything the last night changed, as far as that is possible now. Called again until nothing is left. */
export function putNightSettingsBack(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  now: number,
  ownerIsThere = false,
): void {
  const projects = db.getOvernightMission()?.changed?.projects ?? [];
  putBoardSettingsBack(db, now, ownerIsThere);
  for (const { projectId } of projects) handOverReviews(room, db, projectId);
  const mission = db.getOvernightMission();
  if (!mission?.active && (mission?.changed?.autoCompact || mission?.changed?.keepAwake)) {
    void putHostBack(room, db, mission.startedAt, now).catch(() => undefined);
  }
}

export type NightProject = NightChanges["projects"][number];

/** What the end of this night will put back in a project. Null when no night runs, or it changed nothing there. */
export function nightProjectOf(db: ExecutiveCenterDb, projectId: string): NightProject | null {
  const mission = db.getOvernightMission();
  return (mission?.active && mission.changed?.projects.find((change) => change.projectId === projectId)) || null;
}

/**
 * For an undo: the end of the night will put back again what it was going to. When the night has ended
 * meanwhile, the answer is what the project has to go back to now.
 */
export function putNightProjectBack(db: ExecutiveCenterDb, was: NightProject): NightProjectSettings {
  const mission = db.getOvernightMission();
  if (!mission?.active || !mission.changed) {
    return Object.fromEntries(Object.entries(was.before).filter(([key]) => MODE_SETTINGS.has(key))) as NightProjectSettings;
  }
  saveNightProject(db, was);
  return {};
}

function saveNightProject(db: ExecutiveCenterDb, change: NightProject): void {
  const mission = db.getOvernightMission();
  if (!mission?.active || !mission.changed) return;
  const others = mission.changed.projects.filter((other) => other.projectId !== change.projectId);
  db.updateOvernightMission(mission.startedAt, { changed: { ...mission.changed, projects: [...others, change] } });
}

/** Whether the project works in the mode that this night has given it. His own comes back after the night. */
const hasNightsMode = ({ autonomyMode }: ProjectProfile, tonight: NightProject): boolean =>
  tonight.before.autonomyMode !== undefined && tonight.night.autonomyMode === autonomyMode;

/**
 * What a mode that he chooses changes in a project: in which it works from now on, and what the end of this
 * night will put back. Where the night has given it another one, his counts when the night is over.
 */
export function placeMode(
  project: ProjectProfile,
  tonight: NightProject | null,
  mode: AutonomyMode,
): { works: AutonomyMode; tonight: NightProject | null } {
  if (!tonight || tonight.night.autonomyMode === undefined) return { works: mode, tonight };
  if (hasNightsMode(project, tonight) && mode !== project.autonomyMode) {
    return { works: project.autonomyMode, tonight: { ...tonight, before: { ...tonight.before, autonomyMode: mode } } };
  }
  if (mode !== tonight.night.autonomyMode) return { works: mode, tonight };
  // He chose the mode of the night himself, so the end of the night does not take it back.
  const without = (settings: NightProjectSettings) =>
    Object.fromEntries(Object.entries(settings).filter(([key]) => !MODE_SETTINGS.has(key))) as NightProjectSettings;
  return { works: mode, tonight: { ...tonight, before: without(tonight.before), night: without(tonight.night) } };
}

/** What belongs to a mode in which the team starts work by itself. */
export type WorkSwitches = Pick<NightProjectSettings, "autoAdvancePipeline" | "autopilotEnabled">;

export function saveMode(db: ExecutiveCenterDb, projectId: string, mode: AutonomyMode, switches: WorkSwitches): void {
  const project = db.getProject(projectId);
  if (!project) return;
  const was = nightProjectOf(db, projectId);
  const { works, tonight } = placeMode(project, was, mode);
  if (tonight && tonight !== was) {
    const { autoAdvancePipeline, autopilotEnabled } = project;
    const own = { before: { ...tonight.before, ...switches }, night: { autoAdvancePipeline, autopilotEnabled, ...tonight.night } };
    saveNightProject(db, works === mode ? tonight : { ...tonight, ...own });
  }
  if (works === mode) db.updateProjectProfile({ projectId, autonomyMode: mode, ...switches });
}

/**
 * He wants less than the project works with now, and something more than he had before. The first holds at once.
 * If a night that gave it ends before the second counts, the project goes back to what it had.
 */
export function lowerMode(db: ExecutiveCenterDb, project: ProjectProfile, mode: AutonomyMode): void {
  const tonight = nightProjectOf(db, project.projectId);
  if (tonight && hasNightsMode(project, tonight)) saveNightProject(db, { ...tonight, night: { ...tonight.night, autonomyMode: mode } });
  db.updateProjectProfile({ projectId: project.projectId, autonomyMode: mode });
}
