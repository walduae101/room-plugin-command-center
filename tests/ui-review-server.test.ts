// @vitest-environment node
/** Defects that a hostile look at the server behind the first page has found. Every case says how it should be. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { raiseWorkerObstacle } from "../src/server/escalations";
import { ownerGateOf, ownerQueue, type OwnerQueueItem } from "../src/shared/owner-queue";
import type { DecisionCard } from "../src/shared/ui-model";
import { actsOn } from "./by-hand";
import { DAY, afterTeam, closeTeams, isPaused, settle, stopAll, teamAtNoon, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);

describe("after \"Stop\" nothing works and nothing starts until he resumes it", () => {
  it("a project that waited for a new day because of its daily limit", async () => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({
      projectId: "proj_atlas",
      budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true },
    });
    team.working("proj_atlas", "thr_w1", "Build the shop");
    await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId: "thr_w1", totalTokens: 1200 });
    await settle();
    expect(isPaused(team, "proj_atlas")).toBe(true);

    await stopAll(team);
    vi.setSystemTime(Date.now() + DAY);
    await team.sweep();
    expect(isPaused(team, "proj_nova")).toBe(true);
    expect([isPaused(team, "proj_atlas"), team.workers().length]).toEqual([true, 0]);
  });

  it("an agent that Cloudroom could not stop at that moment is stopped later, or he hears of it", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    team.stopping.set("thr_w1", async () => {
      throw new Error("503 host busy");
    });
    await stopAll(team);
    expect(isPaused(team, "proj_atlas")).toBe(true);
    expect(team.threads.get("thr_w1")?.status).toBe("active");
    team.stopping.clear();
    for (let i = 0; i < 6; i += 1) await team.sweep(10);
    const board = await team.board();
    const told = JSON.stringify([board.activity.map((a) => a.summary), board.tasks.find((t) => t.id === task.id)?.startWait]);
    expect(team.threads.get("thr_w1")?.status === "idle" || /did not stop|could not be stopped|still (at work|works)/i.test(told)).toBe(true);
  });

  it("agents whose stop was asked for just before the plugin started again", async () => {
    const team = await teamAtNoon();
    team.working("proj_atlas", "thr_w1", "Build the shop");
    let release = () => {};
    const hangs = new Promise<void>((resolve) => {
      release = resolve;
    });
    afterTeam(async () => release());
    team.stopping.set("thr_w1", () => hangs);
    await stopAll(team);
    await team.restart();
    // Cloudroom never carried out the request of the plugin that is gone.
    team.stopping.clear();
    expect(isPaused(team, "proj_atlas")).toBe(true);
    for (let i = 0; i < 6; i += 1) await team.sweep(10);
    expect(team.stopped).toContain("thr_w1");
  });

  it("the manager of a project who is at work", async () => {
    const team = await teamAtNoon();
    team.working("proj_atlas", "thr_w1", "Build the shop");
    team.putThread("thr_gm_atlas", "active");
    team.db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_gm_atlas" });
    await stopAll(team);
    expect(team.stopped).toEqual(expect.arrayContaining(["thr_w1", "thr_gm_atlas"]));
  });
});

describe("one matter is one card", () => {
  it("the obstacle of a task and the question its manager asked the owner about it", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop for Android");
    await raiseWorkerObstacle(team.room, team.db, {
      taskId: task.id,
      summary: "The build needs the signing key of the owner.",
      source: "worker_blocked",
    });
    await team.managerTool("hq_ask_owner_decision", {
      projectId: "proj_atlas",
      taskId: task.id,
      prompt: "Where is the signing key of your Android app?",
      choices: ["I will add it", "Make a new one"],
      recommendedChoices: ["Make a new one"],
      ownerGate: "physical_hardware_or_keys",
    });
    // The managers would have to bring the obstacle to him by now, if he had not been asked.
    for (let i = 0; i < 12; i += 1) await team.sweep(10);
    const kinds = ownerQueue(await team.board()).waiting.filter((i) => i.taskId === task.id).map((i) => i.kind);
    expect(kinds).toEqual(["decision"]);
  });
});

describe("his answer closes the matter", () => {
  const ask = async (team: Team, taskId: string) => {
    await team.managerTool("hq_ask_owner_decision", {
      projectId: "proj_atlas",
      taskId,
      prompt: "When may the shop close for an hour, to move to the new server?",
      choices: ["Postpone it until I name a day", "I allow it at the time I write"],
      recommendedChoices: ["Postpone it until I name a day"],
      ownerGate: "live_public_release",
    });
    return (await team.board()).decisions.find((d) => d.taskId === taskId && d.status === "open")!;
  };
  const answer = async (team: Team, id: string, choice: string) => {
    await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id, selectedChoices: [choice], manualAnswer: null }] });
    await settle();
  };

  it("work he has just postponed is not the next card, with a bright button that starts it", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Move the shop to the new server");
    const card = await ask(team, task.id);
    await answer(team, card.id, "Postpone it until I name a day");
    expect(team.db.getTask(task.id)?.blockedKind).toBe("owner_hold");
    expect(ownerQueue(await team.board()).waiting.map((i) => i.kind)).toEqual([]);
  });

  it("work that goes on by itself after his answer does not wait for his word any more", async () => {
    const team = await teamAtNoon();
    const task = team.db.createTask({ projectId: "proj_atlas", title: "Move the shop to the new server", ownerKind: "agent" });
    const card = await ask(team, task.id);
    await team.managerTool("hq_gm_review_task", {
      taskId: task.id,
      action: "defer_waiting",
      auditNote: "Waits for the answer of the owner",
      ownerQuestionId: card.id,
    });
    await answer(team, card.id, "I allow it at the time I write");
    // It has a time now at which it goes on, whatever its manager does.
    expect(team.db.getTask(task.id)?.startWait?.retryAt).toBeTruthy();
    expect(ownerQueue(await team.board()).waiting.map((i) => i.kind)).toEqual([]);
  });
});

describe("the list says what the team does", () => {
  it("a step he hands to the team leaves his list, or he reads why nobody else can do it", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Bring the app into the store");
    team.db.createSubtask({ taskId: task.id, title: "Prepare the store page", ownerKind: "agent" });
    const terms = team.db.createSubtask({
      taskId: task.id,
      title: "Accept the terms of service in the Google Play Console",
      ownerKind: "human",
      humanOnlyReason: "payment_legal_or_owner_signoff",
    });
    const steps = async () =>
      ownerQueue(await team.board()).waiting.flatMap((i) => (i.kind === "own_step" ? i.steps.map((s) => s.id) : []));
    expect(await steps()).toEqual([terms.id]);
    // "Let the team do it" on the card.
    const handOver = async () => {
      await team.rpc("holdOwnerAction", { kind: "hand_over", id: task.id });
      expect(await steps()).toEqual([]);
      await team.check();
    };
    await handOver();
    const { heldActions } = await team.board();
    expect(heldActions).toMatchObject([{ state: "failed", error: expect.stringMatching(/^Only you can do this step: .*Google Play Console/) }]);
    expect(await steps()).toEqual([terms.id]);

    const upload = team.db.createSubtask({ taskId: task.id, title: "Upload the pictures to the storage", ownerKind: "human" });
    expect(await steps()).toEqual([terms.id, upload.id]);
    await handOver();
    expect((await team.board()).heldActions).toEqual([]);
    expect(await steps()).toEqual([terms.id]);
  });

  it("a question that keeps a whole project from starting comes first", async () => {
    const team = await teamAtNoon();
    // Something small of the other project, older than the question.
    const small = team.db.createTask({ projectId: "proj_atlas", title: "Send the photos of the shop", ownerKind: "human" });
    team.db.createTask({ projectId: "proj_atlas", title: "Put the photos on the page", ownerKind: "agent", dependsOn: [small.id] });
    team.db.updateProjectProfile({ projectId: "proj_nova", autonomyMode: "autopilot_gated" });
    // The kind that lets nothing start in its project. Managers settle such questions themselves by now.
    team.db.askDecision({
      projectId: "proj_nova",
      prompt: "Who is the app for?",
      choices: ["Children", "Adults"],
      recommendedChoices: ["Adults"],
      category: "requirements",
      blocking: true,
    });
    for (let i = 0; i < 6; i += 1) team.db.createTask({ projectId: "proj_nova", title: `Page ${i}`, ownerKind: "agent", useSwarm: true });
    await team.sweep();
    expect(team.db.countOpenRequirementQuestions("proj_nova")).toBe(1);
    expect(team.workers().some((w) => w.projectId === "proj_nova")).toBe(false);
    const { waiting } = ownerQueue(await team.board());
    expect(waiting.map((i) => i.kind)).toEqual(["decision", "own_step"]);
  });
});

describe("what the team marked as his alone is confirmed once more", () => {
  it.each([
    ["financial_spend", "Which of the two offers do we take?"],
    ["live_public_release", "Is everything ready for the first visitors?"],
    ["legal_or_policy", "Which text do we show before the sign-up?"],
    ["final_launch_signoff", "Does the shop open tomorrow?"],
  ])("a question asked with ownerGate %s", async (ownerGate, prompt) => {
    const team = await teamAtNoon();
    await team.managerTool("hq_ask_owner_decision", {
      projectId: "proj_atlas",
      prompt,
      choices: ["Yes, do it", "Not yet"],
      recommendedChoices: ["Yes, do it"],
      ownerGate,
    });
    const asked = ownerQueue(await team.board()).waiting.find((i) => i.kind === "decision") as (OwnerQueueItem & { card: DecisionCard }) | undefined;
    // The server knows that it is one of his 5 decisions.
    expect(asked?.card.category).toBe("approval");
    expect(ownerGateOf(asked!, "Yes, do it")).not.toBe("none");
  });
});
