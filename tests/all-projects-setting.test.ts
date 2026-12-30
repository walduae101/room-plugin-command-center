// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import type { BoardSnapshot } from "../src/shared/model";
import { letCount } from "./by-hand";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Answer = { before: unknown; snapshot: BoardSnapshot };

/**
 * Three projects that he can see, two of them alike and one that he has set apart, and a hidden one. A press counts at
 * once here; the time in which he can take it back is the matter of tests/rights.test.ts.
 */
async function startBoard() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cc-all-"));
  const names = ["alpha", "beta", "gamma", "hidden"];
  const told: Array<{ threadId: string; text: string }> = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: root,
    sdk: {
      projects: {
        list: async ({ hidden }: { hidden?: boolean } = {}) =>
          hidden
            ? []
            : names.map((name) => ({
                id: `p_${name}`, name, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
                sources: [{ id: `s_${name}`, hostId: "h", path: path.join(root, name), isDefault: true }],
              })),
      },
      threads: {
        list: async () => [],
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "p_alpha", status: "idle" } as never),
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text?: string }> }) => {
          told.push({ threadId, text: input.map((i) => i.text ?? "").join("\n") });
          return { ok: true };
        },
      },
    } as never,
  });
  await plugin(bb);
  cleanups.push(async () => {
    await harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  const rpc = async (name: string, input: unknown = null) => {
    const answer = (await harness.behavior.callRpc(name, input as never)) as Answer;
    await letCount(bb);
    return answer;
  };
  await rpc("syncCloudroomProjects");
  db.setGmThreadId("thr_exec");
  db.updateProjectProfile({ projectId: "p_alpha", autonomyMode: "autopilot_gated" });
  db.updateProjectProfile({ projectId: "p_beta", autonomyMode: "autopilot_gated", autoAdvancePipeline: false });
  db.updateProjectProfile({ projectId: "p_gamma", autonomyMode: "supervised", autoAdvancePipeline: false, autopilotEnabled: false, designAutopilot: true });
  db.updateProjectProfile({ projectId: "p_hidden", autonomyMode: "supervised", hidden: true });
  const shown = () =>
    Object.fromEntries(
      names.map((name) => {
        const p = db.getProject(`p_${name}`)!;
        return [name, [p.autonomyMode, p.autoAdvancePipeline, p.autopilotEnabled, p.designAutopilot]];
      }),
    );
  return { db, sql: bb.storage.database(), rpc, names, told, shown };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("one choice for all projects", () => {
  it("can be made before he has any project, and the first one begins with it", async () => {
    const b = await startBoard();
    for (const name of b.names) b.db.updateProjectProfile({ projectId: `p_${name}`, hidden: true });
    const { before } = await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised" });
    expect(b.db.getChoiceForNewProjects()).toEqual({ autonomyMode: "supervised" });
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.getChoiceForNewProjects()).toEqual({});
  });

  it("counts for the projects that follow it and for those that come later; taking it back returns to each its own", async () => {
    const b = await startBoard();
    const start = b.shown();

    const { before } = await b.rpc("setAllProjectsAutonomy", { autonomyMode: "full_autonomous" });
    expect(b.shown()).toEqual({
      ...start,
      alpha: ["full_autonomous", true, true, false],
      beta: ["full_autonomous", true, true, false],
    });

    b.names.push("later");
    await b.rpc("syncCloudroomProjects");
    expect(b.db.getProject("p_later")).toMatchObject({ autonomyMode: "full_autonomous", autopilotEnabled: true });

    await b.rpc("setAllProjectsAutonomy", { back: before });
    b.names.pop();
    expect(b.shown()).toEqual(start);
    b.names.push("last");
    await b.rpc("syncCloudroomProjects");
    expect(b.db.getProject("p_last")).toMatchObject({ autonomyMode: "supervised" });
  });

  it("the exception becomes like the others only when he says so, and that decides nothing for later projects", async () => {
    const b = await startBoard();
    const start = b.shown();
    const { before } = await b.rpc("setAllProjectsAutonomy", { autonomyMode: "autopilot_gated", exceptionsToo: true });
    expect(b.shown()).toEqual({ ...start, gamma: ["autopilot_gated", true, true, true] });
    expect(b.db.getChoiceForNewProjects()).toEqual({});
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.shown()).toEqual(start);
  });

  it("when no choice holds for most, what he chose last for all is the common one, else the most careful", async () => {
    const b = await startBoard();
    b.db.updateProjectProfile({ projectId: "p_alpha", autonomyMode: "full_autonomous" });
    const modes = () => Object.values(b.shown()).map((p) => p[0]);
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "autopilot_gated" });
    expect(modes()).toEqual(["full_autonomous", "autopilot_gated", "autopilot_gated", "supervised"]);
    // Now each of the three differs by his own choice, and beta follows again when he chooses the common one there.
    await b.rpc("setProjectAutonomy", { projectId: "p_gamma", autonomyMode: "supervised" });
    await b.rpc("setProjectAutonomy", { projectId: "p_beta", autonomyMode: "autopilot_gated" });
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "full_autonomous" });
    expect(modes()).toEqual(["full_autonomous", "full_autonomous", "supervised", "supervised"]);
  });

  it("tells the general manager once, and nobody when nothing has changed", async () => {
    const b = await startBoard();
    const heard = () => b.told.filter((m) => m.threadId === "thr_exec" && m.text.includes("set_autonomy"));
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised" });
    await settle();
    expect(heard()).toHaveLength(1);
    expect(heard()[0]!.text).toContain("all projects");
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised" });
    await settle();
    expect(heard()).toHaveLength(1);
  });

  it("the designs work the same way, and leave the other choice alone", async () => {
    const b = await startBoard();
    b.db.updateProjectProfile({ projectId: "p_gamma", designAutopilot: false });
    const start = b.shown();
    const { before } = await b.rpc("setAllProjectsAutonomy", { designAutopilot: true });
    expect(Object.values(b.shown()).map((p) => p[3])).toEqual([true, true, true, false]);
    expect(Object.values(b.shown()).map((p) => p[0])).toEqual(Object.values(start).map((p) => p[0]));
    b.names.push("later");
    await b.rpc("syncCloudroomProjects");
    expect(b.db.getProject("p_later")).toMatchObject({ designAutopilot: true, autonomyMode: "supervised" });
    b.names.pop();
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.shown()).toEqual(start);
  });

  it("what the team may use counts for all that follow it and for later ones, and never widens his own limit", async () => {
    const b = await startBoard();
    const uses = (name: string) => b.db.getProject(`p_${name}`)!.capabilityPolicy!;
    const own = () => ["alpha", "beta", "gamma"].map((name) => b.db.getSavedPolicy(`p_${name}`));
    b.db.updateProjectProfile({ projectId: "p_beta", capabilityPolicy: { defaultPermissionMode: "accept-edits" } });
    b.db.updateProjectProfile({ projectId: "p_gamma", capabilityPolicy: { allowComputerUse: false } });
    const start = own();

    const { before } = await b.rpc("setAllProjectsAutonomy", { policy: { defaultPermissionMode: "auto", allowComputerUse: true, allowMcpConnectors: false } });
    expect([uses("alpha"), uses("beta"), uses("gamma")].map((p) => [p.defaultPermissionMode, p.allowComputerUse, p.allowMcpConnectors])).toEqual([
      ["auto", true, false],
      ["accept-edits", true, false],
      ["auto", false, false],
    ]);
    b.names.push("later");
    await b.rpc("syncCloudroomProjects");
    expect(uses("later")).toMatchObject({ defaultPermissionMode: "auto", allowMcpConnectors: false });
    b.names.pop();
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(own()).toEqual(start);
    expect(b.db.getChoiceForNewProjects()).toEqual({});
  });

  it("a limit he sets for all holds in every mode, also where the mode gave the same until now", async () => {
    const b = await startBoard();
    const policy = { defaultPermissionMode: "auto", allowStagingDeploys: false } as const;
    await b.rpc("setAllProjectsAutonomy", { policy });
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "full_autonomous", exceptionsToo: true });
    for (const name of ["alpha", "beta", "gamma"]) expect(b.db.getProject(`p_${name}`)!.capabilityPolicy, name).toMatchObject(policy);
  });

  it("a mode that nobody knows any more counts as the careful one, and can be changed and taken back", async () => {
    const b = await startBoard();
    b.sql.prepare("UPDATE project_profiles SET autonomy_mode = 'half_automatic' WHERE project_id = 'p_beta'").run();
    expect((await b.rpc("getBoardSnapshot")).snapshot.projects.find((p) => p.projectId === "p_beta")?.autonomyMode).toBe("supervised");
    const { before } = await b.rpc("setAllProjectsAutonomy", { autonomyMode: "full_autonomous" });
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.getProject("p_beta")?.autonomyMode).toBe("supervised");
  });

  it("refuses a value that does not exist", async () => {
    const b = await startBoard();
    await expect(b.rpc("setAllProjectsAutonomy", { autonomyMode: "wild" })).rejects.toThrow();
  });
});

describe("taking back the last change of one project", () => {
  const LIMIT = { defaultPermissionMode: "accept-edits", allowComputerUse: false } as const;

  it("his own limits hold through a change of the mode and its undo", async () => {
    const b = await startBoard();
    b.db.updateProjectProfile({ projectId: "p_gamma", capabilityPolicy: LIMIT });
    const { before } = await b.rpc("setProjectAutonomy", { projectId: "p_gamma", autonomyMode: "full_autonomous" });
    expect(b.db.getProject("p_gamma")!.capabilityPolicy).toMatchObject(LIMIT);
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.getSavedPolicy("p_gamma")).toEqual(LIMIT);
    expect(b.shown().gamma).toEqual(["supervised", false, false, true]);
  });

  it("also those that an earlier version had set aside for full autonomy", async () => {
    const b = await startBoard();
    const kept = { allowMcpConnectors: false, beforeFullAutonomy: LIMIT };
    b.db.updateProjectProfile({ projectId: "p_alpha", autonomyMode: "full_autonomous" });
    b.sql.prepare("UPDATE project_profiles SET capability_policy_json = ? WHERE project_id = 'p_alpha'").run(JSON.stringify(kept));
    const { before } = await b.rpc("setProjectAutonomy", { projectId: "p_alpha", autonomyMode: "supervised" });
    expect(b.db.getProject("p_alpha")!.capabilityPolicy).toMatchObject(LIMIT);
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.getSavedPolicy("p_alpha")).toEqual(kept);
  });

  it("what he had not chosen is not chosen again, and follows the mode", async () => {
    const b = await startBoard();
    const { before } = await b.rpc("updateProjectCapabilityPolicy", { projectId: "p_gamma", policy: { defaultPermissionMode: "auto" } });
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.getSavedPolicy("p_gamma")).toEqual({});
    await b.rpc("setProjectAutonomy", { projectId: "p_gamma", autonomyMode: "full_autonomous" });
    expect(b.db.getProject("p_gamma")!.capabilityPolicy!.defaultPermissionMode).toBe("full");
  });

  it("the daily limit answers with what stood there", async () => {
    const b = await startBoard();
    const save = (budgetPolicy: object) => b.rpc("updateProjectBudgetPolicy", { projectId: "p_alpha", budgetPolicy });
    await save({ dailyTokenLimit: 5_000_000, hardPauseOnCap: true });
    expect((await save({ dailyTokenLimit: null })).before).toEqual({
      budgetPolicy: { dailyTokenLimit: 5_000_000 },
      ifStill: { budgetPolicy: { dailyTokenLimit: null } },
    });
  });
});

describe("a project that is no longer there", () => {
  it("does not come back through a late press on its page", async () => {
    const b = await startBoard();
    const late: Array<[string, object]> = [
      ["updateProjectCapabilityPolicy", { policy: { allowComputerUse: false } }],
      ["setProjectAutonomy", { autonomyMode: "full_autonomous" }],
      ["updateProjectBudgetPolicy", { budgetPolicy: { dailyTokenLimit: null } }],
      ["updateProjectOrchestrationConfig", { verifyCommands: [] }],
      ["updateProjectProfile", { ultimateGoal: "Sell bread" }],
      ["addProjectReferenceNote", { label: "Colours", noteText: "Green" }],
    ];
    for (const [name, input] of late) {
      await expect(b.rpc(name, { projectId: "p_gone", ...input }), name).rejects.toThrow("Project not found: p_gone");
    }
    await expect(b.rpc("copyProjectModels", { fromProjectId: "p_alpha", toProjectId: "p_gone" })).rejects.toThrow("Project not found");
    await b.rpc("setAllProjectsAutonomy", {
      back: { projects: [{ projectId: "p_gone", changes: [{ setting: "designAutopilot", now: false, was: { value: true } }] }] },
    });
    expect(b.db.getProject("p_gone")).toBeNull();
  });
});

describe("an agent", () => {
  it("keeps everything that a press does not name", async () => {
    const b = await startBoard();
    const seat = b.db.upsertSeat({ name: "Builder", role: "Builds", specialty: "Screens" });
    await b.rpc("upsertAgentSeat", { id: seat.id, name: "Mason" });
    await b.rpc("upsertAgentSeat", { id: seat.id, permissionMode: "auto" });
    expect(b.db.getSeat(seat.id)).toMatchObject({ name: "Mason", role: "Builds", specialty: "Screens", permissionMode: "auto" });
    await expect(b.rpc("upsertAgentSeat", { id: "seat_gone", permissionMode: "auto" })).rejects.toThrow("Agent seat not found");
    await expect(b.rpc("upsertAgentSeat", { name: "Nobody" })).rejects.toThrow();
  });
});
