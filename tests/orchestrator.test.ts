// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import * as router from "../src/server/adaptive-router";
import * as orchestrator from "../src/server/orchestrator";
import { INSTRUCTIONS_LIMIT } from "../src/shared/model";
import { helperChatCommand } from "../src/shared/ui-model";
import {
  GM_TOOL_NAMES,
  PROJECT_GM_TOOL_NAMES,
  RESEARCH_ADVISOR_TOOL_NAMES,
  WORKER_TOOL_NAMES,
} from "../src/server/orchestrator";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

describe("Executive GM & pipeline orchestrator", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function setupHost(names = ["Alpha"]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-orch-"));
    tempDirs.push(dir);

    const spawned: Array<Record<string, unknown>> = [];
    const sent: Array<Record<string, unknown>> = [];
    const stopped: string[] = [];
    const updated: Array<Record<string, unknown>> = [];
    let spawnSeq = 0;

    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: {
          list: async () => [{ id: "sites", enabled: false, status: "disabled" }],
          enable: async () => ({ ok: true }),
        },
        projects: {
          list: async (args?: { includePersonal?: boolean }) => {
            const base = names.map((name) => (
              { id: `proj_${name.toLowerCase()}`, name, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 }
            ));
            if (args?.includePersonal) {
              return [
                ...base,
                { id: "proj_personal", name: "Personal", kind: "personal", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
              ];
            }
            return base;
          },
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            spawnSeq += 1;
            spawned.push(args);
            if (args.model === "fail-model") {
              throw new Error("quota exceeded");
            }
            const env = args.environment as { type: string; environmentId?: string } | undefined;
            // Simulate non-git fallback only when projectId === "proj_nogit"
            if (env?.type === "host" && args.projectId === "proj_nogit") {
              throw new Error("not a git repository");
            }
            return makeThreadResponse({
              id: `thr_${spawnSeq}`,
              projectId: String(args.projectId),
              environmentId: env?.environmentId ?? `env_${spawnSeq}`,
              visibility: (args.visibility as "hidden" | "visible") ?? "visible",
              title: String(args.title ?? ""),
            });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              projectId: "proj_personal",
              archivedAt: null,
              deletedAt: null,
            }),
          stop: async ({ threadId }: { threadId: string }) => {
            stopped.push(threadId);
            return { ok: true };
          },
          archive: async () => ({ ok: true }),
          output: async () => ({ output: "Completed step cleanly with passing tests." }),
          update: async (args: Record<string, unknown>) => {
            updated.push(args);
            return makeThreadResponse({ id: String(args.threadId) });
          },
          send: async (args: Record<string, unknown>) => {
            sent.push(args);
            return { ok: true };
          },
        },
      } as never,
    });

    await plugin(bb);
    return { harness, spawned, sent, stopped, updated };
  }

  it("routes GM recommendations and temporary switches to the scoped GM, never a worker", async () => {
    const { harness } = await setupHost();
    const recommend = vi.spyOn(router, "selectAdaptiveModelCandidates");
    const change = vi.spyOn(orchestrator, "switchAgentModelMidWork").mockResolvedValue({ ok: true });
    try {
      const meta = { boardRole: "project_gm", projectId: "proj_alpha" };
      const cfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: meta }),
      );
      const tool = cfg.tools.find((t) => t.name === "hq_model_controller")!;
      const ctx = { threadId: "thr_gm", thread: { pluginMetadata: meta }, projectId: meta.projectId,
        signal: new AbortController().signal };
      const request = { action: "switch_agent_model", role: "gm" };
      const result = await tool.execute(request, ctx);
      expect(change.mock.calls.at(-1)?.[2]).toMatchObject({ seatId: "seat_gm", projectId: "proj_alpha" });
      expect(JSON.parse(String(result))).toMatchObject({ ok: true, temporary: true });
      expect(await tool.execute({ ...request, seatId: "seat_builder" }, ctx)).toMatchObject({ isError: true });
      expect(change).toHaveBeenCalledTimes(1);
      await tool.execute({ action: "recommend_for_task", role: "gm" }, ctx);
      expect(recommend.mock.calls.at(-1)?.[1]).toMatchObject({
        seatId: "seat_gm", projectId: "proj_alpha", isGm: true, gmScope: "project", riskLevel: "critical",
      });
    } finally {
      recommend.mockRestore();
      change.mockRestore();
      await harness.lifecycle.dispose();
    }
  });

  it.each([null, "proj_alpha"])("launches the requested GM model for scope %s", async (projectId) => {
    const { harness, spawned } = await setupHost();
    try {
      await harness.behavior.callRpc("syncCloudroomProjects", null);
      const meta = { boardRole: "gm" };
      const cfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: meta }),
      );
      const tool = cfg.tools.find((t) => t.name === "hq_model_controller")!;
      const target = { providerId: "claude-code", model: "claude-opus-5-5[1m]" };
      const result = await tool.execute({
        action: "switch_agent_model", seatId: "seat_gm", ...target, ...(projectId ? { projectId } : {}),
      }, {
        threadId: "thr_gm", thread: { pluginMetadata: meta },
        projectId: "proj_personal", signal: new AbortController().signal,
      } as never);
      expect(JSON.parse(String(result))).toMatchObject({ ok: true, temporary: true, ...target });
      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toMatchObject({
        ...target, pluginMetadata: { boardRole: projectId ? "project_gm" : "gm" },
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("creates exactly one Executive GM thread idempotently on the personal project", async () => {
    const { harness, spawned } = await setupHost();

    const first = (await harness.behavior.callRpc("ensureGmThread", {})) as {
      threadId: string;
      created: boolean;
    };
    expect(first.created).toBe(true);
    expect(first.threadId).toBe("thr_1");
    expect(spawned[0]?.projectId).toBe("proj_personal");
    expect(spawned[0]?.pluginMetadata).toMatchObject({ boardRole: "gm" });

    const second = (await harness.behavior.callRpc("ensureGmThread", {})) as {
      threadId: string;
      created: boolean;
    };
    expect(second.created).toBe(false);
    expect(second.threadId).toBe("thr_1");
    expect(spawned.length).toBe(1);

    await harness.lifecycle.dispose();
  });

  it("dispatches hidden worktree worker, reuses environmentId across pipeline steps, stops hidden threads, and enforces owner approval", async () => {
    const { harness, spawned, stopped, updated } = await setupHost();

    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Implement auth guard",
      targetOutcome: "All protected endpoints return 401",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;

    // Step 0: Implement (spawns hidden managed-worktree)
    const afterDispatch = (await harness.behavior.callRpc("dispatchTask", {
      taskId,
    })) as {
      snapshot: {
        tasks: Array<{
          id: string;
          stage: string;
          activeThreadId: string;
          environmentId: string;
          threadVisibility: string;
        }>;
      };
    };
    const task1 = afterDispatch.snapshot.tasks[0]!;
    expect(task1.stage).toBe("doing");
    expect(task1.threadVisibility).toBe("hidden");
    expect(spawned[0]?.visibility).toBe("hidden");
    expect(spawned[0]?.environment).toMatchObject({
      type: "host",
      workspace: { type: "managed-worktree" },
    });

    // Toggle visibility to visible
    await harness.behavior.callRpc("toggleTaskThreadVisibility", {
      taskId,
      visibility: "visible",
    });
    expect(updated[0]).toMatchObject({ threadId: task1.activeThreadId, visibility: "visible" });

    // Switch back to hidden so idle cleanup stops it
    await harness.behavior.callRpc("toggleTaskThreadVisibility", {
      taskId,
      visibility: "hidden",
    });

    // Emit thread.idle -> stops hidden worker, captures evidence, moves to review at Owner Review gate
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: task1.activeThreadId }),
      lastAssistantText: "Implemented guard",
    });
    expect(stopped).toContain(task1.activeThreadId);

    const afterIdle = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ stage: string; environmentId: string }> };
    };
    expect(afterIdle.snapshot.tasks[0]?.stage).toBe("review");

    // Request changes -> reuses same environmentId
    await byHand(harness).requestTaskChanges({
      taskId,
      feedback: "Add test for expired token",
    });
    expect(spawned[1]?.environment).toEqual({
      type: "reuse",
      environmentId: task1.environmentId,
    });

    // Owner approves -> stage becomes done (100%)
    const afterApprove = (await byHand(harness).approveTask({
      taskId,
      note: "Verified diff and tests.",
    })) as { snapshot: { tasks: Array<{ stage: string; progressPct: number }> } };
    expect(afterApprove.snapshot.tasks[0]).toMatchObject({
      stage: "done",
      progressPct: 100,
    });

    await harness.lifecycle.dispose();
  });

  it("scopes agent tools strictly: the tools of the GM, of the Project GMs (no owner tools), 1 Research Advisor tool, 4 worker tools, 0 ordinary tools", async () => {
    const { harness } = await setupHost();

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "gm", version: 2 },
      }),
    );
    expect(GM_TOOL_NAMES.length).toBe(25);
    expect(gmCfg.tools.map((t) => t.name).sort()).toEqual([...GM_TOOL_NAMES].sort());
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_team_status");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_read_agent_chat");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_message_agent");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_read_project_history");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_audit_human_tasks");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_publish_board_site");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_propose_design_options");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_resolve_escalation");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_escalate_to_human");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_hire_project_agent");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_retire_project_agent");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_gm_review_task");
    expect(gmCfg.tools.map((t) => t.name)).toContain("hq_replan_project_scope");
    expect(gmCfg.instructions ?? "").toContain("NEVER emit /api/v1/plugins/thread-pages/http/page");
    expect((gmCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const projectGmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "project_gm", projectId: "proj_alpha", version: 4 },
      }),
    );
    expect(PROJECT_GM_TOOL_NAMES.length).toBe(23);
    expect(projectGmCfg.tools.map((t) => t.name).sort()).toEqual(
      [...PROJECT_GM_TOOL_NAMES].sort(),
    );
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_team_status");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_read_agent_chat");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_message_agent");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_read_project_history");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_hire_project_agent");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_retire_project_agent");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_gm_review_task");
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_replan_project_scope");
    // Its prompts tell it to ask the owner at real owner gates, so it must have the tool.
    expect(projectGmCfg.tools.map((t) => t.name)).toContain("hq_ask_owner_decision");
    expect(projectGmCfg.tools.map((t) => t.name)).not.toContain("hq_escalate_to_human");
    expect((projectGmCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const researchCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "research_advisor", escalationId: "missing", version: 4 },
      }),
    );
    expect(RESEARCH_ADVISOR_TOOL_NAMES.length).toBe(1);
    expect(researchCfg.tools.map((t) => t.name)).toEqual(["hq_submit_research_options"]);
    expect((researchCfg.instructions ?? "").length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const workerCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "worker", taskId: "missing" },
      }),
    );
    expect(workerCfg.tools.map((t) => t.name).sort()).toEqual(
      [...WORKER_TOOL_NAMES].sort(),
    );

    const plainCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: {} }),
    );
    expect(plainCfg.tools).toEqual([]);

    const cliStatus = await harness.behavior.runCli(["status"]);
    expect(cliStatus.exitCode).toBe(0);
    expect(cliStatus.stdout).toContain('"projects": 1');

    const cliPortfolio = await harness.behavior.runCli(["portfolio"]);
    expect(cliPortfolio.exitCode).toBe(0);
    expect(cliPortfolio.stdout).toContain("Alpha");

    const cliBad = await harness.behavior.runCli(["unknown"]);
    expect(cliBad.exitCode).toBe(1);

    await harness.lifecycle.dispose();
    vi.restoreAllMocks();
  });

  it("supports per-project GM auto vs custom, Autopilot goal intake & answer auto-resume, modelPool fallback, and sites gate", async () => {
    const { harness, spawned, sent } = await setupHost();

    // Auto project GM spawns a dedicated visible thread inside proj_alpha (isolated from Executive GM)
    const autoGm = (await harness.behavior.callRpc("ensureProjectGmThread", {
      projectId: "proj_alpha",
    })) as { threadId: string; scope: string };
    expect(autoGm.scope).toBe("project");
    expect(spawned[0]?.projectId).toBe("proj_alpha");

    // Custom project GM refreshes the dedicated thread on proj_alpha with chosen model/effort
    await harness.behavior.callRpc("updateProjectProfile", {
      projectId: "proj_alpha",
      ultimateGoal: "Ship billing portal",
      gmMode: "custom",
      gmProviderId: "codex",
      gmModel: "gpt-custom",
      gmReasoningLevel: "high",
    });
    const customGm = (await harness.behavior.callRpc("ensureProjectGmThread", {
      projectId: "proj_alpha",
      forceRecreate: true,
    })) as { threadId: string; scope: string };
    expect(customGm.scope).toBe("project");
    expect(customGm.threadId).not.toBe(autoGm.threadId);
    expect(spawned[1]).toMatchObject({
      projectId: "proj_alpha",
      providerId: "codex",
      model: "gpt-custom",
      reasoningLevel: "high",
    });

    // Autopilot intake sends prompt to project GM and sets intakeStatus = studying
    const intake = (await harness.behavior.callRpc("startGoalAutopilot", {
      projectId: "proj_alpha",
    })) as { threadId: string; status: string; snapshot: { projects: Array<{ intakeStatus: string }> } };
    expect(intake.threadId).toBe(customGm.threadId);
    expect(intake.status).toBe("studying");
    expect(intake.snapshot.projects[0]?.intakeStatus).toBe("studying");
    expect(JSON.stringify(sent[0])).toContain("[AUTOPILOT]");

    // Ask two requirements questions (single + multi) and answer them -> auto-resumes Autopilot
    const d1 = (await byHand(harness).askDecision({
      projectId: "proj_alpha",
      prompt: "Billing provider?",
      choices: ["Stripe", "Paddle"],
      recommendedChoices: ["Stripe"],
      selectionMode: "single",
      category: "requirements",
    })) as { snapshot: { decisions: Array<{ id: string }>; projects: Array<{ intakeStatus: string }> } };
    const id1 = d1.snapshot.decisions[0]!.id;
    expect(d1.snapshot.projects[0]?.intakeStatus).toBe("awaiting_answers");

    const d2 = (await byHand(harness).askDecision({
      projectId: "proj_alpha",
      prompt: "Supported currencies?",
      choices: ["USD", "AED", "EUR"],
      recommendedChoices: ["USD", "AED"],
      selectionMode: "multi",
      allowManual: true,
      category: "requirements",
    })) as { snapshot: { decisions: Array<{ id: string }> } };
    const id2 = d2.snapshot.decisions.find((d) => d.id !== id1)!.id;

    // Answering only one reaches the Project GM at once, but does NOT resume yet
    const partial = (await byHand(harness).submitDecisionAnswers({
      answers: [{ id: id1, selectedChoices: ["Stripe"] }],
    })) as { resumedProjects: string[] };
    expect(partial.resumedProjects).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.threadId).toBe(customGm.threadId);
    expect(JSON.stringify(sent[1])).toContain("Billing provider?");
    expect(JSON.stringify(sent[1])).toContain("Stripe");
    expect(JSON.stringify(sent[1])).not.toContain("Proceed now");

    // Answering the last one resumes Autopilot automatically
    const full = (await byHand(harness).submitDecisionAnswers({
      answers: [{ id: id2, selectedChoices: ["USD", "AED"], manualAnswer: "SAR later" }],
    })) as { resumedProjects: string[]; snapshot: { projects: Array<{ intakeStatus: string }> } };
    expect(full.resumedProjects).toEqual(["proj_alpha"]);
    expect(full.snapshot.projects[0]?.intakeStatus).toBe("running");
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[2])).toContain("[AUTOPILOT OWNER ANSWERS & DYNAMIC PLAN SYNC]");
    expect(JSON.stringify(sent[2])).toContain("SAR later");
    expect(JSON.stringify(sent[2])).not.toContain("Stripe");

    // ModelPool fallback: first model throws quota exceeded, second succeeds
    await harness.behavior.callRpc("upsertAgentSeat", {
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      modelPool: [
        { providerId: "codex", model: "fail-model", reasoningLevel: "high" },
        { providerId: "claude", model: "good-model", reasoningLevel: "medium" },
      ],
    });
    const taskRes = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Build checkout",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    const taskId = taskRes.snapshot.tasks[0]!.id;
    const dispatched = (await harness.behavior.callRpc("dispatchTask", {
      taskId,
    })) as { snapshot: { activity: Array<{ summary: string }> } };
    expect(
      dispatched.snapshot.activity.some((a) => a.summary.includes("claude/good-model (medium)")),
    ).toBe(true);
    const swarmSpawn = spawned.find((s) => s.model === "good-model")!;
    expect(swarmSpawn.pluginMetadata).toMatchObject({ useSwarm: true, swarmMaxAgents: 4 });
    expect(String(swarmSpawn.prompt)).toContain("room-cli thread spawn --parent-self --project");
    const chosen = { providerId: "codex", model: "gpt-6.3-astra" };
    const off = { providerId: "claude-code", model: "claude-opus-5-5[1m]", enabled: false };
    expect(helperChatCommand({ autoModelPlanMode: "strict_allowlist", autoModelPlan: [off, chosen] as never })).toContain(
      '--parent-self --provider codex --model "gpt-6.3-astra" --project',
    );

    // Task with Swarm disabled omits Swarm metadata flag and Swarm block
    const soloRes = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "One-line typo fix",
      pipelineTemplateId: "pipe_quick",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    const soloId = soloRes.snapshot.tasks.find((t) => t.id !== taskId)!.id;
    await harness.behavior.callRpc("dispatchTask", { taskId: soloId });
    const soloSpawn = spawned[spawned.length - 1]!;
    expect(soloSpawn.pluginMetadata).toMatchObject({ useSwarm: false });
    expect(String(soloSpawn.prompt)).not.toContain("## Swarm Mode");

    // Sites publishing refuses cleanly when Sites & files plugin is disabled
    const pub = (await harness.behavior.callRpc("publishBoardSite", {
      slug: "cc-test",
      isPublic: false,
    })) as { ok: boolean; requiresSitesPlugin?: boolean };
    expect(pub.ok).toBe(false);
    expect(pub.requiresSitesPlugin).toBe(true);

    // Without pictures the team chooses at once, and the GM hears when the owner takes another one.
    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const designTool = gmCfg.tools.find((t) => t.name === "hq_propose_design_options")!;
    const rawOut = await designTool.execute({
      projectId: "proj_alpha",
      prompt: "Pick dashboard layout",
      options: [
        { id: "d1", title: "Minimal Split", concept: "Clean two panes", palette: ["#181818", "#6448a8"], tags: ["minimal"], recommended: true },
        { id: "d2", title: "Card Grid", concept: "Friendly cards", palette: ["#222224", "#10a37f"], tags: ["cards", "friendly"], recommended: false },
        { id: "d3", title: "Compact Table", concept: "Dense table", palette: ["#111115", "#4d88f7"], tags: ["compact"], recommended: false },
      ],
      withoutPictures: "There is no screen yet.",
    }, { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never);
    const parsedDesign = JSON.parse(String(rawOut)) as {
      decision: { id: string; blocking: boolean };
      proceedWith: string;
      waitsForOwner: boolean;
    };
    expect(parsedDesign.waitsForOwner).toBe(false);
    expect(parsedDesign.decision.blocking).toBe(false);
    expect(parsedDesign.proceedWith).toBe("Minimal Split");

    const afterDesignPick = (await byHand(harness).submitDecisionAnswers({
      answers: [{ id: parsedDesign.decision.id, selectedChoices: ["Card Grid"] }],
    })) as {
      resumedProjects: string[];
      snapshot: { tasteProfile: Array<{ trait: string; weight: number }> };
    };
    expect(afterDesignPick.resumedProjects).toContain("proj_alpha");
    expect(afterDesignPick.snapshot.tasteProfile.some((t) => t.trait === "cards" && t.weight > 0)).toBe(true);
    expect(sent.some((m) => JSON.stringify(m).includes("[DESIGN CHOICE & TASTE UPDATE]"))).toBe(true);

    await harness.lifecycle.dispose();
  });

  it("auto-starts Swarm tasks without clicking Run, enforces default concurrency cap of 3, chains queued Swarms, and stays idempotent", async () => {
    const { harness, spawned } = await setupHost();

    // 1. Creating Swarm tasks 1, 2, 3, 4: 1, 2, 3 auto-start immediately, 4 stays queued in backlog
    const r1 = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Swarm Task 1",
      pipelineTemplateId: "pipe_quick",
      useSwarm: true,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string; activeThreadId: string | null }> } };
    const t1 = r1.snapshot.tasks.find((t) => t.title === "Swarm Task 1")!;
    expect(t1.stage).toBe("doing");
    expect(t1.activeThreadId).toBeTruthy();

    // Idempotent dispatchTask must NOT spawn a duplicate thread
    const countAfterT1 = spawned.length;
    await harness.behavior.callRpc("dispatchTask", { taskId: t1.id });
    expect(spawned.length).toBe(countAfterT1);

    // Force restart DOES spawn a fresh worker thread
    await harness.behavior.callRpc("dispatchTask", { taskId: t1.id, force: true });
    expect(spawned.length).toBe(countAfterT1 + 1);

    const r2 = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Swarm Task 2",
      pipelineTemplateId: "pipe_quick",
      useSwarm: true,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string }> } };
    expect(r2.snapshot.tasks.find((t) => t.title === "Swarm Task 2")?.stage).toBe("doing");

    const r3 = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Swarm Task 3",
      pipelineTemplateId: "pipe_quick",
      useSwarm: true,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string }> } };
    expect(r3.snapshot.tasks.find((t) => t.title === "Swarm Task 3")?.stage).toBe("doing");

    const r4 = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Swarm Task 4",
      pipelineTemplateId: "pipe_quick",
      useSwarm: true,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string; activeThreadId: string | null }> } };
    const t4 = r4.snapshot.tasks.find((t) => t.title === "Swarm Task 4")!;
    expect(t4.stage).toBe("backlog");
    expect(t4.activeThreadId).toBeNull();

    // Non-Swarm and Human tasks do NOT auto-start
    const rSingle = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Manual Single",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string }> } };
    expect(rSingle.snapshot.tasks.find((t) => t.title === "Manual Single")?.stage).toBe("backlog");

    const rHuman = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Owner Device Check",
      ownerKind: "human",
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string }> } };
    expect(rHuman.snapshot.tasks.find((t) => t.title === "Owner Device Check")?.stage).toBe("backlog");

    // 2. When Swarm Task 1 finishes (idle -> review), Swarm Task 4 auto-starts immediately!
    const snapBeforeIdle = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; activeThreadId: string | null }> };
    };
    const t1Thread = snapBeforeIdle.snapshot.tasks.find((t) => t.id === t1.id)!.activeThreadId!;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: t1Thread }),
      lastAssistantText: "Task 1 done",
    });

    const afterChain = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string; activeThreadId: string | null }> };
    };
    expect(afterChain.snapshot.tasks.find((t) => t.id === t1.id)?.stage).toBe("review");
    expect(afterChain.snapshot.tasks.find((t) => t.id === t4.id)?.stage).toBe("doing");
    expect(afterChain.snapshot.tasks.find((t) => t.id === t4.id)?.activeThreadId).toBeTruthy();

    await harness.lifecycle.dispose();
  });

  it("blocks auto-Swarm while blocking requirements are open, ignores non-blocking design cards, and auto-starts on GM idle", async () => {
    const { harness } = await setupHost();
    await harness.behavior.callRpc("setProjectAutonomy", { projectId: "proj_alpha", autonomyMode: "autopilot_gated" });
    await letCount(harness);

    // Open blocking requirements decision
    const decRes = (await byHand(harness).askDecision({
      projectId: "proj_alpha",
      prompt: "Which target OS?",
      choices: ["Windows", "Linux"],
      recommendedChoices: ["Windows"],
      selectionMode: "single",
      category: "requirements",
    })) as { snapshot: { decisions: Array<{ id: string }> } };
    const reqDecId = decRes.snapshot.decisions[0]!.id;

    // Task created while blocking requirement is open waits in backlog
    const tBlocked = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Blocked Swarm Task",
      useSwarm: true,
    })) as { snapshot: { tasks: Array<{ id: string; title: string; stage: string }> } };
    const blockedTaskId = tBlocked.snapshot.tasks.find((t) => t.title === "Blocked Swarm Task")!.id;
    expect(tBlocked.snapshot.tasks.find((t) => t.id === blockedTaskId)?.stage).toBe("backlog");

    // A look the team has chosen does NOT prevent auto-start once requirements are answered
    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const designTool = gmCfg.tools.find((t) => t.name === "hq_propose_design_options")!;
    await designTool.execute({
      projectId: "proj_alpha",
      prompt: "Theme?",
      options: [
        { id: "a", title: "Dark", concept: "Dark UI", palette: ["#181818"], tags: ["dark"], recommended: true },
        { id: "b", title: "Light", concept: "Light UI", palette: ["#ffffff"], tags: ["light"], recommended: false },
        { id: "c", title: "Slate", concept: "Slate UI", palette: ["#1e293b"], tags: ["slate"], recommended: false },
      ],
      withoutPictures: "There is no screen yet.",
    }, { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never);

    // Answering the blocking requirement immediately kicks the queued Swarm!
    await byHand(harness).submitDecisionAnswers({
      answers: [{ id: reqDecId, selectedChoices: ["Windows"] }],
    });
    const afterUnlock = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string }> };
    };
    expect(afterUnlock.snapshot.tasks.find((t) => t.id === blockedTaskId)?.stage).toBe("doing");

    // GM hq_create_task + GM thread.idle auto-starts immediately without waiting for debounce timer
    const gmRes = (await harness.behavior.callRpc("ensureGmThread", {})) as { threadId: string };
    const createTool = gmCfg.tools.find((t) => t.name === "hq_create_task")!;
    const createdRaw = await createTool.execute(
      { projectId: "proj_alpha", title: "GM Spawned Swarm", useSwarm: true },
      { threadId: gmRes.threadId, projectId: "proj_alpha", signal: new AbortController().signal },
    );
    const gmTaskId = (JSON.parse(String(createdRaw)) as { task: { id: string } }).task.id;

    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: gmRes.threadId }),
      lastAssistantText: "Created task and subtasks.",
    });

    const afterGmIdle = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string }> };
    };
    expect(afterGmIdle.snapshot.tasks.find((t) => t.id === gmTaskId)?.stage).toBe("doing");

    await harness.lifecycle.dispose();
  });

  it("enforces strict human-only gate on GM tools and hands his work over to the team, and a manager can hand over what was wrongly his", async () => {
    const { harness } = await setupHost();
    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const createTaskTool = gmCfg.tools.find((t) => t.name === "hq_create_task")!;
    const manageSubTool = gmCfg.tools.find((t) => t.name === "hq_manage_subtasks")!;
    const ctx = { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never;

    // 1. Rejects human task without justification
    const noJust = (await createTaskTool.execute(
      {
        projectId: "proj_alpha",
        title: "Verify physical phone rotation",
        ownerKind: "human",
      },
      ctx,
    )) as { isError?: boolean; content?: Array<{ text: string }> };
    expect(noJust.isError).toBe(true);
    expect(noJust.content?.[0]?.text).toContain("HUMAN_ONLY_REJECTED");

    // 2. Rejects AI-doable task even if justification is provided
    const aiDoable = (await createTaskTool.execute(
      {
        projectId: "proj_alpha",
        title: "Upload ZIP64 to OCI Object Storage and verify /api/downloads via HTTP",
        ownerKind: "human",
        humanOnlyReason: "missing_external_secret_or_permission",
        humanOnlyJustification: "Want owner to click around in console instead of checking CLI",
      },
      ctx,
    )) as { isError?: boolean; content?: Array<{ text: string }> };
    expect(aiDoable.isError).toBe(true);
    expect(aiDoable.content?.[0]?.text).toContain("ai_doable");

    // 3. Rejects mixed SSH + df -h + backup task
    const mixed = (await createTaskTool.execute(
      {
        projectId: "proj_alpha",
        title: "فتح SSH 22 (/32) مؤقتاً، فحص df -h، وأخذ نسخة احتياطية كاملة",
        ownerKind: "human",
        humanOnlyReason: "missing_external_secret_or_permission",
        humanOnlyJustification: "Needs SSH port opened and backup script run",
      },
      ctx,
    )) as { isError?: boolean; content?: Array<{ text: string }> };
    expect(mixed.isError).toBe(true);
    expect(mixed.content?.[0]?.text).toContain("mixed_needs_split");

    // 4. Accepts genuine physical-device task with reason + justification
    const validRaw = await createTaskTool.execute(
      {
        projectId: "proj_alpha",
        title: "تثبيت حزمة Android على هاتفين وجهاز Android TV",
        ownerKind: "human",
        humanOnlyReason: "physical_device_or_hardware",
        humanOnlyJustification: "Requires physical Android phones and TV remote interaction in room.",
      },
      ctx,
    );
    const validTask = (JSON.parse(String(validRaw)) as { task: { id: string } }).task;
    expect(validTask.id).toBeTruthy();

    // 5. Rejects AI-doable subtask marked human
    const badSub = (await manageSubTool.execute(
      {
        action: "add",
        taskId: validTask.id,
        title: "تشغيل حزمة Windows من مجلد جديد واختبار الاستخدام الحي",
        ownerKind: "human",
        humanOnlyReason: "physical_device_or_hardware",
        humanOnlyJustification: "Windows desktop verification by user.",
      },
      ctx,
    )) as { isError?: boolean; content?: Array<{ text: string }> };
    expect(badSub.isError).toBe(true);
    expect(badSub.content?.[0]?.text).toContain("HUMAN_ONLY_REJECTED");

    // A step of the owner does not become one that agents can do under another name.
    const his = await manageSubTool.execute(
      {
        action: "add",
        taskId: validTask.id,
        title: "تثبيت حزمة Android على هاتفين وجهاز Android TV",
        ownerKind: "human",
        humanOnlyReason: "physical_device_or_hardware",
        humanOnlyJustification: "The phones and the TV stand in the owner's room.",
      },
      ctx,
    );
    const hisId = (JSON.parse(String(his)) as { subtask: { id: string } }).subtask.id;
    const renamed = (await manageSubTool.execute(
      { action: "update", id: hisId, title: "تشغيل حزمة Windows من مجلد جديد واختبار الاستخدام الحي" },
      ctx,
    )) as { isError?: boolean; content?: Array<{ text: string }> };
    expect(renamed.content?.[0]?.text).toContain("HUMAN_ONLY_REJECTED");
    const finished = await manageSubTool.execute({ action: "update", id: hisId, status: "done" }, ctx);
    expect((JSON.parse(String(finished)) as { subtask: { status: string } }).subtask.status).toBe("done");

    // 6. Legacy human task with mixed physical + Windows subtasks: handing it over converts task + AI subtask, keeps physical subtask human, and auto-starts Swarm
    const legacy = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "B4.1: تجربة على الأجهزة الفعلية",
      ownerKind: "human",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const legacyId = legacy.snapshot.tasks.find((t) => t.title.startsWith("B4.1"))!.id;

    await byHand(harness).createSubtask({
      taskId: legacyId,
      title: "تثبيت حزمة Android على هاتفين وجهاز Android TV",
      ownerKind: "human",
    });
    await byHand(harness).createSubtask({
      taskId: legacyId,
      title: "تشغيل حزمة Windows من مجلد جديد واختبار الاستخدام الحي",
      ownerKind: "human",
    });

    const cliAudit = await harness.behavior.runCli(["audit-human", "proj_alpha"]);
    expect(cliAudit.exitCode).toBe(0);
    expect(cliAudit.stdout).toContain(legacyId);

    const afterHandoff = (await byHand(harness).handOffTask({ taskId: legacyId })) as {
      snapshot: {
        tasks: Array<{ id: string; ownerKind: string; stage: string }>;
        subtasks: Array<{ taskId: string; title: string; ownerKind: string }>;
      };
    };
    const handedTask = afterHandoff.snapshot.tasks.find((t) => t.id === legacyId)!;
    expect(handedTask.ownerKind).toBe("agent");
    expect(handedTask.stage).toBe("doing");
    const legacySubs = afterHandoff.snapshot.subtasks.filter((s) => s.taskId === legacyId);
    expect(legacySubs.find((s) => s.title.includes("هاتفين"))?.ownerKind).toBe("human");
    expect(legacySubs.find((s) => s.title.includes("Windows"))?.ownerKind).toBe("agent");

    // How many agents work on it is his choice; going back to the team does not change it.
    const single = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Sort the price list",
      ownerKind: "human",
      useSwarm: false,
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const singleId = single.snapshot.tasks.find((t) => t.title === "Sort the price list")!.id;
    const handedBack = (await byHand(harness).handOffTask({ taskId: singleId })) as {
      snapshot: { tasks: Array<{ id: string; ownerKind: string; useSwarm: boolean }> };
    };
    expect(handedBack.snapshot.tasks.find((t) => t.id === singleId)).toMatchObject({ ownerKind: "agent", useSwarm: false });

    // 7. hq_audit_human_tasks converts remaining AI-doable human tasks while preserving confirmed physical-device tasks
    const legacyAi = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "رفع حزمة ZIP64 إلى OCI Object Storage وفحص 443",
      ownerKind: "human",
      pipelineTemplateId: "pipe_quick",
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const legacyAiId = legacyAi.snapshot.tasks.find((t) => t.title.includes("ZIP64"))!.id;

    const auditTool = gmCfg.tools.find((t) => t.name === "hq_audit_human_tasks")!;
    const auditRes = JSON.parse(String(await auditTool.execute({ projectId: "proj_alpha", apply: true }, ctx))) as {
      convertedTasks: number;
    };
    expect(auditRes.convertedTasks).toBeGreaterThanOrEqual(1);
    const { snapshot: audited } = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; ownerKind: string }> };
    };
    expect(audited.tasks.find((t) => t.id === legacyAiId)?.ownerKind).toBe("agent");
    expect(audited.tasks.find((t) => t.id === validTask.id)?.ownerKind).toBe("human");

    await harness.lifecycle.dispose();
  });

  it("dispatches workers and research advisor using per-project seat overrides vs global defaults before autopilot", async () => {
    const { harness, spawned } = await setupHost(["Alpha", "Beta"]);

    // Global default Builder custom pool
    await harness.behavior.callRpc("upsertAgentSeat", {
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      modelPool: [
        { providerId: "codex", model: "global-builder", reasoningLevel: "medium" },
      ],
    });

    // Global default Researcher custom pool
    await harness.behavior.callRpc("upsertAgentSeat", {
      id: "seat_researcher",
      name: "Researcher",
      role: "Discovery & Specs",
      modelMode: "custom",
      poolStrategy: "priority_fallback",
      modelPool: [
        { providerId: "codex", model: "global-researcher", reasoningLevel: "low" },
      ],
    });

    // Configure per-project overrides BEFORE any Autopilot starts
    await harness.behavior.callRpc("upsertProjectSeatOverride", {
      projectId: "proj_alpha",
      seatId: "seat_builder",
      modelMode: "custom",
      permissionMode: "full",
      modelPool: [
        { providerId: "acp-antigravity", model: "alpha-builder", reasoningLevel: "xhigh" },
      ],
    });
    await harness.behavior.callRpc("upsertProjectSeatOverride", {
      projectId: "proj_alpha",
      seatId: "seat_researcher",
      modelMode: "custom",
      modelPool: [
        { providerId: "acp-antigravity", model: "alpha-researcher", reasoningLevel: "high" },
      ],
    });
    await harness.behavior.callRpc("upsertProjectSeatOverride", {
      projectId: "proj_beta",
      seatId: "seat_builder",
      modelMode: "auto",
    });

    // Create tasks with single-agent quick pipeline so we explicitly dispatch step 0 (Builder)
    const tA = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Build Alpha Feature",
      pipelineTemplateId: "pipe_quick",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const taskAId = tA.snapshot.tasks.find((t) => t.title === "Build Alpha Feature")!.id;

    const tB = (await byHand(harness).createTask({
      projectId: "proj_beta",
      title: "Build Beta Feature",
      pipelineTemplateId: "pipe_quick",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const taskBId = tB.snapshot.tasks.find((t) => t.title === "Build Beta Feature")!.id;

    const tC = (await byHand(harness).createTask({
      projectId: "proj_gamma",
      title: "Build Gamma Feature",
      pipelineTemplateId: "pipe_quick",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; title: string }> } };
    const taskCId = tC.snapshot.tasks.find((t) => t.title === "Build Gamma Feature")!.id;

    await harness.behavior.callRpc("dispatchTask", { taskId: taskAId });
    await harness.behavior.callRpc("dispatchTask", { taskId: taskBId });
    await harness.behavior.callRpc("dispatchTask", { taskId: taskCId });

    const spawnA = spawned.find((s) => s.projectId === "proj_alpha" && String(s.title).includes("Alpha"))!;
    const spawnB = spawned.find((s) => s.projectId === "proj_beta" && String(s.title).includes("Beta"))!;
    const spawnC = spawned.find((s) => s.projectId === "proj_gamma" && String(s.title).includes("Gamma"))!;

    expect(spawnA.providerId).toBe("acp-antigravity");
    expect(spawnA.model).toBe("alpha-builder");
    expect(spawnA.reasoningLevel).toBe("xhigh");
    expect(spawnA.permissionMode).toBe("full");

    // Project B forced Auto (Smart Harness) despite global custom Builder:
    // must NOT use the global custom model, and must now resolve a concrete Smart Harness candidate (F1 fix).
    expect(spawnB.model).not.toBe("global-builder");
    expect(spawnB.providerId).toBeTruthy();

    // Project C inherited global default Builder
    expect(spawnC.providerId).toBe("codex");
    expect(spawnC.model).toBe("global-builder");
    expect(spawnC.reasoningLevel).toBe("medium");

    // Trigger L3 -> L3.5 Research Advisor on Project A and verify custom Researcher override
    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const workerCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker" } }),
    );
    const helpTool = workerCfg.tools.find((t) => t.name === "hq_worker_request_help")!;
    const escTool = gmCfg.tools.find((t) => t.name === "hq_escalate_to_human")!;
    const ctx = { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never;

    const helpRes = JSON.parse(
      String(
        await helpTool.execute(
          { taskId: taskAId, prompt: "Need signing password", choices: ["Provide", "Defer"] },
          ctx,
        ),
      ),
    ) as { escalation: { id: string } };
    await escTool.execute(
      {
        escalationId: helpRes.escalation.id,
        plainSummary: "Signing password missing",
        whyHumanNeeded: "Only owner has keystore password",
      },
      ctx,
    );
    // Allow async fire-and-forget triggerResearchForEscalation to spawn
    await new Promise((r) => setTimeout(r, 40));

    const researchSpawn = spawned.find(
      (s) =>
        (s.pluginMetadata as { boardRole?: string } | undefined)?.boardRole ===
        "research_advisor",
    );
    expect(researchSpawn).toBeTruthy();
    expect(researchSpawn?.providerId).toBe("acp-antigravity");
    expect(researchSpawn?.model).toBe("alpha-researcher");
    expect(researchSpawn?.reasoningLevel).toBe("high");

    // Verify resetProjectSeatOverrides reverts to the models of the global default, and leaves what it may do here
    await harness.behavior.callRpc("resetProjectSeatOverrides", {
      projectId: "proj_alpha",
    });
    const afterReset = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { projectSeatOverrides: Array<{ projectId: string }> };
    };
    expect(
      afterReset.snapshot.projectSeatOverrides.filter((o) => o.projectId === "proj_alpha"),
    ).toMatchObject([{ modelMode: "inherit", modelPool: [], permissionMode: "full" }]);

    await harness.lifecycle.dispose();
  });

  it("handles reference image upload/delete, rejects unsafe SVG, serves /preview-image safely, passes refs to Autopilot, and localizes Arabic design recommendation", async () => {
    const { harness, sent } = await setupHost();

    // 1x1 valid PNG in base64
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const uploadRes = (await harness.behavior.callRpc("addProjectReferenceFile", {
      projectId: "proj_alpha",
      label: "Nova Reference",
      filename: "nova.png",
      mimeType: "image/png",
      dataBase64: pngB64,
    })) as {
      reference: { id: string; filePath: string; mimeType: string };
      snapshot: {
        projects: Array<{ projectId: string; hasDesignReference: boolean }>;
        projectReferenceImages: Array<{ id: string }>;
      };
    };

    expect(uploadRes.reference.filePath).toContain("references");
    expect(
      uploadRes.snapshot.projects.find((p) => p.projectId === "proj_alpha")
        ?.hasDesignReference,
    ).toBe(true);
    expect(uploadRes.snapshot.projectReferenceImages.length).toBe(1);

    // Unsafe SVG rejected
    const badSvgB64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8",
    ).toString("base64");
    await expect(
      harness.behavior.callRpc("addProjectReferenceFile", {
        projectId: "proj_alpha",
        label: "Bad SVG",
        filename: "bad.svg",
        mimeType: "image/svg+xml",
        dataBase64: badSvgB64,
      }),
    ).rejects.toThrow(/disallowed/i);

    // /preview-image serves real uploaded image (200) with security headers
    const okResp = await harness.behavior.fetchHttp(
      "GET",
      `/preview-image?path=${encodeURIComponent(uploadRes.reference.filePath)}`,
    );
    expect(okResp.status).toBe(200);
    expect(okResp.headers.get("content-type")).toBe("image/png");
    expect(okResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okResp.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");

    // Relative path -> 400
    const badResp = await harness.behavior.fetchHttp(
      "GET",
      `/preview-image?path=${encodeURIComponent("relative/file.png")}`,
    );
    expect(badResp.status).toBe(400);

    // Missing absolute path -> 404
    const missResp = await harness.behavior.fetchHttp(
      "GET",
      `/preview-image?path=${encodeURIComponent(path.join(path.dirname(uploadRes.reference.filePath), "missing.png"))}`,
    );
    expect(missResp.status).toBe(404);

    // startGoalAutopilot injects attached reference image paths
    await harness.behavior.callRpc("updateProjectProfile", {
      projectId: "proj_alpha",
      ultimateGoal: "Build Nova mobile UI",
    });
    await harness.behavior.callRpc("startGoalAutopilot", {
      projectId: "proj_alpha",
    });
    expect(JSON.stringify(sent[sent.length - 1])).toContain("Nova Reference");
    expect(JSON.stringify(sent[sent.length - 1])).toContain(
      path.basename(uploadRes.reference.filePath),
    );

    // What the team chose is said in the owner's language
    await harness.behavior.callRpc("setLocale", { locale: "ar" });
    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } }),
    );
    const designTool = gmCfg.tools.find((t) => t.name === "hq_propose_design_options")!;
    const out = JSON.parse(
      String(
        await designTool.execute(
          {
            projectId: "proj_alpha",
            prompt: "أي أسلوب تفضّل؟",
            options: [
              { id: "a", title: "الهدوء", concept: "تصميم بسيط", palette: ["#185348"], tags: ["minimal"], recommended: true },
              { id: "b", title: "الحيوية", concept: "بطاقات ملونة", palette: ["#e07a5f"], tags: ["warm"], recommended: false },
              { id: "c", title: "التركيز", concept: "واجهة كثيفة", palette: ["#1f2937"], tags: ["dense"], recommended: false },
            ],
            withoutPictures: "There is no screen yet.",
          },
          { threadId: "thr_gm", thread: { pluginMetadata: { boardRole: "gm" } }, projectId: "proj_alpha", signal: new AbortController().signal } as never,
        ),
      ),
    ) as { decision: { recommendation: string } };
    expect(out.decision.recommendation).toBe("بدأ الفريق بـ«الهدوء». يمكنك تغييره في أي وقت.");

    // Delete reference image removes file and flips hasDesignReference back to false
    const delRes = (await harness.behavior.callRpc("deleteProjectReferenceImage", {
      id: uploadRes.reference.id,
    })) as {
      snapshot: {
        projects: Array<{ projectId: string; hasDesignReference: boolean }>;
        projectReferenceImages: Array<{ id: string }>;
      };
    };
    expect(delRes.snapshot.projectReferenceImages.length).toBe(0);
    expect(
      delRes.snapshot.projects.find((p) => p.projectId === "proj_alpha")
        ?.hasDesignReference,
    ).toBe(false);

    const afterDelResp = await harness.behavior.fetchHttp(
      "GET",
      `/preview-image?path=${encodeURIComponent(uploadRes.reference.filePath)}`,
    );
    expect(afterDelResp.status).toBe(404);

    await harness.lifecycle.dispose();
  });

  it("advances standard pipeline past Plan 1/4 when worker submits evidence, auto-starts single-agent backlog in full_autonomous, and supports v5.0 bulk RPCs", async () => {
    const { harness } = await setupHost();

    // Put proj_alpha into full_autonomous
    await harness.behavior.callRpc("setProjectAutonomy", {
      projectId: "proj_alpha",
      autonomyMode: "full_autonomous",
    });
    await letCount(harness);

    // 1. Single-agent backlog task (useSwarm: false) auto-starts in full_autonomous!
    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "B1.1 · قائمة بنود الكلفة والتحقق من الأهلية",
      pipelineTemplateId: "pipe_standard",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; stage: string; activeThreadId: string | null; riskLevel: string }> } };
    const t = created.snapshot.tasks[0]!;
    expect(t.stage).toBe("doing");
    expect(t.riskLevel).toBe("low");
    const step0Thread = t.activeThreadId!;

    // 2. Worker calls hq_worker_submit_evidence during Step 0 (Plan 1/4) -> MUST stay doing (auto-advance to Implement!)
    const workerCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker", taskId: t.id } }),
    );
    const evTool = workerCfg.tools.find((tool) => tool.name === "hq_worker_submit_evidence")!;
    const evRes = JSON.parse(
      String(
        await evTool.execute(
          { taskId: t.id, kind: "report", summary: "Plan complete with 3 subtasks." },
          { threadId: step0Thread, projectId: "proj_alpha", signal: new AbortController().signal },
        ),
      ),
    ) as { task: { stage: string }; autoAdvancesTo: string | null };
    expect(evRes.task.stage).toBe("doing");
    expect(evRes.autoAdvancesTo).toBe("Implement");

    // 3. When Plan worker goes idle, orchestrator advances straight to Step 1 (Implement 2/4)!
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: step0Thread }),
      lastAssistantText: "Plan done",
    });
    const afterPlan = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { tasks: Array<{ id: string; stage: string; currentStepIndex: number }> };
    };
    const tStep1 = afterPlan.snapshot.tasks.find((x) => x.id === t.id)!;
    expect(tStep1.stage).toBe("doing");
    expect(tStep1.currentStepIndex).toBe(1);

    // 4. Bulk RPCs: applySeatPoolToAll, applyProjectGmToAll, copyProjectModels, approveTasksBatch, pruneWeakTastePreferences
    await harness.behavior.callRpc("applySeatPoolToAll", {
      scope: "global",
      modelMode: "custom",
      modelPool: [{ providerId: "codex", model: "bulk-model", reasoningLevel: "high" }],
    });
    const afterBulkSeats = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { seats: Array<{ isGm: boolean; modelPool: Array<{ model: string }> }> };
    };
    for (const s of afterBulkSeats.snapshot.seats.filter((x) => !x.isGm)) {
      expect(s.modelPool[0]?.model).toBe("bulk-model");
    }

    await harness.behavior.callRpc("applyProjectGmToAll", {
      gmMode: "custom",
      gmProviderId: "codex",
      gmModel: "gm-all-model",
      gmReasoningLevel: "xhigh",
    });
    const afterGmAll = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
      snapshot: { projects: Array<{ gmModel: string | null }> };
    };
    expect(afterGmAll.snapshot.projects[0]?.gmModel).toBe("gm-all-model");

    await harness.lifecycle.dispose();
  });

  it("computes live swarm elapsedSec from active thread createdAt instead of stale task creation time (v1.0.2)", async () => {
    const { harness } = await setupHost();
    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha",
      title: "Long-lived task with fresh worker thread",
      useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string; activeThreadId: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;
    const dispatched = (await harness.behavior.callRpc("dispatchTask", {
      taskId,
    })) as { snapshot: { tasks: Array<{ id: string; activeThreadId: string | null }> } };
    const task = dispatched.snapshot.tasks.find((t) => t.id === taskId)!;
    expect(task.activeThreadId).toBeTruthy();

    const desk = (await harness.behavior.callRpc("getLiveDeskSnapshot", {
      projectId: "proj_alpha",
    })) as { activeSwarms: Array<{ taskId: string; elapsedSec: number }> };
    const row = desk.activeSwarms.find((r) => r.taskId === task.id);
    expect(row).toBeDefined();
    expect(row!.elapsedSec).toBeLessThan(60);

    await harness.lifecycle.dispose();
  });

  it("gives every agent seat its own persistent chat isolated per project vs global, supports refresh, and configures seat_agent tools", async () => {
    const { harness, spawned } = await setupHost();

    // 1. Scoped seat chat on proj_alpha
    const alpha1 = (await harness.behavior.callRpc("ensureAgentSeatThread", {
      seatId: "seat_builder",
      projectId: "proj_alpha",
    })) as {
      threadId: string;
      created: boolean;
      scope: string;
      projectId: string | null;
      snapshot: { seatThreads?: Array<{ seatId: string; projectId: string | null; threadId: string }> };
    };
    expect(alpha1.created).toBe(true);
    expect(alpha1.scope).toBe("project");
    expect(alpha1.projectId).toBe("proj_alpha");
    expect(alpha1.snapshot.seatThreads?.some((st) => st.threadId === alpha1.threadId)).toBe(true);

    // 2. Idempotent reuse
    const alpha2 = (await harness.behavior.callRpc("ensureAgentSeatThread", {
      seatId: "seat_builder",
      projectId: "proj_alpha",
    })) as { threadId: string; created: boolean };
    expect(alpha2.created).toBe(false);
    expect(alpha2.threadId).toBe(alpha1.threadId);

    // 3. Global chat for same seat is isolated from proj_alpha chat
    const globalRes = (await harness.behavior.callRpc("ensureAgentSeatThread", {
      seatId: "seat_builder",
      projectId: null,
    })) as { threadId: string; created: boolean; scope: string; projectId: string | null };
    expect(globalRes.created).toBe(true);
    expect(globalRes.scope).toBe("global");
    expect(globalRes.projectId).toBeNull();
    expect(globalRes.threadId).not.toBe(alpha1.threadId);

    // 4. Refresh creates a fresh thread and archives the prior one
    const refreshed = (await harness.behavior.callRpc("ensureAgentSeatThread", {
      seatId: "seat_builder",
      projectId: "proj_alpha",
      forceRecreate: true,
    })) as { threadId: string; created: boolean; rotatedFromThreadId?: string };
    expect(refreshed.created).toBe(true);
    expect(refreshed.rotatedFromThreadId).toBe(alpha1.threadId);
    expect(refreshed.threadId).not.toBe(alpha1.threadId);
    expect(spawned.some((s) => (s.pluginMetadata as { boardRole?: string })?.boardRole === "seat_agent")).toBe(true);

    // 5. seat_agent agent configuration grants worker + portfolio tools and stays within the limit of the host
    const seatCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: {
          boardRole: "seat_agent",
          seatId: "seat_builder",
          projectId: "proj_alpha",
        },
      }),
    );
    expect(seatCfg.tools.map((t) => t.name)).toContain("hq_portfolio_overview");
    expect(seatCfg.tools.map((t) => t.name)).toContain("hq_worker_progress");
    expect(seatCfg.instructions?.length ?? 0).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    await harness.lifecycle.dispose();
  });
});
