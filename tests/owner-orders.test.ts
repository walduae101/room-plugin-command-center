// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { ExecutiveCenterDb } from "../src/server/db";
import { createHeldActions } from "../src/server/held-actions";
import { checkOwnerDirectiveStopGuard } from "../src/server/owner-directives";
import { kickAutoSwarmQueue } from "../src/server/orchestrator";
import { askOrderChange, giveOrder, proposeOrders, putOrderAway, type ProposedOrder } from "../src/server/owner-orders";
import { UNDO_MS } from "../src/shared/held-action";
import { boardSnapshotSchema } from "../src/shared/model";
import { EXECUTIVE_SCOPE, isFinishedOrder, PROPOSAL_KEPT_MS } from "../src/shared/owner-order";

const nova = "proj_nova";
const realTimeout = setTimeout;
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise((done) => realTimeout(done, 25));
}

const running: Array<{ dispose(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-29T16:00:00Z") });
});
afterEach(() => {
  for (const held of running.splice(0)) held.dispose();
  vi.useRealTimers();
});

function newBoard({ spawn }: { spawn?: (args: { prompt?: string }) => Promise<unknown> } = {}) {
  let seq = 0;
  const spawned = vi.fn(spawn ?? (async () => makeThreadResponse({ id: `thr_${++seq}`, projectId: nova })));
  const sent = vi.fn(async (_: unknown) => ({ ok: true }));
  const { bb: room } = createFakePluginHost({
    pluginId: "executive-center",
    sdk: {
      threads: {
        spawn: spawned,
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: nova }),
        list: async () => [],
        send: sent,
        stop: async () => ({ ok: true }),
        update: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
      },
    } as never,
  });
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.setLocale("en");
  db.syncProjects([{ id: nova, name: "Nova" }, { id: "proj_other", name: "Other" }]);
  db.updateProjectProfile({ projectId: nova, gmThreadId: "thr_gm" });
  const toManager = vi.fn(async (_scope: string, _text: string): Promise<unknown> => undefined);
  const start = () => {
    let disposed = false;
    const held = createHeldActions(room, db, {
      isDisposed: () => disposed,
      handBack: async () => undefined,
      sendToManager: toManager,
      newProject: { describe: async () => ({ key: "x", projectId: null, label: "x" }), create: async () => undefined },
    });
    const plugin = {
      ...held,
      dispose() {
        disposed = true;
        held.dispose();
      },
    };
    running.push(plugin);
    return plugin;
  };
  const tasks = () => db.listProjectTasks(nova);
  const cards = () => db.getSnapshot().orders ?? [];
  const propose = (...orders: ProposedOrder[]) => proposeOrders(db, nova, orders);
  return { room, db, sent, spawned, toManager, held: start(), start, tasks, cards, propose };
}

const shop: ProposedOrder = {
  title: "Build the shop for honey",
  outcome: "People can choose honey and order it.",
  work: [
    { title: "The page with all kinds of honey", targetOutcome: "Every kind has a picture", description: "Use the pictures in assets/honey." },
    { title: "The basket", targetOutcome: "It keeps what was chosen", after: [1] },
    { title: "Questions and answers", targetOutcome: "Ten answers can be read" },
  ],
};

describe("an order that a manager proposes", () => {
  it("shows what he gets and its work, and creates nothing", () => {
    const b = newBoard();
    expect(b.propose(shop).refusal).toBeNull();
    const snapshot = b.db.getSnapshot();
    expect(snapshot.orders).toMatchObject([
      {
        scope: nova,
        projectId: nova,
        title: shop.title,
        outcome: shop.outcome,
        state: "proposed",
        work: shop.work!.map(({ title }) => ({ taskId: null, title, done: false })),
      },
    ]);
    expect(boardSnapshotSchema.safeParse(snapshot).error?.issues ?? []).toEqual([]);
    expect(b.tasks()).toEqual([]);
  });

  it("takes the place of the earlier ones in the same chat only", () => {
    const b = newBoard();
    proposeOrders(b.db, EXECUTIVE_SCOPE, [{ ...shop, projectId: nova, title: "From the Executive GM" }]);
    b.propose(shop, { ...shop, title: "Another way" });
    b.propose({ ...shop, title: "The new one" });
    expect(b.cards().map((o) => [o.scope, o.title])).toEqual([
      [nova, "The new one"],
      [EXECUTIVE_SCOPE, "From the Executive GM"],
    ]);
  });

  it("disappears when its tasks are done or gone, or after a week", () => {
    const b = newBoard();
    const [one, two] = ["Repair the menu", "Repair the search"].map((title) => b.db.createTask({ projectId: nova, title }));
    b.propose({ title: "Repair both", outcome: "Both work again", work: [{ taskId: one!.id }, { taskId: two!.id }] });
    b.db.updateTask(one!.id, { stage: "done" }, "owner");
    expect(b.cards()[0]?.work.map((w) => w.title)).toEqual(["Repair the search"]);
    b.db.deleteTask(two!.id);
    expect(b.cards()).toEqual([]);

    b.propose(shop);
    vi.setSystemTime(Date.now() + PROPOSAL_KEPT_MS + 61_000);
    expect(b.cards()).toEqual([]);
  });

  it.each<[string, ProposedOrder, RegExp]>([
    ["money", { ...shop, title: "Buy the yearly hosting plan" }, /^OWNER_GATE/],
    ["a release", { ...shop, work: [{ title: "Publish the app on Google Play", targetOutcome: "It is there" }] }, /^OWNER_GATE/],
    ["his keys", { ...shop, work: [{ title: "The new version", targetOutcome: "Replace the lost signing key and sign it" }] }, /^OWNER_GATE/],
    ["a priority code", { ...shop, title: "Do the P0 work of the shop" }, /^UNCLEAR.*P0/],
    ["a file name", { ...shop, outcome: "server.ts works again" }, /^UNCLEAR.*server\.ts/],
    ["records", { ...shop, work: [{ title: "Record the handover in the register", targetOutcome: "It is there" }] }, /records/],
    ["another project", { ...shop, projectId: "proj_other" }, /only propose orders for your own project/],
    ["nothing at all", { title: "Go on", outcome: "It goes on" }, /name its work/],
    ["a later piece first", { ...shop, work: [{ title: "The basket", targetOutcome: "Works", after: [1] }] }, /earlier work/],
    ["an unknown task", { ...shop, work: [{ taskId: "task_gone" }] }, /no task of this project/],
  ])("is refused with %s in it, and he sees nothing of it", (_, order, why) => {
    const b = newBoard();
    expect(b.propose(shop, order).refusal).toMatch(why);
    expect(b.cards()).toEqual([]);
  });

  it("is refused for a stopped project, for work that he holds and for work that is there already", () => {
    const b = newBoard();
    const task = b.db.createTask({ projectId: nova, title: "The basket" });
    expect(b.propose(shop).refusal).toMatch(`DUPLICATE_TASK`);
    expect(b.propose(shop).refusal).toContain(task.id);
    b.db.updateTask(task.id, { stage: "blocked", blockedKind: "owner_hold" }, "owner");
    expect(b.propose({ ...shop, work: [{ taskId: task.id }] }).refusal).toMatch(/^OWNER_STOPPED/);
    b.db.updateTask(task.id, { stage: "doing", blockedKind: "none" }, "owner");
    expect(b.propose({ ...shop, work: [{ taskId: task.id }] }).refusal).toMatch(/under way/);
    b.db.updateProjectProfile({ projectId: nova, pausedByOwner: true });
    expect(b.propose(shop).refusal).toMatch(/^PROJECT_STOPPED/);
  });

  it("comes in his language and with Western digits", () => {
    const b = newBoard();
    b.db.setLocale("ar");
    expect(b.propose(shop).refusal).toMatch(/^LANGUAGE/);
    expect(
      b.propose({ title: "جهّز ٣ ألعاب", outcome: "تلعب ٣ ألعاب كاملة", work: [{ title: "لعبة الذاكرة", targetOutcome: "تعمل" }] }).refusal,
    ).toBeNull();
    expect(b.cards()).toMatchObject([{ title: "جهّز 3 ألعاب", outcome: "تلعب 3 ألعاب كاملة" }]);
  });
});

describe("an order that he gives", () => {
  const press = async (b: ReturnType<typeof newBoard>, id = b.cards()[0]!.id) => {
    expect((await b.held.hold({ kind: "give_order", id })).outcome).toBe("held");
    return id;
  };

  it("creates its work, lets one agent begin and queues the rest behind it", async () => {
    const b = newBoard();
    b.propose(shop, { ...shop, title: "Another way" });
    await press(b);
    await pass(UNDO_MS - 100);
    expect(b.tasks()).toEqual([]);
    expect(b.spawned).not.toHaveBeenCalled();
    await pass(1_200);
    await vi.waitFor(() => expect(b.cards()).toMatchObject([{ state: "given" }]));

    const [page, basket, answers] = shop.work!.map(({ title }) => b.tasks().find((t) => t.title === title)!);
    expect(page).toMatchObject({ stage: "doing", description: "Use the pictures in assets/honey.", priority: 1 });
    expect(basket).toMatchObject({ stage: "backlog", dependsOn: [page!.id], startWait: { code: "waiting_tasks", asked: true } });
    // It starts by itself, also in a project where the team waits for him: he has asked for it.
    if (answers!.stage !== "doing") expect(answers!.startWait?.asked).toBe(true);
    // His order was his yes to all of it, so none of it asks him again.
    expect(b.db.getProject(nova)!.autonomyMode).toBe("supervised");
    b.db.updateTask(page!.id, { stage: "done" }, "owner");
    await kickAutoSwarmQueue(b.room, b.db, nova);
    expect(b.tasks().map((t) => t.startWait?.code)).not.toContain("owner_start");
    expect(b.db.getTask(basket!.id)!.stage).toBe("doing");
    // The other offer was an alternative to this one.
    expect(b.cards().map((o) => o.title)).toEqual([shop.title]);
    const said = JSON.stringify(b.sent.mock.calls);
    expect(said).toContain("give_order");
    expect(said).toContain("Do not create or start them again");
  });

  it("leaves the offers for other projects where they are, also when he closes one", async () => {
    const b = newBoard();
    b.db.updateProjectProfile({ projectId: "proj_other", gmThreadId: "thr_other" });
    const [own, way, other, words] = [
      { ...shop, projectId: nova },
      { title: "Another way", outcome: "People buy honey at a stall", projectId: nova, work: [{ title: "The stall", targetOutcome: "It stands" }] },
      { ...shop, projectId: "proj_other", title: "For the other project" },
      { title: "Think up three games", outcome: "You choose one of them", message: "Suggest three games." },
    ];
    const titles = () => b.cards().map((o) => o.title);
    expect(proposeOrders(b.db, EXECUTIVE_SCOPE, [own, way, other]).refusal).toBeNull();
    await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.cards().find((o) => o.title === shop.title)?.state).toBe("given"));
    expect(titles()).toEqual([shop.title, "For the other project"]);

    // A new round of offers: a closed one, and one that is only a message, take the others along just as little.
    expect(proposeOrders(b.db, EXECUTIVE_SCOPE, [way, other, words]).refusal).toBeNull();
    putOrderAway(b.db, b.cards().find((o) => o.title === way.title)!.id);
    expect(titles()).toEqual(["For the other project", words.title, shop.title]);
    await press(b, b.cards().find((o) => o.title === words.title)!.id);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(titles()).toEqual(["For the other project", shop.title]));
  });

  it("creates nothing twice when the plugin restarts in the middle", async () => {
    // The first start gets no answer any more: the plugin ends while it waits.
    let starts = 0;
    const b = newBoard({
      spawn: async () => (++starts === 1 ? new Promise(() => {}) : makeThreadResponse({ id: `thr_${starts}`, projectId: nova })),
    });
    b.propose(shop);
    await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.tasks()).toHaveLength(3));
    expect(b.cards()).toMatchObject([{ state: "giving" }]);
    b.held.dispose();
    b.start();
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.cards()).toMatchObject([{ state: "given" }]));
    expect(b.tasks()).toHaveLength(3);
  });

  it("uses the task that its manager has created in the meantime", async () => {
    const b = newBoard();
    b.propose(shop);
    const twin = b.db.createTask({ projectId: nova, title: "The basket" });
    await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.cards()).toMatchObject([{ state: "given" }]));
    expect(b.tasks()).toHaveLength(3);
    expect(b.cards()[0]!.work[1]!.taskId).toBe(twin.id);
  });

  it("starts nothing in a project that he has stopped since, and says why", async () => {
    const b = newBoard();
    b.propose(shop);
    await press(b);
    b.db.updateProjectProfile({ projectId: nova, pausedByOwner: true });
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toMatchObject([{ state: "failed", error: /stopped/ }]));
    expect(b.tasks()).toEqual([]);
    expect(b.db.getProject(nova)?.pausedByOwner).toBe(true);
  });

  it("stays when a new proposal arrives while he can still take it back", async () => {
    const b = newBoard();
    b.propose(shop);
    await press(b);
    b.propose({ title: "Something else", outcome: "Other things", work: [{ title: "The other thing", targetOutcome: "There" }] });
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.cards().find((o) => o.title === shop.title)?.state).toBe("given"));
    expect(b.tasks().map((t) => t.title)).toContain("The basket");
  });

  it("tells how far it has come, and a manager may not stop its work again", async () => {
    const b = newBoard();
    b.propose(shop);
    await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.cards()).toMatchObject([{ state: "given" }]));
    const guard = checkOwnerDirectiveStopGuard(b.db, { taskId: b.tasks()[0]!.id });
    expect(guard.blocked).toBe(true);
    const elsewhere = b.db.createTask({ projectId: nova, title: "Not ordered" });
    expect(checkOwnerDirectiveStopGuard(b.db, { taskId: elsewhere.id }).blocked).toBe(false);

    const ordered = b.cards()[0]!.work.map((w) => w.taskId!);
    b.db.updateTask(ordered[0]!, { stage: "done" }, "owner");
    expect(b.cards()[0]!.work.map((w) => w.done)).toEqual([true, false, false]);
    for (const id of ordered) b.db.updateTask(id, { stage: "done" }, "owner");
    expect(isFinishedOrder(b.cards()[0]!)).toBe(true);
    putOrderAway(b.db, b.cards()[0]!.id);
    expect(b.cards()).toEqual([]);
  });

  it("without work goes to the manager in its own words, once", async () => {
    const b = newBoard();
    b.propose({ title: "Think up three games", outcome: "You choose one of them", message: "Suggest three games for Nova." });
    const id = await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.toManager.mock.calls).toEqual([[nova, "Suggest three games for Nova."]]));
    expect(b.cards()).toEqual([]);
    expect(b.tasks()).toEqual([]);
    await giveOrder(b.room, b.db, id, Date.now(), b.toManager);
    expect(b.toManager).toHaveBeenCalledTimes(1);
  });

  it("comes back with the reason when the manager cannot be reached", async () => {
    const b = newBoard();
    b.toManager.mockRejectedValueOnce(new Error("offline"));
    b.propose({ title: "Think up three games", outcome: "You choose one", message: "Suggest three." });
    await press(b);
    await pass(UNDO_MS + 1_100);
    await vi.waitFor(() => expect(b.db.listHeldActions()).toMatchObject([{ state: "failed" }]));
    expect(b.cards()).toMatchObject([{ state: "proposed" }]);
  });

  it("goes back to the manager with his words when he wants it otherwise", async () => {
    const b = newBoard();
    b.propose(shop);
    await askOrderChange(b.db, b.cards()[0]!.id, "Without the basket", b.toManager);
    expect(b.toManager.mock.calls[0]![1]).toContain("Without the basket");
    expect(b.toManager.mock.calls[0]![1]).toContain(shop.title);
    expect(b.cards()).toMatchObject([{ changeAsked: true, state: "proposed" }]);
  });
});
