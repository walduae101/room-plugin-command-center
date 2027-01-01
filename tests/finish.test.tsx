// @vitest-environment jsdom
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { applySnapshot, resetUiStateForTest, setActiveTab, setSelectedProjectId } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { delayText, projectStages, stagesInShort, stagesInWords, stagesPct, whatDelays } from "../src/shared/finish";
import type { BoardSnapshot, MilestoneItem, TaskItem } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeTask } from "./shell-fixture";

vi.setConfig({ testTimeout: 90_000 });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 11, 31, 9).getTime();
const NOBODY: ReadonlySet<string> = new Set();
const plain = (text: string | null | undefined) => (text ?? "").replace(/[\u2066-\u2069]/g, "");

const notes = makeProject("p", "Notes", { ultimateGoal: "An app in the stores", gmThreadId: "thr_gm_p" });
const stage = (n: number, title: string, status: MilestoneItem["status"] = "planned"): MilestoneItem => ({
  id: `A${n}`, projectId: "p", title, description: "", orderIndex: n, targetDate: null, status, createdAt: n, updatedAt: n,
});
const task = (id: string, patch: Partial<TaskItem> = {}) =>
  makeTask(id, "p", `Work ${id}`, { stage: "backlog", createdAt: NOW - 4 * DAY, updatedAt: NOW, ...patch });
const inStage = (milestoneId: string, stage: TaskItem["stage"], n: number) =>
  Array.from({ length: n }, (_, i) => task(`${milestoneId}_${stage}_${i}`, { milestoneId, stage }));

/** A real board: 134 of 137 tasks, which the page showed as 98%. */
const STAGES = [stage(1, "الأساس", "done"), stage(2, "التصميم", "done"), stage(3, "A3 · النشر", "active"), stage(4, "نسخة iPhone")];
const root = task("root", { ownerTitle: "إثبات النسخة على الجهاز", lastHeartbeatAt: NOW - 14 * HOUR, startWait: { code: "held", ar: "", en: "Waits for a device", taskIds: [], retryAt: NOW + HOUR, asked: true } });
const TASKS = [
  ...inStage("A1", "done", 1), ...inStage("A2", "done", 4), ...inStage("A3", "done", 35), ...inStage("A4", "done", 6),
  ...Array.from({ length: 88 }, (_, i) => task(`loose_${i}`, { stage: "done" })),
  root,
  task("check", { milestoneId: "A4", dependsOn: ["root"] }),
  task("publish", { milestoneId: "A3", dependsOn: ["check"] }),
];
const board = (tasks: TaskItem[], milestones = STAGES) => ({ tasks, milestones });

describe("how far a project is", () => {
  it("is told by its stages: 134 of 137 tasks are not the end while two of four stages are still to come", () => {
    const stages = projectStages(board(TASKS), "p")!;
    expect(stages).toMatchObject({ total: 4, done: 2, place: 3, now: { id: "A3" } });
    expect(stages.loose.map((t) => t.id)).toEqual(["root"]);
    expect(stagesPct(stages)).toBe(50);
    expect(plain(stagesInWords(stages, true))).toBe("المرحلة 3 من 4: النشر");
    expect(plain(stagesInWords(stages, false))).toBe("Stage 3 of 4: النشر");
  });

  it("counts the finished stages where later ones are finished before earlier ones, and names the one that moves", () => {
    const milestones = Array.from({ length: 14 }, (_, i) => stage(i + 1, `Stage ${i + 1}`, "done"));
    // Marked as done, and work of it is open again: it is not finished.
    const tasks = [task("a", { milestoneId: "A3" }), task("b", { milestoneId: "A8", stage: "doing" }), task("c", { milestoneId: "A2", stage: "done" })];
    const stages = projectStages(board(tasks, milestones), "p")!;
    expect(stages).toMatchObject({ total: 14, done: 12, place: null, now: { id: "A8" } });
    expect(plain(stagesInWords(stages, true))).toBe("اكتملت 12 مرحلة من 14. الآن: Stage 8");
    expect(stagesInShort({ ...stages, done: 8 }, true)).toBe("اكتملت 8 مراحل من 14");
    expect(stagesInShort({ ...stages, done: 1 }, true)).toBe("اكتملت مرحلة واحدة من 14");
    expect(stagesInShort({ ...stages, done: 2 }, true)).toBe("اكتملت مرحلتان من 14");
    expect(stagesInShort(stages, false)).toBe("12 of 14 stages finished");
  });

  it("never says all while work without a stage is open", () => {
    const milestones = [stage(1, "One", "done"), stage(2, "Two", "done")];
    const open = projectStages(board([task("late")], milestones), "p")!;
    expect(stagesPct(open)).toBe(99);
    expect(stagesInShort(open, true)).toBe("بقي عمل واحد");
    expect(stagesInWords(open, true)).toBe("اكتملت كل المراحل، وبقي عمل واحد");
    const all = projectStages(board([task("late", { stage: "done" })], milestones), "p")!;
    expect([stagesPct(all), stagesInWords(all, true), stagesInShort(all, true)]).toEqual([100, "اكتملت كل المراحل", "اكتملت كل المراحل"]);
  });

  it("stays a count of the work in a plan with no stages, or only one", () => {
    expect(projectStages(board(TASKS, []), "p")).toBeNull();
    expect(projectStages(board(TASKS, STAGES.slice(0, 1)), "p")).toBeNull();
    expect(projectStages(board(TASKS), "other")).toBeNull();
  });
});

describe("what holds up the finish", () => {
  const delays = (tasks: TaskItem[], his = NOBODY, project = notes) => whatDelays({ tasks }, project, his, NOW);

  it("is the work that everything else waits for, directly or behind other work", () => {
    const delay = delays(TASKS)!;
    expect(delay.task.id).toBe("root");
    expect(delay.waiting.map((t) => t.id).sort()).toEqual(["check", "publish"]);
    expect(plain(delayText(delay, NOW, true))).toBe("إثبات النسخة على الجهاز، واقف منذ 14 ساعة، وينتظره عملان");
    expect(plain(delayText(delay, NOW, false))).toBe("إثبات النسخة على الجهاز, not moving for 14 hours, and 2 tasks wait for it");
  });

  it("can be work that a team is on, once others have waited for it for more than a day", () => {
    const long = task("long", { stage: "doing" });
    const after = task("after", { dependsOn: ["long"] });
    expect(plain(delayText(delays([long, after])!, NOW, true))).toBe("Work long، يعمل عليه الفريق منذ 4 أيام، وينتظره عمل واحد");
    // Nothing waits for it: it is only at work.
    expect(delays([long])).toBeNull();
    expect(delays([{ ...long, createdAt: NOW - 23 * HOUR }, after])).toBeNull();
  });

  it("counts from the end of what it had to wait for itself, and only when nobody was on it for hours", () => {
    const before = task("before", { stage: "done", finishedAt: NOW - 5 * HOUR });
    const next = task("next", { dependsOn: ["before"] });
    expect(delays([before, next])).toBeNull();
    expect(delays([{ ...before, finishedAt: NOW - 7 * HOUR }, next])).toMatchObject({ since: NOW - 7 * HOUR });
    expect(delays([{ ...before, finishedAt: NOW - 2 * DAY }, { ...next, lastHeartbeatAt: NOW - HOUR }])).toBeNull();
    // The manager is told later than the owner reads it.
    expect(whatDelays({ tasks: [{ ...before, finishedAt: NOW - 7 * HOUR }, next] }, notes, NOBODY, NOW, DAY)).toBeNull();
    expect(delays([{ ...before, finishedAt: NOW - 2 * DAY }, task("next", { dependsOn: ["before"] })])).toMatchObject({ since: NOW - 2 * DAY, stands: true });
  });

  it("is never what is up to him, nor anything in a project that rests", () => {
    expect(delays(TASKS, new Set(["root"]))).toBeNull();
    expect(delays([task("mine", { ownerKind: "human" })])).toBeNull();
    for (const code of ["owner_start", "owner_session", "paused"] as const) {
      expect(delays([{ ...root, startWait: { ...root.startWait!, code } }])).toBeNull();
    }
    expect(delays([{ ...root, startWait: { ...root.startWait!, retryAt: null, questionId: "d1" } }])).toBeNull();
    expect(delays(TASKS, NOBODY, { ...notes, pausedByOwner: true })).toBeNull();
    expect(delays(TASKS, NOBODY, { ...notes, status: "completed" })).toBeNull();
  });

  it("does not hang on two tasks that wait for each other", () => {
    const loop = [task("x", { dependsOn: ["y", "root"] }), task("y", { dependsOn: ["x"] })];
    expect(delays([root, ...loop])!.waiting.map((t) => t.id).sort()).toEqual(["x", "y"]);
  });
});

describe("the page", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetUiStateForTest();
    keptState.clear();
  });
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  async function open(tab: "plan" | "focus", more: Partial<BoardSnapshot> = {}) {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
    const board = boardFeed({ projects: [notes], gmThreadId: "thr_gm", locale: "ar", tasks: TASKS, milestones: STAGES, ...more })();
    const app = await loadPluginApp(() => import("../app"));
    applySnapshot(board, { source: "rpc" });
    setSelectedProjectId(tab === "plan" ? "p" : null);
    setActiveTab(tab);
    const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      pluginId: "executive-center",
      sdk: { threads: { events: { list: async () => [] } } } as never,
      sidebarThreads: { threads: [] } as never,
      rpc: {
        getBoardSnapshot: () => ({ snapshot: board }),
        getLiveDeskSnapshot: () => ({ activeSwarms: [], providerHealth: [], latestBrief: null, lastWatchdogRunAt: null }),
        getSitesHostingStatus: () => ({ installed: false, enabled: false, status: "disabled" }),
        focusGmProject: () => ({ ok: true }),
      } as never,
    });
    await settle();
    return plain(view.getByRole("main").textContent);
  }

  it("of a project says the stage, the work, and what holds up the finish, without a share of the tasks", async () => {
    const text = await open("plan");
    expect(text).toContain("المرحلة 3 من 4: النشر");
    expect(text).toContain("أُنجز 134 من 137 عملاً");
    expect(text).toContain("ما يؤخر النهاية: إثبات النسخة على الجهاز، واقف منذ 14 ساعة، وينتظره عملان.");
    expect(text).not.toMatch(/9[0-9]%/);
    expect(text).not.toMatch(/[٠-٩۰-۹]/);
  });

  it("with all projects says the stage in its row", async () => {
    const text = await open("focus");
    expect(text).toContain("المرحلة 3 من 4");
    expect(text).not.toContain("98%");
  });

  it("keeps the share and the count where the plan has no stages", async () => {
    const text = await open("focus", { milestones: [] });
    expect(text).toContain("98%");
    expect(text).toContain("134 من 137 عملاً");
  });
});
