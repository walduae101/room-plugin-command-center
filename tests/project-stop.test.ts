// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { escalateToHuman, raiseWorkerObstacle } from "../src/server/escalations";
import { PROJECT_GM_TOOLS_FINGERPRINT, ensureAgentSeatThread, ensureProjectGmThread } from "../src/server/orchestrator";
import { actsOn } from "./by-hand";
import { afterTeam, closeTeams, isPaused, settle, stopAll, teamAtNoon, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);

const stopProject = async (team: Team, projectId = "proj_atlas") => {
  await team.rpc("pauseOrResumeProject", { projectId, paused: true, stopActive: true });
  await settle();
};
const resume = async (team: Team, projectId: string | null = "proj_atlas") => {
  await team.rpc("pauseOrResumeProject", { projectId, paused: false });
  await settle();
};
const statusOf = (team: Team, id: string) => team.threads.get(id)?.status;
const textsTo = (team: Team, id: string) => team.sent.filter((m) => m.threadId === id).map((m) => m.text);

/** A project where everybody is at work: an agent, his helper, the manager, the manager's helper, a permanent agent. */
function everybodyAtWork(team: Team) {
  const task = team.working("proj_atlas", "thr_w1", "Build the shop");
  team.putThread("thr_w1_helper", "active", "proj_atlas", { parentThreadId: "thr_w1" });
  team.putThread("thr_w1_done", "idle", "proj_atlas", { parentThreadId: "thr_w1" });
  team.putThread("thr_gm_atlas", "active");
  team.putThread("thr_gm_helper", "active", "proj_atlas", { parentThreadId: "thr_gm_atlas" });
  team.putThread("thr_ops_atlas", "idle");
  team.putThread("thr_seat", "active");
  team.db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_gm_atlas", projectGmOpsThreadId: "thr_ops_atlas" });
  team.db.setProjectGmToolsFingerprint("proj_atlas", "custom", PROJECT_GM_TOOLS_FINGERPRINT);
  team.db.setAgentSeatThread("seat_builder", "proj_atlas", "thr_seat", "x");
  return task;
}

describe("stopping ends everybody at work", () => {
  it("in one project: its agents, their helpers, its manager and its permanent agents, and nobody else", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.working("proj_nova", "thr_nova", "Draw the map");
    team.putThread("thr_owner", "active");
    team.db.setGmThreadId("thr_owner");
    await stopProject(team);
    expect([...team.stopped].sort()).toEqual(["thr_gm_atlas", "thr_gm_helper", "thr_seat", "thr_w1", "thr_w1_helper"]);
    expect([statusOf(team, "thr_nova"), statusOf(team, "thr_owner")]).toEqual(["active", "active"]);
    expect((await team.board()).stopping).toEqual([]);
  });

  it("in all projects, also those who serve all of them, but not the chat that answers him", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.working("proj_nova", "thr_nova", "Draw the map");
    team.putThread("thr_owner", "active");
    team.db.setGmThreadId("thr_owner");
    team.putThread("thr_team_ops", "active");
    team.db.setExecutiveOpsThreadId("thr_team_ops");
    await stopAll(team);
    expect(team.stopped).toEqual(expect.arrayContaining(["thr_w1", "thr_nova", "thr_gm_atlas", "thr_team_ops"]));
    expect(statusOf(team, "thr_owner")).toBe("active");
    await team.writeIn("thr_owner", "What is left to do?");
    expect(textsTo(team, "thr_owner")).toContain("What is left to do?");
  });

  it("a helper that a chat at rest still has in the background", async () => {
    const team = await teamAtNoon({ chats: true });
    team.putThread("thr_gm_atlas", "idle", "proj_atlas", {
      activity: { activeBackgroundAgentCount: 1, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    } as never);
    team.db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_gm_atlas" });
    team.stopping.set("thr_gm_atlas", async () => {
      team.putThread("thr_gm_atlas", "idle", "proj_atlas", { activity: undefined } as never);
    });
    await stopProject(team);
    expect(team.stopped).toEqual(["thr_gm_atlas"]);
  });

  it("at most 4 at the same moment, and nobody twice", async () => {
    const team = await teamAtNoon({ chats: true });
    for (let i = 0; i < 12; i += 1) {
      team.working("proj_atlas", `thr_a${i}`, `Page ${i}`);
      team.stopping.set(`thr_a${i}`, () => new Promise((resolve) => setTimeout(resolve, 20)));
    }
    // He presses twice, and the regular check looks in the meantime.
    const presses = [stopProject(team), stopProject(team)];
    await team.sweep();
    await Promise.all(presses);
    await vi.waitFor(() => expect(team.stopped).toHaveLength(12), { timeout: 5_000 });
    expect(team.stops.most).toBeLessThanOrEqual(4);
    expect(new Set(team.stopped).size).toBe(12);
  });
});

describe("the wish to stop stays until nobody works or he goes on", () => {
  it("the page says how many are left, and then nothing more", async () => {
    const team = await teamAtNoon({ chats: true });
    team.working("proj_atlas", "thr_w1", "Build the shop");
    team.working("proj_atlas", "thr_w2", "Paint the shop");
    let release = () => {};
    const hangs = new Promise<void>((resolve) => (release = resolve));
    afterTeam(async () => release());
    team.stopping.set("thr_w2", () => hangs);
    const answer = team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true, stopActive: true });
    // Nobody has looked yet, and the page knows that already.
    expect((await answer).snapshot.stopping).toEqual([{ projectId: "proj_atlas", left: expect.toSatisfy((n) => n === null || n === 2), stuck: 0 }]);
    await settle();
    await vi.waitFor(async () => expect((await team.board()).stopping).toEqual([{ projectId: "proj_atlas", left: 1, stuck: 0 }]));
    release();
    await vi.waitFor(async () => expect((await team.board()).stopping).toEqual([]));
  });

  it("he is told once, in plain words, when somebody does not stop after several tries", async () => {
    const team = await teamAtNoon({ chats: true });
    team.working("proj_atlas", "thr_w1", "Build the shop");
    team.stopping.set("thr_w1", async () => {
      throw new Error("HTTP 502 thread_stop_unconfirmed");
    });
    const notices = vi.spyOn(team.room.realtime, "publish");
    await stopProject(team);
    for (let i = 0; i < 40; i += 1) await team.sweep(2);
    const board = await team.board();
    expect(board.stopping).toEqual([{ projectId: "proj_atlas", left: 1, stuck: 1 }]);
    const told = notices.mock.calls.filter(([topic]) => topic === "owner-attention").map(([, notice]) => notice as { title: string; reason: string });
    expect(told).toHaveLength(1);
    expect(`${told[0]!.title} ${told[0]!.reason}`).not.toMatch(/502|thr_|HTTP|unconfirmed/);
    expect(board.activity.filter((a) => a.kind === "stop_not_finished")).toHaveLength(1);
  });

  it("somebody who works again there is stopped by the next check", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    await stopProject(team);
    team.stopped.length = 0;
    // An agent that Cloudroom started late, and a manager woken by the end of his helper.
    team.putThread("thr_late", "active", "proj_atlas", { originPluginId: "executive-center" });
    team.putThread("thr_gm_atlas", "active");
    await team.sweep();
    expect([...team.stopped].sort()).toEqual(["thr_gm_atlas", "thr_late"]);
  });

  it("chats he started himself, or writes in, are his", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.putThread("thr_his", "active");
    await stopProject(team);
    expect(statusOf(team, "thr_his")).toBe("active");
    await team.writeIn("thr_gm_atlas", "Where are we?");
    expect(statusOf(team, "thr_gm_atlas")).toBe("active");
    await team.sweep();
    await team.sweep();
    expect(statusOf(team, "thr_gm_atlas")).toBe("active");
  });

  it("also after the plugin started again", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    for (const id of ["thr_w1", "thr_gm_atlas"]) {
      team.stopping.set(id, async () => {
        throw new Error("503 host busy");
      });
    }
    await stopProject(team);
    await team.restart();
    team.stopping.clear();
    team.stopped.length = 0;
    for (let i = 0; i < 3; i += 1) await team.sweep(2);
    expect([statusOf(team, "thr_w1"), statusOf(team, "thr_gm_atlas")]).toEqual(["idle", "idle"]);
    expect((await team.board()).stopping).toEqual([]);
  });

  it("he goes on while somebody still ends: nobody is stopped any more", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.stopping.set("thr_gm_atlas", async () => {
      throw new Error("503 host busy");
    });
    await stopProject(team);
    team.stopping.clear();
    await resume(team);
    team.stopped.length = 0;
    for (let i = 0; i < 3; i += 1) await team.sweep(2);
    expect(team.stopped).not.toContain("thr_gm_atlas");
    expect((await team.board()).stopping).toEqual([]);
  });

  it("a project that its daily budget paused is stopped by him afterwards", async () => {
    const team = await teamAtNoon({ chats: true });
    team.db.updateProjectProfile({
      projectId: "proj_atlas",
      budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true },
    });
    team.working("proj_atlas", "thr_w1", "Build the shop");
    await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId: "thr_w1", totalTokens: 1200 });
    await settle();
    expect(isPaused(team, "proj_atlas")).toBe(true);
    await stopAll(team);
    await team.sweep(24 * 60);
    expect(isPaused(team, "proj_atlas")).toBe(true);
    expect(team.workers()).toEqual([]);
  });
});

describe("nobody starts in a stopped project", () => {
  /** Everything that wakes somebody in a project that works. */
  async function fullOfWork(team: Team) {
    everybodyAtWork(team);
    const { db } = team;
    // Its tools are of an earlier version, so it is replaced as soon as it may be.
    team.putThread("thr_team_ops", "idle");
    db.setExecutiveOpsThreadId("thr_team_ops");
    const review = db.createTask({ projectId: "proj_atlas", title: "Write the terms", ownerKind: "agent" });
    db.updateTask(review.id, { stage: "review", reviewLane: "gm_review", activeThreadId: null }, "owner");
    const blocked = db.createTask({ projectId: "proj_atlas", title: "Send the mails", ownerKind: "agent" });
    db.updateTask(blocked.id, { stage: "blocked", lastError: "The mail server does not answer" }, "owner");
    for (let i = 0; i < 4; i += 1) db.createTask({ projectId: "proj_atlas", title: `Page ${i}`, ownerKind: "agent", useSwarm: true });
    const stuck = team.working("proj_atlas", "thr_w9", "Load the prices");
    await raiseWorkerObstacle(team.room, db, { taskId: stuck.id, summary: "The test of the prices fails", source: "worker_blocked" });
    const card = db.askDecision({
      projectId: "proj_atlas",
      taskId: null,
      prompt: "Which colour does the shop get?",
      choices: ["Blue", "Green"],
      recommendedChoices: ["Blue"],
      category: "requirements",
      blocking: true,
    });
    await settle();
    return { review, blocked, stuck, card };
  }

  it("in 40 checks over many hours nothing is sent, started or stopped", async () => {
    const team = await teamAtNoon({ chats: true });
    await fullOfWork(team);
    team.db.setProjectGmToolsFingerprint("proj_atlas", "custom", "earlier");
    await stopAll(team);
    const { sent, held, spawned, stopped, compacted, warnings } = team;
    for (const list of [sent, held, spawned, stopped, compacted, warnings]) list.length = 0;
    for (let i = 0; i < 40; i += 1) await team.sweep(20);
    expect({ sent, held, spawned, stopped, compacted, warnings }).toEqual({
      sent: [],
      held: [],
      spawned: [],
      stopped: [],
      compacted: [],
      // Nor does anybody try it each time.
      warnings: [],
    });
  });

  it("neither when a turn there ends late, or with an error", async () => {
    const team = await teamAtNoon({ chats: true });
    const { stuck, blocked } = await fullOfWork(team);
    const obstacle = team.db.findOpenEscalationByTask(stuck.id)!;
    team.db.updateEscalation(obstacle.id, { level: "project_gm" });
    // An obstacle he was asked about, whose ideas somebody still looks for.
    const summary = "Only the owner can type the code (2FA) that was sent to his phone to sign in to the mail account.";
    const { id } = await raiseWorkerObstacle(team.room, team.db, { taskId: blocked.id, summary, source: "worker_blocked" });
    await escalateToHuman(team.room, team.db, {
      escalationId: id,
      plainSummary: summary,
      whyHumanNeeded: "The code comes to his phone.",
      choices: ["I will type it", "Leave the mails out"],
      gate: "physical_hardware_or_keys",
    });
    await settle();
    const asked = team.db.getEscalation(id)!;
    expect([asked.level, asked.researchStatus]).toEqual(["human", "researching"]);
    const merge = team.db.enqueueMergeItem({
      projectId: "proj_atlas",
      taskId: blocked.id,
      environmentId: "env_1",
      branchName: "room/mails",
      targetBranch: "main",
    });
    team.putThread("thr_resolver", "active");
    team.db.updateMergeItem(merge.id, { status: "resolving_conflict", resolverThreadId: "thr_resolver", attempts: 1 });
    await stopAll(team);
    await team.turnEnds(asked.researchThreadId!);
    const { sent, held, spawned, stopped, compacted } = team;
    for (const list of [sent, held, spawned, stopped, compacted]) list.length = 0;

    await team.turnEnds("thr_ops_atlas");
    await team.turnEnds("thr_resolver");
    for (const id of ["thr_gm_atlas", "thr_seat", "thr_team_ops"]) await team.turnEnds(id, "429 rate_limit_exceeded: usage limit reached");
    await team.turnEnds("thr_w1", "The connection was closed");
    await team.turnEnds("thr_w9");
    expect({ sent, held, spawned, stopped, compacted }).toEqual({ sent: [], held: [], spawned: [], stopped: [], compacted: [] });
    // Nothing of it counts against anybody: the merge keeps its try, the obstacle stays with his manager.
    expect(team.db.getMergeItem(merge.id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(team.db.getEscalation(asked.id)).toMatchObject({ level: "human", researchStatus: "idle", researchSolutions: [] });
    await resume(team, null);
    await team.sweep();
    expect(team.db.getEscalation(obstacle.id)!.level).toBe("project_gm");
  });

  it("what he answers there is passed on once, when the work goes on", async () => {
    const team = await teamAtNoon({ chats: true });
    const { card } = await fullOfWork(team);
    await stopAll(team);
    team.sent.length = 0;
    await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id: card.id, selectedChoices: ["Green"], manualAnswer: null }] });
    await settle();
    await team.sweep();
    expect([team.sent, team.held]).toEqual([[], []]);
    await resume(team, null);
    await team.sweep();
    expect(textsTo(team, "thr_gm_atlas").filter((text) => text.includes("Answer: Green"))).toHaveLength(1);
  });

  it("an obstacle that comes up there, and a decision he leaves to a manager, wait until the work goes on", async () => {
    const team = await teamAtNoon({ chats: true });
    const { review, blocked } = await fullOfWork(team);
    await stopAll(team);
    team.sent.length = 0;
    const { id } = await raiseWorkerObstacle(team.room, team.db, {
      taskId: blocked.id,
      summary: "The test of the mails fails",
      source: "worker_blocked",
    });
    await actsOn(team.room, team.db).delegateTaskToGm({ taskId: review.id, note: "Take the short text" });
    for (let i = 0; i < 5; i += 1) await team.sweep(10);
    expect([team.sent, team.held, team.db.getEscalation(id)!.level]).toEqual([[], [], "project_gm"]);
    await resume(team, null);
    for (let i = 0; i < 3; i += 1) await team.sweep();
    expect(team.sent.filter((m) => m.text.includes("The test of the mails fails")).length).toBeGreaterThan(0);
    expect(team.sent.filter((m) => m.text.includes("Take the short text")).length).toBeGreaterThan(0);
  });

  it("the manager whose turn was broken off hears that the work goes on; one at rest does not", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.putThread("thr_gm_nova", "idle", "proj_nova");
    team.db.updateProjectProfile({ projectId: "proj_nova", gmThreadId: "thr_gm_nova" });
    await stopAll(team);
    team.sent.length = 0;
    await resume(team, null);
    expect(textsTo(team, "thr_gm_atlas").filter((text) => /broke off your last turn/.test(text))).toHaveLength(1);
    expect(textsTo(team, "thr_seat").filter((text) => /broke off your last turn/.test(text))).toHaveLength(1);
    expect(textsTo(team, "thr_gm_nova").filter((text) => /broke off/.test(text))).toEqual([]);
  });

  it("a message of the team waits in the chat and arrives after the pause", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    team.db.setLocale("ar");
    await stopProject(team);
    team.sent.length = 0;
    await team.room.sdk.threads.send({ threadId: "thr_gm_atlas", input: [{ type: "text", text: "News", mentions: [] }] } as never);
    expect(team.held.map((m) => m.reason)).toEqual(["أوقفتَ هذا العمل. تصل هذه الرسالة حين تستأنفه."]);
    expect(textsTo(team, "thr_gm_atlas")).toEqual([]);
    await resume(team);
    expect(textsTo(team, "thr_gm_atlas")).toContain("News");
  });

  it("a chat of a manager or permanent agent is opened there for him only", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    // The manager would get a new chat now, with the tools of this version.
    team.db.setProjectGmToolsFingerprint("proj_atlas", "custom", "earlier");
    await stopProject(team);
    expect((await ensureProjectGmThread(team.room, team.db, "proj_atlas")).threadId).toBe("thr_gm_atlas");
    const seat = { seatId: "seat_qa", projectId: "proj_atlas" };
    await expect(ensureAgentSeatThread(team.room, team.db, seat)).rejects.toThrow("This project is stopped.");
    expect(team.spawned).toEqual([]);
    await team.rpc("ensureAgentSeatThread", seat);
    expect(team.spawned).toHaveLength(1);
    await team.sweep();
    expect(statusOf(team, "thr_new_1")).toBe("active");
  });

  it("an agent who writes to another one reads that the project is stopped", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    await stopProject(team);
    team.sent.length = 0;
    const answer = await team.managerTool("hq_message_agent", { projectId: "proj_atlas", kind: "broadcast", body: "Go on, please" });
    expect(answer).toContain("PROJECT_STOPPED");
    expect(team.sent).toEqual([]);
  });

  it("what he asks for himself there is done all the same", async () => {
    const team = await teamAtNoon({ chats: true });
    everybodyAtWork(team);
    const card = team.db.askDecision({
      projectId: "proj_atlas",
      prompt: "Which idempotency strategy?",
      choices: ["One", "Two"],
      recommendedChoices: ["One"],
      category: "requirements",
      blocking: true,
    });
    await stopProject(team);
    team.sent.length = 0;
    await team.rpc("explainDecision", { id: card.id });
    await settle();
    expect(textsTo(team, "thr_gm_atlas")).toHaveLength(1);
    // And it may finish that, although the regular check looks.
    await team.sweep();
    expect(statusOf(team, "thr_gm_atlas")).toBe("active");
  });
});
