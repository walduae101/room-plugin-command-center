import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { doOwnedPathsOverlap, type BoardSnapshot } from "../shared/model";
import type { CommandCenterDb } from "./db";
import { pruneEvidenceCacheDir } from "./evidence-media";
import {
  clearNonGitProjectCache,
  resetBlockedHoldCooldownForTest,
  resetExecutiveReviewCooldownForTest,
} from "./orchestrator";

export type PreFlightConflict = {
  projectId: string;
  projectName: string;
  taskAId: string;
  taskATitle: string;
  taskBId: string;
  taskBTitle: string;
  overlappingPaths: string[];
};

export type PreFlightReport = {
  checkedAt: number;
  overall: "ready" | "warn" | "blocked";
  providers: Array<{
    providerId: string;
    status: "allowed" | "warning" | "blocked" | "unknown";
    reason: string;
  }>;
  gitSummary: {
    totalActiveProjects: number;
    gitReadyCount: number;
    nonGitFastCount: number;
  };
  waveForecast: {
    queuedTaskCount: number;
    waveCount: number;
    parallelizableCount: number;
    blockedByDepsCount: number;
    estimatedTokensLow: number;
    estimatedTokensHigh: number;
    conflicts: PreFlightConflict[];
  };
  storage: {
    journalMode: string;
    dbSizeMb: number;
    cacheSizeMb: number;
    orphanTmpCount: number;
  };
  warnings: string[];
  healedSummary?: string[];
};

async function measureCacheDir(cacheRoot: string): Promise<{ sizeBytes: number; orphanTmpCount: number }> {
  let sizeBytes = 0;
  let orphanTmpCount = 0;
  try {
    const names = await fsp.readdir(cacheRoot);
    for (const name of names) {
      if (!name.startsWith("evc_")) continue;
      if (name.endsWith(".tmp")) {
        orphanTmpCount += 1;
        continue;
      }
      try {
        const st = await fsp.stat(path.join(cacheRoot, name));
        if (st.isFile()) sizeBytes += st.size;
      } catch {
        // Ignore vanished entries.
      }
    }
  } catch {
    // Cache directory may not exist yet.
  }
  return { sizeBytes, orphanTmpCount };
}

function computeTopologicalWaves(
  snap: BoardSnapshot,
  projectId?: string | null,
): PreFlightReport["waveForecast"] {
  const visibleIds = new Set(
    snap.projects
      .filter((p) => !p.hidden && (!projectId || p.projectId === projectId))
      .map((p) => p.projectId),
  );
  const projectNames = new Map(snap.projects.map((p) => [p.projectId, p.name]));
  const doneIds = new Set(
    snap.tasks.filter((t) => t.stage === "done").map((t) => t.id),
  );
  const queued = snap.tasks.filter(
    (t) =>
      visibleIds.has(t.projectId) &&
      t.ownerKind === "agent" &&
      (t.stage === "backlog" || t.stage === "doing"),
  );
  const queuedIds = new Set(queued.map((t) => t.id));
  const waveByTaskId = new Map<string, number>();

  const remaining = new Map(queued.map((t) => [t.id, t]));
  let wave = 0;
  let blockedByDepsCount = 0;

  while (remaining.size > 0 && wave < 12) {
    const readyThisWave: typeof queued = [];
    for (const t of remaining.values()) {
      const deps = t.dependsOn ?? [];
      const unmetInQueue = deps.filter((d) => queuedIds.has(d) && !doneIds.has(d) && !waveByTaskId.has(d));
      const unmetExternal = deps.filter((d) => !doneIds.has(d) && !queuedIds.has(d));
      if (unmetExternal.length > 0 && wave === 0) {
        blockedByDepsCount += 1;
        continue;
      }
      if (unmetInQueue.length === 0) {
        readyThisWave.push(t);
      }
    }
    if (readyThisWave.length === 0) {
      blockedByDepsCount += remaining.size;
      break;
    }
    wave += 1;
    for (const t of readyThisWave) {
      waveByTaskId.set(t.id, wave);
      remaining.delete(t.id);
    }
  }

  const tasksByWave = new Map<number, typeof queued>();
  for (const t of queued) {
    const w = waveByTaskId.get(t.id);
    if (!w) continue;
    const list = tasksByWave.get(w) ?? [];
    list.push(t);
    tasksByWave.set(w, list);
  }

  let parallelizableCount = 0;
  const conflicts: PreFlightConflict[] = [];
  for (const list of tasksByWave.values()) {
    if (list.length > 1) parallelizableCount += list.length;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.projectId !== b.projectId) continue;
        const aPaths = a.ownedPaths ?? [];
        const bPaths = b.ownedPaths ?? [];
        if (aPaths.length === 0 || bPaths.length === 0) continue;
        if (doOwnedPathsOverlap(aPaths, bPaths)) {
          const overlaps = aPaths.filter((ap) => doOwnedPathsOverlap([ap], bPaths)).slice(0, 4);
          conflicts.push({
            projectId: a.projectId,
            projectName: projectNames.get(a.projectId) ?? a.projectId,
            taskAId: a.id,
            taskATitle: a.title,
            taskBId: b.id,
            taskBTitle: b.title,
            overlappingPaths: overlaps,
          });
        }
      }
    }
  }

  // Rough token estimate per queued task grounded in project cost history.
  const allCostSummaries = Object.values(snap.costSummaryByProject ?? {});
  const totalTok = allCostSummaries.reduce((acc, s) => acc + s.totalTokens, 0);
  const doneTotal = Math.max(1, snap.tasks.filter((t) => t.stage === "done").length);
  const avgPerTask = totalTok > 0 ? Math.max(8_000, Math.min(250_000, Math.round(totalTok / doneTotal))) : 35_000;

  return {
    queuedTaskCount: queued.length,
    waveCount: wave,
    parallelizableCount,
    blockedByDepsCount,
    estimatedTokensLow: Math.round(queued.length * avgPerTask * 0.7),
    estimatedTokensHigh: Math.round(queued.length * avgPerTask * 1.4),
    conflicts: conflicts.slice(0, 8),
  };
}

/**
 * Fast, read-only Pre-Flight Doctor auditing providers, Git worktree readiness,
 * DAG topological waves, same-wave `ownedPaths` conflicts, and SQLite/cache health.
 */
export async function runPreflightCheck(
  db: CommandCenterDb,
  opts: { projectId?: string | null; cacheRoot: string },
): Promise<PreFlightReport> {
  const snap = db.getSnapshot();
  const warnings: string[] = [];

  const providers = (snap.providerHealth ?? []).map((p) => ({
    providerId: p.providerId,
    status: p.status,
    reason: p.reason ?? "",
  }));
  const allowedProviders = providers.filter((p) => p.status === "allowed").length;
  if (providers.length > 0 && allowedProviders === 0) {
    warnings.push("No model provider is currently reporting 'allowed' health.");
  }

  const activeProjects = snap.projects.filter(
    (p) => !p.hidden && (!opts.projectId || p.projectId === opts.projectId) && (Boolean(p.ultimateGoal.trim()) || p.status === "active"),
  );
  let gitReadyCount = 0;
  let nonGitFastCount = 0;
  for (const p of activeProjects) {
    if (!p.sourcePath) {
      nonGitFastCount += 1;
      continue;
    }
    try {
      if (fs.existsSync(path.join(p.sourcePath, ".git"))) {
        gitReadyCount += 1;
      } else {
        nonGitFastCount += 1;
      }
    } catch {
      nonGitFastCount += 1;
    }
  }

  const waveForecast = computeTopologicalWaves(snap, opts.projectId);
  if (waveForecast.conflicts.length > 0) {
    warnings.push(
      `${waveForecast.conflicts.length} same-wave ownedPaths conflict(s) detected; scheduler will serialize them.`,
    );
  }

  const dbPath = db.getDbFilePath();
  let dbSizeMb = 0;
  let journalMode = "memory";
  try {
    if (dbPath && dbPath !== ":memory:") {
      const st = await fsp.stat(dbPath);
      dbSizeMb = Number((st.size / (1024 * 1024)).toFixed(2));
      const row = (db as unknown as { db?: { pragma?: (s: string) => Array<{ journal_mode?: string }> } }).db?.pragma?.("journal_mode");
      journalMode = String(row?.[0]?.journal_mode ?? "unknown").toLowerCase();
    }
  } catch {
    journalMode = "unknown";
  }

  const cacheInfo = await measureCacheDir(opts.cacheRoot);
  const cacheSizeMb = Number((cacheInfo.sizeBytes / (1024 * 1024)).toFixed(2));
  if (cacheInfo.orphanTmpCount > 0) {
    warnings.push(`${cacheInfo.orphanTmpCount} orphan .tmp file(s) found in evidence-cache.`);
  }
  if (cacheSizeMb > 250) {
    warnings.push(`evidence-cache exceeds 250 MB (${cacheSizeMb} MB).`);
  }

  const overall: PreFlightReport["overall"] =
    providers.length > 0 && allowedProviders === 0
      ? "blocked"
      : warnings.length > 0
        ? "warn"
        : "ready";

  return {
    checkedAt: Date.now(),
    overall,
    providers,
    gitSummary: {
      totalActiveProjects: activeProjects.length,
      gitReadyCount,
      nonGitFastCount,
    },
    waveForecast,
    storage: {
      journalMode,
      dbSizeMb,
      cacheSizeMb,
      orphanTmpCount: cacheInfo.orphanTmpCount,
    },
    warnings,
  };
}

/**
 * Non-destructive 1-Click Self-Heal: prunes orphan .tmp & excess evidence-cache,
 * checkpoints SQLite WAL passively, clears expired provider blocks & cooldown caches,
 * and returns a fresh Pre-Flight report.
 */
export async function runPreflightSelfHeal(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts: { projectId?: string | null; cacheRoot: string },
): Promise<PreFlightReport> {
  const healed: string[] = [];
  const pruned = await pruneEvidenceCacheDir(opts.cacheRoot);
  if (pruned.removedTmp > 0 || pruned.removedFiles > 0) {
    healed.push(`Cache cleaned (${pruned.removedTmp} tmp, ${pruned.removedFiles} old files)`);
  }

  const clearedBlocks = db.clearExpiredProviderBlocks(Date.now());
  if (clearedBlocks.length > 0) {
    healed.push(`Cleared expired provider block(s): ${clearedBlocks.join(", ")}`);
  }

  clearNonGitProjectCache();
  resetExecutiveReviewCooldownForTest();
  resetBlockedHoldCooldownForTest();
  healed.push("Refreshed git-repo cache and review/hold cooldowns");

  try {
    const dbPath = db.getDbFilePath();
    if (dbPath && dbPath !== ":memory:") {
      (db as unknown as { db?: { pragma?: (s: string) => unknown } }).db?.pragma?.("wal_checkpoint(PASSIVE)");
      healed.push("Ran passive SQLite WAL checkpoint");
    }
  } catch {
    // Non-fatal.
  }

  db.logActivity({
    projectId: opts.projectId ?? null,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "preflight_self_healed",
    summary: `Pre-Flight Self-Heal completed (${healed.length} step(s)).`,
  });

  room.log.info(`Pre-Flight Self-Heal: ${healed.join("; ")}`);
  const report = await runPreflightCheck(db, opts);
  return { ...report, healedSummary: healed };
}
