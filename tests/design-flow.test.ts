// @vitest-environment node
import { rm, utimes } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCapabilityCacheForTest } from "../src/server/capability-registry";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { DESIGN_WAITS_MS } from "../src/server/design-choice";
import { bootstrapGoalPlan } from "../src/server/goal-planner";
import { buildQuestionLayout } from "../src/app/owner-answer";
import { letCount } from "./by-hand";
import { heldKey } from "../src/shared/held-action";
import { startDesignBoard } from "./design-fixture";
import { NAMES_ONE_OF_THEM, SAYS_DO_NOT, WANTS_NONE_OF_THEM } from "./his-answers";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  resetCapabilityCacheForTest();
  while (cleanups.length > 0) await cleanups.pop()!();
});
const start = (more?: Parameters<typeof startDesignBoard>[1]) => startDesignBoard(cleanups, more);
type Board = Awaited<ReturnType<typeof start>>;

/** What the agents of a new task are really sent, step by step: plan, build, verify. */
async function promptsOf(b: Board, title: string, more: Record<string, unknown> = {}, projectId = "proj_alpha", steps = 3) {
  const id = await b.newTask(title, projectId, more);
  await b.rpc("dispatchTask", { taskId: id });
  for (let i = 1; i < steps; i += 1) {
    await b.endStep(id);
    expect(b.db.getTask(id)!.currentStepIndex, title).toBe(i);
  }
  return { id, prompts: b.startsOf(id) };
}

const SCREEN_HEADING = "## What people see and use";
const OPTIONS_ASKED = "2 to 4 quick previews";

describe("what the agents of a task are sent", () => {
  it("a new app gets a task to settle and previews to make, once, and the builder gets measures and checks", async () => {
    const b = await start();
    const { prompts } = await promptsOf(b, "صمّم تطبيقًا لإدارة مواعيد عيادة");
    expect(prompts).toHaveLength(3);
    const [plan, build, verify] = prompts as [string, string, string];
    expect(plan).toContain("who uses it, what they came to do");
    expect(plan).toContain(OPTIONS_ASKED);
    expect(plan).toContain("different in what comes first or in how the task gets done, not only in colours");
    expect(plan).toContain("toSeatId seat_gm");
    expect(build).toContain("If the handoff says that previews were sent, send none again");
    expect(build).toContain("the main path, the error and the way back from it");
    expect(verify).toContain("Do not take the builder's word for it");
    expect(verify).not.toContain(OPTIONS_ASKED);
  });

  it("server work gets no screen rules in any step, in both languages", async () => {
    const b = await start();
    for (const [title, steps] of [
      ["تصميم مخطط قاعدة البيانات", 3],
      ["تعديل API الترقيم", 1],
      ["Design the database schema", 1],
      ["Change the pagination API", 1],
    ] as const) {
      const { prompts } = await promptsOf(b, title, {}, "proj_alpha", steps);
      expect(prompts, title).toHaveLength(steps);
      for (const prompt of prompts) expect(prompt, title).not.toMatch(/## What people|touch targets|previews|impeccable/);
    }
  });

  it("a review only forbids changes also in the step called Implement", async () => {
    const b = await start();
    const { prompts } = await promptsOf(b, "راجع نموذج التسجيل فقط");
    expect(prompts[1]).toContain("Implement the scoped task changes");
    for (const prompt of prompts) {
      expect(prompt).toContain("Change, format, commit and merge nothing, also where this step says to implement something");
      expect(prompt).not.toContain(OPTIONS_ASKED);
      expect(prompt).not.toContain("It is no dashboard");
    }
  });

  it("a page named like a review is built in every step", async () => {
    const b = await start();
    for (const title of ["Audit log page", "Review page for customers to rate a product"]) {
      const { prompts } = await promptsOf(b, title);
      expect(prompts).toHaveLength(3);
      for (const prompt of prompts) {
        expect(prompt).not.toMatch(/This task is a review only|commit and merge nothing/);
        expect(prompt).toContain("a title that only names a page means that the page is to be built");
      }
    }
  });

  it("a new app whose result is a signed file still gets its previews and rules", async () => {
    const b = await start();
    for (const [title, targetOutcome] of [
      ["صمّم تطبيق بلاغات مجتمعية", "نسخة APK موقّعة تعمل على الهاتف ويرسل المواطن بلاغًا مع صورة."],
      ["أنشئ تطبيق أسئلة للعائلة", "ملف AAB جاهز للمتجر، ويلعب الجميع معًا."],
    ] as const) {
      const { prompts } = await promptsOf(b, title, { targetOutcome });
      expect(prompts[0], title).toContain(OPTIONS_ASKED);
      for (const prompt of prompts) expect(prompt, title).toContain(SCREEN_HEADING);
    }
  });

  it("an order to look at a screen and improve it forbids nothing", async () => {
    const b = await start();
    const { prompts } = await promptsOf(b, "راجع شاشة الدخول وخلّها أسهل", { targetOutcome: "يدخل المستخدم بخطوتين، مع تقرير قصير بما تغيّر" });
    for (const prompt of prompts) {
      expect(prompt).not.toContain("commit and merge nothing");
      expect(prompt).toContain("Where they order or describe something to build or to change, that is the task, and the following holds");
    }
  });

  it("a small repair opens no design question", async () => {
    const b = await start();
    for (const title of ["أصلح قصّ اسم عربي في صف واحد", "Fix a clipped Arabic name in one row"]) {
      const { prompts } = await promptsOf(b, title, {}, "proj_alpha", 2);
      for (const prompt of prompts) {
        expect(prompt, title).toContain("This is a limited repair");
        expect(prompt, title).not.toContain(OPTIONS_ASKED);
      }
    }
  });

  it("a public page is told what a public page needs, sound and effects keep their own advice", async () => {
    const b = await start();
    const page = (await promptsOf(b, "حسّن صفحة تعريف عامة", {}, "proj_alpha", 1)).prompts[0]!;
    expect(page).toContain("It is no dashboard");
    expect(page).not.toContain("Work screen:");
    for (const title of ["إضافة صوت عند الفوز", "Short animation after a booking"]) {
      const prompt = (await promptsOf(b, title, {}, "proj_alpha", 1)).prompts[0]!;
      expect(prompt, title).toContain("## What people hear and see move");
      expect(prompt, title).not.toContain(SCREEN_HEADING);
    }
  });
});

describe("a look is chosen once and holds for the whole project", () => {
  it("his choice reaches later pages and all their steps, and no other project", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const { prompts } = await promptsOf(b, "أضف صفحة تعديل موعد");
    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) {
      expect(prompt).toContain("The owner chose this");
      expect(prompt).toContain('"Bright cards": Large cards');
      expect(prompt).toContain("lively.png");
      expect(prompt).not.toContain(OPTIONS_ASKED);
      expect(prompt).not.toContain("Calm list");
    }

    await b.useProject("proj_beta");
    const other = await promptsOf(b, "أضف صفحة تعديل موعد", {}, "proj_beta");
    for (const prompt of other.prompts) expect(prompt).not.toMatch(/Bright cards|lively\.png|The owner chose/);
    const picture = (name: string) => b.picture(name, path.join(b.root, "beta"));
    const mine = b.options(await picture("one.png"), await picture("two.png"));
    expect(await b.propose({ options: mine }, "proj_beta")).toMatchObject({ waitsForOwner: true });
    await b.answer(b.card()!.id, ["Calm list"]);
    const beta = (await promptsOf(b, "Add a page for payments", {}, "proj_beta", 1)).prompts[0]!;
    expect(beta).toContain('"Calm list": One column');
    expect(beta).not.toContain("Bright cards");
    const alpha = (await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]!;
    expect(alpha).toContain('"Bright cards": Large cards');
    expect(alpha).not.toContain("Calm list");
  });

  it("the later steps of the task that asked know it too, and none hears it twice in one message", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const from = b.startsOf(b.screen).length;
    await b.endStep(b.screen);
    await b.endStep(b.screen);
    const steps = b.startsOf(b.screen).slice(from - 1);
    expect(steps).toHaveLength(3);
    for (const prompt of steps) expect(prompt.split('"Bright cards": Large cards')).toHaveLength(2);
  });

  it("what the team chose is never called his choice", async () => {
    const b = await start();
    await b.propose({ options: b.options(null, null), withoutPictures: "No browser runs here." });
    const prompt = (await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]!;
    expect(prompt).toContain("The team chose this for now");
    expect(prompt).toContain("never call it his choice");
    expect(prompt).not.toContain("The owner chose this");
  });

  it("a page of the project opens no second question, and a part of its own can", async () => {
    const b = await start();
    await b.propose();
    const page = await b.newTask("Add a page for payments");
    expect((await b.propose({ taskId: page })).error).toContain("LOOK_IS_BEING_CHOSEN");
    await b.answer(b.card()!.id, ["Bright cards"]);
    const refused = await b.propose({ taskId: page });
    expect(refused.error).toMatch(/LOOK_IS_SET: This project has its look: \\?"Bright cards/);
    expect(b.card()).toBeUndefined();
    expect(b.db.getTask(page)!.startWait?.questionId).toBeUndefined();
    expect(await b.propose({ taskId: page, newLookBecause: "The public site is a product of its own." })).toMatchObject({ waitsForOwner: true });
  });

  it("a new identity that was asked for starts afresh, and then holds before the old one", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const { id, prompts } = await promptsOf(b, "أعد تصميم التطبيق بهوية بصرية جديدة", {}, "proj_alpha", 1);
    expect(prompts[0]).toContain("This asks for a new look on purpose");
    expect(prompts[0]).toContain(OPTIONS_ASKED);
    expect(prompts[0]).not.toMatch(/The owner chose this|follow those instead/);
    await b.propose({ taskId: id, prompt: "How shall the new identity look?", newLookBecause: "He asked for a new identity." });
    await b.answer(b.card()!.id, ["Calm list"]);
    const page = (await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]!;
    expect(page.indexOf('"Calm list": One column')).toBeGreaterThan(0);
    expect(page.indexOf('"Calm list": One column')).toBeLessThan(page.indexOf('"Bright cards": Large cards'));
    expect(page).toContain("The newest comes first");
  });

  it("a sound that was chosen is not the look of the project, in either order", async () => {
    const b = await start();
    const sound = await b.newTask("Add a sound when someone wins");
    const sounds = { taskId: sound, prompt: "Which sound for a win?", options: b.options(null, null), withoutPictures: "A sound has no picture." };
    await b.propose(sounds);
    const login = await promptsOf(b, "Build the login screen", {}, "proj_alpha", 1);
    expect(login.prompts[0]).not.toMatch(/Calm list|The team chose this/);
    expect(await b.propose({ taskId: login.id })).toMatchObject({ waitsForOwner: true });
    b.sent.length = 0;
    expect((await b.propose(sounds)).error).toContain("SEEN_BEFORE");
    const others = b.options(null, null).map((option, i) => ({ ...option, title: ["Bells", "Cheers"][i]! }));
    expect((await b.propose({ ...sounds, options: others })).error).toBeUndefined();
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(login.id)!.activeThreadId)).toEqual([]);
  });

  /** Two new pictures and their options, as a manager sends them after his words. */
  const nextOptions = async (b: Board, name: string, titles = ["Dark board", "Big map"]) =>
    b.options(await b.picture(`${name}-1.png`), await b.picture(`${name}-2.png`)).map((option, i) => ({ ...option, title: titles[i]! }));
  /** The task sends its question, and he answers it a minute later. */
  const answerInWords = async (b: Board, words: string, selected: string[] = []) => {
    const { id } = b.card()!;
    vi.setSystemTime(Date.now() + 60_000);
    await b.answer(id, selected, words);
  };
  const putOff = (b: Board, taskId: string, ownerQuestionId: string) =>
    b.managerTool("hq_gm_review_task", { projectId: undefined, taskId, action: "defer_waiting", auditNote: "It follows the look.", ownerQuestionId });
  const lines = (...parts: string[]) => expect.stringContaining(parts.join("\n"));

  it("all his words reach the agent and the manager as they are, with the options in the order he saw", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.answer(id, [], "Something calmer please");
    const started = b.startsOf(b.screen).at(-1)!;
    expect(started.split(OPTIONS_ASKED)).toHaveLength(2);
    expect(started).toContain("In his own words: Something calmer please\nHis card showed, in this order:");
    expect(started).not.toMatch(/no options to choose from|has no look yet/);

    expect([WANTS_NONE_OF_THEM.length, NAMES_ONE_OF_THEM.length]).toEqual([57, 27]);
    const { activeThreadId } = b.db.getTask(b.screen)!;
    for (const words of [...WANTS_NONE_OF_THEM, ...NAMES_ONE_OF_THEM, ...SAYS_DO_NOT]) {
      b.sent.length = 0;
      await b.answer(id, [], words);
      const [agent] = b.sent.filter((m) => m.threadId === activeThreadId);
      const [manager] = b.gmHeard("[DESIGN CHOICE & TASTE UPDATE]");
      for (const text of [agent!.text, manager!.text]) {
        expect(text, words).toContain(`In his own words: ${words}\nHis card showed, in this order:\n1. "Calm list" (recommended): One column Picture: `);
        expect(text, words).toMatch(/calm\.png\n2\. "Bright cards": Large cards Picture: .*lively\.png\n/);
        expect(text, words).toMatch(/If he names one, also with a change .+, mixes two .+ or leaves it to you \(then it is the recommended one\), .+ with his changes\. If he wants none of them, something else or another try, .+ him what he means/);
        expect(text, words).not.toMatch(/Build exactly this|The owner chose this|The owner has chosen|The owner wants none/);
      }
      expect(agent!.text.split(OPTIONS_ASKED), words).toHaveLength(2);
    }
  });

  it("only a press on an option is a choice, and his words beside it can point to another one", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "with the button of the second", ["Calm list"]);
    const started = b.startsOf(b.screen).at(-1)!;
    expect(started).toContain('Build exactly this, and let later screens of the project follow it.\n"Calm list": One column');
    expect(started).toEqual(lines("In his own words: with the button of the second", "His card showed, in this order:", '1. "Calm list"'));
    expect(started).not.toContain("If he names one");
    expect((await b.propose({ options: await nextOptions(b, "next") })).error).toContain('ALREADY_ANSWERED: He has answered this question for this task: \\"Calm list');
  });

  it("the numbers are those of his card, also where his taste has changed the order", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const page = await b.newTask("Build the shop screen");
    await b.rpc("dispatchTask", { taskId: page });
    await b.propose({ taskId: page, newLookBecause: "A part of its own." });
    const shown = b.card()!.designOptions.map((o) => o.title);
    const order = buildQuestionLayout(b.card()!, "en").options.map((o) => o.title);
    expect(order).toEqual(["Bright cards", "Calm list"]);
    expect(shown).toEqual(order);
    await b.answer(b.card()!.id, [], "الأول بس بلون أفتح");
    expect(b.startsOf(page).at(-1)).toMatch(/1\. "Bright cards"[^\n]*\n2\. "Calm list"/);
  });

  it("after his words the next question is welcome, with new pictures, and says all he has seen", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "مو حلوين");
    const again = await b.propose({ prompt: "Which of these new ones?" });
    expect(again.error).toMatch(/SEEN_BEFORE: He has seen \\?"Calm list\\?" for this task and answered: \\?"مو حلوين/);
    expect(b.card()).toBeUndefined();

    expect(await b.propose({ options: await nextOptions(b, "second") })).toMatchObject({ waitsForOwner: true });
    await answerInWords(b, "ما عجبوني، أبي غيرهم");
    for (const text of [b.startsOf(b.screen).at(-1)!, b.gmHeard("ما عجبوني").at(-1)!.text]) {
      expect(text).toContain('1. "Dark board"');
      expect(text).toContain('Shown to him before, so not again: "Calm list", "Bright cards". Then he answered: "مو حلوين"');
    }
    expect((await b.propose()).error).toContain("SEEN_BEFORE");
    expect(await b.propose({ newLookBecause: "He asked to see the first ones again." })).toMatchObject({ waitsForOwner: true });
    await b.answer(b.card()!.id, ["Bright cards"]);
    expect(b.startsOf(b.screen).at(-1)).toContain("Build exactly this");
  });

  it("he has seen an option by its name or by its picture, unless that was made anew", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "مو حلوين");
    const [calm, lively] = b.options();
    const copied = [{ ...calm!, previewPath: await b.picture("copy-1.png") }, { ...lively!, title: "Big map", previewPath: await b.picture("copy-2.png") }];
    expect((await b.propose({ options: copied })).error).toMatch(/SEEN_BEFORE: He has seen \\?"Calm list.* with new pictures and names of their own/);
    const renamed = [{ ...calm!, title: "Dark board" }, { ...lively!, title: "Big map" }];
    expect((await b.propose({ options: renamed })).error).toContain("SEEN_BEFORE");
    const later = new Date(Date.now() + 60_000);
    for (const name of ["calm.png", "lively.png"]) await utimes(path.join(b.root, "alpha", name), later, later);
    expect(await b.propose({ options: renamed })).toMatchObject({ waitsForOwner: true });
  });

  it.each(SAYS_DO_NOT)("a word like don't in his answer stops nothing: %s", async (words) => {
    const b = await start();
    await b.propose();
    await answerInWords(b, words);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "doing", blockedKind: "none" });
    expect(b.startsOf(b.screen).at(-1)).toContain(`In his own words: ${words}`);
    expect(await b.propose({ options: await nextOptions(b, "second") })).toMatchObject({ waitsForOwner: true });
  });

  it("each answer of his allows one next question, and one he did not answer counts like any other", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "الأول بس بلون أفتح");
    expect(await b.propose({ options: await nextOptions(b, "second") })).toMatchObject({ waitsForOwner: true });
    // The open question itself can still get better pictures, but not the options he has turned down.
    expect(await b.propose({ options: await nextOptions(b, "better") })).toMatchObject({ waitsForOwner: true });
    expect((await b.propose()).error).toContain("SEEN_BEFORE");
    await b.later(DESIGN_WAITS_MS + 60_000);
    expect(b.card()).toMatchObject({ blocking: false, appliedChoice: "Dark board" });
    const third = await nextOptions(b, "third", ["Soft waves", "Two columns"]);
    for (const options of [await nextOptions(b, "better"), third]) {
      expect((await b.propose({ options })).error).toMatch(/LOOK_IS_SET: .*Dark board.* chosen by the team until he chooses/);
    }
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");

    await answerInWords(b, "ما عجبوني");
    expect((await b.propose({ options: await nextOptions(b, "better") })).error).toContain("SEEN_BEFORE");
    expect(await b.propose({ options: third })).toMatchObject({ waitsForOwner: true });
  });

  it("what the team chose at night is not put to him again in the morning", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "مو حلوين");
    b.db.setOvernightMission({ active: true, startedAt: Date.now(), endsAt: Date.now() + 8 * 3_600_000, projectIds: ["proj_alpha"] } as never);
    const second = await nextOptions(b, "second");
    expect(await b.propose({ options: second })).toMatchObject({ waitsForOwner: false });
    b.db.setOvernightMission({ active: false } as never);
    expect((await b.propose({ options: second })).error).toContain("LOOK_IS_SET");
  });

  it("an agent at work hears his answer once, and its step does not start again", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + 60_000);
    const { activeThreadId } = b.db.getTask(b.screen)!;
    const heard = () => b.sent.filter((m) => m.threadId === activeThreadId).map((m) => m.text);
    b.sent.length = 0;
    await b.answer(id, [], "مو حلوين");
    expect(heard()).toEqual([expect.stringContaining("In his own words: مو حلوين")]);
    const before = b.startsOf(b.screen).length;
    await b.endStep(b.screen);
    expect(b.db.getTask(b.screen)!.currentStepIndex).toBe(1);
    const next = b.startsOf(b.screen).slice(before);
    expect(next).toHaveLength(1);
    expect(next[0]).toContain("If the handoff says that new ones were sent, send none again");
    expect(next[0]!.split(OPTIONS_ASKED)).toHaveLength(2);

    // He presses while the builder is at work: it hears that once too.
    b.sent.length = 0;
    await b.answer(id, ["Bright cards"]);
    const builder = b.db.getTask(b.screen)!.activeThreadId;
    expect(b.sent.filter((m) => m.threadId === builder && m.text.includes("Build exactly this"))).toHaveLength(1);
    await b.endStep(b.screen);
    expect(b.db.getTask(b.screen)!.currentStepIndex).toBe(2);
  });

  it("what he answers after the building goes back to the step that builds, not to the one that checks", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + 60_000);
    await b.endStep(b.screen);
    await b.endStep(b.screen);
    expect(b.db.getTask(b.screen)!.currentStepIndex).toBe(2);
    b.sent.length = 0;
    await b.answer(id, [], "الثاني بس بلون أفتح");
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(b.screen)!.activeThreadId)).toEqual([]);
    await b.endStep(b.screen);
    expect(b.db.getTask(b.screen)!.currentStepIndex).toBe(1);
    expect(b.startsOf(b.screen).at(-1)).toContain("In his own words: الثاني بس بلون أفتح");
  });

  it.each([
    ["presses an option of the first question", ["Bright cards"], null, "Build exactly this"],
    ["writes something new below the first question", [], "الثاني بس بلون أفتح", "In his own words: الثاني بس بلون أفتح"],
  ] as const)("when he %s while the second is open, that settles it", async (_name, selected, words, says) => {
    const b = await start();
    const page = await b.newTask("Add a page for payments");
    await b.propose();
    const first = b.card()!.id;
    await answerInWords(b, "مو حلوين");
    await b.propose({ options: await nextOptions(b, "second") });
    const second = b.card()!.id;
    expect(await putOff(b, page, second)).toMatchObject({ ok: true });
    const before = b.startsOf(b.screen).length;
    vi.setSystemTime(Date.now() + 60_000);
    await b.answer(first, [...selected], words);
    expect(b.card()).toBeUndefined();
    expect(b.db.getDecision(second)).toBeNull();
    expect(b.gmHeard(`Taken back, because this answer is newer: How shall the first screen look? (${second}).`)).toHaveLength(1);
    const [started, ...more] = b.startsOf(b.screen).slice(before);
    expect(more).toEqual([]);
    expect(started).toContain(says);
    if (words) {
      expect(started).toContain('Shown to him before, so not again: "Dark board", "Big map". Then he did not answer');
      expect(b.db.getTask(page)!.startWait).toMatchObject({ questionId: first });
    } else {
      expect(started).not.toContain("Dark board");
      b.db.updateTask(b.other, { stage: "done" }, "owner");
      await vi.waitFor(() => expect(b.startsOf(page).at(-1)).toContain('"Bright cards": Large cards'), 5000);
    }
    await b.later(DESIGN_WAITS_MS + 60_000);
    expect(b.startsOf(b.screen)).toHaveLength(before + 1);
    expect(b.gmHeard("[DESIGN GOES ON]")).toEqual([]);
  });

  it("the option the team had begun with is news again after his words, and his later press on its way counts", async () => {
    const b = await start();
    await b.propose();
    const first = b.card()!.id;
    await b.later(DESIGN_WAITS_MS + 60_000);
    await answerInWords(b, "مو حلوين");
    await b.propose({ options: await nextOptions(b, "second") });
    const second = b.card()!.id;
    b.db.holdAction({ key: heldKey.answer(second), kind: "answer", projectId: "proj_alpha", label: "Dark board", act: { kind: "answer" } as never, dueAt: Date.now() + 9_000, createdAt: Date.now() });
    await b.answer(first, ["Calm list"]);
    expect(b.db.getDecision(second)).toMatchObject({ status: "open" });
    b.db.dropHeldAction(heldKey.answer(second));
    await b.answer(first, ["Bright cards"]);
    await b.answer(first, ["Calm list"]);
    expect(b.db.getDecision(second)).toBeNull();
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    expect(b.sent.filter((m) => m.threadId === b.db.getTask(b.screen)!.activeThreadId).at(-1)!.text).toContain('"Calm list": One column');
  });

  it("when he changes his mind before an agent is free, it gets only his last answer", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    for (const title of ["Clean the database", "Speed up the search", "Write the help"]) await b.rpc("dispatchTask", { taskId: await b.newTask(title) });
    const before = b.startsOf(b.screen).length;
    await b.answer(id, [], "مو حلوين");
    await b.answer(id, ["Calm list"]);
    await b.answer(id, ["Bright cards"]);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(b.db.getTaskStartState(b.screen).feedback.map((f) => f.text)).toEqual([expect.stringContaining('follow it.\n"Bright cards": Large cards')]);
  });

  it("other screens and later steps hear his words and the options, and never that he chose", async () => {
    const b = await start();
    await b.propose();
    await answerInWords(b, "لا هذا ولا ذاك، أبغى شيء أهدأ");
    const page = (await promptsOf(b, "أضف صفحة تعديل موعد", {}, "proj_alpha", 1)).prompts[0]!;
    expect(page).toEqual(lines("In his own words: لا هذا ولا ذاك، أبغى شيء أهدأ", "His card showed, in this order:", '1. "Calm list"'));
    expect(page).toContain("follow none of them: unless your task is to make new ones, build only what every look needs until he has chosen.");
    expect(page).not.toMatch(/The owner chose this|2 to 4 quick previews/);
    const other = await b.newTask("Add a page for payments");
    expect((await b.propose({ taskId: other, options: await nextOptions(b, "other") })).error).toMatch(/LOOK_IS_BEING_CHOSEN: .* in his own words/);

    await b.endStep(b.screen);
    const next = b.startsOf(b.screen).at(-1)!;
    expect(next).toContain("In his own words: لا هذا ولا ذاك، أبغى شيء أهدأ");
    expect(next).not.toMatch(/no options to choose from|The owner chose this/);
  });

  it("the task that asked goes by its own answer, also where the project has an older look", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const site = await b.newTask("Build the public site");
    await b.rpc("dispatchTask", { taskId: site });
    await b.propose({ taskId: site, newLookBecause: "The public site is a product of its own.", options: await nextOptions(b, "site") });
    await answerInWords(b, "Start over");
    const prompt = b.startsOf(site).at(-1)!;
    expect(prompt).toContain("In his own words: Start over");
    expect(prompt).not.toContain("The owner chose this");
  });

  it("only the task that asked goes on after his words, the others rest for the next question", async () => {
    const b = await start();
    const others = [await b.newTask("Add a page for payments"), await b.newTask("Add a profile page")];
    await b.propose();
    const first = b.card()!.id;
    for (const taskId of others) {
      expect(await putOff(b, taskId, first)).toMatchObject({ ok: true });
    }
    // Whatever ran before they were put off does not count.
    const before = others.map((id) => b.startsOf(id).length);
    const starts = () => others.map((id, i) => b.startsOf(id).length - before[i]!);
    await answerInWords(b, "None of these, show me other options");
    expect(b.db.getTask(b.screen)!.stage).toBe("doing");
    expect(b.gmHeard(`Still put off for this look: ${others.join(", ")}. If he names one of the options, start them now`)).toHaveLength(1);
    await b.later(30 * 60_000);
    expect(starts()).toEqual([0, 0]);

    await b.propose({ options: await nextOptions(b, "second") });
    const second = b.card()!.id;
    expect(others.map((id) => b.db.getTask(id)!.startWait)).toEqual([expect.objectContaining({ questionId: second, retryAt: null }), expect.objectContaining({ questionId: second, retryAt: null })]);
    // Only 3 tasks work at the same time here, so this one makes room.
    b.db.updateTask(b.other, { stage: "done" }, "owner");
    await b.answer(second, ["Big map"]);
    await vi.waitFor(() => expect(starts()).toEqual([1, 1]), 5000);
    for (const id of others) expect(b.startsOf(id).at(-1)).toContain('"Big map": Large cards');
  });

  it("the manager can start a task that rests, where his words name an option", async () => {
    const b = await start();
    const page = await b.newTask("Add a page for payments");
    await b.propose();
    expect(await putOff(b, page, b.card()!.id)).toMatchObject({ ok: true });
    const before = b.startsOf(page).length;
    await answerInWords(b, "الأول بس بلون أفتح");
    expect(b.gmHeard(`Still put off for this look: ${page}. If he names one of the options, start them now with hq_dispatch_task.`)).toHaveLength(1);
    expect((await b.managerTool("hq_dispatch_task", { projectId: undefined, taskId: page })).error).toBeUndefined();
    await vi.waitFor(() => expect(b.startsOf(page)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(page).at(-1)).toContain("In his own words: الأول بس بلون أفتح");
  });

  it("a new app that he answers in words makes its next options once in a message", async () => {
    const b = await start();
    const app = await b.newTask("Design an app for managing clinic appointments");
    await b.rpc("dispatchTask", { taskId: app });
    await b.propose({ taskId: app });
    await answerInWords(b, "None of these, show me other options");
    const prompt = b.startsOf(app).at(-1)!;
    expect(prompt.split(OPTIONS_ASKED)).toHaveLength(2);
    expect(prompt).not.toMatch(/has no look yet|no options to choose from/);
    await b.endStep(app);
    const build = b.startsOf(app).at(-1)!;
    expect(build).toContain("If the handoff says that new ones were sent, send none again");
    expect(build.split(OPTIONS_ASKED)).toHaveLength(2);
    await b.endStep(app);
    const verify = b.startsOf(app).at(-1)!;
    expect(verify).toContain("Judge the look by his words");
    expect(verify).not.toContain(OPTIONS_ASKED);
  });

  it("his late words reach whoever follows the look the team or he had chosen, and a finished task is named", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + 60_000);
    const page = await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1);
    const heard = (taskId: string) => b.sent.filter((m) => m.threadId === b.db.getTask(taskId)!.activeThreadId).map((m) => m.text);
    b.sent.length = 0;
    await b.answer(id, [], "None of these, show me other options");
    expect(heard(b.screen)[0]).toContain("In his own words: None of these, show me other options");
    expect(heard(page.id)).toEqual([expect.stringContaining("this holds also for what you have built already")]);
    expect(b.gmHeard('Until now the work followed "Calm list"')).toHaveLength(1);

    await b.answer(id, ["Bright cards"]);
    const shop = await b.newTask("Add a page for the shop");
    for (const done of [b.screen, shop]) b.db.updateTask(done, { stage: "review" }, "owner");
    b.sent.length = 0;
    const starts = b.spawned.length;
    await b.answer(id, [], "كلها سيئة");
    expect(heard(page.id)).toEqual([expect.stringContaining("In his own words: كلها سيئة")]);
    const [told] = b.gmHeard("[DESIGN CHOICE & TASTE UPDATE]");
    expect(told!.text).toContain(`The task of this question (${b.screen}) is finished already, so nobody works on it by itself`);
    expect(told!.text).toContain(`"Add a page for the shop" (${shop}). Once it is settled which look he wants, look whether they follow it`);
    expect(b.spawned).toHaveLength(starts);
  });

  it.each(["review", "done"] as const)("a page that is finished (%s) is built anew when he then presses another option", async (stage) => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.answer(id, ["Bright cards"]);
    b.db.updateTask(b.screen, { stage }, "owner");
    b.sent.length = 0;
    const starts = b.startsOf(b.screen).length;
    const lessons = b.db.listProjectLessons("proj_alpha").length;
    await b.answer(id, ["Calm list"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(starts + 1), 5000);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "doing", currentStepIndex: 1 });
    const prompt = b.startsOf(b.screen).at(-1)!;
    expect(prompt).toMatch(/Build exactly this[^]*Calm list/);
    expect(prompt).not.toMatch(/Build exactly this[^]*Bright cards/);
    const told = b.gmHeard("Calm list");
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain(`so task ${b.screen} goes back by itself to be built in this one`);
    expect(b.db.listProjectLessons("proj_alpha").length).toBe(lessons);

    await b.answer(id, ["Calm list"]);
    b.db.updateTask(b.screen, { stage }, "owner");
    await b.answer(id, ["Calm list"]);
    expect(b.startsOf(b.screen)).toHaveLength(starts + 1);
  });

  it("in a paused project his words wait for the manager with the options and the rule", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: true });
    b.sent.length = 0;
    await b.answer(id, [], "الثاني، وما عجبني الأول");
    expect(b.sent).toEqual([]);
    await b.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: false });
    await vi.waitFor(() => expect(b.gmHeard("الثاني، وما عجبني الأول")).toHaveLength(1), 5000);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(2), 5000);
    expect(b.startsOf(b.screen)[1]).toContain("In his own words: الثاني، وما عجبني الأول");
    expect(b.gmHeard("الثاني، وما عجبني الأول")[0]!.text).toMatch(/1\. "Calm list"[^]*2\. "Bright cards"[^]*If he names one, /);
  });

  it("without a next question nobody rests for ever", async () => {
    const b = await start();
    const other = await b.newTask("Add a page for payments");
    await b.propose();
    expect(await putOff(b, other, b.card()!.id)).toMatchObject({ ok: true });
    const before = b.startsOf(other).length;
    await answerInWords(b, "الأول بس بلون أفتح");
    await b.later(DESIGN_WAITS_MS - 60_000);
    expect(b.startsOf(other)).toHaveLength(before);
    await b.later(2 * 60_000);
    await vi.waitFor(() => expect(b.startsOf(other)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(other).at(-1)).toMatch(/If he names one, .+ follow that with his changes\./);
  });

  it("the look of a map is the look of an app about places, and is asked once", async () => {
    const b = await start();
    const app = await b.newTask("صمّم تطبيق بلاغات على خريطة");
    await b.rpc("dispatchTask", { taskId: app });
    const question = { taskId: app, prompt: "أي شكل للخريطة تفضّل؟" };
    await b.propose(question);
    await b.answer(b.card()!.id, ["Bright cards"]);
    const prompt = b.startsOf(app).at(-1)!;
    expect(prompt).toContain("Build exactly this");
    expect(prompt).not.toMatch(/has no look yet|2 to 4 quick previews/);
    expect((await b.propose(question)).error).toContain("ALREADY_ANSWERED");
    expect(b.card()).toBeUndefined();
  });

  it("a question about a part that he has answered is not put to him again", async () => {
    const b = await start();
    const question = { taskId: await b.newTask("Prepare the first draft"), prompt: "Which hero for our game?" };
    await b.propose(question);
    await b.answer(b.card()!.id, ["Bright cards"]);
    expect((await b.propose(question)).error).toMatch(/ALREADY_ANSWERED.*Bright cards/);
    expect(await b.propose({ ...question, newLookBecause: "He asked for other heroes." })).toMatchObject({ waitsForOwner: true });
  });

  it("the manager hears which pages were finished while he was choosing", async () => {
    const b = await start();
    await b.propose();
    const page = await b.newTask("Add a page for payments");
    const server = await b.newTask("Change the pagination API");
    for (const id of [page, server]) b.db.updateTask(id, { stage: "review" }, "owner");
    await b.answer(b.card()!.id, ["Bright cards"]);
    const [told] = b.gmHeard("[DESIGN CHOICE & TASTE UPDATE]");
    expect(told!.text).toContain(`Finished before this was chosen, so nobody has told them: "Add a page for payments" (${page}).`);
    expect(told!.text).not.toContain(server);
  });

  it("a choice about one part leaves the look of the project open", async () => {
    const b = await start();
    await b.propose({ taskId: await b.newTask("Prepare the first draft"), prompt: "Which hero for our game?" });
    await b.answer(b.card()!.id, ["Bright cards"]);
    expect(await b.propose()).toMatchObject({ waitsForOwner: true });
  });

  it("the look of an app about sound holds like any other", async () => {
    const b = await start();
    const app = await b.newTask("Design a music app");
    await b.propose({ taskId: app, prompt: "Which layout for the music player, with its logo?" });
    await b.answer(b.card()!.id, ["Bright cards"]);
    expect((await promptsOf(b, "Add a page for playlists", {}, "proj_alpha", 1)).prompts[0]).toMatch(/The owner chose this[^]*Bright cards/);
    expect((await b.propose()).error).toContain("LOOK_IS_SET");
  });

  it("an ordinary question about design is no look", async () => {
    const b = await start();
    const asked = b.db.askDecision({ projectId: "proj_alpha", prompt: "Shall the shop open on Fridays?", category: "design", choices: ["Yes", "No"] } as never);
    b.sent.length = 0;
    await b.answer(asked.id, ["Yes"]);
    expect(b.sent.filter((m) => /DESIGN CHOICE|hq_propose_design_options/.test(m.text))).toEqual([]);
    expect((await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]).not.toContain("The owner chose this");
    expect(await b.propose()).toMatchObject({ waitsForOwner: true });
  });

  it("two options with one picture are no choice", async () => {
    const b = await start();
    const same = await b.picture("same.png");
    expect((await b.propose({ options: b.options(same, same) })).error).toContain("SAME_PICTURE");
    expect(b.card()).toBeUndefined();
  });

  it("while he chooses, other screens build only what every option needs, and server work just goes on", async () => {
    const b = await start();
    await b.propose();
    const page = (await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]!;
    expect(page).toContain("between: Calm list, Bright cards. Until then build only what every option needs, and do not ask again.");
    const server = await promptsOf(b, "Change the pagination API", {}, "proj_alpha", 1);
    expect(server.prompts[0]).not.toContain("Calm list");
    expect(b.db.getTask(server.id)!.stage).toBe("doing");
  });

  it("a late choice reaches whoever builds a screen at that moment, and nobody else", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + 60_000);
    const page = await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1);
    const server = await promptsOf(b, "Change the pagination API", {}, "proj_alpha", 1);
    const review = await promptsOf(b, "Review the signup form only", {}, "proj_alpha", 1);
    expect(page.prompts[0]).toContain('"Calm list": One column');
    b.sent.length = 0;
    await b.answer(id, ["Bright cards"]);
    const heard = (taskId: string) => b.sent.filter((m) => m.threadId === b.db.getTask(taskId)!.activeThreadId).map((m) => m.text);
    expect(heard(page.id)).toHaveLength(1);
    expect(heard(page.id)[0]).toContain('"Bright cards": Large cards');
    expect([heard(server.id), heard(review.id)]).toEqual([[], []]);
    await b.endStep(page.id);
    expect(b.startsOf(page.id).at(-1)).toContain("The owner chose this");
    expect(b.startsOf(page.id).at(-1)).not.toContain("Calm list");
  });

  it("a picture that is gone is said to be gone, and the look still holds", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    await rm(path.join(b.root, "alpha", "lively.png"));
    const prompt = (await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1)).prompts[0]!;
    expect(prompt).toContain('"Bright cards": Large cards');
    expect(prompt).toContain("Its picture is gone");
    expect(prompt).not.toContain("lively.png");
  });

  it("in a project he has paused his choice is kept, starts nothing, and is there when he goes on", async () => {
    const b = await start();
    const page = await promptsOf(b, "Add a page for payments", {}, "proj_alpha", 1);
    await b.propose();
    const { id } = b.card()!;
    await b.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: true });
    const [starts, thread] = [b.spawned.length, b.db.getTask(page.id)!.activeThreadId];
    b.sent.length = 0;
    await b.answer(id, ["Bright cards"]);
    expect(b.spawned).toHaveLength(starts);
    expect(b.sent.filter((m) => m.threadId === thread)).toEqual([]);
    await b.rpc("pauseOrResumeProject", { projectId: "proj_alpha", paused: false });
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(2), 5000);
    expect(b.startsOf(b.screen)[1]).toContain('"Bright cards": Large cards');
  });

  it("where he leaves looks to the team, the agent hears that nothing waits for him", async () => {
    const b = await start();
    await b.rpc("updateProjectProfile", { projectId: "proj_alpha", designAutopilot: true });
    await letCount(b.bb);
    expect((await promptsOf(b, "Design an app for managing clinic appointments", {}, "proj_alpha", 1)).prompts[0]).toContain(
      "The owner leaves the look to the team in this project",
    );
  });
});

describe("a design tool that may be missing", () => {
  it.each([
    ["connected", "connected", true, true],
    ["signed out", "needs_auth", true, false],
    ["switched off by the owner", "connected", false, false],
  ])("%s", async (_, status, allowed, named) => {
    const b = await start({ connectors: [{ name: "UberDesigner", status }] });
    await b.rpc("getCapabilitiesAndPolicies", { force: true, projectId: "proj_alpha" });
    if (!allowed) {
      const policy = b.db.getProject("proj_alpha")!.capabilityPolicy;
      await b.rpc("updateProjectCapabilityPolicy", { projectId: "proj_alpha", policy: { ...policy, allowMcpConnectors: false } });
    }
    const prompt = (await promptsOf(b, "Add a page to edit an appointment", {}, "proj_alpha", 1)).prompts[0]!;
    expect(prompt.includes("UberDesigner is connected")).toBe(named);
    expect(prompt).toContain(SCREEN_HEADING);
  });
});

describe("a changed screen without a picture", () => {
  const submit = (b: Board, taskId: string, caveats: string[]) =>
    b.workerTool("hq_worker_submit_evidence", taskId, { summary: "The home screen is built.", caveats, handoffPacket: { changedFiles: ["src/Home.tsx"] } });

  it("is asked about, and not again once the agent says why there is none", async () => {
    const b = await start();
    expect((await submit(b, b.screen, ["not checked: offline"])).missing).toContain('name in caveats why it cannot be shown ("no picture: ...")');
    const again = await submit(b, b.screen, ["no picture: this machine has no display"]);
    expect(again).toMatchObject({ ok: true });
    expect(again.missing).toBeUndefined();
  });

  it("is asked about once for each task, whatever the answer says and also where the reason came first", async () => {
    const b = await start();
    const { screen, other } = b;
    await b.rpc("dispatchTask", { taskId: other });
    expect(b.db.getTask(other)!.activeThreadId).toBeTruthy();
    expect((await submit(b, screen, [])).missing).toContain("there is no picture");
    expect((await submit(b, screen, ["لا يفتح المتصفح على هذا الجهاز."])).missing).toBeUndefined();
    await b.endStep(screen);
    expect((await submit(b, screen, [])).missing).toBeUndefined();

    expect((await submit(b, other, ["لا يفتح المتصفح على هذا الجهاز."])).missing).toContain("If your caveats say that already, nothing is missing.");
    expect((await submit(b, other, ["لا يفتح المتصفح على هذا الجهاز."])).missing).toBeUndefined();
  });
});

describe("the reviewer", () => {
  const verdict = { verdict: "pass", confidence: 95, summary: "Fine.", gaps: [] };
  const judge = async (title: string, files: string[], withLook = false, more: Record<string, unknown> = {}) => {
    const asked: string[] = [];
    const b = await start({
      changedFiles: () => files,
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return verdict;
      },
    });
    if (withLook) {
      await b.propose();
      await b.answer(b.card()!.id, ["Bright cards"]);
    }
    const { id } = await promptsOf(b, title, more, "proj_alpha", 1);
    b.db.addEvidence({ taskId: id, kind: "summary", summary: "Looked at the form.", caveats: ["not checked: offline"] } as never);
    asked.length = 0;
    return { result: await evaluateTaskWithCritic(b.bb as never, b.db, b.db.getTask(id)!), prompt: asked.find((p) => p.includes("QA Critic")) ?? "" };
  };

  it("asks its model whether files that a review has changed were ordered, and orders no undo from words alone", async () => {
    const { result, prompt } = await judge("راجع نموذج التسجيل فقط", ["src/Signup.tsx", "findings.md"]);
    expect(prompt).toContain("It may forbid changes, and files of the project were changed: src/Signup.tsx. Read the title, the description and the outcome.");
    expect(prompt).toContain("return verdict='revise' with the gap to undo these changes");
    expect(result.verdict).toBe("pass");
  });

  it("takes the changes of a task that asked to look and improve", async () => {
    for (const [title, file] of [["راجع شاشة الدخول وخلّها أسهل", "src/Login.tsx"], ["Review the report details page", "src/ReportDetails.tsx"]] as const) {
      const { result, prompt } = await judge(title, [file]);
      expect(result.verdict, title).toBe("pass");
      expect(prompt, title).toContain("If they order one, that change is right: judge it like any other work.");
      expect(prompt, title).not.toContain("This task is a review only");
    }
  });

  it("reads a ban in any words, because the description and the changed files are before it", async () => {
    const description = "اكتب ما وجدته ولا تصلح شيئًا هنا، فالإصلاح في مهمة أخرى";
    const { prompt } = await judge("راجع صفحة البلاغات", ["src/Reports.tsx"], false, { description, targetOutcome: "قائمة بالعيوب" });
    expect(prompt).toContain(description);
    expect(prompt).toContain("It may forbid changes, and files of the project were changed: src/Reports.tsx.");
  });

  it("takes the files of a page that is only named like a review", async () => {
    const { result, prompt } = await judge("Audit log page", ["src/AuditLog.tsx"]);
    expect(result.verdict).toBe("pass");
    expect(prompt).not.toContain("This task is a review only");
    expect(prompt).toContain("A title that only names a page orders that page.");
  });

  it("takes a review without changes as what it is", async () => {
    const { result, prompt } = await judge("Review the signup form only", []);
    expect(result.verdict).toBe("pass");
    expect(prompt).toContain("That nothing was changed is right and no gap");
  });

  it("knows the look he chose, and what was not checked is no pass", async () => {
    const { prompt } = await judge("Add a page for payments", ["src/Pay.tsx"], true);
    expect(prompt).toContain('"Bright cards": Large cards');
    expect(prompt).toContain("A look the owner chose is binding");
    expect(prompt).toContain("never count it as passed");
    expect(prompt).toContain("not checked: offline");
  });

  it("hears nothing about looks for server work", async () => {
    const { prompt } = await judge("Change the pagination API", ["src/api.ts"], true);
    expect(prompt).toContain("QA Critic");
    expect(prompt).not.toMatch(/chosen_look|look the owner chose/);
  });
});

describe("the plan of a goal", () => {
  const planFor = async (goal: string, withLook = false) => {
    const asked: string[] = [];
    const b = await start({
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { milestones: [] };
      },
    });
    if (withLook) {
      await b.propose();
      await b.answer(b.card()!.id, ["Bright cards"]);
    }
    await bootstrapGoalPlan(b.bb as never, b.db, { projectId: "proj_alpha", goal });
    return asked.find((p) => p.startsWith("Break down")) ?? "";
  };

  it("settles the look in one task that the other screens name, and only for a goal with screens", async () => {
    expect(await planFor("صمّم تطبيقًا لإدارة مواعيد عيادة")).toContain("exactly one task builds the main screen and settles the look");
    expect(await planFor("Make the nightly import twice as fast")).not.toMatch(/settles a look|settles the look|mood boards/);
  });

  it("plans no second look where one is chosen", async () => {
    const prompt = await planFor("Add online payment pages to the clinic app", true);
    expect(prompt).toContain("The look of this project is chosen already");
    expect(prompt).not.toContain("exactly one task");
  });
});
