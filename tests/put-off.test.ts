// @vitest-environment node
/** What the owner puts off, and what reaches his phone: both follow the list of what waits for him. */
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { DESIGN_WAITS_MS, goOnWithDesigns } from "../src/server/design-choice";
import { escalateToHuman, raiseWorkerObstacle } from "../src/server/escalations";
import { leaveReviewToOwner } from "../src/server/orchestrator";
import { sendHeldPhoneAlerts, sendPhonePushAlert } from "../src/server/phone-push";
import { requestAgentTakeoverHandoff } from "../src/server/takeover";
import { ownerQueue } from "../src/shared/owner-queue";
import { actsOn } from "./by-hand";
import { closeTeams, DAY, MINUTE, settle, teamWithManager, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);

const HOUR = 60 * MINUTE;
const KEY = "The build needs the signing key of the owner.";

/** A task whose agent is stuck and has ended its turn. */
async function stuck(team: Team, title = "Build the shop for Android", threadId = "thr_w1") {
  const task = team.working("proj_atlas", threadId, title);
  const obstacle = await raiseWorkerObstacle(team.room, team.db, { taskId: task.id, summary: KEY, source: "worker_blocked" });
  await team.turnEnds(threadId);
  await team.turnEnds("thr_gm_atlas");
  return { task, obstacle };
}
const ask = async (team: Team, taskId: string | null, prompt: string, replacesDecisionId?: string) => {
  await team.managerTool("hq_ask_owner_decision", {
    projectId: "proj_atlas",
    ...(taskId ? { taskId } : {}),
    ...(replacesDecisionId ? { replacesDecisionId } : {}),
    prompt,
    choices: ["Yes", "No"],
    recommendedChoices: ["Yes"],
    ownerGate: "financial_spend",
  });
  await settle();
  return team.db.getSnapshot().decisions.find((d) => d.prompt === prompt)!;
};
const toHim = async (team: Team, id: string) => {
  await escalateToHuman(team.room, team.db, { escalationId: id, plainSummary: KEY, whyHumanNeeded: "Only you have it.", choices: ["I have added it", "Later"] });
  await settle();
};
const lists = async (team: Team) => {
  const queue = ownerQueue(await team.board());
  return { waiting: queue.waiting.map((i) => i.key), later: queue.later.map((i) => i.key) };
};
const putOff = (team: Team, key: string, hours: number | null) =>
  team.rpc("remindMeLater", { key, until: hours === null ? null : Date.now() + hours * HOUR });
/** What has reached him so far: on his phone, and on the screen. */
const reached = (team: Team) => ({ phone: team.pushes.length, screen: team.notices().length });
const managerHeard = (team: Team, words: string) =>
  team.sent.filter((m) => m.threadId === "thr_gm_atlas" && m.text.includes(words)).map((m) => m.text);

describe("what comes up on his screen", () => {
  const matters: Record<string, (team: Team) => Promise<unknown>> = {
    "a question": (team) => ask(team, null, "Pay for the store account?"),
    "an obstacle": async (team) => toHim(team, (await stuck(team, "T4.1: Build the shop")).obstacle.id),
    "a step for his own hands": async (team) => {
      const { id: taskId } = team.working("proj_atlas", "thr_w1", "Publish the app");
      await requestAgentTakeoverHandoff(team.room, team.db, { taskId, kind: "browser_auth", summary: "Sign in to the store" });
    },
    "a permission": async (team) => {
      team.db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "autopilot_gated" });
      team.working("proj_atlas", "thr_w1", "Publish the app");
      await team.asksPermission("thr_w1", "npm publish");
    },
    "finished work": async (team) => {
      const { id } = team.working("proj_atlas", "thr_w1", "T4.2: Draw the logo");
      leaveReviewToOwner(team.room, team.db, team.db.updateTask(id, { stage: "review" }, "owner"));
    },
    "finished work with a step of his own": async (team) => {
      const { id } = team.working("proj_atlas", "thr_w1", "Draw the logo");
      team.db.createSubtask({ taskId: id, title: "Send the photo", ownerKind: "human" });
      leaveReviewToOwner(team.room, team.db, team.db.updateTask(id, { stage: "review" }, "owner"));
    },
    "what he has put off": async (team) => {
      const { id } = await ask(team, null, "Pay for the store account?");
      await putOff(team, `decision_${id}`, 1);
      await team.check(HOUR + MINUTE);
    },
  };
  it.each(Object.keys(matters))("bears the key of its card and the name he reads there: %s", async (matter) => {
    const team = await teamWithManager();
    await matters[matter]!(team);
    const { waiting } = await lists(team);
    expect(waiting).toHaveLength(1);
    expect(team.notices().map((notice) => notice.key)).toContain(waiting[0]);
    expect(new Set(team.notices().map((notice) => notice.key)).size).toBe(1);
    expect([...team.notices(), ...team.pushes].map(({ title }) => title).join()).not.toMatch(/T4\./);
  });

  it("tells two matters of the same work apart", async () => {
    const team = await teamWithManager();
    const task = team.working("proj_atlas", "thr_w1", "Draw the logo");
    const card = await ask(team, task.id, "Pay for the drawing?");
    leaveReviewToOwner(team.room, team.db, team.db.updateTask(task.id, { stage: "review" }, "owner"));
    const keys = [`decision_${card.id}`, `review_${task.id}`];
    expect((await lists(team)).waiting.sort()).toEqual(keys);
    expect(team.notices().map((notice) => notice.key)).toEqual(keys);
  });

  it("says of news that it has no card", async () => {
    const team = await teamWithManager();
    team.db.updateProjectProfile({ projectId: "proj_atlas", budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } });
    await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId: "thr_w1", totalTokens: 1200 });
    expect(team.notices().map(({ kind, key }) => ({ kind, key }))).toEqual([{ kind: "escalation", key: null }]);
  });

  it("is sent from one place, which asks for that key", () => {
    const sources = ["server.ts", ...readdirSync("src/server").map((name) => `src/server/${name}`)];
    expect(sources.filter((file) => /publish\(\s*"owner-attention"/.test(readFileSync(file, "utf8")))).toEqual(["src/server/screen-notice.ts"]);
  });
});

describe("a matter he has put off", () => {
  it("is not brought up before its time, whatever its managers do, and then once", async () => {
    const team = await teamWithManager();
    const { task, obstacle } = await stuck(team);
    const card = await ask(team, task.id, "Pay for the store account?");
    expect(reached(team)).toEqual({ phone: 1, screen: 1 });
    await putOff(team, `decision_${card.id}`, 3);
    await toHim(team, obstacle.id);
    await ask(team, task.id, "May we buy the account of the store?");
    for (let i = 0; i < 5; i += 1) await team.check(30 * MINUTE);
    expect(reached(team)).toEqual({ phone: 1, screen: 1 });
    expect((await lists(team)).waiting).toEqual([]);

    await team.check(31 * MINUTE);
    expect((await lists(team)).waiting).toHaveLength(2);
    expect(team.pushes.slice(1)).toEqual([expect.objectContaining({ title: "Waiting for you: 2" })]);
    expect(team.pushes[1]!.text.split("\n").sort()).toEqual([
      "Atlas: May we buy the account of the store?",
      "Atlas: Pay for the store account?",
    ]);
    expect(team.notices().slice(1).map((n) => n.title).sort()).toEqual(["May we buy the account of the store?", "Pay for the store account?"]);
    for (let i = 0; i < 4; i += 1) await team.check(30 * MINUTE);
    expect(reached(team)).toEqual({ phone: 2, screen: 3 });
  });

  it("that was settled or that he has brought back himself is not brought up", async () => {
    const team = await teamWithManager();
    const paid = await ask(team, null, "Pay for the store account?");
    await team.check();
    const shown = await ask(team, null, "Pay for the fonts?");
    await team.check(2 * MINUTE);
    const before = reached(team);
    for (const { id } of [paid, shown]) await putOff(team, `decision_${id}`, 2);
    await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id: paid.id, selectedChoices: ["No"] }] });
    await putOff(team, `decision_${shown.id}`, null);
    expect(await lists(team)).toEqual({ waiting: [`decision_${shown.id}`], later: [] });
    for (let i = 0; i < 4; i += 1) await team.check(HOUR);
    expect(reached(team)).toEqual(before);
  });

  it("waits for the morning when its time lies in the hours in which his phone is silent", async () => {
    const team = await teamWithManager();
    team.db.setPhonePushSettings({ quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 });
    const card = await ask(team, null, "Pay for the store account?");
    await putOff(team, `decision_${card.id}`, 11.5);
    await team.check(11.5 * HOUR + MINUTE);
    expect(reached(team)).toEqual({ phone: 1, screen: 2 });
    await team.check(7 * HOUR);
    expect(reached(team)).toEqual({ phone: 1, screen: 2 });
    await team.check(HOUR);
    expect(team.pushes.slice(1)).toEqual([expect.objectContaining({ title: "Atlas", text: "Pay for the store account?" })]);
    await team.check(HOUR);
    expect(reached(team)).toEqual({ phone: 2, screen: 2 });
  });

  it("brings the next question about the same work with it, and an obstacle that stands behind the question", async () => {
    const team = await teamWithManager();
    const { task, obstacle } = await stuck(team);
    await toHim(team, obstacle.id);
    const before = reached(team);
    await putOff(team, `escalation_${obstacle.id}`, 4);
    const card = await ask(team, task.id, "Pay for the store account?");
    expect(await lists(team)).toEqual({ waiting: [], later: [`decision_${card.id}`] });
    // Both come back when he says so, and both go again.
    await putOff(team, `decision_${card.id}`, null);
    expect((await lists(team)).waiting).toEqual([`decision_${card.id}`]);
    await putOff(team, `decision_${card.id}`, 2);
    team.db.deleteDecision(card.id);
    expect(await lists(team)).toEqual({ waiting: [], later: [`escalation_${obstacle.id}`] });
    expect(reached(team)).toEqual(before);
  });

  it("stays put off when its manager writes the question again", async () => {
    const team = await teamWithManager();
    const { task } = await stuck(team);
    const card = await ask(team, task.id, "Pay for the store account?");
    await putOff(team, `decision_${card.id}`, 3);
    const before = reached(team);
    team.db.setDecisionSentBack(card.id, Date.now());
    const again = await ask(team, task.id, "Pay 25 dollars once for the account of the store?", card.id);
    expect(await lists(team)).toEqual({ waiting: [], later: [`decision_${again.id}`] });
    expect(reached(team)).toEqual(before);
    await team.check(3 * HOUR);
    expect(team.pushes.slice(before.phone)).toMatchObject([{ text: "Pay 25 dollars once for the account of the store?" }]);
  });

  it("keeps an obstacle of the same task quiet, but not one of another task", async () => {
    const team = await teamWithManager();
    const { task, obstacle } = await stuck(team);
    team.db.createSubtask({ taskId: task.id, title: "Connect your phone", ownerKind: "human" });
    expect((await lists(team)).waiting).toEqual([`own_step_${task.id}`]);
    await putOff(team, `own_step_${task.id}`, 2);
    await toHim(team, obstacle.id);
    expect([await lists(team), reached(team)]).toEqual([{ waiting: [], later: [`escalation_${obstacle.id}`] }, { phone: 0, screen: 0 }]);

    const other = await stuck(team, "Build the shop for iPhone", "thr_w2");
    await toHim(team, other.obstacle.id);
    expect((await lists(team)).waiting).toEqual([`escalation_${other.obstacle.id}`]);
    expect(reached(team)).toEqual({ phone: 1, screen: 1 });
  });

  it("is told to its manager once, with the time, and to nobody while the project is stopped", async () => {
    const team = await teamWithManager();
    const card = await ask(team, null, "Pay for the store account?");
    await putOff(team, `decision_${card.id}`, 5);
    const LATER = "[THE OWNER ANSWERS LATER]";
    for (let i = 0; i < 3; i += 1) {
      await team.check();
      await team.turnEnds("thr_gm_atlas");
    }
    await team.restart();
    await team.check();
    expect(managerHeard(team, LATER)).toHaveLength(1);
    expect(managerHeard(team, LATER)[0]).toContain(`question ${card.id}, "Pay for the store account?": 05:00 PM`);

    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: true, stopActive: true });
    await settle();
    await putOff(team, `decision_${card.id}`, 30);
    for (let i = 0; i < 2; i += 1) await team.check();
    expect(managerHeard(team, LATER)).toHaveLength(1);
    await team.rpc("pauseOrResumeProject", { projectId: "proj_atlas", paused: false });
    await settle();
    for (let i = 0; i < 3; i += 1) await team.check();
    expect(managerHeard(team, LATER)).toHaveLength(2);
    expect(managerHeard(team, LATER)[1]).toContain("Tuesday, December 29");
  });

  it("stays quiet when an agent asks for his hand again, and when finished work is handed in again", async () => {
    const team = await teamWithManager();
    // Here he approves everything himself.
    team.db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "supervised" });
    const sign = team.working("proj_atlas", "thr_w1", "Publish the shop");
    const signIn = () => requestAgentTakeoverHandoff(team.room, team.db, { taskId: sign.id, kind: "browser_auth", summary: "Sign in to the store" });
    const session = await signIn();
    const done = team.working("proj_atlas", "thr_w2", "Draw the logo");
    const handIn = () => leaveReviewToOwner(team.room, team.db, team.db.updateTask(done.id, { stage: "review" }, "owner"));
    handIn();
    await team.check(2 * MINUTE);
    const before = reached(team);
    await putOff(team, `takeover_${session.id}`, 2);
    await putOff(team, `review_${done.id}`, 3);
    await signIn();
    handIn();
    await team.check(2 * MINUTE);
    expect(reached(team)).toEqual(before);

    await team.check(2 * HOUR);
    expect(team.notices().slice(before.screen)).toMatchObject([{ kind: "takeover", taskId: sign.id }]);
    expect(team.pushes.slice(before.phone)).toMatchObject([{ title: "Atlas", text: "Sign in to the store" }]);
    await team.check(HOUR);
    expect(team.notices().slice(before.screen + 1)).toMatchObject([{ kind: "approval", taskId: done.id, title: "\u2068Draw the logo\u2069: waits for your approval" }]);
    expect(team.pushes.slice(before.phone + 1)).toMatchObject([{ text: "\u2068Draw the logo\u2069: waits for your approval" }]);
  });

  it("that is a choice between looks is not chosen for him, not even at night, until 2 hours after its time", async () => {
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
    await putOff(team, `decision_${card.id}`, 6);
    const chosen = () => team.db.getDecision(card.id)?.appliedChoice ?? null;
    await team.check(DESIGN_WAITS_MS + MINUTE);
    const night = vi.spyOn(team.db, "getOvernightMission").mockReturnValue({ active: true, projectIds: ["proj_atlas"] } as never);
    await goOnWithDesigns(team.room, team.db);
    night.mockRestore();
    await team.check(4 * HOUR);
    expect(chosen()).toBe(null);
    await team.check(DESIGN_WAITS_MS - 5 * MINUTE);
    expect(chosen()).toBe(null);
    await team.check(10 * MINUTE);
    expect(chosen()).toBe("Calm");
  });

  it("comes back before its time when he acts on it: he does not understand it, or what he pressed fails", async () => {
    const team = await teamWithManager();
    const { obstacle } = await stuck(team);
    await toHim(team, obstacle.id);
    await putOff(team, `escalation_${obstacle.id}`, 9);
    await team.rpc("explainDecision", { id: obstacle.id });
    expect((await lists(team)).waiting).toEqual([]);
    await toHim(team, obstacle.id);
    expect((await lists(team)).waiting).toEqual([`escalation_${obstacle.id}`]);

    const terms = team.db.createTask({ projectId: "proj_atlas", title: "Bring the shop into the store", ownerKind: "agent" });
    team.db.createSubtask({
      taskId: terms.id,
      title: "Accept the terms of service in the Google Play Console",
      ownerKind: "human",
      humanOnlyReason: "payment_legal_or_owner_signoff",
    });
    const key = `own_step_${terms.id}`;
    await putOff(team, key, 9);
    await team.rpc("holdOwnerAction", { kind: "hand_over", id: terms.id });
    await team.rpc("undoOwnerAction", { key });
    expect((await lists(team)).later).toEqual([key]);
    await team.rpc("holdOwnerAction", { kind: "hand_over", id: terms.id });
    await team.check();
    expect((await team.board()).heldActions).toMatchObject([{ key, state: "failed" }]);
    expect((await lists(team)).waiting).toContain(key);
  });
});

describe("his phone", () => {
  it("rings once when what he pressed did not work, because he may have closed the board", async () => {
    const team = await teamWithManager();
    const task = team.db.createTask({ projectId: "proj_atlas", title: "Bring the shop into the store", ownerKind: "agent" });
    team.db.createSubtask({
      taskId: task.id,
      title: "Accept the terms of service in the Google Play Console",
      ownerKind: "human",
      humanOnlyReason: "payment_legal_or_owner_signoff",
    });
    await team.rpc("holdOwnerAction", { kind: "hand_over", id: task.id });
    await team.check();
    await team.check();
    expect(team.pushes).toMatchObject([
      { title: "Atlas", text: "Only you can do this step: \u2068Accept the terms of service in the Google Play Console\u2069" },
    ]);
    await team.check(DAY / 2);
    expect(team.pushes).toHaveLength(1);
  });

  it("does not ring for what he has just answered, for work he has taken over, or for a project he has hidden", async () => {
    const team = await teamWithManager();
    team.db.setPhonePushSettings({ quietHoursEnabled: true, quietStartHour: 11, quietEndHour: 13 });
    const answered = await ask(team, null, "Pay for the store account?");
    const sign = team.working("proj_atlas", "thr_w1", "Publish the shop");
    const session = await requestAgentTakeoverHandoff(team.room, team.db, { taskId: sign.id, kind: "browser_auth", summary: "Sign in to the store" });
    await team.managerTool("hq_ask_owner_decision", { projectId: "proj_nova", prompt: "Pay for the fonts?", choices: ["Yes", "No"], recommendedChoices: ["Yes"], ownerGate: "financial_spend" });
    expect((await lists(team)).waiting).toHaveLength(3);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await team.rpc("holdOwnerAction", { kind: "answer", id: answered.id, selectedChoices: ["No"], manualAnswer: null });
    team.db.updateTakeoverSession(session.id, { status: "human_active" });
    team.db.updateProjectProfile({ projectId: "proj_nova", hidden: true });
    await sendHeldPhoneAlerts(team.room, team.db);
    expect(team.pushes).toEqual([]);
    // He takes his answer back: the question waits again, and he has seen it.
    await team.rpc("undoOwnerAction", { key: `decision_${answered.id}` });
    await team.check(2 * MINUTE);
    expect(team.pushes).toEqual([]);
  });

  it("does not ring for news without a card, unless he has asked for it", async () => {
    const team = await teamWithManager();
    team.db.updateProjectProfile({ projectId: "proj_atlas", budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } });
    const work = team.working("proj_atlas", "thr_w1", "Build the shop");
    await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId: "thr_w1", totalTokens: 850 });
    expect(reached(team)).toEqual({ phone: 0, screen: 1 });

    const item = team.db.enqueueMergeItem({ projectId: "proj_atlas", taskId: work.id, environmentId: "env_1", branchName: "work" });
    const stuckMerge = () =>
      sendPhonePushAlert(team.room, team.db, { category: "merge_conflict", about: { kind: "merge", id: item.id }, threadId: "thr_w1", title: "Not joined", text: "Two changes do not fit" });
    expect(await stuckMerge()).toMatchObject({ sent: false });
    team.db.setPhonePushSettings({ onMergeConflict: true });
    expect(await stuckMerge()).toEqual({ sent: true });
  });
});

describe("a board on which everything waits for him", () => {
  it("is quiet: the regular check sends nothing to him, to a manager or to an agent", async () => {
    const team = await teamWithManager();
    await ask(team, null, "Pay for the store account?");
    const later = await ask(team, null, "Pay for the fonts?");
    await putOff(team, `decision_${later.id}`, 20 * 24);
    const { obstacle } = await stuck(team);
    await toHim(team, obstacle.id);
    const sign = team.working("proj_atlas", "thr_w2", "Publish the shop");
    await requestAgentTakeoverHandoff(team.room, team.db, { taskId: sign.id, kind: "browser_auth", summary: "Sign in to the store" });
    await team.turnEnds("thr_w2");
    // In the other project he approves everything himself.
    team.db.updateProjectProfile({ projectId: "proj_nova", autonomyMode: "supervised", autopilotEnabled: false });
    const logo = team.working("proj_nova", "thr_w3", "Draw the logo");
    leaveReviewToOwner(team.room, team.db, team.db.updateTask(logo.id, { stage: "review" }, "owner"));
    await team.turnEnds("thr_w3");
    expect((await lists(team)).waiting).toHaveLength(4);

    const count = () => ({ ...reached(team), sent: team.sent.length, spawned: team.spawned.length, stopped: team.stopped.length });
    for (let i = 0; i < 4; i += 1) {
      await team.check(10 * MINUTE);
      for (const { id } of [...team.threads.values()].filter((t) => t.status === "active")) await team.turnEnds(id);
    }
    const quiet = count();
    await team.check();
    await team.check();
    expect(count()).toEqual(quiet);
    for (let i = 0; i < 12; i += 1) await team.check(20 * MINUTE);
    await team.check(DAY);
    expect(count()).toEqual(quiet);
    expect((await lists(team)).waiting).toHaveLength(4);
  });
});
