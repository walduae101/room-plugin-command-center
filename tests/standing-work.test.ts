// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { dayMessage, sendDayMessage } from "../src/server/day-message";
import { settleStandingWork } from "../src/server/standing-work";
import { startDesignBoard } from "./design-fixture";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.useRealTimers();
});
const plain = (text: string) => text.replace(/[\u2066-\u2069]/g, "");

/** A project with stages, in which one piece of work was put off again and again while two others wait for it. */
async function standing() {
  const b = await startDesignBoard(cleanups);
  const sqlite = b.bb.storage.database() as unknown as { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
  // Only the three below are left to do.
  for (const id of [b.screen, b.other]) b.db.updateTask(id, { stage: "done" }, "owner");
  const [first, last] = ["Build", "Release"].map((title, orderIndex) => b.db.upsertMilestone({ projectId: "proj_alpha", title, orderIndex }));
  const root = b.db.createTask({ projectId: "proj_alpha", title: "Prove the update on a phone" });
  const check = b.db.createTask({ projectId: "proj_alpha", title: "Check the release", milestoneId: last!.id, dependsOn: [root.id] });
  const release = b.db.createTask({ projectId: "proj_alpha", title: "Release it", milestoneId: last!.id, dependsOn: [check.id] });
  const putOff = () =>
    b.db.setTaskStartWait(root.id, { code: "held", ar: "ينتظر هاتفاً", en: "Waits for a phone", taskIds: [], retryAt: Date.now() + 2 * HOUR, asked: true });
  putOff();
  const age = (ms: number, id = root.id) => sqlite.prepare("UPDATE tasks SET created_at = ?, last_heartbeat_at = NULL WHERE id = ?").run(Date.now() - ms, id);
  age(3 * DAY);
  const orders = () => b.sent.filter((m) => m.text.includes("[WHAT HOLDS UP THE FINISH]"));
  const settle = (after = 0) => {
    vi.setSystemTime(Date.now() + after);
    putOff();
    return settleStandingWork(b.bb, b.db, "proj_alpha", Date.now());
  };
  return { ...b, root, check, release, stages: [first!, last!], age, orders, settle };
}

describe("work that holds up the finish for more than a day", () => {
  it("is ordered to be settled, with what waits for it and the ways out, once a day", async () => {
    const s = await standing();
    expect(await s.settle()).toBe(true);
    const [order] = s.orders();
    expect(order!.threadId).toBe(s.db.getProject("proj_alpha")!.gmThreadId);
    expect(order!.text).toContain(`[${s.root.id}] Prove the update on a phone has been open for 72 hours`);
    expect(order!.text).toContain("Waits for a phone");
    for (const { id } of [s.check, s.release]) expect(order!.text).toContain(`- [${id}]`);
    for (const way of ["Free the work behind it", "Split it", "Prove it in another way", "Never drop a check", "hq_ask_owner_decision"]) expect(order!.text).toContain(way);
    // It has no stage yet, and he reads the progress by them.
    expect(order!.text).toContain(`Stages: [${s.stages[0]!.id}] Build; [${s.stages[1]!.id}] Release`);
    expect(await s.settle(HOUR)).toBe(false);
    expect(await s.settle(24 * HOUR)).toBe(true);
    expect(s.orders()).toHaveLength(2);
  });

  it("is not brought up again once nothing waits for it any more", async () => {
    const s = await standing();
    expect(await s.settle()).toBe(true);
    s.db.setTaskDependencies(s.check.id, []);
    for (const { id } of [s.check, s.release]) s.db.updateTask(id, { stage: "done" }, "owner");
    expect(await s.settle(25 * HOUR)).toBe(false);
    expect(s.orders()).toHaveLength(1);
  });

  it("reaches the manager from the look of every minute", async () => {
    const s = await standing();
    await s.later(60_000);
    expect(s.orders()).toHaveLength(1);
  });

  it("is left alone while it is young, in a project that rests or is led by the owner, and when it is up to the owner", async () => {
    const s = await standing();
    s.age(20 * HOUR);
    expect(await s.settle()).toBe(false);
    s.age(3 * DAY);
    s.db.updateProjectProfile({ projectId: "proj_alpha", autonomyMode: "supervised" });
    expect(await s.settle(HOUR)).toBe(false);
    s.db.updateProjectProfile({ projectId: "proj_alpha", autonomyMode: "full_autonomous", pausedByOwner: true });
    expect(await s.settle(HOUR)).toBe(false);
    s.db.updateProjectProfile({ projectId: "proj_alpha", pausedByOwner: false });
    s.db.askDecision({ projectId: "proj_alpha", taskId: s.root.id, prompt: "Which phone?", choices: ["This one", "That one"], blocking: true });
    expect(await s.settle(HOUR)).toBe(false);
    expect(s.orders()).toEqual([]);
  });
});

describe("a task and its stage", () => {
  it("are joined by the manager, also while the task waits for the owner; a stage of nobody is refused", async () => {
    const s = await standing();
    s.db.askDecision({ projectId: "proj_alpha", taskId: s.root.id, prompt: "Which phone?", choices: ["This one", "That one"], blocking: true });
    const put = (milestoneId: string) => s.managerTool("hq_replan_project_scope", { reason: "Its stage", updateTasks: [{ taskId: s.root.id, milestoneId }] });
    expect(await put("ms_wrong")).toMatchObject({ rejectedIds: [{ id: s.root.id, reason: expect.stringContaining("no stage ms_wrong") }] });
    expect(s.db.getTask(s.root.id)!.milestoneId).toBeNull();
    expect(await put(s.stages[1]!.id)).toMatchObject({ updatedTaskIds: [s.root.id], rejectedIds: [] });
    expect(s.db.getTask(s.root.id)).toMatchObject({ milestoneId: s.stages[1]!.id, title: "Prove the update on a phone", dependsOn: [] });
  });

  it("are asked for when a new task has none, and not when it has one", async () => {
    const s = await standing();
    const bare = await s.managerTool("hq_create_task", { title: "Paint the icon" });
    expect(bare.stageNote).toContain(`[${s.stages[1]!.id}] Release`);
    const whole = await s.managerTool("hq_create_task", { title: "Write the store text", milestoneId: s.stages[1]!.id });
    expect(whole.stageNote).toBeUndefined();
    const added = await s.managerTool("hq_replan_project_scope", { reason: "More", addTasks: [{ title: "Record the film" }] });
    expect(added.stageNote).toContain(added.addedTaskIds[0]);
  });
});

describe("the message of the day", () => {
  const at = (day: number, hour: number, minute = 0) => vi.setSystemTime(new Date(2026, 11, day, hour, minute));

  it("says in three lines what was finished, what is late and what needs him", async () => {
    const s = await standing();
    s.db.setLocale("ar");
    expect(plain(dayMessage(s.db)!.text).split("\n")).toEqual([
      "أُنجز: عملان (Alpha).",
      "تأخر في Alpha: Prove the update on a phone، واقف منذ 3 أيام، وينتظره عملان.",
      "يحتاجك: لا شيء.",
    ]);
    s.db.setLocale("en");
    s.db.askDecision({ projectId: "proj_beta", prompt: "Which name?", choices: ["Ada", "Bea"], blocking: true });
    expect(plain(dayMessage(s.db)!.text)).toMatch(/^Finished: 2 tasks \(Alpha\)\.\nLate in Alpha: .*\nNeeds you: 1 matter\.$/);
  });

  it("keeps each line short enough for a phone, and holds no codes and only Western digits", async () => {
    const s = await standing();
    s.db.setLocale("ar");
    s.db.updateTask(s.root.id, { title: `T11.1 · ${"إثبات التحديث على هاتف حقيقي مع حفظ البيانات القديمة ".repeat(3)}` }, "gm");
    const { title, text } = dayMessage(s.db)!;
    for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(90);
    expect(text).not.toMatch(/T11|[٠-٩۰-۹]/);
    expect(`${title}\n${text}`.length).toBeLessThan(260);
  });

  it("comes once a day when the quiet hours are over, on the phone and on the board", async () => {
    const s = await standing();
    at(31, 6, 59);
    s.age(3 * DAY);
    s.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 });
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
    s.pushed.length = 0;
    at(31, 7);
    await s.later(0);
    await vi.waitFor(() => expect(s.pushed).toHaveLength(1));
    expect(s.pushed[0]!.title).toBe("Your team's day in 3 lines");
    expect(s.pushed[0]!.text.split("\n")).toHaveLength(3);
    expect(s.alerts.filter((a) => a.opens === "home")).toHaveLength(1);
    await s.later(HOUR);
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
    expect(s.pushed).toHaveLength(1);
  });

  it("stands for the matters that waited in the quiet hours: one message, not two", async () => {
    const s = await standing();
    s.db.setPhonePushSettings({ enabled: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 });
    at(31, 3);
    s.age(3 * DAY);
    const { sendPhonePushAlert } = await import("../src/server/phone-push");
    const { id } = s.db.askDecision({ projectId: "proj_beta", prompt: "Which name?", choices: ["Ada", "Bea"], blocking: true });
    s.pushed.length = 0;
    expect(await sendPhonePushAlert(s.bb, s.db, { category: "escalation", about: { kind: "decision", id }, threadId: null, title: "Which name?", text: "" })).toMatchObject({ sent: false });
    at(31, 7);
    await s.later(0);
    await vi.waitFor(() => expect(s.pushed).toHaveLength(1));
    expect(s.pushed[0]!.text).toMatch(/Needs you: 1 matter\.$/);
  });

  it("does not come in the evening, during a night or after its report, when he has switched it off, or with nothing to say", async () => {
    const s = await standing();
    at(31, 20);
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
    at(31, 10);
    s.db.setPhonePushSettings({ onMorningHandover: false });
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
    s.db.setPhonePushSettings({ onMorningHandover: true });
    // It was decided for this day.
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
    vi.setSystemTime(new Date(2027, 0, 1, 10));
    for (const { id } of [s.root, s.check, s.release]) s.db.updateTask(id, { stage: "done" }, "owner");
    vi.setSystemTime(new Date(2027, 0, 5, 10));
    expect(dayMessage(s.db)).toBeNull();
    expect(sendDayMessage(s.bb, s.db)).toBe(false);
  });
});
