// @vitest-environment node
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESIGN_WAITS_MS } from "../src/server/design-choice";
import { letCount } from "./by-hand";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()!();
});
const startBoard = () => startDesignBoard(cleanups);

describe("the owner chooses how something new looks, before it is built", () => {
  it("he gets the pictures, only the task that builds it rests, all other work goes on", async () => {
    const b = await startBoard();
    const out = await b.propose();
    expect(out).toMatchObject({ ok: true, waitsForOwner: true });
    expect(out.note).toContain("do not ask again");
    expect(b.card()).toMatchObject({ category: "design", blocking: true, appliedChoice: null, recommendedChoices: ["Calm list"] });
    expect(b.card()!.designOptions.map((o) => path.basename(o.previewPath ?? ""))).toEqual(["calm.png", "lively.png"]);
    expect(b.alerts.filter((a) => a.kind === "decision")).toHaveLength(1);
    expect(b.pushed).toHaveLength(1);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", startWait: { questionId: b.card()!.id, en: "Waits for you to choose the look" } });
    await b.rpc("dispatchTask", { taskId: b.other });
    expect(b.db.getTask(b.other)!.stage).toBe("doing");
  });

  it("his choice reaches the agent that builds it, and its work starts at once", async () => {
    const b = await startBoard();
    await b.propose();
    const before = b.startsOf(b.screen).length;
    await b.answer(b.card()!.id, ["Bright cards"]);
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    const started = b.startsOf(b.screen).slice(before);
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("The owner has chosen (How shall the first screen look?)");
    expect(started[0]).toContain('"Bright cards": Large cards');
    expect(started[0]).toContain("lively.png");
    expect(b.gmHeard("[DESIGN CHOICE & TASTE UPDATE]")).toHaveLength(1);
    expect(b.card()).toBeUndefined();
  });

  it("his own words count as a choice", async () => {
    const b = await startBoard();
    await b.propose();
    await b.answer(b.card()!.id, [], "Like the first one, but in blue");
    expect(b.startsOf(b.screen).at(-1)).toContain("In his own words: Like the first one, but in blue");
  });

  it("after 2 hours it goes on with the recommended look, once, and he can still choose another", async () => {
    const b = await startBoard();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS - 60_000);
    expect(b.db.getTask(b.screen)!.stage).toBe("backlog");
    await b.later(2 * 60_000);
    expect(b.db.getDecision(id)).toMatchObject({ status: "open", blocking: false, appliedChoice: "Calm list" });
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    expect(b.startsOf(b.screen).at(-1)).toContain('"Calm list": One column');
    await b.later(2 * 60_000);
    expect(b.gmHeard("[DESIGN GOES ON]")).toHaveLength(1);

    b.sent.length = 0;
    await b.answer(id, ["Bright cards"]);
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(b.screen)!.activeThreadId && m.text.includes('"Bright cards"'))).toHaveLength(1);
    expect(b.gmHeard('Until now the work followed "Calm list"')).toHaveLength(1);
  });

  it("when he then takes what is built already, nobody is disturbed", async () => {
    const b = await startBoard();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + 60_000);
    b.sent.length = 0;
    await b.answer(id, ["Calm list"]);
    expect(b.sent.filter((m) => m.text.includes("Calm list"))).toEqual([]);
  });

  it("at night nothing waits", async () => {
    const b = await startBoard();
    b.db.setOvernightMission({ active: true, startedAt: Date.now(), endsAt: Date.now() + 8 * 3_600_000, projectIds: ["proj_alpha"] } as never);
    expect(await b.propose()).toMatchObject({ waitsForOwner: false, proceedWith: "Calm list" });
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    expect(b.pushed).toEqual([]);
  });

  it("a night that begins while he has not chosen does not wait for the 2 hours", async () => {
    const b = await startBoard();
    await b.propose();
    b.db.setOvernightMission({ active: true, startedAt: Date.now(), endsAt: Date.now() + 8 * 3_600_000, projectIds: ["proj_alpha"] } as never);
    await b.later(60_000);
    expect(b.card()).toMatchObject({ blocking: false, appliedChoice: "Calm list" });
  });

  it("the night of another project chooses nothing for him here", async () => {
    const b = await startBoard();
    b.db.setOvernightMission({ active: true, startedAt: Date.now(), endsAt: Date.now() + 8 * 3_600_000, projectIds: ["proj_other"] } as never);
    expect(await b.propose()).toMatchObject({ waitsForOwner: true });
    await b.later(60_000);
    expect(b.card()).toMatchObject({ blocking: true, appliedChoice: null });
  });

  it("nothing goes on by itself in a project he has paused", async () => {
    const b = await startBoard();
    await b.propose();
    b.db.updateProjectProfile({ projectId: "proj_alpha", pausedByOwner: true, pauseReason: "owner" } as never);
    await b.later(DESIGN_WAITS_MS + 60_000);
    expect(b.card()).toMatchObject({ blocking: true, appliedChoice: null });
  });

  it("a second question for the same task takes the place of the first, and the task rests for it", async () => {
    const b = await startBoard();
    await b.propose();
    const first = b.card()!.id;
    await b.propose({ prompt: "Which of the two first screens do you like?" });
    expect(b.db.getDecision(first)).toBeNull();
    const cards = b.db.listOpenDecisions().filter((d) => d.category === "design");
    expect(cards.map((d) => d.prompt)).toEqual(["Which of the two first screens do you like?"]);
    await b.answer(cards[0]!.id, ["Calm list"]);
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
  });
});

describe("a question about designs needs pictures", () => {
  it("without a usable picture nobody is asked, and the manager hears which one is missing", async () => {
    const b = await startBoard();
    const outside = await b.picture("elsewhere.png", b.root);
    const drawing = await b.picture("drawing.svg");
    for (const bad of [null, path.join(b.root, "alpha", "gone.png"), outside, drawing]) {
      const { error } = await b.propose({ options: b.options(undefined, bad) });
      expect(error).toContain("PICTURES_MISSING");
      expect(error).toContain("Bright cards");
      expect(error).not.toContain("Calm list");
    }
    expect([b.card(), b.pushed, b.db.getTask(b.screen)!.stage]).toEqual([undefined, [], "doing"]);
  });

  it("where pictures are impossible the team decides, and he can see and change it", async () => {
    const b = await startBoard();
    const out = await b.propose({ options: b.options(null, null), withoutPictures: "It is a sound, not a screen." });
    expect(out).toMatchObject({ ok: true, waitsForOwner: false, proceedWith: "Calm list" });
    expect(b.card()).toMatchObject({ blocking: false, appliedChoice: "Calm list" });
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(b.screen)!.activeThreadId && m.text.includes('"Calm list"'))).toHaveLength(1);
    expect(b.pushed).toEqual([]);
  });

  it("he who leaves designs to the team is not asked", async () => {
    const b = await startBoard();
    await b.rpc("updateProjectProfile", { projectId: "proj_alpha", designAutopilot: true });
    await letCount(b.bb);
    expect(await b.propose({ options: b.options(null, null) })).toMatchObject({ ok: true, waitsForOwner: false });
    expect(b.card()).toMatchObject({ blocking: false });
  });

  it("words he cannot know do not reach him here either", async () => {
    const b = await startBoard();
    expect((await b.propose({ prompt: "T11.0B: which layout for DashboardGrid.tsx?" })).error).toContain("OWNER_WOULD_NOT_UNDERSTAND");
    expect(b.card()).toBeUndefined();
  });
});

describe("he changes an answer he has given before", () => {
  it("the manager and the agent at work hear that it replaces the earlier one", async () => {
    const b = await startBoard();
    const card = b.db.askDecision({
      projectId: "proj_alpha", taskId: b.screen, prompt: "Shall the shop open on Fridays?", choices: ["Yes", "No"], recommendedChoices: ["Yes"],
    });
    await b.answer(card.id, ["Yes"]);
    b.sent.length = 0;
    await b.answer(card.id, ["No"]);
    expect(b.gmHeard('He changed his mind: this replaces his earlier answer "Yes"')).toHaveLength(1);
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(b.screen)!.activeThreadId && m.text.includes("Owner selection: No"))).toHaveLength(1);
  });
});
