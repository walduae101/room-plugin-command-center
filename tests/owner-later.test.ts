import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { waitReason } from "../src/server/task-start";
import { boardSnapshotSchema } from "../src/shared/model";
import { answerNeedsWords, choiceNeedsWords, choiceStopsWork } from "../src/shared/owner-answer-intent";
import { ownerQueue } from "../src/shared/owner-queue";
import { plainTitle, taskName } from "../src/shared/ui-model";

const HOUR = 60 * 60_000;
const projectId = "proj_nova";

function newBoard() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: projectId, name: "Nova" }]);
  const task = (title: string) => db.createTask({ projectId, title, ownerKind: "agent" });
  const ask = (prompt: string, more: Partial<Parameters<typeof db.askDecision>[0]> = {}) =>
    db.askDecision({ projectId, taskId: null, prompt, choices: ["Yes", "No"], blocking: true, ...more });
  const lists = (now = Date.now()) => {
    const queue = ownerQueue(db.getSnapshot(), null, now);
    return { waiting: queue.waiting.map((i) => i.key), later: queue.later.map((i) => i.key) };
  };
  return { db, task, ask, lists };
}

describe("what the owner has put off is not waiting for him", () => {
  it("moves a matter to the other list until the time he has named, and back", () => {
    const { db, ask, lists } = newBoard();
    const [first, second] = [ask("Which colour?"), ask("Which name?")];
    const until = Date.now() + 3 * HOUR;
    db.postponeMatter(`decision_${first.id}`, until);
    expect(lists()).toEqual({ waiting: [`decision_${second.id}`], later: [`decision_${first.id}`] });
    expect(ownerQueue(db.getSnapshot()).later[0]?.until).toBe(until);
    expect(boardSnapshotSchema.safeParse(db.getSnapshot()).success).toBe(true);

    expect(lists(until + 1)).toEqual({ waiting: [`decision_${first.id}`, `decision_${second.id}`], later: [] });
    db.postponeMatter(`decision_${first.id}`, null);
    expect(lists().waiting).toHaveLength(2);
    expect(lists().later).toEqual([]);
  });

  it("forgets it with the matter, and keeps the last time he has named", () => {
    const { db, ask, lists } = newBoard();
    const card = ask("Which colour?");
    db.postponeMatter(`decision_${card.id}`, Date.now() + HOUR);
    db.postponeMatter(`decision_${card.id}`, Date.now() + 5 * HOUR);
    expect(db.listPostponed()).toHaveLength(1);
    db.answerDecision(card.id, "Yes", { selectedChoices: ["Yes"] });
    expect(lists()).toEqual({ waiting: [], later: [] });
  });

  it("never hides a matter for good", () => {
    const { db } = newBoard();
    db.postponeMatter("decision_x", Date.now() + 10_000 * 24 * HOUR);
    expect(db.listPostponed()[0]!.until).toBeLessThan(Date.now() + 91 * 24 * HOUR);
    db.postponeMatter("decision_y", Date.now() - 1);
    expect(db.listPostponed().map((m) => m.key)).toEqual(["decision_x"]);
  });

  it("keeps work that rests by his own answer out of the list", () => {
    const { db, task, lists } = newBoard();
    const held = task("Load test");
    db.updateTask(held.id, { stage: "blocked", blockedKind: "owner_hold", blockedReason: "Not this week" }, "owner");
    expect(lists()).toEqual({ waiting: [], later: [`blocked_${held.id}`] });
  });

  it("keeps work out of the list whose question he has answered", () => {
    const { db, task, ask, lists } = newBoard();
    const work = task("Load test");
    const card = ask("May we test the server tonight?");
    const wait = { ...waitReason("held", "أجّلها المدير حتى يجيب المالك", "Put off until the owner answers"), questionId: card.id };
    db.setTaskStartWait(work.id, wait);
    expect(lists()).toEqual({ waiting: [`decision_${card.id}`], later: [] });
    db.answerDecision(card.id, "No", { selectedChoices: ["No"] });
    expect(lists()).toEqual({ waiting: [], later: [`put_off_${work.id}`] });
    // With a time it starts by itself: nothing about it is his any more.
    db.setTaskStartWait(work.id, { ...wait, retryAt: Date.now() + HOUR });
    expect(lists()).toEqual({ waiting: [], later: [] });
  });
});

describe("what an answer needs and does stands on the card", () => {
  it("knows an answer that means nothing without his words", () => {
    for (const text of [
      "عندي إثبات وسأرفقه",
      "أسمح بالقياس في الموعد الذي أكتبه",
      "سأزوّدكم بنص معتمد منفصل",
      "المفتاح موجود في مسار آخر سأحدده",
      "بسقف تكلفة أُحدّده",
      "أعتمده بعد تعديلات أحدّدها",
      "واجهة من إصدار أقدم تحدّده بالاسم أو بلقطة",
      "أوفّر لكم تقريرًا حديثًا",
      "أحدّد الأرشيف الأصلي الذي تقرؤونه",
      "استخدام بياناتي أدناه لإكمال المسودة",
      "تحديد مكان آخر للملف",
      "ليس بعد: سأكتب ما ينقص",
      "شيء آخر",
      "I'll write the text myself",
      "Start at the time I give",
      "Not yet: I will write what is missing",
      "With changes that I name",
      "On the date you choose",
      "Use my text below",
      "Something else",
    ]) {
      expect(answerNeedsWords(text), text).toBe(true);
    }
    for (const text of [
      "نعم، انشروه",
      "أجّل القياس حتى أحدد موعدًا",
      "سأوصل Pixel 8 Pro وأفتح أطلس الآن",
      "أرسلوا التحديث للجميع",
      "سأختار الحسابين لاحقًا",
      "سأبلغكم عند توصيله",
      "يكفي دليل مستقل أقدّمه لاحقًا",
      "سأنشر السياسة وأرسل الطلب بنفسي",
      "انتظروا حتى أرسل الملف",
      "تحديد موعد الإطلاق بعد الاختبار",
      "Write the text in Arabic",
      "Keep it off until I say",
      "Wait until I send the file",
      "I'll choose later",
      "I'll send it myself on Sunday",
      "Take the one you pick",
      "The other one",
      "Another time",
    ]) {
      expect(answerNeedsWords(text), text).toBe(false);
    }
  });

  it("believes the marks of the server before the words", () => {
    const { db, ask } = newBoard();
    const marked = ask("Which text?", { choices: ["I'll write it", "Keep the old one"], choiceIntents: ["continue", "hold"] });
    expect(marked.stopsWork).toEqual(["Keep the old one"]);
    expect(marked.needsWords).toBeUndefined();
    expect(choiceNeedsWords(marked, "I'll write it")).toBe(true);
    expect(choiceStopsWork(marked, "Keep the old one", "question")).toBe(true);
    db.setNeedsWords(marked.id, ["Keep the old one"]);
    const read = db.getDecision(marked.id)!;
    expect(choiceNeedsWords(read, "I'll write it")).toBe(false);
    expect(choiceNeedsWords(read, "Keep the old one")).toBe(true);
    expect(boardSnapshotSchema.safeParse(db.getSnapshot()).success).toBe(true);
  });
});

describe("the owner reads names, not the numbers of the team", () => {
  it("shows the plain name of a task until its title changes", () => {
    const { db, task } = newBoard();
    const work = task("A3.1 · Keep an expired session from reviving a membership (6e2efdf4)");
    expect(taskName(work)).toBe("Keep an expired session from reviving a membership");
    db.setOwnerTitle(work.id, "Members whose time is over stay out");
    expect(taskName(db.getTask(work.id)!)).toBe("Members whose time is over stay out");
    db.updateTask(work.id, { priority: 1 }, "gm");
    expect(taskName(db.getTask(work.id)!)).toBe("Members whose time is over stay out");
    expect(boardSnapshotSchema.safeParse(db.getSnapshot()).success).toBe(true);
    db.updateTask(work.id, { title: "Show the map" }, "gm");
    expect(taskName(db.getTask(work.id)!)).toBe("Show the map");
  });

  it("takes the id of a version out, and leaves words and numbers alone", () => {
    expect(plainTitle("دمج 0efab7fe في الواجهة")).toBe("دمج في الواجهة");
    expect(plainTitle("Release 1926000 pictures of 2027-01-15")).toBe("Release 1926000 pictures of 2027-01-15");
    expect(plainTitle("deadbeef cafe")).toBe("deadbeef cafe");
    expect(plainTitle("0efab7fe")).toBe("0efab7fe");
  });
});
