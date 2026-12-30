import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { taskName } from "../shared/governance-policy";
import { isolated } from "../shared/isolated";
import type { MergeQueueItem } from "../shared/ui-model";
import { sayInBoardLanguage, type Say } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { hasCommits } from "./git";
import { callOffHandBack } from "./hand-back";
import { mergeHandlers } from "./merge-handlers";
import { createProjectSafetyCheckpoint } from "./project-memory";
import { captureLessonFromFailure } from "./project-playbook";
import { sendPhonePushAlert } from "./phone-push";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";
import { recordChangeRequest, repairLimit } from "./review-rounds";
import { sendScreenNotice } from "./screen-notice";
import {
  detectProjectVerifyCommands,
  listOwnChecks,
  passedInReview,
  runProjectVerificationHarness,
  type HarnessRunResult,
} from "./verification-harness";
import { hydrateTaskEnvironmentFromThread } from "./workspaces";

const CONFLICT_RESOLVER_STALE_MS = 15 * 60 * 1000;
/** Finished work waits for its Conflict Resolver, so one that does not end is stopped after this long. */
const CONFLICT_RESOLVER_LIMIT_MS = 60 * 60_000;
/** Merging and undoing touch the working tree; a kill half way through is worse than a slow run. */
const MERGE_GIT_TIMEOUT_MS = 180_000;
/** A `merging` item this old that no run owns was cut off by a reload, and its git process is gone. */
const INTERRUPTED_MERGE_MS = MERGE_GIT_TIMEOUT_MS + 2 * 60_000;
/** Something in the project folder may block a merge this long before anybody hears about it. */
const WAITING_NOTICE_MS = 10 * 60_000;
/** The longest pause between two tries to commit a worktree. Each try costs a model call for its message. */
const MAX_COMMIT_PAUSE_MS = 30 * 60_000;
/** Git works in the background here: a mere look takes no lock, and nothing waits for a password. */
const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
/** Another Git process holds the folder, usually for a moment. */
const GIT_LOCKED_RE = /\.git[\\/][^\n]*\.lock\b|cannot lock ref/i;
const LOCK_PAUSES_MS = [1_000, 3_000];
/** Windows does not let Git replace a file that another program keeps open. */
const FILE_IN_USE_RE =
  /(?:unable to (?:unlink old|create file) '?|open\(")([^'"\n]+?)['"]?\)?: (?:Invalid argument|Permission denied|Device or resource busy)/i;
/** Git refused before it began. After any other failure some files may be written already. */
const NOTHING_WRITTEN_RE = /would be (?:overwritten|removed)|would lose untracked|not uptodate|in the middle of/i;
/** Settings, not data: the content is kept in memory during a merge. */
const MAX_REMEMBERED_BYTES = 64 * 1024 * 1024;
/** What Git keeps in its folder while a merge, cherry-pick, revert or rebase is open. */
export const OPEN_REBASE = ["rebase-merge", "rebase-apply"];
const OPEN_GIT_WORK = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", ...OPEN_REBASE];
export const BRANCHES = "refs/heads/";

type MergeTrainResult = { merged: string[]; conflicted: string[]; failed: string[] };
type MergeStep = {
  outcome: "merged" | "conflicted" | "failed" | "waiting";
  /** Merged, and the checks found in the project still have to run on it. */
  unverified?: boolean;
  /** The project folder takes no merge now, so whatever waits for the same reason need not be tried either. */
  folderIsBusy?: boolean;
};
type FailedCheck = { command: string; output: string };
type GitResult = { ok: boolean; stdout: string; stderr: string; timedOut: boolean };
/** `branch` is null while HEAD is detached; `tips` holds the commit of every local branch. */
export type Folder = Repository & { branch: string | null; head: string; tips: Map<string, string> };
/** A task's own folder, and the commit that it stands on. */
export type Worktree = Folder & { commit: string; isProjectFolder: boolean; isForeign: boolean };
/** The commit a branch stood on when its merge began. */
type Work = { branch: string; tip: string };
/** `after` is null when newer commits already lie on top of the merge. */
type Merged = { target: string; before: string; after: string | null; isNew: boolean };
type Hold = {
  reason: string;
  /** What tells two holds with the same reason apart, such as the branches, which the reason does not name. */
  state?: string;
  forGm: string;
  /** Git certainly merged nothing, so the item starts from scratch next time. */
  nothingMerged?: boolean;
  /** The branch may have to change, so the finished task may go back to work because of this. */
  mayGoBack?: boolean;
};
type MergeTry =
  | ({ kind: "merged" } & Merged)
  | {
      kind: "conflict";
      target: string;
      files: string[];
      stuck: string | null;
      /** The task's own worktree is the one with the unfinished merge or rebase. */
      inWorktree?: boolean;
    }
  | { kind: "refused"; target: string; why: string; forGm: string }
  | { kind: "hold"; hold: Hold };
type Verdict =
  | { kind: "keep"; note: string; failing: FailedCheck | null; checked: boolean }
  | { kind: "reject"; note: string; undo: MergeUndo; failing: FailedCheck }
  | { kind: "hold"; hold: Hold };
/** `folder` is the working tree that it changes, or empty when the project has no folder. */
type TrainRun = { stop: AbortController; folder: string; done: Promise<MergeTrainResult> };
type Train = {
  room: RoomPluginApi;
  db: ExecutiveCenterDb;
  project: NonNullable<ReturnType<ExecutiveCenterDb["getProject"]>>;
  cwd: string;
  signal: AbortSignal;
  now: number;
};

/** One run per project; whatever is queued meanwhile joins it. */
const trainRuns = new Map<string, TrainRun>();
const informingChecks = new Map<
  string,
  { key: string; stop: AbortController; result: Promise<HarnessRunResult> }
>();

export { registerMergeReopenHandler } from "./merge-handlers";
export { hydrateTaskEnvironmentFromThread } from "./workspaces";

/** The plugin was shut down, so this run must not write or start anything more. */
class TrainStopped extends Error {}

/** Plugin shutdown: runs end at their next step and running checks are stopped. The queue rows stay. */
export function clearMergeTrainState(): void {
  for (const run of trainRuns.values()) run.stop.abort();
  void stopInformingChecks();
}

/** A stop of the project ends its merges the same way. The watchdog goes on with them after the pause. */
export function stopMerges(db: ExecutiveCenterDb, projectId: string): void {
  trainRuns.get(projectId)?.stop.abort();
  const cwd = db.getProject(projectId)?.sourcePath;
  if (cwd) void stopInformingChecks(workingTreeOf(cwd));
}

/**
 * Puts a branch back on the train once its Conflict Resolver has ended, well or not. The next merge
 * shows whether the conflict is gone, and the Project GM hears about it if it is not.
 */
function requeueAfterResolver(db: ExecutiveCenterDb, item: MergeQueueItem, isSolved: boolean): void {
  const say = sayInBoardLanguage(db);
  const summary = isSolved
    ? say("انتهى حل التعارض، ويدخل العمل المشروع الآن.", "The clash is dealt with, and the work goes into the project now.")
    : say("لم يكمل الوكيل حل التعارض، فيحاول العمل دخول المشروع من جديد.", "The agent did not finish with the clash, so the work tries to go into the project again.");
  db.updateMergeItem(item.id, { status: "queued", resolverThreadId: null, lastError: summary });
  db.logActivity({
    projectId: item.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_builder",
    kind: "merge_conflict_requeued",
    summary,
  });
}

/** Ends a Conflict Resolver and what it started. Stopping a chat takes a while, so nobody waits for it. */
function stopResolverThread(room: RoomPluginApi, threadId: string): void {
  void import("./orchestrator")
    .then(({ stopThreadTree }) => stopThreadTree(room, threadId))
    .catch(() => undefined);
}

/** A task that goes back to work needs its worktree for itself. */
export function stopConflictResolver(room: RoomPluginApi, db: ExecutiveCenterDb, taskId: string): void {
  const threadId = db.findActiveMergeForTask(taskId)?.resolverThreadId;
  if (threadId) stopResolverThread(room, threadId);
}

/** Called when a thread finished or failed. Returns false when it was not a Conflict Resolver. */
export function handleConflictResolverEnded(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  threadId: string,
  errorText?: string | null,
): boolean {
  const item = db.findMergeByResolverThreadId(threadId);
  if (!item) return false;
  if (errorText) {
    room.log.warn(`Solving the conflict of ${item.branchName} failed: ${redactSensitiveText(errorText).slice(0, 200)}`);
  }
  requeueAfterResolver(db, item, !errorText);
  // The stop of the project broke it off, so that try does not count. The watchdog goes on after the pause.
  if (db.getProject(item.projectId)?.pausedByOwner) {
    db.updateMergeItem(item.id, { attempts: Math.max(0, item.attempts - 1) });
  } else {
    startMergeTrain(room, db, item.projectId);
  }
  return true;
}

/** Watchdog helper: goes on with conflicts whose resolver thread is gone, has stopped or does not end. */
export async function recoverStaleConflictResolvers(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): Promise<string[]> {
  const stuck = db
    .listOpenMergeItems(projectId)
    .filter((m) => m.status === "resolving_conflict" && now - m.updatedAt >= CONFLICT_RESOLVER_STALE_MS);
  const recovered: string[] = [];
  if (stuck.length === 0) return recovered;
  const { probeThreadLiveness } = await import("./orchestrator");
  for (const item of stuck) {
    const { state } = await probeThreadLiveness(room, item.resolverThreadId);
    if (state !== "dead" && now - item.updatedAt < CONFLICT_RESOLVER_LIMIT_MS) continue;
    // It may have ended, or its task may have gone back to work, during the look.
    const row = db.getMergeItem(item.id);
    if (row?.status !== "resolving_conflict" || row.resolverThreadId !== item.resolverThreadId) continue;
    if (state !== "dead" && item.resolverThreadId) stopResolverThread(room, item.resolverThreadId);
    requeueAfterResolver(db, item, false);
    recovered.push(item.id);
  }
  if (recovered.length > 0) startMergeTrain(room, db, projectId);
  return recovered;
}

export function runGit(cwd: string, args: readonly string[], timeoutMs = 30_000, input?: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, ...GIT_ENV },
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? "").trim();
        const said = String(stderr ?? "").trim();
        if (!err) {
          resolve({ ok: true, stdout: out, stderr: said, timedOut: false });
          return;
        }
        // A command that ran too long and one that never started say nothing themselves.
        const { code, killed } = err as { code?: unknown; killed?: boolean };
        const timedOut = killed === true && code == null;
        const why = timedOut
          ? `git ${args[0]} did not finish within ${Math.round(timeoutMs / 1000)} seconds`
          : err.message;
        resolve({ ok: false, stdout: out, stderr: said || (out && !timedOut ? "" : why), timedOut });
      },
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** For commands that change the folder: another Git process may hold it for a moment. */
async function runGitPatiently(train: Train, args: readonly string[]): Promise<GitResult> {
  let res = await runGit(train.cwd, args, MERGE_GIT_TIMEOUT_MS);
  for (const pause of LOCK_PAUSES_MS) {
    if (res.ok || !GIT_LOCKED_RE.test(res.stderr) || train.signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, pause));
    if (train.signal.aborted) break;
    res = await runGit(train.cwd, args, MERGE_GIT_TIMEOUT_MS);
  }
  return res;
}

export const namesIn = (listed: GitResult): string[] => listed.stdout.split("\0").filter(Boolean);

/** Whether `whole` has the commit `work` in its history. Also false when Git cannot tell. */
export async function isInside(cwd: string, work: string, whole: string): Promise<boolean> {
  return (await runGit(cwd, ["merge-base", "--is-ancestor", work, whole])).ok;
}

/** `commonDir` is the same for a repository and all of its worktrees. */
type Repository = { top: string; gitDir: string; commonDir: string };

/** Root and Git folder of a repository never move while they exist. */
const repositories = new Map<string, Repository>();

async function findRepository(cwd: string): Promise<Repository | { said: string }> {
  const known = repositories.get(cwd);
  if (known && fs.existsSync(known.gitDir)) return known;
  const place = await runGit(cwd, ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"]);
  const [top, gitDir, common] = place.stdout.split(/\r?\n/);
  if (!place.ok || !top || !gitDir || !common) return { said: place.stderr };
  const found = { top, gitDir, commonDir: path.resolve(cwd, common) };
  repositories.set(cwd, found);
  return found;
}

/** One spelling per folder: a link, a short name or another case can lead to the same one. */
function realFolder(folder: string): string {
  try {
    return fs.realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** The folder whose files a merge changes. Two projects can share one, or stand in two parts of it. */
function workingTreeOf(cwd: string): string {
  const start = realFolder(cwd);
  let folder = start;
  while (!fs.existsSync(path.join(folder, ".git"))) {
    const parent = path.dirname(folder);
    if (parent === folder) return start;
    folder = parent;
  }
  return folder;
}

/** Where a project folder stands right now, or what Git says when it cannot tell. */
export async function readFolder(cwd: string): Promise<Folder | { said: string }> {
  const repository = await findRepository(cwd);
  if ("said" in repository) return repository;
  const refs = await runGit(cwd, ["for-each-ref", "--format=%(HEAD)%(objectname) %(refname)", BRANCHES]);
  if (!refs.ok) return { said: refs.stderr };
  const tips = new Map<string, string>();
  let branch: string | null = null;
  for (const [, mark, tip, name] of refs.stdout.matchAll(/^([* ]?)([0-9a-f]+) refs\/heads\/(.+?)\r?$/gm)) {
    tips.set(name!, tip!);
    if (mark === "*") branch = name!;
  }
  return { ...repository, branch, head: (branch && tips.get(branch)) || "", tips };
}

/** The commit that a merge which is still open in the folder brings in. */
function openMergeIn(folder: Folder): string | null {
  try {
    return fs.readFileSync(path.join(folder.gitDir, "MERGE_HEAD"), "utf8").trim();
  } catch {
    return null;
  }
}

/** For work that needs a change before it can be merged. */
const DECIDE =
  "Decide the next step yourself: send the task back with hq_gm_review_task request_revision, or plan the fix as a new task.";

/** Tells the Project GM about a merge that needs a decision. Best effort: the queue row keeps the facts. */
async function reportMergeToProjectGm(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  report: { projectId: string; taskId: string; text: string },
): Promise<boolean> {
  if (typeof room.sdk?.threads?.send !== "function") return false;
  try {
    const { ensureProjectGmThread } = await import("./orchestrator");
    const gm = await ensureProjectGmThread(room, db, report.projectId);
    const title = db.getTask(report.taskId)?.title ?? report.taskId;
    await room.sdk.threads.send({
      threadId: gm.threadId,
      mode: "auto",
      input: [
        {
          type: "text",
          text: [
            `[MERGE TRAIN] Task ${report.taskId}: ${title}`,
            report.text,
            "Do not ask the owner.",
          ].join("\n"),
          mentions: [],
        },
      ],
    });
    return true;
  } catch (err) {
    room.log.warn(`Could not report a merge problem to the Project GM: ${String(err)}`);
    return false;
  }
}

/** Null when the folder is gone or on another computer, or when the host cannot say where it is. */
export async function readWorktree(
  { room, cwd }: Pick<Train, "room" | "cwd">,
  environmentId: string,
): Promise<Worktree | null> {
  const environments = room.sdk?.environments;
  if (typeof environments?.get !== "function") return null;
  const env = await environments.get({ environmentId }).catch(() => null);
  if (!env?.path || !fs.existsSync(env.path)) return null;
  const folder = await readFolder(env.path);
  const project = await findRepository(cwd);
  if ("said" in folder || "said" in project) return null;
  return {
    ...folder,
    commit: folder.head || (await runGit(env.path, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout,
    isProjectFolder: realFolder(folder.gitDir) === realFolder(project.gitDir),
    isForeign: realFolder(folder.commonDir) !== realFolder(project.commonDir),
  };
}

/**
 * Which branch has the work of a folder that is not there any more: before Cloudroom removes a worktree it
 * saves the rest on a branch, at times on a new one. Null while nobody can tell.
 */
async function findSavedBranch(room: RoomPluginApi, environmentId: string, recorded: string): Promise<string | null> {
  const environments = room.sdk?.environments;
  if (typeof environments?.get !== "function") return recorded;
  try {
    const env = await environments.get({ environmentId });
    return env.path && fs.existsSync(env.path) ? null : (env.branchName ?? recorded);
  } catch (err) {
    return /not.?found|404|deleted/i.test(String(err)) ? recorded : null;
  }
}

/** Whether the task worked in the project folder itself and on no branch of its own: its work is there already. */
function isWorkInPlace(worktree: Worktree | null, branch: string): boolean {
  return worktree !== null && worktree.isProjectFolder && (worktree.branch === branch || !worktree.tips.has(branch));
}

/** What a task's isolated worktree still holds. Only a `clean` one may ever be deleted. */
async function readWorktreeState(
  room: RoomPluginApi,
  environmentId: string,
  worktree: Worktree | null,
): Promise<"clean" | "dirty" | "unknown"> {
  if (worktree) {
    // A setting of the owner can hide new files.
    const status = await runGit(worktree.top, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status.ok) return status.stdout ? "dirty" : "clean";
  }
  if (typeof room.sdk?.environments?.status !== "function") return "unknown";
  try {
    const res = await room.sdk.environments.status({ environmentId });
    if (res.outcome !== "available") return "unknown";
    const tree = res.workspace.workingTree;
    return tree.hasUncommittedChanges || tree.files.length > 0 ? "dirty" : "clean";
  } catch {
    return "unknown";
  }
}

type MergeUndo = "undone" | "newer_commits" | "pushed" | "refused";

/**
 * Takes a merge that failed its checks back out of the branch. Never moves the branch once newer
 * commits sit on top of the merge or a server has it, and `reset --keep` refuses to touch files with
 * local edits.
 */
async function undoMerge(train: Train, merge: Merged): Promise<MergeUndo | "other_branch"> {
  const { cwd } = train;
  const folder = await readFolder(cwd);
  if ("said" in folder) return "refused";
  if (folder.branch !== merge.target) return "other_branch";
  if (folder.head !== merge.after) return "newer_commits";
  const pushed = await runGit(cwd, ["for-each-ref", "--count=1", `--contains=${merge.after}`, "refs/remotes"]);
  if (pushed.stdout) return "pushed";
  const reset = await runGitPatiently(train, ["reset", "--keep", merge.before]);
  if (!reset.ok) {
    if (!NOTHING_WRITTEN_RE.test(reset.stderr) && !GIT_LOCKED_RE.test(reset.stderr)) {
      await putBackHalfWrittenFiles(folder, merge.before, merge.after);
    }
    return "refused";
  }
  const was = await runGit(cwd, ["rev-parse", "ORIG_HEAD"]);
  if (!was.ok || was.stdout === merge.after) return "undone";
  // A commit landed right before the reset, which took it off the branch.
  await runGitPatiently(train, ["reset", "--keep", was.stdout]);
  return "newer_commits";
}

/**
 * Git gave up on the way from the files of `now` to those of `next`: what it had written until then looks
 * like edits. Only files that are exactly as in `next` are put back, never what somebody else wrote.
 */
async function putBackHalfWrittenFiles(folder: Folder, next: string, now: string): Promise<void> {
  const changing = await runGit(folder.top, ["diff", "--name-only", "--no-renames", "-z", next, now]);
  const unlikeNext = await runGit(folder.top, ["diff", "--name-only", "--no-renames", "-z", next]);
  if (!changing.ok || !unlikeNext.ok) return;
  const untouched = new Set(namesIn(unlikeNext));
  const written = namesIn(changing).filter((name) => !untouched.has(name));
  if (written.length === 0) return;
  await runGit(folder.top, ["checkout-index", "-f", "-u", "-z", "--stdin"], MERGE_GIT_TIMEOUT_MS, written.join("\0"));
}

/** For the managers. The owner reads `tellUndo`. */
function describeUndo(undo: MergeUndo, branch: string, target: string): string {
  switch (undo) {
    case "undone":
      return `Rolled back ${branch}`;
    case "newer_commits":
      return `Kept the merge because newer commits reached ${target} during the checks`;
    case "pushed":
      return `Kept the merge because ${target} was pushed with it during the checks`;
    case "refused":
      return `Could not undo the merge; it is still in ${target}`;
  }
}

function tellUndo(undo: MergeUndo, say: Say): string {
  switch (undo) {
    case "undone":
      return say("أُخرج هذا العمل من المشروع", "This work was taken out of the project again");
    case "newer_commits":
      return say(
        "بقي هذا العمل في المشروع لأن عملاً أحدث دخله أثناء الفحص",
        "This work stayed in the project because newer work went in during the check",
      );
    case "pushed":
      return say(
        "بقي هذا العمل في المشروع لأنه رُفع معه إلى الإنترنت أثناء الفحص",
        "This work stayed in the project because both went online during the check",
      );
    case "refused":
      return say("تعذّر إخراج هذا العمل من المشروع", "This work could not be taken out of the project");
  }
}

/**
 * Puts a finished task's branch on the project's merge train and starts the train in the background.
 * It returns at once: an approval and the next task never wait for a merge or a test suite. The row is
 * written before anything is awaited, so call it in the tick of the approval: a plugin that closes right
 * afterwards then finds the work on the list again.
 */
export async function enqueueTaskForMergeTrain(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
): Promise<MergeQueueItem | null> {
  const task = db.getTask(taskId);
  if (!task) return null;
  // An owner's hand-back that still waits would send the agent back into a folder that is merged now.
  if (task.activeThreadId) await callOffHandBack(room, db, task.activeThreadId);
  const project = db.getProject(task.projectId);
  if (!project?.sourcePath) return null;
  const { projectId } = task;
  // "HEAD" stands for whatever branch is checked out when the merge begins.
  const queue = (environmentId: string | null, branchName: string | null) =>
    environmentId && branchName
      ? db.enqueueMergeItem({ projectId, taskId, environmentId, branchName, targetBranch: "HEAD" })
      : null;

  let item = queue(task.environmentId, task.branchName);
  if (!item) {
    const hydrated = await hydrateTaskEnvironmentFromThread(room, db, taskId, task.activeThreadId);
    // It may have gone back to its agent during the look.
    if (db.getTask(taskId)?.stage !== task.stage) return null;
    item = queue(hydrated.environmentId, hydrated.branchName);
    if (!item) {
      const hadNoAgent = !task.activeThreadId && db.listTaskWorkspaces(taskId).length === 0;
      if (hadNoAgent && hasCommits(project.sourcePath)) db.updateTask(taskId, { mergeStatus: "no_changes" }, "owner");
      return null;
    }
  }
  const cwd = project.sourcePath;
  const folder = await readFolder(cwd);
  const targetBranch = ("tips" in folder && folder.branch) || "HEAD";
  const isOwnBranch = item.branchName === targetBranch;
  const isInPlace =
    (isOwnBranch || targetBranch === "HEAD") &&
    isWorkInPlace(await readWorktree({ room, cwd }, item.environmentId), item.branchName);
  // A run may have begun with it meanwhile; the branch it takes is the one that is checked out now.
  const row = db.getMergeItem(item.id);
  if (!row) return null;
  if (row.targetBranch === "HEAD" && (row.status === "queued" || row.status === "waiting")) {
    if (isInPlace) {
      db.deleteMergeItem(row.id);
      db.updateTask(taskId, { mergeStatus: "no_changes" }, "owner");
      return null;
    }
    if (!isOwnBranch) db.updateMergeItem(row.id, { targetBranch });
  }

  db.logActivity({
    projectId,
    taskId,
    actorSeatId: "seat_gm",
    kind: "merge_train_queued",
    summary: sayInBoardLanguage(db)("ينتظر العمل دوره ليدخل المشروع.", "The work waits for its turn to go into the project."),
  });

  startMergeTrain(room, db, task.projectId);
  return db.getMergeItem(item.id);
}

/** How many projects have their merge train at work. */
export const countMergeRuns = (): number => trainRuns.size;

/** Runs a project's merge train in the background. Whoever waits for a result hears it from the board. */
export function startMergeTrain(room: RoomPluginApi, db: ExecutiveCenterDb, projectId: string): void {
  processMergeQueueForProject(room, db, projectId).catch((err) => {
    if (err instanceof TrainStopped) return;
    room.log.warn(`Merge train failed for ${projectId}: ${String(err)}`);
  });
}

/** The next branch to work on, oldest first. An item that waits for somebody is tried once per run. */
function nextMergeItem(
  db: ExecutiveCenterDb,
  projectId: string,
  tried: ReadonlySet<string>,
  now: number,
): MergeQueueItem | null {
  return (
    db.listOpenMergeItems(projectId).find((m) => {
      // The owner is inside this worktree. The watchdog starts the train again after the hand-back.
      if (db.findOpenTakeoverByTask(m.taskId)?.status === "human_active") return false;
      if (m.status === "queued") return true;
      if (tried.has(m.id)) return false;
      // No run in this process owns these: a reload cut off the one that did.
      return (
        m.status === "waiting" ||
        m.status === "verifying" ||
        (m.status === "merging" && now - m.updatedAt >= INTERRUPTED_MERGE_MS)
      );
    }) ?? null
  );
}

/**
 * Merges what waits in a project's queue, one branch at a time, and joins a run that is already going:
 * - Saves a non-destructive Git safety checkpoint before merging.
 * - Never clobbers uncommitted edits in the main working tree.
 * - Aborts cleanly on conflicts and dispatches at most 1 Conflict Resolver worker.
 * - The owner's own check commands decide about each merge and take it back when they fail.
 * - Commands found in the project run once after the last merge and only inform the Project GM.
 */
export function processMergeQueueForProject(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  now = Date.now(),
): Promise<MergeTrainResult> {
  const nothingDone: MergeTrainResult = { merged: [], conflicted: [], failed: [] };
  const current = trainRuns.get(projectId);
  const project = db.getProject(projectId);
  const folder = project?.sourcePath ? workingTreeOf(project.sourcePath) : "";
  const earlier = runsIn(projectId, folder);
  if (earlier.length > 0 && db.listOpenMergeItems(projectId).some((m) => m.status === "queued")) {
    void stopInformingChecks(folder);
  }
  if (current && !current.stop.signal.aborted) return current.done;
  const isIdle = !nextMergeItem(db, projectId, new Set(), now) && db.listStuckMerges(projectId).length === 0;
  if (!project || isIdle) return Promise.resolve(nothingDone);

  const run: TrainRun = { stop: new AbortController(), folder, done: Promise.resolve(nothingDone) };
  trainRuns.set(projectId, run);
  run.done = runTrain(room, db, projectId, { run, earlier, now });
  return run.done;
}

/** Everything that merges in a project's folder right now. */
function runsIn(projectId: string, folder: string): TrainRun[] {
  return [...trainRuns].filter(([id, run]) => id === projectId || (folder && run.folder === folder)).map(([, run]) => run);
}

/** Stops the merges in a project folder and keeps new ones out while `work` moves its branch. */
export async function withoutMerges<T>(projectId: string, cwd: string, work: () => Promise<T>): Promise<T> {
  const folder = workingTreeOf(cwd);
  const earlier = runsIn(projectId, folder);
  for (const other of earlier) other.stop.abort();
  let release: (result: MergeTrainResult) => void = () => undefined;
  const run: TrainRun = {
    stop: new AbortController(),
    folder,
    done: new Promise((resolve) => (release = resolve)),
  };
  trainRuns.set(projectId, run);
  try {
    await Promise.all([stopInformingChecks(folder), ...earlier.map((other) => other.done.catch(() => undefined))]);
    return await work();
  } finally {
    if (trainRuns.get(projectId) === run) trainRuns.delete(projectId);
    release({ merged: [], conflicted: [], failed: [] });
  }
}

async function runTrain(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  { run, earlier, now }: { run: TrainRun; earlier: readonly TrainRun[]; now: number },
): Promise<MergeTrainResult> {
  const { signal } = run.stop;
  const result: MergeTrainResult = { merged: [], conflicted: [], failed: [] };
  const tried = new Set<string>();
  let unchecked: MergeQueueItem[] = [];
  let mayHaveArrived = true;
  const goOn = () =>
    void mergeHandlers.settled?.(room, db, projectId).catch((err) => {
      if (!signal.aborted) room.log.warn(`Could not go on after a merge in ${projectId}: ${String(err)}`);
    });
  try {
    // Another project may work in the same folder, and a run that a shutdown cut off may still be inside
    // its last git command.
    await Promise.all(earlier.map((other) => other.done.catch(() => undefined)));
    for (;;) {
      if (signal.aborted) throw new TrainStopped();
      const project = db.getProject(projectId);
      if (!project) return result;
      const train: Train = { room, db, project, cwd: project.sourcePath ?? "", signal, now };
      const item = nextMergeItem(db, projectId, tried, now);
      if (item) {
        tried.add(item.id);
        const { outcome, unverified, folderIsBusy } = await mergeOne(train, item).catch((err) =>
          giveUpOn(train, item, err),
        );
        if (outcome !== "waiting") result[outcome].push(item.id);
        if (unverified) unchecked.push(item);
        if (outcome === "merged") mayHaveArrived = true;
        // Looked at every minute: a row that goes on waiting for the same thing is no news.
        const row = db.getMergeItem(item.id);
        if (row?.status !== item.status || row.lastError !== item.lastError) goOn();
        // The reason does not name the branches, and work for another branch may wait for something else.
        const waitsToo = (m: MergeQueueItem) => m.status === "waiting" && m.lastError === row?.lastError && m.targetBranch === item.targetBranch;
        if (folderIsBusy) for (const m of db.listOpenMergeItems(projectId).filter(waitsToo)) tried.add(m.id);
      } else if (mayHaveArrived) {
        mayHaveArrived = false;
        if (await settleStuckMerges(train)) goOn();
      } else if (unchecked.length === 0) {
        return result;
      } else if ((await checkMergedWork(train, unchecked)) || !nextMergeItem(db, projectId, tried, now)) {
        unchecked = [];
      }
    }
  } finally {
    // In the tick of the last look at the queue, so nothing queued can fall between two runs.
    if (trainRuns.get(projectId) === run) trainRuns.delete(projectId);
  }
}

/** One item that cannot be processed must not hold the others. */
async function giveUpOn(train: Train, item: MergeQueueItem, err: unknown): Promise<MergeStep> {
  if (train.signal.aborted) throw new TrainStopped();
  const said = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400);
  train.room.log.warn(`Merging ${item.branchName} failed: ${said}`);
  // The owner may have removed it from the queue meanwhile.
  if (!train.db.getMergeItem(item.id)) return { outcome: "failed" };
  return failMerge(train, item, {
    reason: sayInBoardLanguage(train.db)("حدث خطأ غير متوقع.", "Something unexpected went wrong."),
    forGm: `Reason: ${said}`,
  });
}

/** Waits for one piece of work and ends the run when the plugin was shut down meanwhile. */
async function step<T>(train: Train, work: Promise<T>): Promise<T> {
  const value = await work;
  if (train.signal.aborted) throw new TrainStopped();
  return value;
}

/**
 * Agents may start and tasks may be sent back. Otherwise the owner handles the problem. Read anew each
 * time: the owner can pause the project while a check runs.
 */
function teamMayAct({ db, project }: Train): boolean {
  const { autonomyMode, pausedByOwner } = db.getProject(project.projectId) ?? project;
  return autonomyMode !== "supervised" && !pausedByOwner;
}

/** The name of the work as the owner reads it on every page. Branches are named to the managers only. */
function workName(db: ExecutiveCenterDb, taskId: string): string {
  const task = db.getTask(taskId);
  return task ? taskName(task) : sayInBoardLanguage(db)("عمل حُذف", "deleted work");
}

/**
 * Merge problems are engineering work, so the Project GM owns them. The owner hears about one only when
 * the team may not act (supervised or paused), or when the GM cannot be reached.
 */
async function raiseMergeProblem(
  train: Train,
  item: MergeQueueItem,
  problem: { forGm: string; title: string; reason: string },
): Promise<void> {
  const { room, db, project } = train;
  const { projectId } = project;
  if (
    teamMayAct(train) &&
    (await step(train, reportMergeToProjectGm(room, db, { projectId, taskId: item.taskId, text: problem.forGm })))
  ) {
    return;
  }
  const { title } = problem;
  const reason = problem.reason.slice(0, 200);
  sendScreenNotice(room, {
    key: null,
    kind: "escalation",
    projectId,
    projectName: project.name,
    taskId: item.taskId,
    title,
    reason,
    createdAt: Date.now(),
  });
  void sendPhonePushAlert(room, db, {
    category: "merge_conflict",
    about: { kind: "merge", id: item.id },
    threadId: db.getTask(item.taskId)?.activeThreadId ?? project.gmThreadId ?? null,
    title,
    text: reason,
  }).catch(() => undefined);
}

/**
 * Something is in the way that may go away by itself, such as local edits. The row keeps since when, so
 * its age is real. When nobody has cleared it for a while, somebody hears about it, once per reason.
 */
async function holdMerge(
  train: Train,
  item: MergeQueueItem,
  { inWorktree, ...hold }: Hold & { noticeKey: string; inWorktree?: boolean },
): Promise<MergeStep> {
  const { db, now } = train;
  const row = db.getMergeItem(item.id);
  // The owner may have removed it from the queue meanwhile.
  if (!row) return { outcome: "waiting" };
  const checkpointSha = hold.nothingMerged ? null : row.checkpointSha;
  if (row.status !== "waiting" || row.lastError !== hold.reason || row.checkpointSha !== checkpointSha) {
    db.updateMergeItem(item.id, {
      status: "waiting",
      lastError: hold.reason,
      checkpointSha,
      ...(item.status === "waiting" ? { updatedAt: item.updatedAt } : {}),
    });
  }
  if (item.status === "waiting" && now - item.updatedAt >= WAITING_NOTICE_MS) {
    // One line per reason that was told since the last merge: two items may wait for different things. What
    // a hook in a worktree says can differ each time.
    const told = db.getMeta(hold.noticeKey)?.split("\n") ?? [];
    const line = inWorktree ? "worktree" : (hold.state ?? hold.reason).replace(/\s+/g, " ");
    if (!told.includes(line)) {
      const title = workName(db, item.taskId);
      await raiseMergeProblem(train, item, {
        forGm: `${hold.forGm}\n${
          inWorktree
            ? DECIDE
            : `The merge is tried again by itself${hold.mayGoBack ? "" : ", so do not send the finished task back because of this"}.`
        }`,
        title: sayInBoardLanguage(db)(
          `عمل مكتمل لم يدخل المشروع بعد: ${title}`,
          `Finished work is not in the project yet: ${title}`,
        ),
        reason: hold.reason,
      });
      db.setMeta(hold.noticeKey, [...told, line].join("\n"));
    }
  }
  return { outcome: "waiting" };
}

/** The merge could not even start. */
async function failMerge(
  train: Train,
  item: MergeQueueItem,
  why: { reason: string; forGm: string },
): Promise<MergeStep> {
  const { db, project } = train;
  const say = sayInBoardLanguage(db);
  const reason = redactSensitiveText(why.reason);
  db.updateMergeItem(item.id, {
    status: "failed",
    conflictFiles: [],
    checkpointSha: null,
    lastError: reason.slice(0, 400),
  });
  db.logActivity({
    projectId: project.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "merge_train_failed",
    summary: say(`لم يدخل العمل المشروع: ${reason.slice(0, 200)}`, `The work did not go into the project: ${reason.slice(0, 200)}`),
  });
  const title = workName(db, item.taskId);
  await raiseMergeProblem(train, item, {
    forGm: `Could not merge ${item.branchName} into ${item.targetBranch}. Its branch and worktree are untouched. ${why.forGm}\n${DECIDE}`,
    title: say(`عمل لم يدخل المشروع: ${title}`, `Work did not go into the project: ${title}`),
    reason,
  });
  return { outcome: "failed" };
}

/**
 * Commits what the task's worktree still holds and names the branch that has all of its work: the agent
 * may have gone on on another branch than the recorded one, or on none, or left a merge half done.
 */
async function saveWorktree(train: Train, item: MergeQueueItem): Promise<{ branch: string } | { stop: MergeStep }> {
  const { room, db, now } = train;
  const say = sayInBoardLanguage(db);
  const { environmentId } = item;
  const recorded = { branch: item.branchName.trim() };
  const others = db.listTasksInEnvironment(environmentId).filter((t) => t.id !== item.taskId);
  let worktree = await step(train, readWorktree(train, environmentId));
  if (isWorkInPlace(worktree, recorded.branch)) {
    return { stop: settleWithoutMerge(train, item, "no_changes", madeInPlace(say)) };
  }
  // What is not committed there may be the owner's, or belongs to a task that is still at work.
  if (worktree?.isProjectFolder || others.some((t) => t.stage !== "done")) return recorded;

  if (worktree?.isForeign) {
    const here = await step(train, runGit(train.cwd, ["rev-parse", "--verify", "--quiet", `${BRANCHES}${recorded.branch}`]));
    if (!here.ok || here.stdout !== worktree.tips.get(recorded.branch)) {
      return {
        stop: await failMerge(train, item, {
          reason: say("أُنجز هذا العمل في مجلد مشروع آخر.", "This work was done in the folder of another project."),
          forGm: `The work of this task is in another repository, on branch ${recorded.branch} in ${worktree.top}. That happens when its project was merged into this one. Bring over what this project still needs from there.`,
        }),
      };
    }
  }

  if (worktree) {
    const { top, gitDir } = worktree;
    const files = namesIn(await step(train, runGit(top, ["diff", "--name-only", "--diff-filter=U", "-z"])));
    if (files.length > 0 || OPEN_REBASE.some((name) => fs.existsSync(path.join(gitDir, name)))) {
      // Committing this would hand conflict markers in as finished work.
      const target = item.targetBranch;
      const conflict = { target, files: files.slice(0, 60), stuck: null, inWorktree: true };
      return { stop: await handleConflict(train, item, { kind: "conflict", ...conflict }) };
    }
  }

  const failureKey = `merge_commit_failed:${item.id}`;
  const earlier = JSON.parse(db.getMeta(failureKey) ?? "null") as { at: number; tries: number; why: string } | null;
  const pausing =
    item.status === "waiting" &&
    earlier !== null &&
    now - earlier.at < Math.min(MAX_COMMIT_PAUSE_MS, 60_000 * 2 ** earlier.tries);
  let state = await step(train, readWorktreeState(room, environmentId, worktree));
  let failure = pausing ? earlier.why : "";
  if (state !== "clean" && !pausing && typeof room.sdk?.environments?.commit === "function") {
    try {
      await step(train, room.sdk.environments.commit({ environmentId }));
    } catch (err) {
      if (err instanceof TrainStopped) throw err;
      failure = redactSensitiveText(err instanceof Error ? err.message : String(err)).slice(0, 400);
      // Also thrown when somebody else committed the work meanwhile.
      state = await step(train, readWorktreeState(room, environmentId, worktree));
    }
    worktree = worktree && (await step(train, readWorktree(train, environmentId)));
  }
  const savedOn = worktree ? null : await step(train, findSavedBranch(room, environmentId, recorded.branch));
  if (failure && (state === "dirty" || (state === "unknown" && !savedOn))) {
    // Merging now would leave this work behind, and a clean-up of the worktree would delete it.
    if (!pausing) {
      db.setMeta(failureKey, JSON.stringify({ at: now, tries: (earlier?.tries ?? 0) + 1, why: failure }));
      room.log.warn(`The work on ${item.branchName} could not be saved: ${failure}`);
    }
    const isDirty = state === "dirty";
    return {
      stop: await holdMerge(train, item, {
        reason: isDirty
          ? say("لم تُحفظ كل ملفات هذا العمل بعد.", "Not all files of this work are saved yet.")
          : say("لا نعرف بعد هل حُفظت كل ملفات هذا العمل.", "Nobody can tell yet whether all files of this work are saved."),
        noticeKey: `merge_wait_notice:${item.id}`,
        inWorktree: true,
        forGm: `${item.branchName} cannot be merged: ${
          isDirty
            ? "its worktree has work that could not be committed"
            : "its worktree cannot be read, so work that is not committed there could be left behind"
        }. The answer was: ${failure}`,
      }),
    };
  }
  if (earlier) db.setMeta(failureKey, null);
  // In a shared worktree nobody can tell whose work it stands on.
  if (others.length > 0) return recorded;
  if (worktree) {
    await step(train, rememberSideBranches(train, item, worktree));
    return findWork(train, item, worktree);
  }
  if (!savedOn || savedOn === recorded.branch) return recorded;
  const project = await step(train, readFolder(train.cwd));
  return "said" in project
    ? recorded
    : findWork(train, item, { branch: savedOn, commit: project.tips.get(savedOn) ?? "", tips: project.tips });
}

/**
 * The recorded branch, or what the worktree stands on when the work went on there. When both have commits
 * that the other one lacks, the recorded one follows as another branch of the task.
 */
async function findWork(
  train: Train,
  item: MergeQueueItem,
  worktree: Pick<Worktree, "branch" | "commit" | "tips">,
): Promise<{ branch: string } | { stop: MergeStep }> {
  const { room, db, project, cwd } = train;
  const say = sayInBoardLanguage(db);
  const recorded = item.branchName.trim();
  const { branch: current, commit, tips } = worktree;
  const tip = tips.get(recorded);
  if (current === recorded || !commit || commit === tip) return { branch: recorded };
  const target = tips.get(item.targetBranch) ?? "HEAD";
  if (await step(train, isInside(cwd, commit, target))) return { branch: recorded };
  let branch = current ?? recorded;
  if (!current) {
    // Commits on no branch are lost with their worktree. They go on a branch of their own when the recorded
    // one has others. Git refuses when somebody else stands on the branch.
    if (tip && !(await step(train, isInside(cwd, tip, commit)))) branch = `${recorded}-${commit.slice(0, 8)}`;
    const kept = await step(train, runGit(cwd, ["branch", "-f", "--", branch, commit]));
    if (!kept.ok) {
      const said = redactSensitiveText(kept.stderr).slice(0, 300);
      room.log.warn(`The newest commits of ${recorded} could not be kept on ${branch}: ${said}`);
      return {
        stop: await failMerge(train, item, {
          reason: say("تعذّر حفظ آخر ما كُتب في هذا العمل.", "The newest part of this work could not be saved."),
          forGm: `The newest commits of this task are on no branch (${commit}), and Git could not put them on ${branch}: ${said}`,
        }),
      };
    }
  }
  if (branch !== recorded) {
    const place = { projectId: project.projectId, environmentId: item.environmentId };
    db.rememberTaskWorkspace(item.taskId, { ...place, branchName: recorded });
    db.rememberTaskWorkspace(item.taskId, { ...place, branchName: branch });
    db.updateMergeItem(item.id, { branchName: branch, updatedAt: item.updatedAt });
    if (db.getTask(item.taskId)?.environmentId === item.environmentId) {
      db.updateTask(item.taskId, { branchName: branch }, "owner");
    }
  }
  db.logActivity({
    projectId: project.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "merge_train_branch_found",
    summary: current
      ? say("أكمل الوكيل العمل في نسخة أخرى، فتدخل هي المشروع.", "The agent went on in another copy, so that one goes into the project.")
      : say("حُفظ آخر ما كُتب في هذا العمل قبل دخوله المشروع.", "The newest part of this work was saved before it goes into the project."),
  });
  return { branch };
}

/** What Git writes down in a folder's history when a commit was made there, and not only looked at. */
const MADE_HERE_RE = /^([0-9a-f]+)\t(?:commit|cherry-pick|revert|am|rebase[^:]*\((?!start|finish)|merge [^:]*: Merge made)/;

/**
 * Branches on which the agents of a task made commits in its folder and which nobody has on record: they
 * switched to one and back again. A branch with commits of others is not the task's.
 */
async function rememberSideBranches(train: Train, item: MergeQueueItem, worktree: Worktree): Promise<void> {
  const { db, project, cwd } = train;
  const log = await runGit(worktree.top, ["log", "-g", "--format=%H%x09%gs", "HEAD"]);
  const made = new Set(log.stdout.split(/\r?\n/).map((line) => MADE_HERE_RE.exec(line)?.[1]));
  const known = new Set(db.listTaskWorkspaces(item.taskId).map((w) => w.branchName));
  for (const [branch, tip] of worktree.tips) {
    if (!made.has(tip) || known.has(branch) || branch === worktree.branch) continue;
    const own = await step(train, runGit(cwd, ["rev-list", "--max-count=200", tip, "--not", "HEAD", worktree.commit]));
    const commits = own.stdout.split(/\r?\n/).filter(Boolean);
    if (!own.ok || commits.length === 0 || !commits.every((commit) => made.has(commit))) continue;
    db.rememberTaskWorkspace(item.taskId, {
      projectId: project.projectId,
      environmentId: item.environmentId,
      branchName: branch,
    });
  }
}

/** Whether the project has everything of a commit: the commit itself, or the same changes in others. */
export async function hasArrived(cwd: string, tip: string, target = "HEAD"): Promise<boolean> {
  if (await isInside(cwd, tip, target)) return true;
  const cherry = await runGit(cwd, ["cherry", target, tip], MERGE_GIT_TIMEOUT_MS);
  return cherry.ok && !/^\+/m.test(cherry.stdout);
}

/** The branches of a task, apart from `merged`, with work that the project does not have. */
async function findMissingWork(train: Train, item: MergeQueueItem, merged: string | null): Promise<Work[]> {
  const { db, project, cwd } = train;
  const folder = await readFolder(cwd);
  if ("said" in folder) throw new Error(folder.said);
  const places = db
    .listTaskWorkspaces(item.taskId)
    .filter((w) => !w.discarded && !w.fromBefore && w.projectId === project.projectId);
  const names = new Set([item.branchName, ...places.map((w) => w.branchName)]);
  const missing: Work[] = [];
  for (const branch of names) {
    const tip = folder.tips.get(branch);
    if (!tip || branch === merged || branch === folder.branch) continue;
    if (!(await step(train, hasArrived(cwd, tip)))) missing.push({ branch, tip });
  }
  return missing;
}

/** What a merge of the branches of one task has come to. `left` cannot be merged by itself. */
type WholeMerge = { merge: Merged; works: Work[]; left: Array<{ branch: string; why: string }> };

/**
 * A task may have worked on more than one branch, for example because its folder got lost between two
 * steps. What the project still lacks after the merge of its last branch is merged as well.
 */
async function mergeOtherBranches(
  train: Train,
  item: MergeQueueItem,
  first: Merged,
  work: Work,
): Promise<WholeMerge | { hold: Hold }> {
  const { db, project } = train;
  const whole: WholeMerge = { merge: first, works: [work], left: [] };
  for (const other of await step(train, findMissingWork(train, item, work.branch))) {
    const start = whole.merge.isNew ? whole.merge.before : null;
    const next = await mergeBranch(train, { ...item, targetBranch: first.target, branchName: other.branch }, other, start);
    if (next.kind === "hold") return { hold: { ...next.hold, nothingMerged: start === null && next.hold.nothingMerged } };
    if (next.kind !== "merged") {
      const why =
        next.kind === "refused"
          ? next.forGm
          : `conflicts in ${next.files.join(", ") || "unknown files"}${
              next.stuck ? "; the project folder is still in the middle of this merge, so clear that first" : ""
            }`;
      whole.left.push({ branch: other.branch, why });
      continue;
    }
    whole.works.push(other);
    whole.merge = {
      ...next,
      before: start ?? next.before,
      after: start === null || whole.merge.after === next.before ? next.after : null,
      isNew: next.isNew || whole.merge.isNew,
    };
    db.logActivity({
      projectId: project.projectId,
      taskId: item.taskId,
      actorSeatId: "seat_gm",
      kind: "merge_train_other_branch",
      summary: sayInBoardLanguage(db)("دخل المشروع أيضاً جزء سابق من هذا العمل.", "An earlier part of this work went into the project as well."),
    });
  }
  return whole;
}

/** Whether a branch never got a commit since it was made. False when Git no longer knows. */
async function isUntouched(cwd: string, branch: string): Promise<boolean> {
  const log = await runGit(cwd, ["log", "-g", "--format=%H", `${BRANCHES}${branch}`, "--"]);
  return log.ok && new Set(log.stdout.split(/\r?\n/).filter(Boolean)).size === 1;
}

const madeInPlace = (say: Say) =>
  say("كُتب هذا العمل في مجلد المشروع مباشرة.", "This work was written straight into the project folder.");

/** The task ends without a merge, and says why. */
function settleWithoutMerge(
  { db, project }: Train,
  item: MergeQueueItem,
  mergeStatus: "no_changes" | "on_branch",
  summary: string,
): MergeStep {
  db.deleteMergeItem(item.id);
  if (db.getTask(item.taskId)?.stage === "done") db.updateTask(item.taskId, { mergeStatus }, "owner");
  db.logActivity({
    projectId: project.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: mergeStatus === "on_branch" ? "merge_train_branch_ready" : "merge_train_nothing_new",
    summary,
  });
  return { outcome: "waiting" };
}

async function mergeOne(train: Train, item: MergeQueueItem): Promise<MergeStep> {
  const { room, db, project, cwd } = train;
  const { projectId } = project;
  const say = sayInBoardLanguage(db);
  const mainNotice = `merge_wait_notice:${projectId}`;
  const itemNotice = `merge_wait_notice:${item.id}`;
  const waitForFolder = async (hold: Hold): Promise<MergeStep> => ({
    // What only this work waits for is no news again after the next merge of other work.
    ...(await holdMerge(train, item, { ...hold, noticeKey: hold.mayGoBack ? itemNotice : mainNotice })),
    folderIsBusy: !hold.mayGoBack,
  });
  if (!cwd || !fs.existsSync(cwd)) {
    return waitForFolder({
      reason: say("مجلد المشروع غير موجود على الكمبيوتر.", "The project folder is not on your computer."),
      forGm:
        "Finished work cannot be merged because the project's main folder was not found. It was moved, renamed or deleted, or its drive is not connected.",
    });
  }

  // The task went back to work after this merge began, so its worktree holds unfinished work again: only
  // what an earlier run has merged already is still checked.
  const task = db.getTask(item.taskId);
  const onlyEarlier = item.checkpointSha !== null && task !== null && task.stage !== "done";
  if (!onlyEarlier) {
    const work = await saveWorktree(train, item);
    if ("stop" in work) return work.stop;
    item = { ...item, branchName: work.branch };
  }

  if ((project.mergePolicy ?? "auto_local") === "branch_only") {
    return settleWithoutMerge(
      train,
      item,
      "on_branch",
      say(
        "العمل محفوظ في نسخته، ولا يدخل المشروع وحده كما اخترت.",
        "The work is saved in its own copy. As you chose, it does not go into the project by itself.",
      ),
    );
  }

  if (item.status === "merging") await step(train, clearOwnUnfinishedMerge(train, item));
  const looked = await step(train, lookAtFolder(train, item));
  if (looked.hold) return waitForFolder(looked.hold);

  // Check main repo working tree cleanliness — NEVER overwrite user edits! Untracked files
  // are safe to merge past: `mergeBranch` refuses a merge that would overwrite one. A submodule that
  // stands on another commit is no edit, and a merge leaves its files alone.
  const status = await step(
    train,
    runGit(cwd, [
      "-c",
      "core.quotePath=false",
      "status",
      "--porcelain",
      "--untracked-files=no",
      "--ignore-submodules=all",
    ]),
  );
  if (!status.ok) return waitForFolder(unreadableFolder(say, status.stderr));
  if (status.stdout.length > 0) {
    const files = status.stdout.split(/\r?\n/).map((line) => line.trim().replace(/^\S+\s+/, ""));
    return waitForFolder(
      unsavedEdits(say, ` in: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}`),
    );
  }

  const branch = item.branchName.trim();
  const tip = looked.folder.tips.get(branch);
  if (!tip) {
    const name = branch.slice(0, 120);
    return failMerge(train, item, {
      reason: say("لم تعد نسخة هذا العمل موجودة.", "The copy with this work is gone."),
      forGm: `The project has no local branch named ${name}. If its commits were not merged by hand, find them before the task is done again.`,
    });
  }

  // A run that was cut off may have merged this branch already, without finishing its checks.
  const earlier = await step(train, findEarlierMerge(cwd, item.checkpointSha, tip, looked.target, onlyEarlier));
  if (!earlier && onlyEarlier) {
    db.deleteMergeItem(item.id);
    db.logActivity({
      projectId,
      taskId: item.taskId,
      actorSeatId: "seat_gm",
      kind: "merge_train_withdrawn",
      summary: say("عاد العمل إلى الوكيل، فلا يدخل المشروع الآن.", "The work is with the agent again, so it does not go into the project now."),
    });
    return { outcome: "waiting" };
  }
  const hasNothing = async () =>
    (await isInside(cwd, tip, "HEAD")) &&
    (await isUntouched(cwd, branch)) &&
    (await findMissingWork(train, item, branch)).length === 0;
  if (!earlier && (await step(train, hasNothing()))) {
    return settleWithoutMerge(train, item, "no_changes", say("لم يغيّر هذا العمل شيئاً في المشروع.", "This work changed nothing in the project."));
  }
  // The files are about to change under any check that only informs.
  await step(train, stopInformingChecks(workingTreeOf(cwd)));
  // One per state of the project: a merge that Git cannot make yet is tried again every minute.
  if (db.getProjectMemory(projectId)?.checkpointSha !== looked.folder.head) {
    await step(
      train,
      createProjectSafetyCheckpoint(room, db, projectId, "pre_merge_train").catch(() => undefined),
    );
  }
  const work = { branch, tip };
  const first: MergeTry = earlier ? { kind: "merged", ...earlier } : await mergeBranch(train, item, work);
  if (first.kind === "hold") return waitForFolder(first.hold);
  if (first.kind === "refused") {
    return failMerge(train, { ...item, targetBranch: first.target }, { reason: first.why, forGm: first.forGm });
  }
  if (first.kind === "conflict") return handleConflict(train, item, first);
  const whole: WholeMerge | { hold: Hold } = onlyEarlier
    ? { merge: first, works: [work], left: [] }
    : await mergeOtherBranches(train, item, first, work);
  if ("hold" in whole) return waitForFolder(whole.hold);
  const { merge, works, left } = whole;
  db.setMeta(mainNotice, null);
  db.setMeta(itemNotice, null);
  const { target: targetBranch } = merge;
  const nothingNew = !merge.isNew;

  // The owner's own commands gate the merge. Commands found in the project only inform the Project GM:
  // nobody confirmed that they pass, so they never undo finished work.
  const gates = listOwnChecks(db, projectId);
  const commands = nothingNew ? [] : gates.length > 0 ? gates : detectProjectVerifyCommands(cwd);
  const known = commands.length > 0 && (await step(train, passedInReview(db, item.taskId, cwd, commands)));
  let note = "";
  let failing: FailedCheck | null = null;
  let checked = known;
  if (gates.length > 0 && merge.isNew && !known) {
    db.updateMergeItem(item.id, { status: "verifying", targetBranch, checkpointSha: merge.before });
    const verdict = await verifyMerge(train, item, gates, merge, works);
    if (verdict.kind === "hold") return holdMerge(train, item, { ...verdict.hold, noticeKey: mainNotice });
    if (verdict.kind === "reject") return rejectMerge(train, item, { ...verdict, targetBranch });
    ({ note, failing, checked } = verdict);
  }
  if (left.length > 0) return reportMissingWork(train, { ...item, targetBranch }, left);
  // Checks take minutes. What the agent still committed meanwhile follows in the next run.
  if (!onlyEarlier && (await step(train, findMissingWork(train, item, null))).length > 0) {
    db.updateMergeItem(item.id, { status: "queued", checkpointSha: null, lastError: "" });
    db.logActivity({
      projectId,
      taskId: item.taskId,
      actorSeatId: "seat_gm",
      kind: "merge_train_more_work",
      summary: say("دخل العمل المشروع، وتدخله الآن إضافة كُتبت أثناء ذلك.", "The work is in the project. What was written meanwhile goes in next."),
    });
    return { outcome: "waiting" };
  }

  const found = gates.length === 0 && commands.length > 0 && !known;
  const command = failing && isolated(redactSensitiveText(failing.command).slice(0, 80));
  const checksSay = failing
    ? say(
        `لا ينجح هذا الفحص، ولا يظهر أن هذا العمل هو السبب: ${command}.`,
        `This check does not pass, and nothing shows that this work is the cause: ${command}.`,
      )
    : checked
      ? say("نجحت فحوص المشروع.", "The project's checks passed.")
      : gates.length > 0
        ? say("لم تعطِ فحوص المشروع نتيجة.", "The project's checks gave no result.")
        : found
          ? say("تبدأ فحوص المشروع بعد قليل.", "The project's checks start in a moment.")
          : say("لا توجد فحوص تلقائية لهذا المشروع.", "This project has no automatic checks.");
  db.updateMergeItem(item.id, { status: "merged", conflictFiles: [], lastError: failing ? checksSay : "" });
  db.logActivity({
    projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    // The morning report counts what was merged.
    kind: nothingNew ? "merge_train_nothing_new" : "merge_train_merged",
    summary: nothingNew
      ? say("كان هذا العمل في المشروع من قبل.", "This work was in the project already.")
      : `${say("دخل العمل المشروع.", "The work is in the project.")} ${checksSay}`,
  });
  const merged = `${item.branchName} is merged into ${targetBranch}`;
  if (failing) {
    await reportFailingChecks(train, item, merged, note, failing);
  } else if (checked) {
    db.setMeta(failingChecksKey(projectId), null);
  } else if (gates.length > 0 && merge.isNew) {
    await reportMissingVerdict(train, item, merged, note);
  }
  return { outcome: "merged", unverified: found };
}

/** The last branch of the task is in the project, and an earlier one cannot follow by itself. */
async function reportMissingWork(train: Train, item: MergeQueueItem, left: WholeMerge["left"]): Promise<MergeStep> {
  const { db, project } = train;
  const say = sayInBoardLanguage(db);
  const reason = say(
    "دخل المشروع جزء من هذا العمل فقط، والبقية في نسخة أخرى.",
    "Only a part of this work is in the project. The rest is in another copy.",
  );
  db.updateMergeItem(item.id, { status: "failed", conflictFiles: [], checkpointSha: null, lastError: reason });
  db.logActivity({
    projectId: project.projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "merge_train_failed",
    summary: reason,
  });
  const title = workName(db, item.taskId);
  await raiseMergeProblem(train, item, {
    forGm: [
      `${item.branchName} is merged into ${item.targetBranch}, but this task also worked on other branches, and their commits are not in the project:`,
      ...left.map((l) => `- ${l.branch}: ${l.why}`),
      "These branches are untouched. Send the task back to bring in what is still needed from them, or say in one sentence why it is not needed.",
      DECIDE,
    ].join("\n"),
    title: say(`لم يدخل كل هذا العمل المشروع: ${title}`, `Not all of this work is in the project: ${title}`),
    reason,
  });
  return { outcome: "failed" };
}

/** A folder that Git cannot read, for example while it runs too long or is not installed. */
function unreadableFolder(say: Say, said: string): Hold {
  return {
    reason: say("تعذّرت قراءة مجلد المشروع.", "The project folder could not be read."),
    forGm: `Finished work cannot be merged because Git could not read the project's main folder. Git said: ${redactSensitiveText(said).slice(0, 400)}`,
  };
}

/** Somebody has edits in the project folder, and a merge must not touch them. */
function unsavedEdits(say: Say, where: string): Hold {
  return {
    reason: say("في مجلد المشروع تعديلات لم تُحفظ بعد في Git.", "The project folder has changes that are not saved in Git yet."),
    forGm: [
      `Finished work cannot be merged because the project's main folder has uncommitted edits${where}.`,
      "Find out who made them. Commit or restore what agents or checks left behind. Leave everything that may be the owner's own work alone; new tasks are told to merge the waiting branches themselves.",
    ].join("\n"),
  };
}

/** Why nothing may be merged into the project folder as it stands, or the branch that it is on. */
async function lookAtFolder(
  train: Train,
  item: { targetBranch: string; branchName?: string },
): Promise<{ hold: Hold } | { hold: null; folder: Folder; target: string }> {
  const say = sayInBoardLanguage(train.db);
  const folder = await readFolder(train.cwd);
  if ("said" in folder) return { hold: unreadableFolder(say, folder.said) };
  const hold = (reason: string, state: string) => ({
    hold: {
      reason,
      state,
      forGm: [
        `Finished work cannot be merged because ${state}.`,
        "Find out who left it like that. Put it back only when an agent did and nothing gets lost by it; leave everything that may be the owner's own work alone. New tasks are told to merge the waiting branches themselves.",
      ].join("\n"),
    },
  });
  if (OPEN_GIT_WORK.some((name) => fs.existsSync(path.join(folder.gitDir, name)))) {
    return hold(
      say("بدأ تغيير في مجلد المشروع بـ Git ولم يكتمل.", "A change in the project folder was begun with Git and not finished."),
      "a merge, rebase or cherry-pick is still open in the project's main folder",
    );
  }
  if (!folder.branch) {
    return hold(
      say("مجلد المشروع مفتوح على نسخة قديمة.", "The project folder is open on an older version."),
      "the project's main folder is not on any branch (detached HEAD)",
    );
  }
  const wanted = item.targetBranch;
  if (folder.branch !== wanted && folder.tips.has(wanted)) {
    return hold(
      say(
        "مجلد المشروع مفتوح على نسخة غير التي يدخلها هذا العمل.",
        "The project folder is open on another version than the one this work goes into.",
      ),
      `the project's main folder is on branch ${folder.branch}, and the work goes into ${wanted}`,
    );
  }
  if (folder.branch === item.branchName) {
    return hold(
      say(
        "مجلد المشروع مفتوح على نسخة هذا العمل نفسه.",
        "The project folder is open on the copy with this work itself.",
      ),
      `the project's main folder is on branch ${folder.branch}, which is the branch of this work itself, so there is nothing to merge it into`,
    );
  }
  return { hold: null, folder, target: folder.branch };
}

/** A run that was cut off in the middle of a conflict left the folder half merged. */
async function clearOwnUnfinishedMerge(train: Train, item: MergeQueueItem): Promise<void> {
  const { cwd } = train;
  const folder = await readFolder(cwd);
  if ("said" in folder || folder.head !== item.checkpointSha) return;
  const open = openMergeIn(folder);
  if (!open || open !== folder.tips.get(item.branchName.trim())) return;
  // AUTO_MERGE is what Git itself wrote into the files. Any difference is somebody's work.
  const untouched = await runGit(cwd, ["diff", "--quiet", "--ignore-submodules=all", "AUTO_MERGE"]);
  if (untouched.ok) await runGitPatiently(train, ["merge", "--abort"]);
}

/**
 * The merge that an earlier run made from `start` and did not finish checking. `orOlder` accepts a merge
 * of the branch as it was then, although more commits have come to it since.
 */
async function findEarlierMerge(
  cwd: string,
  start: string | null,
  tip: string,
  target: string,
  orOlder: boolean,
): Promise<Merged | null> {
  if (!start) return null;
  const newest = await runGit(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]);
  const [head, base, merged] = newest.stdout.split(" ");
  if (!newest.ok || !head || head === start) return null;
  if (base === start && merged && (merged === tip || (orOlder && (await isInside(cwd, merged, tip))))) {
    return { target, before: start, after: head, isNew: true };
  }
  // Newer commits lie on top of it: it can still be checked, but not taken back.
  return (await isInside(cwd, tip, "HEAD")) && !(await isInside(cwd, tip, start))
    ? { target, before: start, after: null, isNew: true }
    : null;
}

/**
 * What the branch brings that a merge would not handle well. `inTheWay` are files of the folder that Git
 * does not keep there: it refuses to replace untracked ones by itself, but it replaces ignored ones
 * silently, such as the owner's real `.env`. `overlooked` are edited files of which Git was told not to
 * look at the edits. `pointers` are folders with a repository of their own, of which a commit holds only
 * a pointer and no file.
 */
async function findUnsavedFiles(
  folder: Folder,
  tip: string,
): Promise<{ fresh: string[]; inTheWay: string[]; overlooked: string[]; pointers: string[] } | { said: string }> {
  const changed = await runGit(folder.top, [
    "diff",
    "--raw",
    "--no-renames",
    "--ignore-submodules=none",
    "-z",
    `${folder.head}...${tip}`,
  ]);
  const tracked = await runGit(folder.top, ["ls-files", "-v", "-s", "-z"]);
  // A branch without a common start is refused by Git itself.
  const unread = [changed, tracked].find((res) => !res.ok && !/no merge base/i.test(res.stderr));
  if (unread) return { said: unread.stderr };
  // The other systems do not tell `Readme.md` from `README.md`.
  const fold = (name: string) => (process.platform === "linux" ? name : name.toLowerCase());
  // `<tag> <mode> <id> <stage>\t<name>`
  const index = namesIn(tracked).map((line) => {
    const [tag = "", mode = "", id = ""] = line.split(" ", 3);
    return { tag, mode, id, name: line.slice(line.indexOf("\t") + 1) };
  });
  const saved = new Set(index.map((entry) => fold(entry.name)));
  // Each name comes after its details: `:<mode before> <mode after> ...`.
  const listed = namesIn(changed);
  const changes = listed.flatMap((name, at) =>
    at % 2 === 1 ? [{ name, mode: listed[at - 1]!.split(" ")[1] ?? "" }] : [],
  );
  const added = changes.filter(({ name, mode }) => mode !== "000000" && !saved.has(fold(name)));
  const fresh = added.map(({ name }) => name);
  let pointers = added.filter(({ mode }) => mode === "160000").map(({ name }) => name);
  if (pointers.length > 0) {
    const submodules = await runGit(folder.top, ["config", "-z", "--blob", `${tip}:.gitmodules`, "--get-regexp", "\\.path$"]);
    const known = new Set(namesIn(submodules).map((line) => line.slice(line.indexOf("\n") + 1)));
    pointers = pointers.filter((name) => !known.has(name));
  }
  const isThere = (name: string) => {
    try {
      return Boolean(fs.lstatSync(path.join(folder.top, name), { throwIfNoEntry: false }));
    } catch {
      return false;
    }
  };
  const touched = new Set(changes.map(({ name }) => fold(name)));
  // A small letter stands for `--assume-unchanged`, and S for `--skip-worktree`. When Git gives up a merge,
  // it forgets edits of the first kind, also in files that the branch does not touch.
  const flagged = index
    .filter(({ tag, mode, name }) => tag !== "H" && mode !== "160000" && (tag !== "S" || touched.has(fold(name))))
    .filter(({ name }) => isThere(name));
  let ids: string[] = [];
  if (flagged.length > 0) {
    const names = flagged.map(({ name }) => name).join("\n");
    ids = (await runGit(folder.top, ["hash-object", "--stdin-paths"], 30_000, names)).stdout.split(/\r?\n/);
  }
  const overlooked = flagged.filter(({ id }, at) => id !== ids[at]).map(({ name }) => name);
  const inTheWay = [...fresh.filter(isThere), ...overlooked.filter((name) => touched.has(fold(name)))];
  return { fresh, inTheWay, overlooked, pointers };
}

/** Git resets the folder when it gives up a merge, and forgets the edits that it was told to overlook. */
function rememberEdits({ room }: Train, folder: Folder, names: readonly string[]): () => void {
  const edits = names.flatMap((name) => {
    const file = path.join(folder.top, name);
    try {
      return fs.statSync(file).size > MAX_REMEMBERED_BYTES ? [] : [{ file, content: fs.readFileSync(file) }];
    } catch {
      return [];
    }
  });
  return () => {
    for (const { file, content } of edits) {
      try {
        if (!fs.readFileSync(file).equals(content)) fs.writeFileSync(file, content);
      } catch (err) {
        room.log.warn(`Could not put back the local edits in ${file}: ${String(err)}`);
      }
    }
  };
}

/**
 * Merges one commit into the branch that is checked out. A merge that Git does not complete is taken
 * back before anything else happens, also when the plugin is being closed. `start` is where the project
 * stood before another branch of the same task was merged.
 */
async function mergeBranch(
  train: Train,
  item: MergeQueueItem,
  work: Work,
  start: string | null = null,
): Promise<MergeTry> {
  const { db, cwd } = train;
  const say = sayInBoardLanguage(db);
  const looked = await step(train, lookAtFolder(train, item));
  if (looked.hold) return { kind: "hold", hold: looked.hold };
  const { folder, target } = looked;
  const unsaved = await step(train, findUnsavedFiles(folder, work.tip));
  if ("said" in unsaved) return { kind: "hold", hold: unreadableFolder(say, unsaved.said) };
  const { fresh, inTheWay, overlooked, pointers } = unsaved;
  const some = (list: string[]) =>
    redactSensitiveText(`${list.slice(0, 8).join(", ")}${list.length > 8 ? ` +${list.length - 8}` : ""}`);
  if (pointers.length > 0) {
    const names = some(pointers);
    return {
      kind: "refused",
      target,
      why: say(
        `يحفظ Git هذه المجلدات كمشاريع مستقلة، فلن تصل ملفاتها إلى المشروع: ${isolated(names)}`,
        `Git keeps these folders as projects of their own, so their files would not reach the project: ${isolated(names)}`,
      ),
      forGm: `Each of these folders has a .git folder of its own in the task's worktree, so the branch holds only a pointer to it and none of its files: ${names}. The files exist only in that worktree. Send the task back to remove the inner .git folder and commit the files themselves.`,
    };
  }
  if (inTheWay.length > 0) {
    const names = some(inTheWay);
    const unseen = some(inTheWay.filter((name) => overlooked.includes(name)));
    return {
      kind: "hold",
      hold: {
        nothingMerged: true,
        mayGoBack: true,
        reason: say(
          `سيستبدل هذا العمل ملفات غير محفوظة في Git: ${isolated(names)}`,
          `This work would replace files that are not saved in Git: ${isolated(names)}`,
        ),
        forGm: [
          `Finished work cannot be merged because it would replace files in the project's main folder that are not saved in Git: ${names}. Never delete them.`,
          ...(unseen
            ? [
                `git status does not show the edits in ${unseen}, because Git was told to overlook them (git update-index --assume-unchanged or --skip-worktree).`,
              ]
            : []),
          "What may be the owner's own settings, keys or data: leave it alone, and send the task back to take its change to that file out of its branch.",
          "What an agent or a check left there: commit it in the main folder. If it differs from the branch, that becomes an ordinary conflict.",
        ].join("\n"),
      },
    };
  }
  db.updateMergeItem(item.id, {
    status: "merging",
    targetBranch: target,
    checkpointSha: start ?? folder.head,
    lastError: "",
  });
  const into = target === "main" || target === "master" ? "" : ` into ${target}`;
  const putBackEdits = rememberEdits(train, folder, overlooked);
  // Said in full, because the owner's own settings can make Git stop before the commit, stash edits or
  // open an editor.
  const res = await runGitPatiently(train, [
    "merge",
    "--no-ff",
    "--no-edit",
    "--commit",
    "--no-squash",
    "--no-autostash",
    "-m",
    `Merge branch '${work.branch}'${into}`,
    work.tip,
  ]);
  const failed = res.ok ? null : await takeBackFailedMerge(train, folder, work, { res, fresh, target });
  if (failed) putBackEdits();
  if (train.signal.aborted) throw new TrainStopped();
  if (failed) return failed;

  const newest = await step(train, runGit(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]));
  const [head, base, merged] = newest.stdout.split(" ");
  if (head === folder.head) return { kind: "merged", target, before: head, after: head, isNew: false };
  // The true parent: a commit may have landed between the look at the folder and the merge.
  return merged === work.tip && base
    ? { kind: "merged", target, before: base, after: head ?? null, isNew: true }
    : { kind: "merged", target, before: folder.head, after: null, isNew: true };
}

/** Finds out why Git did not complete a merge and leaves the folder as it was before. */
async function takeBackFailedMerge(
  train: Train,
  folder: Folder,
  work: Work,
  { res, fresh, target }: { res: GitResult; fresh: readonly string[]; target: string },
): Promise<MergeTry> {
  const { cwd } = train;
  const say = sayInBoardLanguage(train.db);
  const said = redactSensitiveText(res.stderr || res.stdout);
  if (res.timedOut) {
    // Git may still be at work, for example in a hook or at a passphrase, so its files are left alone.
    return {
      kind: "hold",
      hold: {
        reason: say("لم ينتهِ Git في الوقت المحدد.", "Git has not finished in time."),
        forGm: `Merging ${work.branch} into ${target} takes Git more than ${MERGE_GIT_TIMEOUT_MS / 60_000} minutes. Look for a Git hook, a passphrase prompt or a slow disk in the project's main folder.`,
      },
    };
  }
  const open = openMergeIn(folder);
  if (open === work.tip) {
    const unmerged = await runGit(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]);
    const abort = await runGitPatiently(train, ["merge", "--abort"]);
    const stuck = openMergeIn(folder) ? redactSensitiveText(abort.stderr) || "unknown reason" : null;
    const files = namesIn(unmerged).slice(0, 60);
    if (files.length > 0 || stuck) return { kind: "conflict", target, files, stuck };
  } else if (open || GIT_LOCKED_RE.test(said)) {
    return {
      kind: "hold",
      hold: {
        nothingMerged: true,
        reason: say(
          "برنامج آخر يستخدم Git في مجلد المشروع الآن.",
          "Another program is using Git in the project folder now.",
        ),
        forGm: `Finished work cannot be merged because another Git process holds the project's main folder. Git said: ${said.slice(0, 400)}\nIf no Git process is running there any more, it left a lock file behind.`,
      },
    };
  } else if (NOTHING_WRITTEN_RE.test(said)) {
    // Somebody saved a file there since the look at the folder.
    return { kind: "hold", hold: { ...unsavedEdits(say, `. Git said: ${said.slice(0, 400)}`), nothingMerged: true } };
  }
  const refused = said || "git merge failed";
  const usedFile = FILE_IN_USE_RE.exec(said)?.[1];
  const { stdout: head } = await runGit(cwd, ["rev-parse", "HEAD"]);
  if (open !== work.tip && head === folder.head) {
    // Git leaves the new files, and the changed ones too when it died. Both would block every further try.
    const result = await runGit(cwd, ["merge-tree", "--write-tree", folder.head, work.tip]);
    await putBackHalfWrittenFiles(folder, result.stdout.split(/\r?\n/, 1)[0] || work.tip, folder.head);
    for (const name of fresh) {
      try {
        fs.rmSync(path.join(folder.top, name), { force: true });
      } catch {
        // In use as well, or the empty folder of a submodule. The next try names it.
      }
    }
  }
  if (usedFile) {
    return {
      kind: "hold",
      hold: {
        nothingMerged: true,
        reason: say(
          `هذا الملف مفتوح في برنامج آخر: ${isolated(usedFile)}`,
          `Another program has this file open: ${isolated(usedFile)}`,
        ),
        forGm: `Finished work cannot be merged because another program keeps ${usedFile} open in the project's main folder. Stop it only when an agent or a check left it running.`,
      },
    };
  }
  train.room.log.warn(`Git did not merge ${work.branch} into ${target}: ${refused.slice(0, 400)}`);
  return {
    kind: "refused",
    target,
    why: say("لم يقبل Git هذا العمل.", "Git did not accept this work."),
    forGm: `Git said: ${refused.slice(0, 400)}`,
  };
}

/** Runs the owner's check commands on a merge and takes the merge back when it is to blame for a failure. */
async function verifyMerge(
  train: Train,
  item: MergeQueueItem,
  commands: readonly string[],
  merge: Merged,
  works: readonly Work[],
): Promise<Verdict> {
  const { cwd, signal } = train;
  const check = await step(train, runProjectVerificationHarness(cwd, commands, { signal }));
  if (!check.ran || check.passed) return { kind: "keep", note: check.summary, failing: null, checked: check.ran };
  // Work that adds a package is not to blame when nobody has installed it in this folder yet.
  if (check.missingPackages) return { kind: "keep", note: check.summary, failing: null, checked: false };
  const failing = { command: check.failedCommand ?? commands.join(", "), output: check.failureOutput };
  const changed: Hold = {
    reason: sayInBoardLanguage(train.db)(
      "تغيّر المشروع أثناء فحص هذا العمل، فيُفحص من جديد.",
      "The project changed while this work was being checked, so it is checked again.",
    ),
    forGm: `${item.branchName} could not be checked: the project's main folder changes during every check.`,
  };
  const undo = await step(train, undoMerge(train, merge));
  if (undo === "other_branch") {
    const looked = await step(train, lookAtFolder(train, { targetBranch: merge.target }));
    return { kind: "hold", hold: looked.hold ?? changed };
  }
  if (undo !== "undone") return { kind: "reject", note: check.summary, undo, failing };
  // A check that does not pass without this merge says nothing about the merge.
  const baseline = await step(train, runProjectVerificationHarness(cwd, [failing.command], { signal }));
  if (baseline.ran && baseline.passed) return { kind: "reject", note: check.summary, undo, failing };
  for (const work of works) {
    const again = await mergeBranch(train, { ...item, targetBranch: merge.target }, work, merge.before);
    if (again.kind !== "merged") {
      return { kind: "hold", hold: again.kind === "hold" ? again.hold : { ...changed, nothingMerged: true } };
    }
  }
  const why = baseline.ran
    ? "It failed the same way before this merge."
    : "Without this merge it gave no result, so nothing shows that the merge broke it.";
  return { kind: "keep", note: `${check.summary} ${why}`, failing, checked: true };
}

/** The merge broke a check of the owner. The task goes back to work, or somebody hears why it does not. */
async function rejectMerge(
  train: Train,
  item: MergeQueueItem,
  verdict: { note: string; undo: MergeUndo; failing: FailedCheck; targetBranch: string },
): Promise<MergeStep> {
  const { room, db, project } = train;
  const { projectId } = project;
  const { undo, note, failing, targetBranch } = verdict;
  const say = sayInBoardLanguage(db);
  const reason = `${tellUndo(undo, say)}. ${describeFailedCheck(failing.command, say)}`;
  db.updateMergeItem(item.id, {
    status: "failed",
    attempts: item.attempts + 1,
    checkpointSha: null,
    lastError: reason.slice(0, 400),
  });
  captureLessonFromFailure(db, {
    projectId,
    triggerKind: "harness_fail",
    antiPattern: `Post-merge verification failed for ${item.branchName}: ${note}`,
    fixPattern: "Run project verification commands after rebasing onto the latest target branch before finalizing.",
  });
  db.logActivity({
    projectId,
    taskId: item.taskId,
    actorSeatId: "seat_qa",
    kind: undo === "undone" ? "merge_train_rolled_back" : "merge_train_checks_failed",
    summary: reason,
  });

  // It was approved again meanwhile: that work is next in the queue and gets a merge and a check itself.
  if (db.findActiveMergeForTask(item.taskId)) return { outcome: "failed" };

  // Decision 1. ب: Never leave a task whose merge failed its checks silently marked `done`!
  const task = db.getTask(item.taskId);
  const onHold = !task || task.ownerKind !== "agent" || task.stage === "blocked" || !teamMayAct(train);
  if (task && !onHold && task.autoRevisionCount < repairLimit(db.getProject(projectId) ?? project)) {
    const failNote = (
      undo === "undone"
        ? `Post-merge verification failed and branch ${item.branchName} was rolled back: ${note}`
        : `Post-merge verification failed and ${item.branchName} is still in ${targetBranch}, so fix it forward: ${note}`
    ).slice(0, 380);
    db.updateTask(
      task.id,
      {
        stage: "doing",
        progressPct: 80,
        mergeStatus: "failed",
        // Shown on the task's card; the agent gets the details with its feedback.
        lastError: reason.slice(0, 400),
        autoRevisionCount: task.autoRevisionCount + 1,
      },
      "owner",
    );
    recordChangeRequest(db, task.id, "checks", { summary: note, details: failNote });
    db.logActivity({
      projectId,
      taskId: task.id,
      actorSeatId: "seat_builder",
      kind: "merge_train_reopened_for_fix",
      summary: say(`عاد العمل إلى الوكيل ليصلح ما فشل في الفحص: ${workName(db, task.id)}`, `The work went back to the agent to put right what the check found: ${workName(db, task.id)}`),
    });
    if (mergeHandlers.reopen) {
      await step(
        train,
        mergeHandlers.reopen(
          room,
          db,
          task.id,
          [
            `[POST-MERGE REGRESSION FIX] ${failNote}`,
            `The check ran in the project itself, on top of the newest work in ${targetBranch}. Run \`git merge ${targetBranch}\` in your worktree first, or you will not see the failure there.`,
            "Then fix the integration issue cleanly, run verification checks, and resubmit evidence.",
            wrapUntrustedData("check_output", failing.output, 1_200),
          ].join("\n"),
        ).catch(() => undefined),
      );
    }
    return { outcome: "failed" };
  }
  const why = !task
    ? "Its task was deleted meanwhile."
    : onHold
      ? "The task is on hold, so it was not sent back."
      : `This task was already sent back ${task.autoRevisionCount} times, so it was not sent back again.`;
  const title = workName(db, item.taskId);
  await raiseMergeProblem(train, item, {
    forGm: [
      `${describeUndo(undo, item.branchName, targetBranch)}: ${note} ${why}`,
      DECIDE,
      wrapUntrustedData("check_output", failing.output, 1_200),
    ].join("\n"),
    title:
      undo === "undone"
        ? say(`عمل لم يدخل المشروع: ${title}`, `Work did not go into the project: ${title}`)
        : say(`عمل في المشروع لم ينجح فحصه: ${title}`, `Work in the project did not pass its check: ${title}`),
    reason,
  });
  return { outcome: "failed" };
}

/** Two branches changed the same lines. The merge is taken back already, and a resolver gets one try. */
async function handleConflict(
  train: Train,
  item: MergeQueueItem,
  conflict: Extract<MergeTry, { kind: "conflict" }>,
): Promise<MergeStep> {
  const { room, db, project } = train;
  const say = sayInBoardLanguage(db);
  const { projectId } = project;
  const { target: targetBranch, files: conflictFiles, stuck, inWorktree } = conflict;

  if (
    !stuck &&
    (conflictFiles.length > 0 || inWorktree) &&
    item.attempts < 1 &&
    teamMayAct(train) &&
    typeof room.sdk?.threads?.spawn === "function"
  ) {
    // Written first: a plugin that closes while the chat starts must not start a second one afterwards.
    db.updateMergeItem(item.id, {
      status: "resolving_conflict",
      conflictFiles,
      checkpointSha: null,
      resolverThreadId: null,
      attempts: item.attempts + 1,
      lastError: say("يعمل وكيل على حل التعارض.", "An agent is working on the clash."),
    });
    try {
      const { selectAdaptiveModelCandidates } = await import("./adaptive-router");
      const { spawnWithSmartFailover } = await import("./orchestrator");
      const execSpec = selectAdaptiveModelCandidates(db, {
        seatId: "seat_builder",
        projectId,
        riskLevel: "high",
        attemptIndex: item.attempts,
        stageName: "merge",
      });
      const { spawned: resolver } = await step(
        train,
        spawnWithSmartFailover({
          room,
          db,
          baseArgs: {
            projectId,
            environment: { type: "reuse", environmentId: item.environmentId },
            title: `[Conflict Resolver] ${item.branchName}`,
            visibility: "hidden",
            pluginMetadata: {
              boardRole: "worker",
              taskId: item.taskId,
              projectId,
              mergeQueueItemId: item.id,
            },
            prompt: [
              inWorktree
                ? `The worktree of ${item.branchName} is in the middle of a merge or rebase that was never finished, so its work cannot be merged.`
                : `Merge Train detected git conflicts merging ${item.branchName} into ${targetBranch}.`,
              conflictFiles.length > 0 ? `Conflicting files: ${conflictFiles.join(", ")}` : "",
              `${
                inWorktree
                  ? `Finish it inside this worktree and end on branch ${item.branchName}`
                  : `Run \`git merge ${targetBranch}\` inside this worktree`
              }, resolve conflicts carefully without breaking either feature, run verification checks, and finish cleanly.`,
            ]
              .filter(Boolean)
              .join("\n"),
          },
          candidates: execSpec.candidates,
          fallbackPerm: execSpec.permissionMode,
          actorSeatId: "seat_builder",
          projectIdForLog: projectId,
          taskId: item.taskId,
          label: `Conflict Resolver ${item.branchName}`,
        }),
      );
      if (db.getMergeItem(item.id)?.status !== "resolving_conflict") {
        // The task went back to work while the chat started, and needs its worktree for itself.
        stopResolverThread(room, resolver.id);
        return { outcome: "conflicted" };
      }
      db.updateMergeItem(item.id, { resolverThreadId: resolver.id });
      db.logActivity({
        projectId,
        taskId: item.taskId,
        actorSeatId: "seat_builder",
        kind: "merge_conflict_resolving",
        summary: say(
          `يتعارض العمل مع عمل آخر، وبدأ وكيل بحل ذلك. الملفات: ${conflictFiles.length}.`,
          `The work clashes with other work, and an agent has started to solve that. Files: ${conflictFiles.length}.`,
        ),
      });
      return { outcome: "conflicted" };
    } catch (err) {
      if (err instanceof TrainStopped) throw err;
      // Fall through to conflict status below.
    }
  }

  if (stuck) room.log.warn(`Undoing the merge of ${item.branchName} failed: ${stuck}`);
  const files = isolated(conflictFiles.join(", ").slice(0, 300));
  const reason = stuck
    ? say("تعذّر إرجاع مجلد المشروع إلى ما كان عليه.", "The project folder could not be put back as it was.")
    : inWorktree
      ? say("في نسخة هذا العمل تعارض لم يُحل.", "The copy with this work holds a clash that nobody has solved.")
      : say(`تغيّرت الملفات نفسها في عمل آخر: ${files}`, `Other work changed the same files: ${files}`);
  db.updateMergeItem(item.id, {
    status: "conflict",
    conflictFiles,
    attempts: item.attempts,
    checkpointSha: null,
    lastError: reason,
  });
  captureLessonFromFailure(db, {
    projectId,
    scopePaths: conflictFiles,
    triggerKind: "escalation",
    antiPattern: inWorktree
      ? `Work was handed in while the worktree of ${item.branchName} was in the middle of a merge or rebase`
      : `Merge conflict merging ${item.branchName} into ${targetBranch}`,
    fixPattern: inWorktree
      ? "Finish or abort every merge and rebase, and commit, before handing work in."
      : `Rebase or coordinate ownedPaths before editing ${conflictFiles.slice(0, 4).join(", ") || "shared files"}.`,
  });
  db.logActivity({
    projectId,
    taskId: item.taskId,
    actorSeatId: "seat_gm",
    kind: "merge_train_conflict",
    summary: say(`يتعارض العمل مع عمل آخر. ${reason}`, `The work clashes with other work. ${reason}`),
  });
  await raiseMergeProblem(train, item, {
    forGm: `${
      inWorktree
        ? `The worktree of ${item.branchName} is in the middle of a merge or rebase that was never finished`
        : `${item.branchName} conflicts with ${targetBranch}`
    } in: ${conflictFiles.join(", ") || "unknown files"}. Its branch and worktree are untouched.${
      stuck
        ? " The main checkout is still in the middle of this merge because `git merge --abort` failed; clear that first."
        : ""
    }\n${DECIDE}`,
    title: `${say("عمل يتعارض مع عمل آخر", "Work clashes with other work")}: ${workName(db, item.taskId)}`,
    reason,
  });
  return { outcome: "conflicted" };
}

/** The branches whose work is in the branch that is checked out, or null when Git cannot tell. */
async function listMergedBranches(cwd: string): Promise<Set<string> | null> {
  const merged = await runGit(cwd, ["for-each-ref", "--merged=HEAD", "--format=%(refname:lstrip=2)", BRANCHES]);
  return merged.ok ? new Set(merged.stdout.split(/\r?\n/)) : null;
}

/**
 * Work that the train could not merge still arrives when somebody merges its branch by hand, or inside
 * another branch that was built on it. Returns whether any of it is in the project now.
 */
async function settleStuckMerges(train: Train): Promise<boolean> {
  const { room, db, project, cwd } = train;
  const stuck = db.listStuckMerges(project.projectId);
  const inside = stuck.length > 0 && fs.existsSync(cwd) ? await step(train, listMergedBranches(cwd)) : null;
  let settled = false;
  for (const item of stuck) {
    if (!inside?.has(item.branchName)) continue;
    // Its worktree may hold work that this branch does not have.
    const { environmentId } = item;
    const worktree = await step(train, readWorktree(train, environmentId));
    if (worktree) {
      if ((await step(train, readWorktreeState(room, environmentId, worktree))) !== "clean") continue;
      if (!(await step(train, isInside(cwd, worktree.commit, "HEAD")))) continue;
    } else if (!inside.has((await step(train, findSavedBranch(room, environmentId, item.branchName))) ?? "")) {
      continue;
    }
    if ((await step(train, findMissingWork(train, item, item.branchName))).length > 0) continue;
    // Retry or a new approval may have put it on its way meanwhile.
    if (db.getMergeItem(item.id)?.status !== item.status) continue;
    db.updateMergeItem(item.id, { status: "merged", conflictFiles: [], lastError: "" });
    db.logActivity({
      projectId: project.projectId,
      taskId: item.taskId,
      actorSeatId: "seat_gm",
      kind: "merge_train_nothing_new",
      summary: sayInBoardLanguage(db)("دخل هذا العمل المشروع بطريق آخر.", "This work reached the project in another way."),
    });
    settled = true;
  }
  return settled;
}

const failingChecksKey = (projectId: string) => `merge_failing_check:${projectId}`;

function describeFailedCheck(command: string, say: Say): string {
  const name = isolated(redactSensitiveText(command).slice(0, 80));
  return say(`لم ينجح هذا الفحص: ${name}`, `This check did not pass: ${name}`);
}

/** Reports a broken check once, not once per merge and not again after a reload. */
async function reportFailingChecks(
  train: Train,
  item: MergeQueueItem,
  merged: string,
  note: string,
  failing: FailedCheck,
): Promise<void> {
  const { db, project } = train;
  const say = sayInBoardLanguage(db);
  const key = failingChecksKey(project.projectId);
  if (db.getMeta(key) === failing.command) return;
  await raiseMergeProblem(train, item, {
    forGm: [
      `${merged}, and the project's checks fail there. ${note}`,
      "Find out what broke them and fix it forward in one task, unless such a task already exists.",
      wrapUntrustedData("check_output", failing.output, 1_200),
    ].join("\n"),
    title: say(`فحوص المشروع لا تنجح: ${project.name}`, `The project's checks do not pass: ${project.name}`),
    reason: describeFailedCheck(failing.command, say),
  });
  db.setMeta(key, failing.command);
}

/** The owner's check cannot decide, so every merge goes in unchecked until somebody puts that right. */
async function reportMissingVerdict(train: Train, item: MergeQueueItem, merged: string, note: string): Promise<void> {
  const { db, project } = train;
  const key = failingChecksKey(project.projectId);
  if (db.getMeta(key) === note) return;
  const say = sayInBoardLanguage(db);
  await raiseMergeProblem(train, item, {
    forGm: `${merged}, but the owner's own check gave no result. ${note}\nFind out what keeps it from running in the project's main folder and put that right. Until then nothing checks what is merged.`,
    title: say(`تدخل الأعمال المشروع بلا فحص: ${project.name}`, `Work goes into the project unchecked: ${project.name}`),
    reason: say("أمر الفحص الذي حددته لم يعطِ نتيجة في مجلد المشروع.", "Your check command gave no result in the project folder."),
  });
  db.setMeta(key, note);
}

/**
 * Runs the checks found in the project once after a series of merges. They only inform the Project GM.
 * Returns false when newer work stopped them.
 */
async function checkMergedWork(train: Train, items: readonly MergeQueueItem[]): Promise<boolean> {
  const { db, project, cwd } = train;
  const check = await step(train, runInformingChecks(cwd, detectProjectVerifyCommands(cwd)));
  if (check.stopped) return false;
  const last = items[items.length - 1]!;
  const branches = items.map((m) => m.branchName).join(", ").slice(0, 200);
  const failed = check.ran && !check.passed;
  const say = sayInBoardLanguage(db);
  const works = items
    .slice(-5)
    .map((m) => isolated(workName(db, m.taskId)))
    .join(say("، ", ", "));
  const summary = failed
    ? describeFailedCheck(check.failedCommand ?? "", say)
    : check.ran
      ? say(`نجحت فحوص المشروع بعد دخول ${works}.`, `The project's checks passed with ${works} in it.`)
      : say(`لم تعطِ فحوص المشروع نتيجة بعد دخول ${works}.`, `The project's checks gave no result with ${works} in it.`);
  db.logActivity({
    projectId: project.projectId,
    taskId: last.taskId,
    actorSeatId: "seat_qa",
    kind: failed ? "merge_train_checks_failed" : "merge_train_checked",
    summary,
  });
  if (failed) {
    for (const m of items) db.updateMergeItem(m.id, { lastError: summary });
    await reportFailingChecks(train, last, `${branches} merged`, check.summary, {
      command: check.failedCommand ?? "",
      output: check.failureOutput,
    });
  } else if (check.ran) {
    db.setMeta(failingChecksKey(project.projectId), null);
  }
  return true;
}

/** Scheduled and final checks of a project: they start when nothing is being merged there any more. */
export async function runChecksAfterMerges(
  projectId: string,
  cwd: string,
  commands: readonly string[],
): Promise<HarnessRunResult> {
  const trains = runsIn(projectId, workingTreeOf(cwd));
  await Promise.all(trains.map((run) => run.done.catch(() => undefined)));
  const stopped = trains.find((run) => run.stop.signal.aborted)?.stop.signal;
  return stopped
    ? runProjectVerificationHarness(cwd, commands, { signal: stopped })
    : runInformingChecks(cwd, commands);
}

/**
 * Checks that only inform. One run per working tree at a time, shared by everybody who asks for the same
 * commands, and stopped as soon as a merge needs the files.
 */
function runInformingChecks(cwd: string, commands: readonly string[]): Promise<HarnessRunResult> {
  const key = [cwd, ...commands].join("\n");
  const folder = workingTreeOf(cwd);
  const running = informingChecks.get(folder);
  if (running?.key === key && !running.stop.signal.aborted) return running.result;
  running?.stop.abort();
  const stop = new AbortController();
  const result = (async () => {
    await running?.result.catch(() => undefined);
    return runProjectVerificationHarness(cwd, commands, { signal: stop.signal, informs: true });
  })().finally(() => {
    if (informingChecks.get(folder)?.stop === stop) informingChecks.delete(folder);
  });
  informingChecks.set(folder, { key, stop, result });
  return result;
}

/** Ends informing checks in one working tree, or everywhere, and waits until they let go of its files. */
async function stopInformingChecks(folder?: string): Promise<void> {
  const runs = [...informingChecks].filter(([where]) => folder === undefined || where === folder).map(([, run]) => run);
  for (const run of runs) run.stop.abort();
  await Promise.all(runs.map((run) => run.result.catch(() => undefined)));
}
