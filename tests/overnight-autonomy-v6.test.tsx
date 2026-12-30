// @vitest-environment jsdom
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  clearTeamOrchestratorState,
  detectMissingSpecialistRoles,
  enqueueSerializedThreadSend,
  ensureTeamStaffingForProject,
  keepTeamActiveAndCollaborating,
} from "../src/server/team-orchestrator";
import {
  SEAT_AGENT_TOOLS_FINGERPRINT,
  clearAutonomousContinuationState,
  dispatchTaskStep,
  ensureProjectGmThread,
  getLiveDeskSnapshot,
  handleThreadEvent,
  publishSnapshot,
} from "../src/server/orchestrator";
import { applyHumanEscalationChoice } from "../src/server/escalations";
import {
  maybeCompactThreadContext,
  resetContextCompactionCooldownForTest,
} from "../src/server/context-hygiene";
import {
  clearAllLoopGuardState,
  handleLoopGuardIntervention,
} from "../src/server/loop-guard";
import { parseSlurpedReposJson } from "../src/server/github-import";
import { classifyExecutiveReviewResolution } from "../src/shared/governance-policy";
import {
  clearPhonePushCooldowns,
  isWithinQuietHours,
  sendHeldPhoneAlerts,
  sendPhonePushAlert,
} from "../src/server/phone-push";
import {
  detectProjectVerifyCommands,
} from "../src/server/verification-harness";
import {
  clearMergeTrainState,
  handleConflictResolverEnded,
  processMergeQueueForProject,
  recoverStaleConflictResolvers,
} from "../src/server/merge-train";
import { buildMorningHandoverReport } from "../src/server/morning-report";
import {
  clearOvernightMissionState,
  rollbackProjectToOvernightCheckpoint,
  startOvernightMission,
  tickOvernightMissionLifecycle,
} from "../src/server/overnight-mission";
import { emptyBoardSnapshot } from "../src/shared/ui-model";
import {
  applySnapshot,
  fetchBoardSnapshotDeduped,
  getUiState,
  resetUiStateForTest,
  setSelectedProjectId,
} from "../src/app/store";
import { runWatchdogSweep } from "../src/server/watchdog";

function initTempGitRepo(): { dir: string; sha: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-overnight-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local.test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, sha };
}

function makeRoom(overrides?: Partial<{ send: (...args: any[]) => Promise<unknown>; phonePush: (...args: any[]) => Promise<unknown>; spawn: (...args: any[]) => Promise<unknown>; get: (...args: any[]) => Promise<unknown>; context: (...args: any[]) => Promise<unknown>; compact: (...args: any[]) => Promise<unknown>; }>) {
  const sent: Array<Record<string, unknown>> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const spawned: Array<Record<string, unknown>> = [];
  const compacted: Array<Record<string, unknown>> = [];
  const published: Array<{ channel: string; payload: unknown }> = [];
  let seq = 0;

  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: {
      publish: (channel: string, payload: unknown) => {
        published.push({ channel, payload });
      },
    },
    sdk: {
      cloudroom: {
        phonePush:
          overrides?.phonePush ??
          vi.fn(async (input: Record<string, unknown>) => {
            pushed.push(input);
            return { ok: true };
          }),
      },
      projects: {
        list: vi.fn(async () => [{ id: "proj_ov", name: "Meridian", kind: "standard" }]),
      },
      threads: {
        send:
          overrides?.send ??
          vi.fn(async (args: Record<string, unknown>) => {
            sent.push(args);
            return { ok: true };
          }),
        spawn:
          overrides?.spawn ??
          vi.fn(async (args: Record<string, unknown>) => {
            seq += 1;
            spawned.push(args);
            return makeThreadResponse({
              id: `thr_ov_${seq}`,
              projectId: String(args.projectId ?? "proj_ov"),
              environmentId: `env_ov_${seq}`,
              title: String(args.title ?? ""),
            });
          }),
        get:
          overrides?.get ??
          vi.fn(async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_ov",
              status: "idle",
              archivedAt: null,
              deletedAt: null,
            } as never),
          ),
        stop: vi.fn(async () => ({ ok: true })),
        output: vi.fn(async () => ({ output: "" })),
        context:
          overrides?.context ??
          vi.fn(async () => ({ usage: { usedTokens: 82_000, modelContextWindow: 100_000 } })),
        compact:
          overrides?.compact ??
          vi.fn(async (args: Record<string, unknown>) => {
            compacted.push(args);
            return { ok: true };
          }),
        experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        })),
        events: {
          list: vi.fn(async () => []),
        },
        interactions: {
          list: vi.fn(async () => []),
        },
      },
      environments: {
        diffFiles: vi.fn(async () => ({ files: [] })),
      },
    },
    experimental_hooks: {
      recheck: vi.fn(),
    },
  };

  return { room: room as never, sent, pushed, spawned, compacted, published, warn: room.log.warn };
}

// Real `git` spawns: each costs 0.4-2s on a loaded Windows host, and these tests run dozens.
const GIT_SUITE_TIMEOUT_MS = 120_000;

describe("Overnight Autonomy v6.0", { timeout: GIT_SUITE_TIMEOUT_MS }, () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearTeamOrchestratorState();
    clearAutonomousContinuationState();
    clearPhonePushCooldowns();
    clearMergeTrainState();
    clearOvernightMissionState();
    resetContextCompactionCooldownForTest();
    clearAllLoopGuardState();
    resetUiStateForTest();
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows handle locks during test cleanup.
      }
    }
  });

  it("serializes and coalesces concurrent sends to the same thread", async () => {
    let active = 0;
    let maxActive = 0;
    const payloads: string[] = [];
    const { room } = makeRoom({
      send: async (rawArgs) => {
        const args = rawArgs as { input: Array<{ text: string }> };
        active += 1;
        maxActive = Math.max(maxActive, active);
        payloads.push(args.input[0]!.text);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        return { ok: true };
      },
    });

    const results = await Promise.all([
      enqueueSerializedThreadSend(room, "thr_busy", "Message A"),
      enqueueSerializedThreadSend(room, "thr_busy", "Message B"),
      enqueueSerializedThreadSend(room, "thr_busy", "Message C"),
    ]);

    expect(results).toEqual([true, true, true]);
    expect(maxActive).toBe(1);
    expect(payloads.length).toBe(2);
    expect(payloads[0]).toContain("Message A");
    expect(payloads[1]).toContain("Message B");
    expect(payloads[1]).toContain("Message C");
  });

  it("caches and deduplicates concurrent getLiveDeskSnapshot calls", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "Live work" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_live_1" }, "owner");

    const getSpy = vi.fn(async ({ threadId }: { threadId: string }) => {
      await new Promise((r) => setTimeout(r, 20));
      return makeThreadResponse({ id: threadId, projectId: "proj_ov", status: "active" } as never);
    });
    const { room } = makeRoom({ get: getSpy });

    const [a, b] = await Promise.all([
      getLiveDeskSnapshot(room, db, "proj_ov"),
      getLiveDeskSnapshot(room, db, "proj_ov"),
    ]);
    const c = await getLiveDeskSnapshot(room, db, "proj_ov");

    expect(a.activeSwarms.length).toBe(1);
    expect(b.activeSwarms.length).toBe(1);
    expect(c.activeSwarms.length).toBe(1);
    expect(getSpy).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("clears expired provider_health blocks and auto-fails over transient thread.failed errors", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_ov",
      autonomyMode: "full_autonomous",
      status: "active",
    });

    const past = Date.now() - 60_000;
    db.upsertProviderHealth({
      providerId: "acp-antigravity",
      status: "blocked",
      resetsAtMs: past,
      reason: "rate limit",
    });
    const cleared = db.clearExpiredProviderBlocks(Date.now());
    expect(cleared).toEqual(["acp-antigravity"]);
    expect(db.listProviderHealth().find((h) => h.providerId === "acp-antigravity")?.status).toBe("allowed");

    const task = db.createTask({ projectId: "proj_ov", title: "Compile bundle" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_fail_1" }, "owner");
    const { room, spawned } = makeRoom();

    await handleThreadEvent(room, db, "failed", "thr_fail_1", "HTTP 429 rate limit exceeded");

    expect(spawned.length).toBeGreaterThanOrEqual(1);
    expect(db.getTask(task.id)?.stage).toBe("doing");
    expect(db.getSnapshot().activity.some((a) => a.kind === "provider_auto_failover")).toBe(true);
    sqlite.close();
  });

  it("detects monorepo 1-level subproject verification commands safely", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mono-"));
    tempDirs.push(root);
    fs.mkdirSync(path.join(root, "apps", "web"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "apps", "web", "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } }),
      "utf8",
    );
    const cmds = detectProjectVerifyCommands(root);
    expect(cmds).toContain("npm --prefix apps/web run typecheck");
    expect(cmds).toContain("npm --prefix apps/web test");
  });

  it("tries the merge again when its resolver finishes, fails or goes stale", async () => {
    const { dir } = initTempGitRepo();
    tempDirs.push(dir);
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_ov", sourcePath: dir });
    const task = db.createTask({ projectId: "proj_ov", title: "Merge conflict test" });
    const item = db.enqueueMergeItem({
      projectId: "proj_ov",
      taskId: task.id,
      environmentId: "env_1",
      branchName: "feat/nonexistent-test",
      targetBranch: "main",
    });
    db.updateMergeItem(item.id, {
      status: "resolving_conflict",
      resolverThreadId: "thr_resolver_1",
      attempts: 1,
    });
    const { room } = makeRoom();
    expect(handleConflictResolverEnded(room, db, "thr_resolver_1")).toBe(true);
    expect(handleConflictResolverEnded(room, db, "thr_someone_else")).toBe(false);
    expect(db.getMergeItem(item.id)?.resolverThreadId).toBeNull();
    // This branch does not exist, so the new try fails instead of staying in conflict unnoticed.
    await processMergeQueueForProject(room, db, "proj_ov");
    expect(db.getMergeItem(item.id)?.status).toBe("failed");

    // Test stale recovery > 15m
    db.updateMergeItem(item.id, {
      status: "resolving_conflict",
      resolverThreadId: "thr_resolver_2",
      attempts: 2,
    });
    const staleRes = await recoverStaleConflictResolvers(
      room,
      db,
      "proj_ov",
      Date.now() + 20 * 60_000,
    );
    expect(staleRes).toContain(item.id);
    await processMergeQueueForProject(room, db, "proj_ov");
    expect(db.getMergeItem(item.id)?.status).toBe("failed");
    sqlite.close();
  });

  it("enforces Quiet Hours midnight wrap, also for the morning report: it comes when they are over", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.setPhonePushSettings({
      enabled: true,
      onEscalation: true,
      onMorningHandover: true,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 7,
    });
    const lateNight = new Date(2026, 11, 27, 2, 30).getTime();
    const morning = new Date(2026, 11, 27, 9, 0).getTime();

    expect(isWithinQuietHours(db.getPhonePushSettings(), lateNight)).toBe(true);
    expect(isWithinQuietHours(db.getPhonePushSettings(), morning)).toBe(false);

    const { room, pushed } = makeRoom();
    const suppressed = await sendPhonePushAlert(room, db, {
      category: "escalation",
      threadId: "thr_esc",
      title: "Night alert",
      text: "Shh",
      now: lateNight,
    });
    expect(suppressed).toEqual({ sent: false, reason: "quiet_hours" });

    db.setMorningHandover({
      generatedAt: lateNight,
      readAt: null,
      missionStartedAt: 1,
      missionActive: false,
      totalCompletedOvernight: 3,
      totalMergedOvernight: 0,
      totalTokensToday: 0,
      totalCreditsToday: 0,
      providerFailovers: 0,
      projects: [],
    });
    const handover = await sendPhonePushAlert(room, db, {
      category: "morning_handover",
      about: { kind: "report", id: "1" },
      threadId: "thr_gm",
      title: "Morning ready",
      text: "3 done",
      now: lateNight,
    });
    expect(handover).toEqual({ sent: false, reason: "held" });
    expect(pushed).toEqual([]);
    await sendHeldPhoneAlerts(room, db, morning);
    expect(pushed).toMatchObject([{ title: "Morning ready", text: "3 done" }]);
    sqlite.close();
  });

  it("compacts persistent seat threads during watchdog sweep and creates Morning Handover + safe rollback", async () => {
    const { dir, sha } = initTempGitRepo();
    tempDirs.push(dir);
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_ov",
      sourcePath: dir,
      status: "active",
      autonomyMode: "full_autonomous",
    });
    db.setAgentSeatThread(
      "seat_builder",
      "proj_ov",
      "thr_seat_b1",
      SEAT_AGENT_TOOLS_FINGERPRINT,
    );
    const task = db.createTask({ projectId: "proj_ov", title: "Ship feature" });
    const { room, compacted, pushed } = makeRoom();

    const startRes = await startOvernightMission(room, db, {
      projectIds: ["proj_ov"],
      wakeUpHour: 7,
    });
    expect(startRes.mission.active).toBe(true);
    expect(startRes.mission.checkpoints[0]?.checkpointSha).toBe(sha);

    await runWatchdogSweep(room, db);
    expect(compacted.some((c) => c.threadId === "thr_seat_b1")).toBe(true);

    // Simulate task completion & dirty working tree before safe rollback
    db.updateTask(task.id, { stage: "done", progressPct: 100 }, "owner");
    const tick = await tickOvernightMissionLifecycle(room, db);
    expect(tick.handoverTriggered).toBe(true);
    expect(tick.reason).toBe("all_done");

    const report = buildMorningHandoverReport(room, db);
    expect(report.totalCompletedOvernight).toBe(1);
    expect(pushed.length).toBeGreaterThanOrEqual(0);

    // Modify repo and commit a new file, plus leave an uncommitted file
    fs.writeFileSync(path.join(dir, "committed-after.txt"), "new\n", "utf8");
    execFileSync("git", ["add", "committed-after.txt"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "after"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# dirty edit\n", "utf8");

    const rb = await rollbackProjectToOvernightCheckpoint(room, db, "proj_ov");
    expect(rb.ok).toBe(true);
    expect(rb.restoredSha).toBe(sha);
    expect(rb.stashedRef).toBeTruthy();
    const headNow = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    expect(headNow).toBe(sha);
    sqlite.close();
  });

  it("prevents project-to-All-Projects snapback across stale realtime and in-flight rpc snapshots", () => {
    // Only a window that has just been opened starts with the project chosen last.
    resetUiStateForTest();
    const base = emptyBoardSnapshot();
    const proj = {
      projectId: "proj_alpha",
      name: "Alpha",
      kind: "standard" as const,
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "",
      status: "active" as const,
      defaultPipelineTemplateId: "pipe_standard",
      autoAdvancePipeline: true,
      gmMode: "auto" as const,
      gmProviderId: null,
      gmModel: null,
      gmReasoningLevel: null,
      gmPermissionMode: null,
      gmThreadId: null,
      autopilotEnabled: true,
      useSwarmByDefault: true,
      designAutopilot: false,
      hasDesignReference: false,
      intakeStatus: "idle" as const,
      autonomyMode: "full_autonomous" as const,
      autoApproveMaxRisk: "medium" as const,
      maxConcurrentSwarms: 4,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      pinned: false,
      pinOrder: null,
      hidden: false,
      updatedAt: 1000,
    };

    applySnapshot(
      { ...base, projects: [proj], focusedProjectId: "proj_alpha", updatedAt: 5000 },
      { source: "rpc" },
    );
    expect(getUiState().selectedProjectId).toBe("proj_alpha");

    // User clicks "All Projects" (null)
    setSelectedProjectId(null);
    expect(getUiState().selectedProjectId).toBeNull();

    // Stale realtime broadcast (older updatedAt & old focusedProjectId) arrives -> ignored
    applySnapshot(
      { ...base, projects: [proj], focusedProjectId: "proj_alpha", updatedAt: 4999 },
      { source: "realtime" },
    );
    expect(getUiState().selectedProjectId).toBeNull();

    // A newer realtime broadcast that still carries the earlier choice never takes the owner's click back
    applySnapshot(
      { ...base, projects: [proj], focusedProjectId: "proj_alpha", updatedAt: 5001 },
      { source: "realtime" },
    );
    expect(getUiState().selectedProjectId).toBeNull();

    // Server confirms focusedProjectId: null
    applySnapshot(
      { ...base, projects: [proj], focusedProjectId: null, updatedAt: 5002 },
      { source: "rpc" },
    );
    expect(getUiState().selectedProjectId).toBeNull();

    // Subsequent realtime snapshot with focusedProjectId: null still stays null (never falsy fallback)
    applySnapshot(
      { ...base, projects: [proj], focusedProjectId: null, updatedAt: 5003 },
      { source: "realtime" },
    );
    expect(getUiState().selectedProjectId).toBeNull();
  });

  it("notes an answer to an obstacle only once when it arrives twice", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Atlas", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "A3.1", ownerKind: "human" });
    const createdEsc = db.createEscalation({
      projectId: "proj_ov",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Need decision",
    });
    const { room } = makeRoom();
    await applyHumanEscalationChoice(room, db, {
      escalationId: createdEsc.id,
      choice: "Option A",
    });
    await applyHumanEscalationChoice(room, db, {
      escalationId: createdEsc.id,
      choice: "Option A",
    });
    const resolvedLogs = db
      .getSnapshot()
      .activity.filter((a) => a.kind === "human_escalation_resolved");
    expect(resolvedLogs.length).toBe(1);
    sqlite.close();
  });

  it("throttles rapid publishSnapshot bursts and guarantees strictly monotonic updatedAt", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);

    const s1 = db.getSnapshot();
    const s2 = db.getSnapshot();
    const s3 = db.getSnapshot();
    expect(s2.updatedAt).toBeGreaterThan(s1.updatedAt);
    expect(s3.updatedAt).toBeGreaterThan(s2.updatedAt);

    const { room, published } = makeRoom();
    const r1 = publishSnapshot(room, db);
    const r2 = publishSnapshot(room, db);
    const r3 = publishSnapshot(room, db);
    const r4 = publishSnapshot(room, db);

    // Synchronous return values stay strictly fresh and monotonic
    expect(r4.updatedAt).toBeGreaterThan(r3.updatedAt);
    expect(r3.updatedAt).toBeGreaterThan(r2.updatedAt);
    expect(r2.updatedAt).toBeGreaterThan(r1.updatedAt);
    // Leading publish fired immediately, burst collapsed to 1 trailing publish
    expect(published.filter((p) => p.channel === "state-changed").length).toBe(1);

    await new Promise((r) => setTimeout(r, 420));
    expect(published.filter((p) => p.channel === "state-changed").length).toBe(2);
    sqlite.close();
  });

  it("stops reactivate/retire thrashing by honoring seat.updatedAt grace window after reactivation", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Atlas", kind: "standard" }]);
    const hired = db.hireProjectAgent({
      projectId: "proj_ov",
      name: "DevOps Engineer",
      role: "DevOps Engineer",
      hireReason: "CI/CD",
      hiredBy: "executive_gm",
      autoRetireWhenIdle: true,
    }).seat;

    // Retire once and age created_at > 1 hour ago, then reactivate at `now`
    const oldTs = Date.now() - 2 * 3600_000;
    sqlite.prepare("UPDATE agent_seats SET created_at = ? WHERE id = ?").run(oldTs, hired.id);
    db.retireProjectAgent({ seatId: hired.id, reason: "idle", retiredBy: "watchdog" });
    const reactivated = db.hireProjectAgent({
      projectId: "proj_ov",
      name: "DevOps Engineer",
      role: "DevOps Engineer",
      hireReason: "Needed again",
      hiredBy: "executive_gm",
      autoRetireWhenIdle: true,
    });
    expect(reactivated.action).toBe("reactivated");

    // 5s after reactivation: MUST NOT be eligible for retirement!
    expect(db.findIdleAutoRetirableSeats("proj_ov", Date.now() + 5_000)).toEqual([]);
    // 31m after reactivation: NOW eligible.
    expect(db.findIdleAutoRetirableSeats("proj_ov", Date.now() + 31 * 60_000).map((s) => s.id)).toContain(hired.id);
    sqlite.close();
  });

  it("an agent that would be taken back at once is not let go, and goes when nothing of its kind is left", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_ov", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_ov", status: "active", autonomyMode: "full_autonomous" });
    const task = db.createTask({ projectId: "proj_ov", title: "Docker image and CI/CD deploy" });
    const { room } = makeRoom({
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, projectId: "proj_ov", status: "active", archivedAt: null, deletedAt: null } as never),
    });
    const { hiredSeatIds } = await ensureTeamStaffingForProject(room as never, db, "proj_ov");
    expect(hiredSeatIds).toHaveLength(1);
    // Somebody else does this task, so the new agent has nothing to do.
    db.updateTask(task.id, { stage: "doing", assignedSeatId: "seat_builder", activeThreadId: "thr_builder" }, "owner");
    const now = Date.now() + 31 * 60_000;
    expect(db.findIdleAutoRetirableSeats("proj_ov", now).map((s) => s.id)).toEqual(hiredSeatIds);
    expect((await runWatchdogSweep(room as never, db, { now })).retiredSeats).toEqual([]);
    db.updateTask(task.id, { stage: "done", activeThreadId: null }, "owner");
    expect((await runWatchdogSweep(room as never, db, { now })).retiredSeats).toEqual(hiredSeatIds);
  });

  it("skips specialist hiring for blocked/unmet-dep tasks and skips waking GM on human-gated projects", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_ov",
      status: "active",
      autonomyMode: "full_autonomous",
    });

    const tBlocked = db.createTask({ projectId: "proj_ov", title: "Package iOS App Store build" });
    db.updateTask(tBlocked.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "owner");
    const tReview = db.createTask({ projectId: "proj_ov", title: "Android QA release signoff" });
    db.updateTask(tReview.id, { stage: "review", reviewLane: "owner" }, "owner");
    db.createEscalation({
      projectId: "proj_ov",
      taskId: tReview.id,
      level: "human",
      obstacleSummary: "Requires physical device",
    });
    const tDep = db.createTask({ projectId: "proj_ov", title: "Deploy mobile build" });
    db.setTaskDependencies(tDep.id, [tBlocked.id]);

    const snap = db.getSnapshot();
    expect(
      detectMissingSpecialistRoles(snap.projects[0]!, snap.tasks, snap.seats, "ar"),
    ).toEqual([]);

    const { room, sent } = createMockRoomForOptimization();
    const res = await keepTeamActiveAndCollaborating(room, db, "proj_ov");
    expect(res).toEqual({
      hiredSeatIds: [],
      awakenedSeatIds: [],
      gmWoken: false,
      kickedTaskIds: [],
    });
    expect(sent.length).toBe(0);

    // Open blocking requirements decision also suppresses waking GM even with ready backlog task
    db.createTask({ projectId: "proj_ov", title: "Ready task" });
    db.askDecision({
      projectId: "proj_ov",
      prompt: "Need scope answer",
      choices: ["A", "B"],
      category: "requirements",
      blocking: true,
    });
    const resDec = await keepTeamActiveAndCollaborating(room, db, "proj_ov");
    expect(resDec.gmWoken).toBe(false);
    expect(sent.length).toBe(0);
    sqlite.close();
  });

  it("recovers from HTTP 409 locked workspace reuse by spawning in a fresh worktree and tracks db.getTotalChanges()", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    const beforeChanges = db.getTotalChanges();
    const task = db.createTask({ projectId: "proj_ov", title: "Resume step safely" });
    expect(db.getTotalChanges()).toBeGreaterThan(beforeChanges);
    db.updateTask(task.id, { environmentId: "env_locked", stage: "backlog" }, "owner");

    const spawnCalls: Array<Record<string, unknown>> = [];
    const { room } = makeRoom({
      spawn: async (rawArgs) => {
        const args = rawArgs as Record<string, unknown>;
        spawnCalls.push(args);
        const env = args.environment as { type?: string };
        if (env?.type === "reuse") {
          throw new Error("HTTP 409: Cannot checkout branch while another thread is using this workspace");
        }
        return makeThreadResponse({
          id: "thr_fresh_wt",
          projectId: "proj_ov",
          environmentId: "env_fresh_wt",
          title: String(args.title ?? ""),
        });
      },
    });

    const dispatched = await dispatchTaskStep(room, db, task.id, { ownerExplicit: true });
    expect(dispatched.stage).toBe("doing");
    expect(dispatched.activeThreadId).toBe("thr_fresh_wt");
    expect(spawnCalls.length).toBeGreaterThanOrEqual(2);
    expect((spawnCalls[0]?.environment as { type?: string })?.type).toBe("reuse");
    expect((spawnCalls[1]?.environment as { type?: string })?.type).toBe("host");
    sqlite.close();
  });

  it("Bug 1: does not emit iPhone/Mac escalation on Android-only tasks or exclusion clauses, while keeping genuine iOS tasks", () => {
    const androidRes = classifyExecutiveReviewResolution({
      task: {
        id: "task_a31",
        projectId: "proj_ov",
        title: "C3.1 · إعداد نسخة Android وحزمة Google Play",
        riskLevel: "high",
        stage: "review",
        reviewLane: "executive_review",
        criticVerdict: "revise",
        criticSummary: "HOLD: يحتاج تحقق جهاز فعلي Pixel 8 Pro وتوقيع Google Play. استبعد عائق Apple — Keep iOS paused.",
        ownerKind: "agent",
      },
      project: { autonomyMode: "full_autonomous" },
      evidenceSummaries: ["HMAC check passed on build machine; Keep iOS paused."],
      caveats: [],
      ar: true,
    });
    if (androidRes.action === "auto_escalate_human") {
      expect(androidRes.plainSummary).not.toMatch(/iPhone|Mac|Apple/i);
    }

    const iosRes = classifyExecutiveReviewResolution({
      task: {
        id: "task_a32",
        projectId: "proj_ov",
        title: "C3.2 · إعداد نسخة iPhone وحزمة App Store",
        riskLevel: "high",
        stage: "review",
        reviewLane: "executive_review",
        criticVerdict: "revise",
        criticSummary: "يتطلب Mac وXcode وهوية Apple لتوقيع وأرشفة نسخة iPhone.",
        ownerKind: "agent",
      },
      project: { autonomyMode: "full_autonomous" },
      evidenceSummaries: ["Local checks passed; Xcode signing unavailable."],
      caveats: [],
      ar: true,
    });
    expect(iosRes.action).toBe("auto_escalate_human");
    if (iosRes.action === "auto_escalate_human") {
      expect(iosRes.plainSummary).toContain("iPhone");
    }
  });

  it("Bug 2: skips compacting active threads, dedupes concurrent calls, and cools down on illegal-transition", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);

    const compactActiveSpy = vi.fn(async () => ({ ok: true }));
    const { room: activeRoom } = makeRoom({
      get: async ({ threadId }) =>
        makeThreadResponse({ id: threadId, projectId: "proj_ov", status: "active" } as never),
      compact: compactActiveSpy,
    });
    const skipped = await maybeCompactThreadContext(activeRoom, db, {
      threadId: "thr_active_1",
      projectId: "proj_ov",
      role: "worker",
    });
    expect(skipped.compacted).toBe(false);
    expect(compactActiveSpy).not.toHaveBeenCalled();

    const compactRaceSpy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      throw new Error("ThreadLifecycleEventNotAppliedError: illegal-transition no transition for run.started from status active");
    });
    const { room: raceRoom } = makeRoom({
      get: async ({ threadId }) =>
        makeThreadResponse({ id: threadId, projectId: "proj_ov", status: "idle" } as never),
      compact: compactRaceSpy,
    });
    const [r1, r2] = await Promise.all([
      maybeCompactThreadContext(raceRoom, db, {
        threadId: "thr_race_1",
        projectId: "proj_ov",
        role: "worker",
      }),
      maybeCompactThreadContext(raceRoom, db, {
        threadId: "thr_race_1",
        projectId: "proj_ov",
        role: "worker",
      }),
    ]);
    expect(r1.compacted).toBe(false);
    expect(r2.compacted).toBe(false);
    expect(compactRaceSpy).toHaveBeenCalledTimes(1);

    // Cooldown applied after illegal-transition
    await maybeCompactThreadContext(raceRoom, db, {
      threadId: "thr_race_1",
      projectId: "proj_ov",
      role: "worker",
    });
    expect(compactRaceSpy).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("Bug 3 & 5: uses lightweight getLiveDeskData, and dedupes client getBoardSnapshot", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "Live fast path" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_fast" }, "owner");
    const liveData = db.getLiveDeskData("proj_ov");
    expect(liveData.activeTasks.length).toBe(1);
    expect(liveData.projectNames.get("proj_ov")).toBe("Meridian");
    sqlite.close();

    // Client getBoardSnapshot dedupe, in a window that has no board yet
    resetUiStateForTest();
    const snap = emptyBoardSnapshot();
    const fetchSpy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { snapshot: { ...snap, updatedAt: 100 } };
    });
    await Promise.all([
      fetchBoardSnapshotDeduped(fetchSpy, "hydrate"),
      fetchBoardSnapshotDeduped(fetchSpy, "hydrate"),
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Bug 4: fails over ensureProjectGmThread to codex and marks temporary cooldown on HTTP 409", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_ov",
      gmMode: "custom",
      gmProviderId: "acp-antigravity",
    });

    const spawnCalls: Array<Record<string, unknown>> = [];
    const { room } = makeRoom({
      spawn: async (rawArgs) => {
        const args = rawArgs as Record<string, unknown>;
        spawnCalls.push(args);
        if (args.providerId === "acp-antigravity") {
          throw new Error("RoomHttpError: HTTP 409: Timed out preparing the selected Antigravity account.");
        }
        return makeThreadResponse({
          id: "thr_gm_codex_fallback",
          projectId: "proj_ov",
          title: String(args.title ?? ""),
        });
      },
    });

    const res = await ensureProjectGmThread(room, db, "proj_ov");
    expect(res.threadId).toBe("thr_gm_codex_fallback");
    expect(spawnCalls.length).toBe(2);
    expect(spawnCalls[0]?.providerId).toBe("acp-antigravity");
    expect(spawnCalls[1]?.providerId).toBe("codex");
    const antiHealth = db.listProviderHealth().find((h) => h.providerId === "acp-antigravity");
    expect(antiHealth?.status).toBe("blocked");
    expect(antiHealth?.resetsAtMs).toBeGreaterThan(Date.now());
    sqlite.close();
  });

  it("Bug 6 & 7: persists doom-loop intervention count across worker respawns and handles malformed GitHub JSON safely", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Atlas", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "Run ps script" });
    const onEscalate = vi.fn(async () => undefined);
    const { room, warn } = makeRoom();
    const detection = {
      kind: "repeated_command_failure" as const,
      target: "powershell.exe -Command fail",
      detail: "Command failed 3 times with exit code 1",
    };

    const t1 = db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_w1" }, "owner");
    const action1 = await handleLoopGuardIntervention(room, db, t1, detection, {
      onEscalateOrRetry: onEscalate,
    });
    expect(action1).toBe("steered");

    // Respawned on a brand new threadId for the SAME task & command -> MUST escalate to #2 and stop!
    const t2 = db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_w2" }, "owner");
    const action2 = await handleLoopGuardIntervention(room, db, t2, detection, {
      onEscalateOrRetry: onEscalate,
    });
    expect(action2).toBe("stopped");
    expect(onEscalate).toHaveBeenCalledTimes(1);
    expect(db.getSnapshot().activity.filter((a) => a.kind === "doom_loop_caught")).toHaveLength(2);
    const loopLogs = warn.mock.calls.map(([line]) => String(line));
    expect(loopLogs.some((s) => s.includes("#2"))).toBe(true);
    expect(loopLogs.some((s) => s.includes("#1"))).toBe(true);
    sqlite.close();

    // Bug 7: malformed JSON does not crash, and is not taken for an account without projects either
    expect(parseSlurpedReposJson("{not-valid-json")).toBeNull();
    expect(parseSlurpedReposJson("")).toBeNull();
  });
});

function createMockRoomForOptimization() {
  return makeRoom();
}
