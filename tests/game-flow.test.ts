// @vitest-environment node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { bootstrapGoalPlan } from "../src/server/goal-planner";
import { ensureTeamStaffingForProject } from "../src/server/team-orchestrator";
import { isLookOfScreens } from "../src/server/visible-work";
import { letCount } from "./by-hand";
import { startDesignBoard } from "./design-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const UNITY = { "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: 6000.0.23f1\n", "Packages/manifest.json": '{"dependencies":{"com.unity.render-pipelines.universal":"17.0.3"}}' };

/** Alpha is a game in Unity, Beta an ordinary project. Neither goal nor name says so. */
async function start(more: Parameters<typeof startDesignBoard>[1] = {}) {
  const b = await startDesignBoard(cleanups, more);
  for (const [file, text] of Object.entries(UNITY)) {
    await mkdir(path.dirname(path.join(b.root, "alpha", file)), { recursive: true });
    await writeFile(path.join(b.root, "alpha", file), text);
  }
  // The board has looked into the folder before these files were there, and does not look again at once.
  vi.setSystemTime(Date.now() + 6 * 60_000);
  return b;
}
type Board = Awaited<ReturnType<typeof start>>;

async function promptsOf(b: Board, title: string, projectId = "proj_alpha", steps = 3) {
  const id = await b.newTask(title, projectId);
  await b.rpc("dispatchTask", { taskId: id });
  for (let i = 1; i < steps; i += 1) await b.endStep(id);
  return { id, prompts: b.startsOf(id) };
}

const GAME_HEADING = "## This is work on a game";
const SCREEN_HEADING = "## What people see and use";
const seatOf = (b: Board, id: string) => b.db.getSeat(b.db.getTask(id)!.assignedSeatId ?? "")?.role;

describe("what the agents of a game are really sent", () => {
  it.each(["حسّن اللوبي وزر الجاهزية", "Polish the lobby and the ready button"])("%s", async (title) => {
    const b = await start();
    const { prompts } = await promptsOf(b, title);
    expect(prompts).toHaveLength(3);
    const [plan, build, verify] = prompts as [string, string, string];
    for (const prompt of prompts) {
      expect(prompt.split(GAME_HEADING)).toHaveLength(2);
      expect(prompt).not.toContain(SCREEN_HEADING);
      expect(prompt).toContain("Found in the project's files: Unity 6000.0.23f1, URP package.");
    }
    expect(plan).toContain("what a player does, sees and hears, also when it is refused, cancelled or cut off");
    expect(plan).not.toContain("Lobby and player panel:");
    expect(build).toContain("Ready, invitation and connection stand beside the player they belong to");
    expect(build).toContain("the player's mark settles with one short sound");
    expect(build).not.toContain("HUD and play:");
    expect(verify).toContain("Do not take the builder's word for it");
    expect(verify).toContain("Each has a result of its own");
  });

  it("an app beside it keeps its own rules, and server work in the game gets none", async () => {
    const b = await start();
    await b.useProject("proj_beta");
    const page = (await promptsOf(b, "أضف صفحة تعديل موعد", "proj_beta", 1)).prompts[0]!;
    expect(page).toContain(SCREEN_HEADING);
    expect(page).not.toContain(GAME_HEADING);
    const server = (await promptsOf(b, "Change the pagination API", "proj_alpha", 1)).prompts[0]!;
    expect(server).not.toMatch(/## What people|## This is work on a game/);
  });

  it("a fault in one sound stays small in every step", async () => {
    const b = await start();
    for (const prompt of (await promptsOf(b, "أصلح صوت زر الجاهزية الذي يتكرر")).prompts) {
      expect(prompt).toContain("nothing is redesigned and nobody is asked about the look");
      expect(prompt).not.toMatch(/quick previews|Begin with/);
    }
  });
});

describe("one identity for the whole game", () => {
  it("is chosen once and reaches later scenes, effects and sounds, but no other project", async () => {
    const b = await start();
    const { prompts } = await promptsOf(b, "ابنِ لعبة سباق بحرية", "proj_alpha", 1);
    expect(prompts[0]).toContain("2 to 4 quick previews");
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    for (const title of ["أضف شاشة الفوز", "Add the hit effect", "أضف أصوات التنقل في القوائم"]) {
      const later = await promptsOf(b, title);
      expect(later.prompts, title).toHaveLength(3);
      for (const prompt of later.prompts) {
        expect(prompt, title).toContain(GAME_HEADING);
        expect(prompt, title).toContain('"Bright cards": Large cards');
        expect(prompt, title).not.toContain("quick previews");
      }
      expect((await b.propose({ taskId: later.id })).error, title).toContain("LOOK_IS_SET");
    }
    await b.useProject("proj_beta");
    for (const prompt of (await promptsOf(b, "Polish the lobby", "proj_beta")).prompts) {
      expect(prompt).toContain(GAME_HEADING);
      expect(prompt).not.toMatch(/Bright cards|lively\.png|Unity/);
    }
  });

  it("a new identity that is asked for on purpose is not held to the old one", async () => {
    const b = await start();
    await b.propose();
    await b.answer(b.card()!.id, ["Bright cards"]);
    const { prompts } = await promptsOf(b, "هوية بصرية جديدة للعبة", "proj_alpha", 1);
    expect(prompts[0]).toContain("This asks for a new identity on purpose");
    expect(prompts[0]).toContain("2 to 4 quick previews");
    expect(prompts[0]).not.toMatch(/The owner chose this|follow that instead/);
  });

  it.each([
    ["How shall the lobby with its effects look?", true],
    ["ما شكل اللوبي ومؤثراته؟", true],
    ["How shall the HUD look?", true],
    ["Which win sound fits best?", false],
    ["أي مؤثر للضربة أفضل؟", false],
  ])("%s settles the look of later scenes: %s", (prompt, isLook) => {
    expect(isLookOfScreens(prompt, { title: "Build a racing game" })).toBe(isLook);
  });

  it("a chosen sound is not passed on as the look of the game", async () => {
    const b = await start();
    await b.propose({ taskId: await b.newTask("Build a racing game"), prompt: "Which win sound fits best?" });
    await b.answer(b.card()!.id, ["Bright cards"]);
    const { prompts } = await promptsOf(b, "أضف شاشة الفوز", "proj_alpha", 1);
    expect(prompts[0]).toContain(GAME_HEADING);
    expect(prompts[0]).not.toContain('"Bright cards": Large cards');
  });

  it("a late choice reaches whoever makes an effect at that moment, and not who repairs a sound", async () => {
    const b = await start();
    await b.propose();
    const effect = await promptsOf(b, "Add the hit effect", "proj_alpha", 1);
    const repair = await promptsOf(b, "Fix the ready button sound that repeats", "proj_alpha", 1);
    b.sent.length = 0;
    await b.answer(b.card()!.id, ["Bright cards"]);
    const heard = (id: string) => b.sent.filter((m) => m.threadId === b.db.getTask(id)!.activeThreadId && m.text.includes("Bright cards"));
    expect(heard(effect.id)).toHaveLength(1);
    expect(heard(repair.id)).toHaveLength(0);
  });

  it.each(["لا يعجبني أي منها، أرني خيارات أخرى", "الأول، بس أهدأ"])("his own words %s reach every step of the game as they are, and nobody sorts them", async (words) => {
    const b = await start();
    const { id } = await promptsOf(b, "ابنِ لعبة سباق بحرية", "proj_alpha", 1);
    await b.propose({ taskId: id });
    await b.answer(b.card()!.id, [], words);
    const plan = b.startsOf(id).at(-1)!;
    expect(plan).toContain(`In his own words: ${words}\nHis card showed, in this order:`);
    expect(plan).toMatch(/If he names one, .+ build that with his changes.*If he wants none of them, something else or another try, build none of them/s);
    expect(plan.split("2 to 4 quick previews")).toHaveLength(2);
    expect(plan).toContain("For a game the previews show one moment of play");
    expect(plan).not.toMatch(/new options come first|identity is new|no options to choose from|ask nobody about a look|The owner chose this|The direction stands above|open no other/);

    await b.endStep(id);
    const build = b.startsOf(id).at(-1)!;
    expect(build).toContain(GAME_HEADING);
    expect(build).toContain(`In his own words: ${words}`);
    expect(build.split("2 to 4 quick previews")).toHaveLength(2);
    expect(build).toContain("If the handoff says that new ones were sent, send none again");
    await b.endStep(id);
    expect(b.startsOf(id).at(-1)).toContain("Judge the look by his words: the option he names, with his changes.");
  });

  it("a scene of another task follows his words only where they name an option", async () => {
    const b = await start();
    const { id } = await promptsOf(b, "ابنِ لعبة سباق بحرية", "proj_alpha", 1);
    await b.propose({ taskId: id });
    await b.answer(b.card()!.id, [], "لا يعجبني أي منها، أرني خيارات أخرى");
    const [later] = (await promptsOf(b, "أضف شاشة الفوز", "proj_alpha", 1)).prompts;
    expect(later).toContain("follow none of them: unless your task is to make new ones, build only what every look needs until he has chosen");
    expect(later).not.toMatch(/quick previews|The owner chose this|Judge the look by his words/);
  });

  it("the manager hears which effects and sounds were finished while he was choosing", async () => {
    const b = await start();
    await b.propose();
    const effect = await b.newTask("Add the hit effect");
    const repair = await b.newTask("Fix the ready button sound that repeats");
    for (const id of [effect, repair]) b.db.updateTask(id, { stage: "review" }, "owner");
    await b.answer(b.card()!.id, ["Bright cards"]);
    const [told] = b.gmHeard("[DESIGN CHOICE & TASTE UPDATE]");
    expect(told!.text).toContain(`"Add the hit effect" (${effect})`);
    expect(told!.text).not.toContain(repair);
  });

  it("where he leaves it to the team, or no picture can be made, nothing waits for him", async () => {
    const b = await start();
    await b.rpc("updateProjectProfile", { projectId: "proj_alpha", designAutopilot: true });
    await letCount(b.bb);
    expect((await promptsOf(b, "Build a racing game for Android", "proj_alpha", 1)).prompts[0]).toContain("The owner leaves the look to the team in this project");
    const card = await b.propose({ options: b.options(null, null), withoutPictures: "The engine cannot start here." });
    expect(card).toMatchObject({ waitsForOwner: false });
    expect((await promptsOf(b, "أضف شاشة الفوز", "proj_alpha", 1)).prompts[0]).toContain("The team chose this for now");
  });
});

describe("who gets the work", () => {
  it("a lobby goes to the one who builds games and then to the check, and a sales board does not", async () => {
    const b = await start();
    const lobby = await b.newTask("حسّن اللوبي وزر الجاهزية");
    const check = await b.newTask("اختبار اللوبي على جهازين");
    const sales = await b.newTask("تصميم لوحة مبيعات المتجر");
    const { hiredSeatIds } = await ensureTeamStaffingForProject(b.bb as never, b.db, "proj_alpha");
    expect(hiredSeatIds.map((id) => b.db.getSeat(id)!.role)).toEqual(expect.arrayContaining(["Mobile & Game Engineer", "UI/UX Designer"]));
    expect(seatOf(b, check)).not.toBe("Mobile & Game Engineer");
    for (const id of [lobby, sales]) await b.rpc("dispatchTask", { taskId: id, stepIndex: 1, force: true });
    expect([seatOf(b, lobby), seatOf(b, sales)]).toEqual(["Mobile & Game Engineer", "Implementation Engineer"]);
    await b.endStep(lobby);
    expect([seatOf(b, lobby), b.db.getTask(lobby)!.currentStepIndex]).toEqual(["Tests & Evidence", 2]);
    const again = await ensureTeamStaffingForProject(b.bb as never, b.db, "proj_alpha");
    expect(again.hiredSeatIds.map((id) => b.db.getSeat(id)!.role)).not.toContain("Mobile & Game Engineer");
  });

  it("nobody is hired for one fault in a game", async () => {
    const b = await start();
    await b.useProject("proj_beta");
    await b.newTask("أصلح صوت زر الجاهزية الذي يتكرر", "proj_beta");
    expect((await ensureTeamStaffingForProject(b.bb as never, b.db, "proj_beta")).hiredSeatIds).toEqual([]);
    await b.newTask("حسّن اللوبي", "proj_beta");
    expect((await ensureTeamStaffingForProject(b.bb as never, b.db, "proj_beta")).hiredSeatIds).toHaveLength(1);
  });

  it("a specialist the manager chose keeps it, and without one for games nobody is hired at the start", async () => {
    const b = await start();
    const seats = b.db.getSnapshot().seats.length;
    const plain = await b.newTask("Polish the lobby");
    await b.rpc("dispatchTask", { taskId: plain, stepIndex: 1, force: true });
    expect(seatOf(b, plain)).toBe("Implementation Engineer");
    expect(b.db.getSnapshot().seats).toHaveLength(seats);
    const hire = (name: string, role: string) =>
      b.db.hireProjectAgent({ projectId: "proj_alpha", name, role, specialty: "", hireReason: "test", hiredBy: "executive_gm" } as never).seat.id;
    hire("Games", "Mobile & Game Engineer");
    const chosen = await b.newTask("Polish the HUD", "proj_alpha", { assignedSeatId: hire("Looks", "UI/UX Designer") });
    await b.rpc("dispatchTask", { taskId: chosen, stepIndex: 1, force: true });
    expect(seatOf(b, chosen)).toBe("UI/UX Designer");
  });

  it("the designer whom the project has keeps the design of a screen of the game", async () => {
    const b = await start();
    const hire = (name: string, role: string) =>
      b.db.hireProjectAgent({ projectId: "proj_alpha", name, role, specialty: "", hireReason: "test", hiredBy: "executive_gm" } as never);
    hire("Games", "Mobile & Game Engineer");
    hire("Looks", "UI/UX Designer & Accessibility Reviewer");
    const id = await b.newTask("تصميم واجهة شاشة الفوز");
    await b.rpc("dispatchTask", { taskId: id, stepIndex: 1, force: true });
    expect([b.db.getTask(id)!.stage, seatOf(b, id)]).toEqual(["doing", "UI/UX Designer & Accessibility Reviewer"]);
    expect(b.startsOf(id).at(-1)).toContain(GAME_HEADING);
  });

  it("whoever tests for a living does not build and check the same work", async () => {
    const b = await start();
    b.db.hireProjectAgent({ projectId: "proj_alpha", name: "Unity QA 1", role: "Unity Test Engineer", specialty: "Unity and Android tests", hireReason: "test", hiredBy: "executive_gm" } as never);
    const id = await b.newTask("Polish the lobby");
    const seats: Array<string | undefined> = [];
    await b.rpc("dispatchTask", { taskId: id });
    for (let step = 0; step < 3; step += 1) {
      seats.push(seatOf(b, id));
      if (step < 2) await b.endStep(id);
    }
    expect(seats.slice(0, 2)).not.toContain("Unity Test Engineer");
    expect(new Set(seats).size).toBe(3);
  });

  it("the manager hears who fits when he creates the task, and nothing for other work", async () => {
    const b = await start();
    await b.newTask("Polish the lobby");
    await ensureTeamStaffingForProject(b.bb as never, b.db, "proj_alpha");
    const made = await b.managerTool("hq_create_task", { title: "Fix the ready button sound that repeats" });
    expect(made.gameNote).toMatch(/\(Mobile & Game Engineer\) plans and builds it.*It is one fault: ask nobody about the look\./);
    expect((await b.managerTool("hq_create_task", { title: "Change the pagination API" })).gameNote).toBeUndefined();
    expect((await b.managerTool("hq_create_task", { title: "Review the HUD only" })).gameNote).toBeUndefined();
  });

  it("the plan of a game starts with something that can be played, and a clinic app keeps its rule", async () => {
    const asked: string[] = [];
    const b = await start({
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { milestones: [] };
      },
    });
    await b.useProject("proj_beta");
    const planFor = async (projectId: string, goal: string) => {
      asked.length = 0;
      await bootstrapGoalPlan(b.bb as never, b.db, { projectId, goal });
      return asked.find((p) => p.startsWith("Break down")) ?? "";
    };
    const game = await planFor("proj_beta", "لعبة سباق بحرية لأربعة لاعبين على Android");
    expect(game).toContain("the first task ends in a loop that can be played from the start to a result and again");
    expect(game).not.toContain("exactly one task builds the main screen");
    const app = await planFor("proj_beta", "صمّم تطبيقًا لإدارة مواعيد عيادة");
    expect(app).toContain("exactly one task builds the main screen");
    expect(app).not.toContain("This is a game");
  });
});

describe("what counts as shown", () => {
  const handIn = (b: Board, taskId: string, files: string[], more: { caveats?: string[]; changedFiles?: string[] } = {}) =>
    b.workerTool("hq_worker_submit_evidence", taskId, {
      summary: "The ready sound plays once.",
      attachments: files.map((file) => ({ kind: "video", label: path.basename(file), path: file })),
      caveats: more.caveats ?? [],
      handoffPacket: { changedFiles: more.changedFiles ?? ["Assets/Ready.cs"] },
    });
  const SILENT = Buffer.from("\x1aE\xdf\xa3 V_VP9", "latin1");
  const WITH_SOUND = Buffer.from("\x1aE\xdf\xa3 V_VP9 A_OPUS", "latin1");

  it("a silent recording is accepted but called what it is, to the agent and to the reviewer", async () => {
    const asked: string[] = [];
    const b = await start({
      changedFiles: () => ["Assets/Ready.cs"],
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { verdict: "pass", confidence: 95, summary: "Fine.", gaps: [] };
      },
    });
    const recording = path.join(b.root, "alpha", "ready.webm");
    await writeFile(recording, SILENT);
    const { id } = await promptsOf(b, "Add the ready button sound", "proj_alpha", 1);
    const silent = await handIn(b, id, [recording]);
    expect([silent.ok, silent.missing]).toEqual([true, undefined]);
    expect(silent.readFromFiles).toMatch(/"ready\.webm": a recording without a sound track.*name in caveats what is "not checked"/);

    asked.length = 0;
    const result = await evaluateTaskWithCritic(b.bb as never, b.db, b.db.getTask(id)!);
    const prompt = asked.find((p) => p.includes("QA Critic")) ?? "";
    expect(prompt).toContain('"ready.webm": a recording without a sound track');
    expect(prompt).toContain("An attached file was not thereby played");
    expect(result.verdict).toBe("pass");

    await writeFile(recording, WITH_SOUND);
    expect(await handIn(b, id, [recording])).toMatchObject({ ok: true });
    expect((await handIn(b, id, [recording])).readFromFiles).toBeUndefined();
  });

  it("a second report is asked for only where the game was changed and nothing shows it", async () => {
    const b = await start();
    const { id } = await promptsOf(b, "Measure the hit effect on the device", "proj_alpha", 1);
    expect((await handIn(b, id, [], { changedFiles: [".gm/hit/measured.json", ".gm/hit/check.py"] })).missing).toBeUndefined();
    expect((await handIn(b, id, [])).missing).toContain("nothing that shows it running was handed in");
    const text = path.join(b.root, "alpha", "shot.png");
    await writeFile(text, "error: device not found");
    // Asked once: what he hands in now is called what it is, and he goes on.
    const again = await handIn(b, id, [text]);
    expect([again.missing, again.readFromFiles]).toEqual([undefined, expect.stringContaining('"shot.png": neither a picture nor a recording')]);
  });

  it("whoever has answered the question in his own words is not asked again, and neither is the check after him", async () => {
    const b = await start();
    const { id } = await promptsOf(b, "Fix the ready button that hangs", "proj_alpha", 2);
    expect((await handIn(b, id, [])).missing).toContain("If your caveats say that already");
    expect((await handIn(b, id, [], { caveats: ["الهاتف مقفل والمحاكي لا يعمل."] })).missing).toBeUndefined();
    await b.endStep(id);
    expect((await handIn(b, id, [])).missing).toBeUndefined();

    const { id: other } = await promptsOf(b, "Fix the pause button that hangs", "proj_alpha", 1);
    expect((await handIn(b, other, [], { caveats: ["not checked: the button in motion, the editor has no licence here"] })).missing).toBeUndefined();
    expect((await handIn(b, other, [])).missing).toBeUndefined();
  });

  it("names files that were not kept, and where to put them, but no command and no pattern", async () => {
    const b = await start();
    const { id } = await promptsOf(b, "Measure the hit effect on the device", "proj_alpha", 1);
    const lost = path.join(b.root, "alpha", "never-written.png");
    expect((await handIn(b, id, [lost])).notKept).toMatch(/never-written\.png\. Copy .* folder \.evidence .* whose own \.gitignore says \*/);
    const outside = ["D:/Captures/never-written.mkv", "D:/Captures/never-written.apk"];
    const { notKept } = await handIn(b, id, outside);
    for (const file of outside) expect(notKept).toContain(file.split("/").pop());
    expect((await handIn(b, id, ["npm test", "shots/*.png", "node tools/check.js --out result.json", "adb exec-out screencap > shot.png"])).notKept).toBeUndefined();
  });

  it("a review of the game may leave its recordings and measurements behind", async () => {
    const asked: string[] = [];
    const b = await start({
      changedFiles: () => ["Recordings/hud.mov", "evidence/hud.mov", "evidence/frames.csv", ".gm/hud/findings.json"],
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { verdict: "pass", confidence: 95, summary: "Fine.", gaps: [] };
      },
    });
    const { id } = await promptsOf(b, "Review the HUD only", "proj_alpha", 1);
    b.db.addEvidence({ taskId: id, kind: "summary", summary: "Three findings." } as never);
    asked.length = 0;
    expect((await evaluateTaskWithCritic(b.bb as never, b.db, b.db.getTask(id)!)).verdict).toBe("pass");
    expect(asked.find((p) => p.includes("QA Critic"))).not.toMatch(/files of the project were changed|Undo your changes/);
  });

  it.each([
    ["Review the HUD only", "- This task is a review only.", "- This task may be a review."],
    ["راجع HUD وخلّه أوضح", "- This task may be a review.", "- This task is a review only."],
  ])("the reviewer of «%s» with changed files reads the order itself", async (title, says, saysNot) => {
    const asked: string[] = [];
    const b = await start({
      changedFiles: () => ["Assets/Hud.cs"],
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { verdict: "pass", confidence: 95, summary: "Fine.", gaps: [] };
      },
    });
    const { id } = await promptsOf(b, title, "proj_alpha", 1);
    b.db.addEvidence({ taskId: id, kind: "summary", summary: "Three findings." } as never);
    asked.length = 0;
    await evaluateTaskWithCritic(b.bb as never, b.db, b.db.getTask(id)!);
    const prompt = asked.find((p) => p.includes("QA Critic")) ?? "";
    expect(prompt).toContain(says);
    expect(prompt).not.toContain(saysNot);
    expect(prompt).toContain("It may forbid changes, and files of the project were changed: Assets/Hud.cs.");
  });

  it("the reviewer of an ordinary page hears nothing about games", async () => {
    const asked: string[] = [];
    const b = await start({
      changedFiles: () => ["src/Pay.tsx"],
      complete: async ({ prompt }) => {
        asked.push(prompt);
        return { verdict: "pass", confidence: 95, summary: "Fine.", gaps: [] };
      },
    });
    await b.useProject("proj_beta");
    const { id } = await promptsOf(b, "Add a page for payments", "proj_beta", 1);
    b.db.addEvidence({ taskId: id, kind: "summary", summary: "Paid once." } as never);
    asked.length = 0;
    await evaluateTaskWithCritic(b.bb as never, b.db, b.db.getTask(id)!);
    const prompt = asked.find((p) => p.includes("QA Critic")) ?? "";
    expect(prompt).toContain("QA Critic");
    expect(prompt).not.toMatch(/work on a game|sound track/);
  });
});
