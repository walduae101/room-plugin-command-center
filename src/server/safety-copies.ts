import { createHash } from "node:crypto";
import fs, { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  safetyPointTime,
  safetyProblemText,
  safetyReasonText,
  type SafetyPoint,
  type SafetyProblem,
  type SafetyStore,
} from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { isSensitiveLocalFile } from "./evidence-media";
import { HEAVY_CACHE_DIRS } from "./heavy-cache-dirs";
import { inOrder } from "./in-order";
// These two files import each other: nothing here may use it while the files are being loaded.
import { publishSnapshot } from "./orchestrator";
import { redactSensitiveText } from "./redaction";
import {
  SafetyStop,
  addFiles,
  copyIndex,
  joinZ,
  openGit,
  openPrivate,
  splitZ,
  type FolderState,
  type Git,
  type Place,
} from "./safety-git";
import { SOURCE_LIMITS, forSource, holdsSource, readSource, sourceBytes, storeBytes } from "./source-copy";
import { OLD_ID } from "./workspaces";

const MB = 1024 * 1024;

export const SAFETY_LIMITS = {
  /** For one save. Cloudroom gives up on a request after 75 seconds. */
  timeoutMs: 60_000,
  files: 50_000,
  fileBytes: 100 * MB,
  pointBytes: 500 * MB,
  privateStoreBytes: 1024 * MB,
  /** Points somebody asked for or that mark a big step, and points made before single starts. */
  chosenPoints: 10,
  automaticPoints: 20,
  dailyPoints: 7,
  /** Single starts wait this long before they try a folder again that was too big, or that took too long. */
  retryTooLargeMs: 6 * 3_600_000,
  /** Shorter, because a busy computer is enough to make a save slow. */
  retrySlowMs: 30 * 60_000,
};

export const HEAD_REFS = "refs/executive-center/checkpoints/";
const WORK_REFS = "refs/executive-center/dirty-checkpoints/";
/** Points of older versions have no milliseconds and no reason in their name. */
const POINT_ID_RE = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(?:-(\d{3})-([a-z0-9_]{1,40}))?$/;
/** Folders that are too large for a copy before every start get one a day. */
export const DAILY = "daily";
const START_REASONS = new Set(["", "pre_dispatch", "worktree_fallback", "pre_merge_train"]);
const AUTOMATIC_REASONS = new Set([...START_REASONS, DAILY]);

const PLUGIN_IDENTITY = {
  GIT_AUTHOR_NAME: "Executive Center",
  GIT_AUTHOR_EMAIL: "executive-center@localhost",
  GIT_COMMITTER_NAME: "Executive Center",
  GIT_COMMITTER_EMAIL: "executive-center@localhost",
};

/** The repository the project folder belongs to, or null when it has none of its own. */
async function ownRepository(folder: string, deadline: number): Promise<Place | null> {
  // Without a first commit Git fails at the last word, after it has printed the lines before it.
  const { out } = await openGit(folder, deadline)(
    ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--absolute-git-dir", "--show-prefix", "HEAD^{commit}"],
    { soft: true },
  );
  const [inside, top, gitDir, prefix = "", head = ""] = out.split(/\r?\n/);
  if (inside !== "true" || !top || !gitDir) return null;
  const git = openGit(top, deadline);
  // A repository further up that ignores this folder would save none of its files.
  if (prefix && (await git(["check-ignore", "-q", "--", prefix.slice(0, -1)], { soft: true })).ok) return null;
  return { store: "git", top, prefix, gitDir, head: /^[0-9a-f]{40,64}$/.test(head) ? head : null, git };
}

function safetyRoot(db: ExecutiveCenterDb): string {
  const file = db.getDbFilePath();
  return file && file !== ":memory:"
    ? path.join(path.dirname(path.resolve(file)), "safety")
    : path.join(os.tmpdir(), `cloudroom-executive-center-safety-${process.pid}`);
}

function privateStorePath(db: ExecutiveCenterDb, projectId: string): string {
  const name = projectId.replace(/[^\w-]/g, "_").slice(0, 80);
  const suffix = name === projectId ? "" : `-${createHash("sha256").update(projectId).digest("hex").slice(0, 12)}`;
  return path.join(safetyRoot(db), `${name}${suffix}.git`);
}

async function privateRepository(
  db: ExecutiveCenterDb,
  projectId: string,
  folder: string,
  deadline: number,
): Promise<Place> {
  const gitDir = privateStorePath(db, projectId);
  const attributes = path.join(gitDir, "info", "attributes");
  if (!fs.existsSync(attributes)) {
    await fsp.mkdir(gitDir, { recursive: true });
    await openGit(gitDir, deadline)(["init", "-q", "--bare", "--template=", gitDir]);
    await fsp.mkdir(path.dirname(attributes), { recursive: true });
    // Files go in and come out byte for byte, whatever `.gitattributes` the folder holds.
    await fsp.writeFile(attributes, "* -text -filter -ident -working-tree-encoding\n");
  }
  const git = openPrivate(gitDir, folder, deadline);
  return { store: "private", top: folder, prefix: "", gitDir, head: null, git };
}

/** Build results, under names that people also use for work of their own. */
const BUILD_OUTPUT = ["dist", "build", "out", "target", "coverage"];

/** Folders whose content is made again by a tool. In a Git project the ignore file decides about build output. */
function foldersToSkip(db: ExecutiveCenterDb, place: Place): string[] {
  const folder = path.join(place.top, place.prefix);
  const names = [...HEAVY_CACHE_DIRS].filter((name) => place.store === "private" || !BUILD_OUTPUT.includes(name));
  const unity = ["Assets", "ProjectSettings"].every((name) => fs.existsSync(path.join(folder, name)));
  const atTop = unity ? ["Library", "Temp", "Obj", "Logs", "Build", "Builds"] : [];
  const own = path.relative(place.top, safetyRoot(db)).replaceAll("\\", "/");
  return [
    ...names.map((name) => `${name}/`),
    ...atTop.map((name) => `/${place.prefix}${name}/`),
    ...(own && !own.startsWith("..") && !path.isAbsolute(own) ? [`/${own}/`] : []),
  ];
}

/**
 * The word rules of the secret-file list also match ordinary source files ("password-reset.tsx").
 * A file that Git tracks is in this repository anyway, so its changes are not left out for its name.
 */
const SOURCE_FILE_RE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|php|go|rs|java|kt|swift|dart|cs|c|cc|cpp|h|hpp|html?|s?css|sql|md)$/i;
const isSecret = (file: string, tracked: boolean) =>
  isSensitiveLocalFile(file) && !(tracked && SOURCE_FILE_RE.test(file));

/**
 * Ends a save that can only fail. Git lists the whole folder before anybody learns how many files it holds,
 * and that takes minutes when there are millions.
 */
async function refuseHugeFolder(folder: string, skip: string[], most: number, deadline: number): Promise<void> {
  const skipped = new Set(skip);
  const waiting = [""];
  let files = 0;
  for (let dir = waiting.pop(); dir !== undefined; dir = waiting.pop()) {
    if (Date.now() > deadline) throw new SafetyStop("timeout");
    const entries = await fsp.readdir(path.join(folder, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const inside = `${dir}${entry.name}/`;
      if (!entry.isDirectory()) files += 1;
      else if (entry.name !== ".git" && !skipped.has(`${entry.name}/`) && !skipped.has(`/${inside}`)) {
        waiting.push(inside);
      }
    }
    if (files > most) throw new SafetyStop("too_large", `more than ${most} files`);
  }
}

/** Writes the present state of the folder as a tree, using only the index file given in `env`. */
async function readFolder(
  place: Place,
  env: Record<string, string>,
  skip: string[],
  deadline: number,
  times = 1,
): Promise<FolderState> {
  const { git, top, prefix, head } = place;
  const own = place.store === "git";
  // In a repository the ignore file decides what counts, so only Git can count there.
  if (!own) await refuseHugeFolder(top, skip, times * SAFETY_LIMITS.files, deadline);
  const names = async (args: string[], from: Git = git, env2 = env) =>
    new Set(splitZ((await from(args, { env: env2 })).out));
  // With a commit to compare with, only what differs from it matters. Otherwise every file does.
  const changed = head
    ? await names(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-color", head])
    : new Set<string>();
  const list = [
    ...(prefix ? ["--literal-pathspecs"] : []),
    ...["ls-files", "-z", "-o", ...(head ? [] : ["-c"]), ...(own ? ["--exclude-standard"] : [])],
    ...skip.flatMap((pattern) => ["-x", pattern]),
  ];
  const others = await names([...list, ...(prefix ? ["--", prefix] : [])]);
  const leftOut: string[] = [];
  for (const entry of others) {
    if (!entry.endsWith("/")) continue;
    // A repository inside the folder. A private copy takes its files too; in a Git project it keeps its own history.
    others.delete(entry);
    if (own) {
      leftOut.push(entry);
      continue;
    }
    const inner = openPrivate(place.gitDir, path.join(top, entry), deadline);
    const files = await names(list, inner, { GIT_INDEX_FILE: `${env.GIT_INDEX_FILE}.none` });
    for (const file of files) others.add(entry + file);
  }

  const paths = [...new Set([...changed, ...others])];
  // A private copy has been counted above. Here its list also has what the last copy held and is gone since.
  if (own && paths.length > times * SAFETY_LIMITS.files) throw new SafetyStop("too_large", `${paths.length} files`);
  const files: Array<{ path: string; size: number; gone: boolean }> = [];
  const replaced: string[] = [];
  const check = async (p: string) => {
    const st = await fsp.lstat(path.join(top, p)).catch(() => null);
    if (!st) {
      files.push({ path: p, size: 0, gone: true });
    } else if (st.isDirectory()) {
      // Either a submodule, or a file that has become a folder; the files in there are listed on their own.
      if (fs.existsSync(path.join(top, p, ".git"))) files.push({ path: p, size: 0, gone: false });
      else replaced.push(p);
    } else if (
      isSecret(p, changed.has(p)) ||
      st.size > SAFETY_LIMITS.fileBytes ||
      // Links are kept when Git already tracks them; a new one may point anywhere.
      (!st.isFile() && !changed.has(p))
    ) {
      // A linked dependency folder is not worth a mention.
      if (!skip.includes(`${path.posix.basename(p)}/`)) leftOut.push(p);
    } else {
      files.push({ path: p, size: st.size, gone: false });
    }
  };
  for (let i = 0; i < paths.length; i += 64) {
    if (Date.now() > deadline) throw new SafetyStop("timeout");
    await Promise.all(paths.slice(i, i + 64).map(check));
  }

  // When the limit is reached the small files, which people and agents write, are the ones that stay.
  files.sort((a, b) => a.size - b.size);
  let bytes = 0;
  const take = files.filter((file) => {
    bytes += file.size;
    if (bytes <= times * SAFETY_LIMITS.pointBytes) return true;
    leftOut.push(file.path);
    return false;
  });
  const refused = new Set(await addFiles(git, env, take.map((file) => file.path)));
  leftOut.push(...refused);
  // What is not in the point must not look as if it had been in there in an older version.
  let inside = head ? changed : await names(["ls-files", "-z"]);
  const wrong = [...leftOut, ...replaced].filter((p) => inside.has(p));
  if (wrong.length > 0) {
    await git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: joinZ(wrong) });
  }
  const tree = (await git(["write-tree"], { env })).out.trim();
  // Git skips names it cannot store without an error, so count what is there, not what was handed over.
  if (head) inside = await names(["diff-tree", "-r", "-z", "--name-only", "--no-renames", head, tree]);
  let count = 0;
  for (const file of take) {
    if (refused.has(file.path)) continue;
    if (inside.has(file.path)) count += 1;
    else if (!file.gone && !changed.has(file.path)) leftOut.push(file.path);
  }
  return { tree, count, leftOut };
}

type PointCommit = { sha: string; tree: string; ours: boolean };
type Point = {
  id: string;
  reason: string;
  /** The project's commit; in a private store and in a repository without commits the copy itself (`ours`). */
  head: PointCommit | null;
  /** What was not committed at that time. */
  work: PointCommit | null;
};

function pointTime(id: string): number {
  const [year = 0, month = 1, ...rest] = (POINT_ID_RE.exec(id) ?? []).slice(1, 8).map((part) => Number(part || 0));
  return Date.UTC(year, month - 1, ...rest);
}

/** Newest first. */
async function listPoints(git: Git): Promise<Point[]> {
  const res = await git([
    "for-each-ref",
    "--format=%(refname) %(objectname) %(tree) %(authoremail)",
    HEAD_REFS.slice(0, -1),
    WORK_REFS.slice(0, -1),
  ]);
  const byId = new Map<string, Point>();
  for (const line of res.out.split(/\r?\n/)) {
    const [ref = "", sha = "", tree = "", author = ""] = line.split(" ");
    const id = ref.slice(ref.lastIndexOf("/") + 1);
    const match = POINT_ID_RE.exec(id);
    if (!match || !tree) continue;
    const point = byId.get(id) ?? { id, reason: match[8] ?? "", head: null, work: null };
    const ours = author === `<${PLUGIN_IDENTITY.GIT_AUTHOR_EMAIL}>` || author === `<${OLD_ID}@localhost>`;
    point[ref.startsWith(WORK_REFS) ? "work" : "head"] = { sha, tree, ours };
    byId.set(id, point);
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? 1 : -1));
}

const refsOf = (point: Point) => [
  ...(point.head ? [HEAD_REFS + point.id] : []),
  ...(point.work ? [WORK_REFS + point.id] : []),
];

const deleteRefs = (git: Git, points: Point[]) =>
  git(["update-ref", "--stdin"], {
    input: points.flatMap(refsOf).map((ref) => `delete ${ref}\n`).join(""),
  });

/** Old points go, the newest one never does. The owner's repository is not packed or pruned by us. */
async function dropOldPoints(place: Place, points: Point[], keep: string[]): Promise<void> {
  let chosen = 0;
  let automatic = 0;
  let daily = 0;
  const isOver = ({ reason }: Point) => {
    if (reason === DAILY) return ++daily > SAFETY_LIMITS.dailyPoints;
    return AUTOMATIC_REASONS.has(reason)
      ? ++automatic > SAFETY_LIMITS.automaticPoints
      : ++chosen > SAFETY_LIMITS.chosenPoints;
  };
  const isOld = (point: Point, position: number) => {
    const over = isOver(point);
    return over && position > 0 && !refsOf(point).some((ref) => keep.includes(ref));
  };
  const old = new Set(points.filter(isOld));
  if (old.size > 0) await deleteRefs(place.git, [...old]);
  if (place.store !== "private") return;

  const { git } = place;
  const ofSource = await holdsSource(place);
  const most = ofSource ? 2 * (await sourceBytes(place)) : SAFETY_LIMITS.privateStoreBytes;
  const isTooBig = async () => (await storeBytes(place)) > most;
  const { out } = await git(["count-objects", "-v"]);
  const value = (name: string) => Number(new RegExp(`^${name}: (\\d+)`, "m").exec(out)?.[1] ?? 0);
  const tooBig = await isTooBig();
  if (!tooBig && value("count") <= 5000 && value("packs") <= (ofSource ? 100 : 20)) return;
  // Tens of gigabytes are not written anew only to put small things together.
  const keepLarge = ofSource && !tooBig ? ["-c", "gc.bigPackThreshold=256m"] : [];
  await git([...keepLarge, "gc", "-q", "--prune=now"]);
  let left = points.filter((point) => !old.has(point));
  while (left.length > 1 && (await isTooBig())) {
    const half = left.length >> 1;
    await deleteRefs(git, left.slice(-half));
    left = left.slice(0, -half);
    await git(["gc", "-q", "--prune=now"]);
  }
}

type SavedPoint = { point: Point; state: FolderState; unchanged: boolean };

/** Saves the folder as it is now. Neither the folder nor the owner's own index changes. */
async function savePoint(
  db: ExecutiveCenterDb,
  projectId: string,
  place: Place,
  reason: string,
  deadline: number,
  keep: string[] = [],
  ofSource: { isStopped: () => boolean } | null = null,
): Promise<SavedPoint> {
  const { git, head } = place;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-safety-"));
  try {
    const index = path.join(tmp, "index");
    const env = { GIT_INDEX_FILE: index };
    await copyIndex(path.join(place.gitDir, "index"), index);
    const skip = foldersToSkip(db, place);
    const state = ofSource
      ? await readSource(place, index, skip, SAFETY_LIMITS.fileBytes, (p) => isSecret(p, false), deadline, ofSource.isStopped)
      : await readFolder(place, env, skip, deadline);
    if (!head && state.count === 0) {
      throw new SafetyStop(state.leftOut.length > 0 ? "nothing_saved" : "empty_folder");
    }
    if (place.store === "private") {
      // Kept for the next save, which then reads only the files that changed.
      await copyIndex(index, `${place.gitDir}/index.new`);
      await fsp.rename(`${place.gitDir}/index.new`, path.join(place.gitDir, "index"));
    }

    const points = await listPoints(git);
    const newest = points[0];
    const work = head && state.count > 0 ? state.tree : null;
    if (
      newest?.head &&
      AUTOMATIC_REASONS.has(reason) &&
      (head ? newest.head.sha === head : newest.head.tree === state.tree) &&
      (newest.work?.tree ?? null) === work
    ) {
      return { point: newest, state, unchanged: true };
    }

    const commit = async (parent: string | null) => ({
      sha: (
        await git(
          ["commit-tree", state.tree, ...(parent ? ["-p", parent] : []), "-m", `Executive Center safety point (${reason})`],
          { env: PLUGIN_IDENTITY },
        )
      ).out.trim(),
      tree: state.tree,
      ours: true,
    });
    const slug = reason.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40) || "manual";
    const point: Point = {
      // 20261228-061500-123-owner_manual
      id: `${new Date().toISOString().replace(/[-:Z]/g, "").replace("T", "-").replace(".", "-")}-${slug}`,
      reason: slug,
      head: head ? { sha: head, tree: "", ours: false } : await commit(null),
      work: work ? await commit(head) : null,
    };
    await git(["update-ref", "--stdin"], {
      input:
        `create ${HEAD_REFS}${point.id} ${point.head!.sha}\n` +
        (point.work ? `create ${WORK_REFS}${point.id} ${point.work.sha}\n` : ""),
    });
    const mission = db.getOvernightMission()?.checkpoints?.find((c) => c.projectId === projectId);
    const needed = [...keep, mission?.checkpointRef, mission?.dirtyCheckpointRef].filter((ref) => ref != null);
    // The point is saved; tidying up may fail without taking that back.
    await dropOldPoints(place, [point, ...points], needed).catch(() => undefined);
    return { point, state, unchanged: false };
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

export type SafetyCheckpointResult = {
  ok: boolean;
  checkpointRef: string | null;
  /** A commit of the project's own repository; null when the copy is in the plugin's folder. */
  checkpointSha: string | null;
  dirtyCheckpointRef: string | null;
  /** Files this point holds beyond the project's last commit; for a private copy all its files. */
  dirtyFileCount: number;
  store?: SafetyStore;
  leftOutFileCount?: number;
  /** Nothing has changed since the newest point, so no other one was made. */
  unchanged?: boolean;
  problem?: SafetyProblem;
  /** What was saved or why nothing was, ready to be shown in the board's language. */
  message: string;
  /** The same text when nothing was saved. */
  error?: string;
};

/** What is under way for folders that are too large for a whole copy. It takes minutes, so nobody has to wait for it. */
const largeCopies = new Map<string, Promise<SafetyCheckpointResult>>();

/** The copy that is being made, or word that it goes on when it takes longer than the one who asked can wait. */
async function answerBy(copy: Promise<SafetyCheckpointResult>, deadline: number, ar: boolean): Promise<SafetyCheckpointResult> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<SafetyCheckpointResult>((resolve) => {
    timer = setTimeout(() => resolve(notSaved("still_saving", ar)), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([copy, late]);
  } finally {
    clearTimeout(timer);
  }
}

function notSaved(problem: SafetyProblem, ar: boolean): SafetyCheckpointResult {
  const error = safetyProblemText(problem, ar);
  return {
    ok: false,
    checkpointRef: null,
    checkpointSha: null,
    dirtyCheckpointRef: null,
    dirtyFileCount: 0,
    problem,
    message: error,
    error,
  };
}

/** By folder: a project that moves to another folder starts afresh. */
const pausedStarts = new Map<string, { until: number; problem: SafetyProblem }>();

const isFolder = (folder: string | null | undefined): folder is string =>
  Boolean(folder) && fs.statSync(folder!, { throwIfNoEntry: false })?.isDirectory() === true;

function projectFolder(db: ExecutiveCenterDb, projectId: string): string {
  const folder = db.getProject(projectId)?.sourcePath;
  if (!isFolder(folder)) throw new SafetyStop("no_folder");
  return folder;
}

function savedText(place: Place, saved: SavedPoint, reason: string, ar: boolean): string {
  const { count, leftOut, gaps } = saved.state;
  const why = safetyReasonText(reason, ar);
  const nested = place.store === "git" ? (ar ? "، أو مجلدات لها Git خاص بها" : ", or folders with their own Git") : "";
  const out =
    leftOut.length === 0
      ? ""
      : ar
        ? ` خارجها: ${leftOut.length} (ملفات أسرار أو كبيرة جدًا أو مقفلة${nested}).`
        : ` Left out: ${leftOut.length} (secret, very large or locked files${nested}).`;
  if (gaps) {
    return ar
      ? `حُفظت نسخة أمان من المشروع في مجلد Executive Center (${why}). الملفات فيها: ${count}. ما ليس فيها مذكور في «نقاط الأمان».`
      : `Safety copy of the project saved in Executive Center's own folder (${why}). Files in it: ${count}. What is not in it is listed under "Safety points".`;
  }
  if (place.store === "private") {
    return ar
      ? `حُفظت نسخة أمان في مجلد Executive Center (${why}). الملفات فيها: ${count}.${out} لا تشمل الملفات المؤقتة وما يستطيع المشروع أن يُنشئه من جديد.`
      : `Safety copy saved in Executive Center's own folder (${why}). Files in it: ${count}.${out} Temporary files and what the project can make again by itself are not part of it.`;
  }
  if (count === 0) {
    return ar
      ? `حُفظت نقطة أمان (${why}) لنسخة المشروع الحالية في Git.${out || " لم تكن هناك ملفات أخرى."}`
      : `Safety point saved (${why}) for the project's current Git version.${out || " There were no other files."}`;
  }
  return ar
    ? `حُفظت نقطة أمان (${why}). الملفات المعدّلة أو الجديدة فيها: ${count}.${out}`
    : `Safety point saved (${why}). Changed or new files in it: ${count}.${out}`;
}

/**
 * Saves the project's files so that a risky step can be undone. A Git project keeps the point under
 * `refs/executive-center/`, outside its branches; a folder without Git gets a copy in the plugin's data folder.
 * Never rejects: look at `ok`. The owner sees a failure once on the project card and in the activity log.
 */
export function createProjectSafetyCheckpoint(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  reason = "manual",
): Promise<SafetyCheckpointResult> {
  return inOrder(projectId, () => saveAndReport(room, db, projectId, reason));
}

/**
 * The points of several projects, at most 4 at once and all before one common `deadline`: Cloudroom gives up on
 * the owner's click after 75 seconds. A project whose point is not done by then has none.
 */
export async function createSafetyCheckpoints(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectIds: readonly string[],
  reason: string,
  deadline: number,
): Promise<Map<string, SafetyCheckpointResult>> {
  const results = new Map<string, SafetyCheckpointResult>();
  const waiting = projectIds.values();
  const worker = async () => {
    for (const projectId of waiting) {
      results.set(projectId, await inOrder(projectId, () => saveAndReport(room, db, projectId, reason, deadline)));
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return results;
}

/** A folder that is too large for a whole copy, whose source has been copied. Git needs no such copy. */
function isCopiedDaily(db: ExecutiveCenterDb, projectId: string): boolean {
  const memory = db.getProjectMemory(projectId);
  if (memory?.safetyStore !== "private" || !memory.safetyGaps) return false;
  const folder = db.getProject(projectId)?.sourcePath;
  return !folder || !fs.existsSync(path.join(folder, ".git"));
}

async function saveAndReport(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  reason: string,
  sharedDeadline?: number,
  isStopped: () => boolean = () => false,
): Promise<SafetyCheckpointResult> {
  const ar = db.getLocale() === "ar";
  const isStart = START_REASONS.has(reason);
  const answerAt = sharedDeadline ?? Date.now() + SAFETY_LIMITS.timeoutMs;
  const underWay = largeCopies.get(projectId);
  if (underWay && !isStart) return answerBy(underWay, answerAt, ar);
  // The copy of the day is what there is. A start makes no other one, and that is no news to anybody.
  if (underWay || (isStart && isCopiedDaily(db, projectId))) return notSaved("too_large", ar);

  const tell = (kind: string, summary: string) => {
    db.logActivity({ projectId, taskId: null, actorSeatId: "seat_gm", kind, summary });
    publishSnapshot(room, db);
  };
  let store: SafetyStore | null = null;
  let folder = "";
  let tried = false;

  const saved = (place: Place, result: SavedPoint): SafetyCheckpointResult => {
    const { point, state, unchanged } = result;
    pausedStarts.delete(folder);
    db.setProjectSafetyState(projectId, store, null, state.gaps);
    const checkpointRef = HEAD_REFS + point.id;
    const checkpointSha = store === "git" ? point.head!.sha : null;
    let message = ar ? "لم يتغيّر شيء منذ آخر نقطة أمان." : "Nothing has changed since the newest safety point.";
    if (!unchanged) {
      message = savedText(place, result, reason, ar);
      db.updateProjectMemoryCheckpoint(projectId, { ref: checkpointRef, sha: checkpointSha, createdAt: Date.now() });
      tell("git_safety_checkpoint", message);
    }
    return {
      ok: true,
      checkpointRef,
      checkpointSha,
      dirtyCheckpointRef: point.work ? WORK_REFS + point.id : null,
      dirtyFileCount: state.count,
      store: place.store,
      leftOutFileCount: state.leftOut.length,
      unchanged,
      message,
    };
  };

  const failed = (err: unknown): SafetyCheckpointResult => {
    const problem = err instanceof SafetyStop ? err.problem : "failed";
    // The plugin that starts now makes the copy again.
    if (isStopped() || problem === "no_folder" || problem === "empty_folder") return notSaved(problem, ar);
    // Out of a time that several projects shared says nothing about this folder.
    if (tried && (problem === "too_large" || (problem === "timeout" && sharedDeadline === undefined))) {
      const wait = problem === "timeout" ? SAFETY_LIMITS.retrySlowMs : SAFETY_LIMITS.retryTooLargeMs;
      pausedStarts.set(folder, { until: Date.now() + wait, problem });
    }
    // While nothing new was tried, the line in the log from the first time says it all.
    if (tried) {
      room.log.warn(
        `No safety point for ${projectId} (${reason}): ${problem}: ${redactSensitiveText(String(err)).slice(0, 300)}`,
      );
    }
    if (db.setProjectSafetyState(projectId, store, problem)) {
      const error = safetyProblemText(problem, ar);
      tell(
        "safety_copy_missing",
        ar
          ? `تعذّر حفظ نسخة أمان لهذا المشروع. ${error} يستمر العمل دونها.`
          : `No safety copy of this project could be saved. ${error} Work goes on without it.`,
      );
    }
    return notSaved(problem, ar);
  };

  /** Until `largeCopies` lets go of it, nothing else reads or writes the store of this project. */
  const saveSource = async (whole: SafetyStop): Promise<SafetyCheckpointResult> => {
    try {
      const deadline = Date.now() + SOURCE_LIMITS.timeoutMs;
      const place = forSource(await privateRepository(db, projectId, folder, deadline), deadline);
      return saved(place, await savePoint(db, projectId, place, reason, deadline, [], { isStopped }));
    } catch (err) {
      return failed(err instanceof SafetyStop && err.problem === "too_large" ? whole : err);
    } finally {
      largeCopies.delete(projectId);
    }
  };

  try {
    folder = projectFolder(db, projectId);
    const paused = isStart ? pausedStarts.get(folder) : undefined;
    if (paused && paused.until > Date.now()) throw new SafetyStop(paused.problem, "not tried again yet");
    tried = true;
    const own = await ownRepository(folder, answerAt);
    store = own ? "git" : "private";
    const place = own ?? (await privateRepository(db, projectId, folder, answerAt));
    return saved(place, await savePoint(db, projectId, place, reason, answerAt));
  } catch (err) {
    if (isStart || store !== "private" || !(err instanceof SafetyStop) || err.problem !== "too_large") return failed(err);
    const copy = Promise.resolve().then(() => saveSource(err));
    largeCopies.set(projectId, copy);
    // Nobody may be waiting for it any more when the plugin stops under it.
    copy.catch(() => undefined);
    return answerBy(copy, answerAt, ar);
  }
}

/** Makes the copy of the day and waits for its end, however long that takes. */
export async function saveCopyOfTheDay(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  isStopped: () => boolean,
): Promise<void> {
  await inOrder(projectId, () => saveAndReport(room, db, projectId, DAILY, undefined, isStopped));
  await largeCopies.get(projectId);
}

/**
 * For the moment before an agent starts. In a Git project agents work in their own worktree, so one point is
 * enough until somebody asks for the next; without Git they work in the folder itself and every start needs one.
 * Returns what the agent has to know when no copy exists, otherwise an empty text. The start goes on either way.
 */
export async function safetyCopyBeforeStart(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  reason: "pre_dispatch" | "worktree_fallback" = "pre_dispatch",
): Promise<string> {
  if (reason === "pre_dispatch" && db.getProjectMemory(projectId)?.checkpointRef) {
    const folder = db.getProject(projectId)?.sourcePath;
    if (!folder || fs.existsSync(path.join(folder, ".git"))) return "";
  }
  if (isCopiedDaily(db, projectId)) {
    return (
      "\n\nSAFETY: this project folder is copied once a day, not before every start. " +
      "Before you overwrite or delete a file that was there before you, keep a copy of it."
    );
  }
  // While the first copy of a large folder is being made, somebody may wait in the line for it. A start does not.
  if (!largeCopies.has(projectId)) {
    const res = await createProjectSafetyCheckpoint(room, db, projectId, reason);
    if (res.ok || res.problem === "no_folder" || res.problem === "empty_folder") return "";
  }
  return (
    "\n\nSAFETY: there is no safety copy of this project folder. " +
    "Before you overwrite or delete a file that was there before you, keep a copy of it."
  );
}

type StoredPoint = Point & { store: SafetyStore };

/** All points of a project, newest first, in both places. One that cannot be read does not hide the other. */
async function readPoints(
  db: ExecutiveCenterDb,
  projectId: string,
  deadline: number,
): Promise<{ points: StoredPoint[]; problem: SafetyProblem | null }> {
  const points: StoredPoint[] = [];
  let problem: SafetyProblem | null = null;
  const read = async (store: SafetyStore, find: () => Promise<Git | undefined>) => {
    try {
      const git = await find();
      if (git) for (const point of await listPoints(git)) points.push({ ...point, store });
    } catch (err) {
      problem = err instanceof SafetyStop ? err.problem : "failed";
    }
  };
  const folder = db.getProject(projectId)?.sourcePath;
  await read("git", async () => (isFolder(folder) ? (await ownRepository(folder, deadline))?.git : undefined));
  const gitDir = privateStorePath(db, projectId);
  await read("private", async () =>
    fs.existsSync(path.join(gitDir, "HEAD")) ? openGit(gitDir, deadline, [`--git-dir=${gitDir}`]) : undefined,
  );
  return { points: points.sort((x, y) => (x.id < y.id ? 1 : -1)), problem };
}

/** The reasons that hold for reading and restoring too; `other` stands in for those that speak of saving. */
const problemOr = (problem: SafetyProblem, ar: boolean, other: string) =>
  problem === "git_missing" || problem === "no_folder" ? safetyProblemText(problem, ar) : other;

/** What the owner can go back to, newest first. `error` is ready to be shown. */
export async function listProjectSafetyPoints(
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<{ points: SafetyPoint[]; error?: string }> {
  const { points, problem } = await readPoints(db, projectId, Date.now() + 20_000);
  const list = points.map(({ id, store, reason }) => ({ id, store, reason, createdAt: pointTime(id) }));
  if (!problem) return { points: list };
  const ar = db.getLocale() === "ar";
  const other = ar ? "تعذّرت قراءة بعض نقاط الأمان." : "Some safety points could not be read.";
  return { points: list, error: problemOr(problem, ar, other) };
}

/** Work that Git is in the middle of must not be mixed with older files. */
function isMerging(db: ExecutiveCenterDb, projectId: string, gitDir: string): boolean {
  const marks = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "index.lock"];
  return (
    marks.some((name) => fs.existsSync(path.join(gitDir, name))) ||
    db.listMergeQueue(projectId).some((item) => item.status === "merging" || item.status === "verifying")
  );
}

/** Git's own identity for this repository when it has one, else the plugin's. Never touches the settings. */
async function commitIdentity(git: Git): Promise<Record<string, string>> {
  return (await git(["var", "GIT_COMMITTER_IDENT"], { soft: true })).ok ? {} : PLUGIN_IDENTITY;
}

type PointFile = { path: string; mode: string; sha: string; saved: boolean };

/** Writes the files and returns the paths that really have the content of the point now. */
async function writeFiles(place: Place, files: PointFile[], index: string): Promise<string[]> {
  if (files.length === 0) return [];
  const env = { GIT_INDEX_FILE: index };
  await place.git(["update-index", "-z", "--index-info"], {
    env,
    input: joinZ(files.map((file) => `${file.mode} ${file.sha}\t${file.path}`)),
  });
  // A file that another program has locked fails alone; the comparison below finds it.
  await place.git(["checkout-index", "-a", "-f", "-u"], { env, soft: true });
  const differ = new Set(splitZ((await place.git(["ls-files", "-z", "-m", "-d"], { env })).out));
  return files.map((file) => file.path).filter((p) => !differ.has(p));
}

/**
 * Files that belong to the project's Git version are committed after a restore. Left as open changes they would
 * hold up every merge, and agents that start later would still get the version the owner has just undone.
 * Files that were never in Git stay out of it. `then` is the project's commit at the time of the point.
 */
async function commitRestored(own: Place, restored: string[], then: string | null, id: string): Promise<boolean> {
  const { git, head } = own;
  if (!head || restored.length === 0) return true;
  const names = async (...args: string[]) => splitZ((await git([...args, "--name-only", "-z", "--no-renames"])).out);
  const inGit = new Set([
    ...(await names("diff", "--no-ext-diff", "--no-color", "--diff-filter=MT", head)),
    ...(then ? await names("diff-tree", "-r", "--diff-filter=A", head, then) : []),
  ]);
  const paths = restored.filter((p) => inGit.has(p));
  if (paths.length === 0) return true;
  const input = joinZ(paths);
  if (!(await git(["update-index", "--add", "-z", "--stdin"], { input, soft: true })).ok) return false;
  const commit = ["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", `Bring back files from safety point ${id}`];
  const env = { ...(await commitIdentity(git)), GIT_LITERAL_PATHSPECS: "1" };
  return (await git([...commit, "--only", "--pathspec-from-file=-", "--pathspec-file-nul"], { input, env, soft: true })).ok;
}

export type SafetyRestoreResult = {
  ok: boolean;
  /** Ready to be shown, in the board's language. */
  message: string;
  restoredFileCount: number;
};

/**
 * Puts the files of a point back. The present state is saved as a point of its own first; files that were
 * created later stay; nothing is overwritten that this present copy does not hold.
 */
export function restoreProjectSafetyPoint(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  store: SafetyStore,
  pointId: string,
): Promise<SafetyRestoreResult> {
  return inOrder(projectId, async () => {
    await largeCopies.get(projectId);
    const res = await restorePoint(room, db, projectId, store, pointId);
    if (res.ok && res.restoredFileCount === 0) return res;
    // Cloudroom may have given up on a slow request, so the outcome is written down either way.
    const ar = db.getLocale() === "ar";
    const time = POINT_ID_RE.test(pointId) ? safetyPointTime(pointTime(pointId), ar) : "";
    const which = time && (ar ? ` المحفوظة في ${time}` : ` of ${time}`);
    const done = ar ? `استُرجعت نقطة الأمان${which}.` : `Safety point${which} restored.`;
    const failed = ar ? `لم تُسترجع نقطة الأمان${which}.` : `The safety point${which} was not restored.`;
    db.logActivity({
      projectId,
      taskId: null,
      actorSeatId: null,
      kind: res.ok ? "safety_point_restored" : "safety_point_not_restored",
      summary: `${res.ok ? done : failed} ${res.message}`,
    });
    publishSnapshot(room, db);
    return res;
  });
}

async function restorePoint(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
  store: SafetyStore,
  pointId: string,
): Promise<SafetyRestoreResult> {
  const ar = db.getLocale() === "ar";
  const say = (arText: string, enText: string) => (ar ? arText : enText);
  const stop = (message: string): SafetyRestoreResult => ({ ok: false, message, restoredFileCount: 0 });
  const unchanged = say("لم يتغيّر شيء.", "Nothing was changed.");
  let writing = false;
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "cc-safety-"));
  try {
    const deadline = Date.now() + SAFETY_LIMITS.timeoutMs;
    const { points, problem: unread } = await readPoints(db, projectId, deadline);
    const point = points.find((p) => p.store === store && p.id === pointId);
    const target = point?.work ?? point?.head;
    if (!point || !target) {
      if (unread) throw new SafetyStop(unread);
      return stop(say("لم تعد هذه النقطة موجودة.", "This point no longer exists."));
    }
    // The folder itself may be what got lost; the private copy is kept elsewhere.
    const wanted = db.getProject(projectId)?.sourcePath;
    if (store === "private" && wanted) await fsp.mkdir(wanted, { recursive: true }).catch(() => undefined);
    const folder = projectFolder(db, projectId);
    const locate = async (until: number) => {
      const own = await ownRepository(folder, until);
      const place = store === "git" ? own : await privateRepository(db, projectId, folder, until);
      if (!place) throw new SafetyStop("failed", "the repository is gone");
      return { own, place };
    };
    const { own, place } = await locate(deadline);
    if (own && isMerging(db, projectId, own.gitDir)) {
      return stop(
        say(
          "يدخل عمل الآن في هذا المشروع، أو توقف دخول عمل قبل أن يكتمل. أعد المحاولة بعد انتهائه.",
          "Work is going into this project now, or an earlier piece did not go in completely. Try again when it is done.",
        ),
      );
    }

    const isLarge = await holdsSource(place);
    const savePresent = async (): Promise<SavedPoint> => {
      const reason = "before_restore";
      try {
        return await savePoint(db, projectId, place, reason, deadline, refsOf(point));
      } catch (err) {
        if (!isLarge || !(err instanceof SafetyStop) || err.problem !== "too_large") throw err;
        const until = Date.now() + SOURCE_LIMITS.timeoutMs;
        const source = forSource(await privateRepository(db, projectId, folder, until), until);
        return savePoint(db, projectId, source, reason, until, refsOf(point), { isStopped: () => false });
      }
    };
    let present = "";
    try {
      present = (await savePresent()).state.tree;
    } catch (err) {
      const problem = err instanceof SafetyStop ? err.problem : "failed";
      if (problem !== "empty_folder" && problem !== "nothing_saved") {
        const why = say("تعذّر حفظ الحالة الحالية أولًا.", "The present state could not be saved first.");
        return stop(`${why} ${safetyProblemText(problem, ar)} ${unchanged}`);
      }
    }

    // From here on files change, so this part gets its own, longer limit: it must not end halfway.
    const { own: project, place: writer } = await locate(
      Date.now() + (isLarge ? SOURCE_LIMITS.timeoutMs : 3 * SAFETY_LIMITS.timeoutMs),
    );
    const from = present || (await writer.git(["mktree"])).out.trim();
    const raw = splitZ((await writer.git(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", from, target.tree])).out);
    const wantedFiles: PointFile[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [, mode = "", , sha = "", status = ""] = raw[i]!.split(" ");
      // "D": only in the present state, so it was created later and stays.
      if (status !== "D") wantedFiles.push({ path: raw[i + 1]!, mode, sha, saved: status !== "A" });
    }
    if (wantedFiles.length === 0) {
      return {
        ok: true,
        message: say(
          "كل ملفات هذه النقطة موجودة كما هي، فلم يلزم استرجاع شيء.",
          "All files of this point are here unchanged, so nothing had to be brought back.",
        ),
        restoredFileCount: 0,
      };
    }
    const seen = new Map<string, Promise<fs.Stats | null>>();
    const look = (p: string) => {
      const known = seen.get(p) ?? fsp.lstat(path.join(writer.top, p)).catch(() => null);
      seen.set(p, known);
      return known;
    };
    const mayWrite = async (file: PointFile) => {
      if (!file.mode.startsWith("100") || isSecret(file.path, true)) return false;
      const parts = file.path.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const parent = await look(parts.slice(0, i).join("/"));
        if (!parent) return true;
        // A file or a link stands where a folder is needed; Git would remove it or write somewhere else.
        if (!parent.isDirectory()) return false;
      }
      const there = await look(file.path);
      return !there || (file.saved && there.isFile());
    };
    const allowed: PointFile[] = [];
    for (const file of wantedFiles) if (await mayWrite(file)) allowed.push(file);
    writing = true;
    const restored = await writeFiles(writer, allowed, path.join(tmp, "index"));
    const inProject = store === "git" ? restored : restored.map((p) => (project?.prefix ?? "") + p);
    const then = store === "git" && point.head && !point.head.ours ? point.head.sha : null;
    const recorded = !project || (await commitRestored(project, inProject, then, point.id));

    const missing = wantedFiles.length - restored.length;
    const message = [
      say(`الملفات التي عادت كما كانت: ${restored.length}.`, `Files back as they were: ${restored.length}.`),
      missing > 0 &&
        say(
          `لم تعد: ${missing}، لأن برنامجًا آخر يستخدمها أو لأن شيئًا أحدث حلّ مكانها.`,
          `Not brought back: ${missing}, because another program uses them or something newer is in their place.`,
        ),
      !recorded &&
        say(
          "لم يسجّلها Git كنسخة جديدة، لذلك لا يدخل أي عمل في المشروع حتى تُحفظ.",
          "Git did not record them as a new version, so no work goes into the project until they are saved.",
        ),
      say("بقيت الملفات التي أُنشئت لاحقًا كما هي.", "Files created later were left alone."),
      present && say("حُفظت أيضًا الحالة التي سبقت هذه الخطوة.", "The state before this step was saved too."),
    ];
    return { ok: restored.length > 0, message: message.filter(Boolean).join(" "), restoredFileCount: restored.length };
  } catch (err) {
    const problem = err instanceof SafetyStop ? err.problem : "failed";
    room.log.warn(`Restore failed for ${projectId}: ${problem}: ${redactSensitiveText(String(err)).slice(0, 300)}`);
    const why = problemOr(problem, ar, say("توقّف الاسترجاع قبل أن يكتمل.", "The restore stopped before it was finished."));
    const state = writing
      ? say("ربما عاد جزء من الملفات فقط. أعد المحاولة.", "Only some of the files may be back. Try again.")
      : unchanged;
    return stop(`${why} ${state}`);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Makes a repository with a first commit in a folder without one. When that fails nothing of it is left. */
async function makeRepository<T>(folder: string, deadline: number, fill: (own: Place) => Promise<T>): Promise<T> {
  const gitDir = path.join(folder, ".git");
  if (fs.existsSync(gitDir)) throw new SafetyStop("failed", "there is a .git already");
  try {
    await openGit(folder, deadline, [], ["init.defaultBranch=main"])(["init", "-q"]);
    const own = await ownRepository(folder, deadline);
    if (!own || own.prefix) throw new SafetyStop("failed", "git init made no repository here");
    const filled = await fill(own);
    await own.git(["commit", "-q", "--allow-empty", "--no-verify", "--no-gpg-sign", "-m", "Start of the project"], {
      env: await commitIdentity(own.git),
    });
    return filled;
  } catch (err) {
    await fsp.rm(gitDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    throw err;
  }
}

/** A folder the plugin has just made starts with Git, so that work in it can be checked and undone. Never rejects. */
export async function startRepositoryInNewFolder(room: RoomPluginApi, folder: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  try {
    if (!(await ownRepository(folder, deadline))) await makeRepository(folder, deadline, async () => undefined);
  } catch (err) {
    room.log.warn(`No Git repository in a new project folder: ${redactSensitiveText(String(err)).slice(0, 300)}`);
  }
}

/** For a project that was just added, so that the board can offer Git where it is missing. Never rejects. */
export async function noteSafetyStore(db: ExecutiveCenterDb, projectId: string): Promise<void> {
  const own = await Promise.resolve()
    .then(() => ownRepository(projectFolder(db, projectId), Date.now() + 10_000))
    // The first save will say what is wrong here.
    .catch(() => undefined);
  if (own !== undefined) db.setProjectSafetyState(projectId, own ? "git" : "private", null);
}

const ignoreLine = (p: string) => `/${p.replace(/[\\*?[\]!# ]/g, "\\$&")}`;

/**
 * Puts what people and agents made into the index of a new repository. Its own ignore list gets the rest,
 * so that a later "add everything" does not bring in secrets or dependencies.
 */
async function takeFilesIn(db: ExecutiveCenterDb, own: Place, deadline: number): Promise<FolderState> {
  const { git, top, gitDir } = own;
  const ignore = async (lines: string[]) => {
    await fsp.mkdir(path.join(gitDir, "info"), { recursive: true });
    await fsp.appendFile(path.join(gitDir, "info", "exclude"), lines.map((line) => `${line}\n`).join(""));
  };
  const always = foldersToSkip(db, own);
  // An ignore file says which folders hold build results. Without one, those that are there now stay out.
  const output = fs.existsSync(path.join(top, ".gitignore")) ? [] : BUILD_OUTPUT.map((name) => `${name}/`);
  const patterns = [...always, ...output].flatMap((pattern) => ["-x", pattern]);
  const made = splitZ((await git(["ls-files", "-z", "-o", "-i", "--directory", ...patterns])).out);
  await ignore([...always, ...made.filter((p) => output.includes(`${path.posix.basename(p)}/`)).map(ignoreLine)]);
  // This is the way out for a folder that is too large for a copy: once Git has it all, a point only holds what changed.
  const state = await readFolder(own, { GIT_INDEX_FILE: path.join(gitDir, "index") }, always, deadline, 3);
  await ignore(state.leftOut.filter((p) => isSecret(p, false)).map(ignoreLine));
  return state;
}

/**
 * The owner's button for a project folder without Git. The files themselves stay as they are, and what
 * the private copies hold can still be brought back. `message` is ready to be shown.
 */
export function createProjectRepository(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  projectId: string,
): Promise<{ ok: boolean; message: string }> {
  return inOrder(projectId, async () => {
    const ar = db.getLocale() === "ar";
    const say = (arText: string, enText: string) => (ar ? arText : enText);
    const log = (kind: string, summary: string) =>
      db.logActivity({ projectId, taskId: null, actorSeatId: null, kind, summary });
    try {
      const folder = projectFolder(db, projectId);
      const deadline = Date.now() + 3 * SAFETY_LIMITS.timeoutMs;
      if (await ownRepository(folder, deadline)) {
        db.setProjectSafetyState(projectId, "git", null);
        return { ok: true, message: say("يحفظ Git نسخ هذا المشروع من قبل.", "Git keeps the versions of this project already.") };
      }
      if (fs.existsSync(path.join(folder, ".git"))) {
        return {
          ok: false,
          message: say(
            "في المجلد بيانات Git سابقة لا يستطيع Git قراءتها، لذلك لم يبدأ Git من جديد فوقها.",
            "The folder holds earlier Git data that Git cannot read, so Git was not set up over it.",
          ),
        };
      }
      // What an agent goes on changing here would stay as open changes, and those hold up every merge.
      if (db.getSnapshot().tasks.some((t) => t.projectId === projectId && t.stage === "doing" && t.activeThreadId)) {
        return {
          ok: false,
          message: say(
            "يعمل وكيل الآن داخل هذا المجلد. أعد المحاولة عندما ينتهي.",
            "An agent is working in this folder right now. Try again when it is done.",
          ),
        };
      }
      const { count, leftOut } = await makeRepository(folder, deadline, (own) => takeFilesIn(db, own, deadline));
      const out =
        leftOut.length > 0 &&
        say(
          `خارجه: ${leftOut.length} (ملفات أسرار أو كبيرة جدًا أو مقفلة، أو مجلدات لها Git خاص بها).`,
          `Left out: ${leftOut.length} (secret, very large or locked files, or folders with their own Git).`,
        );
      const message = [
        say(`يحفظ Git نسخ هذا المشروع من الآن. الملفات التي حفظها: ${count}.`, `Git is set up for this project. Files in it: ${count}.`),
        out,
        say(
          "الملفات المؤقتة وما يستطيع المشروع أن يُنشئه من جديد ليست منها. يمكن لكل وكيل الآن أن يعمل في نسخته الخاصة.",
          "Temporary files and what the project can make again by itself are not part of it. Each agent can now work in a copy of its own.",
        ),
      ]
        .filter(Boolean)
        .join(" ");
      log("git_repository_created", message);
      await saveAndReport(room, db, projectId, "owner_manual");
      return { ok: true, message };
    } catch (err) {
      const problem = err instanceof SafetyStop ? err.problem : "failed";
      room.log.warn(`No repository for ${projectId}: ${problem}: ${redactSensitiveText(String(err)).slice(0, 300)}`);
      const why =
        problem === "too_large"
          ? safetyProblemText(problem, ar)
          : problemOr(problem, ar, say("توقّف الإعداد قبل أن يكتمل.", "The setup stopped before it was finished."));
      const message = `${why} ${say("لم يبدأ Git حفظ نسخ المشروع.", "Git was not set up for this project.")}`;
      log("git_repository_not_created", message);
      publishSnapshot(room, db);
      return { ok: false, message };
    }
  });
}

/** For a project that the owner has deleted for good. */
export const removePrivateSafetyCopies = (db: ExecutiveCenterDb, projectId: string): Promise<void> =>
  inOrder(projectId, async () => {
    await largeCopies.get(projectId);
    await fsp.rm(privateStorePath(db, projectId), { recursive: true, force: true, maxRetries: 3 });
  });
