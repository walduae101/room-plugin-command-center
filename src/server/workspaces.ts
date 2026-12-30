import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TaskItem } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { checkedOutBranch } from "./git";
import {
  BRANCHES,
  hasArrived,
  isInside,
  namesIn,
  OPEN_REBASE,
  readFolder,
  readWorktree,
  runGit,
  type Worktree,
} from "./merge-train";
import { redactSensitiveText } from "./redaction";

/** The folder that holds a task's work, and the branch that it stands on. */
export type WorkPlace = { environmentId: string | null; branchName: string | null };
/** What a new worktree starts from. */
export type BaseBranch = { kind: "default" } | { kind: "named"; name: string };

/** Commits that the plugin makes by itself never depend on the owner's own Git identity, keys or hooks. */
const AS_PLUGIN = ["-c", "commit.gpgsign=false", "-c", "user.name=Executive Center", "-c", "user.email=executive-center@localhost"];
const SAVE_TIMEOUT_MS = 120_000;
const FOLDER_POLL_MS = 1_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A chat as Cloudroom lists it, with the folder and the branch that it works on. */
export type Chat = Awaited<ReturnType<RoomPluginApi["sdk"]["threads"]["list"]>>[number];
const CHATS_AT_ONCE = 200;
const WORKING = new Set(["active", "pending", "starting", "stopping"]);

/** An agent works there now, or a message for it is on its way. */
export const isAtWork = (chat: Chat): boolean => WORKING.has(chat.status) || chat.queuedWork === "waiting";

/** The id of this app before version 2, when it was called Command Center. */
export const OLD_ID = "command-center";
/** The note on the board that it was moved here from the old id, and when. */
export const TAKEN_OVER_AT = "taken_over_at";
const takenOverAt = new WeakMap<RoomPluginApi, number>();

/** Whether this board came from the old id. */
export function rememberTakeOver(room: RoomPluginApi, db: Pick<ExecutiveCenterDb, "getMeta">): boolean {
  const at = Number(db.getMeta(TAKEN_OVER_AT)) || 0;
  takenOverAt.set(room, at);
  return at > 0;
}

/**
 * Whether this plugin started a chat. Every other one is the owner's. Cloudroom never changes who started a chat,
 * so the chats from before the move still carry the old id.
 */
export const isTeamChat = (room: RoomPluginApi, chat: { originPluginId?: string | null; createdAt?: number | null }): boolean =>
  Boolean(chat.originPluginId) &&
  (chat.originPluginId === room.pluginId || (chat.originPluginId === OLD_ID && (chat.createdAt ?? 0) < (takenOverAt.get(room) ?? 0)));

/** All chats that fit, hidden ones too. It fails as a whole, so a part is never taken for all of them. */
export async function listChats(
  room: RoomPluginApi,
  filter: { projectId?: string; environmentId?: string; archived: boolean },
): Promise<Chat[]> {
  const found = new Map<string, Chat>();
  for (;;) {
    const known = found.size;
    const page = await room.sdk.threads.list({ ...filter, includeHidden: true, limit: CHATS_AT_ONCE, offset: known });
    for (const chat of page) found.set(chat.id, chat);
    if (page.length < CHATS_AT_ONCE || found.size === known) return [...found.values()];
  }
}

/** What the plugin noted on its chats when it started them: the task, the project and the role. */
export async function listChatNotes(
  room: RoomPluginApi,
  chats: readonly Chat[],
): Promise<Map<string, Record<string, unknown>>> {
  const notes = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < chats.length; i += CHATS_AT_ONCE) {
    const threadIds = chats.slice(i, i + CHATS_AT_ONCE).map((c) => c.id);
    const { threads } = await room.sdk.threads.experimental_listPluginMetadata({ threadIds });
    for (const { threadId, metadata } of threads) notes.set(threadId, metadata);
  }
  return notes;
}

export function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * The folder of a chat. Cloudroom answers a start before the folder exists, so a chat that is just
 * starting is asked again until `waitMs` is over. `isOver`: it ended without ever getting one.
 */
async function findFolderOfChat(
  room: RoomPluginApi,
  threadId: string,
  waitMs: number,
): Promise<{ environmentId: string | null; branchName: string | null; isOver: boolean }> {
  const until = Date.now() + waitMs;
  for (;;) {
    let chat: { environmentId?: string | null; environmentBranchName?: string | null; status?: string } | null;
    try {
      chat = await room.sdk.threads.get({ threadId });
    } catch (err) {
      return { environmentId: null, branchName: null, isOver: /not.?found|404|deleted/i.test(String(err)) };
    }
    const environmentId = chat?.environmentId || null;
    const status = chat?.status;
    if (environmentId || (status !== "starting" && status !== "pending") || Date.now() >= until) {
      const isOver = !environmentId && (status === "idle" || status === "error");
      return { environmentId, branchName: chat?.environmentBranchName ?? null, isOver };
    }
    await pause(FOLDER_POLL_MS);
  }
}

/** The branch a folder stands on. The folder itself knows best: agents switch and rename branches there. */
async function findBranchOfFolder(room: RoomPluginApi, environmentId: string): Promise<string | null> {
  if (typeof room.sdk?.environments?.get !== "function") return null;
  try {
    const env = await room.sdk.environments.get({ environmentId });
    return (env?.path ? checkedOutBranch(env.path) : null) ?? env?.branchName ?? null;
  } catch {
    return null;
  }
}

/** Where the files of a task lie while it is worked on. Null when Cloudroom does not say it soon. */
export async function resolveTaskWorktreeRoot(
  room: RoomPluginApi,
  environmentId: string | null | undefined,
): Promise<string | null> {
  if (!environmentId || typeof room.sdk?.environments?.get !== "function") return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const env = await Promise.race([
      room.sdk.environments.get({ environmentId }).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1_500);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
    const p = env && typeof env === "object" ? (env as { path?: unknown }).path : null;
    return typeof p === "string" && p.trim() ? p.trim() : null;
  } catch {
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Puts on record where a task works now: its chat knows the folder, and the folder knows the branch. What
 * nobody can tell stays as it is, except the branch of another folder. A chat that ended before it got a
 * folder leaves the task with the one that it worked in before.
 */
export async function hydrateTaskEnvironmentFromThread(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
  threadId?: string | null,
  waitMs = 0,
): Promise<WorkPlace> {
  const task = db.getTask(taskId);
  if (!task) return { environmentId: null, branchName: null };
  const chat = threadId ?? task.activeThreadId ?? db.getTaskStartState(taskId).started?.threadId ?? null;
  const found =
    chat && typeof room.sdk?.threads?.get === "function" ? await findFolderOfChat(room, chat, waitMs) : null;
  const environmentId =
    found?.environmentId ??
    task.environmentId ??
    (!chat || found?.isOver ? (findLastFolder(db, task) ?? null) : null);
  const branchName =
    (environmentId ? await findBranchOfFolder(room, environmentId) : null) ??
    (environmentId === found?.environmentId ? found?.branchName : null) ??
    (environmentId === task.environmentId ? task.branchName : null) ??
    db.listTaskWorkspaces(taskId).find((w) => w.environmentId === environmentId && w.branchName)?.branchName ??
    null;

  const now = db.getTask(taskId);
  if (!now) return { environmentId: null, branchName: null };
  // Another agent took over during the look, in a folder of its own.
  const isStale =
    now.activeThreadId !== task.activeThreadId ||
    (now.environmentId !== task.environmentId && now.environmentId !== environmentId);
  if (isStale) return { environmentId: now.environmentId, branchName: now.branchName };
  if (environmentId !== now.environmentId || branchName !== now.branchName) {
    db.updateTask(taskId, { environmentId, branchName }, "owner");
  }
  return { environmentId, branchName };
}

/** The folder that the task used last in the project it belongs to now. */
function findLastFolder(db: ExecutiveCenterDb, task: TaskItem): string | undefined {
  return db
    .listTaskWorkspaces(task.id)
    .find((w) => w.environmentId && !w.discarded && w.projectId === task.projectId)?.environmentId;
}

/** Where a chat works. Its branch is null while nobody knows it. */
export async function findPlaceOfChat(room: RoomPluginApi, threadId: string, waitMs = 0): Promise<WorkPlace> {
  const { environmentId, branchName } = await findFolderOfChat(room, threadId, waitMs);
  if (!environmentId) return { environmentId: null, branchName: null };
  return { environmentId, branchName: (await findBranchOfFolder(room, environmentId)) ?? branchName };
}

/**
 * One of two attempts at a task that is not used. The upkeep puts its folder away like any other, with the
 * same regard for the owner and for pictures that a card shows. Without a folder there is only a chat.
 */
export async function putAwayAttempt(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  threadId: string,
): Promise<void> {
  const place = await findPlaceOfChat(room, threadId);
  if (place.environmentId) db.rememberTaskWorkspace(task.id, { projectId: task.projectId, ...place }, true);
  else await room.sdk.threads.archive({ threadId });
}

const FOLDER_CODES = new Set([
  "environment_not_ready",
  "environment_not_found",
  "environment_parked",
  "environment_removing",
  "workspace_busy",
  "worktree_checkout_missing",
  "worktree_restore_failed",
]);

/** Whether Cloudroom refused a start because of the folder it was to work in, and not because of the model. */
export function isFolderRefused(err: unknown): boolean {
  const { code } = (err ?? {}) as { code?: unknown };
  if (typeof code === "string" && FOLDER_CODES.has(code)) return true;
  if (code === "provider_unavailable") return false;
  return /HTTP 409|already in use|using this workspace|Cannot checkout branch|environment.*not found|worktree/i.test(
    String(err),
  );
}

export const isFolderStillMade = (err: unknown): boolean => /still being prepared/i.test(String(err));

/** A folder that was put away and cannot be rebuilt would only fail after the start. */
export async function canReuseFolder(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  environmentId: string,
): Promise<boolean> {
  if (typeof room.sdk?.environments?.get !== "function") return true;
  try {
    const env = await room.sdk.environments.get({ environmentId });
    if (env?.lifecycle?.restoreError || env?.status === "destroyed" || env?.status === "error") return false;
    const cwd = db.getProject(task.projectId)?.sourcePath ?? "";
    if (!env?.path || !env.branchName || fs.existsSync(env.path) || !fs.existsSync(cwd)) return true;
    // Cloudroom rebuilds it from its branch, and that one may have gone after the merge.
    return (await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${BRANCHES}${env.branchName}`])).ok;
  } catch {
    // The start itself says what is wrong.
    return true;
  }
}

/** What the next agent in a folder has to bring in first: work of its task that only another branch has. */
export async function describeMissingWork(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  environmentId: string,
): Promise<string> {
  const places = db.listTaskWorkspaces(task.id).filter((w) => !w.discarded && w.projectId === task.projectId);
  const names = new Set(places.map((w) => w.branchName).filter(Boolean));
  const cwd = db.getProject(task.projectId)?.sourcePath ?? "";
  if (names.size < 2 || !fs.existsSync(cwd)) return "";
  const worktree = await readWorktree({ room, cwd }, environmentId);
  if (!worktree || worktree.isProjectFolder || worktree.isForeign) return "";
  const missing: string[] = [];
  for (const name of names) {
    const tip = worktree.tips.get(name);
    if (!tip || name === worktree.branch || (await hasArrived(cwd, tip, worktree.commit))) continue;
    if (!(await hasArrived(cwd, tip))) missing.push(isPlainName(name) ? name : tip);
  }
  return describeFirstJob(missing, []);
}

/** What the next agent has to know about work that its folder does not contain. */
type Leftover = { folder: string; why: string };

/**
 * Commits what a folder of a task still holds and puts it on a branch when it stands on none. Null when
 * the folder is gone, or is not the task's own.
 */
export async function saveFolder(
  room: RoomPluginApi,
  cwd: string,
  environmentId: string,
  recorded: string,
  title: string,
): Promise<{ branch: string; commit: string; left: Leftover | null } | null> {
  const worktree = await readWorktree({ room, cwd }, environmentId);
  if (!worktree || worktree.isProjectFolder || worktree.isForeign) return null;
  const { top } = worktree;
  const left = await commitRest(worktree, title);
  const { branch } = worktree;
  const commit = (await runGit(top, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout;
  if (branch || !commit) return { branch: branch ?? "", commit, left };

  const tip = worktree.tips.get(recorded);
  const names = [
    ...(recorded && (!tip || (await isInside(top, tip, commit))) ? [recorded] : []),
    `${recorded || "task"}-${commit.slice(0, 8)}`,
  ];
  for (const name of names) {
    if ((await runGit(top, ["checkout", "-q", "-B", name])).ok) return { branch: name, commit, left };
  }
  return { branch: "", commit, left };
}

async function commitRest(worktree: Worktree, title: string): Promise<Leftover | null> {
  const { top, gitDir } = worktree;
  const status = await runGit(top, ["status", "--porcelain", "--untracked-files=normal"], SAVE_TIMEOUT_MS);
  if (status.ok && !status.stdout) return null;
  if (!status.ok) return { folder: top, why: "Git could not read them" };
  const unmerged = namesIn(await runGit(top, ["diff", "--name-only", "--diff-filter=U", "-z"]));
  if (unmerged.length > 0 || OPEN_REBASE.some((name) => fs.existsSync(path.join(gitDir, name)))) {
    return { folder: top, why: "a merge or rebase is still open there" };
  }
  const message = `Save unfinished work: ${redactSensitiveText(title).replace(/\s+/g, " ").slice(0, 100)}`;
  const added = await runGit(top, ["add", "--all"], SAVE_TIMEOUT_MS);
  const saved =
    added.ok && (await runGit(top, [...AS_PLUGIN, "commit", "-q", "--no-verify", "-m", message], SAVE_TIMEOUT_MS)).ok;
  return saved ? null : { folder: top, why: "Git refused to save them" };
}

/** Everything a new folder for a task needs: where it starts, and what its agent has to bring in first. */
export type FolderPlan = {
  baseBranch: BaseBranch;
  /** Goes before the rest of the prompt; empty when the folder has all of the task's work. */
  lead: string;
};

/**
 * Plans a new folder for a task. It starts from the task's own branch, so the work of the earlier steps
 * goes on; a task without a commit of its own starts from the branch that the project folder stands on,
 * which is the one its work is merged into. Uncommitted work of the old folders is saved first.
 */
export async function planNewFolder(room: RoomPluginApi, db: ExecutiveCenterDb, task: TaskItem): Promise<FolderPlan> {
  const cwd = db.getProject(task.projectId)?.sourcePath ?? "";
  const places = db
    .listTaskWorkspaces(task.id)
    .filter((w) => !w.discarded && w.projectId === task.projectId);
  let project = cwd && fs.existsSync(cwd) ? await readFolder(cwd) : null;
  if (!project || "said" in project) {
    // A project on another computer: nobody here can look at its branches.
    const names = [...new Set(places.map((w) => w.branchName).filter(Boolean))];
    return { baseBranch: { kind: "default" }, lead: describeFirstJob(names, []) };
  }

  const names: string[] = [];
  const left: Leftover[] = [];
  const seen = new Set<string>();
  for (const place of places) {
    names.push(place.branchName);
    if (!place.environmentId || seen.has(place.environmentId)) continue;
    seen.add(place.environmentId);
    const saved = await saveFolder(room, cwd, place.environmentId, place.branchName, task.title);
    if (!saved) continue;
    // What the folder stands on is newer than what was on record.
    names.splice(names.length - 1, 0, saved.branch);
    if (saved.branch) {
      db.rememberTaskWorkspace(task.id, { ...place, branchName: saved.branch });
    }
    if (saved.left) left.push(saved.left);
  }
  if (seen.size > 0) {
    const again = await readFolder(cwd);
    if (!("said" in again)) project = again;
  }

  const { tips, branch, head } = project;
  const own: Array<{ name: string; tip: string }> = [];
  for (const name of new Set(names.filter(Boolean))) {
    const tip = tips.get(name);
    if (!tip || name === branch) continue;
    if (!(await isInside(cwd, tip, head || "HEAD"))) own.push({ name, tip });
  }
  const [base, ...older] = own;
  if (!base) {
    return {
      baseBranch: branch && head ? { kind: "named", name: branch } : { kind: "default" },
      lead: describeFirstJob([], left),
    };
  }
  const missing: string[] = [];
  for (const other of older) {
    if (!(await isInside(cwd, other.tip, base.tip))) missing.push(isPlainName(other.name) ? other.name : other.tip);
  }
  return { baseBranch: { kind: "named", name: base.name }, lead: describeFirstJob(missing, left) };
}

/** How many commits of `tip` only stand on branches that fit `names`. Null when Git cannot tell. */
export async function countOwnCommits(cwd: string, tip: string, names: string): Promise<number | null> {
  const others = [`--exclude=${names}`, "--branches", `--exclude=*/${names}`, "--remotes"];
  const count = await runGit(cwd, ["rev-list", "--count", tip, "--not", ...others], SAVE_TIMEOUT_MS);
  return count.ok ? Number(count.stdout) : null;
}

/** A branch name that can stand in a command as it is. */
export const isPlainName = (name: string): boolean => /^[\p{L}\p{N}_][\p{L}\p{N}_./+@#-]*$/u.test(name);

function describeFirstJob(branches: readonly string[], left: readonly Leftover[]): string {
  const known = branches.filter((name) => isPlainName(name));
  if (known.length === 0 && left.length === 0) return "";
  return [
    "## Do This First",
    "Earlier steps of this task left work that your folder does not contain. Bring it in before anything else:",
    ...known.map((name) => `- Run \`git merge ${name}\`.`),
    ...left.map(
      ({ folder, why }) =>
        `- ${folder} has changes that are not committed (${why}). Copy what this task still needs from there, and leave that folder as it is.`,
    ),
  ].join("\n");
}
