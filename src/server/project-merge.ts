import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { CommandCenterDb } from "./db";
import { isSafeAbsoluteLocalPath, isSensitiveLocalFile } from "./evidence-media";
import { notifyDynamicPlanSync, publishSnapshot } from "./orchestrator";
import { syncProjectMemory } from "./project-memory";

export const ALWAYS_EXCLUDED_DIRS = new Set([".git"]);

export const HEAVY_CACHE_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".gradle",
  "Pods",
  "DerivedData",
]);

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

export type MergeExecuteResult = {
  targetProjectId: string;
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

const MAX_MERGE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_MERGE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

function walkDirectoryFiles(
  rootDir: string,
  excludeHeavyDirs: boolean,
  maxFiles = 50_000,
): { files: Array<{ absPath: string; relPath: string; size: number }>; skippedSensitive: number } {
  if (!fs.existsSync(rootDir)) return { files: [], skippedSensitive: 0 };
  const results: Array<{ absPath: string; relPath: string; size: number }> = [];
  let skippedSensitive = 0;
  const stack: string[] = [rootDir];

  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(current, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (shouldSkipDir(entry.name, excludeHeavyDirs)) continue;
        stack.push(fullPath);
      } else if (stat.isFile()) {
        if (isSensitiveLocalFile(fullPath)) {
          skippedSensitive += 1;
          continue;
        }
        const relPath = path.relative(rootDir, fullPath);
        results.push({ absPath: fullPath, relPath, size: stat.size });
      }
    }
  }
  return { files: results, skippedSensitive };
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

async function listAllProjectThreads(
  room: RoomPluginApi,
  projectId: string,
): Promise<ListedThreadInfo[]> {
  if (typeof room.sdk.threads.list !== "function") return [];
  const byId = new Map<string, ListedThreadInfo>();

  for (const archived of [false, true]) {
    try {
      const res = await room.sdk.threads.list({
        projectId,
        includeHidden: true,
        archived,
        limit: 500,
      });
      const items = Array.isArray(res)
        ? res
        : (res as { items?: unknown[]; threads?: unknown[] })?.items ??
          (res as { threads?: unknown[] })?.threads ??
          [];
      for (const raw of items) {
        const t = raw as ListedThreadInfo;
        if (t?.id && t.deletedAt == null) {
          byId.set(t.id, t);
        }
      }
    } catch {
      // Continue cleanly if archived query unsupported by host mock.
    }
  }
  return [...byId.values()];
}

export async function previewMergeProjects(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
    throw new Error(`Target project not found: ${input.targetProjectId}`);
  }
  const sourceIds = [...new Set(input.sourceProjectIds)].filter(
    (id) => id && id !== input.targetProjectId,
  );
  if (sourceIds.length === 0) {
    throw new Error("Select at least one source project distinct from the target.");
  }

  const fileMode: MergeFileMode = input.fileMode ?? "subfolder";
  const subfolderPrefix = sanitizeSlug(input.subfolderPrefix?.trim() || "merged");
  const excludeHeavyDirs = input.excludeHeavyDirs !== false;
  const snap = db.getSnapshot();
  const warnings: string[] = [];
  const sources: MergePreviewSourceSummary[] = [];

  for (const sid of sourceIds) {
    const src = db.getProject(sid);
    if (!src) {
      warnings.push(`Source project missing: ${sid}`);
      continue;
    }
    const slug = sanitizeSlug(src.name);
    const threads = await listAllProjectThreads(room, sid);
    const opsGmThreadCount = src.projectGmOpsThreadId
      ? threads.filter((t) => t.id === src.projectGmOpsThreadId).length
      : 0;
    const movableThreads = threads.filter((t) => t.id !== src.projectGmOpsThreadId);
    const archivedThreadCount = movableThreads.filter((t) => t.archivedAt != null).length;
    const activeThreadCount = movableThreads.filter(
      (t) => t.status === "active" || t.status === "starting",
    ).length;

    if (activeThreadCount > 0) {
      warnings.push(
        `Project "${src.name}" has ${activeThreadCount} active running thread(s). Pause or wait before merging if possible.`,
      );
    }

    let fileCount = 0;
    let totalBytes = 0;
    let conflictCount = 0;
    let destinationPath: string | null = null;

    if (src.sourcePath && target.sourcePath) {
      if (!isSafeAbsoluteLocalPath(src.sourcePath) || !isSafeAbsoluteLocalPath(target.sourcePath)) {
        warnings.push(
          `Skipped file copy for "${src.name}" (unsafe or non-absolute source/target path).`,
        );
      } else if (
        isSameOrNestedPath(src.sourcePath, target.sourcePath) ||
        isSameOrNestedPath(target.sourcePath, src.sourcePath)
      ) {
        warnings.push(
          `Project "${src.name}" shares or nests the target folder; file copy will be skipped while chats and board data merge.`,
        );
      } else if (fs.existsSync(src.sourcePath)) {
        const scanned = walkDirectoryFiles(src.sourcePath, excludeHeavyDirs);
        const files = scanned.files;
        if (scanned.skippedSensitive > 0) {
          warnings.push(
            `Skipped ${scanned.skippedSensitive} sensitive/secret file(s) from "${src.name}" for safety.`,
          );
        }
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
              `"${src.name}" has ${conflictCount} filename conflict(s) with target root; conflicting files will be saved as *.from-${slug}.* without overwriting.`,
            );
          }
        }
      }
    } else if (src.sourcePath && !target.sourcePath) {
      warnings.push(`Target project "${target.name}" has no local directory; files from "${src.name}" will stay in place.`);
    }

    sources.push({
      projectId: src.projectId,
      name: src.name,
      sourcePath: src.sourcePath,
      destinationPath,
      threadCount: movableThreads.length,
      archivedThreadCount,
      activeThreadCount,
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

export async function executeMergeProjects(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    sourceProjectIds: string[];
    targetProjectId: string;
    fileMode?: MergeFileMode;
    subfolderPrefix?: string;
    excludeHeavyDirs?: boolean;
    mergeGoals?: boolean;
    afterMergeSourceAction?: MergeAfterSourceAction;
  },
): Promise<MergeExecuteResult> {
  const target = db.getProject(input.targetProjectId);
  if (!target) {
    throw new Error(`Target project not found: ${input.targetProjectId}`);
  }
  const sourceIds = [...new Set(input.sourceProjectIds)].filter(
    (id) => id && id !== input.targetProjectId,
  );
  if (sourceIds.length === 0) {
    throw new Error("Select at least one source project distinct from the target.");
  }

  const fileMode: MergeFileMode = input.fileMode ?? "subfolder";
  const subfolderPrefix = sanitizeSlug(input.subfolderPrefix?.trim() || "merged");
  const excludeHeavyDirs = input.excludeHeavyDirs !== false;
  const mergeGoals = input.mergeGoals !== false;
  const afterAction: MergeAfterSourceAction = input.afterMergeSourceAction ?? "hide";

  let copiedFiles = 0;
  let copiedBytes = 0;
  let movedThreads = 0;
  let archivedOpsThreads = 0;
  const renamedConflicts: string[] = [];
  const warnings: string[] = [];
  const destinationDirs: Array<{ sourceProjectId: string; sourceName: string; destDir: string }> = [];

  // A. Copy files safely (never deletes source directories, never overwrites target files)
  for (const sid of sourceIds) {
    const src = db.getProject(sid);
    if (!src) continue;
    const slug = sanitizeSlug(src.name);
    if (!src.sourcePath || !target.sourcePath) continue;
    if (!isSafeAbsoluteLocalPath(src.sourcePath) || !isSafeAbsoluteLocalPath(target.sourcePath)) {
      warnings.push(`Skipped file copy for "${src.name}" (unsafe source/target directory path).`);
      continue;
    }
    if (
      isSameOrNestedPath(src.sourcePath, target.sourcePath) ||
      isSameOrNestedPath(target.sourcePath, src.sourcePath)
    ) {
      warnings.push(`Skipped file copy for "${src.name}" (overlapping directory with target).`);
      continue;
    }
    if (!fs.existsSync(src.sourcePath)) {
      warnings.push(`Source directory does not exist for "${src.name}": ${src.sourcePath}`);
      continue;
    }

    const scanned = walkDirectoryFiles(src.sourcePath, excludeHeavyDirs);
    const files = scanned.files;
    if (scanned.skippedSensitive > 0) {
      warnings.push(
        `Skipped ${scanned.skippedSensitive} sensitive/secret file(s) from "${src.name}" for safety (e.g. .env, keys, credentials).`,
      );
    }
    const destBase =
      fileMode === "subfolder"
        ? chooseUniqueSubdir(path.join(target.sourcePath, subfolderPrefix), slug)
        : target.sourcePath;
    fs.mkdirSync(destBase, { recursive: true });
    destinationDirs.push({
      sourceProjectId: src.projectId,
      sourceName: src.name,
      destDir: destBase,
    });

    for (const f of files) {
      if (f.size > MAX_MERGE_FILE_BYTES) {
        warnings.push(`Skipped oversized file (>100 MiB) ${f.relPath} from "${src.name}".`);
        continue;
      }
      if (copiedBytes + f.size > MAX_MERGE_TOTAL_BYTES) {
        warnings.push(`Stopped copying further files from "${src.name}" after hitting 2 GiB safety limit.`);
        break;
      }
      const rawDest = path.join(destBase, f.relPath);
      const destParent = path.dirname(rawDest);
      fs.mkdirSync(destParent, { recursive: true });
      let realDestBase = destBase;
      let realDestParent = destParent;
      try {
        realDestBase = fs.realpathSync(destBase);
        realDestParent = fs.realpathSync(destParent);
      } catch {
        warnings.push(`Skipped ${f.relPath} from "${src.name}" (could not verify target directory).`);
        continue;
      }
      if (!isSameOrNestedPath(realDestBase, realDestParent)) {
        warnings.push(`Skipped ${f.relPath} from "${src.name}" (target symlink escapes destination root).`);
        continue;
      }
      const resolved =
        fileMode === "root"
          ? chooseNonConflictingFile(rawDest, slug)
          : { path: rawDest, renamed: false };
      try {
        if (fs.existsSync(resolved.path) && fs.lstatSync(resolved.path).isSymbolicLink()) {
          warnings.push(`Skipped ${f.relPath} from "${src.name}" (destination is a symlink).`);
          continue;
        }
        fs.copyFileSync(f.absPath, resolved.path);
        copiedFiles += 1;
        copiedBytes += f.size;
        if (resolved.renamed) {
          renamedConflicts.push(path.relative(target.sourcePath, resolved.path));
        }
      } catch (err) {
        warnings.push(`Could not copy ${f.relPath} from "${src.name}": ${String(err).slice(0, 120)}`);
      }
    }
  }

  // B. Move Cloudroom threads (chats) into target project, archive duplicate hidden ops GMs
  for (const sid of sourceIds) {
    const src = db.getProject(sid);
    if (!src) continue;
    const threads = await listAllProjectThreads(room, sid);
    for (const t of threads) {
      if (src.projectGmOpsThreadId && t.id === src.projectGmOpsThreadId) {
        await room.sdk.threads.archive?.({ threadId: t.id }).catch(() => undefined);
        archivedOpsThreads += 1;
        continue;
      }
      try {
        await room.sdk.threads.move({
          threadId: t.id,
          projectId: target.projectId,
        });
        movedThreads += 1;
      } catch (err) {
        warnings.push(`Could not move thread ${t.id} from "${src.name}": ${String(err).slice(0, 120)}`);
      }
    }
  }

  // C. Atomically merge Command Center SQLite data
  const dbRes = db.mergeProjects({
    sourceProjectIds: sourceIds,
    targetProjectId: target.projectId,
    mergeGoals,
    hideSources: afterAction === "hide",
  });

  // D. Apply post-merge source project action in Cloudroom SDK
  for (const sid of sourceIds) {
    if (afterAction === "hide") {
      await room.sdk.projects
        .update({ projectId: sid, hidden: true })
        .catch((err) => warnings.push(`Could not hide source project ${sid}: ${String(err).slice(0, 120)}`));
    } else if (afterAction === "delete") {
      try {
        await room.sdk.projects.delete({ projectId: sid });
        db.deleteProjectCascade(sid);
      } catch (err) {
        warnings.push(`Could not delete source project ${sid}: ${String(err).slice(0, 120)}`);
      }
    }
  }

  await syncProjectMemory(room, db, target.projectId, { force: true }).catch(() => undefined);
  publishSnapshot(room, db);
  void notifyDynamicPlanSync(
    room,
    db,
    target.projectId,
    `Merged ${sourceIds.length} project(s) into ${target.name} (${movedThreads} chats, ${copiedFiles} files, ${dbRes.movedTasks} tasks).`,
  );

  return {
    targetProjectId: target.projectId,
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
