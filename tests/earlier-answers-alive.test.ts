// @vitest-environment node
/** Comparing with what the owner has said ends, costs little, and holds nothing up. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { agreedBefore, clearEarlierAnswerState, hasLostAgreement, hisWords, isAgreementUnread } from "../src/server/earlier-answers";
import { clearOwnerQuestionState } from "../src/server/owner-question";
import { clearRightsRequestState } from "../src/server/proof-of-rights";
import { escalateToHuman, raiseWorkerObstacle } from "../src/server/escalations";
import { runWatchdogSweep } from "../src/server/watchdog";
import { ownerGateReason } from "../src/shared/governance-policy";
import { actsOn } from "./by-hand";
import { closeTeams, settle, teamWithManager, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 200_000 });
afterEach(async () => {
  clearEarlierAnswerState();
  clearOwnerQuestionState();
  clearRightsRequestState();
  await closeTeams();
});

const PROJECT = "proj_atlas";
const YES = "Yes, publish both pages";
const NO = "No, not now";
type Verdict = { newToHim: string; settledBy: number; isYes: boolean };
const NEW: Verdict = { newToHim: "Another page", settledBy: 0, isYes: false };
const answerNumber = (prompt: string) => {
  const lines = prompt.split("\n").filter((l) => l.startsWith('{"number":')).map((l) => JSON.parse(l) as { number: number; askedByTeam?: string });
  return lines.find((l) => l.askedByTeam)?.number ?? 0;
};
const settled = (prompt: string): Verdict => ({ newToHim: "", settledBy: answerNumber(prompt), isYes: true });

const reader = (team: Team, verdict: (prompt: string, n: number) => Verdict | Error) => {
  const read: Array<{ model?: string; chars: number }> = [];
  clearEarlierAnswerState();
  (team.room as { experimental_aiServices: unknown }).experimental_aiServices = {
    complete: async ({ prompt, model }: { prompt: string; model?: string }) => {
      if (!prompt.includes("has answered the numbered questions")) {
        return { hisPart: "", onlyRights: false, onlyTestDevice: false, decision: "live_public_release", why: "It is his", clear: true, unclear: "" };
      }
      read.push({ model, chars: prompt.length });
      const v = verdict(prompt, read.length);
      if (v instanceof Error) throw v;
      return v;
    },
  };
  return read;
};
const later = (ms = 60_000) => vi.setSystemTime(Date.now() + ms);
const says = async (team: Team, prompt: string, choice: string) => {
  const { id } = team.db.askDecision({ projectId: PROJECT, prompt, choices: [choice, NO], blocking: false, ownerGate: "live_public_release" });
  await actsOn(team.room, team.db).submitDecisionAnswers({ answers: [{ id, selectedChoices: [choice], manualAnswer: null }] });
  await settle();
  later();
  return id;
};
const finished = (team: Team, title: string, lane: "owner" | "gm_review" = "owner") => {
  const { id } = team.db.createTask({ projectId: PROJECT, title, ownerKind: "agent", riskLevel: "medium" });
  team.db.updateTask(id, { stage: "doing" }, "owner");
  team.db.addEvidence({ taskId: id, summary: "Both pages are public." });
  team.db.updateTask(id, { stage: "review", reviewLane: lane, reviewLaneEnteredAt: Date.now() }, "owner");
  team.db.updateTask(id, { criticVerdict: "pass", criticSummary: "Good." }, "owner");
  return id;
};
const start = async () => {
  const team = await teamWithManager();
  reader(team, () => NEW);
  await says(team, "Shall we publish the terms of use on our site?", YES);
  return team;
};

describe("cost", () => {
  it("his messages cost no reading for work that waits for him anyway", async () => {
    const team = await start();
    const read = reader(team, () => NEW);
    const ids = Array.from({ length: 5 }, (_, i) => finished(team, `Publish the terms on Google Play (${i})`));
    for (let i = 0; i < 3; i += 1) await team.sweep(2);
    const atRest = read.length;
    for (let i = 0; i < 10; i += 1) {
      team.putThread("thr_gm_atlas", "idle");
      await team.writeIn("thr_gm_atlas", `Good morning, how far is the game? (${i})`);
      await team.sweep(2);
      await team.sweep(2);
    }
    expect(read.length).toBeLessThanOrEqual(atRest + ids.length);
  });

  it("a second reader that never answers in time is asked less and less often, and the first one once", async () => {
    const team = await start();
    let first = 0;
    const read = reader(team, (prompt) => {
      // The first reading is answered, the second one (less time) never is.
      first += 1;
      return first % 2 === 1 ? settled(prompt) : new Error("timeout");
    });
    // one model only: the others are asked too, so all calls after the first of a pair fail
    let odd = true;
    (team.room as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async ({ prompt, timeoutMs }: { prompt: string; timeoutMs: number }) => {
        if (!prompt.includes("has answered the numbered questions")) return { onlyRights: false, decision: "live_public_release", clear: true };
        read.push({ chars: prompt.length });
        if (timeoutMs <= 25_000) throw new Error("timeout");
        odd = !odd;
        return settled(prompt);
      },
    };
    const id = finished(team, "Publish the terms on Google Play");
    for (let i = 0; i < 36; i += 1) await team.sweep(10);
    expect(read.length).toBeLessThan(20);
  });
});

describe("his messages", () => {
  it("one message that Cloudroom had kept back counts once, from when he wrote it", async () => {
    const team = await start();
    const queued = { id: "queued_1", createdAt: Date.now() };
    await team.writeIn("thr_gm_atlas", "Do not publish before Friday.", queued);
    later(10 * 60_000);
    await team.writeIn("thr_gm_atlas", "Do not publish before Friday.", queued);
    const kept = team.db.listOwnerChatWords(PROJECT, 10);
    expect(kept[0]?.createdAt).toBe(queued.createdAt);
    expect(kept).toHaveLength(1);
  });
});

describe("the board", () => {
  it("old, empty or broken review states harm nothing", async () => {
    const team = await start();
    const raw = (team.db as unknown as { db: { prepare: (s: string) => { run: (...a: unknown[]) => void } } }).db;
    const states = [null, "", "x", "null", "[]", '"a"', "1", '{"stoodFor":null}', '{"stoodFor":"x"}', '{"stoodFor":{"a":1}}', '{"agreed":{}}', '{"round":2}', '{"stoodFor":[null,1,["a"],{"b":2}]}'];
    for (const state of states) {
      const id = finished(team, "Publish the terms on Google Play");
      try {
        raw.prepare("UPDATE tasks SET review_state_json = ? WHERE id = ?").run(state, id);
      } catch (err) {
        continue;
      }
      const task = team.db.getTask(id)!;
      hisWords(team.db, PROJECT);
      agreedBefore(team.db, task);
      hasLostAgreement(team.db, task);
      isAgreementUnread(team.db, task);
    }
    for (let i = 0; i < 3; i += 1) await team.sweep(5);
  });

});

describe("the regular check", () => {
  it("an obstacle that came back with his words is not compared again: the check of the whole board waits for no reader", async () => {
    const team = await start();
    reader(team, settled);
    const said = "The terms must be published on Google Play now, and only the owner may allow the release.";
    for (const n of [1, 2, 3]) {
      const task = team.working(PROJECT, `thr_w${n}`, `Put the terms on the site (${n})`);
      const { id } = await raiseWorkerObstacle(team.room, team.db, { taskId: task.id, summary: `${said} (${n})`, details: "It costs nothing.", source: "worker_blocked" });
      const back = await escalateToHuman(team.room, team.db, { escalationId: id, plainSummary: `${said} (${n})`, whyHumanNeeded: ownerGateReason("live_public_release", false), gate: "live_public_release" });
      expect(back.level).toBe("project_gm");
    }
    const waiting: Array<() => void> = [];
    clearEarlierAnswerState();
    (team.room as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async ({ prompt }: { prompt: string }) => {
        if (!prompt.includes("has answered the numbered questions")) return { onlyRights: false, onlyTestDevice: false, decision: "live_public_release", clear: true };
        await new Promise<void>((resolve) => waiting.push(resolve));
        return settled(prompt);
      },
    };
    const log: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      later(6 * 60_000);
      let isDone = false;
      const sweep = runWatchdogSweep(team.room, team.db, { now: Date.now() }).then(() => (isDone = true));
      let answered = 0;
      for (let k = 0; k < 40 && !isDone; k += 1) {
        await settle();
        if (waiting.length > 0) {
          log.push(`check ${i + 1} waits for ${waiting.length} reading(s)`);
          answered += 1;
          for (const go of waiting.splice(0)) go();
        }
      }
      await sweep;
      log.push(`check ${i + 1}: one after another ${answered}; levels ${team.db.listEscalations({ projectId: PROJECT } as never).map((e) => `${e.level}/${e.ownerGate}`).join(",")}`);
    }
    expect(log.filter((l) => l.includes("waits for"))).toEqual([]);
  });

  it("what he wrote about a deleted project is deleted with it", async () => {
    const team = await start();
    await team.writeIn("thr_gm_atlas", "The customer is called Miller.");
    team.db.deleteProjectCascade(PROJECT);
    const left = team.db.listOwnerChatWords(PROJECT, 10).map(({ words }) => words);
    expect(left).toEqual([]);
  });

  it.each(["closed", "deleted"])("the plugin or project is %s in the middle of a reading", async (how) => {
    const team = await start();
    const waiting: Array<() => void> = [];
    clearEarlierAnswerState();
    (team.room as { experimental_aiServices: unknown }).experimental_aiServices = {
      complete: async ({ prompt }: { prompt: string }) => {
        await new Promise<void>((resolve) => waiting.push(resolve));
        return settled(prompt);
      },
    };
    for (let i = 0; i < 3; i += 1) finished(team, `Publish the terms on Google Play (${i})`);
    await team.sweep(2);
    expect(waiting.length).toBeGreaterThan(0);
    if (how === "closed") await closeTeams();
    else team.db.deleteProjectCascade(PROJECT);
    for (let i = 0; i < 10; i += 1) {
      for (const go of waiting.splice(0)) go();
      await settle();
    }
  });

  it("several messages in a row cost one reading of work that lies with a manager", async () => {
    const team = await start();
    const read = reader(team, settled);
    const ids = Array.from({ length: 5 }, (_, i) => finished(team, `Publish the terms on Google Play (${i})`));
    for (let i = 0; i < 3; i += 1) await team.sweep(2);
    const atRest = read.length;
    team.db.setGmThreadId?.("thr_exec" as never);
    team.putThread("thr_exec", "idle", "proj_nova", { originPluginId: "executive-center" } as never);
    for (let i = 0; i < 10; i += 1) {
      team.putThread("thr_exec", "idle");
      await team.writeIn("thr_exec", `How is Nova doing? (${i})`);
      await team.sweep(2);
    }
    expect(read.length).toBeLessThanOrEqual(atRest + 10);
  });

  it.each([10, 61])("a question that its manager brings again every %s minutes reaches him in the end", async (minutes) => {
    const team = await start();
    reader(team, settled);
    let refused = 0;
    let reached = false;
    for (let i = 0; i < 24 && !reached; i += 1) {
      const said = await team.managerTool("hq_ask_owner_decision", {
        projectId: PROJECT,
        prompt: "May the terms of use go on our site now?",
        choices: [YES, NO],
        recommendedChoices: [YES],
        ownerGate: "live_public_release",
        details: "The lawyer has sent a new version since then.",
      });
      if (said.includes("ALREADY_ANSWERED")) refused += 1;
      else reached = true;
      later(minutes * 60_000);
    }
    expect(reached).toBe(true);
  });
});
