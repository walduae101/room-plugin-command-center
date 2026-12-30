// @vitest-environment node
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { bootstrapGoalPlan } from "../src/server/goal-planner";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { synthesizeTop3Fallback } from "../src/server/escalations";
import { syncProjectMemory } from "../src/server/project-memory";

const GOAL = [
  "الرؤية العامة:",
  "بناء وتطوير إضافة Executive Center لتصبح مركز قيادة تنفيذياً",
  "المحاور الأساسية:",
  "إدارة عدة مشاريع بالتوازي",
].join("\n");

const PLAN = {
  milestones: [
    {
      title: "M1",
      description: "d",
      tasks: [{ title: "Real task", targetOutcome: "o", riskLevel: "low", subtasks: ["a", "b"] }],
    },
  ],
};

function setup() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_x", name: "X" }]);
  return db;
}

describe("AI calls fail over across models and never split the goal line by line", () => {
  it("retries the goal breakdown on the next model after a 429", async () => {
    const db = setup();
    const models: Array<string | undefined> = [];
    const complete = vi.fn(async (args: { model?: string }) => {
      models.push(args.model);
      if (models.length === 1) throw new Error("429 You've hit your usage limit");
      return PLAN;
    });
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };

    const res = await bootstrapGoalPlan(room as never, db, { projectId: "proj_x", goal: GOAL });

    expect(res.usedAi).toBe(true);
    expect(res.createdTasks).toBe(1);
    expect(models.length).toBe(2);
    expect(models[0]).toBeTruthy();
    expect(models[1]).toBeTruthy();
    expect(models[1]).not.toBe(models[0]);
  });

  it.each([
    ["en", GOAL, "in English", /^[A-Za-z]/],
    ["ar", "Ship a booking app for my aunt", "in Arabic", /^[\u0600-\u06ff]/],
  ] as const)("names the planned work in everyday words of the board's language (%s), not in that of his sentence", async (locale, goal, asked, letters) => {
    const db = setup();
    db.setLocale(locale);
    const complete = vi.fn(async (_: { prompt: string }) => {
      throw new Error("429 rate limit");
    });
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };

    await bootstrapGoalPlan(room as never, db, { projectId: "proj_x", goal });

    expect(complete.mock.calls[0]![0].prompt.split("\n")[0]).toContain(asked);
    const { tasks, milestones } = db.getSnapshot();
    for (const { title } of [...tasks, ...milestones]) {
      expect(title).toMatch(letters);
      expect(title).not.toMatch(/تحقق|أدلة|معايير|نطاق|verif|evidence|criteria|scope|deliverable/i);
    }
  });

  it("uses the generic Plan/Build/Verify chain when every model fails", async () => {
    const db = setup();
    const complete = vi.fn(async () => {
      throw new Error("429 rate limit");
    });
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };

    const res = await bootstrapGoalPlan(room as never, db, { projectId: "proj_x", goal: GOAL });

    expect(res.usedAi).toBe(false);
    expect(complete.mock.calls.length).toBeGreaterThan(1);
    const titles = db.getSnapshot().tasks.filter((t) => t.projectId === "proj_x").map((t) => t.title);
    expect(titles).toHaveLength(3);
    for (const line of GOAL.split("\n")) {
      expect(titles).not.toContain(line);
    }
  });

  it("never calls the default model when the Strict Allowlist has no healthy model", async () => {
    const db = setup();
    db.setSmartHarnessPolicy({
      autoModelPlanMode: "strict_allowlist",
      autoModelPlan: [{ providerId: "codex", model: "gpt-6.3-astra", reasoningEffort: "auto", enabled: true }],
    });
    db.upsertProviderHealth({ providerId: "codex", status: "blocked", resetsAtMs: Date.now() + 600_000 });
    const complete = vi.fn(async () => PLAN);
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };

    const res = await bootstrapGoalPlan(room as never, db, { projectId: "proj_x", goal: GOAL });

    expect(complete).not.toHaveBeenCalled();
    expect(res.usedAi).toBe(false);
    expect(db.getSnapshot().tasks.filter((t) => t.projectId === "proj_x")).toHaveLength(3);
  });

  it("never calls the default model when every AI service provider is blocked", async () => {
    const db = setup();
    for (const providerId of ["codex", "claude-code", "acp-antigravity"]) {
      db.upsertProviderHealth({ providerId, status: "blocked", resetsAtMs: Date.now() + 600_000 });
    }
    const complete = vi.fn(async () => PLAN);
    const room = { log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, experimental_aiServices: { complete } };

    const res = await bootstrapGoalPlan(room as never, db, { projectId: "proj_x", goal: GOAL });

    expect(complete).not.toHaveBeenCalled();
    expect(res.usedAi).toBe(false);
  });
});

describe("every plugin AI caller fails over to the next model after a 429 (T7)", () => {
  function failoverRoom(result: unknown) {
    const models: Array<string | undefined> = [];
    const complete = vi.fn(async (args: { model?: string }) => {
      models.push(args.model);
      if (models.length === 1) throw new Error("429 You've hit your usage limit");
      return result;
    });
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      experimental_aiServices: { complete },
      sdk: {
        threads: {
          list: vi.fn(async () => ({ items: [] })),
          stop: vi.fn(async () => undefined),
          get: vi.fn(async () => null),
          output: vi.fn(async () => ({ output: "" })),
        },
        projects: {
          promptHistory: vi.fn(async () => [
            { id: "p1", createdAt: 1, input: [{ type: "text", text: "Keep Western digits everywhere" }] },
          ]),
        },
      },
    };
    const expectFailover = () => {
      expect(models.length).toBeGreaterThanOrEqual(2);
      expect(models[0]).toBeTruthy();
      expect(models[1]).toBeTruthy();
      expect(models[1]).not.toBe(models[0]);
    };
    return { room, expectFailover };
  }

  it("AI Critic", async () => {
    const db = setup();
    const task = db.createTask({ projectId: "proj_x", title: "Fix it", riskLevel: "low" });
    db.addEvidence({ taskId: task.id, kind: "report", summary: "Tests pass." });
    const { room, expectFailover } = failoverRoom({ verdict: "pass", confidence: 95, summary: "ok", gaps: [] });

    const decision = await evaluateTaskWithCritic(room as never, db, db.getTask(task.id)!);

    expectFailover();
    expect(decision.verdict).toBe("pass");
  });

  it("Research fallback synthesis", async () => {
    const db = setup();
    const task = db.createTask({ projectId: "proj_x", title: "Blocked", riskLevel: "low" });
    const esc = db.createEscalation({
      projectId: "proj_x",
      taskId: task.id,
      level: "human",
      obstacleSummary: "Needs a key",
    });
    const { room, expectFailover } = failoverRoom({ solutions: [] });

    await synthesizeTop3Fallback(room as never, db, esc.id);

    expectFailover();
  });

  it("Project memory synthesis", async () => {
    const db = setup();
    const { room, expectFailover } = failoverRoom({
      achievedWork: ["Shipped goal planner"],
      architectureNotes: [],
      userPreferences: [],
      doNotBreak: [],
    });

    const mem = await syncProjectMemory(room as never, db, "proj_x", { force: true });

    expectFailover();
    expect(mem.achievedWork).toContain("Shipped goal planner");
  });
});
