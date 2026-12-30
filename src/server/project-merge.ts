import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ProjectProfile, TaskItem } from "../shared/model";
import { isolated } from "../shared/isolated";
import { sayInBoardLanguage, type Say } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { isSafeAbsoluteLocalPath, isSensitiveLocalFile } from "./evidence-media";
import { runImportCommand } from "./github-import";
import { HEAVY_CACHE_DIRS } from "./heavy-cache-dirs";
import { hydrateTaskEnvironmentFromThread } from "./merge-train";
import {
  notifyDynamicPlanSync,
  pauseHiddenProject,
  publishSnapshot,
  stopProjectAgents,
} from "./orchestrator";
import { syncProjectMemory } from "./project-memory";
import { redactError } from "./redaction";
import { removePrivateSafetyCopies } from "./safety-copies";

export const ALWAYS_EXCLUDED_DIRS = new Set([".git"]);

export { HEAVY_CACHE_DIRS };

export type MergeFileMode = "subfolder" | "root";
export type MergeAfterSourceAction = "hide" | "delete" | "keep";

export type MergePreviewSourceSummary = {
  projectId: string;
  name: string;
  sourcePath: string | null;
  destinationPath: string | null;
  threadCount: number;
  archivedThreadCount: number;
  activeThreadCount: number;
  /** False when Cloudroom did not return every chat, so the counts are a minimum. */
  chatListComplete: boolean;
  /** False when chats or changes would be lost with the source. A merge then hides it instead. */
  canBeDeleted: boolean;
  opsGmThreadCount: number;
  fileCount: number;
  totalBytes: number;
  conflictCount: number;
  milestoneCount: number;
  taskCount: number;
  referenceCount: number;
  decisionCount: number;
};

export type MergePreviewResult = {
  targetProjectId: string;
  targetName: string;
  targetPath: string | null;
  fileMode: MergeFileMode;
  subfolderPrefix: string;
  excludeHeavyDirs: boolean;
  sources: MergePreviewSourceSummary[];
  totals: {
    threads: number;
    archivedThreads: number;
    activeThreads: number;
    files: number;
    totalBytes: number;
    conflicts: number;
    milestones: number;
    tasks: number;
    references: number;
    decisions: number;
  };
  warnings: string[];
};

export type MergeSourceOutcome = {
  projectId: string;
  name: string;
  outcome: "hidden" | "deleted" | "kept";
  /** Chats that are still in the source; null when Cloudroom could not say. */
  chatsLeft: number | null;
};

export type MergeExecuteResult = {
  targetProjectId: string;
  stoppedAgents: number;
  sourceOutcomes: MergeSourceOutcome[];
  movedThreads: number;
  archivedOpsThreads: number;
  copiedFiles: number;
  copiedBytes: number;
  renamedConflicts: string[];
  movedMilestones: number;
  movedTasks: number;
  movedDecisions: number;
  movedEscalations: number;
  movedReferences: number;
  movedSeats: number;
  mergedOverrides: number;
  destinationDirs: Array<{ sourceProjectId: string; sourceName: string; destDir: string }>;
  warnings: string[];
};

function sanitizeSlug(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return s || "project";
}

function shouldSkipDir(name: string, excludeHeavyDirs: boolean): boolean {
  if (ALWAYS_EXCLUDED_DIRS.has(name)) return true;
  if (excludeHeavyDirs && HEAVY_CACHE_DIRS.has(name)) return true;
  return false;
}

function isSameOrNestedPath(parent: string, child: string): boolean {
  let p = path.resolve(parent);
  let c = path.resolve(child);
  try {
    if (fs.existsSync(p)) p = fs.realpathSync(p);
  } catch {
    // Keep resolved path
  }
  try {
    if (fs.existsSync(c)) c = fs.realpathSync(c);
  } catch {
    // Keep resolved path
  }
  const pLow = p.toLowerCase();
  const cLow = c.toLowerCase();
  if (pLow === cLow) return true;
  const rel = path.relative(pLow, cLow);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const missingSourceNote = (say: Say) =>
  say(
    "أحد المشاريع المختارة لم يعد موجوداً، ولم يُدمج.",
    "One of the selected projects no longer exists and is not merged.",
  );

const missingTargetNote = (say: Say) =>
  say(
    "المشروع الذي تريد الدمج فيه لم يعد موجوداً. اختر مشروعاً آخر.",
    "The project to merge into no longer exists. Choose another one.",
  );

const noSourceNote = (say: Say) =>
  say("اختر مشروعاً آخر واحداً على الأقل لدمجه.", "Choose at least one other project to merge.");

const unusableFolderNote = (say: Say, sourceName: string, targetName: string) =>
  say(
    `لا تُنسخ ملفات «${sourceName}» لأن مسار مجلده أو مجلد «${targetName}» غير صالح للنسخ.`,
    `The files of "${sourceName}" are not copied because its folder or the folder of "${targetName}" is not a usable local path.`,
  );

const sharedFolderNote = (say: Say, sourceName: string, targetName: string) =>
  say(
    `مجلد «${sourceName}» هو مجلد «${targetName}» نفسه أو أحدهما داخل الآخر، لذلك لا تُنسخ الملفات. تُدمج المحادثات وبيانات اللوحة فقط.`,
    `"${sourceName}" and "${targetName}" use the same folder, or one is inside the other, so no files are copied. Only chats and board data are merged.`,
  );

const MAX_NAMED_FILES = 20;

/** What the owner should know about the files that a copy leaves behind on purpose. */
function describeSkippedFiles(say: Say, sourceName: string, scanned: ScannedFolder): string[] {
  const notes: string[] = [];
  if (scanned.leftOut.length > 0) {
    // Isolated, so that ".env" keeps its dot in front inside an Arabic sentence.
    const names = scanned.leftOut.slice(0, MAX_NAMED_FILES).map(isolated);
    const more = scanned.leftOut.length - names.length;
    notes.push(
      say(
        `تبقى هذه في مجلد «${sourceName}» ولا تُنسخ، لأنها قد تحتوي على أسرار أو لأن إعدادات Git في المشروع تستبعدها: ${names.join("، ")}${more > 0 ? ` و${more} غيرها` : ""}. انقل بنفسك ما تحتاج إليه منها.`,
        `These stay in the folder of "${sourceName}" and are not copied, because they may be sensitive/secret or the project's Git settings leave them out: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Copy what you need yourself.`,
      ),
    );
  }
  if (scanned.ignoreRulesUnread) {
    notes.push(
      say(
        `تعذرت قراءة إعدادات Git في «${sourceName}»، لذلك لا يُستبعد من النسخ إلا ما يدل اسمه على أسرار. راجع الملفات المنسوخة قبل نشرها أو مشاركتها.`,
        `The Git settings of "${sourceName}" could not be read, so only files whose names point to secrets are left out. Check the copied files before you publish or share them.`,
      ),
    );
  }
  if (scanned.files.length >= MAX_MERGE_FILES) {
    notes.push(
      say(
        `في «${sourceName}» ملفات كثيرة، لذلك يُنسخ أول 50,000 ملف فقط ويبقى الباقي في مجلده.`,
        `"${sourceName}" has too many files, so only the first 50,000 are copied. The rest stay in its folder.`,
      ),
    );
  }
  return notes;
}

const MAX_MERGE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_MERGE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_MERGE_FILES = 50_000;

type ScannedFolder = {
  files: Array<{ absPath: string; relPath: string; size: number }>;
  /** Not copied on purpose: what may hold secrets, then what Git ignores. Folders end with a slash. */
  leftOut: string[];
  /** A repository did not say what it ignores, so only the names were checked. */
  ignoreRulesUnread: boolean;
};

/** What Git ignores below `dir`: files, and whole folders with a slash at the end. Null when Git could not say. */
async function listGitIgnored(dir: string): Promise<string[] | null> {
  const options = ["--others", "--ignored", "--exclude-standard", "--directory", "-z"];
  const listed = await runImportCommand("git", ["-c", "core.fsmonitor=false", "ls-files", ...options], {
    cwd: dir,
  }).catch(() => null);
  if (!listed) return null;
  const found = listed.stdout.split("\0").filter(Boolean);
  // A folder that holds nothing else is listed in front of its ignored files. Those say more.
  return found.filter((p, i) => !(p.endsWith("/") && found[i + 1]?.startsWith(p)));
}

/** Thousands of files take minutes on a slow disk. Meanwhile everybody else on the server must get a turn. */
function takeTurns(): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < 50) return;
    await nextTurn();
    since = performance.now();
  };
}

async function walkDirectoryFiles(
  rootDir: string,
  excludeHeavyDirs: boolean,
  maxFiles = MAX_MERGE_FILES,
): Promise<ScannedFolder> {
  const results: ScannedFolder["files"] = [];
  const secret: string[] = [];
  const ignored: string[] = [];
  const gitIgnores = new Set<string>();
  let ignoreRulesUnread = false;
  const nameOf = (fullPath: string) => path.relative(rootDir, fullPath).replaceAll("\\", "/");
  // Every repository ignores the heavy folders. Where one is copied, the owner asked for its content.
  const isIgnored = (name: string) =>
    gitIgnores.has(name) && !name.split("/").some((part) => HEAVY_CACHE_DIRS.has(part));
  const stack: string[] = fs.existsSync(rootDir) ? [rootDir] : [];
  const giveWay = takeTurns();

  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    // The source can also be a part of a repository, or hold several of them.
    const isRepository = entries.some((entry) => entry.name === ".git");
    if (isRepository || current === rootDir) {
      const listed = await listGitIgnored(current);
      if (!listed && isRepository) ignoreRulesUnread = true;
      const prefix = current === rootDir ? "" : `${nameOf(current)}/`;
      for (const name of listed ?? []) gitIgnores.add(prefix + name);
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      await giveWay();
      // In a linked worktree and in a submodule `.git` is a file: a copy of it would work in the source's repository.
      if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const name = nameOf(fullPath);
      if (stat.isDirectory()) {
        if (shouldSkipDir(entry.name, excludeHeavyDirs)) continue;
        // In a folder such as ".aws" every file counts as secret, whatever its name.
        if (isSensitiveLocalFile(path.join(fullPath, "file"))) secret.push(`${name}/`);
        else if (isIgnored(`${name}/`)) ignored.push(`${name}/`);
        else stack.push(fullPath);
      } else if (stat.isFile()) {
        if (isSensitiveLocalFile(fullPath)) secret.push(name);
        else if (isIgnored(name)) ignored.push(name);
        else results.push({ absPath: fullPath, relPath: path.relative(rootDir, fullPath), size: stat.size });
      }
    }
  }
  return { files: results, leftOut: [...secret.sort(), ...ignored.sort()], ignoreRulesUnread };
}

function chooseUniqueSubdir(baseRoot: string, slug: string): string {
  let candidate = path.join(baseRoot, slug);
  let idx = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(baseRoot, `${slug}-${idx}`);
    idx += 1;
  }
  return candidate;
}

function chooseNonConflictingFile(destPath: string, sourceSlug: string): { path: string; renamed: boolean } {
  if (!fs.existsSync(destPath)) {
    return { path: destPath, renamed: false };
  }
  const dir = path.dirname(destPath);
  const ext = path.extname(destPath);
  const stem = path.basename(destPath, ext);
  let candidate = path.join(dir, `${stem}.from-${sourceSlug}${ext}`);
  let idx = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}.from-${sourceSlug}-${idx}${ext}`);
    idx += 1;
  }
  return { path: candidate, renamed: true };
}

type ListedThreadInfo = {
  id: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  status?: string;
};

const THREAD_PAGE_SIZE = 200;

/**
 * Every chat of a project, page by page. `complete` is false when Cloudroom failed to answer,
 * so that a partial list is never taken for the whole one.
 */
async function listAllProjectThreads(
  room: RoomPluginApi,
  projectId: string,
): Promise<{ threads: ListedThreadInfo[]; complete: boolean }> {
  const byId = new Map<string, ListedThreadInfo>();
  let complete = true;
  for (const archived of [false, true]) {
    const seen = new Set<string>();
    let offset = 0;
    for (;;) {
      let items: ListedThreadInfo[];
      try {
        const res: unknown = await room.sdk.threads.list({
          projectId,
          includeHidden: true,
          archived,
          limit: THREAD_PAGE_SIZE,
          offset,
        });
        items = Array.isArray(res)
          ? res
          : ((res as { items?: ListedThreadInfo[] })?.items ??
            (res as { threads?: ListedThreadInfo[] })?.threads ??
            []);
      } catch (err) {
        room.log.warn(`Could not list the chats of project ${projectId}: ${redactError(err)}`);
        complete = false;
        break;
      }
      const fresh = items.filter((t) => t?.id && !seen.has(t.id));
      if (fresh.length === 0) {
        // A full page that only repeats: the host ignores `offset`, so there may be more.
        if (items.length >= THREAD_PAGE_SIZE) complete = false;
        break;
      }
      for (const t of fresh) {
        seen.add(t.id);
        if (t.deletedAt == null) byId.set(t.id, t);
      }
      offset += items.length;
    }
  }
  return { threads: [...byId.values()], complete };
}

/**
 * Moves the chats of `source`, including ones that appear meanwhile, and returns the ids
 * Cloudroom confirmed. Cloudroom refuses to move an archived chat, so those stay in the source.
 * The hidden GM chat, which is moved only on request, comes last: archiving it also archives the
 * chats it started, and those could not be moved any more.
 */
async function moveProjectThreads(
  room: RoomPluginApi,
  source: ProjectProfile,
  targetProjectId: string,
  moveOpsThread: boolean,
): Promise<{ movedIds: Set<string>; archivedOps: boolean }> {
  const movedIds = new Set<string>();
  const tried = new Set<string>();
  let archivedOps = false;
  const isOps = (t: ListedThreadInfo) => t.id === source.projectGmOpsThreadId;
  for (;;) {
    const { threads } = await listAllProjectThreads(room, source.projectId);
    const untried = threads
      .filter((t) => !tried.has(t.id))
      .sort((a, b) => Number(isOps(a)) - Number(isOps(b)));
    if (untried.length === 0) return { movedIds, archivedOps };
    for (const thread of untried) {
      const { id } = thread;
      tried.add(id);
      if (thread.archivedAt != null) continue;
      const isOpsChat = isOps(thread);
      try {
        if (!isOpsChat || moveOpsThread) {
          const res = await room.sdk.threads.move({ threadId: id, projectId: targetProjectId });
          // A chat that still runs: Cloudroom moves it when its turn ends.
          if (res?.moved === false) continue;
          movedIds.add(id);
        }
        if (isOpsChat) {
          await room.sdk.threads.archive({ threadId: id });
          archivedOps = true;
        }
      } catch (err) {
        room.log.warn(`Could not move chat ${id} out of ${source.projectId}: ${redactError(err)}`);
      }
    }
  }
}

/** True while changes of a task exist only in a workspace of the project it belongs to. */
function hasUnmergedChanges(task: TaskItem): boolean {
  return task.stage === "done"
    ? !["none", "merged", "no_changes"].includes(task.mergeStatus ?? "none")
    : Boolean(task.environmentId || task.branchName);
}

export async function previewMergeProjects(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    sourceProjectIds: string[];
    targetProjectId: string;
    fileMode?: MergeFileMode;
    subfolderPrefix?: string;
    excludeHeavyDirs?: boolean;
  },
): Promise<MergePreviewResult> {
  const target = db.getProject(input.targetProjectId);
  if (!target) {
    throw new Error(missingTargetNote(sayInBoardLanguage(db)));
  }
  const sourceIds = [...new Set(input.sourceProjectIds)].filter(
    (id) => id && id !== input.targetProjectId,
  );
  if (sourceIds.length === 0) {
    throw new Error(noSourceNote(sayInBoardLanguage(db)));
  }

  const fileMode: MergeFileMode = input.fileMode ?? "subfolder";
  const subfolderPrefix = sanitizeSlug(input.subfolderPrefix?.trim() || "merged");
  const excludeHeavyDirs = input.excludeHeavyDirs !== false;
  const snap = db.getSnapshot();
  const say = sayInBoardLanguage(db);
  const warnings: string[] = [];
  const sources: MergePreviewSourceSummary[] = [];

  for (const sid of sourceIds) {
    const src = db.getProject(sid);
    if (!src) {
      warnings.push(missingSourceNote(say));
      continue;
    }
    const slug = sanitizeSlug(src.name);
    const { threads, complete: chatListComplete } = await listAllProjectThreads(room, sid);
    const opsGmThreadCount = src.projectGmOpsThreadId
      ? threads.filter((t) => t.id === src.projectGmOpsThreadId).length
      : 0;
    const archivedThreadCount = threads.filter((t) => t.archivedAt != null).length;
    const movableThreads = threads.filter(
      (t) => t.archivedAt == null && t.id !== src.projectGmOpsThreadId,
    );
    const activeThreadCount = movableThreads.filter(
      (t) => t.status === "active" || t.status === "starting",
    ).length;

    if (!chatListComplete) {
      warnings.push(
        say(
          `تعذر الحصول على القائمة الكاملة لمحادثات «${src.name}». لن يُحذف المشروع ما لم يتأكد نقل كل محادثاته.`,
          `Could not get the full list of chats of "${src.name}". The project will not be deleted unless every chat is confirmed as moved.`,
        ),
      );
    }
    if (archivedThreadCount > 0) {
      warnings.push(
        say(
          `في «${src.name}» محادثات مؤرشفة (العدد: ${archivedThreadCount}). لا ينقل Cloudroom المحادثات المؤرشفة، لذلك تبقى في «${src.name}» ولن يحذفه هذا الدمج. لنقلها معه، أعدها من الأرشيف في Cloudroom أولاً.`,
          `"${src.name}" has ${count(archivedThreadCount, "archived chat")}. Cloudroom does not move archived chats. They stay in "${src.name}", so this merge cannot delete it. To take them along, restore them in Cloudroom first.`,
        ),
      );
    }
    if (activeThreadCount > 0) {
      warnings.push(
        say(
          `محادثات تعمل الآن في «${src.name}» (العدد: ${activeThreadCount}). يوقف الدمج وكلاء المشروع أولاً، ثم تبدأ مهامهم من جديد في «${target.name}».`,
          `${count(activeThreadCount, "chat")} of "${src.name}" ${activeThreadCount === 1 ? "is" : "are"} running now. The merge stops the project's agents first, and their tasks start again in "${target.name}".`,
        ),
      );
    }
    const unmerged = snap.tasks.filter((t) => t.projectId === sid && hasUnmergedChanges(t)).length;
    if (unmerged > 0) {
      warnings.push(
        say(
          `مهام في «${src.name}» لها تعديلات لم تصل إلى مجلده بعد (العدد: ${unmerged}). الأفضل إنهاؤها قبل الدمج. إن دمجت الآن فلن يُحذف «${src.name}» حتى لا تضيع هذه التعديلات.`,
          `${count(unmerged, "task")} of "${src.name}" ${unmerged === 1 ? "has" : "have"} changes that are not in its folder yet. Finish them before merging if you can. If you merge now, "${src.name}" is not deleted, so that these changes are not lost.`,
        ),
      );
    }

    let fileCount = 0;
    let totalBytes = 0;
    let conflictCount = 0;
    let destinationPath: string | null = null;

    if (src.sourcePath && target.sourcePath) {
      if (!isSafeAbsoluteLocalPath(src.sourcePath) || !isSafeAbsoluteLocalPath(target.sourcePath)) {
        warnings.push(unusableFolderNote(say, src.name, target.name));
      } else if (
        isSameOrNestedPath(src.sourcePath, target.sourcePath) ||
        isSameOrNestedPath(target.sourcePath, src.sourcePath)
      ) {
        warnings.push(sharedFolderNote(say, src.name, target.name));
      } else if (fs.existsSync(src.sourcePath)) {
        const scanned = await walkDirectoryFiles(src.sourcePath, excludeHeavyDirs);
        const files = scanned.files;
        warnings.push(...describeSkippedFiles(say, src.name, scanned));
        fileCount = files.length;
        totalBytes = files.reduce((acc, f) => acc + f.size, 0);
        if (fileMode === "subfolder") {
          destinationPath = path.join(target.sourcePath, subfolderPrefix, slug);
        } else {
          destinationPath = target.sourcePath;
          conflictCount = files.filter((f) =>
            fs.existsSync(path.join(target.sourcePath!, f.relPath)),
          ).length;
          if (conflictCount > 0) {
            warnings.push(
              say(
                `ملفات في «${src.name}» لها أسماء موجودة في مجلد «${target.name}» (العدد: ${conflictCount}). تُحفظ بأسماء جديدة ولا يُستبدل أي ملف.`,
                `${count(conflictCount, "file")} of "${src.name}" ${conflictCount === 1 ? "has a name" : "have names"} already used in the folder of "${target.name}". They are saved under new names and nothing is overwritten.`,
              ),
            );
          }
        }
      }
    } else if (src.sourcePath && !target.sourcePath) {
      warnings.push(
        say(
          `ليس للمشروع «${target.name}» مجلد على الكمبيوتر، لذلك تبقى ملفات «${src.name}» في مكانها.`,
          `"${target.name}" has no folder on your computer, so the files of "${src.name}" stay where they are.`,
        ),
      );
    }

    sources.push({
      projectId: src.projectId,
      name: src.name,
      sourcePath: src.sourcePath,
      destinationPath,
      threadCount: movableThreads.length,
      archivedThreadCount,
      activeThreadCount,
      chatListComplete,
      canBeDeleted: archivedThreadCount === 0 && unmerged === 0,
      opsGmThreadCount,
      fileCount,
      totalBytes,
      conflictCount,
      milestoneCount: snap.milestones.filter((m) => m.projectId === sid).length,
      taskCount: snap.tasks.filter((t) => t.projectId === sid).length,
      referenceCount: snap.projectReferenceImages.filter((r) => r.projectId === sid).length,
      decisionCount: snap.decisions.filter((d) => d.projectId === sid).length,
    });
  }

  return {
    targetProjectId: target.projectId,
    targetName: target.name,
    targetPath: target.sourcePath,
    fileMode,
    subfolderPrefix,
    excludeHeavyDirs,
    sources,
    totals: {
      threads: sources.reduce((a, s) => a + s.threadCount, 0),
      archivedThreads: sources.reduce((a, s) => a + s.archivedThreadCount, 0),
      activeThreads: sources.reduce((a, s) => a + s.activeThreadCount, 0),
      files: sources.reduce((a, s) => a + s.fileCount, 0),
      totalBytes: sources.reduce((a, s) => a + s.totalBytes, 0),
      conflicts: sources.reduce((a, s) => a + s.conflictCount, 0),
      milestones: sources.reduce((a, s) => a + s.milestoneCount, 0),
      tasks: sources.reduce((a, s) => a + s.taskCount, 0),
      references: sources.reduce((a, s) => a + s.referenceCount, 0),
      decisions: sources.reduce((a, s) => a + s.decisionCount, 0),
    },
    warnings,
  };
}

/**
 * A task that moved with unfinished changes cannot go on in the source's workspace, which belongs
 * to another repository. It starts over in the target, and its next worker is told where to look.
 * A task in review keeps its workspace until that ends.
 */
function startOverInTarget(
  db: ExecutiveCenterDb,
  say: Say,
  task: TaskItem,
  source: ProjectProfile,
): boolean {
  if (task.stage === "done" || task.stage === "review") return false;
  const folder = source.sourcePath ?? source.name;
  const branch = task.branchName;
  db.appendTaskHandoffNote(
    task.id,
    say(
      `انتقلت هذه المهمة من مشروع «${source.name}». ما أُنجز منها قبل الدمج موجود في مجلده ${folder}${branch ? `، واسمه في Git ${branch}` : ""}. ابدأ هنا من الخطوة الأولى واستفد منه.`,
      `This task came from the project "${source.name}". What was done before the merge is in its folder ${folder}${branch ? `, under the name ${branch} in Git` : ""}. Start here from the first step and reuse it.`,
    ),
  );
  db.updateTask(
    task.id,
    {
      // An agent that could not be stopped stays in the old project; here the task waits for a new one.
      ...(task.stage === "doing" ? { stage: "backlog" as const } : {}),
      environmentId: null,
      branchName: null,
      activeThreadId: null,
      currentStepIndex: 0,
    },
    "owner",
  );
  return true;
}

/** Copies the files of one source into the target. Never deletes or overwrites a file. */
async function copySourceFiles(
  room: RoomPluginApi,
  say: Say,
  src: ProjectProfile,
  target: ProjectProfile,
  opts: {
    fileMode: MergeFileMode;
    subfolderPrefix: string;
    excludeHeavyDirs: boolean;
    bytesLeft: number;
  },
): Promise<{
  copiedFiles: number;
  copiedBytes: number;
  renamed: string[];
  destDir: string | null;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const renamed: string[] = [];
  let copiedFiles = 0;
  let copiedBytes = 0;
  const nothing = { copiedFiles, copiedBytes, renamed, destDir: null, warnings };
  if (!src.sourcePath || !target.sourcePath) return nothing;
  if (!isSafeAbsoluteLocalPath(src.sourcePath) || !isSafeAbsoluteLocalPath(target.sourcePath)) {
    warnings.push(unusableFolderNote(say, src.name, target.name));
    return nothing;
  }
  if (
    isSameOrNestedPath(src.sourcePath, target.sourcePath) ||
    isSameOrNestedPath(target.sourcePath, src.sourcePath)
  ) {
    warnings.push(sharedFolderNote(say, src.name, target.name));
    return nothing;
  }
  if (!fs.existsSync(src.sourcePath)) {
    warnings.push(
      say(
        `لم يُعثر على مجلد «${src.name}» على الكمبيوتر، لذلك لم تُنسخ ملفاته.`,
        `The folder of "${src.name}" was not found on your computer, so its files were not copied.`,
      ),
    );
    return nothing;
  }

  const slug = sanitizeSlug(src.name);
  const scanned = await walkDirectoryFiles(src.sourcePath, opts.excludeHeavyDirs);
  warnings.push(...describeSkippedFiles(say, src.name, scanned));
  const destDir =
    opts.fileMode === "subfolder"
      ? chooseUniqueSubdir(path.join(target.sourcePath, opts.subfolderPrefix), slug)
      : target.sourcePath;
  fs.mkdirSync(destDir, { recursive: true });

  const tooLarge: string[] = [];
  const failed: string[] = [];
  let firstError: unknown = null;
  const giveWay = takeTurns();
  for (const [index, f] of scanned.files.entries()) {
    await giveWay();
    if (f.size > MAX_MERGE_FILE_BYTES) {
      tooLarge.push(f.relPath);
      continue;
    }
    if (copiedBytes + f.size > opts.bytesLeft) {
      const rest = scanned.files.length - index;
      warnings.push(
        say(
          `توقف النسخ عند حد 2 GB. ملفات من «${src.name}» لم تُنسخ وبقيت في مجلده: ${rest}.`,
          `Copying stopped at the 2 GB limit. ${count(rest, "file")} of "${src.name}" ${rest === 1 ? "was" : "were"} not copied and stay in its folder.`,
        ),
      );
      break;
    }
    try {
      const rawDest = path.join(destDir, f.relPath);
      const destParent = path.dirname(rawDest);
      fs.mkdirSync(destParent, { recursive: true });
      if (!isSameOrNestedPath(fs.realpathSync(destDir), fs.realpathSync(destParent))) {
        throw new Error("A link leads outside the target folder.");
      }
      const resolved =
        opts.fileMode === "root"
          ? chooseNonConflictingFile(rawDest, slug)
          : { path: rawDest, renamed: false };
      if (fs.existsSync(resolved.path) && fs.lstatSync(resolved.path).isSymbolicLink()) {
        throw new Error("The destination is a link.");
      }
      fs.copyFileSync(f.absPath, resolved.path);
      copiedFiles += 1;
      copiedBytes += f.size;
      if (resolved.renamed) renamed.push(path.relative(target.sourcePath, resolved.path));
    } catch (err) {
      firstError ??= err;
      failed.push(f.relPath);
    }
  }
  const listed = (files: string[]) =>
    files.slice(0, 5).join(say("، ", ", ")) + (files.length > 5 ? say(" وغيرها", " and others") : "");
  if (tooLarge.length > 0) {
    warnings.push(
      say(
        `ملفات من «${src.name}» أكبر من 100 MB لم تُنسخ وبقيت في مجلده (العدد: ${tooLarge.length}): ${listed(tooLarge)}.`,
        `${count(tooLarge.length, "file")} of "${src.name}" larger than 100 MB ${tooLarge.length === 1 ? "was" : "were"} not copied and stay in its folder: ${listed(tooLarge)}.`,
      ),
    );
  }
  if (failed.length > 0) {
    room.log.warn(
      `Could not copy ${failed.length} file(s) of ${src.projectId}, first error: ${redactError(firstError)}`,
    );
    warnings.push(
      say(
        `تعذر نسخ ملفات من «${src.name}» وبقيت في مجلده (العدد: ${failed.length}): ${listed(failed)}.`,
        `${count(failed.length, "file")} of "${src.name}" could not be copied and stay in its folder: ${listed(failed)}.`,
      ),
    );
  }
  return { copiedFiles, copiedBytes, renamed, destDir, warnings };
}

export async function executeMergeProjects(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    sourceProjectIds: string[];
    targetProjectId: string;
    fileMode?: MergeFileMode;
    subfolderPrefix?: string;
    excludeHeavyDirs?: boolean;
    mergeGoals?: boolean;
    afterMergeSourceAction?: MergeAfterSourceAction;
    /** For "delete": the name of each source project as the owner typed it, by project id. */
    confirmSourceNames?: Record<string, string>;
  },
): Promise<MergeExecuteResult> {
  const target = db.getProject(input.targetProjectId);
  if (!target) {
    throw new Error(missingTargetNote(sayInBoardLanguage(db)));
  }
  const sourceIds = [...new Set(input.sourceProjectIds)].filter(
    (id) => id && id !== input.targetProjectId,
  );
  if (sourceIds.length === 0) {
    throw new Error(noSourceNote(sayInBoardLanguage(db)));
  }

  const fileMode: MergeFileMode = input.fileMode ?? "subfolder";
  const subfolderPrefix = sanitizeSlug(input.subfolderPrefix?.trim() || "merged");
  const excludeHeavyDirs = input.excludeHeavyDirs !== false;
  const mergeGoals = input.mergeGoals !== false;
  const afterAction: MergeAfterSourceAction = input.afterMergeSourceAction ?? "hide";
  const say = sayInBoardLanguage(db);
  const warnings: string[] = [];
  const sources = sourceIds
    .map((id) => db.getProject(id))
    .filter((p): p is ProjectProfile => p !== null);
  if (sources.length === 0) throw new Error(missingSourceNote(say));
  if (sources.length < sourceIds.length) warnings.push(missingSourceNote(say));
  const isConfirmed = (src: ProjectProfile) =>
    (input.confirmSourceNames?.[src.projectId] ?? "").trim() === src.name.trim();
  if (afterAction === "delete") {
    const { tasks } = db.getSnapshot();
    for (const src of sources) {
      if (isConfirmed(src)) continue;
      // One that keeps unfinished changes or archived chats is only hidden: no deletion to confirm.
      if (tasks.some((t) => t.projectId === src.projectId && hasUnmergedChanges(t))) continue;
      const { threads } = await listAllProjectThreads(room, src.projectId);
      if (threads.some((t) => t.archivedAt != null)) continue;
      throw new Error(
        say(
          `اكتب اسم «${src.name}» كما هو لتأكيد حذفه بعد الدمج.`,
          `Type the name "${src.name}" exactly to confirm that it is deleted after the merge.`,
        ),
      );
    }
  }

  let copiedFiles = 0;
  let copiedBytes = 0;
  let movedThreads = 0;
  let archivedOpsThreads = 0;
  let stoppedAgents = 0;
  const renamedConflicts: string[] = [];
  const destinationDirs: Array<{ sourceProjectId: string; sourceName: string; destDir: string }> = [];

  // A source that the owner had already paused stays paused whatever happens below.
  const runningSources = sources.filter((p) => !p.pausedByOwner);
  const resumeSources = () => {
    for (const { projectId } of runningSources) {
      db.updateProjectProfile({ projectId, pausedByOwner: false });
    }
  };
  let unmergedTasks: TaskItem[] = [];
  let dbRes: ReturnType<ExecutiveCenterDb["mergeProjects"]>;
  try {
    // An agent must not keep working in the source while its task moves to the target.
    for (const src of sources) stoppedAgents += await pauseHiddenProject(room, db, src.projectId);

    // A. Copy files safely (never deletes source directories, never overwrites target files)
    for (const src of sources) {
      const copy = await copySourceFiles(room, say, src, target, {
        fileMode,
        subfolderPrefix,
        excludeHeavyDirs,
        bytesLeft: MAX_MERGE_TOTAL_BYTES - copiedBytes,
      });
      copiedFiles += copy.copiedFiles;
      copiedBytes += copy.copiedBytes;
      renamedConflicts.push(...copy.renamed);
      warnings.push(...copy.warnings);
      if (copy.destDir) {
        destinationDirs.push({
          sourceProjectId: src.projectId,
          sourceName: src.name,
          destDir: copy.destDir,
        });
      }
    }

    // B. Move Cloudroom threads (chats) into target project, archive duplicate hidden ops GMs
    for (const src of sources) {
      const { movedIds, archivedOps } = await moveProjectThreads(
        room,
        src,
        target.projectId,
        afterAction === "delete",
      );
      // Otherwise a later stop or message for the source would reach a chat of the target.
      if (src.gmThreadId && movedIds.has(src.gmThreadId)) {
        db.updateProjectProfile({ projectId: src.projectId, gmThreadId: null });
      }
      if (src.projectGmOpsThreadId) movedIds.delete(src.projectGmOpsThreadId);
      movedThreads += movedIds.size;
      if (archivedOps) archivedOpsThreads += 1;
    }

    // C. Atomically merge Executive Center SQLite data
    const sourceIdSet = new Set(sources.map((p) => p.projectId));
    const sourceTasks = () => db.getSnapshot().tasks.filter((t) => sourceIdSet.has(t.projectId));
    for (const src of sources) stoppedAgents += await stopProjectAgents(room, db, src.projectId);
    for (const task of sourceTasks()) {
      if (task.stage !== "done" && !task.environmentId) {
        await hydrateTaskEnvironmentFromThread(room, db, task.id).catch(() => undefined);
      }
    }
    unmergedTasks = sourceTasks().filter(hasUnmergedChanges);
    dbRes = db.mergeProjects({
      sourceProjectIds: [...sourceIdSet],
      targetProjectId: target.projectId,
      mergeGoals,
      hideSources: afterAction !== "keep",
    });
  } catch (err) {
    resumeSources();
    publishSnapshot(room, db);
    room.log.error(`Merge into ${target.projectId} failed: ${redactError(err)}`);
    throw new Error(
      say(
        `توقف الدمج قبل أن يكتمل. لم يُحذف أي مشروع ولم يُخفَ، وقد تكون بعض الملفات أو المحادثات انتقلت إلى «${target.name}». أعد الدمج لإكماله.`,
        `The merge stopped before it finished. No project was deleted or hidden, but some files or chats may already be in "${target.name}". Merge again to finish it.`,
      ),
    );
  }
  // Before anything is awaited: the target's queue may start these tasks at any moment.
  const restartedTasks = unmergedTasks.filter((t) =>
    startOverInTarget(db, say, t, sources.find((p) => p.projectId === t.projectId)!),
  );
  if (afterAction === "keep") resumeSources();

  // D. Hide, delete or keep each source. Deleting takes every chat in the project with it, so it
  // happens only when Cloudroom confirms that nothing is left.
  const sourceOutcomes: MergeSourceOutcome[] = [];
  for (const src of sources) {
    const unmerged = unmergedTasks.filter((t) => t.projectId === src.projectId).length;
    const restarted = restartedTasks.filter((t) => t.projectId === src.projectId).length;
    if (restarted > 0) {
      warnings.push(
        say(
          `مهام غير مكتملة من «${src.name}» تبدأ من جديد في «${target.name}» (العدد: ${restarted}). تعديلاتها السابقة باقية في مجلدات عمل «${src.name}».`,
          `${count(restarted, "unfinished task")} of "${src.name}" ${restarted === 1 ? "starts" : "start"} again in "${target.name}". The earlier changes are still in the workspace of "${src.name}".`,
        ),
      );
    }

    const { threads, complete } = await listAllProjectThreads(room, src.projectId);
    const chatsLeft = threads.filter(
      (t) => afterAction === "delete" || t.id !== src.projectGmOpsThreadId,
    );
    const left = chatsLeft.length;
    const archivedLeft = chatsLeft.filter((t) => t.archivedAt != null).length;
    const notMoved = left - archivedLeft;
    const chatsNote = !complete
      ? say(
          `تعذر التأكد من نقل كل محادثات «${src.name}»`,
          `Could not confirm that every chat of "${src.name}" was moved`,
        )
      : [
          notMoved > 0 &&
            say(
              `بقيت في «${src.name}» محادثات لم تُنقل (العدد: ${notMoved})`,
              `${count(notMoved, "chat")} of "${src.name}" ${notMoved === 1 ? "was" : "were"} not moved`,
            ),
          archivedLeft > 0 &&
            say(
              `تبقى في «${src.name}» محادثات مؤرشفة (العدد: ${archivedLeft}) لأن Cloudroom لا ينقل المحادثات المؤرشفة`,
              `${count(archivedLeft, "archived chat")} ${archivedLeft === 1 ? "stays" : "stay"} in "${src.name}" because Cloudroom does not move archived chats`,
            ),
        ]
          .filter(Boolean)
          .join(say("، و", ", and "));

    let outcome: MergeSourceOutcome["outcome"] = afterAction === "keep" ? "kept" : "hidden";
    if (afterAction === "delete") {
      let obstacle =
        chatsNote ||
        (unmerged > 0
          ? say(
              `مهام من «${src.name}» لها تعديلات غير مكتملة في مجلدات عمله (العدد: ${unmerged})`,
              `${count(unmerged, "task")} of "${src.name}" ${unmerged === 1 ? "has" : "have"} unfinished changes in its workspace`,
            )
          : isConfirmed(src)
            ? null
            : say(`لم يُكتب اسم «${src.name}» لتأكيد حذفه`, `The name "${src.name}" was not typed to confirm`));
      if (!obstacle) {
        try {
          await room.sdk.projects.delete({ projectId: src.projectId });
          outcome = "deleted";
        } catch (err) {
          room.log.warn(`Could not delete merged project ${src.projectId}: ${redactError(err)}`);
          obstacle = say(
            `لم يؤكد Cloudroom حذف «${src.name}»`,
            `Cloudroom did not confirm that "${src.name}" was deleted`,
          );
        }
      }
      if (obstacle) {
        warnings.push(
          say(
            `${obstacle}، لذلك أُخفي بدلاً من حذفه.`,
            `${obstacle}, so it was hidden instead of deleted.`,
          ),
        );
      }
    } else if (chatsNote) {
      warnings.push(`${chatsNote}.`);
    }

    if (outcome === "deleted") {
      db.deleteProjectCascade(src.projectId);
      await removePrivateSafetyCopies(db, src.projectId).catch((err: unknown) => {
        room.log.warn(`Safety copies of a deleted project were not removed: ${redactError(err)}`);
      });
      db.logActivity({
        projectId: null,
        taskId: null,
        actorSeatId: null,
        kind: "project_deleted",
        summary: `${db.viaLocalCall("Project permanently deleted", "حُذف المشروع نهائيًا")}: ${src.name}`,
      });
    }
    if (outcome === "hidden") {
      try {
        await room.sdk.projects.update({ projectId: src.projectId, hidden: true });
      } catch (err) {
        room.log.warn(`Could not hide merged project ${src.projectId}: ${redactError(err)}`);
        warnings.push(
          say(
            `لم يؤكد Cloudroom إخفاء «${src.name}». عمله متوقف، ويمكنك إخفاؤه من قائمته إن بقي ظاهراً.`,
            `Cloudroom did not confirm that "${src.name}" is hidden. Its work is paused, and you can hide it from its menu if it is still shown.`,
          ),
        );
      }
    }
    sourceOutcomes.push({
      projectId: src.projectId,
      name: src.name,
      outcome,
      chatsLeft: complete ? left : null,
    });
  }

  await syncProjectMemory(room, db, target.projectId, { force: true }).catch(() => undefined);
  publishSnapshot(room, db);
  void notifyDynamicPlanSync(
    room,
    db,
    target.projectId,
    `Merged ${sources.length} project(s) into ${target.name} (${movedThreads} chats, ${copiedFiles} files, ${dbRes.movedTasks} tasks).`,
  ).catch(() => undefined);

  return {
    targetProjectId: target.projectId,
    stoppedAgents,
    sourceOutcomes,
    movedThreads,
    archivedOpsThreads,
    copiedFiles,
    copiedBytes,
    renamedConflicts,
    ...dbRes,
    destinationDirs,
    warnings,
  };
}
