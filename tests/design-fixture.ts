import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import type { BoardSnapshot } from "../src/shared/model";
import { ExecutiveCenterDb } from "../src/server/db";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

// Every step of a task starts about 10 Git programs: 3 to 5 seconds alone, many times that beside other runs.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

/** Two projects with real folders. The first has two pictures in it and an agent that is about to build its home screen. */
export async function startDesignBoard(
  cleanups: Array<() => Promise<void>>,
  more: {
    connectors?: Array<{ name: string; status: string }>;
    /** What the worktree of every task has changed. */
    changedFiles?: () => string[];
    /** The model behind the planner and the critic. */
    complete?: (args: { prompt: string }) => Promise<Record<string, unknown>>;
  } = {},
) {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const root = await mkdtemp(path.join(os.tmpdir(), "cc-design-"));
  const folder = path.join(root, "alpha");
  await mkdir(folder);
  await mkdir(path.join(root, "beta"));
  const picture = async (name: string, dir = folder) => {
    const file = path.join(dir, name);
    await writeFile(file, "picture");
    return file;
  };
  const spawned: Array<{ id: string; prompt?: string; pluginMetadata?: Record<string, unknown> }> = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  const pushed: Array<{ title: string; text: string }> = [];
  const projectOf = (threadId: string) =>
    String(spawned.find((s) => s.id === threadId)?.pluginMetadata?.projectId ?? "proj_alpha");
  let lastOutput = "";
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: root,
    sdk: {
      plugins: { list: async () => [] },
      projects: {
        list: async ({ hidden }: { hidden?: boolean } = {}) =>
          hidden
            ? []
            : ["alpha", "beta"].map((name) => ({
                id: `proj_${name}`, name: name === "alpha" ? "Alpha" : "Beta", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
                sources: [{ id: `s_${name}`, hostId: "h", path: path.join(root, name), isDefault: true }],
              })),
      },
      threads: {
        spawn: async (args: Record<string, unknown>) => {
          const id = `thr_${spawned.length + 1}`;
          spawned.push({ ...args, id });
          return makeThreadResponse({ id, projectId: String(args.projectId), environmentId: `env_${id}` });
        },
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId, projectId: projectOf(threadId), archivedAt: null, deletedAt: null, status: "idle" } as never),
        list: async () => [],
        stop: async () => ({ ok: true }),
        output: async () => ({ output: lastOutput }),
        update: async () => ({}),
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text?: string }> }) => {
          sent.push({ threadId, text: input.map((i) => i.text ?? "").join("\n") });
          return { ok: true };
        },
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
      },
      environments: {
        diffFiles: async () => ({
          files: (more.changedFiles?.() ?? []).map((file) => ({ path: file, additions: 1, deletions: 0, changeKind: "modified" })),
        }),
        get: async () => ({ id: "e", path: folder }),
      },
      cloudroom: {
        connectors: async () => ({ connectors: more.connectors ?? [], catalog: [] }),
        phonePush: async (push: { title: string; text: string }) => {
          pushed.push(push);
          return { ok: true };
        },
      },
    } as never,
  });
  const alerts: Array<Record<string, unknown>> = [];
  const publish = bb.realtime.publish.bind(bb.realtime);
  bb.realtime.publish = ((name: string, payload: never) => {
    if (name === "owner-attention") alerts.push(payload);
    return publish(name, payload);
  }) as typeof bb.realtime.publish;
  if (more.complete) Object.assign(bb, { experimental_aiServices: { complete: more.complete } });
  await plugin(bb);
  cleanups.push(async () => {
    await harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  const rpc = async <T = { snapshot: BoardSnapshot }>(name: string, input: unknown = null) =>
    (await harness.behavior.callRpc(name, input as never)) as T;
  await rpc("syncCloudroomProjects");
  const newTask = async (title: string, projectId = "proj_alpha", more: Record<string, unknown> = {}) => {
    const known = new Set(db.listProjectTasks(projectId).map((t) => t.id));
    await byHand(harness).createTask({ projectId, title, useSwarm: false, ...more });
    return db.listProjectTasks(projectId).find((t) => !known.has(t.id))!.id;
  };
  const useProject = async (projectId: string) => {
    await rpc("setProjectAutonomy", { projectId, autonomyMode: "full_autonomous", maxConcurrentSwarms: 3 });
    await letCount(harness);
    await rpc("ensureProjectGmThread", { projectId });
    return db.getProject(projectId)!.gmThreadId!;
  };
  const gm = await useProject("proj_alpha");
  const screen = await newTask("Build the home screen");
  const other = await newTask("Write the texts");
  await rpc("dispatchTask", { taskId: screen });
  const calm = await picture("calm.png");
  const lively = await picture("lively.png");
  const options = (first: string | null = calm, second: string | null = lively) => [
    { id: "a", title: "Calm list", concept: "One column", layout: "List", palette: ["#185348"], tags: ["calm"], previewPath: first ?? undefined, recommended: true },
    { id: "b", title: "Bright cards", concept: "Large cards", layout: "Grid", palette: ["#e07a5f"], tags: ["warm"], previewPath: second ?? undefined, recommended: false },
  ];
  const managerTool = async (name: string, params: Record<string, unknown>, role: "gm" | "project_gm" = "project_gm", projectId = "proj_alpha") => {
    const threadId = db.getProject(projectId)!.gmThreadId!;
    const context = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: role, projectId }, thread: { id: threadId } } as never);
    const { tools } = await harness.behavior.resolveAgentConfiguration(context);
    // A tool that takes no project gets `projectId: undefined`, and then no such key.
    const input = JSON.parse(JSON.stringify({ projectId, ...params }));
    const out = await tools.find((t) => t.name === name)!.execute(input as never, { ...context, threadId } as never);
    return typeof out === "string" ? (JSON.parse(out) as Record<string, any>) : { error: JSON.stringify(out) };
  };
  /** As the agent that works on this task. */
  const workerTool = async (name: string, taskId: string, params: Record<string, unknown>) => {
    const { activeThreadId: threadId, projectId } = db.getTask(taskId)!;
    const context = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker", projectId, taskId }, thread: { id: threadId } } as never);
    const { tools } = await harness.behavior.resolveAgentConfiguration(context);
    const out = await tools.find((t) => t.name === name)!.execute({ taskId, ...params } as never, { ...context, threadId } as never);
    return typeof out === "string" ? (JSON.parse(out) as Record<string, any>) : { error: JSON.stringify(out) };
  };
  const propose = (extra: Record<string, unknown> = {}, projectId = "proj_alpha") =>
    managerTool(
      "hq_propose_design_options",
      { taskId: projectId === "proj_alpha" ? screen : undefined, prompt: "How shall the first screen look?", options: options(), ...extra },
      "project_gm",
      projectId,
    );
  const answer = (id: string, selected: string[], manualAnswer: string | null = null) =>
    byHand(harness).submitDecisionAnswers({ answers: [{ id, selectedChoices: selected, manualAnswer }] });
  const card = () => db.listOpenDecisions().find((d) => d.category === "design");
  const later = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await harness.behavior.runSchedule("executive-center-watchdog");
  };
  /** The first words of every agent that was started for this task. */
  const startsOf = (taskId: string) => spawned.filter((s) => s.pluginMetadata?.taskId === taskId).map((s) => String(s.prompt));
  /** The agent of the task ends its turn, so its next step starts or its result is judged. */
  const endStep = async (taskId: string, output = "The step is done, its result is in the handoff.") => {
    const { activeThreadId, projectId } = db.getTask(taskId)!;
    lastOutput = output;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: activeThreadId!, projectId }),
      lastAssistantText: output,
    });
    lastOutput = "";
  };
  const gmHeard = (words: string) => sent.filter((m) => m.threadId === gm && m.text.includes(words));
  return {
    bb, harness, db, rpc, picture, options, propose, managerTool, workerTool, answer, card, later, screen, other, spawned, sent, pushed, alerts,
    startsOf, endStep, gmHeard, root, newTask, useProject,
  };
}
