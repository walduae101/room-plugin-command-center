// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { byHand, createFakePluginHost } from "./by-hand";

type DiffFilesResult = {
  outcome: "available" | "no_environment" | "not_applicable" | "error";
  environmentId: string | null;
  files: Array<{
    path: string;
    additions: number;
    deletions: number;
    changeKind: string;
    patch: string | null;
    truncated: boolean;
  }>;
  message: string | null;
};
type DiffFileResult = { patch: string | null; truncated: boolean; error: string | null };

describe("Task diff RPCs (getTaskDiffFiles / getTaskDiffFile)", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-diff-"));
    tempDirs.push(dir);
    // Default: harmless empty diff so dispatch-time callers (critic/evidence) don't explode.
    const diffFiles = vi.fn(async (_args: unknown): Promise<unknown> => ({ files: [] }));
    const diffPatch = vi.fn(async (_args: unknown): Promise<unknown> => ({ patches: [] }));
    let seq = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () => [
            { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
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
          output: async () => ({ output: "Plan written." }),
          send: async () => ({ ok: true }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: {
          diffFiles,
          diffPatch,
          get: async () => ({ mergeBaseBranch: "main", defaultBranch: "main" }),
        },
      } as never,
    });
    (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async () => ({ verdict: "pass", confidence: 0.9, summary: "ok", gaps: [] }),
    };
    await plugin(bb);

    const rpc = harness.behavior.callRpc;
    const created = (await byHand(harness).createTask({
      projectId: "proj_alpha", title: "Diff me", useSwarm: false,
    })) as { snapshot: { tasks: Array<{ id: string }> } };
    const taskId = created.snapshot.tasks[0]!.id;

    /** Dispatch so the task gets an isolated environment (env_N from the fake spawn). */
    const withEnvironment = async () => {
      await rpc("dispatchTask", { taskId, stepIndex: 0 });
      const snap = (await rpc("getBoardSnapshot", null)) as {
        snapshot: { tasks: Array<{ id: string; environmentId: string | null }> };
      };
      const envId = snap.snapshot.tasks.find((t) => t.id === taskId)!.environmentId;
      expect(envId).toMatch(/^env_\d+$/);
      diffFiles.mockClear();
      diffPatch.mockClear();
      return envId!;
    };
    const getFiles = async (id = taskId) => (await rpc("getTaskDiffFiles", { taskId: id })) as DiffFilesResult;
    const getFile = async (p: string, id = taskId) =>
      (await rpc("getTaskDiffFile", { taskId: id, path: p })) as DiffFileResult;
    return { rpc, taskId, diffFiles, diffPatch, withEnvironment, getFiles, getFile };
  }

  describe("getTaskDiffFiles", () => {
    it("no_environment: task without a worktree never calls the SDK", async () => {
      const { diffFiles, getFiles } = await setup();
      const res = await getFiles();
      expect(res).toEqual({
        outcome: "no_environment",
        environmentId: null,
        files: [],
        message: expect.any(String),
      });
      expect(diffFiles).not.toHaveBeenCalled();
    });

    it("no_environment: unknown task id", async () => {
      const { diffFiles, getFiles } = await setup();
      const res = await getFiles("task_does_not_exist");
      expect(res.outcome).toBe("no_environment");
      expect(res.environmentId).toBeNull();
      expect(diffFiles).not.toHaveBeenCalled();
    });

    it("not_applicable: environment has no git diff (no `files` key)", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      const envId = await withEnvironment();
      diffFiles.mockResolvedValueOnce({ reason: "not_a_git_repo" });
      const res = await getFiles();
      expect(res).toEqual({
        outcome: "not_applicable",
        environmentId: envId,
        files: [],
        message: expect.any(String),
      });
      expect(diffFiles).toHaveBeenCalledWith({ environmentId: envId, target: "all", mergeBaseBranch: "main" });
    });

    it("available: shows what the agent committed", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      await withEnvironment();
      diffFiles.mockImplementation(async (args) =>
        (args as { target: string }).target === "uncommitted"
          ? { outcome: "available", files: [] }
          : {
              outcome: "available",
              files: [{ path: "src/a.ts", additions: 3, deletions: 1, changeKind: "modified" }],
              mergeBaseRef: "abc123",
            },
      );
      expect((await getFiles()).files.map((f) => f.path)).toEqual(["src/a.ts"]);
    });

    it("compares with what is not committed yet when the project's branch is unknown there", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      await withEnvironment();
      diffFiles.mockImplementation(async (args) => ({
        outcome: "available",
        files: [{ path: (args as { target: string }).target, additions: 1, deletions: 0, changeKind: "added" }],
        mergeBaseRef: null,
      }));
      expect((await getFiles()).files.map((f) => f.path)).toEqual(["uncommitted"]);
    });

    it("available: maps files and joins initialPatches by path", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      const envId = await withEnvironment();
      diffFiles.mockResolvedValueOnce({
        files: [
          { path: "src/a.ts", additions: 3, deletions: 1, changeKind: "modified" },
          { path: "src/b.ts", additions: 10, deletions: 0, changeKind: "added" },
        ],
        initialPatches: [{ path: "src/a.ts", patch: "@@ -1 +1 @@\n-x\n+y", truncated: true }],
      });
      const res = await getFiles();
      expect(res).toEqual({
        outcome: "available",
        environmentId: envId,
        message: null,
        files: [
          { path: "src/a.ts", additions: 3, deletions: 1, changeKind: "modified", patch: "@@ -1 +1 @@\n-x\n+y", truncated: true },
          { path: "src/b.ts", additions: 10, deletions: 0, changeKind: "added", patch: null, truncated: false },
        ],
      });
    });

    it("available: empty diff without initialPatches", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      await withEnvironment();
      diffFiles.mockResolvedValueOnce({ files: [] });
      const res = await getFiles();
      expect(res.outcome).toBe("available");
      expect(res.files).toEqual([]);
    });

    it("error: SDK rejection is reported, message capped at 240 chars", async () => {
      const { diffFiles, withEnvironment, getFiles } = await setup();
      const envId = await withEnvironment();
      diffFiles.mockRejectedValueOnce(new Error(`git failed: ${"x".repeat(500)}`));
      const res = await getFiles();
      expect(res.outcome).toBe("error");
      expect(res.environmentId).toBe(envId);
      expect(res.files).toEqual([]);
      expect(res.message).toContain("git failed");
      expect(res.message!.length).toBeLessThanOrEqual(240);
    });
  });

  describe("getTaskDiffFile", () => {
    it("no environment: returns an error without calling the SDK", async () => {
      const { diffPatch, getFile } = await setup();
      expect(await getFile("src/a.ts")).toEqual({ patch: null, truncated: false, error: expect.any(String) });
      expect(diffPatch).not.toHaveBeenCalled();
    });

    it("available: returns the first patch for the requested path", async () => {
      const { diffPatch, withEnvironment, getFile } = await setup();
      const envId = await withEnvironment();
      diffPatch.mockResolvedValueOnce({
        patches: [{ path: "src/a.ts", patch: "@@ -1 +1 @@\n-a\n+b", truncated: false }],
      });
      expect(await getFile("src/a.ts")).toEqual({ patch: "@@ -1 +1 @@\n-a\n+b", truncated: false, error: null });
      expect(diffPatch).toHaveBeenCalledWith({
        environmentId: envId,
        paths: ["src/a.ts"],
        target: { type: "all", mergeBaseBranch: "main" },
      });
    });

    it("passes through a per-file patch error and truncation flag", async () => {
      const { diffPatch, withEnvironment, getFile } = await setup();
      await withEnvironment();
      diffPatch.mockResolvedValueOnce({
        patches: [{ path: "big.bin", patch: "", truncated: true, error: "binary file" }],
      });
      expect(await getFile("big.bin")).toEqual({ patch: "", truncated: true, error: "binary file" });
    });

    it("not applicable: no patches in the response", async () => {
      const { diffPatch, withEnvironment, getFile } = await setup();
      await withEnvironment();
      diffPatch.mockResolvedValueOnce({ patches: [] });
      expect(await getFile("src/a.ts")).toEqual({ patch: null, truncated: false, error: expect.any(String) });
      diffPatch.mockResolvedValueOnce({ reason: "not_a_git_repo" });
      expect(await getFile("src/a.ts")).toEqual({ patch: null, truncated: false, error: expect.any(String) });
    });

    it("error: SDK rejection is reported, capped at 240 chars", async () => {
      const { diffPatch, withEnvironment, getFile } = await setup();
      await withEnvironment();
      diffPatch.mockRejectedValueOnce(new Error(`patch failed: ${"y".repeat(500)}`));
      const res = await getFile("src/a.ts");
      expect(res.patch).toBeNull();
      expect(res.truncated).toBe(false);
      expect(res.error).toContain("patch failed");
      expect(res.error!.length).toBeLessThanOrEqual(240);
    });
  });
});
