// @vitest-environment node
/** What he says in unusual ways, and what still fits when the team has written a lot. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { agreedBefore, clearEarlierAnswerState, hasLostAgreement, hisWords } from "../src/server/earlier-answers";
import { clearOwnerQuestionState } from "../src/server/owner-question";
import { clearRightsRequestState } from "../src/server/proof-of-rights";
import { actsOn } from "./by-hand";
import { closeTeams, settle, teamWithManager, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 120_000 });
afterEach(async () => {
  clearEarlierAnswerState();
  clearOwnerQuestionState();
  clearRightsRequestState();
  await closeTeams();
});

const PROJECT = "proj_atlas";
const YES = "Yes, publish both pages";
const NO = "No, not now";
const STOP = "Nothing goes public before the lawyer has answered.";
const NEW = { newToHim: "Another amount", stoppedBy: 0, settledBy: 0, isYes: false };
type Entry = { number: number; hisWords: string; askedByTeam?: string };
const entries = (prompt: string) => prompt.split("\n").flatMap((l) => (l.startsWith('{"number":') ? [JSON.parse(l) as Entry] : []));
/** The yes settles it, unless any words of his refuse. */
const careful = (prompt: string) => {
  const all = entries(prompt);
  const yes = all.find((e) => e.askedByTeam && e.hisWords.includes(YES));
  const no = all.find((e) => /lawyer|don't|توقف/i.test(e.hisWords));
  return !yes || no ? { ...NEW, stoppedBy: no?.number ?? 0 } : { newToHim: "", stoppedBy: 0, settledBy: yes.number, isYes: true };
};
const reader = (team: Team, verdict: (prompt: string) => unknown = careful) => {
  const read: string[] = [];
  clearEarlierAnswerState();
  (team.room as { experimental_aiServices: unknown }).experimental_aiServices = {
    complete: async ({ prompt }: { prompt: string }) => {
      if (!prompt.includes("has answered the numbered questions")) {
        return { hisPart: "", onlyRights: false, onlyTestDevice: false, decision: "live_public_release", why: "It is his", clear: true, unclear: "" };
      }
      read.push(prompt);
      return verdict(prompt);
    },
  };
  return read;
};
const later = (ms = 60_000) => vi.setSystemTime(Date.now() + ms);
const says = async (team: Team, prompt: string, choice: string, more: Record<string, unknown> = {}) => {
  const { id } = team.db.askDecision({ projectId: PROJECT, prompt, choices: [choice, NO], blocking: false, ownerGate: "live_public_release", ...more } as never);
  await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id, selectedChoices: [choice], manualAnswer: null }] });
  await settle();
  later();
  return id;
};
const start = async () => {
  const team = await teamWithManager();
  reader(team, () => NEW);
  await says(team, "Shall we publish the terms of use on our site?", YES);
  return team;
};
const finished = (team: Team, title = "Publish the terms on Google Play") => {
  const { id } = team.db.createTask({ projectId: PROJECT, title, ownerKind: "agent", riskLevel: "medium" });
  team.db.updateTask(id, { stage: "doing" }, "owner");
  team.db.addEvidence({ taskId: id, summary: "Both pages are public." });
  team.db.updateTask(id, { stage: "review", reviewLane: "owner", reviewLaneEnteredAt: Date.now() }, "owner");
  team.db.updateTask(id, { criticVerdict: "pass", criticSummary: "Good." }, "owner");
  return id;
};
const ask = (team: Team) =>
  team.managerTool("hq_ask_owner_decision", { projectId: PROJECT, prompt: "May the terms of use go on our site now?", choices: ["Yes, do it", NO], recommendedChoices: ["Yes, do it"], ownerGate: "live_public_release" });
const approve = async (team: Team, taskId: string) =>
  (await team.managerTool("hq_gm_review_task", { taskId, action: "approve_technical", auditNote: "Compared with his answer." })).includes('approved\\": true');
const look = async (team: Team, n = 3) => {
  for (let i = 0; i < n; i += 1) await team.sweep(10);
};
const writes = async (team: Team, text: string, queued?: { id: string; createdAt: number }) => {
  team.putThread("thr_gm_atlas", "idle");
  await team.writeIn("thr_gm_atlas", text, queued);
  await settle();
};

describe("a message in the queue", () => {
  it("is heard like one that was not queued", async () => {
    const team = await start();
    reader(team);
    const id = finished(team);
    await look(team);
    await writes(team, STOP);
    later();
    expect(await approve(team, id)).toBe(false);
  });

  it("that he has changed while it waited, after he had said something else elsewhere, is heard", async () => {
    const team = await start();
    reader(team);
    const id = finished(team);
    // The manager is busy: the hook sees the message at once, and Cloudroom queues it.
    await writes(team, "How far are the terms?");
    const row = { id: "queued_1", createdAt: Date.now() + 5 };
    later();
    await writes(team, "And how is the game?");
    await look(team);
    expect(agreedBefore(team.db, team.db.getTask(id)!)).not.toBeNull();
    // He edits the queued row, and the manager gets it when its turn is over.
    await writes(team, STOP, row);
    later();
    expect({ lost: hasLostAgreement(team.db, team.db.getTask(id)!), approved: await approve(team, id) }).toEqual({ lost: true, approved: false });
  });

  it("that went back into the queue once, and that he has changed since, is heard", async () => {
    const team = await start();
    reader(team);
    const id = finished(team);
    const row = { id: "queued_1", createdAt: Date.now() };
    await writes(team, "How far are the terms?", row);
    await look(team);
    expect(agreedBefore(team.db, team.db.getTask(id)!)).not.toBeNull();
    await writes(team, STOP, row);
    later();
    const said = await ask(team);
    expect({ heard: team.db.listOwnerChatWords(PROJECT, 10).some(({ words }) => words === STOP), withheld: said.includes("That still holds"), approved: await approve(team, id) }).toEqual({
      heard: true,
      withheld: false,
      approved: false,
    });
  });

  it("counts once when the hook has seen it before it was queued", async () => {
    const team = await start();
    await writes(team, "How far are the terms?");
    later(10 * 60_000);
    await writes(team, "How far are the terms?", { id: "queued_1", createdAt: Date.now() - 10 * 60_000 + 5 });
    expect(team.db.listOwnerChatWords(PROJECT, 10)).toHaveLength(1);
  });
});

describe("a press that the last run of the program left behind", () => {
  it("counts until it is carried out, however long the program was closed", async () => {
    const team = await start();
    reader(team);
    const id = finished(team);
    await look(team);
    const other = team.db.askDecision({ projectId: PROJECT, prompt: "Do the terms stay public after the lawyer's letter?", choices: [YES, NO], blocking: false, ownerGate: "live_public_release" });
    await team.rpc("holdOwnerAction", { kind: "answer", id: other.id, selectedChoices: [NO], manualAnswer: null });
    later(10 * 60_000);
    await team.restart();
    reader(team);
    expect(team.db.listHeldActions()).toHaveLength(1);
    const said = await ask(team);
    expect({ approved: await approve(team, id), withheld: said.includes("That still holds"), stillHeld: team.db.listHeldActions().length }).toEqual({ approved: false, withheld: false, stillHeld: 1 });
  });
});

describe("one word", () => {
  it.each(["Don't!", "لا..توقف", "🛑don't!"])("%s is heard", async (word) => {
    const team = await start();
    reader(team);
    const id = finished(team);
    await look(team);
    await writes(team, word);
    later(6 * 60_000);
    await look(team, 2);
    const said = await ask(team);
    expect({ approved: await approve(team, id), withheld: said.includes("That still holds") }).toEqual({ approved: false, withheld: false });
  });
  it.each(["Hunter2!x", "correct-horse-battery-staple", "pa$$word", "$500"])("%s is not kept, and whatever depends on it is new to him", async (word) => {
    const team = await start();
    await writes(team, word);
    expect(team.db.listOwnerChatWords(PROJECT, 10).map(({ words }) => words)).toEqual([expect.stringContaining("whatever depends on it is new to him")]);
  });
});

describe("a choice for an agent's program with a limit in writing beside it", () => {
  it("a comparison hears that he wrote something as well", async () => {
    const team = await start();
    team.working(PROJECT, "thr_w1", "Write the price list");
    const request = {
      id: "int_1",
      status: "pending",
      createdAt: Date.now(),
      payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Which pages go public?", options: [{ value: "a", label: "Both" }, { value: "b", label: "None" }] }] },
    };
    team.cloudroom().stub("threads.interactions.list", (async () => [request]) as never);
    team.cloudroom().stub("threads.interactions.resolve", (async () => ({})) as never);
    await team.board();
    await team.rpc("respondPendingInteraction", { threadId: "thr_w1", interactionId: "int_1", category: "user_question", answers: { q1: { selected: ["a"], freeText: STOP } } });
    later();
    const [heard] = hisWords(team.db, PROJECT);
    expect(heard!.answer).toMatch(/^Both \(He also wrote something with it\./);
    expect(heard!.answer).toContain("whatever depends on it is new to him");
    expect(JSON.stringify(heard)).not.toContain("lawyer");
  });
});

describe("the length", () => {
  const busyWeek = async (chars: number) => {
    const team = await start();
    for (let i = 0; i < 12; i += 1) {
      const task = team.working(PROJECT, `thr_w${i}`, `Room ${i} of the game`);
      await says(team, `Which colour does room ${i} get?`, `Colour ${i}`, { taskId: task.id, ownerGate: "none" });
      if (chars > 0) for (let k = 0; k < 4; k += 1) team.db.addEvidence({ taskId: task.id, summary: `Step ${k} of room ${i} is done. `.padEnd(chars / 4, "The walls are painted and checked. ") });
    }
    later();
    const read = reader(team);
    const said = await ask(team);
    return { sawHisYes: read.length > 0 && entries(read[0]!).some((e) => e.hisWords.includes(YES)), answered: said.includes("ALREADY_ANSWERED") };
  };
  it("his yes is found among 12 later answers about other work", async () => {
    expect(await busyWeek(0)).toEqual({ sawHisYes: true, answered: true });
  });
  it("his yes is found as well when that other work has reported since", async () => {
    expect(await busyWeek(3_600)).toEqual({ sawHisYes: true, answered: true });
  });
  it("his yes is found in a project with a long goal and five long notes", async () => {
    const team = await start();
    await team.rpc("updateProjectProfile", { projectId: PROJECT, ultimateGoal: "A shop for tea. ".repeat(300) });
    for (let i = 0; i < 5; i += 1) await team.rpc("addProjectReferenceNote", { projectId: PROJECT, label: `Text ${i}`, noteText: "The story of our tea. ".repeat(340) });
    later();
    const read = reader(team);
    const said = await ask(team);
    expect({ read: read.length > 0, answered: said.includes("ALREADY_ANSWERED") }).toEqual({ read: true, answered: true });
  });
});
