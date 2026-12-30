import { describe, expect, it } from "vitest";
import type { LaterItem, OwnerQueueItem } from "../src/shared/owner-queue";
import { emptyBoardSnapshot, type BoardSnapshot, type TaskItem } from "../src/shared/ui-model";
import { goalGist } from "../src/shared/goal-gist";
import { tasksAtWork } from "../src/app/project-now";
import { nextWork, restsForHim, whyNotYet, workGroups, workState } from "../src/app/project-work";
import { makeProject, makeTask } from "./shell-fixture";

const shop = makeProject("p_shop", "Shop", { ultimateGoal: "Sell shoes" });
const board = (tasks: TaskItem[], more: Partial<BoardSnapshot> = {}): BoardSnapshot => ({
  ...emptyBoardSnapshot(1),
  projects: [shop],
  tasks,
  ...more,
});
const task = (id: string, patch: Partial<TaskItem> = {}) => makeTask(id, "p_shop", `Work ${id}`, { stage: "backlog", ...patch });
const stage = (id: string, title: string, orderIndex: number, projectId = "p_shop") =>
  ({ id, projectId, title, description: "", orderIndex, targetDate: null, status: "active", createdAt: 1, updatedAt: 1 }) as BoardSnapshot["milestones"][number];
const wait = (patch: Partial<NonNullable<TaskItem["startWait"]>>) => ({ code: "no_memory", ar: "ينتظر", en: "Waits", taskIds: [], retryAt: null, ...patch }) as NonNullable<TaskItem["startWait"]>;
const nobody: ReadonlySet<string> = new Set();

describe("what a project is for, in one sentence", () => {
  it("skips the id, the headings and the labels of a pasted brief", () => {
    const brief = "**المشروع**: Meridian (`proj_abc123`)\n\n## الهدف\n- تجهيز اللعبة للتسليم العام بإصدار Windows مكتمل. ثم الهاتف.\n- إغلاق الفجوات";
    expect(goalGist(brief)).toBe("تجهيز اللعبة للتسليم العام بإصدار Windows مكتمل.");
    expect(goalGist("Project: Shop (proj_1a2b3c)\n\n## Background\nWe began in May.\n\nThe goal:\nSell shoes to people who run. Fast.")).toBe("Sell shoes to people who run.");
  });

  it("takes the first sentence when nothing names the goal, and does not stop inside a number or a name", () => {
    expect(goalGist("Ship com.atlas.app from 1.0.0 to everyone. Then rest.")).toBe("Ship com.atlas.app from 1.0.0 to everyone.");
    expect(goalGist("Sell shoes")).toBe("Sell shoes");
    expect(goalGist("متجر أحذية بسيط؟ نعم، للعدّائين.")).toBe("متجر أحذية بسيط؟");
  });

  it("ends a long sentence at a word", () => {
    const gist = goalGist(`${"كلمة ".repeat(60)}النهاية.`);
    expect(gist.length).toBeLessThanOrEqual(181);
    expect(gist).toMatch(/كلمة…$/);
  });

  it("still says something when the goal is only a heading or only an id", () => {
    expect(goalGist("# Sell shoes")).toBe("Sell shoes");
    expect(goalGist("Finish proj_1a2b3c")).toBe("Finish proj_1a2b3c");
  });
});

describe("where a piece of work stands", () => {
  const say = (patch: Partial<TaskItem>, ar = true, asks = nobody, managerAtWork = false) => workState(task("t", patch), board([]), shop, asks, ar, managerAtWork);

  it("says it in everyday words and marks only what runs, what waits for him and what is stuck", () => {
    expect(say({ stage: "doing" })).toEqual({ text: "يعمل الآن", tone: "running" });
    expect(say({ stage: "doing" }, true, new Set(["t"]))).toEqual({ text: "ينتظرك", tone: "asks" });
    expect(say({ ownerKind: "human" })).toEqual({ text: "ينتظرك", tone: "asks" });
    expect(say({ stage: "review" })).toEqual({ text: "ينتظر مراجعة المدير", tone: "resting", withManager: true });
    expect(say({ stage: "review" }, true, nobody, true).text).toBe("يراجعه المدير");
    expect(say({ stage: "backlog" })).toEqual({ text: "لم يبدأ", tone: "resting" });
    expect(say({ stage: "done" })).toEqual({ text: "أُنجز", tone: "done" });
    expect(say({ stage: "done" }, false)).toEqual({ text: "Finished", tone: "done" });
  });

  it("does not say that an agent works while it waits for the help it asked for", () => {
    const asked = (level: string, managerAtWork = false) =>
      workState(task("t", { stage: "doing" }), board([], { escalations: [{ id: "e", taskId: "t", level }] as never }), shop, nobody, true, managerAtWork);
    expect(asked("project_gm")).toEqual({ text: "ينتظر المدير", tone: "resting", withManager: true });
    expect(asked("executive_gm", true).text).toBe("يحلّه المدير");
    expect(asked("resolved")).toEqual({ text: "يعمل الآن", tone: "running" });
  });

  it("does not call work finished that never reached the project", () => {
    expect(say({ stage: "done", mergeStatus: "conflict" })).toEqual({ text: "لم يصل إلى المشروع بعد", tone: "stuck" });
  });

  it("tells who deals with work that stands still", () => {
    expect(say({ stage: "blocked", lastError: "x" }).text).toBe("ينتظر المدير");
    expect(say({ stage: "blocked", lastError: "x" }, true, nobody, true).text).toBe("يحلّه المدير");
    expect(say({ stage: "blocked", blockedKind: "gm_dependency_hold" }).text).toBe("ينتظر عملاً آخر");
    expect(say({ stage: "blocked", blockedKind: "owner_hold" }).text).toBe("أوقفته أنت");
    expect(say({ stage: "blocked", blockedKind: "morning_quarantine" })).toEqual({ text: "لم ينجح إصلاحه", tone: "stuck" });
    const supervised = { ...shop, autonomyMode: "supervised" as const };
    expect(workState(task("t", { stage: "blocked", lastError: "x" }), board([]), supervised, nobody, true)).toEqual({ text: "متوقف", tone: "stuck" });
  });
});

describe("what runs and what comes next", () => {
  it("leaves out his own steps, what waits for him and other projects", () => {
    const tasks = [
      task("old", { stage: "doing", updatedAt: 1 }),
      task("new", { stage: "doing", updatedAt: 5 }),
      task("mine", { stage: "doing", ownerKind: "human" }),
      task("asked", { stage: "doing" }),
      task("signs in", { stage: "doing" }),
      task("put off", { stage: "doing" }),
    ];
    const queue = {
      waiting: [{ kind: "takeover", taskId: "asked" }, { kind: "sign_in", taskId: null, signIn: { taskIds: ["signs in"] } }] as OwnerQueueItem[],
      later: [{ kind: "interaction", taskId: "put off", why: "postponed" }, { kind: "escalation", taskId: "old", why: "rewriting" }] as LaterItem[],
    };
    expect(tasksAtWork(board(tasks), queue).map((t) => t.id)).toEqual(["new", "old"]);
    const asks = restsForHim(board([]), queue);
    const queued = [task("a"), task("mine", { ownerKind: "human" }), task("asked"), makeTask("other", "p_blog", "Blog", { stage: "backlog" })];
    expect(nextWork(board(queued), "p_shop", asks).map((t) => t.id)).toEqual(["a"]);
  });

  it("puts what can start now before what waits, and what the manager put off at the end", () => {
    const tasks = [
      task("held", { priority: 0, startWait: wait({ code: "held" as never }) }),
      task("behind", { priority: 0, dependsOn: ["late"] }),
      task("late", { priority: 3 }),
      task("soon", { priority: 1 }),
    ];
    expect(nextWork(board(tasks), "p_shop", nobody).map((t) => t.id)).toEqual(["soon", "late", "behind", "held"]);
  });

  it("puts work that waits for other work of the list after it, however urgent it is and however long the row", () => {
    const tasks = [
      task("publish", { priority: 0, dependsOn: ["build"] }),
      task("tell", { priority: 0, startWait: wait({ code: "path_busy" as never, taskIds: ["publish"] }) }),
      task("build", { priority: 1, dependsOn: ["running"] }),
      task("draw", { priority: 2, dependsOn: ["running"] }),
      task("running", { stage: "doing" }),
      // Nobody can start these two. They must not stop the page.
      task("egg", { priority: 5, dependsOn: ["hen"] }),
      task("hen", { priority: 5, dependsOn: ["egg"] }),
    ];
    const order = nextWork(board(tasks), "p_shop", nobody).map((t) => t.id);
    expect(order.filter((id) => id !== "egg" && id !== "hen")).toEqual(["build", "draw", "publish", "tell"]);
    expect(order).toHaveLength(6);
  });

  it("says in a few words why work has not started, without what the manager wrote to the team", () => {
    const now = new Date("2026-12-28T10:00:00").getTime();
    const first = task("first", { title: "A1 · Build the page" });
    const all = board([first]);
    expect(whyNotYet(task("a"), all, true, now)).toBeNull();
    expect(whyNotYet(task("a", { dependsOn: ["first"] }), all, true, now)).toBe("يبدأ بعد: \u2068Build the page\u2069");
    expect(whyNotYet(task("a", { startWait: wait({ code: "path_busy" as never, taskIds: ["first"] }) }), all, false, now)).toBe("Starts after: \u2068Build the page\u2069");
    expect(whyNotYet(task("a", { startWait: wait({}) }), all, true, now)).toBe("ينتظر");
    const held = wait({ code: "held" as never, ar: "أجّلها مدير المشروع: لا إيصال نشر خاص موثّق" });
    expect(whyNotYet(task("a", { startWait: held }), all, true, now)).toBe("أجّله المدير");
    expect(whyNotYet(task("a", { startWait: { ...held, retryAt: now - 1 } }), all, false, now)).toBe("Put off by the manager");
    expect(whyNotYet(task("a", { startWait: { ...held, retryAt: now + 3_600_000 } }), all, false, now)).toBe("Put off by the manager until 11:00 AM");
  });
});

describe("the plan of a project", () => {
  it("shows its stages in order, open work before finished work, and what belongs to none at the end", () => {
    const tasks = [
      task("done", { milestoneId: "m1", stage: "done" }),
      task("queued", { milestoneId: "m1" }),
      task("running", { milestoneId: "m1", stage: "doing" }),
      task("later", { milestoneId: "m2", stage: "done" }),
      task("loose"),
      task("orphan", { milestoneId: "gone" }),
      makeTask("other", "p_blog", "Blog", {}),
    ];
    const milestones = [stage("m2", "M2: Launch", 2), stage("m1", "M1: Build", 1), stage("m3", "Empty", 3), stage("m4", "Blog", 0, "p_blog")];
    const groups = workGroups(board(tasks, { milestones }), "p_shop");
    expect(groups.map((g) => [g.title, g.done, g.tasks.map((t) => t.id)])).toEqual([
      ["Build", 1, ["running", "queued", "done"]],
      ["Launch", 1, ["later"]],
      [null, 0, ["loose", "orphan"]],
    ]);
  });
});
