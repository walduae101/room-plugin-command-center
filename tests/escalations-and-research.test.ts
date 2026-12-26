// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { CommandCenterDb } from "../src/server/db";
import { L1_TIMEOUT_MS, sweepTimedOutEscalations } from "../src/server/escalations";

describe("Command Center v4: L1 -> L2 -> L3 -> L3.5 Research Escalation Ladder", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function setup() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-v4-"));
    tempDirs.push(dir);
    const spawned: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    const stopped: string[] = [];
    const realtimeEvents: Array<{ name: string; payload: unknown }> = [];
    let seq = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "command-center",
      dataDir: dir,
      sdk: {
        plugins: {
          list: async () => [{ id: "sites", enabled: false, status: "disabled" }],
        },
        projects: {
          list: async (args?: { includePersonal?: boolean }) => {
            const base = [
              { id: "proj_alpha", name: "Atlas", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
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
            makeThreadResponse({
              id: threadId,
              projectId: "proj_alpha",
              archivedAt: null,
              deletedAt: null,
              status: "idle",
            } as never),
          stop: async ({ threadId }: { threadId: string }) => {
            stopped.push(threadId);
            return { ok: true };
          },
          output: async () => ({ output: "Done investigating" }),
          send: async (args: Record<string, unknown>) => {
            sent.push(args);
            return { ok: true };
          },
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: {
          diffFiles: async () => ({ files: [] }),
        },
      } as never,
    });

    const origPublish = bb.realtime.publish.bind(bb.realtime);
    bb.realtime.publish = ((name: string, payload: unknown) => {
      realtimeEvents.push({ name, payload });
      return origPublish(name, payload as never);
    }) as typeof bb.realtime.publish;

    await plugin(bb);
    return { bb, harness, spawned, sent, stopped, realtimeEvents };
  }

  async function findTool(
    harness: Awaited<ReturnType<typeof setup>>["harness"],
    role: string,
    toolName: string,
    extraMeta: Record<string, unknown> = {},
  ) {
    const ctx = makePluginAgentConfigurationContext({
      pluginMetadata: { boardRole: role, ...extraMeta },
    });
    const cfg = await harness.behavior.resolveAgentConfiguration(ctx);
    const tool = cfg.tools.find((t) => t.name === toolName);
    if (!tool) throw new Error(`Tool ${toolName} not found for role ${role}`);
    return {
      execute: (params: Record<string, unknown>) =>
        tool.execute(params as never, ctx as never),
    };
  }

  it("routes worker help & failures to L1 Project GM without bothering owner, and resolves cleanly", async () => {
    const { harness, sent, realtimeEvents } = await setup();

    const created = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_alpha",
      title: "T3.2 Load test",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; activeThreadId: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;

    // Worker calls hq_worker_request_help -> goes to L1 Project GM, NOT owner decisions or red blocked!
    const helpTool = await findTool(harness, "worker", "hq_worker_request_help", { taskId });
    await helpTool.execute({
      taskId,
      prompt: "Port 22 closed on target server",
      choices: ["Wait for T3.1", "Run local mock"],
    });

    const afterHelp = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: {
        tasks: Array<{ id: string; stage: string }>;
        decisions: Array<{ id: string }>;
        escalations: Array<{ id: string; level: string; l1Attempts: number }>;
      };
    };
    expect(afterHelp.snapshot.tasks[0]?.stage).toBe("doing");
    expect(afterHelp.snapshot.decisions.length).toBe(0);
    expect(afterHelp.snapshot.escalations[0]).toMatchObject({
      level: "project_gm",
      l1Attempts: 1,
    });
    expect(sent.some((m) => JSON.stringify(m).includes("[L1 PROJECT GM OBSTACLE]"))).toBe(true);
    expect(realtimeEvents.some((e) => e.name === "owner-attention")).toBe(false);

    // L1 Project GM resolves it -> resumes/defers cleanly
    const escId = afterHelp.snapshot.escalations[0]!.id;
    const resolveTool = await findTool(harness, "project_gm", "hq_resolve_escalation", {
      projectId: "proj_alpha",
    });
    await resolveTool.execute({
      escalationId: escId,
      resolutionSummary: "Use local mock load test until T3.1 deploys",
      workerGuidance: "Execute local simulation with 60 virtual rooms and record results.",
      action: "steer",
    });

    const afterResolve = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: {
        escalations: Array<{ id: string; level: string; resolvedBy: string }>;
      };
    };
    expect(afterResolve.snapshot.escalations[0]).toMatchObject({
      level: "resolved",
      resolvedBy: "project_gm",
    });
    expect(sent.some((m) => JSON.stringify(m).includes("[PROJECT_GM SOLUTION]"))).toBe(true);

    await harness.lifecycle.dispose();
  });

  it("escalates L1 -> L2 Executive GM (manual & timeout) and L2 can resolve without notifying owner", async () => {
    const { bb, harness, sent, realtimeEvents } = await setup();

    const created = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_alpha",
      title: "Fix build pipeline",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; activeThreadId: string }> } };
    const task = created.snapshot.tasks[0]!;

    // Worker failure routes to L1 instead of blocking directly
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: task.activeThreadId }),
      error: "ENOENT signing config",
    });

    const snap1 = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { escalations: Array<{ id: string; level: string }>; tasks: Array<{ stage: string }> };
    };
    expect(snap1.snapshot.tasks[0]?.stage).toBe("doing");
    const escId = snap1.snapshot.escalations[0]!.id;
    expect(snap1.snapshot.escalations[0]?.level).toBe("project_gm");

    // Simulate L1 timeout via DB + sweepTimedOutEscalations
    const db = new CommandCenterDb(bb.storage.database());
    db.updateEscalation(escId, { levelEnteredAt: Date.now() - L1_TIMEOUT_MS - 1000 });
    const sweep = await sweepTimedOutEscalations(bb, db);
    expect(sweep.escalatedToL2).toContain(escId);
    expect(sent.some((m) => JSON.stringify(m).includes("[L2 EXECUTIVE GM ESCALATION]"))).toBe(true);
    expect(realtimeEvents.some((e) => e.name === "owner-attention")).toBe(false);

    // L2 Executive GM resolves it directly
    const l2Resolve = await findTool(harness, "gm", "hq_resolve_escalation");
    await l2Resolve.execute({
      escalationId: escId,
      resolutionSummary: "Switched to unsigned debug build for verification",
      workerGuidance: "Run unsigned debug verification and continue.",
      action: "redispatch",
    });

    const snap2 = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { escalations: Array<{ id: string; level: string; resolvedBy: string }> };
    };
    expect(snap2.snapshot.escalations[0]).toMatchObject({
      level: "resolved",
      resolvedBy: "executive_gm",
    });
    expect(realtimeEvents.some((e) => e.name === "owner-attention")).toBe(false);

    await harness.lifecycle.dispose();
  });

  it("escalates L2 -> L3 human, auto-launches L3.5 Research Advisor for Top 3 solutions, and supports 1-click apply + undo", async () => {
    const { harness, spawned, realtimeEvents } = await setup();

    const created = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_alpha",
      title: "Production SSH cutover",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;

    // Raise obstacle -> L1 -> L2
    const helpTool = await findTool(harness, "worker", "hq_worker_request_help", { taskId });
    await helpTool.execute({
      taskId,
      prompt: "SSH port 22 closed on CloudHost host",
      choices: ["Open SSH temporarily", "Defer T3.1"],
    });
    const esc1 = ((await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { escalations: Array<{ id: string }> };
    }).snapshot.escalations[0]!;

    const l1Esc = await findTool(harness, "project_gm", "hq_escalate_to_executive", {
      projectId: "proj_alpha",
    });
    await l1Esc.execute({
      escalationId: esc1.id,
      l1Summary: "Requires cloud firewall access",
      whatWasTried: "Checked local CLI credentials and port status",
    });

    // L2 escalates to human -> emits owner-attention AND auto-triggers L3.5 Research Advisor
    const l2Human = await findTool(harness, "gm", "hq_escalate_to_human");
    await l2Human.execute({
      escalationId: esc1.id,
      plainSummary: "يلزم فتح منفذ SSH مؤقتاً على خادم CloudHost أو تأجيل الإطلاق.",
      whyHumanNeeded: "صلاحيات جدار الحماية السحابي بيد المالك فقط.",
      choices: ["فتح مؤقت", "تأجيل"],
    });

    // Wait one microtask tick for async auto-research spawn
    await new Promise((r) => setTimeout(r, 30));

    expect(realtimeEvents.some((e) => e.name === "owner-attention")).toBe(true);
    const researchSpawn = spawned.find(
      (s) => (s.pluginMetadata as { boardRole?: string } | undefined)?.boardRole === "research_advisor",
    );
    expect(researchSpawn).toBeTruthy();

    // Research Advisor submits Top 3 ranked solutions
    const submitTool = await findTool(harness, "research_advisor", "hq_submit_research_options", {
      escalationId: esc1.id,
    });
    await submitTool.execute({
      escalationId: esc1.id,
      solutions: [
        {
          rank: 1,
          title: "فتح المنفذ مؤقتاً لمدة 15 دقيقة",
          plainSummary: "تفتح المنفذ لعنوان جهازك فقط، ينفّذ الوكيل النشر ثم يُغلق تلقائياً.",
          pros: "أسرع وأكثر أماناً",
          cons: "يتطلب دقيقة من لوحة CloudHost",
          effort: "1 دقيقة",
          risk: "low",
          confidence: 92,
          executionPlan: "Deploy verified bundle via temporary scoped SSH rule, then revoke.",
          recommended: true,
        },
        {
          rank: 2,
          title: "الاعتماد على Bastion Session",
          plainSummary: "نفق مؤقت من CloudHost بدون فتح أي منفذ عام.",
          pros: "بدون فتح port 22",
          cons: "خطوات إعداد أطول",
          effort: "10 دقائق",
          risk: "low",
          confidence: 84,
          executionPlan: "Use OCI Bastion port forwarding to deploy.",
          recommended: false,
        },
        {
          rank: 3,
          title: "تأجيل الإطلاق الحي حالياً",
          plainSummary: "إبقاء المهمة في الانتظار وإكمال الاختبارات المحلية.",
          pros: "صفر مخاطرة",
          cons: "يتأخر التحديث الحي",
          effort: "0 دقيقة",
          risk: "low",
          confidence: 78,
          executionPlan: "Defer deployment to backlog and continue local QA.",
          recommended: false,
        },
      ],
    });

    const afterResearch = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: {
        escalations: Array<{
          id: string;
          level: string;
          researchStatus: string;
          researchSolutions: Array<{ rank: number; recommended: boolean }>;
        }>;
      };
    };
    const escReady = afterResearch.snapshot.escalations[0]!;
    expect(escReady.level).toBe("human");
    expect(escReady.researchStatus).toBe("ready");
    expect(escReady.researchSolutions.length).toBe(3);
    expect(escReady.researchSolutions[0]?.recommended).toBe(true);
    expect(escReady.researchSolutions[1]?.recommended).toBe(false);

    // 1-Click apply with 5s undo buffer, then UNDO cancels dispatch and restores card
    await harness.behavior.callRpc("applyEscalationChoice", {
      escalationId: esc1.id,
      solutionRank: 1,
      delayDispatchMs: 5000,
    });
    const afterUndo = (await harness.behavior.callRpc("undoEscalationChoice", {
      escalationId: esc1.id,
    })) as {
      snapshot: { escalations: Array<{ level: string; resolvedBy: string }> };
    };
    expect(afterUndo.snapshot.escalations[0]).toMatchObject({
      level: "human",
      resolvedBy: "none",
    });

    // Apply immediately (delayDispatchMs: 0) -> resolves and redispatches worker
    const spawnsBefore = spawned.length;
    await harness.behavior.callRpc("applyEscalationChoice", {
      escalationId: esc1.id,
      solutionRank: 1,
      delayDispatchMs: 0,
    });
    expect(spawned.length).toBeGreaterThan(spawnsBefore);

    await harness.lifecycle.dispose();
  });
});
