// @vitest-environment jsdom
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { resetAwarenessStoreForTest } from "../src/app/notifications-store";
import { applySnapshot, resetUiStateForTest, SETTLE_MS } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import { UNDO_MS } from "../src/shared/held-action";
import type { AutonomyMode, BoardLocale, BoardSnapshot, TaskItem } from "../src/shared/ui-model";
import { createFakePluginHost } from "./by-hand";

// Whole plugins start here: on a busy computer that takes longer than the usual limit.
vi.setConfig({ testTimeout: 90_000 });
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

const close: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  cleanup();
  resetAwarenessStoreForTest();
  vi.restoreAllMocks();
  while (close.length > 0) await close.pop()!();
  resetUiStateForTest();
  keptState.clear();
});

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
/** Until a press is meant for what stands there now. */
const untilSettled = () => act(async () => void (await new Promise((done) => setTimeout(done, SETTLE_MS + 50))));

const WORDS = {
  ar: {
    wish: "متجر عسل على الإنترنت", newProject: "مشروع جديد", start: "ابدأ", needs: "يحتاجك", startNow: "ابدأ الآن",
    planReady: /الخطة جاهزة/, notYet: "لم تبدأ الأعمال بعد", atWork: /يعمل فريقك على/, waits: "أمر واحد ينتظرك",
  },
  en: {
    wish: "An online honey shop", newProject: "New project", start: "Start", needs: "Needs you", startNow: "Start now",
    planReady: /The plan is ready/, notYet: "Work has not started yet", atWork: /Your team works on/, waits: "1 thing waits for you",
  },
} as const;

/** The real page on the real plugin. Only Cloudroom itself and the models are stand-ins. */
async function openBoard(mode: AutonomyMode, locale: BoardLocale) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-start-"));
  await mkdir(path.join(dir, "old"));
  const source = (folder: string) => [{ id: `src_${folder}`, hostId: "host_1", type: "local_path", path: folder, isDefault: true }];
  const project = (id: string, name: string, folder: string) => ({ id, name, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: source(folder) });
  // New projects get their folder beside this one.
  const projects = [project("proj_old", "Old", path.join(dir, "old"))];
  const agents = new Map<string, { projectId: string; role: string }>();
  const heard: string[] = [];
  const thread = (id: string) =>
    makeThreadResponse({ id, projectId: agents.get(id)?.projectId ?? "proj_old", status: agents.get(id)?.role === "worker" ? "active" : "idle" } as never);
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [] },
      hosts: { list: async () => [{ id: "host_1", name: "PC", status: "connected", platform: "win32" }] },
      system: { config: async () => ({ primaryHostId: "host_1" }) },
      projects: {
        list: async ({ hidden }: { hidden?: boolean } = {}) => (hidden ? [] : projects),
        get: async ({ projectId }: { projectId: string }) => projects.find((p) => p.id === projectId)!,
        create: async ({ name, source: { path: folder } }: { name: string; source: { path: string } }) => {
          projects.push(project(`proj_${projects.length}`, name, folder));
          return projects.at(-1)!;
        },
        update: async () => ({}),
      },
      threads: {
        spawn: async ({ projectId, pluginMetadata }: { projectId: string; pluginMetadata?: { boardRole?: string } }) => {
          const id = `thr_${agents.size + 1}`;
          agents.set(id, { projectId, role: pluginMetadata?.boardRole ?? "" });
          return thread(id);
        },
        get: async ({ threadId }: { threadId: string }) => thread(threadId),
        send: async ({ input }: { input: { text?: string }[] }) => {
          heard.push(input[0]?.text ?? "");
          return { ok: true };
        },
        stop: async () => ({ ok: true }),
        update: async ({ threadId }: { threadId: string }) => thread(threadId),
        archive: async () => ({ ok: true }),
        output: async () => ({ output: "" }),
        experimental_findByRequestId: async () => ({ state: "none", threadId: null, thread: null }),
        experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
          threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
        }),
      },
    } as never,
  });
  await plugin(bb);
  close.push(async () => {
    await harness.lifecycle.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const rpc = harness.behavior.callRpc;
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  await rpc("syncCloudroomProjects", null);
  await rpc("setLocale", { locale });
  // Its folder shows where new ones go. It is not on his page.
  db.updateProjectProfile({ projectId: "proj_old", hidden: true });
  db.setChoiceForNewProjects({ autonomyMode: mode });
  const app = await loadPluginApp(() => import("../app"));
  const load = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
  applySnapshot(await load(), { source: "rpc" });
  const client = new Proxy({} as Record<string, unknown>, { get: (_none, method: string) => (input: unknown) => rpc(method, input as never) });
  const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, { pluginId: "executive-center", rpc: client as never });
  await settle();

  /** The page hears what changed on the server. */
  const refresh = async () => {
    const board = await load();
    act(() => applySnapshot(board, { source: "rpc" }));
    await untilSettled();
  };
  const made = () => db.listProjects().find((p) => p.projectId !== "proj_old");
  const tasks = (): TaskItem[] => (made() ? db.listProjectTasks(made()!.projectId) : []);
  return {
    view, db, rpc, harness, heard, refresh, made, tasks,
    words: WORDS[locale],
    text: () => view.container.textContent ?? "",
    workers: () => [...agents.values()].filter((agent) => agent.role === "worker").length,
    atWork: () => tasks().filter((t) => t.stage === "doing").map((t) => t.title),
    /** The regular check of the board, as often as it comes in some minutes. */
    minutes: async (n: number) => {
      for (let i = 0; i < n; i += 1) await harness.behavior.runSchedule("executive-center-watchdog");
    },
    press: async (name: string, within_: HTMLElement = document.body) => {
      fireEvent.click(within(within_).getAllByRole("button", { name })[0]!);
      await settle();
    },
    openProject: async () => {
      fireEvent.click(view.container.querySelector<HTMLElement>(`[data-project-id="${made()!.projectId}"] .cc-project-row`)!);
      await settle();
    },
    /** What its manager, or an agent with nothing to do, can do with the board. */
    uses: async (boardRole: "project_gm" | "seat_agent", name: string, input: object) => {
      const { projectId, gmThreadId } = made()!;
      const threadId = gmThreadId!;
      const { tools } = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: { boardRole, projectId, seatId: "seat_builder" }, thread: { id: threadId } }),
      );
      const answer = await tools.find((t) => t.name === name)!.execute(input as never, { threadId, projectId, signal: new AbortController().signal });
      return (typeof answer === "string" ? JSON.parse(answer) : answer) as Record<string, unknown>;
    },
  };
}

/** He writes one sentence and presses «ابدأ»; the seconds go by in which he could take it back; the plan is made. */
async function startNewProject(mode: AutonomyMode, locale: BoardLocale) {
  const board = await openBoard(mode, locale);
  const { words } = board;
  await board.press(words.newProject);
  const field = document.querySelector<HTMLTextAreaElement>("#cc-new-project-text")!;
  fireEvent.change(field, { target: { value: words.wish } });
  await board.press(words.start, field.closest("form")!);
  const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + UNDO_MS + 2_000);
  await board.minutes(1);
  later.mockRestore();
  await soon(() => expect(board.heard.some((text) => text.startsWith("[AUTOPILOT]"))).toBe(true));
  expect(board.made()).toMatchObject({ autonomyMode: mode, ultimateGoal: words.wish });
  expect(board.tasks().length).toBeGreaterThan(0);
  return board;
}

describe.each(["ar", "en"] as const)("a new project from his sentence to its first work (%s)", (locale) => {
  it.each(["full_autonomous", "autopilot_gated"] as const)("starts by itself in the mode %s", async (mode) => {
    const board = await startNewProject(mode, locale);
    await soon(() => expect(board.atWork().length).toBeGreaterThan(0));
    expect(board.workers()).toBeGreaterThan(0);
    await board.refresh();
    expect(board.view.queryByRole("region", { name: board.words.needs })).toBeNull();
    expect(board.text()).not.toContain(board.words.notYet);
    await board.openProject();
    expect(board.text()).toMatch(board.words.atWork);
  });

  it("plans it where he is asked before every task, and starts nothing until he says so", async () => {
    const board = await startNewProject("supervised", locale);
    const { words } = board;
    // The team looks after its work again and again, and its manager wants to begin.
    await board.minutes(3);
    const [first] = board.tasks();
    const answer = await board.uses("project_gm", "hq_dispatch_task", { taskId: first!.id });
    expect(answer).toMatchObject({ agentAtWork: false, reason: expect.stringContaining("only when the owner presses start") });
    // Naming a later step begins nothing either, and the last one makes no finished work of it.
    const gate = board.db.getPipeline(first!.pipelineTemplateId)!.steps.findIndex((step) => step.gate === "owner");
    for (const stepIndex of [gate, 1]) {
      expect(await board.uses("project_gm", "hq_dispatch_task", { taskId: first!.id, stepIndex })).toMatchObject({ agentAtWork: false });
      await board.minutes(2);
      expect(board.tasks()[0]).toMatchObject({ id: first!.id, stage: "backlog", startWait: { code: "owner_start" } });
    }
    expect(await board.uses("seat_agent", "hq_claim_next_task", { projectId: first!.projectId })).toMatchObject({ claimed: null });
    await board.minutes(2);
    expect([board.atWork(), board.workers()]).toEqual([[], 0]);

    // The first page says that the plan is ready and offers the first piece of work, and only that one.
    await board.refresh();
    expect(board.text()).not.toContain(words.notYet);
    expect(board.text()).toContain(words.waits);
    const card = () => within(board.view.getByRole("region", { name: words.needs }));
    expect(card().getByText(words.planReady)).toBeTruthy();
    expect(card().getAllByRole("button", { name: words.startNow })).toHaveLength(1);
    // So does the page of the project.
    await board.openProject();
    expect(card().getByText(words.planReady)).toBeTruthy();

    await untilSettled();
    fireEvent.click(card().getByRole("button", { name: words.startNow }));
    await soon(() => expect(board.atWork()).toHaveLength(1));
    await board.minutes(2);
    // Nothing else came with it.
    expect([board.atWork().length, board.workers()]).toEqual([1, 1]);
    await board.refresh();
    expect(board.text()).toMatch(words.atWork);
    expect(board.text()).not.toMatch(words.planReady);
  });
});
