// @vitest-environment node
/**
 * The seams behind the first page: what one part promises and another part does not know. Every case was a defect once.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { bringBackPutOff, putOff } from "../src/server/put-off";
import { usableName } from "../src/server/task-names";
import { findOwnerGate } from "../src/shared/owner-gates";
import { ownerQueue } from "../src/shared/owner-queue";
import { afterTeam, closeTeams, isPaused, MINUTE, settle, stopAll, teamWithManager, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);

const ATLAS = "proj_atlas";
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One project of his, and a computer that a new one can be made on. */
async function shopkeeper() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 29, 12, 0).getTime());
  const parent = await mkdtemp(path.join(os.tmpdir(), "cc-seams-"));
  await mkdir(path.join(parent, "old"));
  const projects = [
    { id: "proj_old", name: "Old", kind: "standard", createdAt: 1, updatedAt: 1, gitRemoteUrl: null, sources: [{ id: "s1", hostId: "host_1", path: path.join(parent, "old"), isDefault: true }] },
  ];
  const spawned: Array<{ title?: string; projectId: string }> = [];
  const threads = new Map<string, unknown>();
  const host = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: parent,
    sdk: {
      hosts: { list: async () => [{ id: "host_1", name: "PC", status: "connected", platform: "win32" }] },
      projects: {
        list: async ({ hidden }: { hidden?: boolean } = {}) => (hidden ? [] : projects),
        get: async ({ projectId }: { projectId: string }) => projects.find((p) => p.id === projectId),
        files: async () => ({ files: [] }),
        create: async ({ name, source }: { name: string; source: { path: string } }) => {
          const made = { ...projects[0]!, id: "proj_shop", name, sources: [{ id: "s2", hostId: "host_1", path: source.path, isDefault: true }] };
          projects.push(made);
          return made;
        },
        update: async () => ({}),
      },
      threads: {
        spawn: async (args: (typeof spawned)[number]) => {
          spawned.push(args);
          const thread = makeThreadResponse({ id: `thr_${spawned.length}`, projectId: args.projectId, status: "active" } as never);
          threads.set(`thr_${spawned.length}`, thread);
          return thread;
        },
        get: async ({ threadId }: { threadId: string }) => threads.get(threadId),
        list: async () => [],
        send: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        output: async () => ({ output: "", error: null }),
        update: async () => ({}),
      },
    } as never,
  });
  (host.bb as { experimental_aiServices?: unknown }).experimental_aiServices = { complete: async () => Promise.reject(new Error("no model")) };
  await plugin(host.bb);
  afterTeam(async () => {
    await host.harness.lifecycle.dispose();
    vi.useRealTimers();
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = new ExecutiveCenterDb(host.bb.storage.database() as never);
  db.setLocale("en");
  db.syncProjects(projects as never);
  db.updateProjectProfile({ projectId: "proj_old", ultimateGoal: "A game", autonomyMode: "full_autonomous", autopilotEnabled: true });
  return {
    db,
    spawned,
    rpc: (method: string, input: unknown) => host.harness.behavior.callRpc(method, input as never) as Promise<{ outcome?: string }>,
    check: async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      await host.harness.behavior.runSchedule("executive-center-watchdog");
      await settle();
      await wait(200);
    },
  };
}

describe("«Stop all»", () => {
  it("also holds for the project that he began a moment before", async () => {
    const his = await shopkeeper();
    expect((await his.rpc("holdOwnerAction", { kind: "new_project", text: "A shop for honey" })).outcome).toBe("held");
    await his.rpc("pauseOrResumeProject", { projectId: null, paused: true });
    expect(his.db.getProject("proj_old")!.pausedByOwner).toBe(true);
    await his.check(10_000);
    for (let i = 0; i < 6; i += 1) await his.check(10 * MINUTE);
    const works = his.spawned.filter((args) => args.projectId !== "proj_old").map((args) => args.title);
    expect([his.db.getProject("proj_old")!.pausedByOwner, works]).toEqual([true, []]);
  });
});

describe("words he wrote on a card that the team settles in the same seconds", () => {
  /** What he can still see of them, on any page: in the strip of what did not work, or in the history. */
  const heIsTold = async (team: Team, key: string) => {
    const board = await team.board();
    return board.heldActions?.some((held) => held.key === key && held.state === "failed" && held.error) ?? false;
  };
  it("an answer to a question that was taken back tells him so", async () => {
    const team = await teamWithManager();
    const card = team.db.askDecision({ projectId: ATLAS, taskId: null, prompt: "Which colour?", choices: ["Blue", "Red"], blocking: true });
    await team.rpc("holdOwnerAction", { kind: "answer", id: card.id, selectedChoices: [], manualAnswer: "The blue of the sea" });
    team.db.deleteDecision(card.id);
    await team.check(10_000);
    expect(await heIsTold(team, `decision_${card.id}`)).toBe(true);
  });
  it("his own way out of an obstacle that has ended meanwhile", async () => {
    const team = await teamWithManager();
    const task = team.working(ATLAS, "thr_w1", "Pack the app");
    const esc = team.db.createEscalation({ projectId: ATLAS, taskId: task.id, level: "human", obstacleSummary: "No picture" });
    await team.rpc("holdOwnerAction", { kind: "solution", id: esc.id, manualGuidance: "Use the picture of the harbour, and nothing with people" });
    // Its agent has gone on and finished.
    team.db.updateTask(task.id, { stage: "done" }, "owner");
    team.db.closeEscalations(task.id, "done");
    await team.check(10_000);
    expect(await heIsTold(team, `escalation_${esc.id}`)).toBe(true);
  });
  it("his note with «Done» for a step that the team has closed meanwhile", async () => {
    const team = await teamWithManager();
    const task = team.working(ATLAS, "thr_w1", "Connect the shop");
    const session = team.db.createTakeoverSession({
      taskId: task.id,
      projectId: ATLAS,
      threadId: "thr_w1",
      kind: "browser_auth",
      summary: "Sign in",
      instructionsAr: "سجّل الدخول",
      instructionsEn: "Sign in",
    } as never);
    await team.rpc("holdOwnerAction", { kind: "hand_back", id: session.id, note: "The name of the shop is Honey House" });
    team.db.updateTakeoverSession(session.id, { status: "resumed", resolvedAt: Date.now() });
    await team.check(10_000);
    const heard = team.agentsHeard().some((text) => text.includes("Honey House"));
    expect(heard || (await heIsTold(team, `takeover_${session.id}`))).toBe(true);
  });
});

describe("the name of work", () => {
  it("does not leave out that it pays, publishes or launches", () => {
    const hides = (
      [
        ["Pay the invoice of the server, 99 USD", "Small fix"],
        ["Publish the app on Google Play", "The new version"],
        ["دفع فاتورة الخادم 99 دولاراً", "تحسين صغير"],
      ] as const
    ).filter(([title, name]) => {
      expect(findOwnerGate(title)).not.toBe("none");
      return usableName(name, { title, targetOutcome: "" }, /[\u0600-\u06ff]/.test(name)) !== null;
    });
    expect(hides).toEqual([]);
  });
});

describe("a night and «Stop all»", () => {
  it("the board says that the night is stopped too, until he resumes the work", async () => {
    const team = await teamWithManager();
    team.working(ATLAS, "thr_w1", "Pack the app");
    await team.rpc("startOvernightMission", { projectIds: [ATLAS] });
    expect((await team.board()).overnightMission?.active).toBe(true);
    await stopAll(team);
    for (let i = 0; i < 6; i += 1) await team.check(10 * MINUTE);
    const night = async () => (await team.board()).overnightMission!;
    expect(isPaused(team, ATLAS)).toBe(true);
    expect(await night()).toMatchObject({ active: false, stopped: true, endedAt: null });
    await team.rpc("pauseOrResumeProject", { projectId: null, paused: false });
    expect((await night()).active).toBe(true);
    expect((await night()).stopped).toBeUndefined();
  });
});

describe("700 pieces of work and 60 questions", () => {
  it("cost no more than a moment, also when he has put off all questions until the same morning", async () => {
    const team = await teamWithManager();
    const keys: string[] = [];
    for (let i = 0; i < 700; i += 1) {
      const task = team.db.createTask({ projectId: i % 2 ? ATLAS : "proj_nova", title: `Piece of work ${i} for the shop`, ownerKind: "agent" });
      if (i % 3 === 0) team.db.updateTask(task.id, { stage: "done" }, "owner");
      if (i % 3 !== 1 || keys.length === 60) continue;
      const { id } = team.db.askDecision({ projectId: ATLAS, taskId: task.id, prompt: `Which colour does part ${i} get?`, choices: ["Blue", "Red"], blocking: true });
      keys.push(`decision_${id}`);
    }
    const board = await team.board();
    /** Of the processor, not of the clock: other programs on the computer do not count. It ticks every 16 ms, so rounds are added up. */
    const took = (work: () => unknown) => {
      const from = process.cpuUsage();
      work();
      return process.cpuUsage(from).user / 1_000;
    };
    expect(ownerQueue(board).waiting.length).toBe(60);
    const onThePage = took(() => Array.from({ length: 20 }, () => ownerQueue(board))) / 20;
    const onTheServer = [1, 2, 3].map(() => {
      const until = Date.now() + 3_600_000;
      for (const key of keys) putOff(team.db, key, until);
      vi.setSystemTime(until + 1_000);
      const before = team.notices().length;
      const ms = took(() => bringBackPutOff(team.room, team.db));
      expect(team.notices().length - before).toBe(60);
      return ms;
    });
    // Milliseconds in which the page, or all of Cloudroom, answers nobody.
    expect([onThePage < 20, onTheServer.reduce((sum, ms) => sum + ms, 0) / 3 < 50]).toEqual([true, true]);
  });
});
