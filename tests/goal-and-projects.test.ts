// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import type { BoardSnapshot, ProjectReferenceImage } from "../src/shared/model";
import { CommandCenterDb } from "../src/server/db";
import {
  bootstrapGoalPlan,
  enhanceGoalWithAi,
  formatProjectReferencesForPrompt,
} from "../src/server/goal-planner";

type RefRpcResult = { reference: ProjectReferenceImage; snapshot: BoardSnapshot };
type SnapshotRpcResult = { snapshot: BoardSnapshot };

describe("Universal references, dynamic goal planning & project management", () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function setupHost(opts?: { aiComplete?: (args: unknown) => Promise<unknown> }) {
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

    const { bb, harness } = createFakePluginHost({
      pluginId: "command-center",
      dataDir: dir,
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_1", name: "Local Dev", status: "connected", platform: "win32" },
          ],
          pickFolder: async () => ({ path: updatedProjDir }),
        },
        projects: {
          list: async (args?: { hidden?: boolean }) => {
            const items = [...projectStore.values()].filter((p) =>
              args?.hidden ? Boolean(p.hidden) : !p.hidden,
            );
            return items.map((p) => ({
              id: p.id,
              name: p.name,
              kind: p.kind,
              gitRemoteUrl: p.gitRemoteUrl,
              sources: p.sources,
              createdAt: 1,
              updatedAt: 1,
            }));
          },
          get: async ({ projectId }: { projectId: string }) => {
            const p = projectStore.get(projectId);
            if (!p) throw new Error(`Project not found: ${projectId}`);
            return p;
          },
          create: async (args: {
            name: string;
            source: { hostId: string; path: string; type: string };
          }) => {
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
            const p = projectStore.get(args.projectId);
            if (!p) throw new Error(`Project not found: ${args.projectId}`);
            if (args.name !== undefined) p.name = args.name;
            if (args.gitRemoteUrl !== undefined) p.gitRemoteUrl = args.gitRemoteUrl;
            if (args.hidden !== undefined) p.hidden = args.hidden;
            return p;
          },
          delete: async ({ projectId }: { projectId: string }) => {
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
    return { dir, createdProjDir, updatedProjDir, bb, harness, projectStore };
  }

  it("supports universal references (docs/pdf/json/png/link/note/local-path), blocks unsafe items, and never deletes linked local originals", async () => {
    const { dir, harness } = await setupHost();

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

    const localRes = (await harness.behavior.callRpc("addProjectReferenceLocalPath", {
      projectId: "proj_atlas",
      label: "Local Spec",
      filePath: externalDoc,
    })) as RefRpcResult;
    expect(localRes.reference.kind).toBe("document");
    expect(localRes.reference.filePath).toBe(externalDoc);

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
      localRes.snapshot.projectReferenceImages,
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
    await harness.behavior.callRpc("deleteProjectReferenceImage", { id: localRes.reference.id });
    expect(existsSync(externalDoc)).toBe(true);
  });

  it("enhances goals & generates milestone/task/subtask plans with AI and structured fallback", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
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
    const dbFallback = new CommandCenterDb(new Database(":memory:"));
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

  it("hq_replan_project_scope dynamically updates backlog while protecting done and non-backlog tasks", async () => {
    const { harness } = await setupHost();
    const doneRes = (await harness.behavior.callRpc("createTask", {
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
    await harness.behavior.callRpc("approveTask", { taskId: doneTask.id });

    const doingRes = (await harness.behavior.callRpc("createTask", {
      projectId: "proj_atlas",
      title: "Currently running task",
      ownerKind: "agent",
    })) as SnapshotRpcResult;
    const doingTask = doingRes.snapshot.tasks.find((t) => t.title === "Currently running task")!;
    await harness.behavior.callRpc("updateTask", { id: doingTask.id, stage: "doing" });

    const backlogRes = (await harness.behavior.callRpc("createTask", {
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

  it("manages projects end-to-end (create, pickFolder, rename, change dir, hide/restore, exact-name delete)", async () => {
    const { createdProjDir, updatedProjDir, harness, projectStore } = await setupHost();

    const picked = (await harness.behavior.callRpc("pickProjectFolder", {
      hostId: "host_1",
    })) as { path: string | null; hostId: string };
    expect(picked.path).toBe(updatedProjDir);

    const created = (await harness.behavior.callRpc("createCloudroomProject", {
      name: "Nova",
      path: createdProjDir,
      hostId: "host_1",
      createDirectoryIfMissing: true,
      ultimateGoal: "Launch Nova platform",
      autonomyMode: "autopilot_gated",
    })) as { projectId: string; snapshot: BoardSnapshot };
    expect(existsSync(createdProjDir)).toBe(true);
    expect(
      created.snapshot.projects.some(
        (p) => p.projectId === created.projectId && p.name === "Nova",
      ),
    ).toBe(true);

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
});
