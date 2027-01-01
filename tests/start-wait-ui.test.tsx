// @vitest-environment jsdom
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { toast } from "sonner";
import { TaskDetails } from "../src/app/TaskSheet";
import {
  applySnapshot,
  getUiState,
  resetUiStateForTest,
  setActiveTab,
  setSelectedProjectId,
} from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import type { OwnerAct } from "../src/server/held-actions";
import { heldKey } from "../src/shared/held-action";
import type { BoardSnapshot, TaskItem, TaskStartWait } from "../src/shared/ui-model";
import { RTL } from "./toast-fixture";

const PROJECT = "proj_help";
const FOREIGN_DIGIT = /(?![0-9])\p{Nd}/u;
let sqlite: Database.Database;
let db: ExecutiveCenterDb;

const behindHelpPage: TaskStartWait = {
  code: "waiting_tasks",
  ar: "بانتظار اكتمال «صفحة المساعدة»",
  en: 'Waiting for "Help page" to finish',
  taskIds: [],
  retryAt: null,
  asked: true,
};
const putOff = (retryAt: number): TaskStartWait => ({
  ...behindHelpPage,
  code: "held",
  ar: "أجّلها مدير المشروع: ينقص الشعار",
  en: "Put off by the project manager: the logo is missing",
  retryAt,
});

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));

/** The board with one task at `stage`; `wait` is why it has no agent. */
function board(locale: "ar" | "en", stage: TaskItem["stage"], wait: TaskStartWait | null = null) {
  const task =
    db.listProjectTasks(PROJECT)[0] ?? db.createTask({ projectId: PROJECT, title: "Site map", ownerKind: "agent" });
  db.updateTask(task.id, { stage }, "owner");
  db.setTaskStartWait(task.id, wait);
  const snapshot = { ...db.getSnapshot(), locale } as BoardSnapshot;
  return { snapshot, task: snapshot.tasks.find((t) => t.id === task.id)! };
}

const panel = (task: TaskItem, locale: "ar" | "en", rpc: Record<string, unknown> = {}) => {
  const view = renderSlot(
    { component: TaskDetails },
    { task, seat: null, subtasks: [], evidence: [], pipeline: null, locale },
    { pluginId: "executive-center", rpc: rpc as never },
  );
  fireEvent.click(view.getByRole("button", { name: locale === "ar" ? "التفاصيل التقنية" : "Technical details" }));
  return view;
};
async function plan(snapshot: BoardSnapshot, rpc: Record<string, unknown> = {}) {
  const app = await loadPluginApp(() => import("../app"));
  applySnapshot(snapshot, { source: "rpc" });
  setSelectedProjectId(PROJECT);
  setActiveTab("plan");
  const page = renderSlot(app.navPanels[0]!, { subPath: "" }, {
    rpc: {
      getBoardSnapshot: async () => ({ snapshot }),
      focusGmProject: async () => ({ snapshot }),
      ...rpc,
    } as never,
  });
  await settle();
  return page.getByRole("main");
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  db = new ExecutiveCenterDb(sqlite);
  db.syncProjects([{ id: PROJECT, name: "Atlas", kind: "standard" }]);
});
afterEach(() => {
  cleanup();
  resetUiStateForTest();
  keptState.clear();
  vi.restoreAllMocks();
  sqlite.close();
});

it("a queued task says why it has no agent yet: on its card and in its panel", async () => {
  const { snapshot, task } = board("ar", "backlog", behindHelpPage);
  expect((await plan(snapshot)).textContent).toContain(behindHelpPage.ar);
  cleanup();
  expect(panel(task, "en").container.textContent).toContain(behindHelpPage.en);
  cleanup();

  // An old reason is no longer shown once the agent is at work.
  expect(panel({ ...task, stage: "doing" }, "en").container.textContent).not.toContain(behindHelpPage.en);
});

it("a task that goes on at a certain time names it, with the day when that is not today", () => {
  vi.useFakeTimers({ now: new Date(2027, 0, 4, 9, 0), toFake: ["Date"] });
  try {
    const show = (retryAt: Date, locale: "ar" | "en") => {
      const { task } = board(locale, "backlog", putOff(retryAt.getTime()));
      const text = panel(task, locale).container.textContent!;
      cleanup();
      return text;
    };
    expect(show(new Date(2027, 0, 4, 14, 30), "en")).toContain("the logo is missing (goes on at 02:30 PM)");
    expect(show(new Date(2027, 0, 5, 14, 30), "en")).toContain("Tuesday, January 5");
    const arabic = show(new Date(2027, 0, 5, 14, 30), "ar");
    expect(arabic).toContain("ينقص الشعار (تُستأنف");
    expect(arabic).toContain("02:30");
    expect(arabic).not.toMatch(FOREIGN_DIGIT);
    // The moment has come: the reason stays until the queue has looked at the task again.
    expect(show(new Date(2027, 0, 4, 8, 59), "en")).not.toContain("goes on at");
  } finally {
    vi.useRealTimers();
  }
});

it("a click on start says whether the agent works or why the task waits", async () => {
  const success = vi.spyOn(toast, "success");
  const info = vi.spyOn(toast, "info");
  const blocked = board("ar", "blocked").snapshot;
  const queued = { dispatchTask: async () => ({ snapshot: board("ar", "backlog", behindHelpPage).snapshot }) };

  fireEvent.click(within(await plan(blocked, queued)).getByRole("button", { name: "جرّب مرة أخرى" }));
  await settle();
  cleanup();
  const { task } = board("ar", "blocked");
  fireEvent.click(panel(task, "ar", queued).getByRole("button", { name: "جرّب مرة أخرى" }));
  await settle();
  cleanup();

  expect(success).not.toHaveBeenCalled();
  expect(info.mock.calls.map(([, more]) => more?.description)).toEqual([behindHelpPage.ar, behindHelpPage.ar]);

  const started = { dispatchTask: async () => ({ snapshot: board("ar", "doing").snapshot }) };
  fireEvent.click(panel(board("ar", "blocked").task, "ar", started).getByRole("button", { name: "جرّب مرة أخرى" }));
  await settle();
  expect(success).toHaveBeenCalledExactlyOnceWith("بدأ العمل", RTL);
});

/** The server keeps what he presses for some seconds before it does anything. */
function holding() {
  const pressed: OwnerAct[] = [];
  const holdOwnerAction = async (press: Extract<OwnerAct, { id: string }>) => {
    pressed.push(press);
    const key = press.kind === "changes" ? heldKey.review(press.id) : heldKey.ownStep(press.id);
    const now = Date.now();
    db.holdAction({ key, kind: press.kind, projectId: PROJECT, label: "Site map", act: press, dueAt: now + 9_000, createdAt: now });
    return { outcome: "held", snapshot: { ...db.getSnapshot(), locale: "en" } };
  };
  return { pressed, rpc: { holdOwnerAction } };
}

it("a change request says why the task has to wait, and the board never shows it at work before it is", async () => {
  const toasts = [vi.spyOn(toast, "success"), vi.spyOn(toast, "info")];
  const shownStage = () => getUiState().snapshot.tasks[0]!.stage;
  const inReview = () => {
    const { id } = board("en", "backlog").task;
    db.addEvidence({ taskId: id, kind: "report", summary: "Finished." });
    const shown = board("en", "review");
    applySnapshot(shown.snapshot);
    return shown;
  };
  const expectOnlyPressed = ({ pressed }: ReturnType<typeof holding>, id: string) => {
    expect(pressed).toEqual([{ kind: "changes", id, feedback: "Add the search" }]);
    expect(shownStage()).toBe("review");
    for (const said of toasts) expect(said).not.toHaveBeenCalled();
    db.dropHeldAction(heldKey.review(id));
  };

  const { task } = inReview();
  const inPanel = holding();
  const view = panel(task, "en", inPanel.rpc);
  fireEvent.click(view.getByRole("button", { name: "Ask for changes" }));
  fireEvent.change(view.getByRole("textbox", { name: "What should change?" }), { target: { value: "Add the search" } });
  fireEvent.click(view.getByRole("button", { name: "Send to the team" }));
  await settle();
  expect(view.getByRole("button", { name: "Undo" })).toBeTruthy();
  expectOnlyPressed(inPanel, task.id);
  cleanup();

  // Then it goes back to the team, which has to wait.
  const back = board("en", "backlog", behindHelpPage);
  applySnapshot(back.snapshot);
  expect(panel(back.task, "en").container.textContent).toContain(behindHelpPage.en);
});

it("handing a task to an agent does not claim that the agent has started", async () => {
  const toasts = [vi.spyOn(toast, "success"), vi.spyOn(toast, "info")];
  const { snapshot, task } = board("en", "review");
  const his = { ...task, ownerKind: "human" as const };
  applySnapshot({ ...snapshot, tasks: [his] });
  const { pressed, rpc } = holding();
  const view = panel(his, "en", rpc);
  fireEvent.click(view.getByRole("button", { name: "More options" }));
  fireEvent.click(view.getByRole("button", { name: "Give it to the team" }));
  await settle();
  expect(pressed).toEqual([{ kind: "hand_over", id: task.id }]);
  expect(view.getByRole("region", { name: "Your decision on this work" }).textContent).toContain("Given to the team: Site map");
  for (const said of toasts) expect(said).not.toHaveBeenCalled();
});

it("a start that fails is told in plain words, without the technical text", async () => {
  const error = vi.spyOn(toast, "error");
  const refused = { dispatchTask: async () => Promise.reject(new Error("SqliteError: disk I/O error at prepare")) };
  const card = await plan(board("ar", "blocked").snapshot, refused);
  fireEvent.click(within(card).getByRole("button", { name: "جرّب مرة أخرى" }));
  await settle();
  expect(error).toHaveBeenCalledExactlyOnceWith("تعذّر تشغيل المهمة. حاول مرة أخرى.", RTL);
});
