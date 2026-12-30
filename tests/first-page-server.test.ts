// @vitest-environment node
/** What the first page needs from the server: fast, once, and in his words. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordThreadUsageAndCheckBudget } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import { clearInteractionBridgeState, syncThreadPendingInteractions } from "../src/server/interaction-bridge";
import { buildMorningHandoverReport } from "../src/server/morning-report";
import { emitRedeemSurplusBannerIfNeeded, setCachedTelemetryForTest } from "../src/server/provider-telemetry";
import { recordChangeRequest } from "../src/server/review-rounds";
import { requestAgentTakeoverHandoff, takeOverTaskLive } from "../src/server/takeover";
import { findTaskStartWait } from "../src/server/task-start";
import { runWatchdogSweep } from "../src/server/watchdog";
import {
  buildExecutivePortfolioSummary,
  formatLivePortfolioPulseForPrompt,
} from "../src/shared/executive-followups";
import { openBoard } from "../src/shared/live-board";
import { ownerQueue } from "../src/shared/owner-queue";
import { TAKEOVER_KINDS, taskName, type ApprovalPackage, type TakeoverKind, type TaskItem } from "../src/shared/ui-model";
import { afterTeam, closeTeams, DAY, MINUTE, teamAtNoon, type Team } from "./team-fixture";

vi.setConfig({ testTimeout: 90_000 });
afterEach(closeTeams);
afterEach(clearInteractionBridgeState);

const detailsOf = async (team: Team, taskId: string) =>
  ((await team.rpc("getTaskApprovalPackage", { taskId })) as unknown as { package: ApprovalPackage }).package;

describe("the details of a piece of work", () => {
  it("are there at once with their pictures, however long Cloudroom takes to answer", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    team.db.addEvidence({
      taskId: task.id,
      kind: "report",
      summary: "The shop opens.",
      details: "- A visitor can buy a book now.",
      attachments: [
        { id: "a1", kind: "image", label: "The shop", path: "C:\\proj\\shop.png", url: null, mimeType: "image/png", sizeBytes: 9, caption: "" },
      ],
    });
    team.db.updateTask(task.id, { stage: "review", environmentId: "env_1", branchName: "shop" }, "worker");
    for (const call of ["projects.get", "threads.output", "threads.get", "environments.get", "environments.diffFiles"]) {
      team.cloudroom().stub(call, () => new Promise(() => undefined));
    }

    const asked = performance.now();
    const details = await detailsOf(team, task.id);
    const took = performance.now() - asked;

    expect(details.attachments.map((a) => a.label)).toEqual(["The shop"]);
    expect(details.highlights).toEqual(["A visitor can buy a book now."]);
    expect(took).toBeLessThan(1_500);
  });

  it("do not say that an agent has done what it was only asked for", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    team.db.addEvidence({ taskId: task.id, kind: "report", summary: "A list of books.", highlights: ["The list shows 40 books."] });
    recordChangeRequest(team.db, task.id, "critic", { summary: "Nobody can pay yet.", details: "- Add a way to pay with a card" });
    expect((await detailsOf(team, task.id)).highlights).toEqual(["The list shows 40 books."]);
  });

  it("show the picture that an agent names in its last words and keeps in its own folder", async () => {
    const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "cc-own-folder-")));
    afterTeam(async () => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(path.join(folder, "shots"));
    writeFileSync(path.join(folder, "shots", "shop.png"), "picture");
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    team.putThread("thr_w1", "active", "proj_atlas", { environmentId: "env_1" });
    team.cloudroom().stub("environments.get", async () => ({ path: folder, branchName: "shop" }));
    team.cloudroom().stub("environments.diffFiles", async () => ({ outcome: "available", files: [], mergeBaseRef: null }));
    team.cloudroom().stub("threads.output", async () => ({ output: "The shop opens. How it looks: `shots/shop.png`", error: null }));
    await team.turnEnds("thr_w1");

    expect((await detailsOf(team, task.id)).attachments.map((a) => a.path)).toEqual([path.join(folder, "shots", "shop.png")]);
  });
});

describe("the name of a picture", () => {
  const SHOP = "C:\\proj\\shots\\shop.png";
  const shot = (label: string, caption = "") => ({
    id: `a_${label}`, kind: "image" as const, label, path: SHOP, url: null, mimeType: "image/png", sizeBytes: 9, caption,
  });
  const nameAfter = async (...reports: ReturnType<typeof shot>[]) => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    for (const picture of reports) {
      vi.setSystemTime(Date.now() + MINUTE);
      team.db.addEvidence({ taskId: task.id, kind: "report", summary: "Look.", attachments: [picture] });
    }
    const { attachments } = await detailsOf(team, task.id);
    return attachments.map((a) => [a.label, a.caption]);
  };

  it("is the one of the newest report, however long an older one is", async () => {
    expect(await nameAfter(shot("قبل: الصفحة الأولى للمتجر", "The old colours"), shot("بعد"))).toEqual([["بعد", ""]]);
  });

  it("stays when the newest report only says where the file is", async () => {
    for (const place of ["shop.png", "shots/shop.png", SHOP]) {
      expect(await nameAfter(shot("After", "The new colours"), shot(place))).toEqual([["After", "The new colours"]]);
    }
  });
});

describe("when a piece of work was finished", () => {
  const picture = (file: string) => ({
    id: file, kind: "image" as const, label: file, path: `C:\\shots\\${file}`, url: null, mimeType: "image/png", sizeBytes: 9, caption: "",
  });
  /** Something is noted on every finished task in one go, as after a look at what has arrived in the projects. */
  const noteOnAll = (team: Team) => {
    for (const t of team.db.getSnapshot().tasks) if (t.stage === "done") team.db.updateTask(t.id, { mergeStatus: "merged" }, "owner");
  };

  it("is the moment it was done, until it is opened again", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Build the shop");
    const finishedAt = () => team.db.getTask(task.id)!.finishedAt ?? null;
    expect(finishedAt()).toBeNull();
    team.db.updateTask(task.id, { stage: "done" }, "owner");
    const done = Date.now();
    vi.setSystemTime(done + DAY);
    noteOnAll(team);
    expect(finishedAt()).toBe(done);
    team.db.updateTask(task.id, { stage: "doing" }, "owner");
    expect(finishedAt()).toBeNull();
    team.db.updateTask(task.id, { stage: "done" }, "owner");
    expect(finishedAt()).toBe(done + DAY);
  });

  it("reaches the page for every finished work, with the pictures of what was finished last", async () => {
    const team = await teamAtNoon();
    const finished: Array<[title: string, at: number]> = [];
    for (let i = 0; i < 45; i += 1) {
      vi.setSystemTime(Date.now() + MINUTE);
      const { id } = team.db.createTask({ projectId: "proj_atlas", title: `Page ${i}`, ownerKind: "agent" });
      team.db.addEvidence({ taskId: id, kind: "report", summary: "Done.", attachments: [picture(`${i}.png`)] });
      team.db.updateTask(id, { stage: "done" }, "owner");
      finished.unshift([`Page ${i}`, Date.now()]);
    }
    vi.setSystemTime(Date.now() + DAY);
    // The one that was finished last is the only one that nobody touched since.
    const last = team.db.getSnapshot().tasks.find((t) => t.title === "Page 44")!;
    for (const t of team.db.getSnapshot().tasks) if (t.id !== last.id) team.db.updateTask(t.id, { mergeStatus: "merged" }, "owner");

    const board = openBoard(await team.board());
    const newestFirst = [...board.tasks].sort((a, b) => b.finishedAt! - a.finishedAt!);
    expect(newestFirst.map((t) => [t.title, t.finishedAt])).toEqual(finished);
    expect(board.evidence.filter((e) => e.taskId === last.id).flatMap((e) => e.attachments.map((a) => a.label))).toEqual(["44.png"]);
  });

  it("keeps its everyday name, however much was finished after it", async () => {
    const team = await teamAtNoon();
    const { id } = team.db.createTask({ projectId: "proj_atlas", title: "SystemBars LIGHT contrast", ownerKind: "agent" });
    team.db.setOwnerTitle(id, "The signs at the top of the screen can be read");
    const names = async () => {
      const board = await team.board();
      return [board.tasks, board.finishedTasks!].map((rows) => rows.filter((t) => t.id === id).map(taskName));
    };
    team.db.updateTask(id, { stage: "done" }, "owner");
    expect(await names()).toEqual([["The signs at the top of the screen can be read"], []]);
    for (let i = 0; i < 20; i += 1) {
      vi.setSystemTime(Date.now() + MINUTE);
      team.db.updateTask(team.db.createTask({ projectId: "proj_atlas", title: `Page ${i}`, ownerKind: "agent" }).id, { stage: "done" }, "owner");
    }
    expect(await names()).toEqual([[], ["The signs at the top of the screen can be read"]]);
    expect(openBoard(await team.board()).tasks.filter((t) => t.id === id).map(taskName)).toEqual(["The signs at the top of the screen can be read"]);
  });

  it("brings what he asked to be changed whole, because only the whole shows whether the words are his", async () => {
    const team = await teamAtNoon();
    const words = "The letters are too small for my eyes. ".repeat(12).trim();
    const { id } = team.db.createTask({ projectId: "proj_atlas", title: "The first page", ownerKind: "agent" });
    team.db.addEvidence({ taskId: id, kind: "report", summary: "Two tabs added.", details: "The long report of an agent" });
    recordChangeRequest(team.db, id, "owner", { summary: words, details: words });
    recordChangeRequest(team.db, id, "critic", { summary: "Sort the list", details: "The long reason of the reviewer" });
    const details = async () => openBoard(await team.board()).evidence.filter((e) => e.taskId === id).map((e) => e.details).filter(Boolean);
    expect(await details()).toEqual([words]);
    team.db.updateTask(id, { stage: "done" }, "owner");
    expect(await details()).toEqual([]);
  });

  it("counts for the morning, not that something was noted on old work", async () => {
    const team = await teamAtNoon();
    for (const title of ["The first page", "The second page"]) {
      const { id } = team.db.createTask({ projectId: "proj_atlas", title, ownerKind: "agent" });
      team.db.updateTask(id, { stage: "done" }, "owner");
    }
    vi.setSystemTime(Date.now() + 5 * DAY);
    noteOnAll(team);
    const { id } = team.db.createTask({ projectId: "proj_atlas", title: "The third page", ownerKind: "agent" });
    team.db.updateTask(id, { stage: "done" }, "owner");
    expect(buildMorningHandoverReport(team.room, team.db).totalCompletedOvernight).toBe(1);
  });

  it("is worked out for work from before: its last approval, else its last report, else its last change", () => {
    const sqlite = new Database(":memory:");
    const db = new ExecutiveCenterDb(sqlite);
    db.syncProjects([{ id: "proj_a", name: "Alpha" }]);
    const before = (title: string, { approved, reported }: { approved?: number; reported?: number[] }) => {
      const { id } = db.createTask({ projectId: "proj_a", title });
      for (const at of reported ?? []) {
        const { id: report } = db.addEvidence({ taskId: id, kind: "report", summary: "Done." });
        sqlite.prepare("UPDATE evidence_items SET created_at = ? WHERE id = ?").run(at, report);
      }
      recordChangeRequest(db, id, "critic", { summary: "One more thing.", details: "" });
      sqlite.prepare("UPDATE evidence_items SET created_at = 8000 WHERE task_id = ? AND origin = 'change_request'").run(id);
      db.updateTask(id, { stage: "done" }, "owner");
      if (approved) {
        db.logActivity({ projectId: "proj_a", taskId: id, actorSeatId: null, kind: "task_auto_approved", summary: "Approved." });
        sqlite.prepare("UPDATE activity_log SET created_at = ? WHERE task_id = ? AND kind = 'task_auto_approved'").run(approved, id);
      }
      return id;
    };
    const ids = [
      before("approved", { approved: 5000, reported: [1000, 4000] }),
      before("reported", { reported: [1000, 4000] }),
      before("nothing known", {}),
      before("reported once more after it was done", { reported: [4000, 9500] }),
    ];
    const open = db.createTask({ projectId: "proj_a", title: "still open" });
    sqlite.exec("UPDATE tasks SET updated_at = 9000");
    // The board as the version before left it.
    sqlite.exec("ALTER TABLE tasks DROP COLUMN finished_at");

    const upgraded = new ExecutiveCenterDb(sqlite);
    expect(ids.map((id) => upgraded.getTask(id)!.finishedAt)).toEqual([5000, 4000, 9000, 9000]);
    expect(upgraded.getTask(open.id)!.finishedAt).toBeNull();
    expect(upgraded.getTask(ids[0]!)!.updatedAt).toBe(9000);
  });
});

describe("an obstacle that a question asks him about is no matter of its own", () => {
  /** Two obstacles that came to him and two tasks that were set aside. A question asks him about one of each. */
  const stuckWork = async () => {
    const team = await teamAtNoon();
    const add = (title: string, patch: Partial<TaskItem>) => {
      const { id } = team.db.createTask({ projectId: "proj_atlas", title, ownerKind: "agent" });
      team.db.updateTask(id, patch as never, "owner");
      return id;
    };
    const obstacle = (title: string) => {
      const taskId = add(title, { stage: "blocked", blockedReason: "No account to pay with" });
      team.db.createEscalation({ projectId: "proj_atlas", taskId, level: "human", obstacleSummary: "No account to pay with" });
      return taskId;
    };
    const setAside = (title: string) => add(title, { stage: "blocked", blockedKind: "morning_quarantine", blockedReason: "Four repairs failed" });
    const askAbout = (taskId: string) =>
      team.db.askDecision({
        projectId: "proj_atlas", taskId, prompt: "May the team pay 20 dollars?", choices: ["Yes", "No"],
        category: "requirements", ownerGate: "financial_spend",
      });
    askAbout(obstacle("Buy the domain"));
    askAbout(setAside("Buy the font"));
    obstacle("Pay the printer");
    setAside("Repair the login");
    return team;
  };

  it("in the morning report", async () => {
    const team = await stuckWork();
    const [atlas] = buildMorningHandoverReport(team.room, team.db).projects;
    expect(atlas!.humanWalls.map((t) => t.title)).toEqual(["Pay the printer"]);
    expect(atlas!.quarantinedTasks.map((t) => t.title)).toEqual(["Repair the login"]);
    expect(atlas!.openIssueCount).toBe(2);
  });

  it("in the overview of all projects", async () => {
    const board = openBoard(await (await stuckWork()).board());
    expect(ownerQueue(board).waiting).toHaveLength(3);
    expect(buildExecutivePortfolioSummary(board).needsYouProjects).toMatchObject([{ openDecisions: 2, openEscalations: 1 }]);
    expect(formatLivePortfolioPulseForPrompt(board, "ar")).toContain("| ينتظر المالك 3]");
    expect(formatLivePortfolioPulseForPrompt(board, "en")).toContain("| waiting for the owner 3]");
  });
});

describe("what stands still in the morning", () => {
  it("is every piece of work that only he can free, as his page shows it, and nothing that he has settled or put off", async () => {
    const team = await teamAtNoon();
    const working = (title: string, n: number) => team.working("proj_atlas", `thr_w${n}`, title).id;
    team.db.createTakeoverSession({
      projectId: "proj_atlas", taskId: working("Sign the contract", 1), threadId: "thr_w1", kind: "manual_override", summary: "",
    });
    const obstacle = team.db.createEscalation({
      projectId: "proj_atlas", taskId: working("Pay the printer", 2), level: "human", obstacleSummary: "No account to pay with",
    });
    const names = () => buildMorningHandoverReport(team.room, team.db).projects[0]!.humanWalls.map((t) => t.title);
    expect(names().sort()).toEqual(["Pay the printer", "Sign the contract"]);

    team.db.postponeMatter(`escalation_${obstacle.id}`, Date.now() + DAY);
    expect(names()).toEqual(["Sign the contract"]);
  });
});

describe("news in everyday words", () => {
  const FSI = "\u2068", PDI = "\u2069";
  /** The title and the reason of everything that came up on his screen, in the language of his board. */
  const told = (team: Team) => team.notices().map((n) => [n.title, n.reason]);

  it.each([
    ["ar", "استُهلك 85% من ميزانية اليوم", "عندما تنفد يتوقف المشروع حتى الغد.", "نفدت ميزانية اليوم، فتوقف المشروع", "يُستأنف العمل مع بداية يوم جديد أو عند رفع الحد."],
    ["en", "85% of today's budget is used", "When it is used up, the project pauses until tomorrow.", "Today's budget is used up, so the project is paused", "Work goes on with a new day or when you raise the limit."],
  ] as const)("says what happens with the budget of the day (%s)", async (locale, warning, then, stop, until) => {
    const team = await teamAtNoon();
    team.db.setLocale(locale);
    const spend = (threadId: string, totalTokens: number) =>
      recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId, totalTokens, inputTokens: totalTokens });
    team.db.updateProjectProfile({ projectId: "proj_atlas", budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } });
    await spend("thr_w1", 850);
    await spend("thr_w2", 300);
    expect(told(team)).toEqual([[warning, then], [stop, until]]);
    expect(team.db.getSnapshot().activity.find((a) => a.kind === "budget_cap_reached")!.summary).not.toMatch(/رمز|token/);
  });

  it("does not threaten with a pause that does not come", async () => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({ projectId: "proj_atlas", budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: false } });
    await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId: "thr_w1", totalTokens: 1200, inputTokens: 1200 });
    expect(told(team)).toEqual([["120% of today's budget is used", "The work goes on all the same."]]);
  });

  it("does not say that the work goes on when a last agent hands in after the project has stopped", async () => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({ projectId: "proj_atlas", budgetPolicy: { dailyTokenLimit: 1000, softAlertPct: 80, hardPauseOnCap: true } });
    for (const threadId of ["thr_w1", "thr_w2"]) {
      await recordThreadUsageAndCheckBudget(team.room, team.db, { projectId: "proj_atlas", threadId, totalTokens: 1200, inputTokens: 1200 });
    }
    expect(told(team)).toEqual([["Today's budget is used up, so the project is paused", "Work goes on with a new day or when you raise the limit."]]);
  });

  it.each([
    ["ar", "تتجدد حصة \u2068Codex\u2069 قريباً", "بقي منها 60% حتى 05:00 م، فتعمل فرقك إلى ذلك الوقت بنماذج أقوى."],
    ["en", "The allowance of \u2068Codex\u2069 renews soon", "60% of it is left until 05:00 PM. Until then your teams use stronger models."],
  ] as const)("says why stronger models work now (%s)", async (locale, title, reason) => {
    const team = await teamAtNoon();
    team.db.setLocale(locale);
    setCachedTelemetryForTest(null);
    const codex = team.db.upsertProviderHealth({
      providerId: "codex", displayName: "Codex", status: "allowed", usedPercent: 40,
      resetsAtMs: Date.now() + 5 * 60 * MINUTE, pacingRegime: "redeem_surplus", ready: true,
    });
    emitRedeemSurplusBannerIfNeeded(team.room, team.db, codex);
    expect(told(team)).toEqual([[title, reason]]);
  });

  it.each([
    ["ar", "خطوة لا يكملها غيرك"],
    ["en", "A step only you can do"],
  ] as const)("calls him for a step with his own hands (%s)", async (locale, title) => {
    const team = await teamAtNoon();
    team.db.setLocale(locale);
    team.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: false });
    const task = team.working("proj_atlas", "thr_w1", "Publish the app");
    await requestAgentTakeoverHandoff(team.room, team.db, { taskId: task.id, kind: "captcha_or_2fa", summary: "The store sends you a code" });
    expect(told(team)).toEqual([[title, "The store sends you a code"]]);
    const phone = locale === "ar" ? `${title} في ${FSI}Atlas${PDI}` : `${title} in ${FSI}Atlas${PDI}`;
    await vi.waitFor(() => expect(team.pushes).toMatchObject([{ title: phone, text: "The store sends you a code" }]));
  });

  it.each([
    ["ar", "يريد الفريق تجربة \u2068Atlas\u2069 على جهازك", "ابدأ حين تكون أمام جهازك. العمل: \u2068Publish the app\u2069"],
    ["en", "The team wants to try \u2068Atlas\u2069 on your computer", "Start when you are at your computer. The work: \u2068Publish the app\u2069"],
  ] as const)("tells his phone what the team wants with his computer, not what the agent calls it (%s)", async (locale, title, text) => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "autopilot_gated" });
    team.db.setLocale(locale);
    team.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: false });
    const task = team.working("proj_atlas", "thr_w1", "T3.1: Publish the app");
    await team.asksForComputer("thr_w1", "atlas.exe");
    // The answer is taken only there, and only as long as the agent waits.
    const now = locale === "ar" ? "افتح المحادثة واسمح أو ارفض. العمل: \u2068Publish the app\u2069" : "Open the chat, then allow or refuse it. The work: \u2068Publish the app\u2069";
    expect(told(team)).toEqual([[title, now]]);
    await vi.waitFor(() => expect(team.pushes).toMatchObject([{ title, text: now }]));
    expect(team.db.getSnapshot().activity.find((a) => a.kind === "waiting_input")!.summary).toContain(title);
    const wantsComputer = () =>
      requestAgentTakeoverHandoff(team.room, team.db, {
        taskId: task.id, kind: "computer_use_grant", summary: "Needs the desktop grant", instructionsForHuman: "Allow Computer Use for the window", desktopAppName: "atlas.exe",
      });
    await wantsComputer();
    expect(told(team), "one matter, one notice").toHaveLength(1);

    team.pushes.length = 0;
    team.requestEnds("thr_w1");
    await syncThreadPendingInteractions(team.room, team.db, "thr_w1");
    await wantsComputer();
    expect(told(team).slice(1)).toEqual([[title, text]]);
    await vi.waitFor(() => expect(team.pushes).toMatchObject([{ title, text }]));
  });

  it("never tells him in full autonomy that an agent wants his computer: the agent hears once that it goes on without", async () => {
    const team = await teamAtNoon();
    team.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: false });
    team.working("proj_atlas", "thr_w1", "Publish the app");
    await team.asksForComputer("thr_w1", "atlas.exe");
    const heard = () => team.sent.filter(({ threadId, text }) => threadId === "thr_w1" && text.includes("COMPUTER NOT ASKED FOR"));
    await vi.waitFor(() => expect(heard()).toHaveLength(1));
    expect(heard()[0]!.text).toContain("not yet tried on the desktop");
    // The request stands for an hour, and every check reads it again.
    await runWatchdogSweep(team.room, team.db);
    expect(heard()).toHaveLength(1);
    expect((await team.board()).pendingInteractions).toEqual([]);
    expect(told(team)).toEqual([]);
    expect(team.pushes).toEqual([]);
    expect((await team.board()).escalations).toEqual([]);
  });

  it("tells his phone the first line that was written for him, and the agent's own summary only without one", async () => {
    const team = await teamAtNoon();
    team.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: false });
    const task = team.working("proj_atlas", "thr_w1", "Publish the app");
    await requestAgentTakeoverHandoff(team.room, team.db, {
      taskId: task.id, kind: "browser_auth", summary: "OAuth consent screen blocks the upload", instructionsForHuman: "Sign in to the app store\nUse the account of the shop",
    });
    await vi.waitFor(() => expect(team.pushes).toMatchObject([{ text: "Sign in to the app store" }]));
  });

  it("names the work that has to come first as he knows it, and its title for the teams", async () => {
    const team = await teamAtNoon();
    team.db.setLocale("ar");
    const names = new Map<string, readonly [title: string, name: string]>();
    for (const [title, name] of [["S1 Auth form", "صفحة الدخول"], ["S2 Cart API", "سلة المشتريات"], ["S3 Pay API", "الدفع"]] as const) {
      const { id } = team.db.createTask({ projectId: "proj_atlas", title, ownerKind: "agent" });
      const store = team.room.storage.database() as unknown as InstanceType<typeof Database>;
      store.prepare("UPDATE tasks SET owner_title = ?, stage = 'done', merge_status = 'queued' WHERE id = ?").run(name, id);
      names.set(id, [title, name]);
    }
    const page = team.db.createTask({ projectId: "proj_atlas", title: "Show the prices", dependsOn: [...names.keys()], ownerKind: "agent" });
    const wait = findTaskStartWait(team.db, page)!;
    const [first, second] = wait.taskIds.map((id) => names.get(id)!.map((name) => `${FSI}${name}${PDI}`));
    expect(wait.ar).toBe(`بانتظار وصول «${first![1]}» و«${second![1]}» و1 غيرها إلى المشروع`);
    expect(wait.en).toBe(`Waiting until "${first![0]}" and "${second![0]}" and 1 more are in the project`);
  });
});

describe("a step for his own hands", () => {
  it("carries what the agent wrote for him, and names no button: his card has its own", async () => {
    const team = await teamAtNoon();
    const task = team.working("proj_atlas", "thr_w1", "Publish the app");
    const words = "Open the store\nUse the account of the shop";
    const askFor = async (kind: string, instructionsForHuman?: string) => {
      const { instructionsAr, instructionsEn } = await requestAgentTakeoverHandoff(team.room, team.db, {
        taskId: task.id, kind: kind as TakeoverKind, summary: "The store asks for a person", instructionsForHuman,
      });
      return [instructionsAr, instructionsEn];
    };
    for (const kind of TAKEOVER_KINDS) {
      expect(await askFor(kind, words), kind).toEqual([words, words]);
      expect(await askFor(kind), kind).toEqual(["", ""]);
    }
    const own = team.working("proj_atlas", "thr_w2", "Draw the logo");
    const { session } = await takeOverTaskLive(team.room, team.db, own.id);
    expect(session).toMatchObject({ summary: "Draw the logo", instructionsAr: "", instructionsEn: "" });
  });
});

describe("a permission", () => {
  type Grant = { network: { enabled: boolean | null } | null; fileSystem: { read: string[]; write: string[] } | null };
  type Subject = { kind: string; sessionGrant?: Grant | null; permissions?: Grant };
  type Yes = { decision: string; grantedPermissions: Grant | null };

  const pictures = { read: ["/shop/pictures"], write: ["/shop/pictures"] };
  const access: Grant = { network: { enabled: true }, fileSystem: pictures };
  const command: Subject = { kind: "command", ...{ itemId: "i", command: "make pictures", cwd: "/shop", actions: [] }, sessionGrant: access };
  const folders = (permissions: Grant): Subject => ({ kind: "permission_grant", ...{ itemId: "i", toolName: null }, permissions });

  /** Cloudroom takes a yes only with the permissions it asked for, and with none where it asked for none. */
  function takesYes({ kind, sessionGrant, permissions }: Subject, { decision, grantedPermissions: granted }: Yes): void {
    const asked = kind === "permission_grant" ? permissions! : decision === "allow_for_session" ? (sessionGrant ?? null) : null;
    if (asked === null || granted === null) {
      if (asked !== granted) throw new Error("400 invalid_request: grantedPermissions");
      return;
    }
    if (granted.network !== null && !(asked.network?.enabled && granted.network.enabled)) throw new Error("400 invalid_request: network");
    expect(granted.fileSystem).toEqual(asked.fileSystem);
    expect(Boolean(granted.network?.enabled)).toBe(Boolean(asked.network?.enabled));
  }

  const withRequest = async (subject: Subject, autonomyMode: "full_autonomous" | "autopilot_gated") => {
    const team = await teamAtNoon();
    team.db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode });
    team.working("proj_atlas", "thr_w1", "Make the pictures");
    const taken: string[] = [];
    team.cloudroom().stub("threads.interactions.resolve", async ({ resolution }: { resolution: Yes }) => {
      takesYes(subject, resolution);
      taken.push(resolution.decision);
    });
    await team.asksPermission("thr_w1", subject);
    return { team, taken };
  };
  const answer = { threadId: "thr_w1", interactionId: "int_thr_w1", category: "provider_approval" };

  it.each([
    ["for a command in this whole chat", "allow_for_session", command],
    ["for a command once", "allow_once", command],
    ["for a command that asks for nothing more", "allow_for_session", { ...command, sessionGrant: null }],
    ["for files in this whole chat", "allow_for_session", { ...command, kind: "file_change", sessionGrant: { network: null, fileSystem: pictures } }],
    ["for folders once", "allow_once", folders(access)],
    ["for folders in this whole chat", "allow_for_session", folders(access)],
    ["for folders without the internet", "allow_once", folders({ network: { enabled: false }, fileSystem: pictures })],
    ["for a tool in this whole chat", "allow_for_session", { kind: "tool_use", ...{ itemId: "i", tool: "paint", presentation: {} } }],
  ])("%s reaches Cloudroom as it asks for it", async (_, decision, subject) => {
    const { team, taken } = await withRequest(subject, "autopilot_gated");
    expect((await team.board()).pendingInteractions).toHaveLength(1);
    const { snapshot } = await team.rpc("respondPendingInteraction", { ...answer, decision });
    expect(taken).toEqual([decision]);
    expect(snapshot.pendingInteractions).toEqual([]);
  });

  it.each([
    ["en", "For this whole chat it also covers: the internet, /shop/pictures"],
    ["ar", "لهذه المحادثة كلها يشمل أيضاً: الإنترنت، /shop/pictures"],
  ] as const)("says what more he allows for the whole chat (%s)", async (locale, covers) => {
    const { team } = await withRequest(command, "autopilot_gated");
    team.db.setLocale(locale);
    await team.asksPermission("thr_w1", command);
    expect((await team.board()).pendingInteractions![0]!.detail).toBe(`make pictures (/shop) — ${covers}`);
    await team.asksPermission("thr_w1", { ...command, sessionGrant: null });
    expect((await team.board()).pendingInteractions![0]!.detail).toBe("make pictures (/shop)");
  });

  it("is given by the manager in the same way", async () => {
    const { team, taken } = await withRequest(folders(access), "full_autonomous");
    expect((await team.board()).pendingInteractions).toEqual([]);
    const reason = "The task needs these pictures.";
    const said = await team.managerTool("hq_answer_permission_request", { interactionId: "int_thr_w1", decision: "allow_once", reason });
    expect(said).toContain("Allowed once");
    expect(taken).toEqual(["allow_once"]);
  });

  it("is given on a page from before a restart too", async () => {
    const { team } = await withRequest(command, "autopilot_gated");
    await team.restart();
    clearInteractionBridgeState();
    const taken: string[] = [];
    team.cloudroom().stub("threads.interactions.resolve", async ({ resolution }: { resolution: Yes }) => {
      takesYes(command, resolution);
      taken.push(resolution.decision);
    });
    await team.rpc("respondPendingInteraction", { ...answer, decision: "allow_for_session" });
    expect(taken).toEqual(["allow_for_session"]);
  });
});
