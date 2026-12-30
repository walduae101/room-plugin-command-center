import fs from "node:fs";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ProjectProfile, TaskItem } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { type ExecutiveCenterDb, leftOverWorkKey } from "./db";
import { BRANCHES, enqueueTaskForMergeTrain, namesIn, readFolder, runGit } from "./merge-train";
import { ensureProjectGmThread, publishSnapshot } from "./orchestrator";
import { wrapUntrustedData } from "./prompt-guard";
import { redactSensitiveText } from "./redaction";
import { enqueueSerializedThreadSendDetailed } from "./team-orchestrator";
import { countOwnCommits, groupBy, isAtWork, isTeamChat, listChatNotes, listChats } from "./workspaces";

const DAY_MS = 24 * 60 * 60_000;
/** A branch that belongs to no task is somebody's open work for this long, and history afterwards. */
const RECENT_MS = 14 * DAY_MS;
/** So much of the list goes into one message. */
const LIST_LENGTH = 14_000;
const LOOK_TIMEOUT_MS = 60_000;

/** A branch with work that the project's own branch does not have. */
export type LeftBranch = {
  name: string;
  tip: string;
  taskId: string | null;
  title: string;
  /** When its last commit was made. */
  at: number;
  commits: number;
  files: number;
  /** The first of its files. */
  examples: string[];
};
export type LeftOverWork = {
  checkedAt: number;
  /** The branch that is checked out in the project folder, and the commit it stood on. */
  target: string;
  head: string;
  branches: LeftBranch[];
  /** What the manager has on a list already: the branch with the commit it stood on. */
  told: Record<string, string>;
  /** What the manager does not need, with one sentence why. Newer commits on it count again. */
  notNeeded: Record<string, { tip: string; why: string }>;
};

const NOTHING: LeftOverWork = { checkedAt: 0, target: "", head: "", branches: [], told: {}, notNeeded: {} };

export function readLeftOverWork(db: ExecutiveCenterDb, projectId: string): LeftOverWork {
  try {
    return { ...NOTHING, ...JSON.parse(db.getMeta(leftOverWorkKey(projectId)) ?? "{}") };
  } catch {
    return NOTHING;
  }
}

const isOpen = (work: LeftOverWork, branch: LeftBranch): boolean => work.notNeeded[branch.name]?.tip !== branch.tip;

/** The branches that still wait for a decision. */
export const listOpenBranches = (work: LeftOverWork): LeftBranch[] => work.branches.filter((b) => isOpen(work, b));

/** Only a project that something happens in: its branches do not change otherwise. */
export function hasRecentWork(db: ExecutiveCenterDb, project: ProjectProfile, now: number): boolean {
  return db.listProjectTasks(project.projectId).some((t) => t.stage !== "done" || now - t.updatedAt < RECENT_MS);
}

/** The team may start work by itself in this project. */
const teamMayAct = (project: ProjectProfile): boolean =>
  project.autonomyMode !== "supervised" && !project.pausedByOwner && project.status === "active";

/**
 * Looks for finished work that never arrived in the project. What was finished since the plugin checks it
 * goes back on the merge train. Everything older may be replaced by later work, so nobody merges it by
 * itself: the Project GM gets one list and decides branch by branch.
 */
export async function checkLeftOverWork(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  project: ProjectProfile,
  now = Date.now(),
): Promise<LeftOverWork> {
  const { projectId } = project;
  const cwd = project.sourcePath ?? "";
  // Noted before the look, so that one that fails is not tried again every minute.
  const last = save(db, projectId, { ...readLeftOverWork(db, projectId), checkedAt: now });
  const folder = cwd && fs.existsSync(cwd) ? await readFolder(cwd) : null;
  if (!folder || "said" in folder || !folder.head || !folder.branch) return last;

  const listed = await runGit(cwd, [
    "for-each-ref",
    "--no-merged=HEAD",
    "--format=%(objectname)%09%(committerdate:unix)%09%(refname:lstrip=2)",
    BRANCHES,
  ]);
  if (!listed.ok) return last;

  const places = groupBy(db.listProjectWorkspaces(projectId), (w) => w.branchName);
  const chats = await listBranchChats(room, project).catch(() => null);
  const branches: LeftBranch[] = [];
  const unfinished = new Map<string, TaskItem>();
  for (const [, tip, date, name] of listed.stdout.matchAll(/^([0-9a-f]+)\t(\d+)\t(.+?)\r?$/gm)) {
    const at = Number(date) * 1000;
    const used = places.get(name!) ?? [];
    if (used.length > 0 && used.every((w) => w.discarded)) continue;
    const chat = chats?.get(name!);
    const ids = used.length > 0 ? used.map((w) => w.taskId) : chat?.taskId ? [chat.taskId] : [];
    const tasks = ids.map((id) => db.getTask(id)).filter((t) => t !== null);
    if (tasks.some((t) => t.stage !== "done") || chat?.isBusy) continue;
    if (ids.length === 0) {
      if (!chats || chat?.isOwners || !name!.startsWith("room/") || now - at > RECENT_MS) continue;
      // A folder that only started from another branch than the project's own has nothing of itself.
      if ((await countOwnCommits(cwd, tip!, "room/*")) === 0) continue;
    }

    const since = tasks.find((t) => used.some((w) => w.taskId === t.id && !w.fromBefore && !w.discarded));
    // The merge train has it, or the manager knows why it is not merged.
    if (since && !["merged", "no_changes", "none"].includes(since.mergeStatus ?? "none")) continue;
    const commits = await countNewCommits(cwd, tip!);
    if (commits === 0) continue;
    if (since && project.mergePolicy !== "branch_only") {
      unfinished.set(since.id, since);
      continue;
    }
    const task = tasks[0] ?? null;
    branches.push({
      name: name!,
      tip: tip!,
      taskId: task?.id ?? null,
      title: task?.title ?? (ids.length > 0 ? "(its task was deleted)" : "(no task)"),
      at,
      commits,
      ...(await listChangedFiles(cwd, tip!)),
    });
  }

  for (const task of unfinished.values()) {
    if (project.pausedByOwner || db.getTask(task.id)?.stage !== "done") continue;
    db.logActivity({
      projectId,
      taskId: task.id,
      actorSeatId: "seat_gm",
      kind: "left_over_work_requeued",
      summary: sayInBoardLanguage(db)(
        "لم تدخل نتيجة هذا العمل في المشروع بعد، فهي تدخل الآن.",
        "The result of this work was not in the project yet, so it goes in now.",
      ),
    });
    await enqueueTaskForMergeTrain(room, db, task.id);
  }

  const names = new Set(branches.map((b) => b.name));
  const keep = <V>(record: Record<string, V>) => Object.fromEntries(Object.entries(record).filter(([name]) => names.has(name)));
  // A manager may have answered during the look.
  const { told, notNeeded } = readLeftOverWork(db, projectId);
  const work = save(db, projectId, {
    checkedAt: now,
    target: folder.branch,
    head: folder.head,
    branches: branches.sort((a, b) => b.at - a.at),
    told: keep(told),
    notNeeded: keep(notNeeded),
  });
  publishSnapshot(room, db);
  const isNews = listOpenBranches(work).some((b) => work.told[b.name] !== b.tip);
  if (isNews && teamMayAct(project) && project.mergePolicy !== "branch_only") {
    await sendLeftOverWork(room, db, projectId, { onlyNews: true });
  }
  return work;
}

function save(db: ExecutiveCenterDb, projectId: string, work: LeftOverWork): LeftOverWork {
  db.saveLeftOverWork(projectId, JSON.stringify(work), listOpenBranches(work).length);
  return work;
}

type BranchChat = { taskId: string | null; isBusy: boolean; isOwners: boolean };

/** What the chats of a project say about the branches that their folders stand on. */
async function listBranchChats(room: RoomPluginApi, { projectId }: ProjectProfile): Promise<Map<string, BranchChat>> {
  const chats = (await listChats(room, { projectId, archived: false })).filter((c) => c.environmentBranchName);
  const notes = await listChatNotes(room, chats);
  const found = new Map<string, BranchChat>();
  for (const [name, group] of groupBy(chats, (c) => c.environmentBranchName!)) {
    const taskId = group.map((c) => notes.get(c.id)?.taskId).find((id) => typeof id === "string" && id);
    found.set(name, {
      taskId: (taskId as string | undefined) ?? null,
      isBusy: group.some(isAtWork),
      isOwners: group.some((c) => !isTeamChat(room, c)),
    });
  }
  return found;
}

/** The commits of a branch whose changes the project does not have in any form. At least 1 when Git cannot tell. */
async function countNewCommits(cwd: string, tip: string): Promise<number> {
  const cherry = await runGit(cwd, ["cherry", "HEAD", tip], LOOK_TIMEOUT_MS);
  return cherry.ok ? (cherry.stdout.match(/^\+/gm)?.length ?? 0) : 1;
}

async function listChangedFiles(cwd: string, tip: string): Promise<{ files: number; examples: string[] }> {
  const files = namesIn(await runGit(cwd, ["diff", "--name-only", "--no-renames", "-z", `HEAD...${tip}`], LOOK_TIMEOUT_MS));
  return { files: files.length, examples: files.slice(0, 3) };
}

const describeLine = (b: LeftBranch): string =>
  [
    `- ${b.name}`,
    `${b.taskId ? `${b.taskId}: ` : ""}${b.title.replace(/\s+/g, " ").slice(0, 90)}`,
    new Date(b.at).toISOString().slice(0, 10),
    `${b.commits} commits`,
    `${b.files} files${b.examples.length > 0 ? `: ${b.examples.join(", ").slice(0, 160)}` : ""}`,
  ].join(" | ");

/**
 * Gives the Project GM the list. By itself the plugin only sends what is not on an earlier list; the
 * owner's button sends all that is still open. Returns how many branches were sent.
 */
export async function sendLeftOverWork(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  { onlyNews = false } = {},
): Promise<number> {
  const work = readLeftOverWork(db, projectId);
  const open = listOpenBranches(work).filter((b) => !onlyNews || work.told[b.name] !== b.tip);
  if (open.length === 0) return 0;
  const lines = open.map(describeLine);
  let length = 0;
  const fits = lines.findIndex((line) => (length += line.length + 1) > LIST_LENGTH);
  const listed = open.slice(0, fits === -1 ? open.length : fits);
  const gm = await ensureProjectGmThread(room, db, projectId);
  // Written before the message goes out: a plugin that closes meanwhile must not send the same list again.
  const tell = (told: LeftOverWork["told"]) => save(db, projectId, { ...readLeftOverWork(db, projectId), told });
  tell({ ...work.told, ...Object.fromEntries(listed.map((b) => [b.name, b.tip])) });
  const more = open.length - listed.length;
  const sent = await enqueueSerializedThreadSendDetailed(
    room,
    gm.threadId,
    [
      `[WORK LEFT BEHIND] ${open.length} branches hold work that is not in ${work.target}, the project's main branch. Nobody has merged them, and nothing merges them by itself: later work may have replaced them.`,
      wrapUntrustedData("branches", lines.slice(0, listed.length).join("\n"), LIST_LENGTH),
      more > 0 ? `${more} more are not on this list. You get them with hq_left_over_work.` : "",
      `Look at every branch once, next to your other work: \`git log ${work.target}..<branch>\` and \`git diff ${work.target}...<branch>\`.`,
      "- Still needed: create one normal task that brings it into the project as it is today, and name the branch in it. Branches that belong together go into one task.",
      "- Not needed: say so with hq_left_over_work, action not_needed, and one sentence why. The branch itself stays where it is.",
      "- Its task was deleted: only bring it in when another task needs it.",
      "Never delete a branch, and do not ask the owner about them.",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  if (!sent.ok) {
    tell(work.told);
    throw new Error(sent.error ?? "The message to the project manager was not delivered.");
  }
  db.logActivity({
    projectId,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "left_over_work_reported",
    summary: `The Project GM got a list of ${listed.length} branches with work that is not in ${work.target}.`,
  });
  return listed.length;
}

/** The manager has looked at branches and does not need them. Returns how many are still open. */
export function dropLeftOverWork(
  db: ExecutiveCenterDb,
  projectId: string,
  names: readonly string[],
  why: string,
): { dropped: string[]; unknown: string[]; open: number } {
  const work = readLeftOverWork(db, projectId);
  const known = work.branches.filter((b) => names.includes(b.name));
  const reason = redactSensitiveText(why).replace(/\s+/g, " ").trim().slice(0, 300);
  const notNeeded = { ...work.notNeeded, ...Object.fromEntries(known.map((b) => [b.name, { tip: b.tip, why: reason }])) };
  const next = save(db, projectId, { ...work, notNeeded });
  const dropped = known.map((b) => b.name);
  if (dropped.length > 0) {
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "left_over_work_dropped",
      summary: `The Project GM does not need the work on ${dropped.join(", ").slice(0, 300)}: ${reason}`,
    });
  }
  return { dropped, unknown: names.filter((name) => !dropped.includes(name)), open: listOpenBranches(next).length };
}
