// @vitest-environment node
/** What a task is stuck on and the question its manager asked the owner about it are one matter. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESIGN_WAITS_MS, goOnWithDesigns } from "../src/server/design-choice";
import { escalateToHuman, raiseWorkerObstacle } from "../src/server/escalations";
import { resolveStaleExecutiveReviews } from "../src/server/orchestrator";
import { tickOvernightMissionLifecycle } from "../src/server/overnight-mission";
import { ownerQueue } from "../src/shared/owner-queue";
import { actsOn } from "./by-hand";
import { closeTeams, settle, teamAtNoon, teamWithManager, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);

const KEY = "The build needs the signing key of the owner.";
const CHOICES = ["I will add it", "Make a new one", "Leave it until I say so"];

/** An agent that is stuck in a project with a manager at rest. */
async function stuck() {
  const team = await teamWithManager();
  const task = team.working("proj_atlas", "thr_w1", "Build the shop for Android");
  const obstacle = await raiseWorkerObstacle(team.room, team.db, { taskId: task.id, summary: KEY, source: "worker_blocked" });
  await team.turnEnds("thr_w1");
  await team.turnEnds("thr_gm_atlas");
  return { team, task, obstacle };
}

const ask = async (team: Team, taskId: string) => {
  await team.managerTool("hq_ask_owner_decision", {
    projectId: "proj_atlas",
    taskId,
    prompt: "Where is the key of your Android app?",
    choices: CHOICES,
    recommendedChoices: ["Make a new one"],
    ownerGate: "physical_hardware_or_keys",
  });
  return team.db.getSnapshot().decisions.find((d) => d.taskId === taskId && d.status === "open")!;
};
const toHim = (team: Team, id: string) =>
  escalateToHuman(team.room, team.db, { escalationId: id, plainSummary: KEY, whyHumanNeeded: "Only you have it.", choices: ["I have added it", "Later"] });
const answer = async (team: Team, id: string, choice: string, manualAnswer: string | null = null) => {
  await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id, selectedChoices: [choice], manualAnswer }] });
  await settle();
};
const cardsOf = async (team: Team, taskId: string) =>
  ownerQueue(await team.board()).waiting.filter((i) => i.taskId === taskId).map((i) => i.kind);
const orders = (team: Team, words: string) => team.agentsHeard().filter((text) => text.includes(words));
const managerHeard = (team: Team, words: string) =>
  team.sent.filter((m) => m.threadId === "thr_gm_atlas" && m.text.includes(words)).map((m) => m.text);

describe("his answer to the question", () => {
  it("settles the obstacle too, and the agent gets one clear order", async () => {
    const { team, task, obstacle } = await stuck();
    await toHim(team, obstacle.id);
    const card = await ask(team, task.id);
    expect(await cardsOf(team, task.id)).toEqual(["decision"]);
    await answer(team, card.id, "I will add it", "It is in the folder of the project");

    expect(team.db.getEscalation(obstacle.id)).toMatchObject({ level: "resolved", resolvedBy: "owner" });
    expect(team.db.getTask(task.id)?.stage).toBe("doing");
    const told = orders(team, "I will add it");
    expect(told).toHaveLength(1);
    for (const part of ["Where is the key of your Android app?", "It is in the folder of the project", KEY]) expect(told[0]).toContain(part);
    // His manager knows that he has nothing to start any more.
    const toManager = managerHeard(team, "I will add it");
    expect(toManager).toHaveLength(1);
    expect(toManager[0]).toMatch(new RegExp(`${task.id}[^]*goes on by itself`));

    expect(await cardsOf(team, task.id)).toEqual([]);
    for (let i = 0; i < 6; i += 1) await team.sweep(10);
    expect(await cardsOf(team, task.id)).toEqual([]);
    expect(orders(team, "I will add it")).toHaveLength(1);
  });

  it("that he wants to wait leaves no card of the obstacle behind", async () => {
    const { team, task, obstacle } = await stuck();
    await toHim(team, obstacle.id);
    const card = await ask(team, task.id);
    await answer(team, card.id, "Leave it until I say so");
    expect(team.db.getEscalation(obstacle.id)?.level).toBe("resolved");
    expect(team.db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(await cardsOf(team, task.id)).toEqual([]);
    expect([orders(team, "Leave it"), team.workers()]).toEqual([[], []]);
  });

  it("given while the project is stopped starts the task when it goes on, once", async () => {
    const { team, task, obstacle } = await stuck();
    await toHim(team, obstacle.id);
    const card = await ask(team, task.id);
    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true, stopActive: true });
    await settle();
    await answer(team, card.id, "I will add it");
    for (let i = 0; i < 3; i += 1) await team.sweep(10);
    expect([await cardsOf(team, task.id), orders(team, "I will add it"), managerHeard(team, "I will add it")]).toEqual([[], [], []]);

    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await settle();
    for (let i = 0; i < 3; i += 1) await team.sweep(10);
    expect(orders(team, "I will add it")).toHaveLength(1);
    expect(managerHeard(team, "I will add it")).toEqual([expect.stringMatching(new RegExp(`${task.id}[^]*goes on by itself`))]);
    expect(await cardsOf(team, task.id)).toEqual([]);
  });

  it("starts a task that waited for his restart in a project he leads himself, also when it is stopped", async () => {
    const team = await teamAtNoon({ chats: true });
    team.db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "supervised" });
    const [first, second] = ["Build the shop for Android", "Build the shop for iPhone"].map((title) => {
      const { id } = team.db.createTask({ projectId: "proj_atlas", title, ownerKind: "agent" });
      return team.db.updateTask(id, { stage: "blocked", lastError: "The key is missing" }, "owner").id;
    }) as [string, string];
    expect(await cardsOf(team, first)).toEqual(["blocked"]);
    const card = await ask(team, first);
    expect(await cardsOf(team, first)).toEqual(["decision"]);
    await answer(team, card.id, "I will add it");
    expect([await cardsOf(team, first), team.db.getTask(first)?.stage]).toEqual([[], "doing"]);
    expect(orders(team, "I will add it")).toHaveLength(1);

    const later = await ask(team, second);
    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true, stopActive: true });
    await settle();
    await answer(team, later.id, "Make a new one");
    expect(orders(team, "Make a new one")).toEqual([]);
    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await settle();
    // Every agent of the project knows his latest answers, and only its own is an order for it.
    expect(orders(team, "Make a new one").filter((text) => text.startsWith("# Task: Build the shop for iPhone"))).toHaveLength(1);
  });

  const questions = (team: Team) =>
    ["Which name?", "Which price?"].map(
      (prompt) => team.db.askDecision({ projectId: "proj_atlas", prompt, choices: ["The short one", "The long one"] }).id,
    ) as [string, string];
  /** He answers a second time while the first message to the manager is still on its way. What the manager heard. */
  const oneAfterTheOther = async (team: Team, first: [id: string, choice: string], second: [id: string, choice: string], arrives = true) => {
    let end = () => {};
    team.underWay.set("thr_gm_atlas", () => new Promise<void>((yes, no) => (end = () => (arrives ? yes() : no(new Error("Request timed out"))))));
    const one = answer(team, ...first);
    await settle();
    vi.setSystemTime(Date.now() + 5_000);
    const two = answer(team, ...second);
    await settle();
    team.underWay.clear();
    end();
    await Promise.all([one, two]);
    return managerHeard(team, "Answer:");
  };

  it("shortly after another one reaches its manager after it, and brings that one no second time", async () => {
    const team = await teamWithManager();
    const [name, price] = questions(team);
    const heard = await oneAfterTheOther(team, [name, "The short one"], [price, "The long one"]);
    expect(heard).toEqual([
      expect.stringMatching(/Which name\?[^]*still has 1 open question/),
      expect.stringMatching(/Which price\?[^]*Proceed now/),
    ]);
    expect(heard[1]).not.toContain("Which name?");
  });

  it("brings the one before it along when that one may not have arrived", async () => {
    const team = await teamWithManager();
    const [name, price] = questions(team);
    const heard = await oneAfterTheOther(team, [name, "The short one"], [price, "The long one"], false);
    expect(heard).toEqual([expect.stringMatching(/Which name\?[^]*Which price\?[^]*Proceed now/)]);
  });

  it("that replaces one whose message is still on its way reaches its manager too", async () => {
    const team = await teamWithManager();
    const [name] = questions(team);
    expect(await oneAfterTheOther(team, [name, "The short one"], [name, "The long one"])).toEqual([
      expect.stringMatching(/Answer: The short one/),
      expect.stringMatching(/Answer: The long one[^]*replaces his earlier answer "The short one"/),
    ]);
  });

  it("at the same moment as another one comes with it, in all his words", async () => {
    const team = await teamWithManager();
    const [name, price] = questions(team);
    const words = `As low as it goes. ${"We grow first. ".repeat(60)}`.trim();
    await Promise.all([answer(team, name, "The short one"), answer(team, price, "The long one", words)]);
    const heard = managerHeard(team, "Answer:");
    expect(heard).toEqual([expect.stringMatching(/Which name\?[^]*Which price\?[^]*Proceed now/)]);
    expect(heard[0]).toContain(words);
  });

  it("wakes nothing that its managers had put aside", async () => {
    const { team, task, obstacle } = await stuck();
    team.db.closeEscalations(task.id, "parked");
    team.db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold", blockedReason: "Needs the shop first" }, "owner");
    const card = await ask(team, task.id);
    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true, stopActive: true });
    await settle();
    await answer(team, card.id, "I will add it");
    expect(team.db.getEscalation(obstacle.id)?.level).toBe("resolved");
    expect(team.db.getTask(task.id)).toMatchObject({ stage: "blocked", blockedKind: "gm_dependency_hold" });
  });

  it("brings finished work back to its review, where the reviewer had asked", async () => {
    const { team, task } = await stuck();
    team.db.closeEscalations(task.id, "passed");
    team.db.updateTask(task.id, { stage: "review", reviewLane: "gm_review" }, "owner");
    team.db.updateTask(task.id, { criticVerdict: "revise", criticSummary: "Which key was used?" }, "owner");
    const asked = team.db.createEscalation({ projectId: "proj_atlas", taskId: task.id, level: "executive_gm", obstacleSummary: "Which key was used?" });
    team.db.appendEscalationAttempt(asked.id, { level: "executive_gm", summary: "Which key was used?", action: "review_question" });
    expect(team.db.hasCurrentVerdict(task.id)).toBe(true);
    const card = await ask(team, task.id);
    await answer(team, card.id, "I will add it");
    expect(team.db.getEscalation(asked.id)).toMatchObject({ level: "resolved", resolvedBy: "owner" });
    expect(team.db.getTask(task.id)).toMatchObject({ stage: "review", reviewLane: "gm_review" });
    expect(team.workers()).toEqual([]);
  });

  it("settles what the reviewer wanted to ask him about the same finished work", async () => {
    const { team, task } = await stuck();
    team.db.closeEscalations(task.id, "passed");
    team.db.updateTask(task.id, { title: "Publish the shop on Google Play", stage: "review", reviewLane: "gm_review" }, "owner");
    team.db.updateTask(task.id, { criticVerdict: "pass", criticSummary: "The release is ready to be published." }, "owner");
    const look = async () => {
      vi.setSystemTime(Date.now() + 60 * 60_000);
      const seen = await resolveStaleExecutiveReviews(team.room, team.db, "proj_atlas");
      await settle();
      return seen.autoEscalatedIds;
    };
    const card = await ask(team, task.id);
    expect([await look(), await look(), await cardsOf(team, task.id)]).toEqual([[], [], ["decision"]]);
    await answer(team, card.id, "I will add it");
    expect(team.db.getTask(task.id)).toMatchObject({ stage: "review", reviewLane: "gm_review" });
    // He is not asked again: the managers decide with his answer.
    expect([await look(), await cardsOf(team, task.id), team.workers()]).toEqual([[], [], []]);
    // Without a question of its manager, the reviewer's own one comes to him as always.
    const other = team.db.createTask({ projectId: "proj_atlas", title: "Publish the app on Google Play", ownerKind: "agent" });
    team.db.updateTask(other.id, { stage: "review", reviewLane: "gm_review" }, "owner");
    team.db.updateTask(other.id, { criticVerdict: "pass", criticSummary: "The release is ready to be published." }, "owner");
    expect([await look(), await cardsOf(team, other.id)]).toEqual([[other.id], ["escalation"]]);
  });

  it("to something the team had decided already leaves the obstacle with its managers", async () => {
    const { team, task, obstacle } = await stuck();
    const informs = team.db.askDecision({
      projectId: "proj_atlas",
      taskId: task.id,
      prompt: "Which colour has the button?",
      choices: ["Blue", "Green"],
      recommendedChoices: ["Blue"],
      blocking: false,
      appliedChoice: "Blue",
    });
    await answer(team, informs.id, "Green");
    expect(team.db.getEscalation(obstacle.id)?.level).not.toBe("resolved");
  });
});

describe("while the question waits for him", () => {
  it("the obstacle does not climb: no second card, no second message", async () => {
    const { team, task, obstacle } = await stuck();
    await ask(team, task.id);
    await settle();
    team.pushes.length = 0;
    const notices = vi.spyOn(team.room.realtime, "publish");
    for (let i = 0; i < 24; i += 1) await team.sweep(10);
    // Nor does somebody bring it to him by hand.
    await toHim(team, obstacle.id);
    expect(team.db.getEscalation(obstacle.id)?.level).toBe("project_gm");
    expect(await cardsOf(team, task.id)).toEqual(["decision"]);
    expect(team.pushes).toEqual([]);
    expect(notices.mock.calls.filter(([topic]) => topic === "owner-attention")).toEqual([]);
    expect(team.workers().filter((w) => w.projectId === "proj_atlas")).toEqual([]);
  });

  it("its manager is told twice at most to free the work behind it, as with every matter of the owner", async () => {
    const { team, task } = await stuck();
    team.db.updateTask(task.id, { stage: "blocked" }, "owner");
    await ask(team, task.id);
    const behind = team.db.createTask({ projectId: "proj_atlas", title: "Test the shop", ownerKind: "agent", dependsOn: [task.id] });
    for (let i = 0; i < 24; i += 1) {
      await team.sweep(10);
      for (const [id, thread] of team.threads) if (thread.status === "active") await team.turnEnds(id);
    }
    const told = managerHeard(team, "[ONLY THE OWNER'S PART MAY WAIT]");
    expect(told).toHaveLength(2);
    for (const part of ["Where is the key of your Android app?", behind.id]) expect(told[0]).toContain(part);
    expect(await cardsOf(team, task.id)).toEqual(["decision"]);
  });

  it("a manager who finds a way himself is reminded of his question", async () => {
    const { team, task, obstacle } = await stuck();
    const card = await ask(team, task.id);
    const solve = () =>
      team.managerTool("hq_resolve_escalation", { escalationId: obstacle.id, resolutionSummary: "The key was in the vault", workerGuidance: "Use it", action: "steer" });
    expect(await solve()).toContain(card.id);
    // The question about money or keys stays his until somebody takes it back.
    expect(await cardsOf(team, task.id)).toEqual(["decision"]);
  });

  it("the night ends when nothing else is left to do", async () => {
    const { team, task } = await stuck();
    team.db.updateTask(task.id, { stage: "blocked" }, "owner");
    await team.rpc("startOvernightMission", { projectIds: ["proj_atlas"], wakeUpHour: 7 });
    const tick = async () => {
      vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
      return (await tickOvernightMissionLifecycle(team.room, team.db)).reason;
    };
    expect(await tick()).toBeUndefined();
    await ask(team, task.id);
    expect(await tick()).toBe("all_done");
  });

  it("and is taken back without an answer, the managers have the obstacle again with all their time", async () => {
    const { team, task, obstacle } = await stuck();
    const card = await ask(team, task.id);
    for (let i = 0; i < 12; i += 1) await team.sweep(10);
    team.db.deleteDecision(card.id);
    await team.sweep(1);
    expect(team.db.getEscalation(obstacle.id)?.level).toBe("project_gm");
    for (let i = 0; i < 24; i += 1) await team.sweep(10);
    expect(await cardsOf(team, task.id)).toEqual(["escalation"]);
  });
});

describe("what he has just pressed about a task", () => {
  it("is not decided by a manager in the seconds in which he can take it back", async () => {
    const team = await teamWithManager();
    const logo = team.working("proj_atlas", "thr_w1", "Draw the logo");
    team.db.addEvidence({ taskId: logo.id, summary: "The logo in 3 sizes" });
    team.db.updateTask(logo.id, { stage: "review", reviewLane: "owner" }, "owner");
    await team.turnEnds("thr_w1");
    const sendBack = () =>
      team.managerTool("hq_gm_review_task", { taskId: logo.id, action: "request_revision", auditNote: "Too dark", revisionGuidance: "Make it lighter" });
    const review = async () => (await cardsOf(team, logo.id)).join();

    await team.rpc("holdOwnerAction", { kind: "approve", id: logo.id });
    expect(await sendBack()).toContain("OWNER_IS_DECIDING");
    await team.rpc("undoOwnerAction", { key: `review_${logo.id}` });
    expect(await review()).toBe("review");

    await team.rpc("holdOwnerAction", { kind: "approve", id: logo.id });
    expect(await team.managerTool("hq_dispatch_task", { taskId: logo.id })).toContain("OWNER_IS_DECIDING");
    expect(await ask(team, logo.id)).toBeUndefined();
    await team.check();
    expect(team.db.getTask(logo.id)).toMatchObject({ stage: "done", approvalSource: "local_call" });
    expect(orders(team, "Make it lighter")).toEqual([]);
    // From now on it is the business of the managers again.
    expect(await sendBack()).not.toContain("OWNER_IS_DECIDING");
  });

  it("is what the team follows when the time for a choice between looks ends in these seconds", async () => {
    const team = await teamWithManager();
    const look = (title: string) => ({
      id: title, title, concept: "", layout: "", palette: [], uxStrengths: "", tradeoffs: "", tags: [], previewPath: `C:/shop/${title}.png`, recommended: false,
    });
    const card = team.db.askDecision({
      projectId: "proj_atlas",
      prompt: "Which look?",
      choices: ["Calm", "Bright"],
      recommendedChoices: ["Calm"],
      category: "design",
      blocking: true,
      designOptions: [look("Calm"), look("Bright")],
    });
    vi.setSystemTime(Date.now() + DESIGN_WAITS_MS - 1_000);
    await team.rpc("holdOwnerAction", { kind: "answer", id: card.id, selectedChoices: ["Bright"] });
    vi.setSystemTime(Date.now() + 2_000);
    await goOnWithDesigns(team.room, team.db);
    expect(team.db.getDecision(card.id)).toMatchObject({ blocking: true, appliedChoice: null });
    await team.check();
    expect(team.db.getDecision(card.id)).toMatchObject({ status: "answered", selectedChoices: ["Bright"] });
    expect(managerHeard(team, "[DESIGN GOES ON]")).toEqual([]);
  });
});

describe("his answer to the obstacle", () => {
  it("closes the question of its manager, who hears of it", async () => {
    const { team, task, obstacle } = await stuck();
    await toHim(team, obstacle.id);
    const card = await ask(team, task.id);
    // A window that has not heard of the question yet still shows him the card of the obstacle.
    await team.rpc("holdOwnerAction", { kind: "solution", id: obstacle.id, choice: "I have added it" });
    expect(await cardsOf(team, task.id)).toEqual([]);
    await team.check();
    expect(team.db.getDecision(card.id)?.status ?? "gone").not.toBe("open");
    expect(await cardsOf(team, task.id)).toEqual([]);
    expect(orders(team, "I have added it")).toHaveLength(1);
    expect(managerHeard(team, "I have added it")).toEqual([expect.stringContaining("Where is the key of your Android app?")]);
  });
});
