// @vitest-environment node
/** He wants to answer a card of looks later: nothing of it is built before he has, whoever or whatever wants to go on. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCapabilityCacheForTest } from "../src/server/capability-registry";
import { DESIGN_WAITS_MS } from "../src/server/design-choice";
import { dispatchTaskStep } from "../src/server/orchestrator";
import { projectLooks } from "../src/server/visible-work";
import { heldKey, HOLD_MS } from "../src/shared/held-action";
import { ownerQueue } from "../src/shared/owner-queue";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  resetCapabilityCacheForTest();
  while (cleanups.length > 0) await cleanups.pop()!();
});
const start = () => startDesignBoard(cleanups);
type Board = Awaited<ReturnType<typeof start>>;

const MINUTE = 60_000;
const WORDS = "انتظر، سأرسل صورة غدا";
/** He presses "wait for me" on this card, with these words, and lets the seconds pass in which he can take it back. */
async function waitsForMe(b: Board, id: string, words = WORDS) {
  await b.rpc("holdOwnerAction", { kind: "answer", id, selectedChoices: [], manualAnswer: words, pressed: { meant: "wait", matter: "none" } });
  await b.later(HOLD_MS + 1_000);
  await vi.waitFor(() => expect(b.db.getDecision(id)).toMatchObject({ status: "answered", manualAnswer: words, pressed: { meant: "wait" } }), 5000);
  await vi.waitFor(() => expect(b.db.listHeldActions()).toEqual([]), 5000);
}
const beginNight = (b: Board) =>
  b.db.setOvernightMission({ active: true, startedAt: Date.now(), endsAt: Date.now() + 8 * 3_600_000, projectIds: ["proj_alpha"] } as never);
const laterOf = async (b: Board) => ownerQueue((await b.rpc("getBoardSnapshot")).snapshot ?? (await b.rpc<never>("getBoardSnapshot"))).later;
const newOptions = async (b: Board) =>
  b.options(await b.picture("new-1.png"), await b.picture("new-2.png")).map((option, i) => ({ ...option, title: ["Dark board", "Big map"][i]! }));

describe("he wants to answer a card of looks later", () => {
  it("why he waits is no taste of his, and work that he has stopped himself has no look", async () => {
    const b = await start();
    await b.propose();
    const tastes = () => JSON.stringify(b.db.listTastePreferences());
    const before = tastes();
    await waitsForMe(b, b.card()!.id);
    expect(tastes()).toBe(before);
    await b.rpc("stopTaskAgent", { taskId: b.screen });
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    expect(projectLooks(b.db, "proj_alpha")).toEqual([]);
  });

  it("nothing is built until he chooses, not after 2 hours and not at night, and his words reach the team", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    const before = b.startsOf(b.screen).length;
    await waitsForMe(b, id);
    const told = b.gmHeard("OWNER ANSWERS").filter((m) => m.text.includes(WORDS));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("Nothing is built in one of these looks before he has chosen, also not at night");
    await b.later(DESIGN_WAITS_MS + MINUTE);
    beginNight(b);
    for (let i = 0; i < 3; i += 1) await b.later(DESIGN_WAITS_MS);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(b.gmHeard("[DESIGN GOES ON]")).toEqual([]);
    expect(await laterOf(b)).toMatchObject([{ why: "his_answer", taskId: b.screen, answer: heldKey.answer(id) }]);

    await b.answer(id, ["Bright cards"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/Build exactly this[^]*"Bright cards": Large cards/);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "doing" });
    expect(await laterOf(b)).toEqual([]);
  });

  it("what he refuses beside his words on a look reaches every agent and the manager as a refusal", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + MINUTE);
    const second = await b.newTask("Build the settings screen");
    await b.rpc("dispatchTask", { taskId: second });
    const words = "الثاني، اشتروا الخط المدفوع";
    const press = { kind: "answer", id, selectedChoices: [], manualAnswer: words };
    await b.rpc("holdOwnerAction", { ...press, pressed: { meant: "instead", matter: "financial_spend" } });
    await b.later(HOLD_MS + 1_000);
    const agents = [b.screen, second].map((task) => b.db.getTask(task)!.activeThreadId!);
    const heard = () => b.sent.filter((m) => m.text.includes(words));
    await vi.waitFor(() => expect(heard().map((m) => m.threadId)).toEqual(expect.arrayContaining([...agents, b.db.getProject("proj_alpha")!.gmThreadId])), 5000);
    for (const { text } of heard()) {
      expect(text).toContain(`He REFUSED what he was asked and wants instead: ${words}`);
      expect(text).toContain("NO to paying. It must not happen, not in another way either");
    }
    // Whoever begins later reads it too, and so does the next round of pictures.
    await b.rpc("stopTaskAgent", { taskId: b.screen });
    const before = b.startsOf(b.screen).length;
    await b.rpc("dispatchTask", { taskId: b.screen });
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/What the owner has refused in this task[^]*That is a NO[^]*NO to paying/);
    const [said] = b.db.listOwnerDirectives({ taskId: b.screen }).filter((d) => d.sourceId === id);
    expect(said).toMatchObject({ summary: expect.stringMatching(/^He REFUSED/), details: expect.stringContaining("NO to paying") });
  });

  it("a refusal on the first pictures is no answer on the next ones, and the tools say it with his words", async () => {
    const b = await start();
    await b.propose();
    const first = b.card()!.id;
    const words = "الأول، واشتروا الخط المدفوع";
    const press = (id: string, manualAnswer: string, meant: "yes" | "instead") =>
      b.rpc("holdOwnerAction", { kind: "answer", id, selectedChoices: [], manualAnswer, pressed: { meant, matter: "financial_spend" } });
    await press(first, words, "instead");
    await b.later(HOLD_MS + 1_000);
    await vi.waitFor(() => expect(b.db.getDecision(first)?.status).toBe("answered"), 5000);
    const page = await b.newTask("Add a page for payments");
    const { error } = await b.propose({ taskId: page, prompt: "How shall the payments look?", options: await newOptions(b) });
    expect(error).toContain(`in his own words: \\"He REFUSED what he was asked and wants instead: ${words}`);

    await b.propose({ options: await newOptions(b), newLookBecause: "He asked for others." });
    const second = b.card()!.id;
    vi.setSystemTime(Date.now() + MINUTE);
    const nextStart = async () => {
      await b.rpc("stopTaskAgent", { taskId: b.screen });
      const before = b.startsOf(b.screen).length;
      await b.rpc("dispatchTask", { taskId: b.screen });
      await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
      return b.startsOf(b.screen).at(-1)!;
    };
    await b.answer(second, ["Big map"]);
    const chosen = await nextStart();
    expect(chosen).toContain('"Big map"');
    expect(chosen).not.toMatch(/That is a NO|His newest answer/);
    vi.setSystemTime(Date.now() + MINUTE);
    await press(second, "الثاني، واشتروا الخط", "yes");
    await b.later(HOLD_MS + 1_000);
    await vi.waitFor(() => expect(b.db.getDecision(second)?.pressed?.meant).toBe("yes"), 5000);
    expect(await nextStart()).not.toMatch(/That is a NO|His newest answer[^.]*REFUSED|He has also said/);
  });

  it("another answer of his that he takes back leaves the work waiting for his choice, which starts it", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await waitsForMe(b, id);
    const other = b.db.askDecision({ projectId: "proj_alpha", taskId: b.screen, prompt: "Shall we publish it?", choices: ["Yes", "No"], category: "approval", ownerGate: "live_public_release" });
    await b.answer(other.id, ["No"]);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "blocked", blockedKind: "owner_hold" });
    vi.setSystemTime(Date.now() + MINUTE);
    const before = b.startsOf(b.screen).length;
    await b.answer(other.id, ["Yes"]);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", blockedKind: "none", startWait: { questionId: id } });
    expect(await laterOf(b)).toMatchObject([{ taskId: b.screen, answer: heldKey.answer(id) }]);
    await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    await b.answer(id, ["Bright cards"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/Build exactly this[^]*"Bright cards"/);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/OWNER ANSWER\] Question: Shall we publish it\?[^]*Yes/);
  });

  it("one press is enough, and the reason he adds afterwards reaches the team as a reason and not as another answer", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    const before = b.startsOf(b.screen).length;
    await waitsForMe(b, id, "انتظروني");
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", startWait: { questionId: id, retryAt: null } });
    expect(b.gmHeard("He wants to choose the look later")).toHaveLength(1);
    await waitsForMe(b, id);
    const told = b.gmHeard("OWNER ANSWERS").filter((m) => m.text.includes(WORDS));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain("He wants to choose the look later");
    expect(told[0]!.text).not.toContain("He changed his mind");
    await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(await laterOf(b)).toMatchObject([{ why: "his_answer", taskId: b.screen, answer: heldKey.answer(id) }]);
    await b.answer(id, ["Bright cards"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/Build exactly this[^]*"Bright cards": Large cards/);
  });

  it("also where the team has begun with one of them: its agent stops, and goes on with his choice", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await b.later(DESIGN_WAITS_MS + MINUTE);
    const { stage, activeThreadId } = b.db.getTask(b.screen)!;
    expect(stage).toBe("doing");
    const before = b.startsOf(b.screen).length;
    await waitsForMe(b, id);
    expect(b.db.getTask(b.screen)).toMatchObject({ stage: "backlog", startWait: { questionId: id, retryAt: null } });
    await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    await b.answer(id, [], "الثاني بس بلون أفتح");
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toContain("In his own words: الثاني بس بلون أفتح");
    expect(b.db.getTask(b.screen)!.activeThreadId).not.toBe(activeThreadId);
  });

  it("no manager starts it, and when he starts it himself without a choice, the look we advise is built", async () => {
    const b = await start();
    await b.propose();
    const { id } = b.card()!;
    await waitsForMe(b, id);
    const before = b.startsOf(b.screen).length;
    // The gate of the start itself, for everything that is no tool of a manager and no press of his.
    expect(await dispatchTaskStep(b.bb as never, b.db, b.screen, { force: true })).toMatchObject({ stage: "backlog", startWait: { questionId: id } });
    for (const [tool, input] of [
      ["hq_dispatch_task", {}],
      ["hq_gm_review_task", { action: "defer_waiting", auditNote: "Later", waitReason: "The server is not ready", recheckInMinutes: 5 }],
    ] as const) {
      const out = await b.managerTool(tool, { projectId: undefined, taskId: b.screen, ...input });
      expect(JSON.stringify(out)).toContain("WAITS_FOR_HIS_CHOICE");
      expect(JSON.stringify(out)).toContain(WORDS);
    }
    const { id: rest } = b.db.createTask({ projectId: "proj_alpha", title: "Write the help page", ownerKind: "agent" });
    for (const change of [
      { removeBacklogTaskIds: [b.screen, rest] },
      { updateTasks: [{ taskId: b.screen, title: "Build another screen", dependsOn: [] }] },
    ]) {
      const { rejectedIds } = await b.managerTool("hq_replan_project_scope", { reason: "A smaller plan", ...change });
      expect(rejectedIds).toEqual([{ id: b.screen, reason: expect.stringContaining("WAITS_FOR_HIS_CHOICE") }]);
    }
    expect(b.db.getTask(rest)).toBeNull();
    const { id: escalationId } = b.db.createEscalation({ projectId: "proj_alpha", taskId: b.screen, level: "project_gm", obstacleSummary: "No pictures" });
    const answer = { projectId: undefined, escalationId, resolutionSummary: "Later", workerGuidance: "Wait for the server" };
    expect(JSON.stringify(await b.managerTool("hq_resolve_escalation", { ...answer, action: "defer_backlog" }))).toContain("WAITS_FOR_HIS_CHOICE");
    await b.managerTool("hq_resolve_escalation", { ...answer, action: "redispatch" });
    await b.later(10 * MINUTE);
    expect(b.startsOf(b.screen)).toHaveLength(before);
    expect(b.db.getTask(b.screen)).toMatchObject({ title: "Build the home screen", stage: "backlog", startWait: { questionId: id } });

    await b.rpc("dispatchTask", { taskId: b.screen });
    expect(b.startsOf(b.screen)).toHaveLength(before + 1);
    const prompt = b.startsOf(b.screen).at(-1)!;
    expect(prompt).toMatch(/The team chose this for now[^]*"Calm list": One column/);
    expect(prompt).not.toMatch(/The owner is choosing|2 to 4 quick previews/);
  });

  it("nobody asks him about the look of another page meanwhile, and new pictures for this one wait for him, also at night", async () => {
    const b = await start();
    await b.propose();
    const first = b.card()!.id;
    await waitsForMe(b, first);
    const page = await b.newTask("Add a page for payments");
    for (const more of [{ taskId: page }, {}]) {
      const { error } = await b.propose({ ...more, options: await newOptions(b) });
      expect(error).toMatch(/LOOK_IS_BEING_CHOSEN: He wants to answer .+ later/);
      expect(error).toContain(WORDS);
    }
    expect(b.card()).toBeUndefined();

    beginNight(b);
    const before = b.startsOf(b.screen).length;
    expect(await b.propose({ options: await newOptions(b), newLookBecause: "He has sent his picture." })).toMatchObject({ waitsForOwner: true });
    const second = b.card()!;
    expect(second.recommendation).not.toMatch(/2 hours|ساعتين/);
    for (let i = 0; i < 2; i += 1) await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(b.card()).toMatchObject({ id: second.id, blocking: true, appliedChoice: null });
    expect(b.startsOf(b.screen)).toHaveLength(before);
    // The new pictures open no door: he has still not chosen.
    const pressed = JSON.stringify(await b.managerTool("hq_dispatch_task", { projectId: undefined, taskId: b.screen }));
    for (const said of ["WAITS_FOR_HIS_CHOICE", WORDS, second.id]) expect(pressed).toContain(said);
    expect(await dispatchTaskStep(b.bb as never, b.db, b.screen, { force: true })).toMatchObject({ stage: "backlog", startWait: { questionId: second.id } });
    expect(b.startsOf(b.screen)).toHaveLength(before);
    await b.answer(second.id, ["Big map"]);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(/Build exactly this[^]*"Big map"/);
  });

  it.each([
    ["an option", ["Bright cards"], null, /Build exactly this[^]*"Bright cards": Large cards/],
    ["the one the team had begun with", ["Calm list"], null, /Build exactly this[^]*"Calm list": One column/],
    ["words of his", [], "the first one, but darker", /the first one, but darker/],
  ] as const)("a choice on the earlier pictures of the same screen lets the work go on: %s", async (_name, selected, words, built) => {
    const b = await start();
    await b.propose();
    const first = b.card()!.id;
    await b.later(DESIGN_WAITS_MS + MINUTE);
    expect(await b.propose({ options: await newOptions(b), newLookBecause: "Better pictures." })).toMatchObject({ waitsForOwner: true });
    const second = b.db.listOpenDecisions().find((d) => d.category === "design" && d.id !== first)!.id;
    await waitsForMe(b, second);
    const before = b.startsOf(b.screen).length;
    await b.later(MINUTE);
    await b.answer(first, [...selected], words);
    await vi.waitFor(() => expect(b.startsOf(b.screen)).toHaveLength(before + 1), 5000);
    expect(b.startsOf(b.screen).at(-1)).toMatch(built);
    expect(b.gmHeard("rests still")).toEqual([]);
  });
});
