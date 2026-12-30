// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import type { ModelsChange } from "../src/server/rpc-contract";
import { HOLD_MS } from "../src/shared/held-action";
import { isSameSetting } from "../src/shared/press-order";
import type { BoardSnapshot, ReviewLane } from "../src/shared/ui-model";
import { letCount } from "./by-hand";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const pool = (model: string) => [{ providerId: "codex", model, reasoningLevel: "high", permissionMode: "auto" }];
const own = (model: string) => ({ modelMode: "custom", modelPool: pool(model) }) as const;

/** The real plugin with two projects, and three agents that have models of their own in the first one. */
async function startBoard() {
  const root = await mkdtemp(path.join(os.tmpdir(), "cc-undo-"));
  const { bb, harness } = createFakePluginHost({ pluginId: "executive-center", dataDir: root });
  await plugin(bb);
  cleanups.push(async () => {
    await harness.lifecycle.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const db = new ExecutiveCenterDb(bb.storage.database() as never);
  for (const id of ["alpha", "beta"]) db.updateProjectProfile({ projectId: id, name: id, autonomyMode: "autopilot_gated" });
  const agents = ["One", "Two", "Three"].map((name) => db.upsertSeat({ name, role: `Job ${name}`, ...own("gpt-6.3-astra") }).id);
  for (const seatId of agents) db.upsertProjectSeatOverride({ projectId: "alpha", seatId, ...own("gpt-6.3-nova") });
  db.updateProjectProfile({ projectId: "alpha", gmMode: "custom", gmModelPool: pool("gpt-6.3-nova") });
  db.updateProjectProfile({ projectId: "beta", ownModels: { on: true, pool: pool("gpt-6.3-astra") } });
  db.setAllProjectsGmDefault({ mode: "custom", modelPool: pool("gpt-6.3-nova") });
  const rpc = async (name: string, input: object) => (await harness.behavior.callRpc(name, input as never)) as { change: ModelsChange; before: object };
  /** Everything that decides which models are used. */
  const models = () => ({
    seats: db.listSeats().map((s) => [s.id, s.modelMode, s.modelPool, s.poolStrategy, s.permissionMode, s.providerId, s.model, s.reasoningLevel]),
    overrides: db.listProjectSeatOverrides().map(({ updatedAt: _, ...o }) => o),
    projects: db.listProjects().map((p) => [p.projectId, p.gmMode, p.gmModelPool, p.gmPoolStrategy, p.gmProviderId, p.gmModel, p.gmPermissionMode, p.ownModels ?? null]),
    managers: db.getAllProjectsGmDefault(),
  });
  return { counts: () => letCount(bb), db, rpc, models, agents, reopen: () => new ExecutiveCenterDb(bb.storage.database() as never) };
}

const everybody = (agents: string[]) => ({
  toHisList: {
    seats: agents,
    overrides: agents.map((seatId) => ({ projectId: "alpha", seatId })),
    managers: ["alpha"],
    projects: ["beta"],
    allManagers: true,
  },
});

describe("the models of several agents, changed with one press", () => {
  it.each([
    ["a copy from another project", "copyProjectModels", () => ({ fromProjectId: "beta", toProjectId: "alpha" })],
    ["all of them like the project", "changeModels", () => ({ likeProject: "alpha" })],
    ["his list for everybody", "changeModels", everybody],
    ["the models of one for all", "applySeatPoolToAll", () => ({ scope: "global", modelMode: "custom", modelPool: pool("gpt-6.3-luna") })],
    ["the models of one for all of a project", "applySeatPoolToAll", () => ({ scope: "project", projectId: "alpha", modelMode: "custom", modelPool: pool("gpt-6.3-luna") })],
  ] as const)("come back exactly as they were with one call, and forward again with the next: %s", async (_name, call, input) => {
    const b = await startBoard();
    const before = b.models();
    const { change } = await b.rpc(call, input(b.agents));
    const after = b.models();
    expect(after).not.toEqual(before);
    const { change: undone } = await b.rpc("changeModels", { back: change });
    expect(b.models()).toEqual(before);
    await b.rpc("changeModels", { back: undone });
    expect(b.models()).toEqual(after);
  });

  it("change completely or not at all, also when it goes wrong in the middle", async () => {
    const b = await startBoard();
    const before = b.models();
    const breakAt = (n: number) => {
      const real = ExecutiveCenterDb.prototype.upsertProjectSeatOverride;
      let calls = 0;
      vi.spyOn(ExecutiveCenterDb.prototype, "upsertProjectSeatOverride").mockImplementation(function (this: ExecutiveCenterDb, ...args) {
        calls += 1;
        if (calls === n) throw new Error("The disk is full");
        return real.apply(this, args);
      });
    };
    breakAt(3);
    await expect(b.rpc("changeModels", everybody(b.agents))).rejects.toThrow("The disk is full");
    expect(b.models()).toEqual(before);
    vi.restoreAllMocks();

    const { change } = await b.rpc("copyProjectModels", { fromProjectId: "beta", toProjectId: "alpha" });
    const copied = b.models();
    breakAt(2);
    await expect(b.rpc("changeModels", { back: change })).rejects.toThrow("The disk is full");
    expect(b.models()).toEqual(copied);
  });

  it("an undo leaves alone what somebody has changed since, and who is gone", async () => {
    const b = await startBoard();
    const before = b.models();
    const { change } = await b.rpc("changeModels", everybody(b.agents));
    const [first, second, third] = b.agents as [string, string, string];
    b.db.upsertSeat({ id: first, ...own("gpt-6.3-luna") });
    b.db.resetProjectSeatOverrides("alpha", second);
    b.db.setAllProjectsGmDefault({ mode: "inherit_exec" });
    // Something that the press has not touched may be different, and stays so.
    b.db.upsertSeat({ id: third, permissionMode: "accept-edits" });
    await b.rpc("changeModels", { back: { ...change, seats: [...change.seats, { ...change.seats[0]!, id: "seat_gone" }], projects: [...change.projects, { ...change.projects[0]!, projectId: "gone" }] } });
    const now = b.models();
    expect(b.db.getSeat(first)!.modelPool[0]!.model).toBe("gpt-6.3-luna");
    expect(b.db.getProjectSeatOverride("alpha", second)).toBeNull();
    expect(b.db.getAllProjectsGmDefault().mode).toBe("inherit_exec");
    expect(b.db.getSeat(third)).toMatchObject({ ...own("gpt-6.3-astra"), permissionMode: "accept-edits" });
    expect(now.overrides).toEqual(before.overrides.filter((o) => o.seatId !== second));
    expect(now.projects).toEqual(before.projects);
    expect(b.db.getProject("gone")).toBeNull();
  });
});

describe("a press about models", () => {
  const full = (model: string) => [{ providerId: "codex", model, reasoningLevel: "high", permissionMode: "full" }];

  /** Every one of them is allowed something else than those whose models it gets. */
  async function startWithExceptions() {
    const b = await startBoard();
    const [one, two, three] = b.agents as [string, string, string];
    const wide = b.db.upsertSeat({ name: "Wide", role: "Job Wide", modelMode: "custom", modelPool: full("gpt-6.3-luna"), permissionMode: "full" }).id;
    b.db.upsertSeat({ id: b.db.getGmSeat().id, permissionMode: "full" });
    b.db.upsertSeat({ id: one, permissionMode: "accept-edits" });
    b.db.upsertSeat({ id: two, permissionMode: "full" });
    b.db.upsertSeat({ id: three, permissionMode: "accept-edits" });
    b.db.upsertProjectSeatOverride({ projectId: "alpha", seatId: two, modelPool: full("gpt-6.3-nova"), permissionMode: "accept-edits" });
    b.db.upsertProjectSeatOverride({ projectId: "alpha", seatId: three, permissionMode: "full" });
    b.db.updateProjectProfile({ projectId: "alpha", gmPermissionMode: "full" });
    b.db.setAllProjectsGmDefault({ modelPool: full("gpt-6.3-nova"), permissionMode: "accept-edits" });
    const team = [...b.agents, wide];
    type Spec = ReturnType<ExecutiveCenterDb["resolveSeatExecutionSpec"]> | ReturnType<ExecutiveCenterDb["resolveGmExecutionSpec"]>;
    /** What a start would really allow, whichever of the models it takes. */
    const allowed = ({ choices, permissionMode }: Spec) => [...new Set([permissionMode, ...choices.map((c) => c.permissionMode ?? permissionMode)])].join(" or ");
    const permissions = () =>
      ["alpha", "beta"].map((id) => [allowed(b.db.resolveGmExecutionSpec("project", id)), ...team.map((seatId) => allowed(b.db.resolveSeatExecutionSpec(seatId, id)))]);
    return { ...b, wide, permissions };
  }
  const asHeSetThem = [
    ["full", "accept-edits", "accept-edits", "full", "full"],
    ["accept-edits", "accept-edits", "full", "accept-edits", "full"],
  ];

  it.each([
    ["the models of one for all", "applySeatPoolToAll", () => ({ scope: "global", modelMode: "custom", modelPool: full("gpt-6.3-luna") })],
    ["the models of one for all of a project", "applySeatPoolToAll", () => ({ scope: "project", projectId: "alpha", modelMode: "custom", modelPool: full("gpt-6.3-luna") })],
    ["all of them like the project", "changeModels", () => ({ likeProject: "alpha" })],
    ["a copy from a project where the manager may do less", "copyProjectModels", () => ({ fromProjectId: "beta", toProjectId: "alpha" })],
    ["a copy from a project where the manager may do more", "copyProjectModels", () => ({ fromProjectId: "alpha", toProjectId: "beta" })],
    ["his list for everybody", "changeModels", everybody],
    ["the managers like the general manager", "updateAllProjectsGmDefault", () => ({ mode: "inherit_exec" })],
    ["models of its own for one manager", "updateProjectProfile", () => ({ projectId: "beta", gmMode: "custom", gmModelPool: full("gpt-6.3-luna") })],
    ["one manager like the project", "updateProjectProfile", () => ({ projectId: "alpha", gmMode: "inherit", gmModelPool: [] })],
    ["one agent like the project", "upsertProjectSeatOverride", (agents: string[]) => ({ projectId: "alpha", seatId: agents[1], modelMode: "inherit" })],
    ["one manager for all", "applyProjectGmToAll", () => ({ gmMode: "custom", gmModelPool: full("gpt-6.3-luna") })],
  ] as const)("leaves what each of them may do as it stands, and so does the way back: %s", async (_name, call, input) => {
    const b = await startWithExceptions();
    expect(b.permissions()).toEqual(asHeSetThem);
    const before = b.models();
    const { change } = await b.rpc(call, input(b.agents));
    expect(b.models()).not.toEqual(before);
    expect(b.permissions()).toEqual(asHeSetThem);
    if (!change) return;
    await b.rpc("changeModels", { back: change });
    expect(b.models()).toEqual(before);
    expect(b.permissions()).toEqual(asHeSetThem);
  });

  it("after it he can still give all of them less: only a real exception stays one", async () => {
    const b = await startWithExceptions();
    const [one, two] = b.agents as [string, string];
    b.db.upsertProjectSeatOverride({ projectId: "alpha", seatId: b.wide, ...own("gpt-6.3-nova"), permissionMode: "full" });
    await b.rpc("changeModels", { likeProject: "alpha" });
    expect(b.db.listProjectSeatOverrides("alpha").map((o) => [o.seatId, o.permissionMode]).sort()).toEqual([[two, "accept-edits"], [b.agents[2], "full"]].sort());
    await b.rpc("upsertAgentSeat", { id: b.wide, permissionMode: "accept-edits" });
    expect(b.permissions().map((row) => row[4])).toEqual(["accept-edits", "accept-edits"]);
    expect(b.db.getProjectSeatOverride("alpha", one)).toBeNull();
  });

  it("when two projects become one, the agents of all projects may do there what they could", async () => {
    const b = await startWithExceptions();
    const itsOwn = b.db.upsertSeat({ name: "Local", role: "Job Local", scope: "project", projectId: "alpha", permissionMode: "full" }).id;
    b.db.upsertProjectSeatOverride({ projectId: "alpha", seatId: itsOwn, ...own("gpt-6.3-nova"), permissionMode: "accept-edits" });
    b.db.mergeProjects({ sourceProjectIds: ["alpha"], targetProjectId: "beta", mergeGoals: false, hideSources: true });
    expect(b.db.getProjectSeatOverride("beta", b.agents[2]!)?.modelMode).toBe("custom");
    expect(b.permissions()[1]).toEqual(asHeSetThem[1]);
    expect(b.db.resolveSeatExecutionSpec(itsOwn, "beta").permissionMode).toBe("accept-edits");
  });

  it("an agent hired like another one may do what that one may do in this project", async () => {
    const b = await startWithExceptions();
    await b.rpc("changeModels", { likeProject: "alpha" });
    const { seat } = b.db.hireProjectAgent({ projectId: "alpha", name: "Helper", role: "Helps", hireReason: "Much to do", hiredBy: "gm", modelInheritFromSeatId: b.agents[1]! });
    expect(b.db.resolveSeatExecutionSpec(seat.id, "alpha").permissionMode).toBe("accept-edits");
  });

  it("a permission that was saved without any effect does not begin to count with this version", async () => {
    const b = await startWithExceptions();
    const [one] = b.agents as [string];
    b.db.upsertProjectSeatOverride({ projectId: "alpha", seatId: one, modelMode: "inherit", modelPool: [], permissionMode: "full" });
    b.db.updateProjectProfile({ projectId: "beta", gmMode: "inherit", gmPermissionMode: "full" });
    b.db.setMeta("migrated_unused_permissions_v1", "");
    const again = b.reopen();
    expect(again.resolveSeatExecutionSpec(one, "alpha").permissionMode).toBe("accept-edits");
    expect(again.resolveGmExecutionSpec("project", "beta").permissionMode).toBe("accept-edits");
    expect(again.getProject("alpha")!.gmPermissionMode).toBe("full");
    // What he sets from now on counts, also after the next start.
    again.updateProjectProfile({ projectId: "beta", gmPermissionMode: "full" });
    expect(b.reopen().resolveGmExecutionSpec("project", "beta").permissionMode).toBe("full");
  });
});

describe("one choice for all projects", () => {
  it("is taken back everywhere or nowhere", async () => {
    const b = await startBoard();
    const modes = () => ["alpha", "beta"].map((id) => b.db.getProject(id)!.autonomyMode);
    const { before } = await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised" });
    expect(modes()).toEqual(["supervised", "supervised"]);
    const real = ExecutiveCenterDb.prototype.updateProjectProfile;
    let calls = 0;
    const broken = vi.spyOn(ExecutiveCenterDb.prototype, "updateProjectProfile").mockImplementation(function (this: ExecutiveCenterDb, ...args) {
      calls += 1;
      if (calls === 2) throw new Error("The disk is full");
      return real.apply(this, args);
    });
    await expect(b.rpc("setAllProjectsAutonomy", { back: before })).rejects.toThrow("The disk is full");
    broken.mockRestore();
    expect(modes()).toEqual(["supervised", "supervised"]);
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(modes()).toEqual(["autopilot_gated", "autopilot_gated"]);
  });
});

describe("a press that allows the team more, taken back", () => {
  type Board = Awaited<ReturnType<typeof startBoard>>;
  /** What holds, and what is still coming. */
  const rights = ({ db }: Board) => ({
    projects: db.listProjects().map((p) => [p.projectId, p.autonomyMode, p.autoAdvancePipeline, p.autopilotEnabled, db.getSavedPolicy(p.projectId), p.ownSettings]),
    later: db.getChoiceForNewProjects(),
    coming: db.listComingSettings().map(({ projectId, setting, value }) => [projectId, setting, value]),
  });
  type Press = [name: string, input: object];
  const one = (autonomyMode: string): Press => ["setProjectAutonomy", { projectId: "alpha", autonomyMode }];
  const all = (choice: object): Press => ["setAllProjectsAutonomy", choice];
  const may = (defaultPermissionMode: string): Press => ["updateProjectCapabilityPolicy", { projectId: "alpha", policy: { defaultPermissionMode } }];

  // What counted before, and the two presses.
  describe.each<[string, Press | null, Press, Press]>([
    ["more, then less", null, one("full_autonomous"), one("supervised")],
    ["less, then more", one("full_autonomous"), one("supervised"), one("full_autonomous")],
    ["more, then still more", null, one("autopilot_gated"), one("full_autonomous")],
    ["more for all, then less for one", null, all({ autonomyMode: "full_autonomous" }), one("supervised")],
    ["less for all, then more for one", all({ autonomyMode: "full_autonomous" }), all({ autonomyMode: "supervised" }), one("full_autonomous")],
    ["a wider permission, then a stricter one", may("accept-edits"), may("full"), may("accept-edits")],
    ["a wider permission for all, then a stricter one", null, all({ policy: { defaultPermissionMode: "full" } }), may("accept-edits")],
  ])("on the phone and on the computer: %s", (_name, start, first, second) => {
    it.each([
      ["the first one first", false, [0, 1]],
      ["the last one first", false, [1, 0]],
      ["the first one first, after it had counted", true, [0, 1]],
      ["the last one first, after it had counted", true, [1, 0]],
    ] as const)("both taken back, %s", async (_order, hasCounted, order) => {
      const b = await startBoard();
      await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised" });
      await b.counts();
      if (start) await b.rpc(...start);
      await b.counts();
      const before = rights(b);
      const pressed = [await b.rpc(...first)];
      if (hasCounted) await b.counts();
      pressed.push(await b.rpc(...second));
      const said = [];
      for (const n of order) said.push((await b.rpc("setAllProjectsAutonomy", { back: pressed[n]!.before })) as { hadCounted?: true });
      expect(rights(b)).toEqual(before);
      // He hears of the one that had counted, also when a newer one stood over it.
      const allowsMore = !JSON.stringify(first).includes("supervised");
      expect(said.some(({ hadCounted }) => hadCounted)).toBe(hasCounted && allowsMore);
      await b.counts();
      expect(rights(b)).toEqual(before);
    });
  });

  it("a choice that he makes again after an undo is a new one", async () => {
    const b = await startBoard();
    const less = await b.rpc(...one("supervised"));
    await b.rpc(...one("full_autonomous"));
    await b.rpc("setAllProjectsAutonomy", { back: less.before });
    await b.rpc(...one("supervised"));
    const more = await b.rpc(...one("full_autonomous"));
    await b.rpc("setAllProjectsAutonomy", { back: more.before });
    await b.counts();
    expect(b.db.getProject("alpha")!.autonomyMode).toBe("supervised");
  });

  it("an older wide choice that an undo brings back waits its whole time again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(async () => void vi.useRealTimers());
    const b = await startBoard();
    await b.rpc(...one("supervised"));
    await b.rpc(...one("full_autonomous"));
    vi.advanceTimersByTime(5_000);
    const { before } = await b.rpc(...one("supervised"));
    vi.advanceTimersByTime(5_000);
    await b.rpc("setAllProjectsAutonomy", { back: before });
    expect(b.db.nextComingSettingAt()).toBe(Date.now() + HOLD_MS);
    await b.counts();
    expect(b.db.getProject("alpha")!.autonomyMode).toBe("full_autonomous");
  });

  it("the answer says when it had counted meanwhile, and only then", async () => {
    const b = await startBoard();
    await b.rpc(...one("supervised"));
    const answers = [];
    const presses: [Press, waits: boolean][] = [[one("full_autonomous"), false], [one("full_autonomous"), true], [may("full"), true], [may("accept-edits"), true]];
    for (const [press, waits] of presses) {
      const { before } = await b.rpc(...press);
      if (waits) await b.counts();
      answers.push((await b.rpc("setAllProjectsAutonomy", { back: before })) as { hadCounted?: true });
      expect(b.db.getProject("alpha")!.autonomyMode).toBe("supervised");
    }
    // What allows less counts at once, and lets nothing pass that he would have liked to see.
    expect(answers.map(({ hadCounted }) => hadCounted ?? false)).toEqual([false, true, true, false]);
  });
});

describe("work that was handed to him only because he approves everything", () => {
  /** Finished work in alpha: with a manager, with the general manager, not looked at yet, and two that wait for him anyway. */
  async function finished() {
    const b = await startBoard();
    const add = (title: string, reviewLane: ReviewLane, isJudged = true) => {
      const { id } = b.db.createTask({ projectId: "alpha", title });
      b.db.updateTask(id, { stage: "review", reviewLane, reviewLaneEnteredAt: 1_000 }, "owner");
      if (isJudged) b.db.updateTask(id, { criticVerdict: "pass", criticSummary: "Fine." }, "owner");
      return id;
    };
    add("Basket", "gm_review");
    add("Search", "executive_review");
    add("Photos", "gm_review", false);
    add("Prices", "owner");
    const asked = add("Shop name", "owner", false);
    b.db.createEscalation({ projectId: "alpha", taskId: asked, level: "human", obstacleSummary: "Which name?" });
    const reviews = (board: Pick<BoardSnapshot, "tasks">) => board.tasks.map((t) => [t.title, t.stage, t.reviewLane, t.reviewLaneEnteredAt] as const).sort(([a], [b]) => a.localeCompare(b));
    /** What the page shows with the answer, before any later check. */
    const choose = async (name: string, input: object) => {
      const answer = (await b.rpc(name, input)) as unknown as { before: object; snapshot: BoardSnapshot };
      return { before: answer.before, reviews: reviews(answer.snapshot), his: answer.snapshot.tasks.filter((t) => t.reviewLane === "owner").length };
    };
    return { ...b, add, choose, reviews: () => reviews(b.db.getSnapshot()) };
  }

  it.each([
    ["one project", "setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised" }],
    ["all projects", "setAllProjectsAutonomy", { autonomyMode: "supervised" }],
  ] as const)("goes back with the undo at once, and what waited for him before stays his: %s", async (_name, call, input) => {
    const b = await finished();
    const before = b.reviews();
    const strict = await b.choose(call, input);
    expect(strict.his).toBe(5);
    expect((await b.choose("setAllProjectsAutonomy", { back: strict.before })).reviews).toEqual(before);
    // The same a second time: nothing of the first one is left.
    const again = await b.choose(call, input);
    expect(again.his).toBe(5);
    expect((await b.choose("setAllProjectsAutonomy", { back: again.before })).reviews).toEqual(before);
  });

  it("goes back when he chooses a looser mode, once that counts, with what was finished meanwhile", async () => {
    const b = await finished();
    const before = b.reviews();
    await b.choose("setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised" });
    b.add("Reviews", "owner", false);
    const loose = await b.choose("setProjectAutonomy", { projectId: "alpha", autonomyMode: "autopilot_gated" });
    expect(loose.his).toBe(6);
    await b.counts();
    const now = b.reviews();
    expect(now.filter(([title]) => title !== "Reviews")).toEqual(before);
    expect(now.find(([title]) => title === "Reviews")![2]).toBe("gm_review");
  });

  it("stays his when it came to him anew for another reason", async () => {
    const b = await finished();
    const { before } = await b.choose("setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised" });
    const basket = b.db.getSnapshot().tasks.find((t) => t.title === "Basket")!;
    b.db.updateTask(basket.id, { reviewLaneEnteredAt: Date.now() + 5 }, "owner");
    const after = await b.choose("setAllProjectsAutonomy", { back: before });
    expect(after.reviews.find(([title]) => title === "Basket")![2]).toBe("owner");
  });
});

describe("two presses on the same setting", () => {
  const touches = ["rights", "alpha"];
  const mode = (b: Awaited<ReturnType<typeof startBoard>>) => b.db.getProject("alpha")!.autonomyMode;

  it("the newer one stays, in whatever order they arrive", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised", press: { window: "w", n: 2, touches } });
    await expect(b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "full_autonomous", press: { window: "w", n: 1, touches } })).rejects.toThrow("newer press");
    expect(mode(b)).toBe("supervised");
    // Under another name, for all projects at once, it is still the same setting.
    await expect(b.rpc("setAllProjectsAutonomy", { autonomyMode: "full_autonomous", press: { window: "w", n: 1, touches: ["rights", null] } })).rejects.toThrow("newer press");
    expect(mode(b)).toBe("supervised");
    await b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "autopilot_gated", press: { window: "w", n: 3, touches } });
    await b.counts();
    expect(mode(b)).toBe("autopilot_gated");
  });

  it("others are not held up: another setting, another window, and a call without a press", async () => {
    const b = await startBoard();
    await b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised", press: { window: "w", n: 9, touches } });
    await b.rpc("updateProjectProfile", { projectId: "alpha", designAutopilot: false, press: { window: "w", n: 1, touches: ["designs", "alpha"] } });
    expect(b.db.getProject("alpha")!.designAutopilot).toBe(false);
    await b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "full_autonomous", press: { window: "the phone", n: 1, touches } });
    await b.counts();
    expect(mode(b)).toBe("full_autonomous");
    await b.rpc("setProjectAutonomy", { projectId: "alpha", autonomyMode: "supervised" });
    expect(mode(b)).toBe("supervised");
  });

  it("the press itself is not saved with the choice", async () => {
    const b = await startBoard();
    await b.rpc("setAllProjectsAutonomy", { autonomyMode: "supervised", press: { window: "the window of the owner", n: 1, touches: ["rights", null] } });
    expect(mode(b)).toBe("supervised");
    expect(b.db.getSnapshot().chosenForAll).toEqual({ autonomyMode: "supervised" });
  });

  it.each([
    [["rights", "alpha"], ["rights", "alpha", "allowComputerUse"], true],
    [["rights", null], ["rights", "alpha", "allowComputerUse"], true],
    [["rights", "alpha", "allowComputerUse"], ["rights", "alpha", "allowSandboxExec"], false],
    [["rights", "alpha"], ["rights", "beta"], false],
    [["rights", "alpha"], ["designs", "alpha"], false],
  ])("%j and %j: %s", (a, b, same) => {
    expect([isSameSetting(a, b), isSameSetting(b, a)]).toEqual([same, same]);
  });
});
