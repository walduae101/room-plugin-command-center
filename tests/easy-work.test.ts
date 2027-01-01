// @vitest-environment node
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import { ExecutiveCenterDb } from "../src/server/db";
import { easyWorkMode } from "../src/server/easy-work";
import { followClearResults } from "../src/server/model-results";
import { clearProviderHealthRotationCooldowns, dispatchTaskStep, handleThreadEvent } from "../src/server/orchestrator";
import { clearAccountTelemetryStateForTest, discoverAllProviderCatalogs } from "../src/server/provider-telemetry";
import { recordChangeRequest } from "../src/server/review-rounds";
import { DEFAULT_SMART_HARNESS_POLICY, sanitizeSmartHarnessPolicy, type RiskLevel } from "../src/shared/ui-model";
import { ownerEntry, providersDouble, REAL_MODELS } from "./models-fixture";

const MIN = 60_000;
const ASTRA = "codex/gpt-6.3-astra";
const OPUS = "claude-code/claude-opus-5-6";
/** The list of an owner who gives every model its highest effort. */
const LIST = [ownerEntry("codex", "gpt-6.3-astra", "ultra"), ownerEntry("claude-code", "claude-opus-5-6", "ultracode")];
const IMPLEMENT = 1;

afterEach(() => {
  clearAccountTelemetryStateForTest();
  clearProviderHealthRotationCooldowns();
  vi.useRealTimers();
});

async function board(policy: Parameters<ExecutiveCenterDb["setSmartHarnessPolicy"]>[0] = {}) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Shop", kind: "standard" }]);
  db.updateProjectProfile({ projectId: "p1", autonomyMode: "full_autonomous", status: "active" });
  db.setSmartHarnessPolicy({ autoModelPlanMode: "strict_allowlist", autoModelPlan: LIST, modelOrder: "strongest", lighterEasyWork: true, ...policy });
  const started: string[] = [];
  const room = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    realtime: { publish() {} },
    sdk: {
      threads: {
        spawn: async (args: { providerId?: string; model?: string; reasoningLevel?: string }) => {
          started.push(`${args.providerId}/${args.model} ${args.reasoningLevel}`);
          return { id: `thr_${started.length}`, environmentId: "env_1" };
        },
        get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", archivedAt: null, deletedAt: null }),
        list: async () => [],
        stop: async () => undefined,
        send: async () => undefined,
        archive: async () => undefined,
        update: async () => undefined,
        output: async () => ({ output: "" }),
        timeline: async () => ({ rows: [] }),
        events: { list: async () => [] },
        interactions: { list: async () => [] },
      },
      plugins: { callRpc: async () => null },
      system: { usageLimits: async () => ({}), config: async () => null, updateGeneralSettings: async () => ({}) },
      providers: providersDouble({ offered: REAL_MODELS }),
      projects: { list: async () => [] },
    },
  } as unknown as RoomPluginApi;
  await discoverAllProviderCatalogs(room, db);
  for (const providerId of ["codex", "claude-code"]) {
    db.upsertProviderHealth({ providerId, status: "allowed", usedPercent: 10, resetsAtMs: null, windows: [], ready: true });
  }
  const task = (riskLevel: RiskLevel, subtasks: string[] = ["Change the word"]) => {
    const made = db.createTask({ projectId: "p1", title: `Task ${riskLevel}`, riskLevel, assignedSeatId: "seat_builder", useSwarm: true });
    for (const title of subtasks) db.createSubtask({ taskId: made.id, title });
    return made;
  };
  const handIn = (taskId: string) => db.addEvidence({ taskId, authorSeatId: "seat_builder", kind: "report", summary: "Ready", details: "Done and tried" });
  const sendBack = (taskId: string) => {
    recordChangeRequest(db, taskId, "critic", { summary: "It fails for an empty list", details: "" });
    db.updateTask(taskId, { autoRevisionCount: 1 });
  };
  const start = async (taskId: string, stepIndex = IMPLEMENT) => {
    await dispatchTaskStep(room, db, taskId, { stepIndex, force: true });
    return started.at(-1);
  };
  return { db, room, started, task, start, handIn, sendBack };
}

describe("easy work takes less effort the first time", () => {
  const work = (more: object = {}) => ({ riskLevel: "low" as RiskLevel, subtaskCount: 2, cameBack: false, ...more });
  const on = { lighterEasyWork: true };

  it("only small work with little risk, and only while the owner wants it", () => {
    expect(easyWorkMode(on, work())).toBe("light");
    expect(easyWorkMode(on, work({ cameBack: true }))).toBe("full");
    expect(easyWorkMode(on, work({ subtaskCount: 3 }))).toBeNull();
    for (const riskLevel of ["medium", "high", "critical"] as const) {
      expect(easyWorkMode(on, work({ riskLevel }))).toBeNull();
      expect(easyWorkMode(on, work({ riskLevel, cameBack: true }))).toBeNull();
    }
    expect(easyWorkMode({ lighterEasyWork: false }, work())).toBeNull();
    expect(DEFAULT_SMART_HARNESS_POLICY.lighterEasyWork).toBe(false);
    expect(sanitizeSmartHarnessPolicy({ lighterEasyWork: true }).lighterEasyWork).toBe(true);
  });

  it("starts at medium effort with the owner's first model, also for the step that changes files", async () => {
    const { task, start } = await board();
    expect(await start(task("low").id)).toBe(`${ASTRA} medium`);
  });

  it("goes on with the first model and full effort once it came back", async () => {
    const { task, start, handIn, sendBack } = await board();
    const { id } = task("low");
    await start(id);
    handIn(id);
    sendBack(id);
    expect(await start(id)).toBe(`${ASTRA} ultra`);
  });

  it("gives full effort also when the owner's list asks for less, once it came back", async () => {
    const { task, start, handIn, sendBack } = await board({ autoModelPlan: [ownerEntry("codex", "gpt-6.3-astra", "low")] });
    const { id } = task("low");
    // Light never raises an effort.
    expect(await start(id)).toBe(`${ASTRA} low`);
    handIn(id);
    sendBack(id);
    expect(await start(id)).toBe(`${ASTRA} ultra`);
  });

  it("changes nothing for other work, nor when it is off", async () => {
    const { task, start } = await board();
    expect(await start(task("medium").id)).toBe(`${ASTRA} ultra`);
    expect(await start(task("low", ["One", "Two", "Three"]).id)).toBe(`${ASTRA} ultra`);
    const off = await board({ lighterEasyWork: false });
    expect(await off.start(off.task("low").id)).toBe(`${ASTRA} ultra`);
  });
});

describe("what became of a model's work", () => {
  const result = (db: ExecutiveCenterDb, model: string, risk?: RiskLevel) => db.getModelOutcomeStatsMap(null, 14, risk).get(model);

  it("counts work that came back against the model that did it, and accepted work for the next one", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-30T08:00:00Z"), toFake: ["Date"] });
    const { db, task, start, handIn, sendBack } = await board();
    const { id } = task("medium");
    await start(id);
    vi.setSystemTime(Date.now() + 20 * MIN);
    handIn(id);
    sendBack(id);
    expect(result(db, ASTRA)).toMatchObject({ passed: 0, revised: 1, counted: 1, rate: 0 });

    vi.setSystemTime(Date.now() + MIN);
    await start(id);
    vi.setSystemTime(Date.now() + 10 * MIN);
    handIn(id);
    db.updateTask(id, { stage: "done" });
    expect(result(db, ASTRA)).toMatchObject({ passed: 1, revised: 1, counted: 2, rate: 0.5 });
    // Closed once more: nothing new was done.
    db.updateTask(id, { stage: "review" });
    db.updateTask(id, { stage: "done" });
    expect(result(db, ASTRA)?.counted).toBe(2);
  });

  it("keeps how long it took, and tells the risks apart", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-30T08:00:00Z"), toFake: ["Date"] });
    const { db, task, start, handIn } = await board();
    const { id } = task("high");
    await start(id);
    vi.setSystemTime(Date.now() + 7 * MIN);
    handIn(id);
    vi.setSystemTime(Date.now() + 30 * MIN);
    db.updateTask(id, { stage: "done" });
    const rows = (db as unknown as { db: Database.Database }).db.prepare("SELECT outcome, duration_ms FROM model_outcomes").all();
    expect(rows).toEqual([{ outcome: "passed", duration_ms: 7 * MIN }]);
    expect(result(db, ASTRA, "high")?.passed).toBe(1);
    expect(result(db, ASTRA, "low")).toBeUndefined();
  });

  it("a used-up quota says nothing about the model, a crash does", async () => {
    const { db, room, task, start } = await board();
    const quota = task("medium");
    await start(quota.id);
    await handleThreadEvent(room, db, "failed", db.getTask(quota.id)!.activeThreadId!, "You've hit your usage limit. Resets at 5pm.");
    expect(result(db, ASTRA)).toBeUndefined();

    const crash = await board();
    const { id } = crash.task("medium");
    await crash.start(id);
    await handleThreadEvent(crash.room, crash.db, "failed", crash.db.getTask(id)!.activeThreadId!, "The build script crashed.");
    expect(result(crash.db, ASTRA)).toMatchObject({ failed: 1, counted: 1 });
  });

  it("work that nobody handed in is no result", async () => {
    const { db, task, start } = await board();
    const { id } = task("medium");
    await start(id);
    db.updateTask(id, { stage: "done" });
    expect(result(db, ASTRA)).toBeUndefined();
  });

  it("two neighbours change places on a clear difference, and nobody goes further", () => {
    const of = (passed: number, revised: number) => ({ passed, revised, failed: 0, counted: passed + revised, rate: passed / (passed + revised) });
    const list = ["a", "b", "c"].map((model, i) => ({ score: 300 - i * 100, entry: { providerId: "x", model } }));
    const order = (results: Record<string, ReturnType<typeof of>>) =>
      followClearResults(list, new Map(Object.entries(results).map(([k, v]) => [`x/${k}`, v]))).map((s) => s.entry.model).join("");
    expect(order({ a: of(5, 7), b: of(10, 2) })).toBe("bac");
    expect(order({ a: of(5, 7), b: of(6, 6) })).toBe("abc");
    expect(order({ a: of(5, 7), b: of(8, 1) })).toBe("abc");
    expect(order({ a: of(5, 7), b: of(5, 7), c: of(12, 0) })).toBe("acb");
    expect(order({ a: of(2, 10), b: of(6, 6), c: of(12, 0) })).toBe("bac");
  });

  it("the order follows results only of work with the same risk", async () => {
    const { db, task } = await board({ modelOrder: "own" });
    const first = (riskLevel: RiskLevel) =>
      selectAdaptiveModelCandidates(db, { seatId: "seat_builder", projectId: "p1", riskLevel, attemptIndex: 0 }).candidates[0]!;
    const before = `${first("medium").providerId}/${first("medium").model}`;
    const other = before === ASTRA ? OPUS : ASTRA;
    const { id } = task("medium");
    for (let i = 0; i < 12; i += 1) {
      db.recordModelOutcome({ projectId: "p1", taskId: id, seatId: "seat_builder", modelKey: before, outcome: i < 3 ? "passed" : "revised" });
      db.recordModelOutcome({ projectId: "p1", taskId: id, seatId: "seat_builder", modelKey: other, outcome: "passed" });
    }
    const hardBefore = first("high").model;
    expect(`${first("medium").providerId}/${first("medium").model}`).toBe(other);
    expect(first("high").model).toBe(hardBefore);
  });
});
