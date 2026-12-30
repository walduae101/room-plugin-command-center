import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";

vi.mock("../src/server/orchestrator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/server/orchestrator")>();
  return {
    ...actual,
    ensureProjectGmThread: vi.fn(async () => ({ threadId: "thr_gm_sup" })),
    ensureAgentSeatThread: vi.fn(async () => undefined),
    kickAutoSwarmQueue: vi.fn(async () => []),
  };
});

const {
  GM_SUPERVISION_RETRY_MS,
  clearTeamOrchestratorState,
  keepTeamActiveAndCollaborating,
} = await import("../src/server/team-orchestrator");
const { runWatchdogSweep } = await import("../src/server/watchdog");

const SECRET = "sk-abcdefghijklmnopqrstuvwxyz123456";

function makeRoom(send: (args: unknown) => Promise<unknown>) {
  return {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: { list: vi.fn(async () => []) },
      threads: {
        send: vi.fn(send),
        get: vi.fn(async () => ({ status: "idle" })),
      },
    },
  } as any;
}

function makeDb(projectIds: string[]) {
  const sqlite = new Database(":memory:");
  const db = new ExecutiveCenterDb(sqlite);
  db.syncProjects(projectIds.map((id) => ({ id, name: id, kind: "standard" })));
  for (const projectId of projectIds) {
    db.updateProjectProfile({ projectId, autonomyMode: "full_autonomous", status: "active" });
    db.createTask({ projectId, title: "Pending work", useSwarm: false });
  }
  return { sqlite, db };
}

/** Makes db.getSnapshot throw only when called from breakAutonomousProjectDeadlock. */
function failDeadlockBreakerReads(db: ExecutiveCenterDb, error: Error) {
  const original = db.getSnapshot.bind(db);
  let throws = 0;
  vi.spyOn(db, "getSnapshot").mockImplementation(() => {
    if (new Error().stack?.includes("breakAutonomousProjectDeadlock")) {
      throws += 1;
      throw error;
    }
    return original();
  });
  return () => throws;
}

afterEach(async () => {
  clearTeamOrchestratorState();
  await Promise.resolve();
});

describe("T4: GM supervision send failure", () => {
  it("logs the redacted reason and retries after a short window, not a full cooldown", async () => {
    const { sqlite, db } = makeDb(["proj_sup"]);
    let fail = true;
    const room = makeRoom(async () => {
      if (fail) throw new Error(`upstream rejected token ${SECRET}`);
      return { ok: true };
    });
    const now = 1_000_000_000;

    const first = await keepTeamActiveAndCollaborating(room, db, "proj_sup", { now });
    expect(first.gmWoken).toBe(false);
    const warns = room.log.warn.mock.calls.map((c: unknown[]) => String(c[0]));
    const failLine = warns.find((w: string) => w.includes("GM team supervision send failed"));
    expect(failLine).toContain("upstream rejected token");
    expect(failLine).toContain("[REDACTED_KEY]");
    expect(failLine).not.toContain(SECRET);

    // Before the retry window: no new supervision attempt.
    fail = false;
    const sendsBefore = room.sdk.threads.send.mock.calls.length;
    await keepTeamActiveAndCollaborating(room, db, "proj_sup", { now: now + GM_SUPERVISION_RETRY_MS - 1 });
    expect(room.sdk.threads.send.mock.calls.length).toBe(sendsBefore);

    // After the short retry window (far less than the 10 min cooldown): supervision is retried.
    const retry = await keepTeamActiveAndCollaborating(room, db, "proj_sup", {
      now: now + GM_SUPERVISION_RETRY_MS,
    });
    expect(retry.gmWoken).toBe(true);
    sqlite.close();
  });
});

describe("work that only his answer lets go on", () => {
  it("wakes no manager, whoever has the obstacle that the question is about", async () => {
    const { sqlite, db } = makeDb(["proj_ask"]);
    const room = makeRoom(async () => ({ ok: true }));
    const [task] = db.listProjectTasks("proj_ask");
    db.updateTask(task!.id, { stage: "doing" }, "owner");
    db.createEscalation({ projectId: "proj_ask", taskId: task!.id, level: "project_gm", obstacleSummary: "No account to pay with" });
    const { id } = db.askDecision({
      projectId: "proj_ask", taskId: task!.id, prompt: "May the team pay 20 dollars?", choices: ["Yes", "No"], category: "scope", blocking: true,
    });
    const wakes = async (now: number) => (await keepTeamActiveAndCollaborating(room, db, "proj_ask", { now })).gmWoken;
    expect(await wakes(1_000_000_000)).toBe(false);

    db.answerDecision(id, "Yes");
    expect(await wakes(1_000_060_000)).toBe(true);
    sqlite.close();
  });
});

describe("T6: DB closed after shutdown in watchdog project loop", () => {
  it("logs debug instead of warn and stops the project loop", async () => {
    const { sqlite, db } = makeDb(["proj_w1", "proj_w2"]);
    const room = makeRoom(async () => ({ ok: true }));
    const breakerCalls = failDeadlockBreakerReads(db, new TypeError("The database connection is not open"));

    await runWatchdogSweep(room, db, { now: Date.now() });

    const warns = room.log.warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warns.some((w: string) => w.includes("Autonomous deadlock breaker failed"))).toBe(false);
    const debugs = room.log.debug.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(debugs.some((d: string) => d.includes("Autonomous deadlock breaker skipped after shutdown"))).toBe(true);
    // Loop stopped after the first project.
    expect(breakerCalls()).toBe(1);
    sqlite.close();
  });

  it("still warns for other deadlock breaker errors", async () => {
    const { sqlite, db } = makeDb(["proj_w3"]);
    const room = makeRoom(async () => ({ ok: true }));
    const breakerCalls = failDeadlockBreakerReads(db, new Error("boom"));

    await runWatchdogSweep(room, db, { now: Date.now() });

    const warns = room.log.warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(warns.some((w: string) => w.includes("Autonomous deadlock breaker failed for proj_w3: Error: boom"))).toBe(true);
    expect(breakerCalls()).toBe(1);
    sqlite.close();
  });
});
