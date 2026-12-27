// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  clearPhonePushCooldowns,
  sendPhonePushAlert,
} from "../src/server/phone-push";
import {
  clearCostGovernorState,
  recordThreadUsageAndCheckBudget,
} from "../src/server/cost-governor";
import {
  discoverHostCapabilities,
  resetCapabilityCacheForTest,
} from "../src/server/capability-registry";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import {
  getLiveDeskSnapshot,
  migrateLegacyDependencyHolds,
  stopThreadTree,
} from "../src/server/orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import {
  DEFAULT_PHONE_PUSH_SETTINGS,
  defaultCapabilityPolicyForMode,
  emptyBoardSnapshot,
} from "../src/shared/model";
import {
  getAwarenessState,
  pushAwarenessEvent,
} from "../src/app/notifications-store";
import { LiveTakeoverTray } from "../src/app/LiveTakeoverTray";
import { ScorecardPanel } from "../src/app/ScorecardPanel";
import { CapabilitiesHub } from "../src/app/CapabilitiesHub";
import { ReviewDrawer } from "../src/app/ReviewDrawer";

describe("AI Agent Orchestration v4.0 — Waves A + B + C", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearPhonePushCooldowns();
    clearCostGovernorState();
    resetCapabilityCacheForTest();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeDb(mode: "supervised" | "full_autonomous" = "full_autonomous") {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      autonomyMode: mode,
      autopilotEnabled: true,
      autoAdvancePipeline: true,
    });
    return db;
  }

  function makeRoom(overrides?: Record<string, unknown>) {
    return {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: { list: vi.fn(async () => []) },
        cloudroom: {
          connectors: vi.fn(async () => ({ connectors: [], catalog: [] })),
          phonePush: vi.fn(async () => ({ ok: true })),
          localModels: vi.fn(async () => ({
            models: [{ id: "qwen2.5-coder:7b", label: "Qwen 2.5 Coder 7B", engine: "ollama" }],
          })),
        },
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId.slice(-4)}`,
            status: "active",
            model: "gemini-2.5-pro",
            createdAt: Date.now() - 45_000,
          })),
          stop: vi.fn(async () => ({ ok: true })),
          send: vi.fn(async () => ({ ok: true })),
          experimental_listDescendants: vi.fn(async () => ({
            threads: [{ threadId: "th_root", descendantIds: ["th_child_1", "th_child_2"] }],
          })),
        },
        skills: { list: vi.fn(async () => []) },
        projects: { list: vi.fn(async () => [{ id: "proj_atlas", name: "Atlas" }]) },
        ...(overrides?.sdk as Record<string, unknown> | undefined),
      },
      ...overrides,
    } as unknown as Parameters<typeof stopThreadTree>[0];
  }

  it("Wave A1: stops full Swarm child tree and enriches descendant metadata in getLiveDeskSnapshot", async () => {
    const db = makeDb();
    const room = makeRoom();
    const task = db.createTask({
      projectId: "proj_atlas",
      title: "Build dashboard telemetry",
      ownerKind: "agent",
      assignedSeatId: "seat_builder",
    });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "th_root" }, "owner");

    const desk = await getLiveDeskSnapshot(room, db, "proj_atlas");
    expect(desk.activeSwarms).toHaveLength(1);
    expect(desk.activeSwarms[0]!.descendants).toHaveLength(2);
    expect(desk.activeSwarms[0]!.descendants[0]!.threadId).toBe("th_child_1");
    expect(desk.activeSwarms[0]!.descendants[0]!.model).toBe("gemini-2.5-pro");

    const stopped = await stopThreadTree(room, "th_root");
    expect(stopped).toHaveLength(3);
    expect(new Set(stopped)).toEqual(new Set(["th_root", "th_child_1", "th_child_2"]));
    expect((room.sdk.threads.stop as ReturnType<typeof vi.fn>).mock.calls.length).toBe(3);
  });

  it("Wave A2: truncates lite snapshot evidence, preserves full DB details, and prunes old logs", () => {
    const db = makeDb();
    const task = db.createTask({
      projectId: "proj_atlas",
      title: "Inspect report payload",
      ownerKind: "agent",
    });
    const longDetails = "X".repeat(900);
    db.addEvidence({
      taskId: task.id,
      kind: "report",
      summary: "Large report",
      details: longDetails,
    });

    const lite = db.getSnapshot({ lite: true });
    expect(lite.evidence[0]!.details.length).toBeLessThanOrEqual(240);
    const full = db.listEvidenceForTask(task.id);
    expect(full[0]!.details.length).toBe(900);

    db.logActivity({
      projectId: "proj_atlas",
      taskId: task.id,
      actorSeatId: "seat_gm",
      kind: "note",
      summary: "Recent activity",
    });
    // Seed 505 older rows directly so pruneOldOperationalRecords() (LIMIT 500) trims them deterministically.
    const oldTs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const rawDb = (db as unknown as { db?: Database.Database }).db;
    if (rawDb) {
      const stmt = rawDb.prepare(
        "INSERT INTO activity_log (id, project_id, task_id, actor_seat_id, kind, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      for (let i = 0; i < 505; i += 1) {
        stmt.run(`act_old_${i}`, "proj_atlas", task.id, "seat_gm", "note", `Old log ${i}`, oldTs + i);
      }
    }
    const pruned = db.pruneOldOperationalRecords();
    if (rawDb) {
      expect(pruned.prunedActivity).toBeGreaterThanOrEqual(5);
    }
    expect(db.getSnapshot().activity.some((a) => a.summary === "Recent activity")).toBe(true);
  });

  it("Wave A3: enforces default Phone Push policy (urgent ON, milestone OFF), cooldown, and awareness kinds", async () => {
    const db = makeDb();
    const room = makeRoom();
    const pushMock = room.sdk.cloudroom.phonePush as ReturnType<typeof vi.fn>;

    expect(db.getPhonePushSettings()).toEqual(DEFAULT_PHONE_PUSH_SETTINGS);
    expect(db.getPhonePushSettings().onMilestone).toBe(false);

    // Milestone disabled by default (Decision 2. أ).
    const msRes = await sendPhonePushAlert(room, db, {
      category: "milestone",
      threadId: "th_atlas_1",
      title: "Milestone done",
      text: "Atlas done",
      now: 1_000_000,
    });
    expect(msRes.sent).toBe(false);
    expect(pushMock).not.toHaveBeenCalled();

    // Takeover enabled by default, then deduped within 60s cooldown.
    const tko1 = await sendPhonePushAlert(room, db, {
      category: "takeover",
      threadId: "th_atlas_1",
      title: "Takeover needed",
      text: "Manual login step",
      now: 1_000_000,
    });
    const tko2 = await sendPhonePushAlert(room, db, {
      category: "takeover",
      threadId: "th_atlas_1",
      title: "Takeover needed again",
      text: "Duplicate alert",
      now: 1_020_000,
    });
    expect(tko1.sent).toBe(true);
    expect(tko2.sent).toBe(false);
    expect(tko2.reason).toBe("cooldown");
    expect(pushMock).toHaveBeenCalledTimes(1);

    // Awareness store preserves takeover & interaction kinds.
    pushAwarenessEvent(
      { kind: "takeover", projectId: "proj_atlas", title: "Login needed" },
      { skipSound: true },
    );
    pushAwarenessEvent(
      { kind: "interaction", projectId: "proj_atlas", title: "Approve command" },
      { skipSound: true },
    );
    const kinds = getAwarenessState().items.slice(0, 2).map((i) => i.kind);
    expect(kinds).toContain("takeover");
    expect(kinds).toContain("interaction");
  });

  it("Wave A4: migrates legacy gm_dependency_hold tasks into DAG dependsOn and unblocks ready tasks", async () => {
    const db = makeDb();
    const room = makeRoom();
    const t1 = db.createTask({
      projectId: "proj_atlas",
      title: "T1.1 — Core API ready",
      ownerKind: "agent",
    });
    const t2 = db.createTask({
      projectId: "proj_atlas",
      title: "T1.2 — Hook dashboard to API",
      ownerKind: "agent",
    });
    const t3 = db.createTask({
      projectId: "proj_atlas",
      title: "T1.3 — Independent docs polish",
      ownerKind: "agent",
    });
    db.updateTask(
      t2.id,
      {
        stage: "blocked",
        blockedKind: "gm_dependency_hold",
        blockedReason: "Waiting on T1.1 to finish first",
      },
      "owner",
    );
    db.updateTask(
      t3.id,
      {
        stage: "blocked",
        blockedKind: "gm_dependency_hold",
        blockedReason: "Legacy hold without unresolved sibling code",
      },
      "owner",
    );

    const res = await migrateLegacyDependencyHolds(room, db, "proj_atlas");
    expect(res.migratedCount).toBe(2);
    expect(res.unblockedCount).toBeGreaterThanOrEqual(1);
    const refreshedT2 = db.getTask(t2.id)!;
    expect(refreshedT2.dependsOn).toContain(t1.id);
    expect(refreshedT2.stage).toBe("backlog");
    expect(db.getTask(t3.id)!.blockedKind).toBe("none");
  });

  it("Wave B: enforces FinOps soft alert / hard auto-pause, suggests local fallback, and runs scheduled QA", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v4-qa-"));
    tempDirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "atlas-app", scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf8",
    );

    const db = makeDb();
    db.updateProjectProfile({
      projectId: "proj_atlas",
      sourcePath: dir,
      verifyCommands: ["node -e \"process.exit(0)\""],
      budgetPolicy: {
        dailyTokenLimit: 100_000,
        softAlertPct: 80,
        hardPauseOnCap: true,
      },
      scheduledQaIntervalHours: 6,
    });
    const room = makeRoom();

    const soft = await recordThreadUsageAndCheckBudget(room, db, {
      projectId: "proj_atlas",
      threadId: "th_cost_1",
      modelKey: "gemini-2.5-pro",
      totalTokens: 85_000,
      now: Date.now(),
    });
    expect(soft.softAlerted).toBe(true);
    expect(soft.hardPaused).toBe(false);

    const hard = await recordThreadUsageAndCheckBudget(room, db, {
      projectId: "proj_atlas",
      threadId: "th_cost_1",
      modelKey: "gemini-2.5-pro",
      totalTokens: 105_000,
      now: Date.now(),
    });
    expect(hard.hardPaused).toBe(true);
    expect(db.getProject("proj_atlas")!.pausedByOwner).toBe(true);
    expect(db.getCostSummary("proj_atlas").todayTokens).toBe(105_000);

    // Local fallback suggestion when all configured cloud providers are blocked.
    await discoverHostCapabilities(room, { force: true });
    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation",
      modelMode: "custom",
      modelPool: [{ providerId: "prov_cloud", model: "cloud-1", reasoningLevel: "medium" }],
      scope: "global",
    });
    db.upsertProviderHealth({
      providerId: "prov_cloud",
      status: "blocked",
      usedPercent: 100,
      resetsAtMs: Date.now() + 3_600_000,
      reason: "Rate limit",
      updatedAt: Date.now(),
    });
    const route = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_atlas",
      riskLevel: "low",
      attemptIndex: 0,
      allowLocalFallback: true,
    });
    expect(route.localFallbackSuggested).toBe(true);

    // Unpause briefly and confirm watchdog runs scheduled QA verification & sets timestamp.
    db.updateProjectProfile({ projectId: "proj_atlas", pausedByOwner: false });
    await runWatchdogSweep(room, db);
    expect(db.getProject("proj_atlas")!.lastScheduledQaAt).not.toBeNull();
  });

  it("Wave C UI: renders LiveTakeoverTray, ScorecardPanel, CapabilitiesHub & ReviewDrawer in Arabic RTL with 0-9 numerals and 0 nested buttons", () => {
    const db = makeDb();
    db.updateProjectProfile({
      projectId: "proj_atlas",
      sourcePath: "D:/Atlas",
      ultimateGoal: "Launch Atlas v4",
      mergePolicy: "auto_local",
      verifyCommands: ["npm test"],
      budgetPolicy: { dailyTokenLimit: 200_000, softAlertPct: 80, hardPauseOnCap: true },
      scheduledQaIntervalHours: 12,
    });
    const createdTask = db.createTask({
      projectId: "proj_atlas",
      title: "إضافة لوحة الميزانية",
      description: "عرض استهلاك الرموز",
      targetOutcome: "عرض واضح",
      ownerKind: "agent",
      assignedSeatId: "seat_builder",
      riskLevel: "low",
      useSwarm: true,
      swarmMaxAgents: 3,
    });
    db.updateTask(
      createdTask.id,
      {
        stage: "review",
        reviewLane: "owner",
        currentStepIndex: 2,
        activeThreadId: "th_atlas_1",
        environmentId: "env_1",
        branchName: "feat/budget",
        criticVerdict: "pass",
        criticSummary: "All checks passed",
        lastExecutionReceipt: {
          capturedAt: Date.now(),
          commands: [{ command: "npm test", exitCode: 0, durationMs: 850, source: "harness" }],
          changedFiles: ["src/app/ScorecardPanel.tsx"],
          harnessPassed: true,
          harnessSummary: "All 1 deterministic check(s) passed.",
        },
        handoffPackets: [
          {
            stepName: "Implement",
            stepIndex: 1,
            targetFiles: [],
            changedFiles: ["src/app/ScorecardPanel.tsx"],
            acceptanceCriteria: [],
            verifyCommands: ["npm test"],
            commandsRun: ["npm test"],
            criteriaResults: [],
            risks: [],
            summary: "Implemented FinOps meter cleanly.",
            createdAt: Date.now(),
          },
        ],
      },
      "owner",
    );

    const snap = db.getSnapshot();
    const project = snap.projects[0]!;
    const task = snap.tasks.find((t) => t.id === createdTask.id)!;
    snap.costSummary = {
      todayTokens: 120_000,
      totalTokens: 540_000,
      estimatedCredits: 1.45,
      dailyLimit: 200_000,
      budgetUsedPct: 60,
      byModel: [{ modelKey: "gemini-2.5-pro", totalTokens: 120_000, estimatedCredits: 1.45 }],
    };
    snap.capabilities = {
      hostId: "host_1",
      hostName: "Atlas-PC",
      platform: "win32",
      maxPermissionMode: "full",
      browserWindowAvailable: true,
      browserInstanceId: "inst_1",
      browserGeneration: "gen_1",
      browserHarnessInstalled: true,
      computerUseRunning: false,
      computerUseActiveThreadIds: [],
      skillCount: 12,
      keySkills: ["browser-harness"],
      availablePluginClis: ["forage"],
      connectors: [],
      connectorCatalog: [],
      localModels: [{ id: "qwen2.5-coder:7b", label: "Qwen 2.5 Coder 7B", engine: "ollama" }],
      refreshedAt: Date.now(),
    };

    const opts = {
      pluginId: "command-center",
      rpc: {
        getTaskEvidenceDetails: () => ({ evidence: [] }),
        getCapabilitiesAndPolicies: () => ({ capabilities: snap.capabilities, snapshot: snap }),
      },
    };

    const trayView = renderSlot(
      { component: LiveTakeoverTray },
      {
        pendingInteractions: [],
        takeovers: [
          {
            id: "tko_1",
            taskId: task.id,
            projectId: "proj_atlas",
            threadId: "th_atlas_1",
            kind: "browser_auth",
            status: "waiting_human",
            summary: "تسجيل الدخول لبوابة الاختبار",
            instructionsAr: "أكمل الدخول ثم اضغط استئناف.",
            instructionsEn: "Complete login then click resume.",
            targetUrl: "https://example.com",
            browserTabId: null,
            desktopAppName: null,
            terminalId: null,
            interactionId: null,
            originalVisibility: "hidden",
            ownerNote: "",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            resolvedAt: null,
          },
        ],
        locale: "ar",
        onInspectTask: () => undefined,
      },
      opts,
    );
    const scoreView = renderSlot(
      { component: ScorecardPanel },
      { snapshot: snap, selectedProject: project, locale: "ar" },
      opts,
    );
    const hubView = renderSlot(
      { component: CapabilitiesHub },
      {
        project,
        capabilities: snap.capabilities,
        phonePushSettings: DEFAULT_PHONE_PUSH_SETTINGS,
        locale: "ar",
      },
      opts,
    );
    const drawerView = renderSlot(
      { component: ReviewDrawer },
      {
        task,
        project,
        seat: null,
        subtasks: [],
        evidence: [],
        pipeline: null,
        locale: "ar",
      },
      opts,
    );

    const combinedText = [
      trayView.container.textContent ?? "",
      scoreView.container.textContent ?? "",
      hubView.container.textContent ?? "",
      drawerView.container.textContent ?? "",
    ].join(" ");
    expect(combinedText).toContain("تسجيل الدخول لبوابة الاختبار");
    expect(combinedText).toContain("استهلاك الرموز والميزانية (FinOps)");
    expect(combinedText).toContain("إشعارات الجوال الفورية (Phone Push)");
    expect(combinedText).toContain("Qwen 2.5 Coder 7B (ollama)");
    expect(combinedText).toContain("إيصال التحقق الحتمي والتسليم");
    expect(combinedText).toContain("تحقق حتمي الآن");
    expect(combinedText).toContain("دمج الآن");
    expect(combinedText).not.toMatch(/[\u0660-\u0669\u06F0-\u06F9]/);
    expect(
      trayView.container.querySelectorAll("button button").length +
        scoreView.container.querySelectorAll("button button").length +
        hubView.container.querySelectorAll("button button").length +
        drawerView.container.querySelectorAll("button button").length,
    ).toBe(0);

    trayView.lifecycle.unmount();
    scoreView.lifecycle.unmount();
    hubView.lifecycle.unmount();
    drawerView.lifecycle.unmount();
  });
});
