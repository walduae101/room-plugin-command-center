import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  applyHumanEscalationChoice,
} from "../src/server/escalations";
import {
  checkOwnerDirectiveStopGuard,
  formatOwnerDirectivesForPrompt,
  recordAndSyncOwnerDirective,
} from "../src/server/owner-directives";
import {
  approveTask,
  pauseOrResumeProject,
  submitDecisionAnswersAndResume,
} from "../src/server/orchestrator";
import {
  buildProjectTeamStatus,
  enqueueSerializedThreadSend,
} from "../src/server/team-orchestrator";
import { formatGmInstructions } from "../src/shared/model";

/** The SDK's own list: a status that Cloudroom never reports does not compile here. */
type ThreadStatus = ReturnType<typeof makeThreadResponse>["status"];

function createTestDb(): ExecutiveCenterDb {
  return new ExecutiveCenterDb(new Database(":memory:"));
}

function makeRoom(threadStatuses: Record<string, ThreadStatus> = {}) {
  const sendCalls: Array<{ threadId: string; mode?: string; text: string }> = [];
  const spawnCalls: Array<{ prompt?: string }> = [];
  const room = {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: {
        list: vi.fn(async () => [{ id: "proj_sable", name: "Sable", kind: "standard" }]),
      },
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          status: threadStatuses[threadId] ?? "idle",
          providerId: "claude-code",
          archivedAt: null,
          deletedAt: null,
        })),
        defaultExecutionOptions: vi.fn(async () => ({
          model: "claude-opus-5-5[1m]",
          permissionMode: "auto",
          reasoningLevel: "high",
          serviceTier: "default",
          source: "client/turn/requested",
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
  it("records Sable S2.1a escalation resume click, clears gm_dependency_hold, steers the working Exec GM, messages the idle Proj GM once, and surfaces in prompts & team status", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_sable", name: "Sable", kind: "standard" }]);
    db.setGmThreadId("thr_exec_gm_busy");
    db.updateProjectProfile({
      projectId: "proj_sable",
      gmThreadId: "thr_proj_gm_idle",
      autonomyMode: "full_autonomous",
    });

    const task = db.createTask({
      projectId: "proj_sable",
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
      projectId: "proj_sable",
      taskId: task.id,
      prompt: "Pause permissions test?",
      choices: ["Pause", "Continue"],
    });
    db.answerDecision(oldDec.id, "إبقاء اختبار الصلاحيات معلّقًا حتى أطلب استئنافه");

    const esc = db.createEscalation({
      projectId: "proj_sable",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Permissions check held",
    });
    const siblingEsc = db.createEscalation({
      projectId: "proj_sable",
      taskId: task.id,
      level: "project_gm",
      obstacleSummary: "Duplicate stale L1 obstacle",
    });

    const { room, sendCalls, spawnCalls } = makeRoom({
      thr_exec_gm_busy: "active",
      thr_proj_gm_idle: "idle",
    });

    await applyHumanEscalationChoice(room, db, {
      escalationId: esc.id,
      choice: "حل العائق المباشر واستئناف التنفيذ",
    });

    // Task hold flags cleared cleanly.
    const freshTask = db.getTask(task.id)!;
    expect(freshTask.blockedKind).toBe("none");
    expect(freshTask.blockedReason).toBe("");
    // Sibling open escalation closed as superseded.
    expect(db.getEscalation(siblingEsc.id)?.level).toBe("resolved");
    // The working Exec GM is steered; the idle Project GM gets the click as one normal message.
    const execSteers = sendCalls.filter((c) => c.threadId === "thr_exec_gm_busy");
    expect(execSteers.map((c) => c.mode)).toEqual(["steer"]);
    expect(execSteers[0]?.text).toContain("AUTHORITATIVE OWNER DIRECTIVE");
    const projectGmMessages = sendCalls.filter((c) => c.threadId === "thr_proj_gm_idle");
    expect(projectGmMessages.map((c) => c.mode)).toEqual(["auto"]);
    expect(projectGmMessages[0]?.text).toContain("حل العائق المباشر واستئناف التنفيذ");
    // Worker feedback carries directive ID.
    expect(spawnCalls[0]?.prompt ?? "").toContain("SUPERSEDES EARLIER PAUSES/HOLDS");

    // GM prompt & team status surface the directive.
    const digest = formatOwnerDirectivesForPrompt(db, { projectId: "proj_sable" });
    expect(digest).toContain("escalation_choice");
    const gmPrompt = formatGmInstructions(db.getSnapshot(), "proj_sable", "", "", digest);
    expect(gmPrompt).toContain("Owner Authority Rule");
    expect(gmPrompt).toContain("escalation_choice");

    const teamStatus = buildProjectTeamStatus(db, "proj_sable") as unknown as {
      recentOwnerDirectives: Array<{ actionKind: string; taskId: string | null }>;
    };
    expect(teamStatus.recentOwnerDirectives[0]?.actionKind).toBe("escalation_choice");
    expect(teamStatus.recentOwnerDirectives[0]?.taskId).toBe(task.id);
  });

  it("blocks blind GM stop/defer via checkOwnerDirectiveStopGuard until acknowledgedOwnerDirectiveId matches", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_sable", name: "Sable", kind: "standard" }]);
    const task = db.createTask({
      projectId: "proj_sable",
      title: "S2.1a",
      assignedSeatId: "seat_builder",
    });
    const { room } = makeRoom();
    const directive = await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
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
      escalationText: "تعارضت إشارتان منك حول آخر 10% من Sable",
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

  it("unlocks guard when owner clicks Stop / Pause", async () => {
    const db = createTestDb();
    db.syncProjects([{ id: "proj_sable", name: "Sable", kind: "standard" }]);
    const task = db.createTask({
      projectId: "proj_sable",
      title: "S2.1a",
      assignedSeatId: "seat_builder",
    });
    const { room } = makeRoom();

    // Resume then owner manual stop -> stop supersedes resume and unlocks guard.
    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_dispatch",
      sourceId: task.id,
      actionKind: "manual_dispatch",
      summary: "Owner resumed",
    });
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(true);

    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_stop",
      sourceId: task.id,
      actionKind: "stop_agent",
      summary: "Owner stopped task",
    });
    expect(checkOwnerDirectiveStopGuard(db, { taskId: task.id }).blocked).toBe(false);
  });
});

describe("an owner click reaches the GMs exactly once", () => {
  function setup(threadStatuses: Record<string, ThreadStatus>) {
    const db = createTestDb();
    db.syncProjects([
      { id: "proj_sable", name: "Sable", kind: "standard" },
      { id: "proj_atlas", name: "Atlas", kind: "standard" },
      { id: "proj_tundra", name: "Tundra", kind: "standard" },
    ]);
    db.setGmThreadId("thr_exec");
    db.setExecutiveOpsThreadId("thr_exec_ops");
    db.updateProjectProfile({ projectId: "proj_sable", gmThreadId: "thr_sable_gm" });
    db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_atlas_gm" });
    const task = db.createTask({ projectId: "proj_sable", title: "Isolate report writers" });
    return { db, task, ...makeRoom(threadStatuses) };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const modesByThread = (calls: Array<{ threadId: string; mode?: string }>) =>
    Object.fromEntries(calls.map((c) => [c.threadId, c.mode]));

  it("steers every GM room that is working, the hidden obstacle room included, and wakes no idle one besides the responsible GM", async () => {
    const { db, task, room, sendCalls } = setup({
      thr_sable_gm: "active",
      thr_sable_ops: "starting",
      thr_exec: "idle",
      thr_exec_ops: "active",
    });
    db.updateProjectProfile({ projectId: "proj_sable", projectGmOpsThreadId: "thr_sable_ops" });
    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_dispatch",
      actionKind: "manual_dispatch",
      summary: "Owner manually started or resumed task execution",
    });
    await settle();
    expect(sendCalls).toHaveLength(3);
    expect(modesByThread(sendCalls)).toEqual({
      thr_sable_gm: "steer",
      thr_sable_ops: "steer",
      thr_exec_ops: "steer",
    });
    expect(sendCalls[0]!.text).toContain("Do NOT stop/defer");
  });

  it("messages an idle Project GM once, and the Executive GM when the project has no usable GM room", async () => {
    const { db, task, room, sendCalls } = setup({});
    const click = {
      sourceKind: "approve",
      actionKind: "approve_task",
      summary: "Owner approved task",
    } as const;
    await recordAndSyncOwnerDirective(room, db, { ...click, projectId: "proj_sable", taskId: task.id });
    await settle();
    expect(modesByThread(sendCalls)).toEqual({ thr_sable_gm: "auto" });

    sendCalls.length = 0;
    await recordAndSyncOwnerDirective(room, db, { ...click, projectId: "proj_tundra" });
    await settle();
    expect(modesByThread(sendCalls)).toEqual({ thr_exec: "auto" });

    sendCalls.length = 0;
    vi.mocked(room.sdk.threads.get).mockImplementation(async ({ threadId }) => {
      if (threadId === "thr_atlas_gm") throw new Error("Thread not found");
      return { id: threadId, status: "active", archivedAt: null, deletedAt: null } as never;
    });
    await recordAndSyncOwnerDirective(room, db, { ...click, projectId: "proj_atlas" });
    await settle();
    expect(sendCalls).toHaveLength(2);
    expect(modesByThread(sendCalls)).toEqual({ thr_exec: "steer", thr_exec_ops: "steer" });
  });

  it("does not hold the owner's click while Cloudroom is slow", async () => {
    const { db, task, room } = setup({});
    vi.mocked(room.sdk.threads.get).mockImplementation(() => new Promise(() => undefined));
    const directive = await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_stop",
      actionKind: "stop_agent",
      summary: "Owner manually stopped task agent",
    });
    expect(directive.actionKind).toBe("stop_agent");
  });

  it("still delivers when Cloudroom cannot say whether the GM is working", async () => {
    const { db, task, room, sendCalls } = setup({});
    vi.mocked(room.sdk.threads.get).mockRejectedValue(new Error("fetch failed"));
    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_stop",
      actionKind: "stop_agent",
      summary: "Owner manually stopped task agent",
    });
    await settle();
    expect(sendCalls).toHaveLength(1);
    expect(modesByThread(sendCalls)).toEqual({ thr_sable_gm: "steer" });
  });

  it("does not repeat a message whose outcome is unknown", async () => {
    const { db, task, room } = setup({});
    vi.mocked(room.sdk.threads.send).mockRejectedValue(new Error("request timed out after 75 seconds"));
    await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "approve",
      actionKind: "approve_task",
      summary: "Owner approved task",
    });
    await settle();
    expect(room.sdk.threads.send).toHaveBeenCalledTimes(1);
    expect(room.log.warn).toHaveBeenCalledTimes(1);
  });

  it("tells a GM to leave stopped work stopped, and to drop a choice the owner took back", async () => {
    const { db, task, room, sendCalls } = setup({ thr_sable_gm: "active" });
    for (const actionKind of ["stop_agent", "pause_project", "undo_decision", "approve_task"] as const) {
      sendCalls.length = 0;
      await recordAndSyncOwnerDirective(room, db, {
        projectId: "proj_sable",
        taskId: actionKind === "pause_project" ? null : task.id,
        sourceKind: "ui",
        actionKind,
        summary: `Owner click ${actionKind}`,
      });
      await settle();
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]!.text).not.toContain("Do NOT stop/defer");
      expect(sendCalls[0]!.text).toMatch(
        actionKind === "undo_decision"
          ? /wait for his new choice/
          : actionKind === "approve_task"
            ? /do not reopen it/i
            : /until the owner himself resumes/,
      );
    }
  });

  it("sends one message for a click on all projects and steers the Project GMs that are working", async () => {
    const { db, room, sendCalls } = setup({ thr_atlas_gm: "active" });
    await pauseOrResumeProject(room, db, null, true);
    await settle();
    expect(sendCalls).toHaveLength(2);
    expect(modesByThread(sendCalls)).toEqual({ thr_atlas_gm: "steer", thr_exec: "auto" });
    expect(sendCalls[0]!.text).toContain("all projects");
    expect(db.listOwnerDirectives({ limit: 20 }).map((d) => d.projectId).sort()).toEqual([
      "proj_atlas",
      "proj_sable",
      "proj_tundra",
    ]);
  });

  it("tells the GM about an approval", async () => {
    const { db, task, room, sendCalls } = setup({ thr_sable_gm: "active" });
    await approveTask(room, db, task.id, "Looks good");
    await settle();
    const messages = sendCalls.filter((c) => c.text.includes("approve_task"));
    expect(modesByThread(messages)).toEqual({ thr_sable_gm: "steer" });
  });

  it("does not send an answered card to the Project GM a second time as a directive", async () => {
    const { db, room, sendCalls } = setup({ thr_sable_gm: "active", thr_exec: "active" });
    const card = db.askDecision({
      projectId: "proj_sable",
      prompt: "Billing provider?",
      choices: ["Stripe", "Paddle"],
      category: "requirements",
      blocking: true,
    });
    await submitDecisionAnswersAndResume(room, db, [{ id: card.id, selectedChoices: ["Stripe"] }]);
    await settle();
    const toProjectGm = sendCalls.filter((c) => c.text.includes("Stripe") && c.threadId !== "thr_exec");
    expect(toProjectGm).toHaveLength(1);
    expect(toProjectGm[0]!.text).toContain("Billing provider?");
    const toExecutive = sendCalls.filter((c) => c.threadId === "thr_exec");
    expect(toExecutive.map((c) => c.mode)).toEqual(["steer"]);
    expect(toExecutive[0]!.text).toContain("Billing provider?");
  });

  it("brings an answer that got lost along with the last one, and starts work once", async () => {
    const { db, room, sendCalls } = setup({});
    const ask = (prompt: string, choice: string) =>
      db.askDecision({
        projectId: "proj_sable",
        prompt,
        choices: [choice],
        category: "requirements",
        blocking: true,
      }).id;
    const billing = ask("Billing provider?", "Stripe");
    const currency = ask("Supported currencies?", "USD");
    vi.mocked(room.sdk.threads.send).mockRejectedValueOnce(new Error("request timed out after 75 seconds"));
    const first = await submitDecisionAnswersAndResume(room, db, [
      { id: billing, selectedChoices: ["Stripe"] },
    ]);
    expect(first.resumedProjects).toEqual([]);
    const last = await submitDecisionAnswersAndResume(room, db, [
      { id: currency, selectedChoices: ["USD"] },
    ]);
    expect(last.resumedProjects).toEqual(["proj_sable"]);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.text).toContain("Proceed now");
    expect(sendCalls[0]!.text).toContain("Billing provider?\n  Answer: Stripe");
    expect(sendCalls[0]!.text).toContain("Supported currencies?\n  Answer: USD");
  });

  it("starts work once when the last two questions are answered at the same moment", async () => {
    const { db, room, sendCalls } = setup({});
    const ids = ["Billing provider?", "Supported currencies?"].map(
      (prompt) =>
        db.askDecision({
          projectId: "proj_sable",
          prompt,
          choices: ["Yes"],
          category: "requirements",
          blocking: true,
        }).id,
    );
    const results = await Promise.all(
      ids.map((id) => submitDecisionAnswersAndResume(room, db, [{ id, selectedChoices: ["Yes"] }])),
    );
    expect(results.flatMap((r) => r.resumedProjects)).toEqual(["proj_sable"]);
    const everything = sendCalls.map((c) => c.text).join("\n");
    expect(everything.split("Proceed now")).toHaveLength(2);
    expect(everything).toContain("Billing provider?");
    expect(everything).toContain("Supported currencies?");
  });

  it("is neither refused nor cut when agents flood the same GM", async () => {
    const { db, task, room, sendCalls } = setup({ thr_sable_gm: "active" });
    const send = vi.mocked(room.sdk.threads.send);
    const record = send.getMockImplementation()!;
    send.mockImplementation(async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return record(args);
    });
    const flood = Array.from({ length: 5 }, (_, i) =>
      enqueueSerializedThreadSend(room, "thr_sable_gm", `Agent message ${i + 1} ${"x".repeat(1400)}`),
    );
    const directive = await recordAndSyncOwnerDirective(room, db, {
      projectId: "proj_sable",
      taskId: task.id,
      sourceKind: "manual_stop",
      actionKind: "stop_agent",
      summary: "Owner manually stopped task agent",
    });
    expect(await Promise.all(flood)).toEqual([true, true, true, true, true]);
    const sentText = () => sendCalls.map((c) => c.text).join("\n");
    await vi.waitFor(() => expect(sentText()).toContain(directive.id));
    const everything = sentText();
    expect(everything.split(directive.id)).toHaveLength(2);
    expect(everything).toContain("until the owner himself resumes");
    for (let i = 1; i <= 5; i += 1) {
      expect(everything).toContain(`Agent message ${i} ${"x".repeat(1400)}`);
    }
  });

  it("tells a manager whole lines about his latest acts, as many as the room takes", () => {
    const db = createTestDb();
    for (const what of ["Start the shop", "Wait with the phones", "You decide; do not ask me.", "Go on with the shop"])
      db.recordOwnerDirective({ projectId: null, sourceKind: "decision", actionKind: "give_order", summary: what });
    const text = (maxChars?: number) => formatOwnerDirectivesForPrompt(db, { maxChars });
    const whole = text(10_000).split("\n");
    expect(whole).toHaveLength(5);
    // The newest one has its place in any case. Half a line would take the room of the owner's rules.
    for (let room = whole.slice(0, 2).join("\n").length; room < whole.join("\n").length; room += 7) {
      const lines = text(room).split("\n");
      expect(lines).toEqual(whole.slice(0, lines.length));
      expect(lines.join("\n").length).toBeLessThanOrEqual(room);
    }
  });
});
