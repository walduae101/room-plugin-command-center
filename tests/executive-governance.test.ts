import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext } from "@cloudroom-dev/plugin-sdk/testing";
import {
  classifyBlockedTaskHandling,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectAutonomousProjectDeadlock,
  detectHoldOrIncompleteEvidence,
  humanizeTechnicalText,
} from "../src/shared/governance-policy";
import { localDayKey } from "../src/shared/local-day";
import { ExecutiveCenterDb } from "../src/server/db";
import { evaluateTaskWithCritic } from "../src/server/critic";
import {
  DEADLOCK_BREAK_COOLDOWN_MS,
  DEADLOCK_INITIAL_GRACE_MS,
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  evaluateAndRouteReviewTask,
  kickAutoSwarmQueue,
  resetDeadlockBreakCooldownForTest,
  resetExecutiveReviewCooldownForTest,
  resolveStaleExecutiveReviews,
  retriageFullAutonomousReviews,
  triageAutonomousBlockedTasks,
} from "../src/server/orchestrator";
import { takeRightsObstaclesAway } from "../src/server/escalations";
import { clearRightsRequestState } from "../src/server/proof-of-rights";
import { runWatchdogSweep } from "../src/server/watchdog";
import plugin from "../server";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

function createTestRoom(opts?: { criticResult?: unknown }) {
  const sent: unknown[] = [];
  const published: Array<{ channel: string; payload: unknown }> = [];
  const room = {
    pluginId: "executive-center",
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
        title: "B8.1 · بناء صفحة ويب مستقلة ومطابقة بيانات النسختين",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "B2.1 · إصلاح عزل الفواتير بعد الحجز والموعد",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "عزل اتجاه LTR للسلاسل والمراجع الرقمية في تصدير PDF",
      }).requiresOwner,
    ).toBe(false);
    expect(
      classifyOwnerBusinessGate({
        title: "C3.1 · إعداد نسخة Android وحزمة Google Play",
      }).requiresOwner,
    ).toBe(false);

    // Genuine owner gates
    expect(
      classifyOwnerBusinessGate({ title: "C4.2 · إرسال النسخ المعتمدة والتأكد من ظهورها في المتجر" }),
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
          "يمكن تمرير S2.3 autonomously: تحقق مستقل 9/9، وHOLD stays in force without a deploy.",
        caveats: ["HOLD stays in force without a deploy"],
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
    const db = new ExecutiveCenterDb(sqlite);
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
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_p",
      autonomyMode: "full_autonomous",
    });

    const holdTask = db.createTask({
      projectId: "proj_p",
      title: "B8.3 · جمع القوائم وإعادة فحص الحزم",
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
      title: "C4.2 · إرسال النسخ المعتمدة والتأكد من ظهورها في المتجر",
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
      pluginId: "executive-center",
    });
    await plugin(bb);
    new ExecutiveCenterDb(bb.storage.database()).syncProjects([{ id: "proj_alpha", name: "Alpha", kind: "standard" }]);

    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });
    await letCount(harness);

    const createdInternal = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "T8.1 · بناء ويب مستقل محلي",
      riskLevel: "high",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const internalId = createdInternal.snapshot.tasks.find((t) =>
      t.title.includes("T8.1"),
    )!.id;

    const createdOwner = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "C4.2 · إرسال النسخ المعتمدة للمتجر",
      riskLevel: "critical",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const ownerId = createdOwner.snapshot.tasks.find((t) =>
      t.title.includes("C4.2"),
    )!.id;

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const reviewTool = gmCfg.tools.find((t) => t.name === "hq_gm_review_task")!;
    const ctx = {
      threadId: "thr_gm",
      thread: { pluginMetadata: { boardRole: "gm" } },
      projectId: "proj_alpha",
      signal: new AbortController().signal,
    };
    const db = new ExecutiveCenterDb(bb.storage.database() as never);
    for (const id of [internalId, ownerId]) {
      db.addEvidence({ taskId: id, kind: "report", summary: "Built and checked." });
      db.updateTask(id, { stage: "review" }, "owner");
    }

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
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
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
    ).toMatch(/^This work waits until it has been checked/);
    expect(resolveTextDir("C3.2 · إعداد نسخة iPhone", "ar")).toBe("rtl");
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
          projectId: "proj_atlas",
          title: "C2.3 · مراجعة الصور المرسلة في لوحة المشرف قبل النشر",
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
        projectId: "proj_atlas",
        title: "C3.2 · إعداد نسخة iPhone وحزمة App Store",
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
          projectId: "proj_atlas",
          title: "C4.2 · إرسال النسخ المعتمدة والتأكد من ظهورها في المتجر",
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
        projectId: "proj_sable",
        title: "B2.1 · إصلاح عزل الفواتير بعد الحجز والموعد",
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

  it("auto-resolves stale executive_review items in runWatchdogSweep (approve, defer, ask about a device, nudge idle GM)", async () => {
    resetExecutiveReviewCooldownForTest();
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", maxAutoRevisions: 2 });

    const now = Date.now();
    const oldTs = now - 25 * 60 * 1000;

    const passT = db.createTask({ projectId: "proj_p", title: "C2.3 · مراجعة الصور المرسلة", riskLevel: "low" });
    db.addEvidence({ taskId: passT.id, kind: "report", summary: "All checks passed cleanly." });
    db.updateTask(passT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "اجتازت المراجعة والاختبارات المطلوبة دون فحوص فاشلة.",
    }, "owner");

    const depT = db.createTask({ projectId: "proj_p", title: "C4.2 · إرسال النسخ المعتمدة", riskLevel: "critical" });
    db.updateTask(depT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "لم يحدث نشر أو إرسال، ولا توجد حزم معتمدة بعد.",
    }, "owner");

    const macT = db.createTask({ projectId: "proj_p", title: "C3.2 · إعداد نسخة iPhone", riskLevel: "critical" });
    db.updateTask(macT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: oldTs,
      criticVerdict: "escalate_owner",
      criticSummary: "يتطلب Mac مفوضًا وهوية Apple وعتادًا فعليًا لتشغيل iPhone.",
    }, "owner");

    const bugT = db.createTask({ projectId: "proj_p", title: "B2.1 · إصلاح عزل الفواتير", riskLevel: "low" });
    db.updateTask(bugT.id, {
      stage: "review",
      reviewLane: "executive_review",
      reviewLaneEnteredAt: now - 11 * 60 * 1000,
      criticVerdict: "escalate_owner",
      criticSummary: "ما زال HOLD قائمًا مع فشل O، وتجاوز إداري بعد التثبيت.",
    }, "owner");

    // From 8 in the morning the sweep also writes the message of the day, which goes out on the same channel.
    db.setMeta("day_message_told", localDayKey(now));
    const { room, sent, published } = createTestRoom();
    const sweep = await runWatchdogSweep(room, db, { now });
    expect(sweep.autoResolvedReviews).toContain(passT.id);
    expect(sweep.autoResolvedReviews).toContain(depT.id);
    expect(sweep.autoResolvedReviews).toContain(macT.id);
    expect(db.getTask(passT.id)?.stage).toBe("done");
    expect(db.getTask(depT.id)).toMatchObject({ stage: "blocked", blockedKind: "gm_dependency_hold" });
    expect(db.findOpenEscalationByTask(macT.id)?.level).toBe("project_gm");
    expect(published.some((p) => p.channel === "owner-attention")).toBe(false);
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

  it("a question for the owner is no excuse for the work beside it", () => {
    const project = { projectId: "proj_p", status: "active", autonomyMode: "full_autonomous", autoAdvancePipeline: true, pausedByOwner: false };
    const work = (id: string, stage: string, extra: object = {}) => ({ id, projectId: "proj_p", stage, ownerKind: "agent", lastError: null, ...extra });
    const look = (input: Partial<Parameters<typeof detectAutonomousProjectDeadlock>[0]>) =>
      detectAutonomousProjectDeadlock({ project, tasks: [], escalations: [], decisions: [], subtasks: [], ...input });
    const hisAnswer = { escalations: [{ projectId: "proj_p", level: "human" }] };

    for (const input of [
      { ...hisAnswer, tasks: [work("asked", "blocked"), work("behind", "backlog")] },
      { tasks: [work("asked", "review", { reviewLane: "owner" }), work("behind", "backlog")] },
      { tasks: [work("asked", "blocked", { ownerKind: "human" }), work("behind", "backlog")] },
      { tasks: [work("asked", "blocked"), work("behind", "backlog")], subtasks: [{ taskId: "asked", ownerKind: "human", status: "todo" }] },
    ]) {
      expect(look(input)).toMatchObject({ deadlocked: true, kind: "waits_for_owner", backlogAgentIds: ["behind"], dependencyHoldIds: [] });
      // Somebody works, or nothing but his own part is left.
      expect(look({ ...input, tasks: [...input.tasks, work("runs", "doing")] }).deadlocked).toBe(false);
      expect(look({ ...input, tasks: [...input.tasks, work("checked", "review", { reviewLane: "critic" })] }).deadlocked).toBe(false);
      expect(look({ ...input, tasks: input.tasks.filter((t) => t.id !== "behind") })).toMatchObject({ deadlocked: false, kind: "none" });
    }
    // The managers look into it already.
    expect(
      look({ escalations: [{ projectId: "proj_p", level: "human" }, { projectId: "proj_p", level: "project_gm" }], tasks: [work("asked", "blocked"), work("behind", "backlog")] })
        .deadlocked,
    ).toBe(false);
  });

  it("tells the manager twice to free the work behind the owner's question, and never asks him again", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", autopilotEnabled: true, ultimateGoal: "Ship Atlas cleanly" });
    const phone = db.createTask({ projectId: "proj_p", title: "Try the sign-in on the phone", useSwarm: false });
    const store = db.createTask({ projectId: "proj_p", title: "Prepare the store package", useSwarm: false, dependsOn: [phone.id] });
    const texts = db.createTask({ projectId: "proj_p", title: "Write the store texts", useSwarm: false, dependsOn: [store.id] });
    db.updateTask(phone.id, { stage: "blocked", blockedReason: "Waits for the owner's account" }, "owner");
    db.createEscalation({ projectId: "proj_p", taskId: phone.id, level: "human", obstacleSummary: "Can you sign in on the phone now?" });
    const { room, sent } = createTestRoom();
    const said = () => sent.map((m) => JSON.stringify(m)).filter((m) => m.includes("ONLY THE OWNER'S PART MAY WAIT"));
    const start = Date.now();
    const look = (minutes: number) => breakAutonomousProjectDeadlock(room, db, "proj_p", { now: start + minutes * 60_000 });

    expect(await look(1)).toMatchObject({ deadlocked: true, action: "cooldown_or_busy" });
    expect(await look(11)).toMatchObject({ action: "woke_executive_gm" });
    expect(said()).toHaveLength(1);
    for (const part of ["Can you sign in on the phone now?", phone.id, `behind it: [${store.id}]`, `behind it: [${texts.id}]`, "dependsOn", "do not ask him again"]) {
      expect(said()[0]).toContain(part);
    }
    expect(await look(20)).toMatchObject({ action: "cooldown_or_busy" });
    expect(await look(27)).toMatchObject({ action: "woke_executive_gm" });
    // He was told twice that these tasks stand still: more messages would only cost.
    resetDeadlockBreakCooldownForTest(db);
    for (const minutes of [45, 60, 90, 600]) expect(await look(minutes)).toMatchObject({ action: "none" });
    expect(said()).toHaveLength(2);
    expect(db.getSnapshot().escalations.filter((e) => e.level === "human")).toHaveLength(1);
    expect(db.getTask(store.id)?.stage).toBe("backlog");

    // Something else stands still now: that is news.
    const icons = db.createTask({ projectId: "proj_p", title: "Draw the icons", useSwarm: false, dependsOn: [phone.id] });
    expect(await look(700)).toMatchObject({ action: "woke_executive_gm" });
    expect(said()[2]).toContain(icons.id);

    // What he freed starts by itself with the next look.
    db.setTaskDependencies(store.id, []);
    expect(await look(720)).toMatchObject({ action: "restored_and_kicked", startedIds: [store.id] });
    sqlite.close();
  });

  it("clears stale activeThreadId on backlog transition and during DB startup cleanup", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_p", title: "Atlas worker task" });

    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_old" }, "owner");
    expect(db.getTask(task.id)?.activeThreadId).toBe("thr_old");

    // Moving back to backlog clears activeThreadId automatically
    db.updateTask(task.id, { stage: "backlog" }, "owner");
    expect(db.getTask(task.id)?.activeThreadId).toBeNull();

    // Simulate legacy DB row with stale active_thread_id in backlog
    sqlite.prepare("UPDATE tasks SET stage = 'backlog', active_thread_id = 'thr_legacy' WHERE id = ?").run(task.id);
    const dbReopened = new ExecutiveCenterDb(sqlite);
    expect(dbReopened.getTask(task.id)?.activeThreadId).toBeNull();
    sqlite.close();
  });

  it("prevents GM from disabling autoAdvancePipeline on autonomous projects via hq_set_project_goal", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
    });
    await plugin(bb);
    new ExecutiveCenterDb(bb.storage.database()).syncProjects([{ id: "proj_alpha", name: "Alpha", kind: "standard" }]);
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });
    await letCount(harness);

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const setGoalTool = gmCfg.tools.find((t) => t.name === "hq_set_project_goal")!;
    const res = await setGoalTool.execute(
      { projectId: "proj_alpha", autoAdvancePipeline: false },
      { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never,
    );
    const parsed = JSON.parse(String((res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? res));
    expect(parsed.ok).toBe(true);
    expect(parsed.project.autoAdvancePipeline).toBe(true);
    expect(String(parsed.warning)).toContain("autoAdvancePipeline cannot be disabled");
    await harness.lifecycle.dispose();
  });

  it("clears stale activeThreadId and dispatches backlog tasks in kickAutoSwarmQueue", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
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

    sqlite.close();
  });

  it("starts work that only waits for a proof of rights again, with the rule, instead of asking the owner", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    resetDeadlockBreakCooldownForTest(db);
    clearRightsRequestState();
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", autoAdvancePipeline: true, autopilotEnabled: true, ultimateGoal: "Ship Atlas cleanly" });
    const task = db.createTask({ projectId: "proj_p", title: "Put the picture in the lobby" });
    db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waiting for proof of the rights to the lobby picture", lastError: null }, "owner");
    const { room, sent } = createTestRoom();
    const spawn = vi.fn(async (_args: unknown) => ({ id: "thr_worker", environmentId: "env_1" }));
    Object.assign((room as unknown as { sdk: { threads: object } }).sdk.threads, { spawn });
    const read: string[] = [];
    const complete = async ({ prompt }: { prompt: string }) => {
      read.push(prompt);
      return { hisPart: "", onlyRights: true };
    };
    Object.assign(room, { experimental_aiServices: { complete } });

    const start = Date.now() + DEADLOCK_INITIAL_GRACE_MS + 1000;
    const actions: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const done = await breakAutonomousProjectDeadlock(room, db, "proj_p", { now: start + i * (DEADLOCK_BREAK_COOLDOWN_MS + 1000) });
      actions.push(done.action);
    }
    expect(actions).toEqual(["woke_executive_gm", "woke_executive_gm", "restored_and_kicked"]);
    expect(db.getTask(task.id)?.stage).toBe("doing");
    expect(db.findOpenEscalationByTask(task.id)).toBeNull();
    expect(JSON.stringify([...spawn.mock.calls, ...sent])).toContain("RIGHTS_ARE_YOURS");
    // All that is known of the task is read, not only why it is held.
    expect(read.some((prompt) => prompt.includes("Put the picture in the lobby"))).toBe(true);

    // A manager who holds it for the same again and again gets it set aside in the end, and the owner is still not asked.
    for (let i = 3; i < 15; i += 1) {
      if (db.getTask(task.id)?.stage === "doing") {
        db.updateTask(task.id, { stage: "blocked", activeThreadId: null, blockedKind: "gm_dependency_hold", blockedReason: "Waiting for proof of the rights to the lobby picture", lastError: null }, "owner");
      }
      const done = await breakAutonomousProjectDeadlock(room, db, "proj_p", { now: start + i * (DEADLOCK_BREAK_COOLDOWN_MS + 1000) });
      actions.push(done.action);
    }
    expect(actions.filter((action) => action === "restored_and_kicked")).toHaveLength(2);
    expect(actions).not.toContain("escalated_human_fallback");
    expect(db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "morning_quarantine" });
    expect(db.listEscalations({ taskId: task.id }).map((e) => e.level)).toEqual(["resolved", "resolved", "resolved"]);
  });

  it("a release that is not finished waits for a proof of rights as little as any other work", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    resetDeadlockBreakCooldownForTest(db);
    clearRightsRequestState();
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", autoAdvancePipeline: true, autopilotEnabled: true, ultimateGoal: "Ship Atlas cleanly" });
    const task = db.createTask({ projectId: "proj_p", title: "Publish the app on Google Play" });
    const held = { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Waiting for proof of the rights to the start picture", activeThreadId: null, lastError: null } as const;
    db.updateTask(task.id, held, "owner");
    const { room } = createTestRoom();
    Object.assign((room as unknown as { sdk: { threads: object } }).sdk.threads, { spawn: vi.fn(async () => ({ id: "thr_worker", environmentId: "env_1" })) });
    Object.assign(room, { experimental_aiServices: { complete: async () => ({ hisPart: "", onlyRights: true }) } });
    const actions: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const now = Date.now() + DEADLOCK_INITIAL_GRACE_MS + 1000 + i * (DEADLOCK_BREAK_COOLDOWN_MS + 1000);
      actions.push((await breakAutonomousProjectDeadlock(room, db, "proj_p", { now })).action);
      await takeRightsObstaclesAway(room, db);
      if (db.getTask(task.id)?.stage === "doing") db.updateTask(task.id, held, "owner");
    }
    expect(actions[2]).toBe("restored_and_kicked");
    expect(actions).not.toContain("escalated_human_fallback");
  });

  it.each([
    ["with dots", (text: string) => `${text.slice(0, 277).trim()}...`],
    ["without a sign", (text: string) => text.slice(0, 400)],
  ])("a hold that names a contract where the board cut its reason %s is his, and he reads of the contract", async (_how, inShort) => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    resetDeadlockBreakCooldownForTest(db);
    clearRightsRequestState();
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", autoAdvancePipeline: true, autopilotEnabled: true, ultimateGoal: "Ship Atlas cleanly" });
    const task = db.createTask({ projectId: "proj_p", title: "Record the voices" });
    const reason = `${"Nobody has shown the rights to the voices of the story. ".repeat(7)}The owner has to sign the contract with the studio first.`;
    const { id } = db.createEscalation({ projectId: "proj_p", taskId: task.id, workerThreadId: null, level: "executive_gm", obstacleSummary: "The voices", rawDetails: "", choices: [] });
    db.updateEscalation(id, { level: "resolved", resolvedBy: "executive_gm", resolutionSummary: reason });
    expect(inShort(reason)).not.toContain("contract with the studio");
    db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: inShort(reason), lastError: null }, "owner");
    const { room } = createTestRoom();
    const complete = async ({ prompt }: { prompt: string }) => ({ hisPart: "", onlyRights: !prompt.includes("contract with the studio") });
    Object.assign(room, { experimental_aiServices: { complete } });
    const actions: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const now = Date.now() + DEADLOCK_INITIAL_GRACE_MS + 1000 + i * (DEADLOCK_BREAK_COOLDOWN_MS + 1000);
      actions.push((await breakAutonomousProjectDeadlock(room, db, "proj_p", { now })).action);
    }
    expect(actions.at(-1)).toBe("escalated_human_fallback");
    await takeRightsObstaclesAway(room, db);
    expect(db.findOpenEscalationByTask(task.id)).toMatchObject({ level: "human", plainSummary: expect.stringContaining("sign the contract with the studio") });
  });

  it.each([
    ["You have to sign the contract with the studio for the rights to its songs before Friday.", true],
    ["Somebody has to buy the hosting plan for 40 dollars right now, or the game goes offline.", true],
    ["Please confirm that you own the rights to the pictures on Google Play.", false],
  ])("of what the board cut off he reads '%s' beside another matter of his: %s", async (sentence, isRead) => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    resetDeadlockBreakCooldownForTest(db);
    clearRightsRequestState();
    db.syncProjects([{ id: "proj_p", name: "Atlas", kind: "standard" }]);
    db.updateProjectProfile({ projectId: "proj_p", autonomyMode: "full_autonomous", autoAdvancePipeline: true, autopilotEnabled: true, ultimateGoal: "Ship Atlas cleanly" });
    const task = db.createTask({ projectId: "proj_p", title: "Record the voices" });
    const other = "The store account needs your password.";
    const reason = `${"Nobody has shown the rights to the voices of the story. ".repeat(7)}${sentence} ${other}`;
    const { id } = db.createEscalation({ projectId: "proj_p", taskId: task.id, workerThreadId: null, level: "executive_gm", obstacleSummary: "The voices", rawDetails: "", choices: [] });
    db.updateEscalation(id, { level: "resolved", resolvedBy: "executive_gm", resolutionSummary: reason });
    db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: `${reason.slice(0, 277).trim()}...`, lastError: null }, "owner");
    const { room } = createTestRoom();
    const complete = async ({ prompt }: { prompt: string }) => ({ hisPart: "", onlyRights: !prompt.includes(other) && !(isRead && prompt.includes(sentence)) });
    Object.assign(room, { experimental_aiServices: { complete } });
    for (let i = 0; i < 3; i += 1) {
      const now = Date.now() + DEADLOCK_INITIAL_GRACE_MS + 1000 + i * (DEADLOCK_BREAK_COOLDOWN_MS + 1000);
      await breakAutonomousProjectDeadlock(room, db, "proj_p", { now });
    }
    const card = db.findOpenEscalationByTask(task.id)!;
    expect(card.level).toBe("human");
    expect(card.plainSummary).toContain(other);
    expect(card.plainSummary.includes(sentence)).toBe(isRead);
  });

  it("self-heals autoAdvancePipeline, wakes Executive GM with cooldown, and escalates to human after 2 unaddressed wakes", async () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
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

    // The owner has the question now, and nothing else is left to do: the counter resets.
    const cleared = await breakAutonomousProjectDeadlock(room, db, "proj_p", {
      now: wake1Time + 3 * DEADLOCK_BREAK_COOLDOWN_MS,
    });
    expect(cleared).toMatchObject({ deadlocked: false, action: "none" });
    sqlite.close();
  });
});
