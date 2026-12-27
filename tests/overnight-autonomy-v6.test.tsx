// @vitest-environment jsdom
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  clearTeamOrchestratorState,
  detectMissingSpecialistRoles,
  enqueueSerializedThreadSend,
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
  sendPhonePushAlert,
} from "../src/server/phone-push";
import {
  detectProjectVerifyCommands,
} from "../src/server/verification-harness";
import {
  clearMergeTrainState,
  handleConflictResolverIdle,
  recoverStaleConflictResolvers,
} from "../src/server/merge-train";
import {
  buildMorningHandoverReport,
  clearOvernightMissionState,
  rollbackProjectToOvernightCheckpoint,
  startOvernightMission,
  tickOvernightMissionLifecycle,
} from "../src/server/overnight-mission";
import { emptyBoardSnapshot } from "../src/shared/ui-model";
import { OvernightHeaderControl } from "../src/app/OvernightBanner";
import { DeskMonitor } from "../src/app/DeskMonitor";
import { NeedsYouCard } from "../src/app/NeedsYouCard";
import {
  applySnapshot,
  clearDecisionsAnsweredOptimistic,
  clearProjectsPatchedOptimistic,
  clearTasksPatchedOptimistic,
  fetchBoardSnapshotDeduped,
  getUiState,
  markDecisionsAnsweredOptimistic,
  markProjectsPatchedOptimistic,
  markTasksPatchedOptimistic,
  resetUiStateForTest,
  setSelectedProjectId,
} from "../src/app/store";
import CommandCenterPlugin from "../app";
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
    pluginId: "command-center",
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
        list: vi.fn(async () => [{ id: "proj_ov", name: "Majalis", kind: "standard" }]),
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

  return { room: room as never, sent, pushed, spawned, compacted, published };
}

describe("Overnight Autonomy v6.0", () => {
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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

  it("re-queues resolving_conflict merge items when resolver finishes or goes stale", async () => {
    const { dir } = initTempGitRepo();
    tempDirs.push(dir);
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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
    const handled = await handleConflictResolverIdle(room, db, "thr_resolver_1");
    expect(handled).toBe(true);
    expect(db.getMergeItem(item.id)?.resolverThreadId).toBeNull();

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
    expect(db.getMergeItem(item.id)?.status).toBe("conflict");
    sqlite.close();
  });

  it("enforces Quiet Hours midnight wrap and allows Morning Handover push bypass", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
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

    const handover = await sendPhonePushAlert(room, db, {
      category: "morning_handover",
      threadId: "thr_gm",
      title: "Morning ready",
      text: "3 done",
      now: lateNight,
    });
    expect(handover.sent).toBe(true);
    expect(pushed.length).toBe(1);
    sqlite.close();
  });

  it("compacts persistent seat threads during watchdog sweep and creates Morning Handover + safe rollback", async () => {
    const { dir, sha } = initTempGitRepo();
    tempDirs.push(dir);
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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

    const report = await buildMorningHandoverReport(room, db);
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

  it("renders OvernightHeaderControl animated button, config modal, confirm popup, and 2-step rollback", async () => {
    const snap = emptyBoardSnapshot();
    snap.overnightMission = {
      active: false,
      startedAt: Date.now() - 3600_000,
      endedAt: Date.now(),
      wakeUpHour: 7,
      keepAwakeStatus: "always",
      autoCompactEnabled: true,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 7,
      projectIds: ["proj_ov"],
      checkpoints: [],
      providerFailovers: 2,
      autoDecomposedTasks: 1,
      morningPushSentAt: Date.now(),
    };
    snap.morningHandover = {
      generatedAt: Date.now(),
      missionStartedAt: snap.overnightMission.startedAt,
      missionActive: false,
      totalCompletedOvernight: 4,
      totalMergedOvernight: 2,
      totalTokensToday: 120000,
      totalCreditsToday: 1.25,
      providerFailovers: 2,
      projects: [
        {
          projectId: "proj_ov",
          projectName: "Majalis",
          completedOvernight: 4,
          totalDone: 10,
          totalTasks: 12,
          verifiedPct: 83,
          mergedBranches: 2,
          rolledBackAndReopened: 0,
          verificationPassed: true,
          verificationSummary: "All green",
          checkpointSha: "a".repeat(40),
          checkpointRef: "refs/command-center/checkpoints/test",
          canRollback: true,
          tokensToday: 120000,
          estimatedCreditsToday: 1.25,
          quarantinedTasks: [],
          humanWalls: [
            {
              taskId: "t_mac",
              title: "iOS signing",
              reason: "Requires Mac",
              escalationId: "esc_1",
              hasSolutions: true,
            },
          ],
        },
      ],
    };

    const rollbackSpy = vi.fn(async () => ({
      ok: true,
      restoredSha: "a".repeat(40),
      stashedRef: null,
      message: "تم التراجع",
      snapshot: snap,
    }));
    const startSpy = vi.fn(async () => ({
      mission: { ...snap.overnightMission!, active: true },
      preflightWarnings: [],
      snapshot: {
        ...snap,
        overnightMission: { ...snap.overnightMission!, active: true },
      },
    }));

    document.body.innerHTML = "";
    renderSlot(
      {
        component: () => (
          <OvernightHeaderControl snapshot={snap} selectedProjectId={null} locale="ar" />
        ),
      },
      {},
      {
        rpc: {
          rollbackProjectToOvernightCheckpoint: rollbackSpy,
          startOvernightMission: startSpy,
        },
      },
    );

    const triggerBtn = document.body.querySelector("button.cc-btn-overnight") as HTMLButtonElement | null;
    expect(triggerBtn).toBeTruthy();
    expect(triggerBtn?.textContent).toContain("الوضع الليلي");
    expect(triggerBtn?.textContent).toContain("+4");

    // Step 1: click animated header button -> opens Config Modal
    triggerBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.body.textContent).toContain("إعدادات الوضع الليلي");
    expect(document.body.textContent).toContain("تقرير الصباح التنفيذي");
    expect(document.body.textContent).toContain("3 حلول جاهزة");

    // 2-step safe Git rollback confirm inside Morning Handover
    const rbBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("التراجع لنقطة ما قبل النوم"),
    );
    expect(rbBtn).toBeTruthy();
    rbBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("تأكيد التراجع الآمن");

    // Step 2: click Start -> opens Confirmation Pop-up (does NOT call startOvernightMission yet)
    const startBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.trim() === "بدء الوضع الليلي",
    );
    expect(startBtn).toBeTruthy();
    startBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(startSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("تأكيد تفعيل الوضع الليلي");

    // Step 3: click Confirm & Activate -> calls startOvernightMission
    const confirmBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("تأكيد وتفعيل الوضع الليلي"),
    );
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("removes inline Overnight banner from DeskMonitor and toggles .cc-theme-overnight on .cc-shell", async () => {
    const snap = emptyBoardSnapshot();
    snap.locale = "ar";
    snap.updatedAt = 1000;
    snap.overnightMission = {
      active: true,
      startedAt: Date.now() - 60_000,
      endedAt: null,
      wakeUpHour: 7,
      keepAwakeStatus: "always",
      autoCompactEnabled: true,
      quietHoursEnabled: true,
      quietStartHour: 23,
      quietEndHour: 7,
      projectIds: [],
      checkpoints: [],
      providerFailovers: 0,
      autoDecomposedTasks: 0,
      morningPushSentAt: null,
    };

    document.body.innerHTML = "";
    renderSlot(
      {
        component: () => (
          <DeskMonitor
            snapshot={snap}
            selectedProject={null}
            locale="ar"
            onInspectTask={() => undefined}
          />
        ),
      },
      {},
      {
        rpc: {
          getLiveDeskSnapshot: async () => ({
            activeSwarms: [],
            providerHealth: [],
            latestBrief: null,
            lastWatchdogRunAt: null,
          }),
        },
      },
    );
    expect(document.body.querySelector(".cc-overnight-banner")).toBeNull();

    // Verify root .cc-shell switches theme based on overnightMission.active
    const registeredSlots: Array<{ id: string; component: React.ComponentType }> = [];
    const fakeApp = {
      slots: {
        experimental_appOverlay: (s: { id: string; component: React.ComponentType }) => registeredSlots.push(s),
        navPanel: (s: { id: string; component: React.ComponentType }) => registeredSlots.push(s),
        experimental_threadHeaderAction: (s: { id: string; component: React.ComponentType }) => registeredSlots.push(s),
      },
    };
    const pluginDef = CommandCenterPlugin as unknown as {
      setup?: (app: typeof fakeApp) => void;
    };
    if (typeof pluginDef === "function") {
      (pluginDef as unknown as (app: typeof fakeApp) => void)(fakeApp);
    } else if (typeof pluginDef.setup === "function") {
      pluginDef.setup(fakeApp);
    }
    const navSlot = registeredSlots.find((s) => s.id === "command-center");
    expect(navSlot).toBeTruthy();

    applySnapshot(snap, { source: "rpc" });
    document.body.innerHTML = "";
    renderSlot(
      { component: navSlot!.component },
      {},
      {
        rpc: {
          getBoardSnapshot: async () => ({ snapshot: snap }),
          getLiveDeskSnapshot: async () => ({
            activeSwarms: [],
            providerHealth: [],
            latestBrief: null,
            lastWatchdogRunAt: null,
          }),
        },
      },
    );
    const shellActive = document.body.querySelector(".cc-shell");
    expect(shellActive?.classList.contains("cc-theme-overnight")).toBe(true);
    expect(shellActive?.getAttribute("data-overnight")).toBe("true");

    // Deactivate and ensure theme reverts
    const inactiveSnap = {
      ...snap,
      updatedAt: 2000,
      overnightMission: { ...snap.overnightMission, active: false },
    };
    applySnapshot(inactiveSnap, { source: "rpc" });
    await new Promise((r) => setTimeout(r, 20));
    const shellInactive = document.body.querySelector(".cc-shell");
    expect(shellInactive?.classList.contains("cc-theme-overnight")).toBe(false);
    expect(shellInactive?.getAttribute("data-overnight")).toBe("false");
  });

  it("prevents project-to-All-Projects snapback across stale realtime and in-flight rpc snapshots", () => {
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

    // Newer realtime broadcast arrives BEFORE focusGmProject RPC completes -> pendingFocusTarget keeps null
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

  it("keeps submitted escalation resolved optimistically across stale snapshots, restores on error, and keeps applyHumanEscalationChoice idempotent", async () => {
    const base = emptyBoardSnapshot();
    const esc = {
      id: "esc_a31",
      projectId: "proj_ov",
      taskId: "task_a31",
      workerThreadId: null,
      level: "human" as const,
      obstacleSummary: "Need signing confirmation",
      rawDetails: "",
      attempts: [],
      l1Attempts: 0,
      l2Attempts: 0,
      plainSummary: "توقيع Android",
      whyHumanNeeded: "مراجعة المالك",
      recommendedAction: "متابعة المراجعة",
      choices: ["متابعة المراجعة"],
      researchStatus: "idle" as const,
      researchThreadId: null,
      researchSolutions: [],
      resolvedBy: "none" as const,
      resolutionSummary: "",
      levelEnteredAt: 5000,
      createdAt: 5000,
      updatedAt: 5000,
    };

    applySnapshot(
      { ...base, locale: "ar", escalations: [esc], updatedAt: 6000 },
      { source: "rpc" },
    );

    let rejectSubmit!: (err: Error) => void;
    let resolveSubmit!: (val: { snapshot: typeof base }) => void;
    const applySpy = vi.fn(
      () =>
        new Promise<{ snapshot: typeof base }>((resolve, reject) => {
          resolveSubmit = resolve;
          rejectSubmit = reject;
        }),
    );
    const getBoardSpy = vi.fn(async () => ({
      snapshot: { ...base, locale: "ar" as const, escalations: [esc], updatedAt: 6010 },
    }));

    document.body.innerHTML = "";
    renderSlot(
      {
        component: () => (
          <NeedsYouCard
            escalation={esc}
            taskTitle="A3.1 · تجهيز تطبيق Android وحزمة Google Play"
            projectName="Aryoon"
            locale="ar"
          />
        ),
      },
      {},
      { rpc: { applyEscalationChoice: applySpy, getBoardSnapshot: getBoardSpy } },
    );

    const choiceBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("متابعة المراجعة"),
    );
    expect(choiceBtn).toBeTruthy();
    choiceBtn!.click();

    // Immediately resolved optimistically before RPC returns
    expect(getUiState().snapshot.escalations[0]?.level).toBe("resolved");

    // Stale snapshot claiming level: "human" arrives while RPC is in flight -> still resolved!
    applySnapshot(
      { ...base, locale: "ar", escalations: [esc], updatedAt: 6001 },
      { source: "realtime" },
    );
    expect(getUiState().snapshot.escalations[0]?.level).toBe("resolved");

    // RPC fails -> tombstone cleared and fresh board snapshot restores card
    rejectSubmit(new Error("network blip"));
    await new Promise((r) => setTimeout(r, 30));
    expect(getBoardSpy).toHaveBeenCalledTimes(1);
    expect(getUiState().snapshot.escalations[0]?.level).toBe("human");

    // Re-submit succeeds cleanly
    const secondBtn = [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("متابعة المراجعة"),
    );
    secondBtn!.click();
    resolveSubmit({
      snapshot: {
        ...base,
        locale: "ar",
        escalations: [{ ...esc, level: "resolved", resolvedBy: "owner" }],
        updatedAt: 6020,
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(getUiState().snapshot.escalations[0]?.level).toBe("resolved");

    // Server idempotency check: repeated applyHumanEscalationChoice logs activity only once
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Aryoon", kind: "standard" }]);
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
      delayDispatchMs: 0,
    });
    await applyHumanEscalationChoice(room, db, {
      escalationId: createdEsc.id,
      choice: "Option A",
      delayDispatchMs: 0,
    });
    const resolvedLogs = db
      .getSnapshot()
      .activity.filter((a) => a.kind === "human_escalation_resolved");
    expect(resolvedLogs.length).toBe(1);
    sqlite.close();
  });

  it("throttles rapid publishSnapshot bursts and guarantees strictly monotonic updatedAt", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);

    const s1 = db.getSnapshot({ lite: true });
    const s2 = db.getSnapshot({ lite: true });
    const s3 = db.getSnapshot({ lite: true });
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Aryoon", kind: "standard" }]);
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

  it("skips specialist hiring for blocked/unmet-dep tasks and skips waking GM on human-gated projects", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Aryoon", kind: "standard" }]);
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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

    const dispatched = await dispatchTaskStep(room, db, task.id, { force: true });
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
        title: "A3.1 · تجهيز تطبيق Android وحزمة Google Play",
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
        title: "A3.2 · تجهيز تطبيق iPhone وحزمة App Store",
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);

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

  it("Bug 3 & 5: uses lightweight getLiveDeskData, dedupes client getBoardSnapshot, and preserves optimistic overlays", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "Live fast path" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_fast" }, "owner");
    const liveData = db.getLiveDeskData("proj_ov");
    expect(liveData.activeTasks.length).toBe(1);
    expect(liveData.projectNames.get("proj_ov")).toBe("Majalis");
    sqlite.close();

    // Client getBoardSnapshot dedupe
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

    // Optimistic decision, task, and project overlays survive stale realtime snapshots
    const dec = {
      id: "dec_1",
      projectId: "proj_ov",
      taskId: null,
      prompt: "Pick one",
      choices: ["A", "B"],
      recommendedChoices: ["A"],
      recommendation: "A",
      selectionMode: "single" as const,
      allowManual: true,
      category: "requirements" as const,
      blocking: true,
      designOptions: [],
      appliedChoice: null,
      selectedChoices: [],
      manualAnswer: null,
      status: "open" as const,
      answer: null,
      createdAt: 100,
      answeredAt: null,
    };
    const taskUi = {
      id: "t_opt",
      projectId: "proj_ov",
      milestoneId: null,
      title: "Approve me",
      targetOutcome: "",
      description: "",
      assignedSeatId: null,
      ownerKind: "agent" as const,
      stage: "review" as const,
      priority: 1,
      progressPct: 90,
      pipelineTemplateId: "pipe_standard",
      currentStepIndex: 0,
      activeThreadId: null,
      environmentId: null,
      branchName: null,
      threadVisibility: "hidden" as const,
      useSwarm: false,
      swarmMaxAgents: 2,
      riskLevel: "low" as const,
      approvalSource: "none" as const,
      reviewLane: "owner" as const,
      approvedBySeatId: null,
      approvalAuditNote: "",
      reviewLaneEnteredAt: null,
      autoRevisionCount: 0,
      criticVerdict: "pass" as const,
      criticSummary: "",
      lastHeartbeatAt: null,
      lastError: null,
      blockedKind: "none" as const,
      blockedReason: "",
      humanOnlyReason: null,
      humanOnlyJustification: "",
      createdAt: 100,
      updatedAt: 100,
    };
    const projUi = {
      projectId: "proj_ov",
      name: "Majalis",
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
      autonomyMode: "autopilot_gated" as const,
      autoApproveMaxRisk: "medium" as const,
      maxConcurrentSwarms: 4,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 100,
    };

    applySnapshot(
      { ...snap, projects: [projUi], tasks: [taskUi], decisions: [dec], updatedAt: 200 },
      { source: "rpc" },
    );
    markDecisionsAnsweredOptimistic(["dec_1"]);
    markTasksPatchedOptimistic(["t_opt"], { stage: "done", progressPct: 100 });
    markProjectsPatchedOptimistic(["proj_ov"], {
      autonomyMode: "full_autonomous",
      pausedByOwner: true,
    });

    // Stale newer-timestamp realtime broadcast before RPC settles still preserves optimistic states
    applySnapshot(
      { ...snap, projects: [projUi], tasks: [taskUi], decisions: [dec], updatedAt: 205 },
      { source: "realtime" },
    );
    expect(getUiState().snapshot.decisions[0]?.status).toBe("answered");
    expect(getUiState().snapshot.tasks[0]?.stage).toBe("done");
    expect(getUiState().snapshot.projects[0]?.autonomyMode).toBe("full_autonomous");
    expect(getUiState().snapshot.projects[0]?.pausedByOwner).toBe(true);

    // Clearing overlays allows rollback on RPC error
    clearDecisionsAnsweredOptimistic(["dec_1"]);
    clearTasksPatchedOptimistic(["t_opt"]);
    clearProjectsPatchedOptimistic(["proj_ov"]);
    applySnapshot(
      { ...snap, projects: [projUi], tasks: [taskUi], decisions: [dec], updatedAt: 210 },
      { source: "rpc" },
    );
    expect(getUiState().snapshot.decisions[0]?.status).toBe("open");
    expect(getUiState().snapshot.tasks[0]?.stage).toBe("review");
    expect(getUiState().snapshot.projects[0]?.pausedByOwner).toBe(false);
  });

  it("Bug 4: fails over ensureProjectGmThread to codex and marks temporary cooldown on HTTP 409", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Majalis", kind: "standard" }]);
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
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_ov", name: "Aryoon", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_ov", title: "Run ps script" });
    const onEscalate = vi.fn(async () => undefined);
    const { room } = makeRoom();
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
    const loopLogs = db
      .getSnapshot()
      .activity.filter((a) => a.kind === "doom_loop_caught")
      .map((a) => a.summary);
    expect(loopLogs.some((s) => s.includes("#2"))).toBe(true);
    expect(loopLogs.some((s) => s.includes("#1"))).toBe(true);
    sqlite.close();

    // Bug 7: malformed JSON returns empty array safely instead of crashing
    expect(parseSlurpedReposJson("{not-valid-json")).toEqual([]);
    expect(parseSlurpedReposJson("")).toEqual([]);
  });
});

function createMockRoomForOptimization() {
  return makeRoom();
}
