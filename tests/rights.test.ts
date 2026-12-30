// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { chooseForProject } from "../src/server/all-projects";
import { clearCostGovernorState } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import { createHeldActions } from "../src/server/held-actions";
import { queueOf } from "../src/server/live-board";
import { dispatchTaskStep } from "../src/server/orchestrator";
import { HOLD_MS } from "../src/shared/held-action";
import type { BoardSnapshot, ProjectProfile } from "../src/shared/model";
import { defaultCapabilityPolicyForMode } from "../src/shared/ui-model";
import { createFakePluginHost, letCount } from "./by-hand";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  clearCostGovernorState();
});

type Answer = { before: unknown; snapshot: BoardSnapshot };

/** Three projects that ask him at every gate. The first one is his most important. */
async function startBoard(mode: ProjectProfile["autonomyMode"] = "autopilot_gated") {
  const root = await mkdtemp(path.join(os.tmpdir(), "cc-rights-"));
  const names = ["bakery", "garden", "shop"];
  const told: string[] = [];
  const spawned: string[] = [];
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
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: "p_bakery", status: "idle" } as never),
        spawn: async ({ title }: { title?: string }) => {
          spawned.push(title ?? "");
          return makeThreadResponse({ id: `thr_${spawned.length}`, projectId: "p_bakery" } as never);
        },
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text?: string }> }) => {
          if (threadId === "thr_exec") told.push(input.map((i) => i.text ?? "").join("\n"));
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
  db.setLocale("en");
  const rpc = async (name: string, input: unknown = null) => (await harness.behavior.callRpc(name, input as never)) as Answer;
  await rpc("syncCloudroomProjects");
  db.setGmThreadId("thr_exec");
  const works = mode !== "supervised";
  for (const name of names) {
    db.updateProjectProfile({ projectId: `p_${name}`, autonomyMode: mode, autoAdvancePipeline: works, autopilotEnabled: works, mergePolicy: "branch_only" });
  }
  const project = (name: string) => db.getProject(`p_${name}`)!;
  /** What his page shows. */
  const page = async (name: string) =>
    (await rpc("getBoardSnapshot")).snapshot.projects.find((p) => p.projectId === `p_${name}`)!;
  const all = (input: object) => rpc("setAllProjectsAutonomy", input);
  const modes = () => names.map((name) => project(name).autonomyMode);
  return { bb, db, rpc, all, names, told, spawned, project, page, modes, later: () => letCount(bb) };
}
type Board = Awaited<ReturnType<typeof startBoard>>;

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const heardOfModes = (b: Board) => b.told.filter((text) => text.includes("set_autonomy"));
const bakery = { projectId: "p_bakery" };

const WIDER: Array<{ name: string; rpc: [string, object]; of: (p: ProjectProfile) => unknown; less: unknown; more: unknown }> = [
  {
    name: "a looser way of asking",
    rpc: ["setProjectAutonomy", { autonomyMode: "full_autonomous" }],
    of: (p) => p.autonomyMode,
    less: "autopilot_gated",
    more: "full_autonomous",
  },
  {
    name: "a wider permission",
    rpc: ["updateProjectCapabilityPolicy", { policy: { defaultPermissionMode: "full", allowStagingDeploys: true } }],
    of: (p) => [p.capabilityPolicy!.defaultPermissionMode, p.capabilityPolicy!.allowStagingDeploys, p.ownPermissionMode],
    less: ["auto", false, undefined],
    more: ["full", true, "full"],
  },
  {
    name: "adding accepted work by itself",
    rpc: ["updateProjectOrchestrationConfig", { mergePolicy: "auto_local" }],
    of: (p) => p.mergePolicy,
    less: "branch_only",
    more: "auto_local",
  },
  {
    name: "building the design by itself",
    rpc: ["updateProjectProfile", { designAutopilot: true }],
    of: (p) => p.designAutopilot,
    less: false,
    more: true,
  },
];

describe("what allows the team more", () => {
  for (const { name, rpc, of, less, more } of WIDER) {
    it(`${name}: his page shows it at once, and it counts when he cannot take it back any more`, async () => {
      const b = await startBoard();
      const { snapshot } = await b.rpc(rpc[0], { ...bakery, ...rpc[1] });
      expect(of(snapshot.projects.find((p) => p.projectId === "p_bakery")!)).toEqual(more);
      expect(of(await b.page("bakery"))).toEqual(more);
      expect(of(b.project("bakery"))).toEqual(less);
      await b.later();
      expect(of(b.project("bakery"))).toEqual(more);
      expect(of(await b.page("bakery"))).toEqual(more);
    });

    it(`${name}: taken back in time it never comes`, async () => {
      const b = await startBoard();
      const { before } = await b.rpc(rpc[0], { ...bakery, ...rpc[1] });
      await b.all({ back: before });
      expect(of(await b.page("bakery"))).toEqual(less);
      await b.later();
      expect(of(b.project("bakery"))).toEqual(less);
      await settle();
      expect(heardOfModes(b)).toEqual([]);
    });
  }

  it("the same for all projects at once, also for one that comes meanwhile", async () => {
    const b = await startBoard();
    const press = { autonomyMode: "full_autonomous", designAutopilot: true, policy: { allowComputerUse: false, allowStagingDeploys: true } };
    const { before, snapshot } = await b.all(press);
    expect(snapshot.projects.map((p) => p.autonomyMode)).toEqual(["full_autonomous", "full_autonomous", "full_autonomous"]);
    expect(snapshot.chosenForAll).toEqual(press);
    // What allows less counts already.
    expect(b.db.getChoiceForNewProjects()).toEqual({ policy: { allowComputerUse: false } });
    b.names.push("tower");
    await b.rpc("syncCloudroomProjects");
    expect(b.modes()).toEqual(["autopilot_gated", "autopilot_gated", "autopilot_gated", "supervised"]);
    for (const name of b.names) expect(b.project(name).capabilityPolicy, name).toMatchObject({ allowComputerUse: false, allowStagingDeploys: false });

    await b.all({ back: before });
    await b.later();
    expect(b.modes()).toEqual(["autopilot_gated", "autopilot_gated", "autopilot_gated", "supervised"]);
    expect(b.db.getChoiceForNewProjects()).toEqual({});

    await b.all(press);
    b.names.push("wharf");
    await b.rpc("syncCloudroomProjects");
    await b.later();
    // The tower has got its mode before, and that differed from the others by nobody's choice.
    expect(new Set(b.modes())).toEqual(new Set(["full_autonomous"]));
    expect(b.project("wharf")).toMatchObject({ designAutopilot: true, autopilotEnabled: true });
    expect(b.db.getChoiceForNewProjects()).toEqual(press);
  });

  it("the managers hear of a mode when it counts, and once", async () => {
    const b = await startBoard();
    await b.all({ autonomyMode: "full_autonomous" });
    await settle();
    expect(heardOfModes(b)).toEqual([]);
    expect(b.db.listOwnerDirectives({ projectId: "p_bakery" })).toEqual([]);
    await b.later();
    await b.later();
    await settle();
    expect(heardOfModes(b)).toHaveLength(1);
    expect(b.db.listOwnerDirectives({ projectId: "p_bakery" })).toHaveLength(1);
  });

  it("no task starts and no card leaves his list because of a press that he can still take back", async () => {
    const b = await startBoard("supervised");
    b.db.updateProjectProfile({ ...bakery, ultimateGoal: "Sell bread" });
    b.db.createTask({ ...bakery, title: "Build the oven page", ownerKind: "agent" });
    b.db.askDecision({ ...bakery, taskId: null, prompt: "Which design do you want?", choices: ["Warm", "Cool"], blocking: true, category: "design" });
    const waiting = () => queueOf(b.db).waiting.length;
    const before = waiting();
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "full_autonomous" });
    await b.rpc("updateProjectProfile", { ...bakery, designAutopilot: true });
    await settle();
    expect(b.spawned).toEqual([]);
    expect(waiting()).toBe(before);
    await b.later();
    expect(b.spawned.length).toBeGreaterThan(0);
  });

  it("what allows less holds at once, and ends what was still coming", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "full_autonomous" });
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "supervised" });
    expect(b.project("bakery").autonomyMode).toBe("supervised");
    await b.later();
    expect(b.project("bakery").autonomyMode).toBe("supervised");
    await settle();
    expect(heardOfModes(b)).toHaveLength(1);
  });

  it("his last press replaces the one that is still coming, and taking it back brings that one again", async () => {
    const b = await startBoard("supervised");
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "full_autonomous" });
    const { before } = await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "autopilot_gated" });
    expect((await b.page("bakery")).autonomyMode).toBe("autopilot_gated");
    await b.all({ back: before });
    expect((await b.page("bakery")).autonomyMode).toBe("full_autonomous");
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "autopilot_gated" });
    await b.later();
    expect(b.project("bakery")).toMatchObject({ autonomyMode: "autopilot_gated", autopilotEnabled: true, autoAdvancePipeline: true });
  });

  it("a mode still holds a limit of his own that he sets while it is coming", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "full_autonomous" });
    await b.rpc("updateProjectCapabilityPolicy", { ...bakery, policy: { defaultPermissionMode: "accept-edits" } });
    expect(b.project("bakery").capabilityPolicy!.defaultPermissionMode).toBe("accept-edits");
    await b.later();
    expect(b.project("bakery")).toMatchObject({ autonomyMode: "full_autonomous", ownPermissionMode: "accept-edits" });
  });
});

describe("a restart while a choice is still coming", () => {
  afterEach(() => vi.useRealTimers());

  it("loses nothing, carries it out late and only once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-28T20:00:00Z") });
    const { bb: room } = createFakePluginHost({ pluginId: "executive-center", sdk: { threads: { list: async () => [] } } as never });
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "p_bakery", name: "Bakery" }]);
    const start = () => {
      let disposed = false;
      const held = createHeldActions(room, db, {
        isDisposed: () => disposed,
        handBack: async () => undefined,
        sendToManager: async () => undefined,
        newProject: { describe: async () => ({ key: "k", projectId: null, label: "" }), create: async () => undefined },
      });
      return { ...held, dispose: () => ((disposed = true), held.dispose()) };
    };
    const mode = () => db.getProject("p_bakery")!.autonomyMode;
    const told = () => db.listOwnerDirectives({ projectId: "p_bakery" }).length;

    const first = start();
    chooseForProject(room, db, "p_bakery", { autonomyMode: "autopilot_gated" });
    first.waitForSettings();
    await vi.advanceTimersByTimeAsync(HOLD_MS - 100);
    expect(mode()).toBe("supervised");
    first.dispose();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mode()).toBe("supervised");

    const second = start();
    await vi.advanceTimersByTimeAsync(HOLD_MS);
    expect([mode(), told()]).toEqual(["autopilot_gated", 1]);
    // He chooses less by hand elsewhere: what has come once does not come again.
    chooseForProject(room, db, "p_bakery", { autonomyMode: "supervised" });
    await second.sweep();
    await vi.advanceTimersByTimeAsync(2 * HOLD_MS);
    expect([mode(), told()]).toEqual(["supervised", 2]);

    // Without a restart its own timer lets it count.
    chooseForProject(room, db, "p_bakery", { mergePolicy: "branch_only" });
    chooseForProject(room, db, "p_bakery", { mergePolicy: "auto_local" });
    second.waitForSettings();
    await vi.advanceTimersByTimeAsync(HOLD_MS - 100);
    expect(db.getProject("p_bakery")!.mergePolicy).toBe("branch_only");
    await vi.advanceTimersByTimeAsync(200);
    expect(db.getProject("p_bakery")!.mergePolicy).toBe("auto_local");
    second.dispose();
  });
});

describe("what he has set differently for one project", () => {
  const own = (b: Board, name: string) => b.project(name).ownSettings ?? [];

  it("stays through every choice for all, also after one that was the same", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "full_autonomous" });
    await b.later();
    await b.all({ autonomyMode: "full_autonomous" });
    await b.later();
    expect(b.modes()).toEqual(["full_autonomous", "full_autonomous", "full_autonomous"]);
    await b.all({ autonomyMode: "supervised" });
    expect(b.modes()).toEqual(["full_autonomous", "supervised", "supervised"]);
    expect(own(b, "bakery")).toEqual(["autonomyMode"]);
  });

  it("the same for the designs and for a single permission", async () => {
    const b = await startBoard();
    await b.rpc("updateProjectProfile", { ...bakery, designAutopilot: true });
    await b.rpc("updateProjectCapabilityPolicy", { ...bakery, policy: { allowComputerUse: false } });
    await b.later();
    for (const next of [true, false]) {
      await b.all({ designAutopilot: next, policy: { allowComputerUse: !next } });
      await b.later();
    }
    await b.all({ policy: { allowComputerUse: true } });
    await b.later();
    expect(b.names.map((name) => [b.project(name).designAutopilot, b.project(name).capabilityPolicy!.allowComputerUse])).toEqual([
      [true, false],
      [false, true],
      [false, true],
    ]);
  });

  it("a project in a mode of its own never gets more than that mode gives, and is no exception for it", async () => {
    const b = await startBoard("full_autonomous");
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "supervised" });
    const little = { defaultPermissionMode: "accept-edits", allowStagingDeploys: false, autoApproveSafeInteractions: false };
    const much = { defaultPermissionMode: "full", allowStagingDeploys: true, autoApproveSafeInteractions: true };
    await b.all({ policy: little });
    expect(b.project("bakery").capabilityPolicy).toMatchObject(little);
    await b.all({ policy: much });
    await b.later();
    expect(b.project("garden").capabilityPolicy).toMatchObject(much);
    expect(b.project("bakery").capabilityPolicy).toEqual(defaultCapabilityPolicyForMode("supervised"));
    expect(own(b, "bakery")).toEqual(["autonomyMode"]);
  });

  it("the usual value chosen there by himself, or made like the others, ends it", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "supervised" });
    expect(own(b, "bakery")).toEqual(["autonomyMode"]);
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "autopilot_gated" });
    expect(own(b, "bakery")).toEqual([]);
    await b.rpc("setProjectAutonomy", { projectId: "p_shop", autonomyMode: "supervised" });
    const { before } = await b.all({ autonomyMode: "autopilot_gated", exceptionsToo: true });
    expect(own(b, "shop")).toEqual([]);
    // Taking it back brings the mark again.
    await b.all({ back: before });
    expect(own(b, "shop")).toEqual(["autonomyMode"]);
    await b.all({ autonomyMode: "autopilot_gated", exceptionsToo: true });
    await b.later();
    await b.all({ autonomyMode: "supervised" });
    expect(b.modes()).toEqual(["supervised", "supervised", "supervised"]);
  });

  it("what differs in the data of an earlier version counts as his, once", async () => {
    const b = await startBoard();
    b.db.updateProjectProfile({ ...bakery, autonomyMode: "full_autonomous" });
    b.db.updateProjectProfile({ projectId: "p_shop", capabilityPolicy: { defaultPermissionMode: "accept-edits" } });
    await b.all({ autonomyMode: "full_autonomous" });
    await b.later();
    expect(b.names.map((name) => own(b, name))).toEqual([["autonomyMode"], [], ["defaultPermissionMode"]]);
    await b.all({ autonomyMode: "supervised", policy: { defaultPermissionMode: "auto" } });
    await b.later();
    expect(b.modes()).toEqual(["full_autonomous", "supervised", "supervised"]);
    expect(b.project("shop").ownPermissionMode).toBe("accept-edits");
    // Later on, a value that got there another way is no choice of his.
    b.db.updateProjectProfile({ projectId: "p_garden", autonomyMode: "autopilot_gated" });
    await b.all({ autonomyMode: "supervised" });
    expect(b.modes()).toEqual(["full_autonomous", "supervised", "supervised"]);
  });
});

describe("taking back a press", () => {
  it("leaves alone what stands there by another choice now", async () => {
    const b = await startBoard("full_autonomous");
    const press = await b.all({ autonomyMode: "autopilot_gated", policy: { allowComputerUse: false } });
    // From another window, or by a later press.
    await b.rpc("setProjectAutonomy", { ...bakery, autonomyMode: "supervised" });
    await b.all({ back: press.before });
    expect(b.modes()).toEqual(["supervised", "full_autonomous", "full_autonomous"]);
    expect(b.names.map((name) => b.db.getSavedPolicy(`p_${name}`))).toEqual([{}, {}, {}]);
    expect(b.project("bakery").ownSettings).toEqual(["autonomyMode"]);
  });

  it("also for the projects that come later, and for a choice that is still coming", async () => {
    const b = await startBoard("supervised");
    const press = await b.all({ autonomyMode: "autopilot_gated", designAutopilot: true });
    await b.all({ autonomyMode: "full_autonomous" });
    await b.all({ back: press.before });
    await b.later();
    expect(b.modes()).toEqual(["full_autonomous", "full_autonomous", "full_autonomous"]);
    expect(b.db.getChoiceForNewProjects()).toEqual({ autonomyMode: "full_autonomous" });
    expect(b.project("shop").designAutopilot).toBe(false);
  });

  it("a daily limit that has another value now stays, and the rest goes back", async () => {
    const b = await startBoard();
    const save = (input: object) => b.rpc("updateProjectBudgetPolicy", { ...bakery, ...input });
    await save({ budgetPolicy: { dailyTokenLimit: 5_000_000 } });
    const { before } = await save({ budgetPolicy: { dailyTokenLimit: null, hardPauseOnCap: true }, scheduledQaIntervalHours: 6 });
    await save({ budgetPolicy: { dailyTokenLimit: 2_000_000 } });
    await save(before as object);
    expect(b.project("bakery")).toMatchObject({
      budgetPolicy: { dailyTokenLimit: 2_000_000, hardPauseOnCap: false },
      scheduledQaIntervalHours: 0,
    });
  });

  it("refuses a value that a setting does not have", async () => {
    const b = await startBoard();
    const back = (now: unknown, value: unknown) => ({
      back: { projects: [{ ...bakery, changes: [{ setting: "mergePolicy", now, was: { value } }] }] },
    });
    await expect(b.all(back("branch_only", "everything"))).rejects.toThrow();
    await b.all(back("branch_only", "auto_local"));
    expect(b.project("bakery").mergePolicy).toBe("auto_local");
  });
});

describe("a daily limit that is used up already", () => {
  const used = (b: Board, tokens: number) =>
    b.db.upsertThreadTokenUsage({ ...bakery, threadId: "thr_used", totalTokens: tokens, inputTokens: tokens, updatedAt: Date.now() });
  const limit = { dailyTokenLimit: 1_000_000, hardPauseOnCap: true };
  const summaries = (b: Board) => b.db.getSnapshot().activity.map((a) => a.summary).join("\n");

  it("stops the project when he sets it, also after he had let it go on today, and taking it back lets it go on", async () => {
    const b = await startBoard();
    used(b, 3_000_000);
    const save = (input: object) => b.rpc("updateProjectBudgetPolicy", { ...bakery, ...input });
    await save({ budgetPolicy: { ...limit, dailyTokenLimit: 2_000_000 } });
    expect(b.project("bakery")).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    expect(summaries(b)).toContain("Today's budget is used up (150%), so the project was paused automatically.");

    await b.rpc("pauseOrResumeProject", { ...bakery, paused: false });
    expect(b.project("bakery").pausedByOwner).toBe(false);
    const { before } = await save({ budgetPolicy: { dailyTokenLimit: 1_000_000 } });
    expect(b.project("bakery").pauseReason).toBe("budget");
    await save(before as object);
    expect(b.project("bakery")).toMatchObject({ pausedByOwner: false, budgetPolicy: { dailyTokenLimit: 2_000_000 } });
  });

  it("a plan for a new goal waits as well", async () => {
    const b = await startBoard();
    used(b, 3_000_000);
    b.db.updateProjectProfile({ ...bakery, ultimateGoal: "Sell bread", budgetPolicy: limit });
    expect(await b.rpc("startGoalAutopilot", bakery)).toMatchObject({ status: "waits" });
    expect(b.project("bakery")).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
    expect(b.spawned).toEqual([]);
  });

  it("stops it when a step would start, and the step says why it waits", async () => {
    const b = await startBoard();
    used(b, 3_000_000);
    b.db.updateProjectProfile({ ...bakery, budgetPolicy: limit });
    const task = b.db.createTask({ ...bakery, title: "Build the oven page", ownerKind: "agent" });
    const waiting = await dispatchTaskStep(b.bb, b.db, task.id, { ownerExplicit: true });
    expect(b.spawned).toEqual([]);
    expect(waiting.startWait?.en).toContain("Today's budget of this project is used up");
    expect(b.project("bakery")).toMatchObject({ pausedByOwner: true, pauseReason: "budget" });
  });
});
