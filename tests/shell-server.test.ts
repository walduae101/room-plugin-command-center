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
import { ExecutiveCenterDb } from "../src/server/db";
import type { BoardSnapshot } from "../src/shared/ui-model";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-shell-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [] },
      projects: {
        list: async () =>
          ["Alpha", "Beta", "Gamma"].map((name, i) => ({
            id: `proj_${i}`, name, kind: "standard", gitRemoteUrl: null, createdAt: i + 1, updatedAt: i + 1,
          })),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "proj_0" }),
      },
    } as never,
  });
  await plugin(bb);
  const rpc = harness.behavior.callRpc;
  const board = async () => ((await rpc("getBoardSnapshot", null)) as { snapshot: BoardSnapshot }).snapshot;
  await board();
  return { bb, harness, rpc, board, db: new ExecutiveCenterDb(bb.storage.database()) };
}

describe("the server does not depend on the project that is selected in a window", () => {
  it("stores the choice only as the start of the next window and tells no other window", async () => {
    const { harness, rpc, board } = await setup();
    const sent = () => harness.realtimeSignals.filter((s) => s.channel === "state-changed").length;
    // Windows are told at most every so often: wait until a late message, here of the start, has gone out.
    const lateMessage = () => new Promise((resolve) => setTimeout(resolve, 1_500));
    await lateMessage();
    const before = sent();
    await rpc("focusGmProject", { projectId: "proj_1" });
    expect((await board()).focusedProjectId).toBe("proj_1");
    await lateMessage();
    expect(sent()).toBe(before);
  });

  it("tools and instructions of the Executive GM are the same whatever is selected", async () => {
    const { harness, rpc } = await setup();
    const ctx = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } });
    const seen = async () => {
      const config = await harness.behavior.resolveAgentConfiguration(ctx);
      const call = async (name: string, input: object) =>
        JSON.stringify(await config.tools.find((t) => t.name === name)!.execute(input as never, ctx as never));
      return {
        instructions: config.instructions,
        status: await call("hq_team_status", {}),
        chat: await call("hq_read_agent_chat", {}),
        portfolio: await call("hq_portfolio_overview", {}),
      };
    };
    const nothingSelected = await seen();
    await rpc("focusGmProject", { projectId: "proj_1" });
    expect(await seen()).toEqual(nothingSelected);
    expect(nothingSelected.status).toContain("projectId is required");
  });

  it("names the project that a merged or deleted project went into, as long as it is gone", async () => {
    const { db } = await setup();
    db.mergeProjects({ sourceProjectIds: ["proj_0"], targetProjectId: "proj_1", mergeGoals: false, hideSources: true });
    db.mergeProjects({ sourceProjectIds: ["proj_1"], targetProjectId: "proj_2", mergeGoals: false, hideSources: true });
    expect(db.getSnapshot().mergedProjects).toEqual({ proj_0: "proj_1", proj_1: "proj_2" });
    // Shown again: it is a project of its own from now on.
    db.updateProjectProfile({ projectId: "proj_1", hidden: false });
    expect(db.getSnapshot().mergedProjects).toEqual({ proj_0: "proj_1" });
  });
});
