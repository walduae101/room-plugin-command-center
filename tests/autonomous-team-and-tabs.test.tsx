// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  buildNumberedAgentTabs,
  resolveSeatRoleKey,
} from "../src/shared/ui-model";
import { INSTRUCTIONS_LIMIT } from "../src/shared/model";
import {
  MAX_PEER_MSG_HOP_DEPTH,
  PEER_MSG_LIMIT_PER_WINDOW,
  buildProjectTeamStatus,
  clearTeamOrchestratorState,
  ensureTeamStaffingForProject,
  keepTeamActiveAndCollaborating,
  readPeerAgentChat,
  sendInterAgentMessage,
} from "../src/server/team-orchestrator";
import {
  GM_TOOL_NAMES,
  PROJECT_GM_TOOL_NAMES,
  SEAT_AGENT_TOOL_NAMES,
  WORKER_TOOL_NAMES,
} from "../src/server/orchestrator";

function createMockRoom() {
  const sent: Array<Record<string, unknown>> = [];
  const spawned: Array<Record<string, unknown>> = [];
  let seq = 0;
  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: {
        list: vi.fn(async () => [
          { id: "proj_a", name: "Meridian", kind: "standard" },
          { id: "proj_b", name: "Sable", kind: "standard" },
        ]),
      },
      threads: {
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          seq += 1;
          spawned.push(args);
          return makeThreadResponse({
            id: `thr_team_${seq}`,
            projectId: String(args.projectId ?? "proj_a"),
            environmentId: `env_team_${seq}`,
            title: String(args.title ?? ""),
          });
        }),
        send: vi.fn(async (args: Record<string, unknown>) => {
          sent.push(args);
          return { ok: true };
        }),
        get: vi.fn(async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_a",
            archivedAt: null,
            deletedAt: null,
            status: "idle",
          } as never),
        ),
        stop: vi.fn(async () => undefined),
        archive: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        output: vi.fn(async ({ threadId }: { threadId: string }) => ({
          output: `Output from ${threadId} with secret sk-ant-FAKEKEY123456789012345678901234567890`,
        })),
        experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        })),
      },
      environments: {
        diffFiles: vi.fn(async () => ({ files: [] })),
      },
    },
  };
  return { room: room as never, sent, spawned };
}

describe("Autonomous Active Team, Peer Messaging & Creative Agent Tabs", () => {
  afterEach(() => {
    clearTeamOrchestratorState();
    document.body.innerHTML = "";
  });

  it("numbers duplicate roles with Western digits, maps bespoke role keys, and keeps status real-data-only", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Meridian", kind: "standard" }]);
    const b2 = db.hireProjectAgent({
      projectId: "proj_a",
      name: "Builder",
      role: "Implementation Engineer",
      hireReason: "Parallel builder lane",
      hiredBy: "executive_gm",
      allowMultipleOfRole: true,
    });
    expect(b2.action).toBe("hired");

    const t1 = db.createTask({ projectId: "proj_a", title: "Task 1", assignedSeatId: "seat_builder" });
    db.updateTask(t1.id, { stage: "doing" }, "owner");
    db.setAgentSeatThread(b2.seat.id, "proj_a", "thr_b2", "fp1");
    db.addAgentMessage({
      projectId: "proj_a",
      fromSeatId: "seat_builder",
      fromName: "Builder",
      toSeatId: b2.seat.id,
      kind: "direct",
      body: "Checking routes.ts",
    });

    const snap = db.getSnapshot();
    const tabs = buildNumberedAgentTabs({
      seats: snap.seats,
      tasks: snap.tasks,
      seatThreads: snap.seatThreads ?? [],
      agentMessages: snap.agentMessages ?? [],
      projectId: "proj_a",
      locale: "ar",
    });
    const builders = tabs.filter((t) => t.roleKey === "builder");
    expect(builders).toHaveLength(2);
    expect(builders.map((b) => b.displayName)).toEqual(["Builder 1", "Builder 2"]);
    expect(builders.map((b) => b.roleIndex)).toEqual([1, 2]);
    expect(builders[0]?.liveState).toBe("working");
    expect(builders[1]?.liveState).toBe("ready");
    expect(builders[1]?.recentMessagesCount).toBe(1);

    const qaTab = tabs.find((t) => t.roleKey === "qa")!;
    expect(qaTab.roleIndex).toBeNull();
    expect(qaTab.liveState).toBe("idle");
    expect(resolveSeatRoleKey({ id: "x", isGm: false, name: "Sec", role: "Security Auditor", specialty: "" })).toBe("security");
    expect(resolveSeatRoleKey({ id: "x", isGm: false, name: "Mob", role: "Android Engineer", specialty: "" })).toBe("mobile");
    expect(resolveSeatRoleKey({ id: "x", isGm: false, name: "UX", role: "UI/UX Designer", specialty: "" })).toBe("designer");
    sqlite.close();
  });

  it("counts every Reviewer as a Reviewer, so a security expert is still hired", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous", status: "active" });
    const seat = (fields: { name: string; role: string; specialty: string }) =>
      resolveSeatRoleKey({ id: "seat_x", isGm: false, ...fields });

    expect(resolveSeatRoleKey(db.getSeat("seat_reviewer")!)).toBe("reviewer");
    expect(
      seat({ name: "مراجع كود 2", role: "Code & Quality Reviewer", specialty: "Parallel Code & Quality Reviewer lane #2" }),
    ).toBe("reviewer");
    expect(seat({ name: "Dana", role: "Code Reviewer", specialty: "Security boundaries and regressions" })).toBe("reviewer");
    expect(seat({ name: "مطوّر 3", role: "Implementation Engineer 3", specialty: "Flutter client and its tests" })).toBe("builder");
    expect(seat({ name: "باحث 2", role: "Discovery & Specs", specialty: "Parallel lane #2" })).toBe("researcher");
    expect(seat({ name: "Sam", role: "Engineer", specialty: "Android builds" })).toBe("mobile");

    db.createTask({ projectId: "proj_a", title: "Audit auth isolation between accounts" });
    await ensureTeamStaffingForProject(createMockRoom().room, db, "proj_a");
    const hired = db.getSnapshot().seats.filter((s) => s.scope === "project");
    expect(hired.map((s) => resolveSeatRoleKey(s))).toEqual(["security"]);
    sqlite.close();
  });

  it("raises maxConcurrentSwarms cap to 8 (Decision 1. ج) and handles agent_messages cascade delete/merge", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_a", name: "Meridian", kind: "standard" },
      { id: "proj_b", name: "Sable", kind: "standard" },
    ]);
    const updated = db.updateProjectProfile({
      projectId: "proj_a",
      maxConcurrentSwarms: 8,
    });
    expect(updated.maxConcurrentSwarms).toBe(8);
    expect(db.updateProjectProfile({ projectId: "proj_a", maxConcurrentSwarms: 12 }).maxConcurrentSwarms).toBe(8);

    db.addAgentMessage({
      projectId: "proj_b",
      fromSeatId: "seat_builder",
      fromName: "Builder",
      toSeatId: "seat_qa",
      body: "Ready for merge test",
    });
    db.mergeProjects({
      targetProjectId: "proj_a",
      sourceProjectIds: ["proj_b"],
      mergeGoals: false,
      hideSources: true,
    });
    expect(db.listAgentMessages({ projectId: "proj_a" }).length).toBe(1);
    db.deleteProjectCascade("proj_a");
    expect(db.listAgentMessages({ projectId: "proj_a" }).length).toBe(0);
    sqlite.close();
  });

  it("delivers peer messages immediately with anti-ping-pong rate limiting, secret redaction, and project isolation (Decision 2. أ)", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([
      { id: "proj_a", name: "Meridian", kind: "standard" },
      { id: "proj_b", name: "Sable", kind: "standard" },
    ]);
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous", status: "active" });
    const projOnlySeat = db.hireProjectAgent({
      projectId: "proj_b",
      name: "Sable Specialist",
      role: "Security Auditor",
      hireReason: "Isolation test",
      hiredBy: "executive_gm",
    }).seat;

    const { room, sent } = createMockRoom();

    // Cross-project isolation check
    await expect(
      sendInterAgentMessage(room, db, {
        projectId: "proj_a",
        fromSeatId: "seat_builder",
        toSeatId: projOnlySeat.id,
        body: "Leak attempt",
      }),
    ).rejects.toThrow("TARGET_SEAT_NOT_IN_PROJECT");

    await expect(
      readPeerAgentChat(room, db, {
        projectId: "proj_a",
        targetSeatId: projOnlySeat.id,
      }),
    ).rejects.toThrow("TARGET_SEAT_NOT_IN_PROJECT");

    // Hop depth cap
    const hopBlocked = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_builder",
      toSeatId: "seat_qa",
      body: "Too deep",
      hopDepth: MAX_PEER_MSG_HOP_DEPTH + 1,
    });
    expect(hopBlocked).toMatchObject({ ok: false, rateLimited: true });

    // Immediate delivery + secret redaction + rate limit (6 msgs / 10m)
    for (let i = 1; i <= PEER_MSG_LIMIT_PER_WINDOW; i++) {
      const ok = await sendInterAgentMessage(room, db, {
        projectId: "proj_a",
        fromSeatId: "seat_builder",
        toSeatId: "seat_qa",
        body: `Msg ${i} sk-ant-FAKEKEY123456789012345678901234567890`,
      });
      expect(ok.ok).toBe(true);
      expect(ok.deliveredThreadIds.length).toBe(1);
    }
    expect(sent.length).toBe(PEER_MSG_LIMIT_PER_WINDOW);
    const msgs = db.listAgentMessages({ projectId: "proj_a" });
    expect(msgs[0]?.body).not.toContain("FAKEKEY123456789012345678901234567890");

    const blocked7 = await sendInterAgentMessage(room, db, {
      projectId: "proj_a",
      fromSeatId: "seat_builder",
      toSeatId: "seat_qa",
      body: "Msg 7 should be blocked",
    });
    expect(blocked7).toMatchObject({ ok: false, rateLimited: true });

    // Read peer chat redacts secrets
    const readRes = await readPeerAgentChat(room, db, {
      projectId: "proj_a",
      targetSeatId: "seat_qa",
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.excerpt).not.toContain("FAKEKEY123456789012345678901234567890");

    // Team status lists active seats and messages
    const status = buildProjectTeamStatus(db, "proj_a", "seat_builder");
    expect(status.seats.length).toBeGreaterThanOrEqual(5);
    expect(status.recentMessages.length).toBeGreaterThanOrEqual(PEER_MSG_LIMIT_PER_WINDOW);
    sqlite.close();
  });

  it("auto-staffs missing specialists & numbered roles, awakens GM + seats, and avoids overlapping ownedPaths", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Meridian", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_a",
      autonomyMode: "full_autonomous",
      status: "active",
      maxConcurrentSwarms: 6,
      ultimateGoal: "Ship Android mobile app with polished UI/UX design and security audit",
    });

    const t1 = db.createTask({ projectId: "proj_a", title: "Build API module A", useSwarm: false });
    db.updateTask(t1.id, { ownedPaths: ["src/api/a.ts"] }, "owner");
    const t2 = db.createTask({ projectId: "proj_a", title: "Build API module B", useSwarm: false });
    db.updateTask(t2.id, { ownedPaths: ["src/api/b.ts"] }, "owner");
    const t3 = db.createTask({ projectId: "proj_a", title: "Build API module C", useSwarm: false });
    db.updateTask(t3.id, { ownedPaths: ["src/api/c.ts"] }, "owner");
    const t4 = db.createTask({ projectId: "proj_a", title: "Build API module D", useSwarm: false });
    db.updateTask(t4.id, { ownedPaths: ["src/api/d.ts"] }, "owner");
    const tUi = db.createTask({ projectId: "proj_a", title: "Fix RTL UI/UX layout", useSwarm: false });
    const tMob = db.createTask({ projectId: "proj_a", title: "Package Android APK", useSwarm: false });

    const quiet = db.createTask({ projectId: "proj_a", title: "Release on two phones", useSwarm: false });
    db.setTaskStartWait(quiet.id, {
      code: "held", ar: "حتى يرفع المالك التعليق", en: "until the owner says so", taskIds: [], retryAt: Date.now() + 86_400_000, asked: true,
    });

    const parked = db.createTask({ projectId: "proj_a", title: "Keep a deleted path deleted", useSwarm: false });
    db.updateTask(parked.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "بانتظار قرار مخوّل يحدد نطاق الاستئناف" }, "owner");
    const asked = db.askDecision({ projectId: "proj_a", taskId: quiet.id, prompt: "Shall the phones wait?", choices: ["Yes", "No"] });
    db.answerDecision(asked.id, "Yes, no reminder");

    const { room, sent } = createMockRoom();
    const staffing = await ensureTeamStaffingForProject(room, db, "proj_a");
    expect(staffing.hiredSeatIds.length).toBeGreaterThanOrEqual(2);

    const activeRoles = db
      .getSnapshot()
      .seats.filter((s) => !s.archived && s.scope === "project" && s.projectId === "proj_a")
      .map((s) => resolveSeatRoleKey(s));
    expect(activeRoles).toContain("designer");
    expect(activeRoles).toContain("mobile");
    expect(tUi.id).toBeTruthy();
    expect(tMob.id).toBeTruthy();

    // Ensure non-overlapping atomic claim
    const claimed = db.claimReadyTaskForSeat("proj_a", "seat_builder");
    expect(claimed).not.toBeNull();

    const alive = await keepTeamActiveAndCollaborating(room, db, "proj_a", { force: true });
    expect(alive.gmWoken).toBe(true);
    expect(alive.awakenedSeatIds.length).toBeGreaterThanOrEqual(1);
    expect(alive.kickedTaskIds.length).toBeGreaterThanOrEqual(1);
    expect(db.getProject("proj_a")?.gmThreadId).toBeTruthy();
    const supervision = sent.map((m) => JSON.stringify(m)).find((m) => m.includes("[AUTONOMOUS TEAM SUPERVISION & REVISION]"));
    expect(supervision).toBeTruthy();
    // A manager wakes an agent for a reason: every message opens a whole session.
    expect(supervision).toContain("A seat without a task may rest.");
    // A chat keeps the instructions it began with, so the rule for his answers comes along here.
    expect(supervision).toContain("Every answer here begins with 1 to 3 short sentences in everyday");
    expect(supervision).not.toMatch(/productively occupied/);
    expect(supervision).toContain("NOBODY ASKED THE OWNER: 2 task(s)");
    expect(supervision).toContain(`- ${parked.id} Keep a deleted path deleted`);
    expect(supervision).toContain(`- ${quiet.id} Release on two phones`);
    // His earlier answer stands there with its id: a manager once searched the whole project for it.
    expect(supervision).toContain(`- ${asked.id} for ${quiet.id}: Shall the phones wait? -> Yes, no reminder`);
    sqlite.close();
  });

  it("a project whose every task waits for the owner's word wakes its manager until he is asked", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Games", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous", status: "active" });
    const phones = db.createTask({ projectId: "proj_a", title: "Release on two phones", useSwarm: false });
    const rest = (questionId?: string) => {
      const wait = {
        code: "held" as const, ar: "حتى يرفع المالك التعليق", en: "until the owner says so", taskIds: [],
        retryAt: questionId ? null : Date.now() + 86_400_000, asked: true, ...(questionId ? { questionId } : {}),
      };
      db.updateTaskStartState(phones.id, { retry: wait });
      db.setTaskStartWait(phones.id, wait);
    };
    rest();
    const { room, sent } = createMockRoom();
    const woken = await keepTeamActiveAndCollaborating(room, db, "proj_a");
    expect(woken).toMatchObject({ gmWoken: true, hiredSeatIds: [], awakenedSeatIds: [], kickedTaskIds: [] });
    expect(JSON.stringify(sent)).toContain("NOBODY ASKED THE OWNER: 1 task(s)");

    // Once he is asked, the project may rest: no more messages.
    rest(db.askDecision({ projectId: "proj_a", taskId: null, prompt: "Shall the phones go on?", choices: ["Yes", "No"] }).id);
    clearTeamOrchestratorState();
    expect(await keepTeamActiveAndCollaborating(room, db, "proj_a")).toMatchObject({ gmWoken: false });
    sqlite.close();
  });

  it("wakes a manager less and less often while nothing changes, and at once in the normal rhythm when something does", async () => {
    clearTeamOrchestratorState();
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_q", name: "Quiet", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_q", autonomyMode: "full_autonomous", status: "active" });
    const { room } = createMockRoom();
    const task = db.createTask({ projectId: "proj_q", title: "Long build", useSwarm: false });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_long_build" }, "owner");
    const start = Date.now();
    const wokenAt = async (minute: number) =>
      (await keepTeamActiveAndCollaborating(room, db, "proj_q", { now: start + minute * 60_000 })).gmWoken;

    expect(await wokenAt(0)).toBe(true);
    const woken: number[] = [];
    for (let minute = 5; minute <= 150; minute += 5) if (await wokenAt(minute)) woken.push(minute);
    expect(woken).toEqual([20, 60, 140]);

    db.createTask({ projectId: "proj_q", title: "New order of the owner", useSwarm: false, ownerKind: "human" });
    expect(await wokenAt(151)).toBe(true);
    sqlite.close();
  });

  it("registers all 4 collaboration tools cleanly with exact role counts and strict security isolation", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "executive-center" });
    await plugin(bb);

    expect(GM_TOOL_NAMES.length).toBe(25);
    expect(PROJECT_GM_TOOL_NAMES.length).toBe(23);
    expect(SEAT_AGENT_TOOL_NAMES.length).toBe(10);
    expect(WORKER_TOOL_NAMES.length).toBe(9);

    const seatCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "seat_agent", seatId: "seat_builder", projectId: "proj_alpha" },
      }),
    );
    expect(seatCfg.tools.map((t) => t.name).sort()).toEqual([...SEAT_AGENT_TOOL_NAMES].sort());
    expect((seatCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const workerCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "worker", taskId: "missing", projectId: "proj_alpha" },
      }),
    );
    expect(workerCfg.tools.map((t) => t.name).sort()).toEqual([...WORKER_TOOL_NAMES].sort());
    expect((workerCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    expect((gmCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    await harness.lifecycle.dispose();
  });
});
