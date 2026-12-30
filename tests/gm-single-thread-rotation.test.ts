// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";

type StoredThread = {
  id: string;
  projectId: string;
  metadata: Record<string, unknown>;
  archivedAt: number | null;
  running: boolean;
};

describe("Project GM rotation/failover keeps exactly one active GM thread", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-gm-rot-"));
    tempDirs.push(dir);
    const store = new Map<string, StoredThread>();
    const stopped: string[] = [];
    const ctl = {
      // Number of upcoming spawns that create a thread and then fail (partial spawn).
      partialFailures: 0,
      archiveFailIds: new Set<string>(),
      stopFailIds: new Set<string>(),
      // When set, threads.get throws this error (e.g. a 75s timeout under load).
      getError: null as Error | null,
    };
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
            const id = `thr_${seq}`;
            store.set(id, {
              id,
              projectId: String(args.projectId),
              metadata: (args.pluginMetadata as Record<string, unknown>) ?? {},
              archivedAt: null,
              running: true,
            });
            if (ctl.partialFailures > 0) {
              ctl.partialFailures -= 1;
              throw new Error("context length exceeded on first turn");
            }
            return makeThreadResponse({ id, projectId: String(args.projectId), title: String(args.title ?? "") });
          },
          get: async ({ threadId }: { threadId: string }) => {
            if (ctl.getError) throw ctl.getError;
            const t = store.get(threadId);
            if (!t) throw new Error(`Thread ${threadId} not found`);
            return makeThreadResponse({
              id: threadId,
              projectId: t?.projectId ?? "proj_alpha",
              archivedAt: t?.archivedAt ?? null,
              deletedAt: null,
              status: "idle",
            } as never);
          },
          list: async ({ projectId, archived }: { projectId?: string; archived?: boolean }) =>
            [...store.values()]
              .filter((t) => (!projectId || t.projectId === projectId) && (archived ? t.archivedAt != null : t.archivedAt == null))
              .map((t) => makeThreadResponse({ id: t.id, projectId: t.projectId, archivedAt: t.archivedAt, deletedAt: null } as never)),
          experimental_listPluginMetadata: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.filter((id) => store.has(id)).map((id) => ({ threadId: id, metadata: store.get(id)!.metadata })),
          }),
          stop: async ({ threadId }: { threadId: string }) => {
            if (ctl.stopFailIds.has(threadId)) throw new Error("stop rejected by host");
            stopped.push(threadId);
            const t = store.get(threadId);
            if (t) t.running = false;
            return { ok: true };
          },
          archive: async ({ threadId }: { threadId: string }) => {
            if (ctl.archiveFailIds.has(threadId)) throw new Error("archive backend unavailable");
            const t = store.get(threadId);
            if (t) t.archivedAt = Date.now();
            return { ok: true };
          },
          update: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          send: async () => ({ ok: true }),
          experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
          }),
        },
        environments: { diffFiles: async () => ({ files: [] }) },
      } as never,
    });
    (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async () => ({}),
    };
    await plugin(bb);
    const rpc = harness.behavior.callRpc;
    const activeGms = () =>
      [...store.values()].filter((t) => t.metadata.boardRole === "project_gm" && t.archivedAt == null);
    const activity = async () =>
      ((await rpc("getBoardSnapshot", null)) as { snapshot: { activity: Array<{ kind: string; summary: string }> } })
        .snapshot.activity;
    const spawnCount = () => seq;
    return { rpc, store, stopped, ctl, activeGms, activity, spawnCount };
  }

  it("keeps the Executive GM on lookup timeouts but replaces a confirmed missing thread", async () => {
    const { rpc, ctl, spawnCount } = await setup();
    const first = await rpc("ensureGmThread", {}) as { threadId: string };
    ctl.getError = new Error("threads.get timed out after 75000ms");
    expect(await rpc("ensureGmThread", {})).toMatchObject({ threadId: first.threadId, created: false });
    expect(spawnCount()).toBe(1);
    ctl.getError = new Error("Thread not found");
    expect(await rpc("ensureGmThread", {})).toMatchObject({ created: true });
    expect(spawnCount()).toBe(2);
  });

  it("failover after a partial spawn stops and archives the old and partial threads", async () => {
    const { rpc, store, stopped, ctl, activeGms } = await setup();
    const first = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as { threadId: string };
    expect(activeGms().map((t) => t.id)).toEqual([first.threadId]);

    ctl.partialFailures = 1;
    let result: { threadId: string } | null = null;
    let error: unknown = null;
    try {
      result = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha", forceRecreate: true })) as {
        threadId: string;
      };
    } catch (err) {
      error = err;
    }
    const partial = [...store.values()].find((t) => t.id !== first.threadId && (!result || t.id !== result.threadId))!;
    expect(partial).toBeDefined();
    // The partial thread is stopped and archived either way.
    expect(stopped).toContain(partial.id);
    expect(partial.archivedAt).not.toBeNull();

    const live = activeGms();
    expect(live).toHaveLength(1);
    if (result) {
      // Failover succeeded on a later candidate: the previous GM is retired too.
      expect(error).toBeNull();
      expect(live[0]!.id).toBe(result.threadId);
      expect(stopped).toContain(first.threadId);
      expect(store.get(first.threadId)!.archivedAt).not.toBeNull();
    } else {
      // No further candidate: the previous GM stays the single active one.
      expect(live[0]!.id).toBe(first.threadId);
    }
  });

  it("rotation stops then archives the previous GM, and a failed archive is logged as activity", async () => {
    const { rpc, store, stopped, ctl, activeGms, activity } = await setup();
    const first = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as { threadId: string };
    const second = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha", forceRecreate: true })) as {
      threadId: string;
    };
    expect(second.threadId).not.toBe(first.threadId);
    expect(stopped).toContain(first.threadId);
    expect(store.get(first.threadId)!.archivedAt).not.toBeNull();
    expect(activeGms().map((t) => t.id)).toEqual([second.threadId]);

    ctl.archiveFailIds.add(second.threadId);
    const third = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha", forceRecreate: true })) as {
      threadId: string;
    };
    expect(stopped).toContain(second.threadId);
    expect(store.get(second.threadId)!.running).toBe(false);
    const failures = (await activity()).filter((a) => a.kind === "gm_thread_retire_failed");
    expect(failures.length).toBeGreaterThan(0);
    expect(failures[0]!.summary).toContain(second.threadId);
    expect(failures[0]!.summary).toContain("archive backend unavailable");
    expect(third.threadId).not.toBe(second.threadId);
  });

  it("a failed stop is logged even when archive succeeds", async () => {
    const { rpc, store, ctl, activeGms, activity } = await setup();
    const first = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as { threadId: string };
    ctl.stopFailIds.add(first.threadId);
    const second = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha", forceRecreate: true })) as {
      threadId: string;
    };
    expect(store.get(first.threadId)!.archivedAt).not.toBeNull();
    expect(activeGms().map((t) => t.id)).toEqual([second.threadId]);
    const failure = (await activity()).find((a) => a.kind === "gm_thread_retire_failed" && a.summary.includes(first.threadId));
    expect(failure?.summary).toContain("stop failed");
    expect(failure?.summary).toContain("archive ok");
  });

  it("a transient threads.get failure keeps the stored GM and spawns no second thread", async () => {
    const { rpc, stopped, ctl, activeGms, spawnCount } = await setup();
    const first = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as { threadId: string };
    const spawnsBefore = spawnCount();

    ctl.getError = new Error("threads.get timed out after 75000ms");
    const res = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as {
      threadId: string;
      created: boolean;
    };
    expect(res).toMatchObject({ threadId: first.threadId, created: false });
    expect(spawnCount()).toBe(spawnsBefore);
    expect(stopped).not.toContain(first.threadId);
    expect(activeGms().map((t) => t.id)).toEqual([first.threadId]);

    // The next ensure retries the lookup and keeps the same GM.
    ctl.getError = null;
    const again = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as {
      threadId: string;
      created: boolean;
    };
    expect(again).toMatchObject({ threadId: first.threadId, created: false });
    expect(spawnCount()).toBe(spawnsBefore);
  });

  it("a confirmed-missing GM thread is recreated", async () => {
    const { rpc, store, activeGms } = await setup();
    const first = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as { threadId: string };
    store.delete(first.threadId);
    const res = (await rpc("ensureProjectGmThread", { projectId: "proj_alpha" })) as {
      threadId: string;
      created: boolean;
    };
    expect(res.created).toBe(true);
    expect(res.threadId).not.toBe(first.threadId);
    expect(activeGms().map((t) => t.id)).toEqual([res.threadId]);
  });
});
