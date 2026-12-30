// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { isStoodStill } from "../src/server/board-language";
import { onlyBlockedStepsRemain } from "../src/server/escalations";
import { classifyTaskRisk, isRiskWithinAutoCap } from "../src/shared/model";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

describe("Executive Center v3: AI Critic, Watchdog, Rate-Limit Failover & Live Desk", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setup(aiCompleteImpl: (args: { prompt: string }) => Promise<Record<string, unknown>>) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-v3-"));
    tempDirs.push(dir);
    const spawned: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    let seq = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: {
          list: async () => [{ id: "sites", enabled: false, status: "disabled" }],
        },
        projects: {
          list: async (args?: { includePersonal?: boolean }) => {
            const base = [
              { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
            ];
            return args?.includePersonal
              ? [...base, { id: "proj_personal", name: "Personal", kind: "personal", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 }]
              : base;
          },
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
            spawned.push(args);
            return makeThreadResponse({
              id: `thr_${seq}`,
              projectId: String(args.projectId),
              environmentId: `env_${seq}`,
              title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_alpha", archivedAt: null, deletedAt: null, status: "idle" } as never),
          stop: async () => ({ ok: true }),
          output: async () => ({ output: "All tests passed (15/15)." }),
          send: async (args: Record<string, unknown>) => {
            sent.push(args);
            return { ok: true };
          },
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({
              threadId,
              descendantIds: ["sub_a", "sub_b"],
            })),
          }),
        },
        environments: {
          diffFiles: async () => ({
            files: [{ path: "src/a.ts", additions: 4, deletions: 1, changeKind: "modified" }],
          }),
        },
      } as never,
    });

    // Attach experimental_aiServices mock
    (bb as unknown as { experimental_aiServices: { complete: typeof aiCompleteImpl } }).experimental_aiServices = {
      complete: aiCompleteImpl,
    };

    await plugin(bb);
    return { harness, db: new ExecutiveCenterDb(bb.storage.database()), spawned, sent };
  }

  it.each([false, true])("holds all remaining blocked steps after prior work: %s", async (started) => {
    const { harness, spawned, sent } = await setup(async () => ({}));
    const rpc = harness.behavior.callRpc;
    const created = await byHand(harness).createTask({
      projectId: "proj_alpha", title: "Check physical run", useSwarm: false,
    }) as { snapshot: { tasks: Array<{ id: string }> } };
    const id = created.snapshot.tasks[0]!.id;
    if (started) {
      await rpc("dispatchTask", { taskId: id, stepIndex: 0 });
      const local = await byHand(harness).createSubtask({ taskId: id, title: "Local checks" }) as {
        snapshot: { subtasks: Array<{ id: string }> };
      };
      await rpc("updateSubtask", { id: local.snapshot.subtasks[0]!.id, status: "done" });
      await rpc("updateTask", { id, progressPct: 92 });
    }
    const added = await byHand(harness).createSubtask({ taskId: id, title: "Wait for receipt" }) as {
      snapshot: { subtasks: Array<{ id: string; title: string }> };
    };
    const child = added.snapshot.subtasks.find(s => s.title === "Wait for receipt")!.id;
    await rpc("updateSubtask", { id: child, status: "blocked" });
    await rpc("updateTask", { id, stage: "blocked" });
    const priorSpawns = spawned.length;
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    const snapshot = async () => (await rpc("getBoardSnapshot", null) as {
      snapshot: { tasks: Array<{ stage: string; lastError: string | null }>; escalations: Array<{ id: string; taskId: string; level: string }> };
    }).snapshot;
    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect((await snapshot()).tasks[0]?.stage).toBe("blocked");
    expect((await snapshot()).escalations).toHaveLength(0);
    expect(spawned).toHaveLength(priorSpawns);
    const ready = await byHand(harness).createSubtask({ taskId: id, title: "Ready to verify" }) as {
      snapshot: { subtasks: Array<{ id: string; title: string }> };
    };
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect((await snapshot()).escalations).toContainEqual(expect.objectContaining({ taskId: id }));

    // A dependency can become blocked while the recovery request is in flight.
    const pending = ready.snapshot.subtasks.find(s => s.title === "Ready to verify")!;
    await rpc("updateSubtask", { id: pending.id, status: "blocked" });
    const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } });
    const config = await harness.behavior.resolveAgentConfiguration(ctx);
    const resolve = config.tools.find(t => t.name === "hq_resolve_escalation")!;
    const before = [spawned.length, sent.length];
    await resolve.execute({
      escalationId: (await snapshot()).escalations[0]!.id, action: "steer",
      resolutionSummary: "All remaining work is on hold", workerGuidance: "Wait for prerequisites",
    } as never, ctx as never);
    await harness.behavior.runSchedule("executive-center-watchdog");
    const after = await snapshot();
    expect(after.tasks[0]).toMatchObject({ stage: "blocked", lastError: null });
    expect(after.escalations.map(e => e.level)).toEqual(["resolved"]);
    expect([spawned.length, sent.length]).toEqual(before);
  });

  it("knows the problem of work that stood still in both languages and in the words of an earlier version", () => {
    for (const problem of ["توقف هذا العمل دون سبب معروف: Run", "This work stopped, and nothing says why: Run", "Blocked task needs recovery: Run"]) {
      expect(isStoodStill(problem, "Run")).toBe(true);
      expect(isStoodStill(problem, "Another run")).toBe(false);
    }
    expect(isStoodStill("The build failed: Run", "Run")).toBe(false);
  });

  it("requires a real dependency and no runnable work for a hold", () => {
    const held = (...statuses: string[]) => onlyBlockedStepsRemain([
      { taskId: "other", status: "blocked" },
      ...statuses.map(status => ({ taskId: "target", status })),
    ], "target");
    expect(held("done", "review")).toBe(false);
    expect(held("blocked", "review", "todo")).toBe(false);
    expect(held("blocked", "review", "doing")).toBe(false);
    expect(held("blocked", "review", "done")).toBe(true);
  });

  it.each(["help", "failure"])("respects an explicit stop after worker %s without approving reviews or waking QA", async (source) => {
    const { harness, spawned, sent } = await setup(async () => ({}));
    const rpc = harness.behavior.callRpc;
    const created = await byHand(harness).createTask({
      projectId: "proj_alpha", title: "Device run", useSwarm: false,
    }) as { snapshot: { tasks: Array<{ id: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;
    const dispatched = await rpc("dispatchTask", { taskId, stepIndex: 0 }) as {
      snapshot: { tasks: Array<{ activeThreadId: string }> };
    };
    for (const status of ["review", "blocked"]) {
      const result = await byHand(harness).createSubtask({ taskId, title: status }) as {
        snapshot: { subtasks: Array<{ id: string; title: string }> };
      };
      const step = result.snapshot.subtasks.find(s => s.title === status)!;
      await rpc("updateSubtask", { id: step.id, status });
    }
    const runTool = async (boardRole: string, name: string, input: object) => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole, taskId } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      await config.tools.find(t => t.name === name)!.execute(input as never, ctx as never);
    };
    if (source === "failure") {
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: dispatched.snapshot.tasks[0]!.activeThreadId }),
        error: "Missing build inputs",
      });
    } else {
      await runTool("worker", "hq_worker_request_help", {
        taskId, prompt: "No private receipt", choices: ["Wait for receipt", "Check locally"],
      });
    }
    await rpc("stopTaskAgent", { taskId });
    const snapshot = async () => (await rpc("getBoardSnapshot", null) as {
      snapshot: { tasks: Array<{ stage: string }>; subtasks: Array<{ status: string }>;
        escalations: Array<{ id: string; level: string }> };
    }).snapshot;
    const before = [spawned.length, sent.length];
    await runTool("gm", "hq_resolve_escalation", {
      escalationId: (await snapshot()).escalations[0]!.id, action: "steer",
      resolutionSummary: "Keep the dependency hold", workerGuidance: "Wait for the receipt",
    });
    await rpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "full_autonomous" });
    await letCount(harness);
    await harness.behavior.runSchedule("executive-center-watchdog");
    const after = await snapshot();
    expect(after.tasks[0]).toMatchObject({ stage: "blocked", lastError: null });
    expect(after.subtasks.map(s => s.status).sort()).toEqual(["blocked", "review"]);
    expect(after.escalations.map(e => e.level)).toEqual(["resolved"]);
    expect([spawned.length, sent.length]).toEqual(before);
  });

  it("classifies task risks accurately across English and Arabic and enforces auto-approve caps", () => {
    expect(classifyTaskRisk("Update README copy")).toBe("low");
    expect(classifyTaskRisk("Refactor SQLite schema")).toBe("medium");
    expect(classifyTaskRisk("Deploy release OCI bundle")).toBe("high");
    expect(classifyTaskRisk("Open SSH port 22 on production server")).toBe("critical");
    expect(classifyTaskRisk("فحص مفتاح التوقيع على خادم حي")).toBe("critical");

    expect(isRiskWithinAutoCap("low", "none")).toBe(false);
    expect(isRiskWithinAutoCap("low", "low")).toBe(true);
    expect(isRiskWithinAutoCap("medium", "low")).toBe(false);
    expect(isRiskWithinAutoCap("medium", "medium")).toBe(true);
    expect(isRiskWithinAutoCap("high", "medium")).toBe(false);
    expect(isRiskWithinAutoCap("critical", "medium")).toBe(false);
  });

  it("keeps supervised default owner-gated, while autopilot_gated auto-approves low risk, revises up to cap, holds high risk, and supports undo", async () => {
    let criticQueue: Array<Record<string, unknown>> = [];
    const { harness, db, sent } = await setup(async () =>
      criticQueue.shift() ?? { verdict: "pass", confidence: 92, summary: "All checks green", gaps: [] },
    );

    // 1. Default autonomyMode is supervised: low-risk task stays in review
    const sup = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Add unit helper",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { projects: Array<{ autonomyMode: string; maxConcurrentSwarms: number }>; tasks: Array<{ id: string; activeThreadId: string }> } };
    expect(sup.snapshot.projects[0]?.autonomyMode).toBe("supervised");
    expect(sup.snapshot.projects[0]?.maxConcurrentSwarms).toBe(3);

    const supTask = sup.snapshot.tasks[0]!;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: supTask.activeThreadId }),
      lastAssistantText: "Done",
    });
    const afterSup = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string; approvalSource: string }> };
    };
    expect(afterSup.snapshot.tasks.find((t) => t.id === supTask.id)?.stage).toBe("review");

    // 2. Enable autopilot_gated + add milestone -> low-risk task auto-approves, closes milestone & audits GM!
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "autopilot_gated",
      autoApproveMaxRisk: "medium",
    });
    await letCount(harness);
    const msId = db.upsertMilestone({ projectId: "proj_alpha", title: "M1 Polish" }).id;

    criticQueue.push({ verdict: "pass", confidence: 90, summary: "Verified cleanly", gaps: [] });
    const lowRes = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      milestoneId: msId,
      title: "Polish helper copy",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string; activeThreadId: string }> } };
    const lowTask = lowRes.snapshot.tasks.find((t) => t.title === "Polish helper copy")!;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: lowTask.activeThreadId }),
      lastAssistantText: "Passed",
    });

    const afterAuto = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: {
        tasks: Array<{ id: string; stage: string; approvalSource: string }>;
        milestones: Array<{ id: string; status: string }>;
      };
    };
    expect(afterAuto.snapshot.tasks.find((t) => t.id === lowTask.id)).toMatchObject({
      stage: "done",
      approvalSource: "auto_critic",
    });
    expect(afterAuto.snapshot.milestones.find((m) => m.id === msId)?.status).toBe("done");
    expect(sent.some((m) => JSON.stringify(m).includes("[AUTONOMOUS MILESTONE AUDIT]"))).toBe(true);

    // Undo / Reopen moves it back to review
    await harness.behavior.callRpc("reopenAutoApprovedTask", { taskId: lowTask.id });
    const afterUndo = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string; approvalSource: string }> };
    };
    expect(afterUndo.snapshot.tasks.find((t) => t.id === lowTask.id)).toMatchObject({
      stage: "review",
      approvalSource: "none",
    });

    // 3. High/Critical risk NEVER auto-approves even if Critic says pass 99%
    criticQueue.push({ verdict: "pass", confidence: 99, summary: "Looks fine", gaps: [] });
    const critRes = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Deploy production release with SSH key",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string; riskLevel: string; activeThreadId: string }> } };
    const critTask = critRes.snapshot.tasks.find((t) => t.title.includes("production release"))!;
    expect(critTask.riskLevel).toBe("critical");
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: critTask.activeThreadId }),
      lastAssistantText: "Ready",
    });
    const afterCrit = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string }> };
    };
    expect(afterCrit.snapshot.tasks.find((t) => t.id === critTask.id)?.stage).toBe("review");

    // 4. Critic revise triggers autonomous retry (autoRevisionCount increments)
    criticQueue.push({ verdict: "revise", confidence: 70, summary: "Missing edge test", gaps: ["Add null check test"] });
    const revRes = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Add formatter utility",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string; activeThreadId: string }> } };
    const revTask = revRes.snapshot.tasks.find((t) => t.title === "Add formatter utility")!;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: revTask.activeThreadId }),
      lastAssistantText: "Draft ready",
    });
    const afterRev = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string; autoRevisionCount: number }> };
    };
    expect(afterRev.snapshot.tasks.find((t) => t.id === revTask.id)).toMatchObject({
      stage: "doing",
      autoRevisionCount: 1,
    });

    await harness.lifecycle.dispose();
  });

  it("handles rate-limit failover, watchdog pause/recovery, and live desk snapshot descendants", async () => {
    const { sent, harness, spawned } = await setup(async () => ({
      summary: "Alpha running 1 live Swarm.",
      highlights: ["Provider codex rate-limited; routed to claude"],
    }));

    // Rate-limit event blocks codex
    await harness.behavior.emitThreadEvent("experimental_provider.rateLimits" as never, {
      threadId: "thr_x",
      observedAtMs: Date.now(),
      rateLimits: {
        providerId: "codex",
        status: "blocked",
        reachedReason: "weekly limit",
        windows: [{ label: "7d", providerKey: "codex", resetsAtMs: Date.now() + 60_000, status: "blocked", usedPercent: 100 }],
      },
    } as never);

    // Builder pool has codex first, claude second -> must pick claude first!
    await harness.behavior.callRpc("upsertAgentSeat", {
      id: "seat_builder",
      name: "Builder",
      role: "Engineer",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      modelPool: [
        { providerId: "codex", model: "gpt-blocked", reasoningLevel: "high" },
        { providerId: "claude", model: "claude-healthy", reasoningLevel: "medium" },
      ],
    });

    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Routed task",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    expect(spawned[0]?.providerId).toBe("claude");
    expect(spawned[0]?.model).toBe("claude-healthy");

    // Live Desk Snapshot exposes descendants
    const desk = (await harness.behavior.callRpc("getLiveDeskSnapshot", {
      projectId: "proj_alpha",
    })) as {
      activeSwarms: Array<{ taskId: string; descendantCount: number }>;
    };
    expect(desk.activeSwarms[0]?.taskId).toBe(created.snapshot.tasks[0]!.id);
    expect(desk.activeSwarms[0]?.descendantCount).toBe(2);

    // Pause blocks watchdog recovery
    await harness.behavior.callRpc("pauseOrResumeProject", {
      projectId: "proj_alpha",
      paused: true,
    });
    const before = [spawned.length, sent.length];
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect([spawned.length, sent.length]).toEqual(before);

    await harness.lifecycle.dispose();
  });
});
