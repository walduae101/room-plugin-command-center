import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { FolderKeptReason, ProjectProfile, TaskItem, WorkFolders } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { resolveKeptFilesRoot } from "./browser-and-terminal";
import type { ExecutiveCenterDb, TaskWorkspace } from "./db";
import { isPathInsideRoots, isSensitiveLocalFile } from "./evidence-media";
import { hasCommits, readHead } from "./git";
import { checkLeftOverWork, hasRecentWork, listOpenBranches, readLeftOverWork } from "./left-over-work";
import { BRANCHES, countMergeRuns, enqueueTaskForMergeTrain, hasArrived, readWorktree, runGit } from "./merge-train";
import { findOnlyCopy } from "./only-copies";
import { redactSensitiveText } from "./redaction";
import { startingTaskIds } from "./task-start";
import { type Chat, groupBy, isAtWork, isTeamChat, listChatNotes, listChats } from "./workspaces";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** A project with more finished folders than this gives the oldest ones back before their day is over. */
const FINISHED_FOLDERS_KEPT = 20;
const FOLDERS_PER_MINUTE = 2;
const BRANCHES_PER_MINUTE = 5;
/** A branch that somebody still uses this long after its folder went stays for good. */
const BRANCH_PATIENCE_MS = 7 * DAY_MS;
/** The owner's clean-up waits while more agents than this start or merge. */
const BUSY_AGENTS = 2;
/** Cloudroom removes a folder at once, or it keeps it. */
const REMOVAL_TIME_MS = 5 * 60_000;
const COUNT_TTL_MS = 5 * 60_000;
const CLEAN_UP = "old_folders_clean_up";
/** Chats that go on for good, whatever task they once had in hand. */
const STANDING_ROLES = new Set<unknown>(["gm", "executive_ops", "project_gm", "seat_agent"]);

type WorkFolder = { projectId: string; environmentId: string };
/** `asked`: its chats are in the archive, so Cloudroom removes it. `none`: there is no folder to remove. */
type Outcome = "asked" | "none" | FolderKeptReason;
type CleanUp = {
  status: "running" | "stopped" | "done";
  startedAt: number;
  endedAt: number | null;
  total: number;
  /** Folders that nobody has looked at yet. */
  waiting: WorkFolder[];
  asked: Array<{ folder: string; at: number }>;
  removed: number;
  kept: Partial<Record<FolderKeptReason, number>>;
};

/** A finished task whose work the project has, or that had none. */
const isMerged = (task: TaskItem): boolean =>
  task.stage === "done" && (task.mergeStatus === "merged" || task.mergeStatus === "no_changes");
/** The team is through with it; a branch that the owner merges by hand may still wait for him. */
const isSettled = (task: TaskItem): boolean => isMerged(task) || (task.stage === "done" && task.mergeStatus === "on_branch");

/** The folder of an environment on this computer; null when it is gone. Cloudroom removes only its own worktrees. */
async function findFolder(room: RoomPluginApi, environmentId: string): Promise<{ path: string; isOwn: boolean } | null> {
  try {
    const env = await room.sdk.environments.get({ environmentId });
    if (!env?.path || !fs.existsSync(env.path)) return null;
    return { path: env.path, isOwn: env.managed && env.isWorktree };
  } catch (err) {
    if (/not.?found|404|deleted/i.test(String(err))) return null;
    throw err;
  }
}

/** Whether the owner wrote in a chat. Cloudroom marks what came from a person's app and not from a script. */
async function didOwnerWriteIn(room: RoomPluginApi, chat: Chat): Promise<boolean> {
  const turns = await room.sdk.threads.events.list({
    threadId: chat.id,
    order: "desc",
    limit: "100",
    types: ["client/turn/requested"],
  });
  return turns.some(({ data }) => {
    const turn = data as {
      initiator?: string;
      appSurface?: string;
      senderThreadId?: string | null;
      target?: { kind?: string };
      input?: Array<{ text?: string }>;
    };
    const isPerson = turn.initiator === "user" && !turn.senderThreadId && Boolean(turn.appSurface) && turn.appSurface !== "api";
    // The first turn is the task itself, and the plugin's own messages begin with their purpose in brackets.
    const isPlugin =
      isTeamChat(room, chat) && (turn.target?.kind === "thread-start" || /^\s*\[/.test(turn.input?.[0]?.text ?? ""));
    return isPerson && !isPlugin;
  });
}

/** Whether a chat has to stay: pinned, one the owner used, or one that is not for a single task. */
async function isKeptChat(room: RoomPluginApi, db: ExecutiveCenterDb, chat: Chat, role: unknown): Promise<boolean> {
  // An agent may have started a chat of its own in the folder.
  const isTeams = isTeamChat(room, chat) || Boolean(chat.parentThreadId);
  if (chat.pinnedAt !== null || !isTeams || STANDING_ROLES.has(role) || db.isOwnerChat(chat.id)) return true;
  if (!(await didOwnerWriteIn(room, chat))) return false;
  db.rememberOwnerChat(chat.id);
  return true;
}

/**
 * Copies every file inside `folder` that a card or a report shows into the plugin's own store and lets them
 * show the copy. Throws when one cannot be copied: the folder then has to stay. Returns the files it copied.
 */
export async function keepShownFiles(db: ExecutiveCenterDb, projectId: string, folder: string): Promise<Set<string>> {
  const roots = [folder, await fs.promises.realpath(folder)];
  const entries = db.listEntriesWithFiles((file) => isPathInsideRoots(file, roots, true));
  const copies = new Map<string, string>();
  const originals = new Set<string>();
  for (const file of new Set(entries.flatMap((entry) => entry.files))) {
    // The board shows neither of these anyway.
    if (isSensitiveLocalFile(file) || !fs.existsSync(file)) continue;
    const real = await fs.promises.realpath(file);
    const info = await fs.promises.stat(real);
    if (!info.isFile()) continue;
    if (isSensitiveLocalFile(real) || !isPathInsideRoots(real, roots, true)) {
      throw new Error("A report shows a link that leads out of the folder.");
    }
    const store = resolveKeptFilesRoot(db, projectId);
    const version = crypto.createHash("sha256").update(`${real}:${info.size}:${info.mtimeMs}`).digest("hex").slice(0, 12);
    const copy = path.join(store, `${version}_${path.basename(real).slice(-80)}`);
    await fs.promises.mkdir(store, { recursive: true });
    await fs.promises.copyFile(real, copy);
    copies.set(file, copy);
    originals.add(real);
  }
  for (const entry of entries) db.pointEntryToCopies(entry, copies);
  return originals;
}

/** What must be in the project before a folder may go: its commits, or also what is not committed there. */
type Needs = "nothing" | "commits" | "everything";

/** Null when nobody can tell. */
async function isInProject(
  room: RoomPluginApi,
  cwd: string | null,
  environmentId: string,
  needs: "commits" | "everything",
): Promise<boolean | null> {
  const worktree = cwd ? await readWorktree({ room, cwd }, environmentId) : null;
  if (!cwd || !worktree?.commit || worktree.isForeign) return null;
  if (needs === "everything") {
    const status = await runGit(worktree.top, ["status", "--porcelain", "--untracked-files=normal"], 60_000);
    if (!status.ok) return null;
    if (status.stdout) return false;
  }
  return hasArrived(cwd, worktree.commit);
}

/**
 * Keeps the number of work folders small. Nothing here deletes a folder: when the last chat of a worktree
 * goes to the archive, Cloudroom saves what is not committed on its branch and removes the folder itself.
 */
export function createWorkspaceCare(room: RoomPluginApi, db: ExecutiveCenterDb, isDisposed: () => boolean) {
  let current: Promise<void> | null = null;
  /** Folders and branches that could not go yet, with the time to look again. */
  const notBefore = new Map<string, number>();
  /** When the branches of a project are looked at again. */
  const nextLook = new Map<string, number>();
  let counted: { at: number; folders: Promise<WorkFolder[]> } | null = null;

  /** Puts the chats of a folder into the archive when nothing speaks against it. */
  async function putAway(
    { projectId, environmentId }: WorkFolder,
    needs: Needs,
  ): Promise<{ outcome: Outcome; folder: string }> {
    const project = db.getProject(projectId);
    const folder = await findFolder(room, environmentId);
    const end = (outcome: Outcome) => ({ outcome, folder: folder?.path ?? "" });
    if (!project || folder?.isOwn === false) return end("none");
    const chats = await listChats(room, { environmentId, archived: false });
    if (chats.some(isAtWork)) return end("at_work");
    // Its chats are in the archive already, and Cloudroom had a reason to leave the folder there.
    if (folder && chats.length === 0) return end("cloudroom");
    const notes = await listChatNotes(room, chats);
    for (const chat of chats) {
      if (await isKeptChat(room, db, chat, notes.get(chat.id)?.boardRole)) return end("owner");
    }
    if (folder) {
      const isThere = needs === "nothing" || (await isInProject(room, project.sourcePath, environmentId, needs));
      if (!isThere) return end(isThere === null ? "error" : "unmerged");
      let copied: Set<string>;
      try {
        copied = await keepShownFiles(db, projectId, folder.path);
      } catch (err) {
        room.log.warn(`A finished folder stays, because its files could not be copied: ${redactSensitiveText(String(err)).slice(0, 240)}`);
        return end("files");
      }
      // Without Git there is nothing that ignores files.
      if (project.sourcePath && (await findOnlyCopy(folder.path, project.sourcePath, copied))) return end("only_copy");
    }
    // Somebody may have come back to the folder meanwhile.
    const now = await listChats(room, { environmentId, archived: false });
    if (isDisposed() || now.length !== chats.length || now.some(isAtWork)) return end("at_work");
    // Only the chats of this folder: `threads.archive` would take along what they started elsewhere.
    if (now.length > 0) await room.sdk.environments.archiveThreads({ environmentId });
    return end(folder ? "asked" : "none");
  }

  /** Chats of finished tasks that failed before they got a folder. */
  async function archiveFailedStarts(projectId: string, tasks: readonly TaskItem[]): Promise<void> {
    const lost = (await listChats(room, { projectId, archived: false })).filter(
      (c) => !c.environmentId && c.status === "error" && isTeamChat(room, c),
    );
    const notes = await listChatNotes(room, lost);
    for (const chat of lost) {
      const { taskId, boardRole } = notes.get(chat.id) ?? {};
      if (!tasks.some((t) => t.id === taskId) || (await isKeptChat(room, db, chat, boardRole))) continue;
      await room.sdk.threads.archive({ threadId: chat.id });
    }
  }

  /** The recorded branches of a folder that were made for one of its chats, or by the plugin. */
  async function listOwnBranches(environmentId: string, places: readonly TaskWorkspace[]): Promise<string[]> {
    const chats = [
      ...(await listChats(room, { environmentId, archived: true })),
      ...(await listChats(room, { environmentId, archived: false })),
    ];
    // Cloudroom ends the name of a new branch with the last four characters of the chat's id.
    const ends = chats.map((c) => `-${c.id.replace(/^thr_/, "").slice(-4)}`);
    const isOwn = (name: string) => name === `cloudroom/saved-${environmentId}` || ends.some((end) => name.endsWith(end));
    const names = places.map((w) => w.branchName).filter(Boolean);
    return names.filter((name) => isOwn(name) || isOwn(name.replace(/-[0-9a-f]{8}$/, "")));
  }

  /** Folders whose tasks are all finished and merged, or deleted, the oldest first. */
  function listFinishedFolders(): Array<WorkFolder & { places: TaskWorkspace[]; tasks: TaskItem[]; since: number }> {
    const finished = [];
    for (const [environmentId, places] of groupBy(db.listStandingWorkspaces(), (w) => w.environmentId)) {
      const { projectId } = places[0]!;
      // An attempt that nobody uses can go at once.
      if (places.every((w) => w.discarded)) {
        finished.push({ projectId, environmentId, places, tasks: [], since: 0 });
        continue;
      }
      const tasks = [...places.map((w) => db.getTask(w.taskId)), ...db.listTasksInEnvironment(environmentId)].filter(
        (t) => t !== null,
      );
      if (!tasks.every(isSettled)) continue;
      const since = Math.max(
        ...places.flatMap((w) => [w.lastUsedAt, db.getMergedItemForTask(w.taskId)?.updatedAt ?? 0]),
      );
      finished.push({ projectId, environmentId, places, tasks, since });
    }
    return finished.sort((a, b) => a.since - b.since);
  }

  /** A day after its merge a folder is no longer needed, or earlier when there are many. */
  async function putAwayFinished(now: number, limit: number): Promise<void> {
    const due = [...groupBy(listFinishedFolders(), (f) => f.projectId).values()]
      .flatMap((folders) =>
        folders.filter((f, i) => now - f.since >= DAY_MS || i < folders.length - FINISHED_FOLDERS_KEPT),
      )
      .filter((f) => now >= (notBefore.get(f.environmentId) ?? 0))
      .slice(0, limit);
    for (const { projectId, environmentId, places, tasks } of due) {
      if (isDisposed()) return;
      notBefore.set(environmentId, now + HOUR_MS);
      const { outcome } = await putAway({ projectId, environmentId }, tasks.length > 0 ? "everything" : "nothing");
      if (outcome === "asked" || outcome === "none" || outcome === "cloudroom") {
        db.markWorkspaceTidied(environmentId, await listOwnBranches(environmentId, places), now);
        notBefore.delete(environmentId);
        if (tasks.length > 0) await archiveFailedStarts(projectId, tasks);
        if (outcome === "asked") {
          const say = sayInBoardLanguage(db);
          const why = places.every((w) => w.discarded)
            ? say("اختيرت محاولة أخرى", "Another attempt was chosen")
            : tasks.length > 0
              ? say("دخل العمل في المشروع", "The work is in the project")
              : say("حُذف العمل", "The work was deleted");
          db.logActivity({
            projectId,
            taskId: db.getTask(places[0]!.taskId)?.id ?? null,
            actorSeatId: "seat_gm",
            kind: "workspace_put_away",
            summary: say(
              `${why}، فنُقلت محادثات وكلائه إلى الأرشيف ويحذف Cloudroom مجلدهم.`,
              `${why}, so the chats of its agents went to the archive and Cloudroom removes their folder.`,
            ),
          });
        }
        continue;
      }
      notBefore.set(environmentId, now + (outcome === "at_work" ? 10 * 60_000 : DAY_MS));
      if (outcome !== "unmerged" || db.getProject(projectId)?.pausedByOwner) continue;
      for (const task of tasks) {
        // Somebody worked on after the merge. A project that is merged by hand waits for the owner.
        if (isMerged(task)) await enqueueTaskForMergeTrain(room, db, task.id);
      }
    }
  }

  /** Removes the branches of folders that are gone, as far as Git agrees that the project has all of them. */
  async function removeMergedBranches(now: number): Promise<void> {
    const due = db
      .listBranchesThatMayGo()
      .filter((w) => now >= (notBefore.get(`${w.projectId}:${w.branchName}`) ?? 0))
      .slice(0, BRANCHES_PER_MINUTE);
    for (const place of due) {
      const { projectId, branchName, taskId } = place;
      const cwd = db.getProject(projectId)?.sourcePath;
      if (!cwd) {
        db.settleBranch(projectId, branchName);
        continue;
      }
      const task = db.getTask(taskId);
      const ref = `${BRANCHES}${branchName}`;
      const look = await runGit(cwd, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(worktreepath)", ref]);
      const lines = look.stdout.split(/\r?\n/).map((line) => line.split("\t"));
      const [, tip, folder] = lines.find(([name]) => name === ref) ?? [];
      const isInUse =
        !look.ok || Boolean(folder) || (task !== null && !isSettled(task)) ||
        db.listProjectWorkspaces(projectId).some((w) => w.branchName === branchName && w.environmentId && w.tidiedAt === null);
      if (isInUse && now - (place.tidiedAt ?? 0) < BRANCH_PATIENCE_MS) {
        notBefore.set(`${projectId}:${branchName}`, now + HOUR_MS);
        continue;
      }
      if (tip && !isInUse && place.discarded) {
        // The attempt that was not chosen is in no other branch, so its commits stay under a name of their own.
        const kept = await runGit(cwd, ["update-ref", `refs/executive-center/discarded/${branchName}`, tip]);
        if (kept.ok) await runGit(cwd, ["update-ref", "-d", ref, tip]);
      } else if (tip && !isInUse) {
        // Git refuses when a commit is in no other branch, and then the branch stays.
        await runGit(cwd, ["branch", "-d", "--", branchName]);
      }
      db.settleBranch(projectId, branchName);
    }
  }

  async function lookAtNextProject(now: number): Promise<void> {
    for (const project of db.listProjects()) {
      const { projectId, sourcePath } = project;
      const last = readLeftOverWork(db, projectId);
      const head = sourcePath && listOpenBranches(last).length > 0 ? readHead(sourcePath) : null;
      // When the project has moved on, a branch of the list may have arrived.
      const isOutdated = head !== null && head !== last.head;
      if (now < ((isOutdated ? undefined : nextLook.get(projectId)) ?? last.checkedAt + HOUR_MS)) continue;
      nextLook.set(projectId, now + DAY_MS);
      if (!sourcePath || !hasCommits(sourcePath) || !hasRecentWork(db, project, now)) continue;
      try {
        await checkLeftOverWork(room, db, project, now);
      } catch (err) {
        nextLook.set(projectId, now + HOUR_MS);
        throw err;
      }
      return;
    }
  }

  /* ── The owner's clean-up of old folders ───────────────────────────── */

  function readCleanUp(): CleanUp | null {
    try {
      return JSON.parse(db.getMeta(CLEAN_UP) ?? "null");
    } catch {
      return null;
    }
  }

  function saveCleanUp(state: CleanUp): void {
    db.setMeta(CLEAN_UP, JSON.stringify(state));
  }

  async function findOldFoldersOf({ projectId }: ProjectProfile, inCare: ReadonlySet<string>) {
    const chats = (await listChats(room, { projectId, archived: false })).filter(
      (c) =>
        c.environmentId &&
        c.environmentPath &&
        c.environmentWorkspaceDisplayKind === "managed-worktree" &&
        !inCare.has(c.environmentId),
    );
    const notes = await listChatNotes(room, chats.filter((c) => isTeamChat(room, c)));
    const places = groupBy(db.listProjectWorkspaces(projectId), (w) => w.environmentId);
    const old: Array<WorkFolder & { since: number }> = [];
    for (const [environmentId, group] of groupBy(chats, (c) => c.environmentId!)) {
      const taskIds = [
        ...group.map((c) => notes.get(c.id)?.taskId),
        ...(places.get(environmentId) ?? []).map((w) => w.taskId),
      ].filter((id) => typeof id === "string" && id !== "");
      const isOpen = taskIds.some((id) => (db.getTask(id as string)?.stage ?? "done") !== "done");
      if (taskIds.length === 0 || isOpen || !fs.existsSync(group[0]!.environmentPath!)) continue;
      old.push({ projectId, environmentId, since: Math.max(...group.map((c) => c.updatedAt)) });
    }
    return old;
  }

  /** Folders of finished or deleted tasks that do not go by themselves, the oldest first. */
  function findOldFolders(now: number, isFresh = false): Promise<WorkFolder[]> {
    if (counted && !isFresh && now - counted.at < COUNT_TTL_MS) return counted.folders;
    const folders = (async () => {
      const inCare = new Set(db.listStandingWorkspaces().map((w) => w.environmentId));
      const all: Array<WorkFolder & { since: number }> = [];
      for (const project of db.listProjects()) {
        if (project.sourcePath && hasCommits(project.sourcePath)) all.push(...(await findOldFoldersOf(project, inCare)));
      }
      return all.sort((a, b) => a.since - b.since).map(({ projectId, environmentId }) => ({ projectId, environmentId }));
    })();
    counted = { at: now, folders };
    folders.catch(() => {
      if (counted?.folders === folders) counted = null;
    });
    return folders;
  }

  /** Goes on with the owner's clean-up. Returns how many folders it took in hand. */
  async function continueCleanUp(now: number): Promise<number> {
    const state = readCleanUp();
    if (!state || (state.status !== "running" && state.asked.length === 0)) return 0;
    const asked: CleanUp["asked"] = [];
    const keep = (reason: FolderKeptReason) => (state.kept[reason] = (state.kept[reason] ?? 0) + 1);
    for (const one of state.asked) {
      if (!fs.existsSync(one.folder)) state.removed += 1;
      else if (now - one.at < REMOVAL_TIME_MS) asked.push(one);
      else keep("cloudroom");
    }
    state.asked = asked;
    let taken = 0;
    const isBusy = startingTaskIds.size + countMergeRuns() > BUSY_AGENTS;
    while (state.status === "running" && !isBusy && taken < FOLDERS_PER_MINUTE && state.waiting.length > 0) {
      const next = state.waiting.shift()!;
      taken += 1;
      try {
        const tasks = await listTasksOf(next);
        const isDone = tasks.every((t) => t.stage === "done");
        // The branch stays with all of it, so only commits of a task that never got merged keep their folder.
        const result = isDone
          ? await putAway(next, tasks.every(isMerged) ? "nothing" : "commits")
          : { outcome: "at_work" as const, folder: "" };
        if (result.outcome === "asked") state.asked.push({ folder: result.folder, at: now });
        else if (result.outcome === "none") state.removed += 1;
        else keep(result.outcome);
        if (result.outcome === "asked" || result.outcome === "none") db.markWorkspaceTidied(next.environmentId, [], now);
      } catch (err) {
        room.log.warn(`An old folder was not removed: ${redactSensitiveText(String(err)).slice(0, 240)}`);
        keep("error");
      }
      if (isDisposed()) return taken;
      // The owner may have pressed Stop meanwhile.
      if (readCleanUp()?.status !== "running") {
        state.status = "stopped";
        state.endedAt = now;
      }
      saveCleanUp(state);
    }
    if (state.status === "running" && state.waiting.length === 0 && state.asked.length === 0) {
      state.status = "done";
      state.endedAt = now;
      counted = null;
      const kept = Object.entries(state.kept).map(([reason, count]) => `${reason}: ${count}`).join(", ");
      db.logActivity({
        projectId: null,
        taskId: null,
        actorSeatId: null,
        kind: "old_folders_cleaned_up",
        summary: `Old folders of finished tasks: ${state.removed} removed${kept ? `, kept: ${kept}` : ""}.`,
      });
    }
    saveCleanUp(state);
    return taken;
  }

  /** The tasks that a folder was used for and that still exist. */
  async function listTasksOf({ projectId, environmentId }: WorkFolder): Promise<TaskItem[]> {
    const chats = await listChats(room, { environmentId, archived: false });
    const notes = await listChatNotes(room, chats);
    const ids = [
      ...chats.map((c) => String(notes.get(c.id)?.taskId ?? "")),
      ...db.listProjectWorkspaces(projectId).flatMap((w) => (w.environmentId === environmentId ? w.taskId : [])),
    ];
    return [...ids.map((id) => db.getTask(id)), ...db.listTasksInEnvironment(environmentId)].filter((t) => t !== null);
  }

  async function run(now: number): Promise<void> {
    const taken = await continueCleanUp(now);
    if (!isDisposed()) await putAwayFinished(now, FOLDERS_PER_MINUTE - taken);
    if (!isDisposed()) await removeMergedBranches(now);
    if (!isDisposed()) await lookAtNextProject(now);
  }

  return {
    /** One round of upkeep, at most one at a time. Never fails; the watchdog does not wait for it. */
    tick(now = Date.now()): Promise<void> {
      if (isDisposed()) return Promise.resolve();
      current ??= run(now)
        .catch((err: unknown) => {
          if (!isDisposed()) room.log.warn(`Upkeep of the work folders failed: ${redactSensitiveText(String(err)).slice(0, 240)}`);
        })
        .finally(() => (current = null));
      return current;
    },

    async getFolders(now = Date.now()): Promise<WorkFolders> {
      const state = readCleanUp();
      const isRunning = state?.status === "running";
      return {
        old: isRunning ? state.waiting.length + state.asked.length : (await findOldFolders(now)).length,
        cleanUp: state && {
          status: state.status,
          total: state.total,
          removed: state.removed,
          waiting: state.waiting.length + state.asked.length,
          kept: Object.entries(state.kept).map(([reason, count]) => ({ reason: reason as FolderKeptReason, count })),
          endedAt: state.endedAt,
        },
      };
    },

    async startCleanUp(now = Date.now()): Promise<void> {
      if (readCleanUp()?.status === "running") return;
      const waiting = await findOldFolders(now, true);
      if (readCleanUp()?.status === "running") return;
      saveCleanUp({
        status: waiting.length > 0 ? "running" : "done",
        startedAt: now,
        endedAt: waiting.length > 0 ? null : now,
        total: waiting.length,
        waiting,
        asked: [],
        removed: 0,
        kept: {},
      });
    },

    stopCleanUp(now = Date.now()): void {
      const state = readCleanUp();
      if (state?.status !== "running") return;
      saveCleanUp({ ...state, status: "stopped", endedAt: now });
      counted = null;
    },
  };
}
