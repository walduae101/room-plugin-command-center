import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { CommandCenterDb } from "../src/server/db";
import {
  applyHumanEscalationChoice,
  undoEscalationChoice,
} from "../src/server/escalations";
import {
  checkOwnerDirectiveStopGuard,
  formatOwnerDirectivesForPrompt,
  recordAndSyncOwnerDirective,
} from "../src/server/owner-directives";
import { buildProjectTeamStatus } from "../src/server/team-orchestrator";
import { formatGmInstructions } from "../src/shared/model";

function createTestDb(): CommandCenterDb {
  return new CommandCenterDb(new Database(":memory:"));
}

function makeRoom(threadStatuses: Record<string, string> = {}) {
  const sendCalls: Array<{ threadId: string; mode?: string; text: string }> = [];
  const spawnCalls: Array<{ prompt?: string }> = [];
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: {
        list: vi.fn(async () => [{ id: "proj_siraj", name: "Siraj", kind: "standard" }]),
      },
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          status: threadStatuses[threadId] ?? "idle",
          providerId: "claude-code",
          lastTurnModel: "claude-opus-5-5[1m]",
          archivedAt: null,
          deletedAt: null,
        })),
        send: vi.fn(
          async (args: {
            threadId: string;
            mode?: string;
            input: Array<{ text: string }>;
          }) => {
            sendCalls.push({
              threadId: args.threadId,
              mode: args.mode,
              text: args.input[0]?.text ?? "",
            });
          },
        ),
        spawn: vi.fn(async (args: { prompt?: string }) => {
          spawnCalls.push(args);
          return { id: `thr_worker_${spawnCalls.length}`, environmentId: "env_1" };
        }),
        stop: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        output: vi.fn(async () => ({ output: "" })),
        interactions: { list: vi.fn(async () => []) },
      },
      plugins: { callRpc: vi.fn(async () => null) },
      system: {
        providerStates: vi.fn(async () => ({ providers: [] })),
        usageLimits: vi.fn(async () => ({})),
      },
      providers: { models: vi.fn(async () => ({})), list: vi.fn(async () => []) },
      cloudroom: { status: vi.fn(async () => ({ ready: true, planUsage: null })) },
    },
  } as unknown as RoomPluginApi;
  return { room, sendCalls, spawnCalls };
}

describe("v1.0.9 — Authoritative Owner Directives Ledger, GM Sync & Anti-Override Guard", () => {
  it("records Siraj S2.1a escalation resume click, clears gm_dependency_hold, steers busy Exec GM (not idle Proj GM), and surfaces in prompts & team status", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_siraj", name: "Siraj", kind: "standard" }]);
    db.setGmThreadId("thr_exec_gm_busy");
    db.updateProjectProfile({
      projectId: "proj_siraj",
      gmThreadId: "thr_proj_gm_idle",
      autonomyMode: "full_autonomous",
    });

    const task = db.createTask({
      projectId: "proj_siraj",
      title: "S2.1a · Isolate report writers",
      assignedSeatId: "seat_builder",
    });
    db.updateTask(task.id, {
      stage: "blocked",
      blockedKind: "gm_dependency_hold",
      blockedReason: "Older pause hold",
    });

    // Simulate older answered pause decision before owner clicked Resume on escalation.
    const oldDec = db.askDecision({
      projectId: "proj_siraj",
      taskId: task.id,
      prompt: "Pause permissions test?",
      choices: ["Pause", "Continue"],
    });
    db.answerDecision(oldDec.id, "إبقاء اختبار الصلاحيات معلّقًا حتى أطلب استئنافه");

    const esc = db.createEscalation({
      projectId: "proj_siraj",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Permissions check held",
    });
    const siblingEsc = db.createEscalation({
      projectId: "proj_siraj",
      taskId: task.id,
      level: "project_gm",
      obstacleSummary: "Duplicate stale L1 obstacle",
    });

    const { room, sendCalls, spawnCalls } = makeRoom({
      thr_exec_gm_busy: "running",
      thr_proj_gm_idle: "idle",
    });

    await applyHumanEscalationChoice(room, db, {
      escalationId: esc.id,
      choice: "حل العائق المباشر واستئناف التنفيذ",
      delayDispatchMs: 0,
    });

    // Task hold flags cleared cleanly.
    const freshTask = db.getTask(task.id)!;
    expect(freshTask.blockedKind).toBe("none");
    expect(freshTask.blockedReason).toBe("");
    // Sibling open escalation closed as superseded.
    expect(db.getEscalation(siblingEsc.id)?.level).toBe("resolved");
    // Busy Exec GM got steered; idle Project GM was NOT woken up.
    const execSteers = sendCalls.filter((c) => c.threadId === "thr_exec_gm_busy");
    expect(execSteers.length).toBeGreaterThanOrEqual(1);
    expect(execSteers[0]?.mode).toBe("steer");
    expect(execSteers[0]?.text).toContain("AUTHORITATIVE OWNER DIRECTIVE");
    expect(sendCalls.some((c) => c.threadId === "thr_proj_gm_idle")).toBe(false);
    // Worker feedback carries directive ID.
    expect(spawnCalls[0]?.prompt ?? "").toContain("SUPERSEDES EARLIER PAUSES/HOLDS");

    // GM prompt & team status surface the directive.
    const digest = formatOwnerDirectivesForPrompt(db, { projectId: "proj_siraj" });
    expect(digest).toContain("escalation_choice");
    const gmPrompt = formatGmInstructions(db.getSnapshot(), "proj_siraj", "", "", digest);
    expect(gmPrompt).toContain("Owner Authority Rule");
    expect(gmPrompt).toContain("escalation_choice");

    const teamStatus = buildProjectTeamStatus(db, "proj_siraj") as unknown as {
      recentOwnerDirectives: Array<{ actionKind: string; taskId: string | null }>;
    };
    expect(teamStatus.recentOwnerDirectives[0]?.actionKind).toBe("escalation_choice");
    expect(teamStatus.recentOwnerDirectives[0]?.taskId).toBe(task.id);
  });

  it("blocks blind GM stop/defer via checkOwnerDirectiveStopGuard until acknowledgedOwnerDirectiveId matches", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_siraj", name: "Siraj", kind: "standard" }]);
    const task = db.createTask({
      projectId: "proj_siraj",
      title: "S2.1a",
      assignedSeatId: "seat_builder",
    });
    const { room } = makeRoom();
    const directive = await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_siraj",
      taskId: task.id,
      sourceKind: "escalation",
      sourceId: "esc_1",
      actionKind: "escalation_choice",
      summary: "حل العائق المباشر واستئناف التنفيذ",
    });

    const blocked = checkOwnerDirectiveStopGuard(db, { taskId: task.id });
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) {
      expect(blocked.errorMessage).toContain("OWNER_DIRECTIVE_SUPERSEDES");
      expect(blocked.errorMessage).toContain(directive.id);
    }

    const wrongAck = checkOwnerDirectiveStopGuard(db, {
      taskId: task.id,
      acknowledgedOwnerDirectiveId: "odir_wrong",
    });
    expect(wrongAck.blocked).toBe(true);

    const allowed = checkOwnerDirectiveStopGuard(db, {
      taskId: task.id,
      acknowledgedOwnerDirectiveId: directive.id,
    });
    expect(allowed.blocked).toBe(false);

    // Genuine NEW post-directive human wall (keystore password) is ALLOWED without ack.
    const newHumanWallAllowed = checkOwnerDirectiveStopGuard(db, {
      taskId: task.id,
      contextKind: "escalate_human",
      escalationId: "esc_new_keystore",
      escalationCreatedAt: directive.createdAt + 1000,
      escalationText: "Need signing password\nOnly owner has keystore password",
      isGenuineHumanWall: true,
    });
    expect(newHumanWallAllowed.blocked).toBe(false);

    // Fake "conflicting owner signals" re-escalation stays strictly BLOCKED.
    const fakeConflictBlocked = checkOwnerDirectiveStopGuard(db, {
      taskId: task.id,
      contextKind: "escalate_human",
      escalationId: "esc_fake_conflict",
      escalationCreatedAt: directive.createdAt + 1000,
      escalationText: "تعارضت إشارتان منك حول آخر 10% من سراج",
      isGenuineHumanWall: true,
      acknowledgedOwnerDirectiveId: directive.id,
    });
    expect(fakeConflictBlocked.blocked).toBe(true);
    if (fakeConflictBlocked.blocked) {
      expect(fakeConflictBlocked.errorMessage).toContain("OWNER_DIRECTIVE_SUPERSEDES");
    }

    // Re-escalating the SAME escalation ID that the owner already answered stays BLOCKED.
    const sameEscBlocked = checkOwnerDirectiveStopGuard(db, {
      taskId: task.id,
      contextKind: "escalate_human",
      escalationId: "esc_1",
      escalationCreatedAt: directive.createdAt + 1000,
      escalationText: "Need signing password",
      isGenuineHumanWall: true,
    });
    expect(sameEscBlocked.blocked).toBe(true);
  });

  it("unlocks guard when owner undoes escalation choice or clicks Stop / Pause", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_siraj", name: "Siraj", kind: "standard" }]);
    const task = db.createTask({
      projectId: "proj_siraj",
      title: "S2.1a",
      assignedSeatId: "seat_builder",
    });
    const esc = db.createEscalation({
      projectId: "proj_siraj",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Hold",
    });
    const { room } = makeRoom();

    await applyHumanEscalationChoice(room, db, {
      escalationId: esc.id,
      choice: "Resume now",
      delayDispatchMs: 5000,
    });
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(true);

    await undoEscalationChoice(room, db, esc.id);
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(false);

    // Resume then owner manual stop -> stop supersedes resume and unlocks guard.
    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_siraj",
      taskId: task.id,
      sourceKind: "manual_dispatch",
      sourceId: task.id,
      actionKind: "manual_dispatch",
      summary: "Owner resumed",
    });
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(true);

    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_siraj",
      taskId: task.id,
      sourceKind: "manual_stop",
      sourceId: task.id,
      actionKind: "stop_agent",
      summary: "Owner stopped task",
    });
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(false);
  });
});
