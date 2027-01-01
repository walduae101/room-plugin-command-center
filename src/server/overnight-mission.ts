import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isParkedTask } from "../shared/governance-policy";
import { isolated } from "../shared/isolated";
import { planNight, quietTonight } from "../shared/overnight-scope";
import {
  computeProjectProgress,
  getUnmetDependencies,
  isBudgetPause,
  isMergeUnderWay,
  ownerTime,
  type MorningHandoverReport,
  type NightChanges,
  type OvernightMissionState,
  type TaskItem,
} from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { isDailyBudgetUsedUp } from "./cost-governor";
import type { ExecutiveCenterDb } from "./db";
import { isGenuineHumanWallText, questionAbout } from "./escalations";
import { withoutMerges } from "./merge-train";
import {
  announceMorningReport,
  buildMorningHandoverReport,
  clearMorningReportState,
  continueMorningChecks,
} from "./morning-report";
import {
  applyNightSettings,
  clearNightSettingsState,
  listNightChanges,
  noteHostSettings,
  putBoardSettingsBack,
  putNightSettingsBack,
  quietHoursOf,
  readHostSettings,
  runCmdBestEffort,
  turnOnHostSettings,
} from "./night-settings";
import { healFullAutonomousProjects, publishSnapshot } from "./orchestrator";
import { runPreflightSelfHeal } from "./preflight";
import { redactSensitiveText } from "./redaction";
import { HEAD_REFS, SAFETY_LIMITS, createSafetyCheckpoints, restoreProjectSafetyPoint } from "./safety-copies";
import { keepTeamActiveAndCollaborating } from "./team-orchestrator";
import { findNoModelReason } from "./unified-model-controller";

/** A night started shortly before the wake-up hour still gets this long. */
const MIN_NIGHT_MS = 30 * 60 * 1000;
const SHA40_RE = /^[0-9a-f]{40}$/i;

let starting: Promise<unknown> | null = null;

export function clearOvernightMissionState(): void {
  starting = null;
  clearNightSettingsState();
  clearMorningReportState();
}

function formatStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

/** The next time the clock shows this hour. */
function findWakeUp(startedAt: number, hour: number): number {
  const wake = new Date(startedAt);
  wake.setHours(hour, 0, 0, 0);
  if (wake.getTime() <= startedAt) wake.setDate(wake.getDate() + 1);
  return Math.max(wake.getTime(), startedAt + MIN_NIGHT_MS);
}

export type NightOptions = {
  projectIds?: string[];
  /** Also the projects that are not fully autonomous: they get full autonomy for this night only. */
  includeOthers?: boolean;
  wakeUpHour?: number;
  quietHoursEnabled?: boolean;
  quietStartHour?: number;
  quietEndHour?: number;
  enableAutoCompact?: boolean;
  now?: number;
};

/**
 * Starts a night: every project that works tonight gets a safety copy and the settings a night needs,
 * and its team gets to work. The night ends at `wakeAt` or when the owner stops it, and then puts back
 * what it changed (see `night-settings.ts`).
 */
export async function startOvernightMission(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: NightOptions = {},
): Promise<{ mission: OvernightMissionState }> {
  // A second start would replace the way back to before the night with one into the middle of it.
  if (starting || db.getOvernightMission()?.active) {
    throw new Error("NIGHT_ALREADY_ON: the overnight mode is on already.");
  }
  const start = startNight(room, db, opts);
  starting = start;
  try {
    return await start;
  } finally {
    if (starting === start) starting = null;
  }
}

async function startNight(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts: NightOptions,
): Promise<{ mission: OvernightMissionState }> {
  const clickedAt = Date.now();
  const say = sayInBoardLanguage(db);
  putBoardSettingsBack(db, opts.now ?? clickedAt, true);
  const findProjects = (withPoint?: ReadonlyMap<string, unknown>) => {
    const { runs } = planNight(db.listProjects(), db.getSnapshot().tasks, (p) => isDailyBudgetUsedUp(db, p), opts);
    const projects = withPoint ? runs.filter((p) => withPoint.has(p.projectId)) : runs;
    if (projects.length === 0) {
      throw new Error(
        "NIGHT_WITHOUT_PROJECTS: no project would work tonight. Give one a goal and full autonomy, or start the night on the board.",
      );
    }
    return projects;
  };
  const [points, before] = await Promise.all([
    createSafetyCheckpoints(
      room,
      db,
      findProjects().map((p) => p.projectId),
      "pre_overnight",
      clickedAt + SAFETY_LIMITS.timeoutMs,
    ),
    readHostSettings(),
    runPreflightSelfHeal(room, db),
  ]);

  // The owner may have paused or changed a project meanwhile. From here on nothing waits until the night is stored.
  const now = opts.now ?? Date.now();
  const projects = findProjects(points);
  const own = quietHoursOf(db.getPhonePushSettings());
  const quietHours = own.quietHoursEnabled
    ? quietTonight(own, opts.quietEndHour ?? own.quietEndHour)
    : {
        quietHoursEnabled: opts.quietHoursEnabled ?? true,
        quietStartHour: opts.quietStartHour ?? own.quietStartHour,
        quietEndHour: opts.quietEndHour ?? own.quietEndHour,
      };
  const wakeUpHour = opts.wakeUpHour ?? quietHours.quietEndHour;
  const wants = {
    autoCompact: opts.enableAutoCompact !== false && before.autoCompact === false,
    keepAwake: before.keepAwake === "off",
  };
  const left = db.getOvernightMission()?.changed;
  const changed: NightChanges = {
    ...listNightChanges(db, projects, quietHours),
    // What the last night turned on and could not turn off yet is this night's to turn off.
    autoCompact: wants.autoCompact || left?.autoCompact === true,
    keepAwake: wants.keepAwake || left?.keepAwake === true,
  };
  const snap = db.getSnapshot();
  const wakeAt = findWakeUp(now, wakeUpHour);
  // A folder that is empty or not here has nothing to lose, and the copy of a very large one goes on by itself.
  const uncopied = projects.filter(({ projectId }) => {
    const { ok, problem } = points.get(projectId)!;
    return !ok && problem !== "no_folder" && problem !== "empty_folder" && problem !== "still_saving";
  });
  const more = uncopied.length > 6 ? uncopied.length - 6 : "";
  const mission: OvernightMissionState = {
    active: true,
    startedAt: now,
    endedAt: null,
    wakeAt,
    changed,
    warnings: [
      ...(findNoModelReason(db, now)?.needsOwner
        ? [say("لم يكن أي نموذج جاهزاً عند بداية الليل.", "No model was ready when the night began.")]
        : []),
      ...(uncopied.length > 0
        ? [
            say(
              `لم تُحفظ نسخة قبل الليل من: ${uncopied.slice(0, 6).map((p) => isolated(p.name)).join("، ")}${more && `، وغيرها (${more})`}.`,
              `No copy was saved before the night of: ${uncopied.slice(0, 6).map((p) => isolated(p.name)).join(", ")}${more && `, and ${more} more`}.`,
            ),
          ]
        : []),
    ],
    wakeUpHour,
    keepAwakeStatus: before.keepAwake ?? "unknown",
    autoCompactEnabled: opts.enableAutoCompact !== false,
    ...quietHours,
    projectIds: projects.map((p) => p.projectId),
    checkpoints: projects.map((project) => {
      const point = points.get(project.projectId)!;
      const progress = computeProjectProgress(project.projectId, snap.tasks, snap.subtasks);
      return {
        projectId: project.projectId,
        projectName: project.name,
        checkpointRef: point.checkpointRef,
        checkpointSha: point.checkpointSha,
        dirtyCheckpointRef: point.dirtyCheckpointRef,
        verifyCommandsBootstrapped:
          changed.projects.find((c) => c.projectId === project.projectId)?.night.verifyCommands ?? [],
        startedDoneCount: progress.doneTasks,
        startedTotalCount: progress.totalTasks,
      };
    }),
    providerFailovers: 0,
    autoDecomposedTasks: 0,
    morningPushSentAt: null,
  };
  // The report of the last night goes: its way back leads to before that night, and this one gets its own.
  db.setMorningHandover(null);
  db.setOvernightMission(mission);
  applyNightSettings(db, changed);
  const until = ownerTime(wakeAt, wakeAt, db.getLocale());
  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: null,
    kind: "overnight_mission_started",
    summary: `${db.viaLocalCall("Overnight mode started", "بدأ الوضع الليلي")}. ${say(
      `المشاريع: ${projects.length}. ينتهي عند ${until}.`,
      `Projects: ${projects.length}. It ends at ${until}.`,
    )}`,
  });
  publishSnapshot(room, db);
  void wakeTeams(room, db, mission).catch(() => undefined);

  void prepareHost(room, db, now, wants).catch(() => undefined);
  return { mission };
}

/** In the background: Cloudroom's commands can take seconds, and the night is on already. */
async function prepareHost(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  night: number,
  wants: { autoCompact: boolean; keepAwake: boolean },
): Promise<void> {
  if (!wants.autoCompact && !wants.keepAwake) return;
  noteHostSettings(db, night, await turnOnHostSettings(wants));
  publishSnapshot(room, db);
}

/** The first tasks start now instead of at the next look of the watchdog. */
async function wakeTeams(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  { startedAt, projectIds }: OvernightMissionState,
): Promise<void> {
  for (const projectId of projectIds) {
    const mission = db.getOvernightMission();
    if (!mission?.active || mission.startedAt !== startedAt) return;
    await healFullAutonomousProjects(room, db, { projectId }).catch(() => undefined);
    await keepTeamActiveAndCollaborating(room, db, projectId).catch(() => undefined);
  }
  publishSnapshot(room, db);
}

function endNight(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  mission: OvernightMissionState,
  now: number,
  ownerIsThere: boolean,
): void {
  db.updateOvernightMission(mission.startedAt, { active: false, endedAt: now });
  putNightSettingsBack(room, db, now, ownerIsThere);
  const say = sayInBoardLanguage(db);
  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: null,
    kind: "overnight_mission_stopped",
    summary: ownerIsThere
      ? db.viaLocalCall("Overnight mode ended", "انتهى الوضع الليلي")
      : say("انتهى الوضع الليلي في موعده.", "Overnight mode ended at its time."),
  });
}

/** Ends the night at once. The final checks of its report go on in the background. */
export async function stopOvernightMission(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts?: { generateHandover?: boolean; now?: number },
): Promise<{
  mission: OvernightMissionState | null;
  handover: MorningHandoverReport | null;
}> {
  // A night that is just starting is ended too, as soon as it can be.
  await starting?.catch(() => undefined);
  const now = opts?.now ?? Date.now();
  const mission = db.getOvernightMission();
  if (mission?.active) endNight(room, db, mission, now, true);
  const handover =
    opts?.generateHandover !== false
      ? buildMorningHandoverReport(room, db, { checks: true, now })
      : db.getMorningHandover();
  publishSnapshot(room, db);
  return { mission: db.getOvernightMission(), handover };
}

/**
 * Every look of the watchdog: ends the night at its time, also when the computer slept through it, and
 * tells the owner once when nothing is left that a team could finish without him. After the night it
 * goes on with what could not be put back or checked yet, for example because of a restart.
 */
export async function tickOvernightMissionLifecycle(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  now = Date.now(),
): Promise<{ handoverTriggered: boolean; reason?: "all_done" | "wake_up_hour" }> {
  const mission = db.getOvernightMission();
  if (!mission?.active) {
    putNightSettingsBack(room, db, now);
    continueMorningChecks(room, db);
    return { handoverTriggered: false };
  }
  const startedAt = mission.startedAt ?? now;
  const isOver = now >= (mission.wakeAt ?? findWakeUp(startedAt, mission.wakeUpHour));
  if (!isOver && (mission.morningPushSentAt || !isNightsWorkDone(db, mission, now))) {
    continueMorningChecks(room, db);
    return { handoverTriggered: false };
  }

  const reason = isOver ? "wake_up_hour" : "all_done";
  const told = mission.morningPushSentAt ? db.getMorningHandover() : null;
  if (isOver) endNight(room, db, mission, now, false);
  const report = buildMorningHandoverReport(room, db, { checks: true, now });
  const handoverTriggered = !told || countNews(told) !== countNews(report);
  if (handoverTriggered) {
    db.updateOvernightMission(mission.startedAt, { morningPushSentAt: now });
    announceMorningReport(room, db, report, reason);
  }
  publishSnapshot(room, db);
  return { handoverTriggered, reason };
}

/** What the owner is told about: a report with the same numbers is no news. */
const countNews = (report: MorningHandoverReport): string =>
  [
    report.totalCompletedOvernight,
    report.totalMergedOvernight,
    ...report.projects.map((p) => p.openIssueCount),
  ].join();

/** Every open task of tonight waits for the owner, was put aside, or builds on such a task. */
function isNightsWorkDone(db: ExecutiveCenterDb, mission: OvernightMissionState, now: number): boolean {
  const tasks = new Map<string, TaskItem>();
  for (const projectId of mission.projectIds) {
    const project = db.getProject(projectId);
    if (!project || project.hidden || (project.pausedByOwner && !isBudgetPause(project))) continue;
    for (const task of db.listProjectTasks(projectId)) tasks.set(task.id, task);
  }
  const isAskedAbout = (task: TaskItem): boolean => {
    const obstacle = db.findOpenEscalationByTask(task.id);
    return obstacle !== null && (obstacle.level === "human" || questionAbout(db, task.id) !== null);
  };
  const waitsForOwner = (task: TaskItem): boolean =>
    task.ownerKind !== "agent" ||
    isParkedTask(task) ||
    (task.stage === "review" && task.reviewLane === "owner") ||
    (task.stage === "blocked" &&
      isGenuineHumanWallText(`${task.title}\n${task.blockedReason}\n${task.criticSummary}`)) ||
    isAskedAbout(task) ||
    db.findOpenTakeoverByTask(task.id) !== null;
  const known = new Map<string, boolean>();
  const isStuck = (task: TaskItem): boolean => {
    const answer = known.get(task.id);
    if (answer !== undefined) return answer;
    known.set(task.id, false);
    const stuck =
      waitsForOwner(task) ||
      (task.stage === "backlog" && getUnmetDependencies(task, tasks).some((id) => isStuck(tasks.get(id)!)));
    known.set(task.id, stuck);
    return stuck;
  };
  const ofAgents = [...tasks.values()].filter((t) => t.ownerKind === "agent");
  const isOpen = (t: TaskItem) => t.stage !== "done" || isMergeUnderWay(t.mergeStatus);
  if (ofAgents.length === 0 || !ofAgents.filter(isOpen).every(isStuck)) return false;
  const doneBefore = mission.checkpoints.reduce((sum, c) => sum + c.startedDoneCount, 0);
  const doneNow = [...tasks.values()].filter((t) => t.stage === "done").length;
  return doneNow > doneBefore || now - (mission.startedAt ?? now) >= MIN_NIGHT_MS;
}

/** Rollback git commands get a long limit: killing `git reset` midway would leave a half-written tree. */
const ROLLBACK_GIT_TIMEOUT_MS = 120_000;
/** He waits for the number before he decides. */
const PREVIEW_TIMEOUT_MS = 20_000;

/** The way back of a project; its commit when it uses Git, else a copy in the plugin's folder. */
const pointBeforeNight = (db: ExecutiveCenterDb, projectId: string) =>
  db.getOvernightMission()?.checkpoints.find((c) => c.projectId === projectId);

/**
 * What a return to before the night would undo: the number of files that are different now, or null when they
 * could not be counted. Files made since then stay in a project whose copy is in the plugin's folder.
 */
export async function previewOvernightRollback(
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<{ changedFiles: number | null; newFilesStay: boolean }> {
  const cp = pointBeforeNight(db, projectId);
  const cwd = db.getProject(projectId)?.sourcePath;
  if (cp?.checkpointRef && !cp.checkpointSha) return { changedFiles: null, newFilesStay: true };
  if (!cp?.checkpointSha || !cwd) return { changedFiles: null, newFilesStay: false };
  const folder = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-night-"));
  try {
    // A copy of his index, so that his own stays as it is and only changed files have to be read.
    const env = { GIT_INDEX_FILE: path.join(folder, "index") };
    const git = (args: string[], own?: typeof env) =>
      runCmdBestEffort("git", args, { cwd, env: own, timeoutMs: PREVIEW_TIMEOUT_MS });
    const index = await git(["rev-parse", "--git-path", "index"]);
    await fsp.copyFile(path.resolve(cwd, index.stdout), env.GIT_INDEX_FILE).catch(() => undefined);
    const read = await git(["read-tree", "--reset", cp.dirtyCheckpointRef ?? cp.checkpointSha], env);
    const list = await git(["ls-files", "-z", "-m", "-d", "-o", "--exclude-standard", "--", ":/"], env);
    if (!read.ok || !list.ok) return { changedFiles: null, newFilesStay: false };
    // A folder in the list is a repository of its own, which stays as it is.
    const names = new Set(list.stdout.split("\0").filter((name) => name && !name.endsWith("/")));
    return { changedFiles: names.size, newFilesStay: false };
  } finally {
    await fsp.rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

type RollbackResult = {
  ok: boolean;
  restoredSha: string | null;
  stashedRef: string | null;
  previousHeadRef: string | null;
  message: string;
};

/** Takes a project back to before the night. A merge or check that is under way there ends first. */
export function rollbackProjectToOvernightCheckpoint(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<RollbackResult> {
  const cwd = db.getProject(projectId)?.sourcePath;
  const cp = pointBeforeNight(db, projectId);
  const rollBack = async (): Promise<RollbackResult> => {
    if (!cp?.checkpointRef || cp.checkpointSha) return resetToOvernightCheckpoint(room, db, projectId);
    const pointId = cp.checkpointRef.slice(HEAD_REFS.length);
    const { ok, message } = await restoreProjectSafetyPoint(room, db, projectId, "private", pointId);
    return { ok, message, restoredSha: null, stashedRef: null, previousHeadRef: null };
  };
  return cwd ? withoutMerges(projectId, cwd, rollBack) : rollBack();
}

/**
 * Rolls a project back to the commit saved before the overnight mission, with the edits that were not
 * committed at that time.
 * Nothing is lost: uncommitted edits (tracked and untracked) and the commits being left
 * are pinned under `refs/executive-center/pre-rollback/` first. If any of that cannot be
 * confirmed, nothing is reset.
 */
async function resetToOvernightCheckpoint(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<RollbackResult> {
  const say = sayInBoardLanguage(db);
  let stashedRef: string | null = null;
  let previousHeadRef: string | null = null;
  const fail = (why: string, message: string): RollbackResult => {
    room.log.warn(`No return to before the night for ${projectId}: ${redactSensitiveText(why).slice(0, 300)}`);
    return { ok: false, restoredSha: null, stashedRef, previousHeadRef, message };
  };
  const NOT_SAVED = say(
    "تعذّر حفظ نسخة مما في المشروع الآن، فلم يتغيّر شيء.",
    "What is in the project now could not be saved first, so nothing was changed.",
  );

  const project = db.getProject(projectId);
  if (!project?.sourcePath || !fs.existsSync(project.sourcePath)) {
    return fail(
      "no folder",
      say(
        "مجلد هذا المشروع غير موجود على هذا الجهاز، فلم يتغيّر شيء.",
        "The folder of this project is not on this computer, so nothing was changed.",
      ),
    );
  }
  const cwd = project.sourcePath;
  const git = (...args: string[]) =>
    runCmdBestEffort("git", args, { cwd, timeoutMs: ROLLBACK_GIT_TIMEOUT_MS });

  // A mission that lists this project but saved no commit has no "before the night" point;
  // a later checkpoint from project memory would silently restore the wrong state.
  const cp = pointBeforeNight(db, projectId);
  const targetSha = cp ? cp.checkpointSha : (db.getProjectMemory(projectId)?.checkpointSha ?? null);
  if (!targetSha || !SHA40_RE.test(targetSha)) {
    return fail(
      "no commit was saved",
      say(
        "لا توجد نسخة لهذا المشروع من قبل الليل، فلم يتغيّر شيء.",
        "There is no copy of this project from before the night, so nothing was changed.",
      ),
    );
  }

  const inside = await git("rev-parse", "--is-inside-work-tree");
  const head = await git("rev-parse", "HEAD");
  if (!inside.ok || inside.stdout !== "true" || !head.ok || !SHA40_RE.test(head.stdout)) {
    return fail(inside.stderr || head.stderr || "no commit here", NOT_SAVED);
  }

  const refBase = `refs/executive-center/pre-rollback/${formatStamp()}`;
  if (head.stdout !== targetSha) {
    const headRef = `${refBase}-head`;
    const pinned = await git("update-ref", headRef, head.stdout);
    if (!pinned.ok) return fail(pinned.stderr, NOT_SAVED);
    previousHeadRef = headRef;
  }

  const dirty = await git("status", "--porcelain", "-u");
  if (!dirty.ok) return fail(dirty.stderr, NOT_SAVED);
  let isPutAside = false;
  /** With files that Git does not know yet, saving takes them out of the folder. */
  const stopAndPutBack = async (why: string, message: string) => {
    if (!isPutAside || (await git("stash", "pop", "--index")).ok) return fail(why, message);
    return fail(
      why,
      say(
        "لم يرجع المشروع، وما لم يُحفظ فيه خرج من مجلده. نسخته محفوظة، فاطلب من فريقك أن يعيده.",
        "The project did not go back, and what was not saved in it left its folder. A copy is kept: ask your team to bring it back.",
      ),
    );
  };
  if (dirty.stdout.length > 0) {
    const label = "executive-center-pre-overnight-rollback";
    let saved = "stash@{0}";
    if (dirty.stdout.split(/\r?\n/).some((line) => line.startsWith("?? "))) {
      const push = await git("stash", "push", "-u", "-m", label);
      if (!push.ok) return fail(push.stderr, NOT_SAVED);
      isPutAside = true;
    } else {
      const stash = await git("stash", "create", label);
      if (!stash.ok || !SHA40_RE.test(stash.stdout)) return fail(stash.stderr, NOT_SAVED);
      saved = stash.stdout;
    }
    const pinned = await git("update-ref", refBase, saved);
    if (!pinned.ok) return stopAndPutBack(pinned.stderr, NOT_SAVED);
    stashedRef = refBase;
  }

  const reset = await git("reset", "--hard", targetSha);
  if (!reset.ok) {
    return stopAndPutBack(
      reset.stderr,
      say(
        "لم يرجع المشروع إلى ما قبل الليل. ما كان فيه محفوظ.",
        "The project did not go back to before the night. What was in it is kept.",
      ),
    );
  }

  // What he had not committed when the night began belongs to "before the night" as well.
  const draft = cp?.dirtyCheckpointRef;
  const isDraftBack = !draft || (await git("checkout", draft, "--", ".")).ok;
  if (draft) await git("reset", "-q");

  const message = [
    say("رجع المشروع إلى ما كان عليه قبل الليل.", "The project is back as it was before the night."),
    !isDraftBack &&
      say(
        "ما لم يكن محفوظاً فيه حينها لم يعد، ونسخته محفوظة.",
        "What was not saved in it at that time is not back; a copy of it is kept.",
      ),
    (stashedRef || previousHeadRef) &&
      say("يحتفظ فريقك بنسخة مما كان فيه.", "Your team keeps a copy of what was in it."),
  ]
    .filter(Boolean)
    .join(" ");
  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: null,
    kind: "overnight_checkpoint_rolled_back",
    summary: message,
  });
  publishSnapshot(room, db);
  return { ok: true, restoredSha: targetSha, stashedRef, previousHeadRef, message };
}
