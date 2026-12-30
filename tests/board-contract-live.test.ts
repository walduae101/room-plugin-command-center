// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  buildOwnerCardLayout,
  buildQuestionLayout,
  obstacleAct,
  questionAct,
  resolveOwnerAnswer,
  type AnswerLayout,
} from "../src/app/owner-answer";
import type { OwnerAct } from "../src/server/held-actions";
import { fitToSchema } from "../src/server/fit-to-schema";
import { applyBoardChanges, type BoardChanges } from "../src/shared/live-board";
import { interactionUiSpecSchema } from "../src/shared/model";
import {
  resolveDisplayPriorityOrder,
  type BoardSnapshot,
  type ProjectProfile,
  type ProviderCatalogGroup,
  type SmartHarnessPolicy,
} from "../src/shared/ui-model";
import { listedModel, providersDouble, type ListedModel } from "./models-fixture";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

// Everything here goes through the plugin's real RPCs, because the host checks input and output
// there. A mocked RPC or a hand-made snapshot cannot show these defects.
describe("Real RPCs: one field, one bad row and long values", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setup(opts?: {
    projects?: string[];
    models?: ListedModel[];
    folder?: string;
    lastReply?: string;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-contract-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const names = opts?.projects ?? ["Alpha"];
    let seq = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        providers: {
          list: async () => [{ id: "opencode", displayName: "OpenCode" }],
          models: (args: { providerId: string }) =>
            providersDouble({ offered: { opencode: opts?.models ?? [] } }).models(args),
        },
        projects: {
          list: async () =>
            names.map((name, i) => ({
              id: `proj_${i}`, name, kind: "standard", gitRemoteUrl: null, createdAt: i + 1, updatedAt: i + 1,
              ...(opts?.folder
                ? { sources: [{ id: "src", hostId: "host_1", type: "local_path", path: opts.folder, isDefault: true }] }
                : {}),
            })),
        },
        system: { config: async () => ({ primaryHostId: "host_1" }) },
        threads: {
          spawn: async (args: Record<string, unknown>) =>
            makeThreadResponse({ id: `thr_${(seq += 1)}`, projectId: String(args.projectId), title: String(args.title ?? "") }),
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_0" }),
          stop: async () => ({ ok: true }),
          send: async () => ({ ok: true }),
          output: async () => ({ output: opts?.lastReply ?? "" }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
      } as never,
    });
    const warnings: string[] = [];
    const warn = bb.log.warn.bind(bb.log);
    bb.log.warn = (message: string) => { warnings.push(String(message)); warn(message); };
    await plugin(bb);
    const rpc = harness.behavior.callRpc;
    const board = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
    const project = async (id = "proj_0"): Promise<ProjectProfile> =>
      (await board()).projects.find((p) => p.projectId === id)!;
    /** Writes a row past the plugin's own writers, as an older version could have left it. */
    const sql = (statement: string, ...args: unknown[]) => bb.storage.database().prepare(statement).run(...args);
    const agentTool = async (name: string, boardRole = "gm", taskId?: string) => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole, ...(taskId ? { taskId } : {}) } });
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      const found = config.tools.find((t) => t.name === name)!;
      return { ...found, call: (input: object) => found.execute(input as never, ctx as never) };
    };
    const tool = async (name: string, input: object, boardRole = "gm", taskId?: string) =>
      String(await (await agentTool(name, boardRole, taskId)).call(input));
    /** Every kind of answer that carries the board. */
    const everyAnswer = async () => {
      await rpc("getBoardSnapshot", null);
      await rpc("updateProjectProfile", { projectId: "proj_0" });
    };
    const cli = (...argv: string[]) => harness.behavior.runCli(argv, {} as never);
    const heard = () => harness.realtimeSignals.filter((s) => s.channel === "state-changed").length;
    /** A window hears that something changed and asks for the changes since the board it has. */
    const openWindow = async () => {
      let shown = await board();
      let seen = heard();
      return async () => {
        await vi.waitFor(() => expect(heard()).toBeGreaterThan(seen), { timeout: 5_000 });
        seen = heard();
        const changes = (await rpc("getBoardChanges", { since: shown.version! })) as BoardChanges;
        shown = applyBoardChanges(shown, changes)!;
        return { shown, sections: changes.sections };
      };
    };
    return { harness, rpc, board, project, sql, tool, agentTool, cli, warnings, everyAnswer, heard, openWindow };
  }

  describe("saving one setting leaves the others alone", () => {
    it("model plan: a switch, a new order and a new effort keep the owner's list and mode", async () => {
      const { rpc } = await setup();
      const plan = [
        { providerId: "codex", model: "gpt-5.5-codex", reasoningEffort: "high", enabled: true },
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningEffort: "max", enabled: true },
      ];
      const save = async (policy: object) =>
        ((await rpc("updateSmartHarnessPolicy", { policy })) as { policy: SmartHarnessPolicy }).policy;
      const chosen = await save({
        autoModelPlanMode: "strict_allowlist",
        autoModelPlan: plan,
        priorityOrder: ["claude-code", "codex"],
        redeemHoursThreshold: 48,
        autoSwitchAccounts: false,
        allowCloudCreditsForUncensored: false,
      });
      expect(chosen).toMatchObject({ autoModelPlanMode: "strict_allowlist", redeemHoursThreshold: 48 });

      const switched = await save({ autoUpgradeOnStruggle: !chosen.autoUpgradeOnStruggle });
      expect(switched).toEqual({ ...chosen, autoUpgradeOnStruggle: !chosen.autoUpgradeOnStruggle });
      const reordered = await save({ autoModelPlan: [...plan].reverse() });
      expect(reordered).toEqual({
        ...switched,
        autoModelPlan: [...switched.autoModelPlan].reverse(),
        ownOrder: ["claude-code::claude-opus-5-5", "codex::gpt-5.5-codex"],
      });
    });

    it("project capabilities", async () => {
      const { rpc, project } = await setup();
      const save = (policy: object) => rpc("updateProjectCapabilityPolicy", { projectId: "proj_0", policy });
      await save({ allowBrowserAutomation: false, allowMcpConnectors: false, defaultPermissionMode: "accept-edits" });
      const before = (await project()).capabilityPolicy!;
      expect(before.allowBrowserAutomation).toBe(false);
      await save({ allowComputerUse: false });
      expect((await project()).capabilityPolicy).toEqual({ ...before, allowComputerUse: false });
    });

    it("what he set himself holds in every mode, also in full autonomy", async () => {
      const { rpc, harness, project } = await setup();
      const save = (policy: object) => rpc("updateProjectCapabilityPolicy", { projectId: "proj_0", policy }).then(() => letCount(harness));
      const autonomy = (autonomyMode: string) => rpc("setProjectAutonomy", { projectId: "proj_0", autonomyMode }).then(() => letCount(harness));
      const policy = async () => (await project()).capabilityPolicy!;
      const manual = { defaultPermissionMode: "accept-edits", autoAnswerRoutineQuestions: false, allowComputerUse: false };
      await save(manual);
      const own = await policy();
      expect(own).toMatchObject(manual);

      await autonomy("full_autonomous");
      await rpc("updateProjectProfile", { projectId: "proj_0", ultimateGoal: "Ship the shop" });
      expect(await policy()).toMatchObject(manual);
      await save({ allowMcpConnectors: false });
      await autonomy("supervised");
      expect(await policy()).toEqual({ ...own, allowMcpConnectors: false });

      // What the owner sets himself during full autonomy is his newest choice.
      await autonomy("full_autonomous");
      await save({ defaultPermissionMode: "auto" });
      expect((await policy()).defaultPermissionMode).toBe("auto");
      await autonomy("supervised");
      expect(await policy()).toEqual({ ...own, allowMcpConnectors: false, defaultPermissionMode: "auto" });
    });

    it("switching off one tool during full autonomy does not make full permission permanent", async () => {
      const { rpc, harness, project } = await setup();
      const autonomy = (autonomyMode: string) => rpc("setProjectAutonomy", { projectId: "proj_0", autonomyMode }).then(() => letCount(harness));
      const before = (await project()).capabilityPolicy!;
      await autonomy("full_autonomous");
      await rpc("updateProjectCapabilityPolicy", { projectId: "proj_0", policy: { allowComputerUse: false } });
      expect((await project()).capabilityPolicy).toMatchObject({ defaultPermissionMode: "full", allowComputerUse: false });
      await autonomy("autopilot_gated");
      expect((await project()).capabilityPolicy).toEqual({ ...before, allowComputerUse: false });
    });

    it("phone alerts and quiet hours", async () => {
      const { rpc } = await setup();
      const save = async (settings: object) =>
        ((await rpc("updatePhonePushSettings", { settings })) as { settings: Record<string, unknown> }).settings;
      const before = await save({ quietHoursEnabled: true, quietStartHour: 21, quietEndHour: 9, onTakeover: false });
      expect(await save({ onMilestone: true })).toEqual({ ...before, onMilestone: true });
    });

    it("daily budget", async () => {
      const { rpc, project } = await setup();
      const save = (budgetPolicy: object) => rpc("updateProjectBudgetPolicy", { projectId: "proj_0", budgetPolicy });
      await save({ dailyTokenLimit: 50_000, softAlertPct: 60, hardPauseOnCap: true });
      await save({ softAlertPct: 70 });
      expect((await project()).budgetPolicy).toEqual({ dailyTokenLimit: 50_000, softAlertPct: 70, hardPauseOnCap: true });
      await save({ dailyTokenLimit: null });
      expect((await project()).budgetPolicy).toMatchObject({ dailyTokenLimit: null, softAlertPct: 70 });
    });
  });

  it("answers a look at the abilities without the board, and wakes the windows only for a new list on the board", async () => {
    const { rpc, heard } = await setup();
    // A signal is sent 350 ms after the change at the latest.
    await new Promise((r) => setTimeout(r, 500));
    const before = heard();
    expect(Object.keys((await rpc("getCapabilitiesAndPolicies", { projectId: "proj_0" })) as object)).toEqual(["capabilities"]);
    await new Promise((r) => setTimeout(r, 500));
    expect(heard()).toBe(before);
    await rpc("getCapabilitiesAndPolicies", { force: true });
    await vi.waitFor(() => expect(heard()).toBeGreaterThan(before), { timeout: 5_000 });
  });

  it("a long written answer to a question is kept whole and needs no repair", async () => {
    const { harness, board, warnings } = await setup();
    await byHand(harness).askDecision({ projectId: "proj_0", prompt: "What should the shop be called?", choices: ["Sunrise"] });
    const { id } = (await board()).decisions[0]!;
    const answer = "A name with a story. ".repeat(40).slice(0, 599);
    await byHand(harness).answerDecision({ id, choice: answer });
    expect((await board()).decisions.find((d) => d.id === id)?.answer).toBe(answer);
    expect(warnings.filter((w) => w.includes(id))).toEqual([]);
  });

  it("one bad row leaves out only what does not fit, and the log names it once", async () => {
    const { harness, board, sql, warnings, everyAnswer } = await setup();
    for (const title of ["Good task", "Odd task"]) await byHand(harness).createTask({ projectId: "proj_0", title, useSwarm: false });
    const [odd, good] = [(await board()).tasks.find((t) => t.title === "Odd task")!, (await board()).tasks.find((t) => t.title === "Good task")!];
    sql("UPDATE tasks SET target_outcome = ? WHERE id = ?", "x".repeat(60_000), odd.id);
    sql(
      "INSERT INTO activity_log (id, project_id, task_id, actor_seat_id, kind, summary, created_at) VALUES ('act_long', 'proj_0', NULL, NULL, 'note', ?, ?)",
      "y".repeat(5_000), Date.now(),
    );
    await everyAnswer();
    await everyAnswer();
    const snapshot = await board();
    expect(snapshot.tasks.map((t) => t.id).sort()).toEqual([good.id, odd.id].sort());
    expect(snapshot.activity.find((a) => a.id === "act_long")?.summary.length).toBeLessThan(5_000);
    const named = warnings.filter((w) => w.includes("act_long") && w.includes("summary"));
    expect(named).toHaveLength(1);
  });

  it("a clicked file names its computer when Cloudroom can show it, and the reason when it cannot be opened", async () => {
    const [folder, elsewhere] = [
      await mkdtemp(path.join(os.tmpdir(), "cc-files-")),
      await mkdtemp(path.join(os.tmpdir(), "cc-elsewhere-")),
    ];
    for (const dir of [folder, elsewhere]) cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const linked = path.join(elsewhere, "build.log");
    for (const file of ["report.md", "plan.pdf", "app.apk"]) await writeFile(path.join(folder, file), "x");
    await mkdir(path.join(folder, "shots"));
    await writeFile(linked, "x");
    const { rpc, warnings } = await setup({ folder, lastReply: `[build log](<${linked}>)` });
    const click = async (href: string) =>
      (await rpc("resolveAndPreviewChatFile", { projectId: "proj_0", threadId: "thr_1", href })) as Record<string, unknown>;

    for (const file of ["report.md", "plan.pdf"]) {
      expect(await click(file), file).toMatchObject({ ok: true, name: file, previewHostId: "host_1" });
    }
    // A package and a folder are shown in their place on the disk, not in a preview.
    for (const place of ["app.apk", "shots"]) {
      const answer = await click(place);
      expect(answer, place).toMatchObject({ ok: true, name: place });
      expect(answer, place).not.toHaveProperty("previewHostId");
    }
    // So is a file outside every project that an agent linked.
    const outside = await click(linked);
    expect(outside).toMatchObject({ ok: true, revealOnly: true });
    expect(outside).not.toHaveProperty("previewHostId");
    expect(await click("gone.md")).toMatchObject({ ok: false, error: "FILE_NOT_FOUND: File not found on disk." });
    expect(warnings.filter((w) => w.includes("resolveAndPreviewChatFile"))).toEqual([]);
  });

  it("a field that is left undefined by mistake does not close the board, and the log names it", async () => {
    const { board, warnings } = await setup();
    const { getSnapshot } = ExecutiveCenterDb.prototype;
    const spy = vi.spyOn(ExecutiveCenterDb.prototype, "getSnapshot").mockImplementation(function (this: ExecutiveCenterDb, ...args) {
      const snapshot = getSnapshot.apply(this, args);
      return { ...snapshot, projects: snapshot.projects.map((p) => ({ ...p, lastActivityAt: undefined })) };
    });
    cleanups.push(() => spy.mockRestore());
    expect((await board()).projects.map((p) => p.name)).toEqual(["Alpha"]);
    await board();
    expect(warnings.filter((w) => w.includes("projects[proj_0].lastActivityAt"))).toHaveLength(1);
  });

  it("the longest allowed model name can be planned and used", async () => {
    const { rpc, everyAnswer, board } = await setup();
    const providerId = `opencode-${"p".repeat(71)}`;
    const model = `openrouter/${"m".repeat(149)}`;
    await rpc("updateSmartHarnessPolicy", {
      policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: [{ providerId, model, reasoningEffort: "high" }] },
    });
    await everyAnswer();
    expect((await board()).smartHarnessPolicy?.autoModelPlan[0]).toMatchObject({ providerId, model });
  });

  it("live updates carry the same repaired board as an answer, so a repaired row does not come back raw", async () => {
    const { harness, rpc, board, sql, warnings, openWindow } = await setup();
    for (const title of ["First", "Second"]) await byHand(harness).createTask({ projectId: "proj_0", title, useSwarm: false });
    const { id } = (await board()).tasks.find((t) => t.title === "First")!;
    sql("UPDATE tasks SET stage = 'someday', target_outcome = ? WHERE id = ?", "x".repeat(60_000), id);
    sql("INSERT INTO activity_log (id, project_id, task_id, actor_seat_id, kind, summary, created_at) VALUES (?, 'proj_0', NULL, NULL, 'note', 'n', 1)", "a".repeat(200));
    const task = (snapshot: BoardSnapshot) => snapshot.tasks.find((t) => t.id === id)!;

    const answered = await board();
    expect(task(answered).stage).toBe("backlog");
    const next = await openWindow();
    for (const locale of ["ar", "en"]) {
      await rpc("setLocale", { locale });
      const { shown } = await next();
      expect(shown.locale).toBe(locale);
      expect(task(shown)).toMatchObject({ stage: "backlog", targetOutcome: task(answered).targetOutcome });
      expect(shown.activity.every((a) => a.id.length <= 120)).toBe(true);
    }
    expect(warnings.filter((w) => w.includes(id) && w.includes("stage"))).toHaveLength(1);
    // The row that arrives because it changed is repaired like the others.
    sql("UPDATE tasks SET priority = 1 WHERE id = ?", id);
    await rpc("setLocale", { locale: "ar" });
    const { shown, sections } = await next();
    expect(sections).toContain("tasks");
    expect(task(shown)).toMatchObject({ stage: "backlog", priority: 1, targetOutcome: task(answered).targetOutcome });
  });

  it("a model choice with the longest allowed names is saved as it was chosen, in every place that stores one", async () => {
    const { rpc, board, project } = await setup();
    const choice = {
      providerId: `opencode-${"p".repeat(71)}`,
      model: `openrouter/${"m".repeat(149)}`,
      reasoningLevel: `effort-${"r".repeat(33)}`,
      permissionMode: `mode-${"a".repeat(35)}`,
    };
    const modelPool = [choice];

    const all = (await rpc("updateAllProjectsGmDefault", { mode: "custom", modelPool, permissionMode: choice.permissionMode })) as {
      allProjectsGmDefault: { modelPool: unknown[]; permissionMode: string };
    };
    expect(all.allProjectsGmDefault).toMatchObject({ modelPool, permissionMode: choice.permissionMode });

    await rpc("updateProjectProfile", { projectId: "proj_0", gmMode: "custom", gmModelPool: modelPool });
    expect(await project()).toMatchObject({
      gmModelPool: modelPool, gmProviderId: choice.providerId, gmModel: choice.model, gmReasoningLevel: choice.reasoningLevel,
    });

    const seat = (await board()).seats.find((s) => !s.isGm)!;
    await rpc("upsertAgentSeat", { id: seat.id, name: seat.name, role: seat.role, modelMode: "custom", modelPool });
    await rpc("upsertProjectSeatOverride", { projectId: "proj_0", seatId: seat.id, modelMode: "custom", modelPool });
    const saved = await board();
    expect(saved.seats.find((s) => s.id === seat.id)?.modelPool).toEqual(modelPool);
    expect(saved.projectSeatOverrides?.find((o) => o.seatId === seat.id)?.modelPool).toEqual(modelPool);
  });

  it("an imported settings file never turns a model into another one with a shorter name", async () => {
    const { board, cli } = await setup();
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-contract-file-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "defaults.json");
    const good = { providerId: "codex", model: "gpt-5.5-codex" };
    const list = [{ providerId: "codex", model: `gpt-${"x".repeat(200)}` }, good, { providerId: "p".repeat(90), model: "m" }];
    await writeFile(file, JSON.stringify({
      allProjectsGmDefault: { mode: "custom", modelPool: list, permissionMode: "y".repeat(50) },
      smartHarnessPolicy: { autoModelPlanMode: "strict_allowlist", autoModelPlan: list },
    }));
    expect((await cli("apply-defaults", "--file", file)).exitCode).toBe(0);
    const saved = await board();
    expect(saved.allProjectsGmDefault).toMatchObject({ modelPool: [good], permissionMode: null });
    expect(saved.smartHarnessPolicy?.autoModelPlan).toMatchObject([good]);
    expect(saved.smartHarnessPolicy?.autoModelPlan).toHaveLength(1);
  });

  it("a morning report with more parked tasks than fit still opens", async () => {
    const { rpc, harness, sql, board, everyAnswer } = await setup();
    await rpc("setProjectAutonomy", { projectId: "proj_0", autonomyMode: "full_autonomous" });
    await letCount(harness);
    await rpc("startOvernightMission", { projectIds: ["proj_0"] });
    for (let i = 0; i < 43; i += 1) {
      sql(
        `INSERT INTO tasks (id, project_id, title, stage, blocked_kind, blocked_reason, created_at, updated_at)
         VALUES (?, 'proj_0', ?, 'blocked', 'morning_quarantine', 'Parked overnight', ?, ?)`,
        `task_${i}`, `Parked ${i}`, i + 1, i + 1,
      );
    }
    const res = (await rpc("stopOvernightMission", { generateHandover: true })) as {
      handover: { projects: Array<{ quarantinedTasks: unknown[]; openIssueCount?: number }> };
    };
    const row = res.handover.projects[0]!;
    expect(row.quarantinedTasks).toHaveLength(40);
    expect(row.openIssueCount).toBe(43);
    await everyAnswer();
    expect((await board()).morningHandover?.projects[0]?.openIssueCount).toBe(43);
  });

  it("merging 8 projects with long names keeps the board readable", async () => {
    const names = ["Target", ...Array.from({ length: 8 }, (_, i) => `${i} ${"مشروع طويل الاسم ".repeat(5)}`.slice(0, 80))];
    const { rpc, board, everyAnswer } = await setup({ projects: names });
    await rpc("mergeCloudroomProjects", {
      targetProjectId: "proj_0",
      sourceProjectIds: names.slice(1).map((_, i) => `proj_${i + 1}`),
      afterMergeSourceAction: "keep",
    });
    await everyAnswer();
    const line = (await board()).activity.find((a) => a.kind === "projects_merged");
    expect(line?.summary).toContain("Target");
  });

  it("the model picker shows every model of a provider that has hundreds, without cut names", async () => {
    const tooLong = `vendor/${"m".repeat(200)}`;
    const { rpc } = await setup({
      models: [tooLong, ...Array.from({ length: 600 }, (_, i) => `vendor/model-${i}`)].map((id) =>
        listedModel(id, id, "low", "low"),
      ),
    });
    const res = (await rpc("getProviderModelCatalog", { force: true })) as {
      providers: Array<{ providerId: string; models: Array<{ model: string }> }>;
    };
    const models = res.providers.find((p) => p.providerId === "opencode")!.models;
    expect(models).toHaveLength(600);
    expect(models.every((m) => /^vendor\/model-\d+$/.test(m.model))).toBe(true);
  });

  it("a model picked from the list can be added to the plan, however long its name is", async () => {
    const name = `openrouter/${"m".repeat(149)}`;
    const { rpc } = await setup({ models: [listedModel(name, name, "low", "low")] });
    const { providers } = (await rpc("getProviderModelCatalog", { force: true })) as { providers: ProviderCatalogGroup[] };
    const { providerId, model, displayName } = providers.find((p) => p.providerId === "opencode")!.models[0]!;
    expect({ model, displayName }).toEqual({ model: name, displayName: name });
    // What the picker sends.
    const autoModelPlan = [{ providerId, model, displayName, reasoningEffort: "auto", enabled: true }];
    const { policy } = (await rpc("updateSmartHarnessPolicy", {
      policy: { autoModelPlanMode: "strict_allowlist", autoModelPlan },
    })) as { policy: SmartHarnessPolicy };
    expect(policy.autoModelPlan).toEqual(autoModelPlan);
  });

  it("every provider that is shown can be put in order, also 40 of them and one with a long name", async () => {
    const { rpc, board } = await setup();
    const activeCloudroomProviderIds = [
      "acp-antigravity",
      `acp-${"p".repeat(76)}`,
      ...Array.from({ length: 38 }, (_, i) => `acp-agent-${i}`),
    ];
    const shown = resolveDisplayPriorityOrder(
      { priorityOrder: [], allowCloudCreditsForStandardTasks: true },
      { cloudroomConfigSynced: true, activeCloudroomProviderIds },
      [],
    );
    expect(shown).toHaveLength(42);
    const priorityOrder = [shown.at(-1)!, ...shown.slice(0, -1)];
    await rpc("updateSmartHarnessPolicy", { policy: { priorityOrder, allowCloudCreditsForStandardTasks: true } });
    expect((await board()).smartHarnessPolicy?.priorityOrder).toEqual(priorityOrder);
  });

  it("plain questions and escalations of a GM leave every answer readable", async () => {
    const { harness, tool, board, everyAnswer } = await setup();
    await byHand(harness).createTask({ projectId: "proj_0", title: "Checkout page", useSwarm: false });
    const taskId = (await board()).tasks[0]!.id;
    const long = "سطر طويل جداً ".repeat(40);
    await tool("hq_ask_owner_decision", { projectId: "proj_0", taskId, prompt: "Which report opens first?", choices: ["Sales", "Stock"], recommendation: "Sales", recommendedChoices: ["Sales"] });
    await tool("hq_escalate_to_human", { projectId: "proj_0", taskId, obstacleSummary: "Needs a paid plan", plainSummary: "Needs a paid plan", whyHumanNeeded: "It costs money", choices: ["Buy it", long.slice(0, 200)] });
    await everyAnswer();
    expect((await board()).decisions.length + (await board()).escalations.length).toBeGreaterThan(0);
  });

  describe("the layout an agent sends with a card", () => {
    const choices = ["Sales first", "Stock first"];
    const layout = {
      archetype: "architecture_tradeoff",
      headline: "The order of the two reports",
      blocks: [
        { type: "callout_banner", tone: "info", title: "Both reports are ready", body: "The first one opens when you sign in." },
        {
          type: "comparison_matrix",
          options: [
            { id: "sales", title: "Sales first", summary: "You see the income at once", recommended: true },
            { id: "stock", title: "Stock first", summary: "You see what runs out" },
          ],
        },
      ],
    };
    const failure = (result: unknown) => {
      const { isError, content } = result as { isError?: boolean; content?: Array<{ text: string }> };
      return isError ? content![0]!.text : null;
    };
    /** Both tools that put a card in front of the owner, each ready to be called. */
    async function cardTools() {
      const host = await setup();
      const { harness, rpc, tool, board, agentTool } = host;
      // This owner wants to be asked about everything, so that every card reaches him.
      await rpc("updateProjectCapabilityPolicy", {
        projectId: "proj_0", policy: { autoAnswerRoutineQuestions: false, neverEscalateCodeBugsToHuman: false },
      });
      await byHand(harness).createTask({ projectId: "proj_0", title: "Reports page", useSwarm: false });
      const taskId = (await board()).tasks[0]!.id;
      await tool("hq_worker_request_help", { taskId, prompt: "Two orders are possible", choices }, "worker", taskId);
      const escalationId = (await board()).escalations[0]!.id;
      const ask = await agentTool("hq_ask_owner_decision");
      const escalate = await agentTool("hq_escalate_to_human");
      return {
        ...host,
        definitions: [ask, escalate],
        ask: (input: object) =>
          ask.call({ projectId: "proj_0", prompt: "Which report opens first?", choices, ...input }),
        escalate: (input: object) =>
          escalate.call({
            escalationId,
            plainSummary: "Which report opens first?",
            whyHumanNeeded: "Only you know what you look at first",
            choices,
            ...input,
          }),
        question: async () => (await board()).decisions[0],
        card: async () => (await board()).escalations.find((e) => e.id === escalationId)!,
      };
    }

    it("comes back with the reason when it does not fit, and the owner is not asked", async () => {
      const { ask, escalate, question, card } = await cardTools();
      const wrong: Array<[object | string, RegExp]> = [
        [{ archetype: "architecture_tradeoff", blocks: [{ type: "table", rows: [] }] }, /blocks\.0\.type/],
        [{ blocks: layout.blocks }, /archetype/],
        [{ ...layout, blocks: [{ type: "callout_banner", tone: "loud", title: "Hi", body: "There" }] }, /blocks\.0\.tone/],
        [{ ...layout, blocks: [{ ...layout.blocks[1], options: [{ id: "x", title: "Both at once", summary: "" }] }] }, /Both at once/],
        ["a table with two columns", /object/],
        [
          {
            ...layout,
            blocks: [
              { type: "checklist_gate", id: "a", title: "Before", items: [{ id: "k1", label: "A backup exists" }] },
              { type: "checklist_gate", id: "b", title: "After", items: [{ id: "k1", label: "The page opens" }] },
            ],
          },
          /id "k1" is used twice/,
        ],
        [
          {
            ...layout,
            blocks: ["a", "b", "c"].map((id) => ({
              type: "checklist_gate",
              id,
              title: "Before",
              items: Array.from({ length: 9 }, (_, n) => ({ id: `${id}${n}`, label: `Step ${n}` })),
            })),
          },
          /checklist: Too many .* at most 24/,
        ],
        [
          {
            ...layout,
            blocks: ["a", "b", "c"].map((id) => ({
              type: "structured_form",
              id,
              fields: Array.from({ length: 6 }, (_, n) => ({ id: `${id}${n}`, kind: "text", label: `Field ${n}` })),
            })),
          },
          /formValues: Too many .* at most 16/,
        ],
      ];
      for (const [uiSpec, reason] of wrong) {
        for (const call of [ask, escalate]) {
          const text = failure(await call({ uiSpec }));
          expect(text, JSON.stringify(uiSpec)).toMatch(/^INVALID_UI_SPEC/);
          expect(text).toMatch(reason);
        }
      }
      expect(await question()).toBeUndefined();
      expect((await card()).level).not.toBe("human");
    });

    it("has no control that shows another value than it sends, and no step that is ticked already", async () => {
      const { ask } = await cardTools();
      const control = (c: object) => ({ type: "parameter_controls", id: "p", controls: [{ id: "c", label: "Alerts", ...c }] });
      const options = [{ value: "mail", label: "By mail" }, { value: "app", label: "In the app" }];
      let asked = 0;
      const send = async (block: object) => {
        asked += 1;
        return failure(await ask({ prompt: `Which report opens on screen ${asked}?`, uiSpec: { ...layout, blocks: [block] } }));
      };
      for (const block of [
        control({ kind: "toggle", defaultValue: "false" }),
        control({ kind: "slider", defaultValue: "30%" }),
        control({ kind: "segmented", defaultValue: "By mail", options }),
        { type: "checklist_gate", id: "s", title: "Before", items: [{ id: "k1", label: "A backup exists", checkedByDefault: true }] },
      ]) {
        expect.soft(await send(block), JSON.stringify(block)).toMatch(/^INVALID_UI_SPEC: blocks\.0/);
      }
      for (const block of [
        control({ kind: "toggle", defaultValue: false }),
        control({ kind: "slider", defaultValue: 30 }),
        control({ kind: "segmented", defaultValue: "mail", options }),
      ]) {
        expect(await send(block)).toBeNull();
      }
    });

    it("is kept as the agent's own when it fits", async () => {
      const { ask, escalate, question, card, everyAnswer } = await cardTools();
      const kept = { ...layout, version: 1, generatedBy: "agent_supplied" };
      expect(failure(await ask({ uiSpec: layout }))).toBeNull();
      expect((await question())!.uiSpec).toMatchObject(kept);
      // What the agent claims about its origin does not count.
      expect(failure(await escalate({ uiSpec: { ...layout, generatedBy: "deterministic", generatedAt: 1 } }))).toBeNull();
      expect((await card()).uiSpec).toMatchObject(kept);
      const advised = { archetype: "general_clarification", blocks: [{ type: "comparison_matrix", options: [{ id: "both", title: "Both side by side", summary: "" }] }] };
      expect(failure(await escalate({ recommendedAction: "Both side by side", uiSpec: advised }))).toBeNull();
      await everyAnswer();
    });

    it("stays on the card of a question the team answered by itself", async () => {
      const { harness, ask, question, rpc } = await cardTools();
      await rpc("setProjectAutonomy", { projectId: "proj_0", autonomyMode: "full_autonomous" });
      await letCount(harness);
      // That he wants to be asked holds in every mode, until he says otherwise.
      await rpc("updateProjectCapabilityPolicy", { projectId: "proj_0", policy: { autoAnswerRoutineQuestions: true } });
      await letCount(harness);
      expect(String(await ask({ recommendedChoices: ["Sales first"], uiSpec: layout }))).toContain('"autoProceeded": true');
      expect((await question())!.uiSpec).toMatchObject(layout);
    });

    it("what the owner ticks reaches the team in the words of the card", async () => {
      const { harness, ask, escalate, question, card, tool } = await cardTools();
      const uiSpec = {
        archetype: "general_clarification",
        blocks: [{ type: "checklist_gate", id: "checks", title: "Before we start", items: [{ id: "k1", label: "A backup exists" }] }],
      };
      expect(failure(await ask({ uiSpec }))).toBeNull();
      expect(failure(await escalate({ uiSpec }))).toBeNull();
      /** What the screen sends when the owner ticks every step and picks this option. */
      const answerOn = (shown: AnswerLayout, option: string) => {
        const steps = shown.spec.blocks.flatMap((b) => (b.type === "checklist_gate" ? b.items : []));
        const { answer } = resolveOwnerAnswer(shown, {
          picked: shown.options.filter((o) => o.value === option).map((o) => o.id),
          replyId: null,
          payload: { checklist: Object.fromEntries(steps.map((it) => [it.id, true])) },
        });
        return answer!;
      };
      const asked = (await question())!;
      const shownFirst = answerOn(buildQuestionLayout(asked, "en"), "Sales first");
      const { kind: _answer, ...reply } = questionAct(asked.id, shownFirst) as Extract<OwnerAct, { kind: "answer" }>;
      await byHand(harness).submitDecisionAnswers({ answers: [reply] });
      const waiting = await card();
      const shown = answerOn(buildOwnerCardLayout(waiting, "Reports page", "en"), "Stock first");
      const { kind: _solution, id: escalationId, ...choice } = obstacleAct(waiting.id, shown) as Extract<OwnerAct, { id: string }>;
      await byHand(harness).applyEscalationChoice({ escalationId, ...choice });
      const status = await tool("hq_team_status", { projectId: "proj_0" });
      expect(status).toMatch(/"summary": "Sales first[^"]*- \[x\] A backup exists \(k1\)/);
      expect(status).toMatch(/"details": "The owner chose: Stock first[^"]*- \[x\] A backup exists \(k1\)/);
    });

    it("every question on the board is answered with one click, however many there are", async () => {
      const { harness, ask, board } = await cardTools();
      for (let n = 1; n <= 21; n += 1) {
        expect(failure(await ask({ prompt: `Which report opens on screen ${n}?` }))).toBeNull();
      }
      const asked = (await board()).decisions;
      expect(asked).toHaveLength(21);
      await byHand(harness).submitDecisionAnswers({
        answers: asked.map((d) => ({ id: d.id, selectedChoices: ["Sales first"], manualAnswer: null })),
      });
      expect((await board()).decisions.filter((d) => d.status === "open")).toEqual([]);
    });

    it("is described block by block in both tools", async () => {
      const { definitions } = await cardTools();
      const blockTypes = interactionUiSpecSchema.shape.blocks.element.options.map((b) => b.shape.type.value);
      expect(blockTypes).toHaveLength(12);
      for (const { name, inputSchema } of definitions) {
        const { description, properties } = (inputSchema as unknown as {
          properties: { uiSpec: { description: string; properties: { blocks: { items: { properties: { type: { enum: string[] } } } } } } };
        }).properties.uiSpec;
        expect(properties.blocks.items.properties.type.enum, name).toEqual(blockTypes);
        for (const type of blockTypes) expect(description, `${name}: ${type}`).toContain(type);
        // No screen shows these, so an agent that fills them in would write for nobody.
        expect(Object.keys(properties), name).not.toContain("headline");
        expect(description, name).not.toMatch(/\b(?:required|language)\?/);
        // The standard way to defer stands beside the replies of an agent, so he must not write it again.
        expect(description, name).toContain("offers to defer by itself");
      }
    });
  });
});

describe("fitToSchema", () => {
  const row = z.object({
    id: z.string().max(8),
    note: z.string().max(5).optional(),
    when: z.string().max(5).nullable(),
    pct: z.number().min(0).max(100),
    tags: z.array(z.string().max(3)).max(2),
  }).strict();
  const schema = z.object({ rows: z.array(row), extra: z.string().max(4).optional() }).strict();
  const good = { id: "a", when: null, pct: 1, tags: [] };

  it("returns the same object when everything fits", () => {
    const value = { rows: [good] };
    const onRepair = vi.fn();
    expect(fitToSchema(schema, value, onRepair)).toBe(value);
    expect(onRepair).not.toHaveBeenCalled();
  });

  it("cuts text and lists, limits numbers, clears a field and never changes its input", () => {
    const value = {
      rows: [good, { id: "b", note: "too long", when: 5 as never, pct: 240, tags: ["one", "two", "tre"], stray: 1 }],
    };
    const before = structuredClone(value);
    const repairs: string[] = [];
    const fitted = fitToSchema(schema, value, (r) => repairs.push(r));
    expect(fitted.rows).toEqual([good, { id: "b", note: "too l", when: null, pct: 100, tags: ["one", "two"] }]);
    expect(value).toEqual(before);
    expect(repairs.some((r) => r.includes("rows[b].note"))).toBe(true);
  });

  it("an undefined field is left out or cleared, and its row stays", () => {
    const value = { rows: [{ ...good, note: undefined, when: undefined as never }] };
    const repairs: string[] = [];
    expect(fitToSchema(schema, value, (r) => repairs.push(r))).toStrictEqual({ rows: [good] });
    expect(repairs.some((r) => r.includes("rows[a].note"))).toBe(true);
    expect(value.rows[0]).toStrictEqual({ ...good, note: undefined, when: undefined });
  });

  it("a null where the field may be missing takes away the field, not its row", () => {
    const withDefault = z.object({ rows: z.array(row.extend({ risks: z.array(z.string()).default([]) })) });
    const fitted = fitToSchema(withDefault, { rows: [{ ...good, note: null, risks: null } as never] });
    expect(fitted.rows).toStrictEqual([{ ...good, risks: [] }]);
    expect(fitToSchema(schema, { rows: [{ ...good, pct: null as never }] }).rows).toEqual([]);
  });

  it("gives up at once when the answer itself is wrong, so the host's check still reports it", () => {
    const parse = vi.spyOn(schema, "safeParse");
    expect(fitToSchema(schema, undefined)).toBeUndefined();
    expect(parse.mock.calls.length).toBeLessThan(4);
    parse.mockRestore();
    expect(fitToSchema(schema, { rows: 5 } as never)).toEqual({ rows: 5 });
  });

  it("leaves out the item when its identifier is wrong, instead of shortening it", () => {
    const fitted = fitToSchema(schema, { rows: [{ ...good, id: "much-too-long-id" }, good] });
    expect(fitted.rows).toEqual([good]);
  });

  it.each(["gmModel", "effectiveModel", "gmPermissionMode", "reasoningLevel", "defaultReasoningEffort"])(
    "clears %s instead of shortening it, because half of it is another setting",
    (name) => {
      const setting = z.object({ [name]: z.string().max(5).nullable().default(null) });
      expect(fitToSchema(setting, { [name]: "much-too-long" })).toEqual({ [name]: null });
    },
  );

  it.each(["dependsOn", "priorityOrder", "supportedEfforts", "verifyCommands"])(
    "leaves a bad entry out of %s instead of shortening it",
    (name) => {
      const list = z.object({ [name]: z.array(z.string().max(5)) });
      expect(fitToSchema(list, { [name]: ["much-too-long", "good"] })).toEqual({ [name]: ["good"] });
    },
  );
});
