import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@cloudroom-dev/plugin-sdk/testing";
import {
  classifyBlockedTaskHandling,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  humanizeTechnicalText,
} from "../src/shared/governance-policy";
import { CommandCenterDb } from "../src/server/db";
import { evaluateTaskWithCritic } from "../src/server/critic";
import {
  DEADLOCK_BREAK_COOLDOWN_MS,
  DEADLOCK_INITIAL_GRACE_MS,
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  evaluateAndRouteReviewTask,
  kickAutoSwarmQueue,
  kickProjectQueueExplicit,
  resetBlockedHoldCooldownForTest,
  resetDeadlockBreakCooldownForTest,
  resetExecutiveReviewCooldownForTest,
  resolveStaleExecutiveReviews,
  retriageFullAutonomousReviews,
  triageAutonomousBlockedTasks,
} from "../src/server/orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import plugin from "../server";

function createTestRoom(opts?: { criticResult?: unknown }) {
  const sent: unknown[] = [];
  const published: Array<{ channel: string; payload: unknown }> = [];
  const room = {
    pluginId: "command-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: {
      publish: (channel: string, payload: unknown) => {
        published.push({ channel, payload });
      },
    },
    experimental_aiServices: {
      complete: vi.fn(async () => opts?.criticResult ?? {
        verdict: "pass",
        confidence: 0.95,
        summary: "Verified locally cleanly.",
        gaps: [],
      }),
    },
    sdk: {
      projects: { list: vi.fn(async () => [{ id: "proj_p", name: "Atlas", kind: "standard" }]) },
      threads: {
        spawn: vi.fn(async () => ({ id: "thr_gm_exec" })),
        send: vi.fn(async (msg: unknown) => {
          sent.push(msg);
          return { ok: true };
        }),
        get: vi.fn(async () => ({ id: "thr_gm_exec", status: "idle" })),
        output: vi.fn(async () => ({ output: "" })),
        stop: vi.fn(async () => undefined),
        update: vi.fn(async () => undefined),
        experimental_listDescendants: vi.fn(async () => []),
      },
      environments: {
        diffFiles: vi.fn(async () => ({ files: [] })),
      },
    },
  };
  return { room: room as never, sent, published };
}

describe("Executive Governance & Technical Shield (v5.3)", () => {
  it("classifies the 5 exclusive owner gates vs internal engineering tasks", () => {
    expect(
      classifyOwnerBusinessGate({
        title: "T8.1 · بناء ويب مستقل بإشعار متاح ومطابقة بيانات اللعبتين",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "S2.1 · تصحيح عزل التمويل بعد الحجز والجدولة",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "عزل اتجاه LTR للسلاسل والمراجع الرقمية في تصدير PDF",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "A3.1 · تجهيز تطبيق Android وحزمة Google Play",
      }).requiresOwner,
    ).toBe(false);

    // Genuine owner gates
    expect(
      classifyOwnerBusinessGate({ title: "A4.2 · إرسال النسخ المعتمدة والتحقق من الإتاحة المجانية" }),
    ).toMatchObject({ requiresOwner: true, category: "live_public_release" });
    expect(
      classifyOwnerBusinessGate({ title: "شراء خطة استضافة مدفوعة وتفعيل فوترة حقيقية" }),
    ).toMatchObject({ requiresOwner: true, category: "financial_spend" });
    expect(
      classifyOwnerBusinessGate({ title: "ربط شهادة توقيع وإدخال رمز 2FA" }),
    ).toMatchObject({ requiresOwner: true, category: "physical_hardware_or_keys" });
    expect(
      classifyOwnerBusinessGate({ title: "الاعتماد النهائي لإطلاق المشروع" }),
    ).toMatchObject({ requiresOwner: true, category: "final_launch_signoff" });
  });

  it("detects HOLD/failed evidence accurately without blocking passed local verification", () => {
    expect(
      detectHoldOrIncompleteEvidence({
        criticVerdict: "escalate_owner",
        criticSummary: "لا يمكن اعتماد المهمة: فشل Android 8، ولا توجد حزمة AAB موقعة.",
      }).isHold,
    ).toBe(true);

    expect(
      detectHoldOrIncompleteEvidence({
        criticVerdict: "pass",
        criticSummary:
          "يمكن تمرير S2.3 autonomously: تحقق مستقل 9/9، واستمرار HOLD دون نشر.",
        caveats: ["استمرار HOLD دون نشر"],
      }).isHold,
    ).toBe(false);

    expect(
      detectHoldOrIncompleteEvidence({
        criticVerdict: "none",
        evidenceSummaries: ["تقرير التدقيق — الحالة HOLD حتى استكمال التحقق."],
      }).isHold,
    ).toBe(true);
  });

  it("strips developer jargon into plain Arabic summaries", () => {
    const res = humanizeTechnicalText(
      "متابعة esc_my48yr6u_g70nfp. المضيف Windows فقط وXcodeBuildMCP يعيد spawn xcrun ENOENT مع 207 رصيد.",
      true,
    );
    expect(res.hadJargon).toBe(true);
    expect(res.plain).not.toContain("XcodeBuildMCP");
    expect(res.plain).not.toContain("ENOENT");
    expect(res.plain).not.toContain("esc_my48yr6u_g70nfp");
    expect(res.plain).toContain("Mac");
    expect(res.plain).toContain("207");

    const generic = humanizeTechnicalText(
      "دليل .gm/qa/a3-3-verify/a41-devices-3417797.log بصمة 942631b80d113dd1bc05ffbafbe0db7522ac409a في trapServices",
      true,
    );
    expect(generic.plain).not.toContain("942631b80d113dd1bc05ffbafbe0db7522ac409a");
    expect(generic.plain).not.toContain("trapServices");
    expect(generic.plain).not.toContain(".gm/");
  });

  it("normalizes decimal Critic confidence (0.95 -> 95) and auto-approves clean internal tasks", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Orbit", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
    });
    const task = db.createTask({
      projectId: "proj_p",
      title: "إصلاح تداخل تسميات الخريطة",
      riskLevel: "low",
    });
    db.addEvidence({
      taskId: task.id,
      kind: "report",
      summary: "All tests pass 702/702.",
    });
    db.updateTask(task.id, { stage: "review" }, "owner");

    const { room, published } = createTestRoom({
      criticResult: {
        verdict: "pass",
        confidence: 0.95,
        summary: "Clean visual and unit test pass.",
        gaps: [],
      },
    });
    const verdict = await evaluateTaskWithCritic(room, db, db.getTask(task.id)!);
    expect(verdict.confidence).toBe(95);

    const routed = await evaluateAndRouteReviewTask(room, db, task.id);
    expect(routed.outcome).toBe("auto_approved");
    expect(db.getTask(task.id)).toMatchObject({
      stage: "done",
      approvalSource: "auto_critic",
    });
    expect(published.some((p) => p.channel === "owner-attention")).toBe(false);
    sqlite.close();
  });

  it("shields HOLD and internal high-risk tasks into GM review instead of bothering owner", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
    });

    const holdTask = db.createTask({
      projectId: "proj_p",
      title: "T8.3 · تجميع جرد M8 وإعادة تدقيق الحزم",
      riskLevel: "high",
    });
    db.addEvidence({
      taskId: holdTask.id,
      kind: "report",
      summary: "Local audit done; HOLD before live release.",
    });
    db.updateTask(holdTask.id, { stage: "review", criticVerdict: "escalate_owner" }, "owner");

    const passTask = db.createTask({
      projectId: "proj_p",
      title: "S2.3 · منع البدء بعد سحب الصلاحية",
      riskLevel: "low",
    });
    db.addEvidence({
      taskId: passTask.id,
      kind: "report",
      summary: "Verified 9/9.",
    });
    db.updateTask(
      passTask.id,
      {
        stage: "review",
        criticVerdict: "pass",
        criticSummary: "يمكن تمرير S2.3 autonomously: تحقق مستقل 9/9 دون أخطاء.",
      },
      "owner",
    );

    const ownerTask = db.createTask({
      projectId: "proj_p",
      title: "A4.2 · إرسال النسخ المعتمدة والتحقق من الإتاحة المجانية",
      riskLevel: "critical",
    });
    db.addEvidence({
      taskId: ownerTask.id,
      kind: "report",
      summary: "Ready to submit live store release.",
    });
    db.updateTask(ownerTask.id, { stage: "review", criticVerdict: "escalate_owner" }, "owner");

    const { room, sent } = createTestRoom();
    const res = await retriageFullAutonomousReviews(room, db, { notifyGm: true });
    expect(res.autoApprovedIds).toEqual([passTask.id]);
    expect(res.routedToGmIds).toEqual([holdTask.id]);
    expect(res.keptForOwnerIds).toEqual([ownerTask.id]);
    expect(db.getTask(holdTask.id)?.reviewLane).toBe("executive_review");
    expect(db.getTask(passTask.id)?.stage).toBe("done");
    expect(sent.length).toBeGreaterThanOrEqual(1);
    // Per-project isolation: batch targets proj_p's dedicated GM thread, not global Executive GM
    expect(db.getProject("proj_p")?.gmThreadId).toBeTruthy();
    expect(db.getGmThreadId()).toBeNull();
    expect(JSON.stringify(sent[0])).toContain("[PROJECT GM TECHNICAL REVIEW BATCH]");

    // Watchdog promotes stale gm_review (> 4m) -> executive_review
    const staleTask = db.createTask({
      projectId: "proj_p",
      title: "Internal helper refactor",
      riskLevel: "low",
    });
    const oldTs = Date.now() - 5 * 60 * 1000;
    db.updateTask(
      staleTask.id,
      {
        stage: "review",
        criticVerdict: "escalate_owner",
        reviewLane: "gm_review",
        reviewLaneEnteredAt: oldTs,
      },
      "owner",
    );
    await runWatchdogSweep(room, db, { now: Date.now() });
    expect(db.getTask(staleTask.id)?.reviewLane).toBe("executive_review");
    sqlite.close();
  });

  it("enforces hard guards on hq_gm_review_task (blocks owner gates & HOLD failures, approves clean internal work)", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "command-center",
    });
    await plugin(bb);

    await harness.behavior.callRpc("syncCloudroomProjects", null);
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });

    const createdInternal = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_alpha",
      title: "T8.1 · بناء ويب مستقل محلي",
      riskLevel: "high",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const internalId = createdInternal.snapshot.tasks.find((t) =>
      t.title.includes("T8.1"),
    )!.id;

    const createdOwner = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_alpha",
      title: "A4.2 · إرسال النسخ المعتمدة للمتجر",
      riskLevel: "critical",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const ownerId = createdOwner.snapshot.tasks.find((t) =>
      t.title.includes("A4.2"),
    )!.id;

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const reviewTool = gmCfg.tools.find((t) => t.name === "hq_gm_review_task")!;
    const ctx = {
      threadId: "thr_gm",
      projectId: "proj_alpha",
      signal: new AbortController().signal,
    };

    // Hard block: live public release cannot be approved by GM
    const blockedRes = await reviewTool.execute(
      {
        taskId: ownerId,
        action: "approve_technical",
        auditNote: "Trying to bypass owner",
      },
      ctx,
    );
    expect(blockedRes).toMatchObject({ isError: true });
    expect(JSON.stringify(blockedRes)).toContain("OWNER_GATE_PROTECTED");

    // Approve clean internal technical task succeeds with gm_executive audit trail
    const okRes = await reviewTool.execute(
      {
        taskId: internalId,
        action: "approve_technical",
        auditNote: "Local web build verified cleanly.",
      },
      ctx,
    );
    expect(JSON.parse(String(okRes))).toMatchObject({
      ok: true,
      approved: true,
      task: {
        stage: "done",
        approvalSource: "gm_executive",
      },
    });

    await harness.lifecycle.dispose();
  });

  it("classifies blocked tasks cleanly across supervised, paused, human, waiting hold, and recovering modes (v5.4)", () => {
    const blockedSub = [{ taskId: "t1", status: "blocked" }];
    const todoSub = [{ taskId: "t2", status: "todo" }];

    // supervised & pausedByOwner & human -> owner_manual
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t1", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" },
        project: { autonomyMode: "supervised", pausedByOwner: false },
        subtasks: blockedSub,
      }),
    ).toBe("owner_manual");
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t1", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" },
        project: { autonomyMode: "full_autonomous", pausedByOwner: true },
        subtasks: blockedSub,
      }),
    ).toBe("owner_manual");
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t1", ownerKind: "human", lastError: null },
        project: { autonomyMode: "full_autonomous", pausedByOwner: false },
        subtasks: blockedSub,
      }),
    ).toBe("owner_manual");

    // autopilot_gated & full_autonomous
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t1", ownerKind: "agent", lastError: null },
        project: { autonomyMode: "autopilot_gated", pausedByOwner: false },
        subtasks: blockedSub,
      }),
    ).toBe("gm_waiting_hold");
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t2", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" },
        project: { autonomyMode: "full_autonomous", pausedByOwner: false },
        subtasks: todoSub,
      }),
    ).toBe("gm_waiting_hold");
    expect(
      classifyBlockedTaskHandling({
        task: { id: "t2", ownerKind: "agent", lastError: "Worker failed", blockedKind: "none" },
        project: { autonomyMode: "autopilot_gated", pausedByOwner: false },
        subtasks: todoSub,
      }),
    ).toBe("gm_recovering");
  });

  it("parks defer_waiting in gm_dependency_hold without kickAutoSwarmQueue loops, auto-clears metadata on exit, and sends cooled-down unblock checks", async () => {
    resetBlockedHoldCooldownForTest();
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
      autopilotEnabled: true,
      autoAdvancePipeline: true,
      pausedByOwner: false,
    });

    const holdTask = db.createTask({
      projectId: "proj_p",
      title: "T3.2-LIVE · اختبار الحمل بعد T3.1",
      riskLevel: "low",
    });
    const sub = db.createSubtask({ taskId: holdTask.id, title: "Wait for T3.1 receipt" });
    db.updateSubtask(sub.id, { status: "blocked" });
    db.updateTask(holdTask.id, { stage: "blocked", lastError: null }, "owner");
    const esc = db.createEscalation({
      projectId: "proj_p",
      taskId: holdTask.id,
      level: "project_gm",
      obstacleSummary: "Waiting on T3.1",
    });
    db.updateEscalation(esc.id, {
      level: "resolved",
      resolvedBy: "executive_gm",
      resolutionSummary: "انتظار مقصود لإيصال T3.1-LIVE قبل التشغيل.",
    });

    const crashTask = db.createTask({
      projectId: "proj_p",
      title: "A2.2 · استعادة خطأ مؤقت",
      riskLevel: "medium",
    });
    db.updateTask(crashTask.id, { stage: "blocked", lastError: "Crash: exit 1" }, "owner");

    const { room, sent } = createTestRoom();
    const triage = await triageAutonomousBlockedTasks(room, db);
    expect(triage.parkedHoldIds).toEqual([holdTask.id]);
    expect(triage.escalatedRecoverIds).toEqual([crashTask.id]);
    expect(db.getTask(holdTask.id)?.blockedKind).toBe("gm_dependency_hold");
    expect(db.getTask(holdTask.id)?.blockedReason).toContain("T3.1-LIVE");
    expect(db.findOpenEscalationByTask(holdTask.id)).toBeNull();
    expect(db.findOpenEscalationByTask(crashTask.id)?.level).toBe("project_gm");

    // kickAutoSwarmQueue must NOT restart a gm_dependency_hold task
    const kicked = await kickAutoSwarmQueue(room, db, "proj_p");
    expect(kicked).not.toContain(holdTask.id);

    // Dependency unblock check sends once and respects 5-minute cooldown
    sent.length = 0;
    const now = Date.now();
    const firstCheck = await checkGmWaitingHoldsForProject(room, db, "proj_p", "Task done", { now });
    const secondCheck = await checkGmWaitingHoldsForProject(room, db, "proj_p", "Task done 2", { now: now + 30_000 });
    expect(firstCheck).toEqual({ notified: true, waitingTaskIds: [holdTask.id] });
    expect(secondCheck).toEqual({ notified: false, waitingTaskIds: [holdTask.id] });
    expect(sent.length).toBe(1);

    // Force check bypasses cooldown
    const forced = await checkGmWaitingHoldsForProject(room, db, "proj_p", "Manual check", { force: true, now: now + 35_000 });
    expect(forced.notified).toBe(true);
    expect(sent.length).toBe(2);

    // Leaving blocked automatically clears blockedKind and blockedReason
    const reopened = db.updateTask(holdTask.id, { stage: "doing" }, "owner");
    expect(reopened.blockedKind).toBe("none");
    expect(reopened.blockedReason).toBe("");
    sqlite.close();
  });

  it("supports English governance gate/hold reasons and mixed-script BiDi text direction (v1.0.0)", async () => {
    const { resolveTextDir } = await import("../src/shared/ui-model");
    expect(
      classifyOwnerBusinessGate({
        title: "Final launch approval for production release",
        ar: false,
      }).reason,
    ).toMatch(/^[A-Za-z]/);
    expect(
      detectHoldOrIncompleteEvidence({
        criticVerdict: "none",
        evidenceSummaries: ["Audit report — HOLD until verified."],
        ar: false,
      }).reason,
    ).toMatch(/^Task is still on HOLD/);
    expect(resolveTextDir("A3.2 · تجهيز تطبيق iPhone", "ar")).toBe("rtl");
    expect(resolveTextDir("Build release pipeline", "ar")).toBe("ltr");
    expect(resolveTextDir("1234", "ar")).toBe("rtl");
    expect(resolveTextDir("1234", "en")).toBe("ltr");
  });

  it("classifies stuck executive_review items into all 4 autonomous outcomes (v1.0.2)", () => {
    const proj = { autonomyMode: "full_autonomous", autoApproveMaxRisk: "medium", pausedByOwner: false };

    // 1. A2.3 verified low-risk pass -> auto_approve
    expect(
      classifyExecutiveReviewResolution({
        task: {
          id: "t_a23",
          projectId: "proj_aryoon",
          title: "A2.3 · مراجعة البلاغات المصوّرة في لوحة المشرف قبل النشر",
          riskLevel: "low",
          stage: "review",
          reviewLane: "executive_review",
          criticVerdict: "escalate_owner",
          criticSummary: "اجتازت المراجعة والاختبارات المطلوبة دون فحوص فاشلة؛ العزل، التزامن، الصلاحيات موثقة.",
          ownerKind: "agent",
        },
        project: proj,
        evidenceSummaries: [],
        caveats: [],
        ar: true,
      }).action,
    ).toBe("auto_approve");

    // 2. A3.2 Mac/iPhone hardware blocker -> auto_escalate_human with 3 plain choices
    const a32 = classifyExecutiveReviewResolution({
      task: {
        id: "t_a32",
        projectId: "proj_aryoon",
        title: "A3.2 · تجهيز تطبيق iPhone وحزمة App Store",
        riskLevel: "critical",
        stage: "review",
        reviewLane: "executive_review",
        criticVerdict: "escalate_owner",
        criticSummary: "لا يمكن اعتماد المهمة ذاتيًا: ما زال التحقق الحي والتوقيع والأرشيف وتشغيل iPhone متوقفًا ويتطلب Mac مفوضًا وهوية Apple وعتادًا فعليًا.",
        ownerKind: "agent",
      },
      project: proj,
      evidenceSummaries: ["43/43 و15/15 و197/197 نجحت محلياً"],
      caveats: [],
      ar: true,
    });
    expect(a32.action).toBe("auto_escalate_human");
    if (a32.action === "auto_escalate_human") {
      expect(a32.choices).toHaveLength(3);
      expect(a32.plainSummary).toContain("Mac");
      expect(a32.plainSummary).not.toContain("ENOENT");
    }

    // 3. A4.2 / T3.2-LIVE waiting on unfinished siblings -> auto_defer_dependency
    expect(
      classifyExecutiveReviewResolution({
        task: {
          id: "t_a42",
          projectId: "proj_aryoon",
          title: "A4.2 · إرسال النسخ المعتمدة والتحقق من الإتاحة المجانية",
          riskLevel: "critical",
          stage: "review",
          reviewLane: "executive_review",
          criticVerdict: "escalate_owner",
          criticSummary: "لا يمكن اعتماد A4.2 ذاتيًا: لم يحدث نشر أو إرسال، ولا إثبات متجر عام أو توقيع أو قبول مالك.",
          ownerKind: "agent",
        },
        project: proj,
        evidenceSummaries: [],
        caveats: [],
        siblingTasks: [{ id: "t_a31", stage: "doing", title: "A3.1" }],
        ar: true,
      }).action,
    ).toBe("auto_defer_dependency");

    // 4. S2.1 / A3.1 open software bugs -> re_prompt_gm (canAutoRevise=true)
    const s21 = classifyExecutiveReviewResolution({
      task: {
        id: "t_s21",
        projectId: "proj_siraj",
        title: "S2.1 · تصحيح عزل التمويل بعد الحجز والجدولة",
        riskLevel: "low",
        stage: "review",
        reviewLane: "executive_review",
        criticVerdict: "escalate_owner",
        criticSummary: "المهمة لا يمكن اعتمادها: ما زال HOLD قائمًا مع فشل O، وتجاوز إداري بعد التثبيت.",
        ownerKind: "agent",
      },
      project: proj,
      evidenceSummaries: [],
      caveats: [],
      ar: true,
    });
    expect(s21).toMatchObject({ action: "re_prompt_gm", canAutoRevise: true });
  });

  it("auto-resolves stale executive_review items in runWatchdogSweep (approve, defer, escalate L3, nudge idle GM)", async () => {
    resetExecutiveReviewCooldownForTest();
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Aryoon", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", maxAutoRevisions: 2 });

    const now = Date.now();
    const oldTs = now - 25 * 60 * 1000;

    const passT = db.createTask({ projectId: "proj_p", title: "A2.3 · مراجعة البلاغات", riskLevel: "low" });
    db.addEvidence({ taskId: passT.id, kind: "report", summary: "All checks passed cleanly." });
    db.updateTask(passT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "اجتازت المراجعة والاختبارات المطلوبة دون فحوص فاشلة.",
    }, "owner");

    const depT = db.createTask({ projectId: "proj_p", title: "A4.2 · إرسال النسخ المعتمدة", riskLevel: "critical" });
    db.updateTask(depT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "لم يحدث نشر أو إرسال، ولا توجد حزم معتمدة بعد.",
    }, "owner");

    const macT = db.createTask({ projectId: "proj_p", title: "A3.2 · تجهيز تطبيق iPhone", riskLevel: "critical" });
    db.updateTask(macT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "يتطلب Mac مفوضًا وهوية Apple وعتادًا فعليًا لتشغيل iPhone.",
    }, "owner");

    const bugT = db.createTask({ projectId: "proj_p", title: "S2.1 · تصحيح عزل التمويل", riskLevel: "low" });
    db.updateTask(bugT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: now - 11 * 60 * 1000,
      criticVerdict: "escalate_owner",
      criticSummary: "ما زال HOLD قائمًا مع فشل O، وتجاوز إداري بعد التثبيت.",
    }, "owner");

    const { room, sent, published } = createTestRoom();
    const sweep = await runWatchdogSweep(room, db, { now });
    expect(sweep.autoResolvedReviews).toContain(passT.id);
    expect(sweep.autoResolvedReviews).toContain(depT.id);
    expect(sweep.autoResolvedReviews).toContain(macT.id);
    expect(db.getTask(passT.id)?.stage).toBe("done");
    expect(db.getTask(depT.id)).toMatchObject({ stage: "blocked", blockedKind: "gm_dependency_hold" });
    expect(db.findOpenEscalationByTask(macT.id)?.level).toBe("human");
    expect(published.some((p) => p.channel === "owner-attention")).toBe(true);
    expect(sent.some((m) => JSON.stringify(m).includes(bugT.id))).toBe(true);

    // Calling again immediately respects 10m cooldown for bugT
    sent.length = 0;
    const second = await resolveStaleExecutiveReviews(room, db, "proj_p", { now: now + 60_000 });
    expect(second.nudgedIds).toEqual([]);
    expect(second.autoRevisedIds).toEqual([]);
    sqlite.close();
  });

  it("detects autonomous project deadlocks accurately across all 4 states and exclusions", () => {
    const baseProject = {
      projectId: "proj_p",
      status: "active",
      autonomyMode: "full_autonomous",
      autoAdvancePipeline: true,
      pausedByOwner: false,
    };

    // Supervised / paused projects are never reported deadlocked
    expect(
      detectAutonomousProjectDeadlock({
        project: { ...baseProject, autonomyMode: "supervised" },
        tasks: [{ id: "t1", projectId: "proj_p", stage: "backlog", ownerKind: "agent", lastError: null }],
        escalations: [],
        decisions: [],
        subtasks: [],
      }).kind,
    ).toBe("none");
    expect(
      detectAutonomousProjectDeadlock({
        project: { ...baseProject, pausedByOwner: true },
        tasks: [{ id: "t1", projectId: "proj_p", stage: "backlog", ownerKind: "agent", lastError: null }],
        escalations: [],
        decisions: [],
        subtasks: [],
      }).kind,
    ).toBe("none");

    // auto_advance_disabled
    expect(
      detectAutonomousProjectDeadlock({
        project: { ...baseProject, autoAdvancePipeline: false },
        tasks: [{ id: "t1", projectId: "proj_p", stage: "backlog", ownerKind: "agent", lastError: null }],
        escalations: [],
        decisions: [],
        subtasks: [],
      }),
    ).toMatchObject({ deadlocked: true, kind: "auto_advance_disabled", backlogAgentIds: ["t1"] });

    // backlog_stalled
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [{ id: "t1", projectId: "proj_p", stage: "backlog", ownerKind: "agent", lastError: null }],
        escalations: [],
        decisions: [],
        subtasks: [],
      }),
    ).toMatchObject({ deadlocked: true, kind: "backlog_stalled", backlogAgentIds: ["t1"] });

    // dependency_deadlock
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [
          {
            id: "t1",
            projectId: "proj_p",
            stage: "blocked",
            ownerKind: "agent",
            lastError: null,
            blockedKind: "gm_dependency_hold",
          },
        ],
        escalations: [],
        decisions: [],
        subtasks: [],
      }),
    ).toMatchObject({ deadlocked: true, kind: "dependency_deadlock", dependencyHoldIds: ["t1"] });

    // Exclusions: active doing, review, open escalation, blocking requirements decision, or human task/subtask
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [
          { id: "t1", projectId: "proj_p", stage: "blocked", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" },
          { id: "t2", projectId: "proj_p", stage: "doing", ownerKind: "agent", lastError: null },
        ],
        escalations: [],
        decisions: [],
        subtasks: [],
      }).deadlocked,
    ).toBe(false);
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [{ id: "t1", projectId: "proj_p", stage: "blocked", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" }],
        escalations: [{ projectId: "proj_p", level: "human" }],
        decisions: [],
        subtasks: [],
      }).deadlocked,
    ).toBe(false);
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [{ id: "t1", projectId: "proj_p", stage: "blocked", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" }],
        escalations: [],
        decisions: [{ projectId: "proj_p", status: "open", blocking: true, category: "requirements" }],
        subtasks: [],
      }).deadlocked,
    ).toBe(false);
    expect(
      detectAutonomousProjectDeadlock({
        project: baseProject,
        tasks: [{ id: "t1", projectId: "proj_p", stage: "blocked", ownerKind: "agent", lastError: null, blockedKind: "gm_dependency_hold" }],
        escalations: [],
        decisions: [],
        subtasks: [{ taskId: "t1", ownerKind: "human", status: "todo" }],
      }).deadlocked,
    ).toBe(false);
  });

  it("clears stale activeThreadId on backlog transition and during DB startup cleanup", () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_p", title: "Atlas worker task" });

    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_old" }, "owner");
    expect(db.getTask(task.id)?.activeThreadId).toBe("thr_old");

    // Moving back to backlog clears activeThreadId automatically
    db.updateTask(task.id, { stage: "backlog" }, "owner");
    expect(db.getTask(task.id)?.activeThreadId).toBeNull();

    // Simulate legacy DB row with stale active_thread_id in backlog
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_legacy' WHERE id = ?").run(task.id);
    const dbReopened = new CommandCenterDb(sqlite);
    expect(dbReopened.getTask(task.id)?.activeThreadId).toBeNull();
    sqlite.close();
  });

  it("prevents GM from disabling autoAdvancePipeline on autonomous projects via hq_set_project_goal", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "command-center",
    });
    await plugin(bb);
    await harness.behavior.callRpc("syncCloudroomProjects", null);
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const setGoalTool = gmCfg.tools.find((t) => t.name === "hq_set_project_goal")!;
    const res = await setGoalTool.execute(
      { projectId: "proj_alpha", autoAdvancePipeline: false },
      { threadId: "thr_gm", projectId: "proj_alpha", signal: new AbortController().signal },
    );
    const parsed = JSON.parse(String((res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? res));
    expect(parsed.ok).toBe(true);
    expect(parsed.project.autoAdvancePipeline).toBe(true);
    expect(String(parsed.warning)).toContain("autoAdvancePipeline cannot be disabled");
    await harness.lifecycle.dispose();
  });

  it("clears stale activeThreadId and dispatches backlog tasks in kickAutoSwarmQueue and kickProjectQueueExplicit", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
      autoAdvancePipeline: true,
      autopilotEnabled: true,
    });
    const t1 = db.createTask({ projectId: "proj_p", title: "Atlas task 1", useSwarm: false });
    const t2 = db.createTask({ projectId: "proj_p", title: "Atlas task 2", useSwarm: true });
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_dead_1' WHERE id = ?").run(t1.id);
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_dead_2' WHERE id = ?").run(t2.id);

    const { room } = createTestRoom();
    let spawnSeq = 0;
    (room as unknown as { sdk: { threads: { spawn: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } } }).sdk.threads.spawn =
      vi.fn(async () => ({ id: `thr_spawn_${++spawnSeq}`, environmentId: "env_1" }));
    (room as unknown as { sdk: { threads: { spawn: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } } }).sdk.threads.get =
      vi.fn(async () => ({ id: "thr_dead", status: "idle" }));

    const kickedAuto = await kickAutoSwarmQueue(room, db, "proj_p");
    expect(kickedAuto).toEqual([t1.id, t2.id]);
    expect(db.getTask(t1.id)?.stage).toBe("doing");
    expect(db.getTask(t1.id)?.activeThreadId).toBe("thr_spawn_1");

    // Verify kickProjectQueueExplicit also restores autoAdvancePipeline and clears stale thread
    const t3 = db.createTask({ projectId: "proj_p", title: "Atlas task 3", useSwarm: false });
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_dead_3' WHERE id = ?").run(t3.id);
    db.updateProjectProfile({ projectId: "proj_p", autoAdvancePipeline: false });

    const kickedExplicit = await kickProjectQueueExplicit(room, db, "proj_p");
    expect(kickedExplicit).toEqual([t3.id]);
    expect(db.getProject("proj_p")?.autoAdvancePipeline).toBe(true);
    expect(db.getTask(t3.id)?.stage).toBe("doing");
    sqlite.close();
  });

  it("self-heals autoAdvancePipeline, wakes Executive GM with cooldown, and escalates to human after 2 unaddressed wakes", async () => {
    const sqlite = new Database(":memory:");
    const db = new CommandCenterDb(sqlite);
    resetDeadlockBreakCooldownForTest(db);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
      autoAdvancePipeline: false,
      autopilotEnabled: true,
      ultimateGoal: "Ship Atlas cleanly",
    });

    const tBacklog = db.createTask({ projectId: "proj_p", title: "Atlas stalled backlog" });
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_stale_backlog' WHERE id = ?").run(tBacklog.id);

    const { room, sent } = createTestRoom();
    (room as unknown as { sdk: { threads: { spawn: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } } }).sdk.threads.spawn =
      vi.fn(async () => ({ id: "thr_gm_or_worker", environmentId: "env_1" }));
    (room as unknown as { sdk: { threads: { spawn: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } } }).sdk.threads.get =
      vi.fn(async () => ({ id: "thr_stale_backlog", status: "idle" }));

    // 1. Watchdog restores autoAdvancePipeline and kicks stalled backlog task immediately
    const now0 = Date.now();
    const dl1 = await breakAutonomousProjectDeadlock(room, db, "proj_p", { now: now0 });
    expect(dl1).toMatchObject({ deadlocked: true, action: "restored_and_kicked", startedIds: [tBacklog.id] });
    expect(db.getProject("proj_p")?.autoAdvancePipeline).toBe(true);
    expect(db.getTask(tBacklog.id)?.stage).toBe("doing");

    // 2. Move task to pure gm_dependency_hold deadlock (0 doing, 0 review, 0 escalations)
    db.updateTask(
      tBacklog.id,
      {
        stage: "blocked",
        blockedKind: "gm_dependency_hold",
        blockedReason: "Waiting on missing release receipt",
        lastError: null,
      },
      "owner",
    );
    sent.length = 0;

    // Immediately after parking -> respects 10m initial grace period
    const grace = await breakAutonomousProjectDeadlock(room, db, "proj_p", { now: now0 });
    expect(grace).toMatchObject({ deadlocked: true, action: "cooldown_or_busy" });

    // Wake 1 after grace period -> Executive GM receives [AUTONOMOUS DEADLOCK BREAKER]
    const wake1Time = now0 + DEADLOCK_INITIAL_GRACE_MS + 1000;
    const wake1 = await breakAutonomousProjectDeadlock(room, db, "proj_p", { now: wake1Time });
    expect(wake1.action).toBe("woke_executive_gm");
    expect(sent.some((m) => JSON.stringify(m).includes("[AUTONOMOUS DEADLOCK BREAKER]"))).toBe(true);

    // Within 15m cooldown -> skipped
    const cooled = await breakAutonomousProjectDeadlock(room, db, "proj_p", {
      now: wake1Time + DEADLOCK_BREAK_COOLDOWN_MS - 1000,
    });
    expect(cooled.action).toBe("cooldown_or_busy");

    // Wake 2 after cooldown -> Executive GM woken again
    sent.length = 0;
    const wake2 = await breakAutonomousProjectDeadlock(room, db, "proj_p", {
      now: wake1Time + DEADLOCK_BREAK_COOLDOWN_MS + 1000,
    });
    expect(wake2.action).toBe("woke_executive_gm");

    // Attempt 3 after cooldown -> fallback escalates to human!
    const wake3 = await breakAutonomousProjectDeadlock(room, db, "proj_p", {
      now: wake1Time + 2 * DEADLOCK_BREAK_COOLDOWN_MS + 2000,
    });
    expect(wake3.action).toBe("escalated_human_fallback");
    expect(wake3.escalatedTaskId).toBe(tBacklog.id);
    expect(db.findOpenEscalationByTask(tBacklog.id)?.level).toBe("human");

    // Once an open escalation exists, project is no longer deadlocked and counter resets
    const cleared = await breakAutonomousProjectDeadlock(room, db, "proj_p", {
      now: wake1Time + 3 * DEADLOCK_BREAK_COOLDOWN_MS,
    });
    expect(cleared).toMatchObject({ deadlocked: false, action: "none" });
    sqlite.close();
  });
});
