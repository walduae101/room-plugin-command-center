import fs from "node:fs";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { TaskItem } from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { runGit } from "./git";

type Environments = RoomPluginApi["sdk"]["environments"];
type DiffTarget = Parameters<Environments["diffPatch"]>[0]["target"];

export type ChangedFile = { path: string; additions: number; deletions: number; changeKind: string };
export type FilePatch = { path: string; patch: string; truncated: boolean; error?: string };
/** `patches` holds what came with the file list; the rest is read file by file with `readTaskPatch`. */
export type TaskChanges = { files: ChangedFile[]; patches: FilePatch[] };

type Merge = { folder: string; before: string; after: string };

const MAX_PATCH_CHARS = 200_000;
const CHANGE_KINDS: Record<string, string> = {
  A: "added",
  C: "copied",
  D: "deleted",
  R: "renamed",
  T: "type_changed",
};

/** The target that answered last, so a single file is compared with the same state as the file list. */
const lastTarget = new BoundedMap<string, DiffTarget>(200);

/**
 * Everything a task changed, whether the agent committed it or not. Its worktree is compared with the
 * branch the work goes into. Finished work that was merged is read from the merge commit, because its
 * worktree is gone. Null when there is nothing to compare: no worktree, or a folder without Git.
 */
export async function readTaskChanges(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
): Promise<TaskChanges | null> {
  const merge = await findMerge(db, task);
  if (merge) return { files: await listMergedFiles(merge), patches: [] };
  const { environmentId } = task;
  if (!environmentId || typeof room.sdk?.environments?.diffFiles !== "function") return null;

  for (const target of await listDiffTargets(room, db, task, environmentId)) {
    const answer = await room.sdk.environments.diffFiles(
      target.type === "all"
        ? { environmentId, target: "all", mergeBaseBranch: target.mergeBaseBranch }
        : { environmentId, target: "uncommitted" },
    );
    if (!("files" in answer) || !Array.isArray(answer.files)) return null;
    // Without a common commit every file of the project would count as changed.
    if (target.type === "all" && answer.mergeBaseRef === null) continue;
    lastTarget.set(environmentId, target);
    return { files: answer.files, patches: answer.initialPatches ?? [] };
  }
  return null;
}

/** The change of one file, compared with the same state as `readTaskChanges`. */
export async function readTaskPatch(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  path: string,
): Promise<FilePatch | null> {
  const merge = await findMerge(db, task);
  if (merge) {
    const res = await runGit(
      merge.folder,
      ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", merge.before, merge.after, "--", path],
      30_000,
      { raw: true },
    );
    if (!res.stdout) return res.ok ? null : { path, patch: "", truncated: false, error: res.stderr.slice(0, 240) };
    return {
      path,
      patch: res.stdout.slice(0, MAX_PATCH_CHARS),
      truncated: !res.ok || res.stdout.length > MAX_PATCH_CHARS,
    };
  }
  const { environmentId } = task;
  if (!environmentId) return null;
  const target =
    lastTarget.get(environmentId) ?? (await listDiffTargets(room, db, task, environmentId))[0]!;
  const answer = await room.sdk.environments.diffPatch({ environmentId, paths: [path], target });
  return "patches" in answer ? (answer.patches[0] ?? null) : null;
}

/** What the work can be compared with, best first: the branch it goes into, then where it was cut from. */
async function listDiffTargets(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  environmentId: string,
): Promise<DiffTarget[]> {
  const folder = db.getProject(task.projectId)?.sourcePath;
  const branches: Array<string | null | undefined> = [];
  if (folder && fs.existsSync(folder)) {
    const head = await runGit(folder, ["symbolic-ref", "--short", "-q", "HEAD"]);
    if (head.ok) branches.push(head.stdout);
  }
  try {
    const env = await room.sdk.environments.get({ environmentId });
    branches.push(env.mergeBaseBranch, env.defaultBranch);
  } catch {
    // The branch of the project folder is enough.
  }
  const names = [...new Set(branches.filter((b): b is string => Boolean(b)))];
  return [
    ...names.map((mergeBaseBranch) => ({ type: "all" as const, mergeBaseBranch })),
    { type: "uncommitted" as const },
  ];
}

/** The commits that brought a finished task into the project, one per branch, and the commit before them. */
async function findMerge(db: ExecutiveCenterDb, task: TaskItem): Promise<Merge | null> {
  if (task.stage !== "done") return null;
  const folder = db.getProject(task.projectId)?.sourcePath;
  const item = db.getMergedItemForTask(task.id);
  if (!item?.checkpointSha || !folder || !fs.existsSync(folder)) return null;
  // The queue keeps the commit before the merge, so the merge is the next one on that branch.
  const log = await runGit(folder, [
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H %P %s",
    `${item.checkpointSha}..refs/heads/${item.targetBranch}`,
  ]);
  const branches = [item.branchName, ...db.listTaskWorkspaces(task.id).map((w) => w.branchName)];
  let after = item.checkpointSha;
  for (const line of log.stdout.split(/\r?\n/)) {
    const [commit, parent, , ...subject] = line.split(" ");
    const said = subject.join(" ");
    // A branch that was already part of the project has no merge of its own; the next one is somebody else's.
    if (!commit || parent !== after || !branches.some((name) => name && said.includes(`'${name}'`))) break;
    after = commit;
  }
  return after === item.checkpointSha ? null : { folder, before: item.checkpointSha, after };
}

async function listMergedFiles({ folder, before, after }: Merge): Promise<ChangedFile[]> {
  const [names, lines] = await Promise.all(
    ["--name-status", "--numstat"].map((format) =>
      runGit(folder, ["diff", format, "-z", "-M", before, after], 30_000, { raw: true }),
    ),
  );
  if (!names!.ok || !lines!.ok) throw new Error(names!.stderr || lines!.stderr);

  const counts = new Map<string, { additions: number; deletions: number }>();
  const stats = lines!.stdout.split("\0");
  for (let i = 0; i < stats.length; i += 1) {
    const [added, removed, name] = stats[i]!.split("\t");
    if (removed === undefined) continue;
    // A renamed file has an empty name here; its old and its new name follow.
    const path = name || stats[(i += 2)]!;
    counts.set(path, { additions: Number(added) || 0, deletions: Number(removed) || 0 });
  }

  const files: ChangedFile[] = [];
  const entries = names!.stdout.split("\0");
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const kind = entries[i]!.charAt(0);
    if (kind === "R" || kind === "C") i += 1;
    const path = entries[i + 1]!;
    files.push({
      path,
      additions: 0,
      deletions: 0,
      ...counts.get(path),
      changeKind: CHANGE_KINDS[kind] ?? "modified",
    });
  }
  return files;
}
