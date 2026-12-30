// @vitest-environment node
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import type { BoardSnapshot, ProjectReferenceImage } from "../src/shared/model";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  bootstrapGoalPlan,
  enhanceGoalWithAi,
  formatProjectReferencesForPrompt,
} from "../src/server/goal-planner";
import { importCommands } from "../src/server/github-import";
import { startGoalAutopilot } from "../src/server/orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import { UNDO_MS } from "../src/shared/held-action";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

// Whole plugins start and reload here: on a busy computer that takes longer than the usual limit.
vi.setConfig({ testTimeout: 90_000 });

type RefRpcResult = { reference: ProjectReferenceImage; snapshot: BoardSnapshot };
type SnapshotRpcResult = { snapshot: BoardSnapshot };

/** Waits for work that goes on in the background; a busy computer needs more than a second. */
const soon = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { timeout: 15_000, interval: 50 });

describe("Universal references, dynamic goal planning & project management", () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  async function setupHost(opts?: {
    aiComplete?: (args: unknown) => Promise<unknown>;
    threads?: Record<string, unknown>;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-gp-"));
    tempDirs.push(dir);
    const createdProjDir = path.join(dir, "workspace-nova");
    const updatedProjDir = path.join(dir, "workspace-nova-v2");

    const projectStore = new Map<
      string,
      {
        id: string;
        name: string;
        kind: string;
        gitRemoteUrl: string | null;
        hidden?: boolean;
        sources: Array<{ id: string; hostId: string; type: string; path: string; isDefault: boolean }>;
      }
    >([
      [
        "proj_atlas",
        {
          id: "proj_atlas",
          name: "Atlas",
          kind: "standard",
          gitRemoteUrl: null,
          hidden: false,
          sources: [{ id: "src_1", hostId: "host_1", type: "local_path", path: dir, isDefault: true }],
        },
      ],
    ]);
    let seq = 0;
    // Cloudroom keeps hidden projects in a list of their own and always has a personal project.
    const listProjects = async (args?: { hidden?: boolean; includePersonal?: boolean }) => {
      const personal = {
        id: "proj_personal",
        name: "Personal",
        kind: "personal",
        gitRemoteUrl: null,
        sources: [],
      };
      const items = [...projectStore.values()].filter((p) =>
        args?.hidden ? Boolean(p.hidden) : !p.hidden,
      );
      return [...(args?.includePersonal && !args.hidden ? [personal] : []), ...items].map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        gitRemoteUrl: p.gitRemoteUrl,
        sources: p.sources.map((source) => ({ ...source })),
        createdAt: 1,
        updatedAt: 1,
      }));
    };
    const requireStored = (projectId: string) => {
      const p = projectStore.get(projectId);
      if (!p) {
        throw Object.assign(new Error("HTTP 404: Project not found"), {
          status: 404,
          code: "project_not_found",
        });
      }
      return p;
    };
    const subscriptions: Array<{ event: string; callback: (event: unknown) => void }> = [];
    const emitProjectChange = (id: string, ...changes: string[]) => {
      for (const sub of [...subscriptions]) {
        if (sub.event === "project:changed") {
          sub.callback({ type: "changed", entity: "project", id, changes });
        }
      }
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_1", name: "Local Dev", status: "connected", platform: "win32" },
          ],
          pickFolder: async () => ({ path: updatedProjDir }),
        },
        subscribe: (sub: { event: string; callback: (event: unknown) => void }) => {
          subscriptions.push(sub);
          return () => void subscriptions.splice(subscriptions.indexOf(sub), 1);
        },
        projects: {
          list: listProjects,
          get: async ({ projectId }: { projectId: string }) => requireStored(projectId),
          create: async (args: {
            name: string;
            source: { hostId: string; path: string; type: string };
          }) => {
            // A folder belongs to one project: Cloudroom answers with that one and shows it again.
            const known = [...projectStore.values()].find((p) =>
              p.sources.some((source) => source.path === args.source.path),
            );
            if (known) {
              known.hidden = false;
              return known;
            }
            seq += 1;
            const id = `proj_created_${seq}`;
            const created = {
              id,
              name: args.name,
              kind: "standard",
              gitRemoteUrl: null,
              hidden: false,
              sources: [
                {
                  id: `src_c_${seq}`,
                  hostId: args.source.hostId,
                  type: args.source.type,
                  path: args.source.path,
                  isDefault: true,
                },
              ],
            };
            projectStore.set(id, created);
            return created;
          },
          update: async (args: {
            projectId: string;
            name?: string;
            gitRemoteUrl?: string;
            hidden?: boolean;
          }) => {
            const p = requireStored(args.projectId);
            if (args.name !== undefined) p.name = args.name;
            if (args.gitRemoteUrl !== undefined) p.gitRemoteUrl = args.gitRemoteUrl;
            if (args.hidden !== undefined) p.hidden = args.hidden;
            return p;
          },
          delete: async ({ projectId }: { projectId: string }) => {
            requireStored(projectId);
            projectStore.delete(projectId);
            return { ok: true };
          },
          sources: {
            add: async (args: Record<string, unknown>) => {
              const p = projectStore.get(String(args.projectId));
              if (!p) throw new Error("Project missing");
              const src = {
                id: `src_added_${p.sources.length + 1}`,
                hostId: String(args.hostId ?? "host_1"),
                type: String(args.type ?? "local_path"),
                path: String(args.path ?? ""),
                isDefault: true,
              };
              p.sources.push(src);
              return src;
            },
            update: async (args: Record<string, unknown>) => {
              const p = projectStore.get(String(args.projectId));
              const s = p?.sources.find((x) => x.id === String(args.sourceId));
              if (s && typeof args.path === "string") s.path = args.path;
              return s;
            },
          },
        },
        threads: {
          spawn: async () => makeThreadResponse({ id: "thr_gm_1", projectId: "proj_atlas" }),
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_atlas" }),
          send: async () => ({ ok: true }),
          stop: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          update: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
          ...opts?.threads,
        },
      } as never,
    });

    if (opts?.aiComplete) {
      (bb as unknown as Record<string, unknown>).experimental_aiServices = {
        complete: vi.fn(opts.aiComplete),
      };
    }

    await plugin(bb);
    disposers.push(() => harness.lifecycle.dispose());
    await harness.behavior.callRpc("syncCloudroomProjects", null);
    const board = async () =>
      ((await harness.behavior.callRpc("getBoardSnapshot", null)) as SnapshotRpcResult).snapshot;

    /**
     * What the owner starts from the one field. The seconds in which he can take it back go by, and then it is
     * carried out. `error` is what the line over his page says when that did not work.
     */
    const begin = async (
      text: string,
      { meanwhile, ...more }: { name?: string; parentFolder?: string; meanwhile?: () => void } = {},
    ) => {
      const { projects } = await board();
      const pressed = (await harness.behavior.callRpc("holdOwnerAction", {
        kind: "new_project",
        text,
        ...more,
      })) as SnapshotRpcResult & { outcome: string };
      expect(pressed.outcome).toBe("held");
      const { key } = pressed.snapshot.heldActions!.find((held) => held.state === "held")!;
      meanwhile?.();
      const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + UNDO_MS + 2_000);
      try {
        await harness.behavior.runSchedule("executive-center-watchdog");
      } finally {
        later.mockRestore();
      }
      const line = async () => (await board()).heldActions?.find((held) => held.key === key);
      await soon(async () => expect([undefined, "failed"]).toContain((await line())?.state));
      const isNew = (p: { projectId: string }) => !projects.some((known) => known.projectId === p.projectId);
      return { project: (await board()).projects.find(isNew), error: (await line())?.error ?? "" };
    };
    return {
      dir,
      createdProjDir,
      updatedProjDir,
      bb,
      harness,
      projectStore,
      listProjects,
      emitProjectChange,
      board,
      begin,
    };
  }

  it("supports universal references (docs/pdf/json/png/link/note/local-path), blocks unsafe items, and never deletes linked local originals", async () => {
    const { bb, dir, harness } = await setupHost();

    // Create a local file outside the plugin's refs folder
    const externalDoc = path.join(dir, "architecture-spec.md");
    await writeFile(externalDoc, "# Atlas Architecture\nDetails here.\n", "utf8");

    // 1. Upload .pdf, .md, .json, .png
    const pdfRes = (await harness.behavior.callRpc("addProjectReferenceFile", {
      projectId: "proj_atlas",
      filename: "brief.pdf",
      mimeType: "application/pdf",
      dataBase64: Buffer.from("%PDF-1.4\nhello").toString("base64"),
      label: "Client Brief",
    })) as RefRpcResult;
    expect(pdfRes.reference.kind).toBe("document");

    const mdRes = (await harness.behavior.callRpc("addProjectReferenceFile", {
      projectId: "proj_atlas",
      filename: "requirements.md",
      mimeType: "text/markdown",
      dataBase64: Buffer.from("# Req 1").toString("base64"),
    })) as RefRpcResult;
    expect(mdRes.reference.kind).toBe("document");

    const jsonRes = (await harness.behavior.callRpc("addProjectReferenceFile", {
      projectId: "proj_atlas",
      filename: "schema.json",
      mimeType: "application/json",
      dataBase64: Buffer.from('{"ok":true}').toString("base64"),
    })) as RefRpcResult;
    expect(jsonRes.reference.kind).toBe("file");

    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const pngRes = (await harness.behavior.callRpc("addProjectReferenceFile", {
      projectId: "proj_atlas",
      filename: "wireframe.png",
      mimeType: "image/png",
      dataBase64: pngBytes.toString("base64"),
    })) as RefRpcResult;
    expect(pngRes.reference.kind).toBe("image");

    // 2. Link, note, and local path
    const linkRes = (await harness.behavior.callRpc("addProjectReferenceLink", {
      projectId: "proj_atlas",
      label: "API Docs",
      url: "https://example.com/docs/v1",
      noteText: "Follow v1 auth headers",
    })) as RefRpcResult;
    expect(linkRes.reference.kind).toBe("link");

    const noteRes = (await harness.behavior.callRpc("addProjectReferenceNote", {
      projectId: "proj_atlas",
      label: "Constraints",
      noteText: "Support offline mode on mobile",
    })) as RefRpcResult;
    expect(noteRes.reference.kind).toBe("note");

    // A row of an older version, which linked a file where it lies.
    const linked = new ExecutiveCenterDb(bb.storage.database() as never).addProjectReferenceImage({
      projectId: "proj_atlas",
      kind: "document",
      label: "Local Spec",
      filePath: externalDoc,
      mimeType: "text/markdown",
      originalFilename: "architecture-spec.md",
    });
    const { snapshot: withLinked } = (await harness.behavior.callRpc("getBoardSnapshot", null)) as SnapshotRpcResult;

    // 3. Block dangerous uploads & URLs
    await expect(
      harness.behavior.callRpc("addProjectReferenceFile", {
        projectId: "proj_atlas",
        filename: "malware.exe",
        dataBase64: Buffer.from("MZ").toString("base64"),
      }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.callRpc("addProjectReferenceFile", {
        projectId: "proj_atlas",
        filename: "run.bat",
        dataBase64: Buffer.from("@echo off").toString("base64"),
      }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.callRpc("addProjectReferenceFile", {
        projectId: "proj_atlas",
        filename: ".env",
        dataBase64: Buffer.from("SECRET=1").toString("base64"),
      }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.callRpc("addProjectReferenceLink", {
        projectId: "proj_atlas",
        url: "javascript:alert(1)",
      }),
    ).rejects.toThrow();

    // 4. Verify prompt formatting includes every kind
    const promptBlock = formatProjectReferencesForPrompt(
      withLinked.projectReferenceImages,
      { includeTextExcerpts: true },
    );
    expect(promptBlock).toContain("Client Brief");
    expect(promptBlock).toContain("requirements.md");
    expect(promptBlock).toContain("schema.json");
    expect(promptBlock).toContain("wireframe.png");
    expect(promptBlock).toContain("https://example.com/docs/v1");
    expect(promptBlock).toContain("Support offline mode on mobile");
    expect(promptBlock).toContain("architecture-spec.md");

    // 5. Deleting a linked local path removes DB row without touching the original file
    await harness.behavior.callRpc("deleteProjectReferenceImage", { id: linked.id });
    expect(existsSync(externalDoc)).toBe(true);
  });

  it("enhances goals & generates milestone/task/subtask plans with AI and structured fallback", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_alpha", name: "Alpha" }]);

    // Mocked AI room
    const aiRoom = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      experimental_aiServices: {
        complete: vi.fn(async (args: { prompt: string }) => {
          if (args.prompt.includes("milestones")) {
            return {
              milestones: [
                {
                  title: "M1: Core API",
                  description: "Build core backend endpoints",
                  tasks: [
                    {
                      title: "Implement auth routes",
                      targetOutcome: "JWT login and refresh working",
                      riskLevel: "low",
                      seatId: "seat_builder",
                      subtasks: ["Write login handler", "Add unit tests"],
                    },
                  ],
                },
              ],
            };
          }
          return {
            enhancedGoal: "Deliver Alpha v1 with REST API, auth, and automated tests.",
            highlights: ["Added clear scope", "Added test criteria"],
          };
        }),
      },
    };

    const enh = await enhanceGoalWithAi(aiRoom as never, db, {
      projectId: "proj_alpha",
      rawGoal: "build alpha api with login",
    });
    expect(enh.usedAi).toBe(true);
    expect(enh.enhancedGoal).toContain("Deliver Alpha v1");

    const planRes = await bootstrapGoalPlan(aiRoom as never, db, {
      projectId: "proj_alpha",
      goal: enh.enhancedGoal,
    });
    expect(planRes.usedAi).toBe(true);
    expect(planRes.createdMilestones).toBe(1);
    expect(planRes.createdTasks).toBe(1);
    expect(planRes.createdSubtasks).toBe(2);

    // Fallback when AI is unavailable
    const dbFallback = new ExecutiveCenterDb(new Database(":memory:"));
    dbFallback.syncProjects([{ id: "proj_fb", name: "Nova" }]);
    const noAiRoom = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } };
    const enhFb = await enhanceGoalWithAi(noAiRoom as never, dbFallback, {
      projectId: "proj_fb",
      rawGoal: "ship web dashboard\nadd export csv\nadd dark mode",
    });
    expect(enhFb.usedAi).toBe(false);
    expect(enhFb.enhancedGoal.length).toBeGreaterThan(10);

    const planFb = await bootstrapGoalPlan(noAiRoom as never, dbFallback, {
      projectId: "proj_fb",
      goal: enhFb.enhancedGoal,
    });
    expect(planFb.usedAi).toBe(false);
    expect(planFb.createdMilestones).toBeGreaterThanOrEqual(1);
    expect(planFb.createdTasks).toBeGreaterThanOrEqual(1);
    expect(planFb.createdSubtasks).toBeGreaterThanOrEqual(1);
  });

  it("words a goal anew when he asks for it, however clear it is", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_alpha", name: "Alpha" }]);
    const enhancedGoal = "Objective: a shop for honey.";
    const complete = vi.fn(async (_: { prompt: string }) => ({ alreadyClear: true, enhancedGoal, highlights: [] }));
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };
    const input = { projectId: "proj_alpha", rawGoal: "A shop for honey" };
    expect(await enhanceGoalWithAi(room as never, db, input)).toMatchObject({ enhancedGoal, usedAi: true });
    expect(complete.mock.calls[0]![0].prompt).not.toContain("alreadyClear");
  });

  it("hq_replan_project_scope dynamically updates backlog while protecting done and non-backlog tasks", async () => {
    const { harness } = await setupHost();
    const doneRes = (await byHand(harness).createTask({
      projectId: "proj_atlas",
      title: "Already finished task",
      ownerKind: "agent",
    })) as SnapshotRpcResult;
    const doneTask = doneRes.snapshot.tasks.find((t) => t.title === "Already finished task")!;
    await harness.behavior.callRpc("updateTask", { id: doneTask.id, stage: "doing" });
    await harness.behavior.callRpc("updateTask", { id: doneTask.id, stage: "review" });
    await harness.behavior.callRpc("submitEvidence", {
      taskId: doneTask.id,
      summary: "Verified complete before replan",
    });
    await byHand(harness).approveTask({ taskId: doneTask.id });

    const doingRes = (await byHand(harness).createTask({
      projectId: "proj_atlas",
      title: "Currently running task",
      ownerKind: "agent",
    })) as SnapshotRpcResult;
    const doingTask = doingRes.snapshot.tasks.find((t) => t.title === "Currently running task")!;
    await harness.behavior.callRpc("updateTask", { id: doingTask.id, stage: "doing" });

    const backlogRes = (await byHand(harness).createTask({
      projectId: "proj_atlas",
      title: "Old backlog task",
      ownerKind: "agent",
    })) as SnapshotRpcResult;
    const backlogTask = backlogRes.snapshot.tasks.find((t) => t.title === "Old backlog task")!;

    const gmCfg = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: { boardRole: "gm", version: 2 },
      }),
    );
    const replanTool = gmCfg.tools.find((t) => t.name === "hq_replan_project_scope");
    expect(replanTool).toBeTruthy();

    const toolRes = await replanTool!.execute(
      {
        projectId: "proj_atlas",
        reason: "New requirement added",
        addTasks: [
          {
            title: "New dynamic task",
            targetOutcome: "Delivered cleanly",
            subtasks: ["Sub A", "Sub B"],
          },
        ],
        updateTasks: [
          { taskId: doneTask.id, title: "Should be rejected" },
          { taskId: backlogTask.id, title: "Updated backlog task" },
        ],
        removeBacklogTaskIds: [doingTask.id],
      },
      { threadId: "thr_gm_1", thread: { pluginMetadata: { boardRole: "gm" } }, toolCallId: "tc_replan_1" } as never,
    );
    const rawText =
      typeof toolRes === "string"
        ? toolRes
        : ((toolRes.content.find((c) => c.type === "text") as { type: "text"; text: string } | undefined)
            ?.text ?? "");
    const result = JSON.parse(rawText) as {
      ok: boolean;
      addedTaskIds: string[];
      updatedTaskIds: string[];
      removedTaskIds: string[];
      rejectedIds: Array<{ id: string; reason: string }>;
    };

    expect(result.ok).toBe(true);
    expect(result.addedTaskIds.length).toBe(1);
    expect(result.updatedTaskIds).toEqual([backlogTask.id]);
    expect(result.removedTaskIds.length).toBe(0);
    expect(result.rejectedIds.some((r) => r.id === doneTask.id)).toBe(true);
    expect(result.rejectedIds.some((r) => r.id === doingTask.id)).toBe(true);

    const { snapshot: snap } = (await harness.behavior.callRpc(
      "getBoardSnapshot",
      null,
    )) as SnapshotRpcResult;
    expect(snap.tasks.find((t) => t.id === doneTask.id)?.title).toBe("Already finished task");
    expect(snap.tasks.find((t) => t.id === backlogTask.id)?.title).toBe("Updated backlog task");
    expect(snap.tasks.some((t) => t.title === "New dynamic task")).toBe(true);
    expect(snap.subtasks.filter((s) => s.taskId === result.addedTaskIds[0]).length).toBe(2);
  });

  it("changes nothing in a project whose folder he named for a new one, and tells its manager what he wrote", async () => {
    const told: string[] = [];
    const { dir, harness, projectStore, board, begin } = await setupHost({
      threads: {
        send: async ({ input }: { input: Array<{ text?: string }> }) => {
          told.push(input[0]?.text ?? "");
          return { ok: true };
        },
      },
    });
    const rpc = harness.behavior.callRpc;
    await rpc("updateProjectProfile", { projectId: "proj_atlas", ultimateGoal: "Ship the booking app" });
    const create = (folder: string, meanwhile?: () => void) => begin(folder, { name: "Nova", meanwhile });
    await expect(create(dir)).rejects.toThrow(/already belongs to the project "\u2068Atlas\u2069"/);
    expect(await create(`${dir}\nAdd a calendar`)).toEqual({ project: undefined, error: "" });

    // The same folder written differently, and a project that is out of sight.
    await rpc("setLocale", { locale: "ar" });
    await rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: true });
    const written = path.join(dir, "x", "..") + path.sep;
    await expect(create(written)).rejects.toThrow(/المشروع المخفي «\u2068Atlas\u2069»/);
    expect(await create(`${written}\nAdd a map`)).toEqual({ project: undefined, error: "" });
    expect(projectStore.get("proj_atlas")!.hidden).toBe(true);
    for (const words of ["Add a calendar", "Add a map"]) expect(told.filter((text) => text.includes(words))).toHaveLength(1);

    // One that the board does not know yet.
    const elsewhere = path.join(dir, "elsewhere");
    await mkdir(elsewhere);
    const addLate = () =>
      projectStore.set("proj_late", {
        ...projectStore.get("proj_atlas")!,
        id: "proj_late",
        name: "Late",
        hidden: false,
        sources: [{ id: "src_9", hostId: "host_1", type: "local_path", path: elsewhere, isDefault: true }],
      });
    // It may also come while he can still take his own back.
    expect((await create(elsewhere, addLate)).error).toMatch(/مشروعاً موجوداً: «\u2068Late\u2069»/);
    await expect(create(elsewhere)).rejects.toThrow(/مشروعاً موجوداً: «\u2068Late\u2069»/);

    const { projects, activity } = await board();
    expect(projects.find((p) => p.projectId === "proj_atlas")).toMatchObject({
      name: "Atlas",
      ultimateGoal: "Ship the booking app",
      autonomyMode: "supervised",
      hidden: true,
    });
    expect(activity.some((a) => a.kind === "project_created")).toBe(false);
  });

  it("says in the owner's words why a new project was not created", async () => {
    const { dir, harness, board, begin } = await setupHost();
    const rpc = harness.behavior.callRpc;
    const said = (change: Promise<unknown>) => change.then(() => "", (err: Error) => err.message);
    /** At the press, or in the line over his page when it was carried out. */
    const create = (text: string, more = {}) =>
      begin(text, more).then(({ error }) => error, (err: Error) => err.message);
    const fails = (method: string) =>
      harness.sdk.stub(method, async () => {
        throw new Error("HTTP 500: Internal error");
      });
    await rpc("setLocale", { locale: "ar" });
    expect(await create("متجر عسل", { parentFolder: "nova" })).toMatch(/^اختر مجلداً خاصاً بالمشروع واكتب مساره كاملاً/);
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "", "utf8");
    expect(await create(file)).toMatch(/^هذا ملف/);
    expect(await create(path.join(file, "nova"))).toMatch(/^لا يوجد مجلد بهذا المسار/);
    // A file that comes in the way after the press.
    const late = path.join(dir, "late");
    expect(
      await create(`${path.join(late, "nova")}\nمتجر عسل`, { meanwhile: () => writeFileSync(late, "") }),
    ).toMatch(/^تعذّر إنشاء المجلد\. انظر إلى مساره/);
    const nova = `${path.join(dir, "nova")}\nمتجر عسل`;
    fails("hosts.pickFolder");
    expect(await said(rpc("pickProjectFolder", { hostId: "host_1" }))).toMatch(/^تعذّر فتح نافذة اختيار المجلد/);
    fails("projects.create");
    expect(await create(nova)).toMatch(/^لم ينشئ Cloudroom المشروع/);
    // The SDK stops waiting after 75 seconds; the request itself may still go through.
    const staysOpen = (method: string) =>
      harness.sdk.stub(method, async () => {
        throw Object.assign(new Error("Cloudroom request timed out after 75 seconds."), {
          name: "RoomRequestTimeoutError",
        });
      });
    staysOpen("projects.create");
    expect(await create(nova)).toMatch(/^لم يرد Cloudroom بعد، وقد يُكمل الطلب وحده/);
    staysOpen("hosts.pickFolder");
    expect(await said(rpc("pickProjectFolder", { hostId: "host_1" }))).toMatch(/^ظلت نافذة اختيار المجلد مفتوحة/);
    fails("projects.list");
    expect(await create(nova)).toMatch(/^لم ينشئ Cloudroom المشروع/);
    expect((await board()).activity.some((a) => a.kind === "project_created")).toBe(false);
  });

  it("says that no computer is connected instead of asking one that is switched off", async () => {
    const { harness, projectStore, updatedProjDir } = await setupHost();
    const rpc = harness.behavior.callRpc;
    const hosts = (...status: string[]) =>
      harness.sdk.stub("hosts.list", async () => status.map((s, i) => ({ id: `host_${i + 1}`, name: "PC", status: s, platform: "win32" })) as never);
    const addFolder = () => rpc("manageCloudroomProject", { projectId: "proj_atlas", directoryPath: updatedProjDir });
    projectStore.get("proj_atlas")!.sources = [];
    hosts("disconnected");
    for (const [locale, said] of [["ar", "لا يوجد كمبيوتر متصل بـ Cloudroom."], ["en", "No computer is connected to Cloudroom."]]) {
      await rpc("setLocale", { locale });
      await expect(rpc("pickProjectFolder", {})).rejects.toThrow(said);
      await expect(addFolder()).rejects.toThrow(said);
    }
    expect(harness.sdk.callsTo("hosts.pickFolder")).toEqual([]);
    expect(harness.sdk.callsTo("projects.sources.add")).toEqual([]);

    hosts("disconnected", "connected");
    expect(await rpc("pickProjectFolder", {})).toEqual({ path: updatedProjDir, hostId: "host_2" });
    await addFolder();
    expect(harness.sdk.callsTo("projects.sources.add")).toMatchObject([[{ hostId: "host_2", path: updatedProjDir }]]);
  });

  it("sends Cloudroom only what the owner changed, and says in his words what it refuses", async () => {
    const { bb, dir, updatedProjDir, harness, projectStore, board } = await setupHost();
    const logged = vi.spyOn(bb.log, "warn");
    const rpc = harness.behavior.callRpc;
    const edit = (change: Record<string, unknown>) =>
      rpc("manageCloudroomProject", { projectId: "proj_atlas", ...change });
    const address = "https://git.example.org/team/atlas.git";
    projectStore.get("proj_atlas")!.gitRemoteUrl = address;
    await rpc("syncCloudroomProjects", null);
    await rpc("setLocale", { locale: "ar" });

    // The dialog sends every field. Cloudroom would refuse this address although it is its own.
    await edit({ name: "Atlas 2", gitRemoteUrl: address, directoryPath: dir });
    expect(harness.sdk.callsTo("projects.update").at(-1)).toEqual([
      { projectId: "proj_atlas", name: "Atlas 2" },
    ]);
    expect(harness.sdk.callsTo("projects.sources.update")).toEqual([]);

    const refuse = (method: string, status: number) =>
      harness.sdk.stub(method, async () => {
        throw Object.assign(new Error(`HTTP ${status}: refused https://owner:pass-7531@github.com/acme/other`), {
          status,
          code: "invalid_request",
        });
      });
    const said = (change: Promise<unknown>) => change.then(() => "", (err: Error) => err.message);
    refuse("projects.update", 409);
    expect(await said(edit({ gitRemoteUrl: "https://github.com/acme/other.git" }))).toMatch(/عنوان Git آخر/);
    refuse("projects.update", 400);
    expect(await said(edit({ gitRemoteUrl: "https://git.example.org/other.git" }))).toMatch(/GitHub وGitLab.com فقط/);
    refuse("projects.update", 500);
    expect(await said(edit({ name: "Atlas 3" }))).toMatch(/^لم يحفظ Cloudroom التغيير/);
    // It cannot be cleared there, so it would come back by itself.
    expect(await said(edit({ gitRemoteUrl: null }))).toMatch(/يحتفظ Cloudroom بعنوان Git/);
    expect(await said(edit({ gitRemoteUrl: "--upload-pack=x" }))).toMatch(/^اكتب عنوان Git/);
    expect(await said(edit({ directoryPath: path.parse(dir).root }))).toMatch(/^اختر مجلداً خاصاً بالمشروع/);
    refuse("projects.sources.update", 409);
    expect(await said(edit({ directoryPath: updatedProjDir }))).toMatch(/^يعمل وكيل في مجلد هذا المشروع/);
    refuse("projects.delete", 500);
    const remove = (confirmName: string) =>
      said(rpc("deleteCloudroomProject", { projectId: "proj_atlas", confirmName }));
    expect(await remove("Atlas 2")).toMatch(/^لم يحذف Cloudroom المشروع/);
    expect(await remove("Atlas")).toMatch(/^الاسم لا يطابق/);
    // The log keeps what Cloudroom answered, without the password of an address.
    expect(logged.mock.calls.join()).toContain("HTTP 409: refused");
    expect(logged.mock.calls.join()).not.toContain("pass-7531");

    expect((await board()).projects.find((p) => p.projectId === "proj_atlas")).toMatchObject({
      name: "Atlas 2",
      gitRemoteUrl: address,
      sourcePath: dir,
    });
  });

  it("manages projects end-to-end (create, pickFolder, rename, change dir, hide/restore, exact-name delete)", async () => {
    const { createdProjDir, updatedProjDir, harness, projectStore, begin } = await setupHost();

    const picked = (await harness.behavior.callRpc("pickProjectFolder", {
      hostId: "host_1",
    })) as { path: string | null; hostId: string };
    expect(picked.path).toBe(updatedProjDir);

    const { project } = await begin(`${createdProjDir}\nLaunch Nova platform`, { name: "Nova" });
    const created = project!;
    expect(existsSync(createdProjDir)).toBe(true);
    expect(created).toMatchObject({
      name: "Nova",
      sourcePath: createdProjDir,
      ultimateGoal: "Launch Nova platform",
    });

    // Rename & update directory
    const renamed = (await harness.behavior.callRpc("manageCloudroomProject", {
      projectId: created.projectId,
      name: "Nova Pro",
      directoryPath: updatedProjDir,
      gitRemoteUrl: "https://example.com/org/nova.git",
    })) as SnapshotRpcResult;
    const updatedProj = renamed.snapshot.projects.find((p) => p.projectId === created.projectId)!;
    expect(updatedProj.name).toBe("Nova Pro");
    expect(updatedProj.sourcePath).toBe(updatedProjDir);
    expect(updatedProj.gitRemoteUrl).toBe("https://example.com/org/nova.git");

    // Hide & list hidden & restore
    const hiddenSnap = (await harness.behavior.callRpc("manageCloudroomProject", {
      projectId: created.projectId,
      hidden: true,
    })) as SnapshotRpcResult;
    expect(
      hiddenSnap.snapshot.projects.find((p) => p.projectId === created.projectId)?.hidden,
    ).toBe(true);

    const hiddenList = (await harness.behavior.callRpc("listHiddenCloudroomProjects", null)) as {
      projects: Array<{ id: string; name: string; sourcePath: string | null }>;
    };
    expect(hiddenList.projects.some((p) => p.id === created.projectId)).toBe(true);

    const restored = (await harness.behavior.callRpc("manageCloudroomProject", {
      projectId: created.projectId,
      hidden: false,
    })) as SnapshotRpcResult;
    expect(
      restored.snapshot.projects.find((p) => p.projectId === created.projectId)?.hidden,
    ).toBe(false);

    // Delete guard rejects mismatch
    await expect(
      harness.behavior.callRpc("deleteCloudroomProject", {
        projectId: created.projectId,
        confirmName: "Wrong Name",
      }),
    ).rejects.toThrow();
    expect(projectStore.has(created.projectId)).toBe(true);

    // Delete succeeds on exact match
    const deleted = (await harness.behavior.callRpc("deleteCloudroomProject", {
      projectId: created.projectId,
      confirmName: "Nova Pro",
    })) as { ok: boolean; snapshot: BoardSnapshot };
    expect(deleted.ok).toBe(true);
    expect(projectStore.has(created.projectId)).toBe(false);
    expect(deleted.snapshot.projects.some((p) => p.projectId === created.projectId)).toBe(false);
  });

  it("the last activity of a project is real work, however old it is, and never a settings save", async () => {
    const { harness, rpc, board, create } = await setupPlanning();
    const { projectId: nova } = await create();
    const { projectId: orion } = await create();
    const made = Date.now();
    await vi.waitUntil(() => Date.now() > made, { interval: 1 });
    await byHand(harness).createTask({ projectId: nova, title: "Ship it", ownerKind: "human" });
    // The board carries only the newest 80 entries; Orion's only one is older than that.
    for (let i = 0; i < 90; i += 1) {
      await rpc("updateProjectProfile", { projectId: nova, autoAdvancePipeline: true });
    }

    const activity = async () =>
      Object.fromEntries((await board()).projects.map((p) => [p.projectId, p.lastActivityAt]));
    const before = await activity();
    expect(before[orion]).toBeGreaterThan(0);
    expect(before[nova]).toBeGreaterThan(before[orion]!);
    // Nobody has worked on Atlas yet, so there is no time to show.
    expect(before.proj_atlas).toBeUndefined();

    await rpc("applyProjectGmToAll", { gmMode: "auto" });
    for (const projectId of ["proj_atlas", orion]) {
      await rpc("updateProjectProfile", { projectId, autoAdvancePipeline: true });
      await rpc("setProjectAutonomy", { projectId, autonomyMode: "autopilot_gated" });
      await letCount(harness);
      await rpc("updateProjectCapabilityPolicy", { projectId, policy: { defaultPermissionMode: "full" } });
      await letCount(harness);
      await rpc("applySeatPoolToAll", { scope: "project", projectId, modelMode: "auto", modelPool: [] });
      await rpc("upsertProjectSeatOverride", { projectId, seatId: "seat_builder", modelMode: "auto" });
      await rpc("resetProjectSeatOverrides", { projectId });
      await rpc("copyProjectModels", { fromProjectId: nova, toProjectId: projectId });
      await rpc("pauseOrResumeProject", { projectId, paused: true });
      await rpc("pauseOrResumeProject", { projectId, paused: false });
      await rpc("updateProjectPinOrder", { projectId, pinned: true });
      await rpc("updateProjectPinOrder", { projectId, pinned: false });
    }
    expect(await activity()).toEqual(before);
  });

  /** A team that plans when it is told to: planning waits until `answerAi` is called. */
  async function setupPlanning() {
    const intakes: string[] = [];
    let answerAi = () => {};
    const aiAnswered = new Promise<void>((resolve) => {
      answerAi = resolve;
    });
    const env = await setupHost({
      aiComplete: async () => {
        await aiAnswered;
        throw new Error("rate limited");
      },
      threads: {
        send: async ({ input }: { input: Array<{ text?: string }> }) => {
          const text = input[0]?.text ?? "";
          if (text.startsWith("[AUTOPILOT]")) intakes.push(text);
          return { ok: true };
        },
      },
    });
    const rpc = env.harness.behavior.callRpc;
    const board = async () => ((await rpc("getBoardSnapshot", null)) as SnapshotRpcResult).snapshot;
    const plan = async (projectId: string) => {
      const snap = await board();
      return {
        intakeStatus: snap.projects.find((p) => p.projectId === projectId)?.intakeStatus,
        tasks: snap.tasks.filter((t) => t.projectId === projectId).length,
      };
    };
    let seq = 0;
    const create = async (input: Record<string, unknown> = {}) => {
      seq += 1;
      return (await byHand(env.harness).createProject({
        name: `Nova ${seq}`,
        path: path.join(env.dir, `nova-${seq}`),
        createDirectoryIfMissing: true,
        ...input,
      })) as SnapshotRpcResult & { projectId: string; planningStarted: boolean };
    };
    return { ...env, rpc, board, plan, create, intakes, answerAi };
  }

  it("plans a new project with a goal and an autonomous mode by itself, exactly once", async () => {
    const { harness, dir, rpc, board, plan, begin, create, intakes, answerAi } = await setupPlanning();
    const nova = (await begin(`${path.join(dir, "nova")}\nLaunch Nova`)).project!;
    expect(nova).toMatchObject({ ultimateGoal: "Launch Nova", autonomyMode: "full_autonomous" });
    // The board shows the work that is already going on instead of a start button.
    expect((await plan(nova.projectId)).intakeStatus).toBe("studying");

    // Planning takes minutes. Neither the watchdog nor an impatient click makes a second plan.
    await harness.behavior.runSchedule("executive-center-watchdog");
    const click = rpc("startGoalAutopilot", { projectId: nova.projectId });
    answerAi();
    await click;
    expect(intakes).toHaveLength(1);
    const planned = await plan(nova.projectId);
    expect(planned.tasks).toBeGreaterThan(0);

    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(intakes).toHaveLength(1);
    expect((await plan(nova.projectId)).tasks).toBe(planned.tasks);

    // Nothing to plan from: he is asked what it is for.
    await mkdir(path.join(dir, "mystery"));
    const mystery = (await begin(path.join(dir, "mystery"))).project!;
    await soon(async () =>
      expect((await board()).decisions.map((d) => d.projectId)).toContain(mystery.projectId),
    );
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(await plan(mystery.projectId)).toEqual({ intakeStatus: "awaiting_answers", tasks: 0 });
    expect(intakes).toHaveLength(1);
    // His «start» for a new project is his yes to its plan, also where he is asked before every task.
    const asksFirst = await create({ ultimateGoal: "Launch", autonomyMode: "supervised" });
    expect(asksFirst.planningStarted).toBe(true);
    await soon(() => expect(intakes).toHaveLength(2));
    expect((await plan(asksFirst.projectId)).tasks).toBeGreaterThan(0);
  });

  it("asks no more for a goal that he has written in the settings, and plans it", async () => {
    const { harness, dir, rpc, board, plan, begin, intakes, answerAi } = await setupPlanning();
    answerAi();
    await mkdir(path.join(dir, "mystery"));
    const { projectId } = (await begin(path.join(dir, "mystery"))).project!;
    const asked = async () => (await board()).decisions.filter((d) => d.status === "open").map((d) => d.projectId);
    await soon(async () => expect(await asked()).toEqual([projectId]));
    await rpc("updateProjectProfile", { projectId, ultimateGoal: "Make it a quiz" });
    expect(await asked()).toEqual([]);
    await harness.behavior.runSchedule("executive-center-watchdog");
    await soon(() => expect(intakes).toHaveLength(1));
    expect(intakes[0]).toContain("Make it a quiz");
    expect((await plan(projectId)).tasks).toBeGreaterThan(0);
  });

  it("plans a self-driving project that got its goal later, and no other", async () => {
    const { harness, rpc, plan, create, intakes, answerAi } = await setupPlanning();
    answerAi();
    const later = async (goal: string, autonomyMode: string, paused = false) => {
      const { projectId } = await create();
      await rpc("setProjectAutonomy", { projectId, autonomyMode });
      await letCount(harness);
      if (paused) await rpc("pauseOrResumeProject", { projectId, paused: true });
      if (goal) await rpc("updateProjectProfile", { projectId, ultimateGoal: goal });
      return projectId;
    };
    const selfDriving = await later("Launch Nova", "full_autonomous");
    const others = [
      await later("Launch Nova", "full_autonomous", true),
      await later("Launch Nova", "autopilot_gated"),
      await later("Launch Nova", "supervised"),
      await later("", "full_autonomous"),
    ];
    await harness.behavior.runSchedule("executive-center-watchdog");
    await soon(() => expect(intakes).toHaveLength(1));
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(intakes).toHaveLength(1);
    expect(intakes[0]).toContain(selfDriving);
    expect((await plan(selfDriving)).tasks).toBeGreaterThan(0);
    for (const id of others) expect(await plan(id)).toEqual({ intakeStatus: "idle", tasks: 0 });
  });

  it("lets the work of a stopped project go on with the goal he saves for it", async () => {
    const { harness, rpc, board, plan, create, intakes, answerAi } = await setupPlanning();
    answerAi();
    const isPaused = async (id: string) => (await board()).projects.find((p) => p.projectId === id)!.pausedByOwner;
    /** «Save and plan» of the page: two requests for one press. */
    const saveAndPlan = async (projectId: string, meanwhile?: () => Promise<unknown>) => {
      await rpc("updateProjectProfile", { projectId, ultimateGoal: "Launch Nova" });
      await meanwhile?.();
      return rpc("startGoalAutopilot", { projectId });
    };
    const stopped = async () => {
      const { projectId } = await create();
      await rpc("setProjectAutonomy", { projectId, autonomyMode: "full_autonomous" });
      await letCount(harness);
      await rpc("pauseOrResumeProject", { projectId, paused: true });
      return projectId;
    };
    const [wanted, saved, late] = [await stopped(), await stopped(), await stopped()];
    await saveAndPlan(wanted);
    expect([await isPaused(wanted), intakes.length]).toEqual([false, 1]);
    expect((await plan(wanted)).tasks).toBeGreaterThan(0);

    // Saving alone starts nothing.
    await rpc("updateProjectProfile", { projectId: saved, ultimateGoal: "Launch Nova" });
    expect(await isPaused(saved)).toBe(true);

    const stopAll = () => rpc("pauseOrResumeProject", { projectId: null, paused: true });
    await expect(saveAndPlan(late, stopAll)).rejects.toThrow(/project is stopped/);
    expect([await isPaused(late), await isPaused(wanted), intakes.length]).toEqual([true, true, 1]);
    expect((await plan(late)).tasks).toBe(0);

    // His next press asks for work again.
    await saveAndPlan(late);
    expect([await isPaused(late), await isPaused(wanted), intakes.length]).toEqual([false, true, 2]);
  });

  it("keeps to the limit of the day when he saves a goal, and plans as soon as work goes on", async () => {
    const { bb, harness, rpc, board, plan, create, intakes, answerAi } = await setupPlanning();
    answerAi();
    const db = new ExecutiveCenterDb(bb.storage.database() as never);
    const { projectId } = await create({ ultimateGoal: "Launch Nova", autonomyMode: "autopilot_gated" });
    await soon(() => expect(intakes).toHaveLength(1));
    await rpc("updateProjectBudgetPolicy", { projectId, budgetPolicy: { dailyTokenLimit: 1000, hardPauseOnCap: true } });
    await recordThreadUsageAndCheckBudget(bb, db, { projectId, threadId: "thr_gm_1", totalTokens: 1200, inputTokens: 1200 });
    const now = async () => (await board()).projects.find((p) => p.projectId === projectId)!;
    expect(await now()).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });

    await rpc("updateProjectProfile", { projectId, ultimateGoal: "Launch Nova with a shop" });
    const saved = (await rpc("startGoalAutopilot", { projectId })) as SnapshotRpcResult & { status: string };
    expect(saved.status).toBe("waits");
    await harness.behavior.runSchedule("executive-center-watchdog");
    // The goal is kept, and neither the pause nor the limit gives way to it.
    expect(await now()).toMatchObject({ pausedByOwner: true, pauseReason: "budget", ultimateGoal: "Launch Nova with a shop" });
    expect((await now()).budgetPolicy?.resumedOn).toBeUndefined();
    expect(intakes).toHaveLength(1);

    // He says himself that it goes on today, and the page learns that the limit is lifted.
    await rpc("pauseOrResumeProject", { projectId, paused: false });
    expect((await now()).budgetPolicy?.resumedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await harness.behavior.runSchedule("executive-center-watchdog");
    await soon(() => expect(intakes).toHaveLength(2));
    expect(intakes[1]).toContain("Launch Nova with a shop");
    await soon(async () => expect((await plan(projectId)).intakeStatus).not.toBe("idle"));
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(intakes).toHaveLength(2);
  });

  it("stops nothing for a project that is not named or not known", async () => {
    const { rpc, board } = await setupHost().then((env) => ({
      rpc: env.harness.behavior.callRpc,
      board: async () => ((await env.harness.behavior.callRpc("getBoardSnapshot", null)) as SnapshotRpcResult).snapshot,
    }));
    for (const projectId of ["", "proj_unknown"]) {
      await expect(rpc("pauseOrResumeProject", { projectId, paused: true })).rejects.toThrow();
    }
    expect((await board()).projects.filter((p) => p.pausedByOwner)).toEqual([]);
  });

  it("lets an owner who deletes or pauses a project during its planning win", async () => {
    const { harness, dir, rpc, board, plan, begin, intakes, answerAi } = await setupPlanning();
    const gone = (await begin(`${path.join(dir, "nova")}\nLaunch Nova`)).project!;
    const paused = (await begin(`${path.join(dir, "vega")}\nLaunch Vega`)).project!;
    const clicks = [gone, paused].map(({ projectId }) => rpc("startGoalAutopilot", { projectId }));
    await rpc("deleteCloudroomProject", { projectId: gone.projectId, confirmName: gone.name });
    await rpc("pauseOrResumeProject", { projectId: paused.projectId, paused: true });
    answerAi();
    for (const click of clicks) await expect(click).rejects.toThrow(/paused, hidden or deleted/);

    const snap = await board();
    expect(snap.projects.some((p) => p.projectId === gone.projectId)).toBe(false);
    expect(snap.tasks.some((t) => t.projectId === gone.projectId)).toBe(false);
    expect(await plan(paused.projectId)).toEqual({ intakeStatus: "idle", tasks: 0 });
    expect(intakes).toEqual([]);

    // Resumed, it gets the plan it was promised, but a plan that failed is not tried every minute.
    await rpc("pauseOrResumeProject", { projectId: paused.projectId, paused: false });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(intakes).toEqual([]);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    await harness.behavior.runSchedule("executive-center-watchdog");
    vi.restoreAllMocks();
    await soon(() => expect(intakes).toHaveLength(1));
    expect((await plan(paused.projectId)).tasks).toBeGreaterThan(0);
  });

  it.each(["autopilot_gated", "supervised"] as const)("finishes a plan that a restart of the plugin cut off (%s)", async (autonomyMode) => {
    const file = new Database(":memory:");
    const intakes: string[] = [];
    const startPlugin = async (complete: () => Promise<unknown>) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "executive-center",
        sdk: {
          projects: { list: async () => [{ id: "proj_nova", name: "Nova", kind: "standard" }] },
          threads: {
            spawn: async () => makeThreadResponse({ id: "thr_gm", projectId: "proj_nova" }),
            send: async ({ input }: { input: Array<{ text?: string }> }) => {
              if (input[0]?.text?.startsWith("[AUTOPILOT]")) intakes.push(input[0].text);
              return { ok: true };
            },
          },
        } as never,
      });
      Object.assign(bb, { experimental_aiServices: { complete } });
      disposers.push(() => harness.lifecycle.dispose());
      return { room: bb, db: new ExecutiveCenterDb(file) };
    };
    const before = await startPlugin(() => new Promise(() => undefined));
    before.db.syncProjects([{ id: "proj_nova", name: "Nova" }]);
    before.db.updateProjectProfile({
      projectId: "proj_nova",
      ultimateGoal: "Launch Nova",
      autonomyMode,
    });
    void startGoalAutopilot(before.room, before.db, "proj_nova").catch(() => undefined);

    const after = await startPlugin(async () => {
      throw new Error("rate limited");
    });
    expect(after.db.getSnapshot().tasks).toEqual([]);
    await runWatchdogSweep(after.room, after.db);
    await soon(() => expect(intakes).toHaveLength(1));
    expect(after.db.getSnapshot().tasks.length).toBeGreaterThan(0);
  });

  it("reads the goal of an added folder although the plugin was restarted while it did", async () => {
    let isRead = false;
    const { dir, harness, begin } = await setupHost({
      aiComplete: () => {
        isRead = true;
        return new Promise(() => undefined);
      },
    });
    const folder = path.join(dir, "honey");
    await mkdir(folder);
    await writeFile(path.join(folder, "README.md"), "# Honey shop");
    const { projectId } = (await begin(folder)).project!;
    await soon(() => expect(isRead).toBe(true));

    const { bb, harness: after } = await harness.lifecycle.reload(plugin);
    disposers.push(() => after.lifecycle.dispose());
    const goal = "A shop for honey. Still missing: payment.";
    const complete = vi.fn(async ({ prompt }: { prompt: string }) => {
      if (!prompt.includes("takes over this project")) throw new Error("rate limited");
      return { known: true, goal };
    });
    Object.assign(bb, { experimental_aiServices: { complete } });
    const { snapshot } = (await after.behavior.callRpc("getBoardSnapshot", null)) as SnapshotRpcResult;
    expect(snapshot.projects.find((p) => p.projectId === projectId)?.ultimateGoal).toBe("");
    await after.behavior.runSchedule("executive-center-watchdog");
    await soon(async () => {
      const { snapshot: now } = (await after.behavior.callRpc("getBoardSnapshot", null)) as SnapshotRpcResult;
      expect(now.projects.find((p) => p.projectId === projectId)?.ultimateGoal).toBe(goal);
    });
  });

  it("ends a copy from GitHub together with the plugin, so that the next start never copies beside it", async () => {
    const { dir, harness, projectStore } = await setupHost();
    vi.spyOn(importCommands, "run").mockImplementation(async (_file, args, opts) => {
      if (args[0] === "--version") return { stdout: "2", stderr: "" };
      if (args[1] === "user") return { stdout: '{"login":"acme"}', stderr: "" };
      await mkdir(args[3]!, { recursive: true });
      return new Promise((_, reject) => opts!.signal!.addEventListener("abort", () => reject(new Error("called off"))));
    });
    const work = path.join(dir, "work");
    await mkdir(work);
    const copying = harness.behavior
      .callRpc("importGithubProjects", { parentDirectory: work, repos: [{ fullName: "acme/honey" }] })
      .catch(() => undefined);
    await soon(async () => expect(await readdir(work)).toHaveLength(1));
    const projects = projectStore.size;
    await harness.lifecycle.dispose();
    await copying;
    expect(await readdir(work)).toEqual([]);
    expect(projectStore.size).toBe(projects);
  });

  /** Atlas with one finished task: its manager proposed to complete it, and the owner accepted. */
  async function setupCompletedProject() {
    const workers: string[] = [];
    const messages: string[] = [];
    let chats = 0;
    const env = await setupHost({
      threads: {
        spawn: async (args: { projectId: string; pluginMetadata?: { boardRole?: string } }) => {
          const id = `thr_${++chats}`;
          if (args.pluginMetadata?.boardRole === "worker") workers.push(id);
          return makeThreadResponse({ id, projectId: args.projectId, status: "active" } as never);
        },
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({ id: threadId, projectId: "proj_atlas", status: "active" } as never),
        send: async ({ input }: { input: Array<{ text?: string }> }) => {
          messages.push(input[0]?.text ?? "");
          return { ok: true };
        },
      },
    });
    const rpc = env.harness.behavior.callRpc;
    const managerTool = async (name: string, params: Record<string, unknown>) => {
      const thread = { pluginMetadata: { boardRole: "gm", version: 2 } };
      const config = await env.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext(thread),
      );
      return config.tools
        .find((tool) => tool.name === name)!
        .execute(params as never, { threadId: "thr_gm", thread, toolCallId: "call_1" } as never);
    };
    const atlas = async () =>
      (await env.board()).projects.find((p) => p.projectId === "proj_atlas")!;
    const addTask = (title: string, projectId = "proj_atlas") =>
      byHand(env.harness).createTask({ projectId, title, ownerKind: "agent", useSwarm: false });

    await addTask("First release");
    const finishedId = (await env.board()).tasks[0]!.id;
    await rpc("updateTask", { id: finishedId, stage: "done" });
    await rpc("updateProjectProfile", {
      projectId: "proj_atlas",
      ultimateGoal: "Ship the booking app",
    });
    await rpc("setProjectAutonomy", {
      projectId: "proj_atlas",
      autonomyMode: "full_autonomous",
    });
    await letCount(env.harness);
    await managerTool("hq_set_project_goal", { projectId: "proj_atlas", status: "completed" });
    const question = (await env.board()).decisions.find((d) => d.status === "open")!;
    await byHand(env.harness).submitDecisionAnswers({
      answers: [{ id: question.id, selectedChoices: [question.choices[0]!], manualAnswer: null }],
    });
    expect((await atlas()).status).toBe("completed");
    expect(workers).toEqual([]);
    return { ...env, rpc, managerTool, atlas, addTask, finishedId, workers, messages };
  }
  type CompletedProject = Awaited<ReturnType<typeof setupCompletedProject>>;

  it.each([
    ["the owner adds a task", ({ addTask }) => addTask("Second release")],
    [
      "a manager adds a task",
      ({ managerTool }) =>
        managerTool("hq_create_task", { projectId: "proj_atlas", title: "Second release" }),
    ],
    [
      "the owner takes a finished task up again",
      ({ rpc, finishedId }) => rpc("updateTask", { id: finishedId, stage: "backlog" }),
    ],
    [
      "a project with open work is merged into it",
      async ({ harness, rpc, projectStore, addTask }) => {
        projectStore.set("proj_nova", {
          ...projectStore.get("proj_atlas")!,
          id: "proj_nova",
          name: "Nova",
          sources: [],
        });
        await rpc("syncCloudroomProjects", null);
        await addTask("Second release", "proj_nova");
        await rpc("mergeCloudroomProjects", {
          sourceProjectIds: ["proj_nova"],
          targetProjectId: "proj_atlas",
          mergeGoals: false,
        });
        await harness.behavior.runSchedule("executive-center-watchdog");
      },
    ],
  ] as Array<[string, (env: CompletedProject) => Promise<unknown>]>)(
    "works on a completed project again when %s",
    async (_label, addWork) => {
      const env = await setupCompletedProject();
      await addWork(env);
      expect((await env.atlas()).status).toBe("active");
      await soon(() => expect(env.workers).toHaveLength(1));
      expect((await env.board()).activity).toContainEqual(
        expect.objectContaining({
          projectId: "proj_atlas",
          kind: "project_started_again",
          summary: '"Atlas" was completed and is active again.',
        }),
      );
    },
  );

  it("starts a completed project again when the owner says so, with one click", async () => {
    const { rpc, bb, atlas, addTask, workers, messages } = await setupCompletedProject();
    bb.storage
      .database()
      .prepare(
        "UPDATE project_profiles SET gm_thread_id = 'thr_gm', intake_status = 'running' WHERE project_id = 'proj_atlas'",
      )
      .run();

    // Resuming everything is about paused projects. This one is finished.
    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true });
    await rpc("pauseOrResumeProject", { projectId: null, paused: false });
    expect(await atlas()).toMatchObject({ status: "completed", pausedByOwner: false });

    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true });
    messages.length = 0;
    await rpc("updateProjectProfile", { projectId: "proj_atlas", status: "active" });
    expect(await atlas()).toMatchObject({ status: "active", pausedByOwner: false });
    // All its tasks are done, so its manager has to look for what is missing.
    await soon(() =>
      expect(messages.join("\n")).toContain("The owner started this completed project again."),
    );
    await addTask("Second release");
    expect(workers).toHaveLength(1);
  });

  it("starts a completed project again for a new goal, but a pause of the owner stays", async () => {
    const { rpc, managerTool, atlas, addTask, workers } = await setupCompletedProject();
    await rpc("updateProjectProfile", { projectId: "proj_atlas", ultimateGoal: "Ship the booking app" });
    expect((await atlas()).status).toBe("completed");

    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true });
    await rpc("updateProjectProfile", { projectId: "proj_atlas", ultimateGoal: "Add payments" });
    expect(await atlas()).toMatchObject({ status: "active", pausedByOwner: true });
    await addTask("Second release");
    expect(workers).toEqual([]);
    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await soon(() => expect(workers).toHaveLength(1));

    // A manager neither changes the owner's goal nor closes the project. The owner does it himself.
    const refused = await managerTool("hq_set_project_goal", {
      projectId: "proj_atlas",
      ultimateGoal: "Payments are live",
      status: "completed",
    });
    expect(JSON.stringify(refused)).toContain("GOAL_IS_THE_OWNERS");
    expect(await atlas()).toMatchObject({ status: "active", ultimateGoal: "Add payments" });
    await rpc("updateProjectProfile", { projectId: "proj_atlas", status: "completed" });
    expect((await atlas()).status).toBe("completed");
    // "Re-study" plans the same goal again.
    await rpc("startGoalAutopilot", {
      projectId: "proj_atlas",
      autoEnhance: false,
      autoBreakdown: false,
    });
    expect((await atlas()).status).toBe("active");
  });

  it("lets the owner resume a project that its manager paused", async () => {
    const { harness, rpc, managerTool, atlas, addTask, workers } = await setupCompletedProject();
    await rpc("setProjectAutonomy", { projectId: "proj_atlas", autonomyMode: "supervised" });
    await managerTool("hq_set_project_goal", { projectId: "proj_atlas", status: "paused" });
    await rpc("setProjectAutonomy", { projectId: "proj_atlas", autonomyMode: "autopilot_gated" });
    await letCount(harness);
    await addTask("Second release");
    expect(await atlas()).toMatchObject({ status: "paused", pausedByOwner: false });
    expect(workers).toEqual([]);

    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    expect((await atlas()).status).toBe("active");
    await soon(() => expect(workers).toHaveLength(1));
  });

  /** Worker chats that run until they are stopped; Cloudroom then reports them as idle. */
  async function setupRunningAgents() {
    const spawned: string[] = [];
    const prompts: string[] = [];
    const stopped: string[] = [];
    const host: { emitIdle?: (threadId: string) => Promise<unknown> } = {};
    const env = await setupHost({
      threads: {
        spawn: async (args: { projectId: string; prompt?: string }) => {
          const id = `thr_w${spawned.length + 1}`;
          spawned.push(id);
          prompts.push(args.prompt ?? "");
          return makeThreadResponse({
            id,
            projectId: args.projectId,
            environmentId: `env_${id}`,
            status: "active",
          } as never);
        },
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            projectId: "proj_atlas",
            status: stopped.includes(threadId) ? "idle" : "active",
          } as never),
        stop: async ({ threadId }: { threadId: string }) => {
          stopped.push(threadId);
          await host.emitIdle?.(threadId);
          return { ok: true };
        },
      },
    });
    host.emitIdle = (threadId) =>
      env.harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: threadId }),
        lastAssistantText: "Stopped half way.",
      });
    const rpc = env.harness.behavior.callRpc;
    const { board } = env;
    const atlas = async () => (await board()).projects.find((p) => p.projectId === "proj_atlas")!;
    for (const title of ["Running task", "Queued task"]) {
      await byHand(env.harness).createTask({
        projectId: "proj_atlas",
        title,
        ownerKind: "agent",
        useSwarm: false,
      });
    }
    const running = (await board()).tasks.find((t) => t.title === "Running task")!;
    await rpc("dispatchTask", { taskId: running.id, stepIndex: 1 });
    await rpc("setProjectAutonomy", {
      projectId: "proj_atlas",
      autonomyMode: "full_autonomous",
      maxConcurrentSwarms: 1,
    });
    await letCount(env.harness);
    expect(spawned).toEqual(["thr_w1"]);
    expect((await board()).tasks.map((t) => [t.title, t.stage])).toEqual(
      expect.arrayContaining([
        ["Running task", "doing"],
        ["Queued task", "backlog"],
      ]),
    );
    const askOwnerForHelp = async () => {
      const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker" } });
      const config = await env.harness.behavior.resolveAgentConfiguration(ctx);
      await config.tools.find((tool) => tool.name === "hq_worker_request_help")!.execute(
        {
          taskId: running.id,
          prompt: "Sign in to the test store",
          choices: ["Done"],
          takeoverKind: "browser_auth",
        } as never,
        ctx as never,
      );
    };
    return {
      ...env,
      rpc,
      atlas,
      runningId: running.id,
      spawned,
      prompts,
      stopped,
      askOwnerForHelp,
    };
  }

  it("hiding a project stops its agents and pauses it, and the owner resumes it after showing it again", async () => {
    const { harness, bb, rpc, board, atlas, runningId, spawned, stopped } = await setupRunningAgents();

    const hidden = (await rpc("manageCloudroomProject", {
      projectId: "proj_atlas",
      hidden: true,
    })) as SnapshotRpcResult & { stoppedAgents?: number };
    expect(stopped).toEqual(["thr_w1"]);
    expect(hidden.stoppedAgents).toBe(1);
    expect(await atlas()).toMatchObject({ hidden: true, pausedByOwner: true, pauseReason: "hidden" });

    await harness.behavior.runSchedule("executive-center-watchdog");
    await harness.behavior.runSchedule("executive-center-watchdog");
    // "Resume all" means the projects the owner can see.
    await rpc("pauseOrResumeProject", { projectId: null, paused: false });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toEqual(["thr_w1"]);
    const snap = await board();
    expect(snap.projects.find((p) => p.projectId === "proj_atlas")).toMatchObject({
      hidden: true,
      pausedByOwner: true,
    });
    // The stopped task waits in the queue at its own step, with its workspace and a note.
    const parked = snap.tasks.find((t) => t.id === runningId)!;
    expect(parked).toMatchObject({
      stage: "backlog",
      currentStepIndex: 1,
      activeThreadId: null,
      environmentId: "env_thr_w1",
    });
    const note = new ExecutiveCenterDb(bb.storage.database()).getTask(runningId)!.handoffPackets!.at(-1)!;
    expect(note.summary).toMatch(/was stopped before it finished/);
    // It is recorded as a hide with what was really stopped, not as an owner order about the work.
    const log = snap.activity.filter((a) => a.projectId === "proj_atlas");
    expect(log.find((a) => a.kind === "project_hidden")!.summary).toContain("1 agent");
    expect(log.some((a) => a.kind === "project_paused")).toBe(false);

    const shown = (await rpc("manageCloudroomProject", {
      projectId: "proj_atlas",
      hidden: false,
    })) as SnapshotRpcResult;
    expect(shown.snapshot.projects.find((p) => p.projectId === "proj_atlas")).toMatchObject({
      hidden: false,
      pausedByOwner: true,
      pauseReason: "hidden",
    });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toEqual(["thr_w1"]);

    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned.length).toBeGreaterThan(1);
    expect(await atlas()).toMatchObject({ pausedByOwner: false, pauseReason: "owner" });
  });

  it("takes a hidden project off the page at once, not only when its agents have stopped", async () => {
    const { rpc, harness, board } = await setupRunningAgents();
    // Changes are published with a delay. One from before the click must not count for it.
    await new Promise((resolve) => setTimeout(resolve, 800));
    const before = harness.realtimeSignals.length;
    let finishStop = () => {};
    harness.sdk.stub(
      "threads.stop",
      () =>
        new Promise((resolve) => {
          finishStop = () => resolve({ ok: true });
        }),
    );
    // The page hears that something changed and reads it then.
    const hiddenOnThePage = async () =>
      harness.realtimeSignals.slice(before).some((s) => s.channel === "state-changed") &&
      (await board()).projects.some((p) => p.projectId === "proj_atlas" && p.hidden);
    const hiding = rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: true });
    try {
      await vi.waitFor(async () => expect(await hiddenOnThePage()).toBe(true), { timeout: 5_000 });
      await vi.waitFor(() => expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1));
    } finally {
      finishStop();
    }
    expect(await hiding).toMatchObject({ stoppedAgents: 1 });
  });

  it.each([
    ["the owner works in the agent's session", "owner"],
    ["the agent waits for the owner", "agent"],
  ])("hiding a project while %s closes the card and keeps the guidance for the next worker", async (_label, by) => {
    const { harness, rpc, board, runningId, spawned, prompts, stopped, askOwnerForHelp } =
      await setupRunningAgents();
    if (by === "owner") {
      await rpc("takeOverTaskLive", { taskId: runningId });
    } else {
      await askOwnerForHelp();
    }
    await byHand(harness).requestTaskChanges({ taskId: runningId, feedback: "Use the staging account." });
    expect((await board()).takeoverSessions).toHaveLength(1);

    await rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: true });

    const snap = await board();
    expect(snap.takeoverSessions ?? []).toEqual([]);
    expect(snap.tasks.find((t) => t.id === runningId)).toMatchObject({
      stage: "backlog",
      activeThreadId: null,
      environmentId: "env_thr_w1",
    });
    expect(stopped).toContain("thr_w1");

    await rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: false });
    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await rpc("dispatchTask", { taskId: runningId });
    await soon(() => expect(spawned.length).toBeGreaterThan(1));
    const prompt = prompts.find((text, i) => i > 0 && text.includes("# Task: Running task"))!;
    expect(prompt).toContain("Use the staging account.");
    expect(prompt).toContain(by === "owner" ? "owner was working" : "Sign in to the test store");
  });

  it("deleting a project stops its agents and leaves no takeover card behind", async () => {
    const { rpc, board, stopped, askOwnerForHelp } = await setupRunningAgents();
    await askOwnerForHelp();
    expect((await board()).takeoverSessions).toHaveLength(1);

    await rpc("deleteCloudroomProject", { projectId: "proj_atlas", confirmName: "Atlas" });

    expect(stopped).toContain("thr_w1");
    const snap = await board();
    expect(snap.takeoverSessions ?? []).toEqual([]);
    expect(snap.tasks.filter((t) => t.projectId === "proj_atlas")).toEqual([]);
  });

  it("keeps a pause that the owner set before hiding as his own", async () => {
    const { rpc, atlas } = await setupRunningAgents();
    await rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true });
    await rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: true });
    await rpc("manageCloudroomProject", { projectId: "proj_atlas", hidden: false });
    expect(await atlas()).toMatchObject({
      hidden: false,
      pausedByOwner: true,
      pauseReason: "owner",
    });
  });

  it("pauses the projects that an earlier version hid without pausing", () => {
    const file = new Database(":memory:");
    const db = new ExecutiveCenterDb(file);
    db.syncProjects([
      { id: "proj_old", name: "Old" },
      { id: "proj_open", name: "Open" },
    ]);
    file.exec("UPDATE project_profiles SET hidden = 1 WHERE project_id = 'proj_old'");
    const reopened = new ExecutiveCenterDb(file);
    expect(reopened.getProject("proj_old")).toMatchObject({
      pausedByOwner: true,
      pauseReason: "hidden",
    });
    expect(reopened.getProject("proj_open")).toMatchObject({ pausedByOwner: false });
  });

  it("follows the project list of Cloudroom: new, renamed, moved, hidden and shown projects", async () => {
    const { dir, projectStore, emitProjectChange, board } = await setupHost();
    const nova = async () => (await board()).projects.find((p) => p.projectId === "proj_nova");
    const stored = {
      id: "proj_nova",
      name: "Nova",
      kind: "standard",
      gitRemoteUrl: null,
      hidden: false,
      sources: [
        { id: "src_n", hostId: "host_1", type: "local_path", path: path.join(dir, "nova"), isDefault: true },
      ],
    };

    projectStore.set("proj_nova", stored);
    emitProjectChange("proj_nova", "project-created");
    await soon(async () => {
      expect(await nova()).toMatchObject({
        name: "Nova",
        sourcePath: path.join(dir, "nova"),
        hidden: false,
        pausedByOwner: false,
        autonomyMode: "supervised",
      });
    });

    stored.name = "Nova Shop";
    stored.sources[0]!.path = path.join(dir, "shop");
    emitProjectChange("proj_nova", "project-updated");
    emitProjectChange("proj_nova", "project-sources-changed");
    await soon(async () => {
      expect(await nova()).toMatchObject({ name: "Nova Shop", sourcePath: path.join(dir, "shop") });
    });

    stored.hidden = true;
    emitProjectChange("proj_nova", "project-updated");
    await soon(async () => {
      expect(await nova()).toMatchObject({ hidden: true, pausedByOwner: true, pauseReason: "hidden" });
    });

    stored.hidden = false;
    emitProjectChange("proj_nova", "project-updated");
    await soon(async () => {
      // The board offers to resume it, as after hiding it here.
      expect(await nova()).toMatchObject({ hidden: false, pausedByOwner: true, pauseReason: "hidden" });
    });
    const log = (await board()).activity.filter((a) => a.projectId === "proj_nova").map((a) => a.kind);
    expect(log).toEqual(["project_unhidden", "project_hidden", "project_found"]);
  });

  it("stops the work on a project that was deleted in Cloudroom and keeps its tasks until the owner deletes them", async () => {
    const env = await setupRunningAgents();
    const { rpc, harness, projectStore, emitProjectChange, board, atlas, runningId, spawned } = env;
    await rpc("updateProjectMemoryRules", {
      projectId: "proj_atlas",
      pinnedOwnerRules: "Keep the blue logo.",
    });
    await rpc("focusGmProject", { projectId: "proj_atlas" });

    // Cloudroom deletes the chats of a project together with it.
    projectStore.delete("proj_atlas");
    const chatGone = async () => {
      throw Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
    };
    harness.sdk.stub("threads.get", chatGone);
    harness.sdk.stub("threads.stop", chatGone);
    emitProjectChange("proj_atlas", "project-updated");
    await soon(async () => {
      expect(await atlas()).toMatchObject({
        hidden: true,
        pausedByOwner: true,
        pauseReason: "removed",
      });
    });
    await soon(async () => {
      expect((await board()).tasks.find((t) => t.id === runningId)).toMatchObject({
        stage: "backlog",
        activeThreadId: null,
      });
    });

    await harness.behavior.runSchedule("executive-center-watchdog");
    await rpc("pauseOrResumeProject", { projectId: null, paused: false });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(spawned).toEqual(["thr_w1"]);
    const snap = await board();
    expect(snap.focusedProjectId).toBeNull();
    expect(snap.tasks.map((t) => t.title).sort()).toEqual(["Queued task", "Running task"]);
    expect(snap.projectMemories!.find((m) => m.projectId === "proj_atlas")!.pinnedOwnerRules).toBe(
      "Keep the blue logo.",
    );
    expect(snap.activity.filter((a) => a.kind === "project_removed").map((a) => a.summary)).toEqual([
      expect.stringMatching(/deleted in Cloudroom.*kept here until you delete/),
    ]);

    await rpc("deleteCloudroomProject", { projectId: "proj_atlas", confirmName: "Atlas" });
    const after = await board();
    expect(after.projects).toEqual([]);
    expect(after.tasks).toEqual([]);
  });

  it("finds a deleted project without an event, and offers to resume it when it is there again", async () => {
    const { harness, projectStore, board } = await setupHost();
    const atlas = async () => (await board()).projects.find((p) => p.projectId === "proj_atlas");
    const stored = projectStore.get("proj_atlas")!;
    projectStore.delete("proj_atlas");
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    try {
      await harness.behavior.runSchedule("executive-center-watchdog");
      await soon(async () => {
        expect(await atlas()).toMatchObject({ hidden: true, pauseReason: "removed" });
      });
    } finally {
      later.mockRestore();
    }

    projectStore.set("proj_atlas", stored);
    await harness.behavior.callRpc("syncCloudroomProjects", null);
    expect(await atlas()).toMatchObject({ hidden: false, pausedByOwner: true, pauseReason: "hidden" });
  });

  it.each([
    ["does not answer", { list: "down" }],
    ["answers with an empty list", { list: "empty" }],
    ["answers only for the visible projects", { hidden: "down" }],
    ["does not confirm that the project is gone", { get: "down" }],
    ["still knows the project", { get: "found" }],
  ] as Array<[string, { list?: string; hidden?: string; get?: string }]>)(
    "never removes a project when Cloudroom %s",
    async (_label, answer) => {
      const { harness, projectStore, listProjects, board } = await setupHost();
      const stored = projectStore.get("proj_atlas")!;
      const down = () => {
        throw Object.assign(new Error("HTTP 502: Bad gateway"), { status: 502 });
      };
      projectStore.delete("proj_atlas");
      harness.sdk.stub("projects.list", async (args) => {
        if (answer.list === "down" || (answer.hidden === "down" && (args as { hidden?: boolean })?.hidden)) {
          down();
        }
        return answer.list === "empty" ? [] : listProjects(args as never);
      });
      if (answer.get) {
        harness.sdk.stub("projects.get", async () => (answer.get === "down" ? down() : stored));
      }

      const sync = harness.behavior.callRpc("syncCloudroomProjects", null);
      if (answer.list) {
        // The owner reads that nothing was compared instead of "Synced 0 projects".
        await expect(sync).rejects.toThrow(/did not answer/);
      } else {
        await sync;
      }
      expect((await board()).projects).toMatchObject([
        { projectId: "proj_atlas", hidden: false, pausedByOwner: false },
      ]);
    },
  );

  it("does not bring back a project from a list that was read before the owner deleted it", async () => {
    const { harness, listProjects, board } = await setupHost();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let oldAnswers = 0;
    let deleted = false;
    harness.sdk.stub("projects.list", async (args) => {
      const rows = await listProjects(args as never);
      if (!deleted) {
        oldAnswers += 1;
        await held;
      }
      return rows;
    });
    const sync = harness.behavior.callRpc("syncCloudroomProjects", null);
    await soon(() => expect(oldAnswers).toBeGreaterThan(0));
    await harness.behavior.callRpc("deleteCloudroomProject", {
      projectId: "proj_atlas",
      confirmName: "Atlas",
    });
    deleted = true;
    release();
    await sync;
    expect((await board()).projects).toEqual([]);
  });
});
