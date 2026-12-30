// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { UsageAndQuality } from "../src/app/UsageAndQuality";
import { ExecutiveCenterDb } from "../src/server/db";
import type { BoardLocale } from "../src/shared/ui-model";

let sqlite: Database.Database;
let db: ExecutiveCenterDb;

beforeEach(() => {
  sqlite = new Database(":memory:");
  db = new ExecutiveCenterDb(sqlite);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
  sqlite.close();
});

/** The part of the settings that tells what the team used up and what did not arrive. */
function open(locale: BoardLocale, rpc: Record<string, (input: never) => unknown> = {}) {
  applySnapshot(db.getSnapshot());
  const view = renderSlot({ component: UsageAndQuality }, { locale }, { pluginId: "executive-center", rpc: rpc as never });
  return {
    ...view,
    text: () => view.container.textContent ?? "",
    press: async (name: string) => {
      await act(async () => void fireEvent.click(view.getByRole("button", { name })));
    },
  };
}

function finished(title: string, status: "waiting" | "failed" = "waiting") {
  const task = db.createTask({ projectId: "proj_n", title });
  db.updateTask(task.id, { stage: "done" }, "owner");
  const { id } = db.enqueueMergeItem({ projectId: "proj_n", taskId: task.id, environmentId: `env_${task.id}`, branchName: `feat/${task.id}` });
  db.updateMergeItem(id, { status });
  return { task, id };
}

it("lists finished work that did not reach the project, with its reason in plain words", () => {
  db.syncProjects([{ id: "proj_n", name: "Notes", kind: "standard" }]);
  finished("شاشة الدخول");
  const again = finished("تقرير المبيعات", "failed");
  // This one went back to work, so there is nothing for the owner to do.
  db.updateTask(again.task.id, { stage: "doing" }, "owner");

  const page = open("ar");
  const list = within(page.getByRole("heading", { name: "أُنجز ولم يدخل المشروع بعد" }).parentElement!);
  const rows = list.getAllByRole("listitem");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toContain("شاشة الدخول");
  expect(rows[0]!.textContent).toContain("شيء يمنع دخوله المشروع");
  expect(page.text()).not.toMatch(/waiting|تقرير المبيعات/);
});

it("breaks the long name of a file instead of running out of a phone's screen", () => {
  const css = readFileSync(path.resolve(__dirname, "../app.css"), "utf-8");
  const rule = css.split("\n.cc-answer-title {")[1]?.split("}")[0];
  expect(rule).toContain("overflow-wrap: anywhere");
});

it("shows after another try what really happens with the work, and takes it off the list when he asks for that", async () => {
  db.syncProjects([{ id: "proj_n", name: "Notes", kind: "standard" }]);
  const [login, report] = [finished("Login page"), finished("Sales report")];
  const asked: unknown[] = [];
  const page = open("en", {
    retryMergeQueueItem: async (input: { id: string }) => {
      asked.push(["again", input]);
      // It was merged after this board was drawn.
      db.updateMergeItem(input.id, { status: "merged" });
      return { snapshot: db.getSnapshot() };
    },
    dismissMergeQueueItem: async (input: { id: string }) => {
      asked.push(["off", input]);
      db.updateTask(report.task.id, { mergeStatus: "none" }, "owner");
      return { snapshot: db.getSnapshot() };
    },
  });

  await page.press("Try again: Login page");
  expect(page.text()).not.toContain("Login page");
  expect(page.text()).toContain("Sales report");
  await page.press("Take it off this list: Sales report");
  expect(asked).toEqual([
    ["again", { id: login.id }],
    ["off", { id: report.id }],
  ]);
  expect(page.queryByRole("heading", { name: "Finished, but not in the project yet" })).toBeNull();
});

it("says beside the list when another try did not go through, and leaves the work there", async () => {
  db.syncProjects([{ id: "proj_n", name: "Notes", kind: "standard" }]);
  finished("Login page");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const page = open("en", {
    retryMergeQueueItem: async () => {
      throw new Error("database is locked");
    },
  });
  await page.press("Try again: Login page");
  expect(page.getByRole("alert").textContent).toBeTruthy();
  expect(page.getByRole("button", { name: "Try again: Login page" }).hasAttribute("disabled")).toBe(false);
});

it("shows how much old work a project does not have, and sends the list to its manager", async () => {
  db.syncProjects([
    { id: "proj_n", name: "Notes", kind: "standard" },
    { id: "proj_s", name: "Shop", kind: "standard" },
    { id: "proj_t", name: "Tidy", kind: "standard" },
  ]);
  db.saveLeftOverWork("proj_n", "{}", 35);
  db.saveLeftOverWork("proj_s", "{}", 1);
  const asked: unknown[] = [];
  let answer: () => unknown = () => ({ sent: 35, snapshot: db.getSnapshot() });
  const sendLeftOverWork = async (input: unknown) => (asked.push(input), answer());
  const page = open("en", { sendLeftOverWork });
  const rows = () =>
    within(page.getByRole("heading", { name: "Old work that never went into its project" }).parentElement!)
      .getAllByRole("listitem")
      .map((row) => row.textContent);
  expect(rows()).toEqual(["Notes35 tasksRemind the manager", "Shop1 taskRemind the manager"]);

  const [notes, shop] = page.getAllByRole("button", { name: /^Send the list to the manager of/ });
  await act(async () => void fireEvent.click(notes!));
  expect(asked).toEqual([{ projectId: "proj_n" }]);
  expect(rows()[0]).toContain("The manager has the list.");

  // A slow answer is no failure: the list may have arrived.
  answer = () => {
    throw new Error("timeout");
  };
  await act(async () => void fireEvent.click(shop!));
  expect(rows()[1]).toContain("No answer came. If the list arrived, it is in the chat of the manager.");
  page.unmount();

  expect(open("ar").text()).toContain("Notes35 عملاًذكّر المدير");
});
