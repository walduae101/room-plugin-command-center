import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { waitReason } from "../src/server/task-start";
import { needsOwnersWord, restsForOwner, tasksBehind } from "../src/shared/owner-waits";

const MIN = 60_000;

/** A project like the one that stood still for half a day: one unanswered request, everything behind it. */
function stoppedProject() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p1", name: "Games" }]);
  const create = (title: string) => db.createTask({ projectId: "p1", title, ownerKind: "agent" });
  const [asks, small, fix, ship, android, help] = [
    "Try the game window", "Sign in to the store", "Fix the back button", "Ship it", "Android build", "Help page",
  ].map(create) as ReturnType<typeof create>[];
  db.updateTask(asks!.id, { stage: "doing", activeThreadId: "thr_asks" }, "owner");
  db.updateTask(small!.id, { stage: "doing", activeThreadId: "thr_small" }, "owner");
  db.setTaskStartWait(fix!.id, waitReason("path_busy", "ينتظر", "waits", { taskIds: [asks!.id] }));
  db.setTaskStartWait(ship!.id, waitReason("waiting_tasks", "ينتظر", "waits", { taskIds: [fix!.id] }));
  db.setTaskStartWait(
    android!.id,
    waitReason("held", "أجّلها مدير المشروع: بانتظار الواجهة", "Put off by the project manager: waits for the design"),
  );
  const ask = (taskId: string, summary: string, instructionsAr: string) =>
    db.createTakeoverSession({ projectId: "p1", taskId, threadId: `thr_${summary}`, kind: "manual_override", summary, instructionsAr, instructionsEn: instructionsAr });
  ask(small!.id, "session_expired=true", "سجّل دخولك إلى المتجر\nثم اضغط «أنهيت».");
  ask(asks!.id, "approval_pending allowedInThisThread=false", "اسمح للوكيل برؤية نافذة اللعبة\nثم اضغط «أنهيت».");
  return { db, ids: { asks: asks!.id, small: small!.id, fix: fix!.id, ship: ship!.id, android: android!.id, help: help!.id } };
}

describe("work that waits for the owner", () => {
  it("counts everything behind a request, also through other tasks, and survives a circle", () => {
    const { db, ids } = stoppedProject();
    const { tasks } = db.getSnapshot();
    expect(tasksBehind(tasks, ids.asks)).toEqual(new Set([ids.fix, ids.ship]));
    expect(tasksBehind(tasks, ids.help).size).toBe(0);
    const circle = tasks.map((t) => (t.id === ids.fix ? { ...t, dependsOn: [ids.ship] } : t));
    expect(tasksBehind(circle, ids.fix)).toEqual(new Set([ids.ship]));
  });

  it("knows the ways managers write that only the owner can let the work go on", () => {
    for (const reason of [
      "أبقِ المهمة محجوبة حتى يرفع المالك التعليق",
      "بانتظار قرار استئناف مخوّل يحدد نطاق المهمة",
      "يلزم نافذة صيانة مأذونة قبل الحمل",
      "لا تشغيل بلا إذنٍ جديد",
      "Waits for the owner to choose",
      "Needs explicit permission for the device",
    ]) expect(needsOwnersWord(reason), reason).toBe(true);
    for (const reason of ["بانتظار الواجهة", "The help page names the columns", "Waits for the owned module", "ينتظر البناء المخوّل"]) {
      expect(needsOwnersWord(reason), reason).toBe(false);
    }
  });

  it("an agent rests ten minutes after its last sign, never while the owner is at it", () => {
    const at = 1_000 * MIN;
    const waiting = { status: "waiting_human", updatedAt: at } as const;
    expect(restsForOwner(waiting, null, at + 9 * MIN)).toBe(false);
    expect(restsForOwner(waiting, null, at + 10 * MIN)).toBe(true);
    expect(restsForOwner(waiting, at + 5 * MIN, at + 10 * MIN)).toBe(false);
    expect(restsForOwner({ ...waiting, status: "human_active" }, null, at + 60 * MIN)).toBe(false);
  });
});
