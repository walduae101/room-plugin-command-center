// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import appModule from "../app";
import { TaskDetails } from "../src/app/TaskSheet";
import { UsageAndQuality } from "../src/app/UsageAndQuality";
import {
  applySnapshot,
  getUiState,
  resetUiStateForTest,
  subscribeUiState,
} from "../src/app/store";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildLiveSnapshot, readBoardChanges } from "../src/server/live-board";
import { clearPublishSnapshotThrottle, publishSnapshot } from "../src/server/orchestrator";
import type { BoardSnapshot } from "../src/shared/ui-model";
import { boardFeed, makeProject, makeTask } from "./shell-fixture";

beforeEach(() => resetUiStateForTest());
afterEach(() => {
  cleanup();
  clearPublishSnapshotThrottle();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const meridian = makeProject("p_maj", "Meridian");

describe("an answer that arrives late", () => {
  it.each(["rpc", "realtime", "hydrate"] as const)(
    "never puts an older board over a newer one (%s)",
    (source) => {
      const next = boardFeed({ projects: [meridian] });
      const older = next({ tasks: [makeTask("t1", "p_maj", "Old title")] });
      const newer = next({ tasks: [makeTask("t1", "p_maj", "New title")] });
      applySnapshot(newer, { source });
      applySnapshot(older, { source });
      expect(getUiState().snapshot.tasks.map((t) => t.title)).toEqual(["New title"]);
      expect(getUiState().snapshot.updatedAt).toBe(newer.updatedAt);
    },
  );
});

/** The real board of a server and one window with the bridge, which gets the notices. */
async function openWindow() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const raw = new Database(":memory:");
  const db = new ExecutiveCenterDb(raw);
  db.syncProjects([{ id: "p_maj", name: "Meridian", kind: "standard" }]);
  const first = db.createTask({ projectId: "p_maj", title: "First", ownerKind: "agent" });
  const second = db.createTask({ projectId: "p_maj", title: "Second", ownerKind: "agent" });
  let hold: Promise<void> | null = null;
  const app = await loadPluginApp(async () => ({ default: appModule }));
  const view = renderSlot({ component: app.appOverlays[0]!.component }, {}, {
    pluginId: "executive-center",
    rpc: {
      getSelfUpdateStatus: () => null,
      getBoardSnapshot: () => ({ snapshot: overTheWire(buildLiveSnapshot(db, { lite: false })) }),
      getBoardChanges: async ({ since }: { since: string }) => {
        const changes = overTheWire(readBoardChanges(db, since));
        await hold;
        return changes;
      },
    } as never,
  });
  const notices: unknown[] = [];
  const room = { realtime: { publish: (_channel: string, payload: unknown) => notices.push(payload) } };
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  /** Notices reach the window in the order in which the server sent them. */
  const deliver = () =>
    act(async () => {
      for (const notice of notices.splice(0)) await view.behavior.emitRealtime("state-changed", notice as never);
    });
  const asked = (method: string) => view.inspection.rpcCalls.filter((c) => c.method === method).length;
  await pass(0);
  return {
    db, first, second, pass, deliver, asked, notices,
    publish: () => publishSnapshot(room as never, db),
    holdAnswers: () => {
      let release = () => undefined as void;
      hold = new Promise((resolve) => (release = resolve));
      return () => {
        hold = null;
        release();
      };
    },
  };
}

function overTheWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const titles = () => getUiState().snapshot.tasks.map((t) => t.title).sort();

describe("a window follows the server", () => {
  it("draws the first board once", async () => {
    let drawn = 0;
    const stop = subscribeUiState(() => (drawn += 1));
    await openWindow();
    stop();
    expect(titles()).toEqual(["First", "Second"]);
    expect(drawn).toBe(1);
  });

  it("asks once for a burst of changes, gets only the changed rows and keeps the others", async () => {
    const { db, first, second, publish, deliver, pass, asked } = await openWindow();
    const untouched = getUiState().snapshot.tasks.find((t) => t.id === second.id);
    for (let i = 0; i < 10; i += 1) {
      db.updateTask(first.id, { title: `First, version ${i}` }, "owner");
      publish();
      await pass(20);
      await deliver();
    }
    await pass(1_000);
    await deliver();
    await pass(1_000);
    expect(asked("getBoardChanges")).toBe(1);
    expect(asked("getBoardSnapshot")).toBe(1);
    expect(titles()).toEqual(["First, version 9", "Second"]);
    expect(getUiState().snapshot.tasks.find((t) => t.id === second.id)).toBe(untouched);
  });

  it("waits in the background until the owner comes back to it", async () => {
    const { db, first, publish, deliver, pass, asked } = await openWindow();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    db.updateTask(first.id, { title: "Changed meanwhile" }, "owner");
    publish();
    await deliver();
    await pass(60_000);
    expect(asked("getBoardChanges")).toBe(0);
    hidden.mockReturnValue(false);
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await pass(1);
    expect(asked("getBoardChanges")).toBe(1);
    expect(titles()).toEqual(["Changed meanwhile", "Second"]);
  });

  it("asks again when a newer answer to a click overtook the changes", async () => {
    const { db, first, second, publish, deliver, pass, holdAnswers, asked } = await openWindow();
    db.updateTask(first.id, { title: "From an agent" }, "owner");
    publish();
    await deliver();
    const release = holdAnswers();
    await pass(500);
    // The owner renames the other task while the changes are on their way.
    db.updateTask(second.id, { title: "From the owner" }, "owner");
    await act(async () => applySnapshot({ ...overTheWire({ ...publish() }), leftOut: ["subtasks"], subtasks: [] }));
    expect(titles()).toEqual(["From an agent", "From the owner"]);
    await act(async () => release());
    expect(titles()).toEqual(["From an agent", "From the owner"]);
    await pass(2_000);
    await deliver();
    await pass(2_000);
    expect(titles()).toEqual(["From an agent", "From the owner"]);
    expect(asked("getBoardChanges")).toBe(2);
  });

  it("keeps its own copy of what the answer to a click leaves out, and gets that part right after", async () => {
    const { db, first, publish, deliver, pass } = await openWindow();
    db.createSubtask({ taskId: first.id, title: "Step 1" });
    publish();
    await deliver();
    await pass(1_000);
    db.createSubtask({ taskId: first.id, title: "Step 2" });
    const answer = overTheWire({ ...publish() });
    await act(async () => applySnapshot({ ...answer, leftOut: ["subtasks"], subtasks: [] }));
    const steps = () => getUiState().snapshot.subtasks.map((s) => s.title);
    expect(steps()).toEqual(["Step 1"]);
    await deliver();
    await pass(1_000);
    expect(steps()).toEqual(["Step 1", "Step 2"]);
  });

  it("loads the whole board when the server was started again or cannot tell the changes", async () => {
    const { db, first, publish, deliver, pass, asked } = await openWindow();
    const { snapshot } = getUiState();
    // As if this window came from an earlier start and had lost a row.
    applySnapshot({ ...snapshot, version: "earlier.7", tasks: [], updatedAt: snapshot.updatedAt + 1 });
    await pass(10);
    db.updateTask(first.id, { title: "After the restart" }, "owner");
    publish();
    await deliver();
    await pass(1_000);
    expect(titles()).toEqual(["After the restart", "Second"]);
    applySnapshot({ ...getUiState().snapshot, tasks: [], updatedAt: getUiState().snapshot.updatedAt + 1 });
    await pass(10);
    db.updateTask(first.id, { title: "Once more" }, "owner");
    publish();
    await deliver();
    await pass(1_000);
    expect(titles()).toEqual(["Once more", "Second"]);
    expect(asked("getBoardSnapshot")).toBe(2);
  });
});

it("shows the same finished tasks with the numbers they had on the server", () => {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "p_maj", name: "Meridian", kind: "standard" }]);
  for (let i = 0; i < 30; i += 1) {
    const task = db.createTask({ projectId: "p_maj", title: `Task ${i}`, ownerKind: i % 2 ? "human" : "agent" });
    db.updateTask(task.id, { stage: "done", progressPct: 100 }, "owner");
  }
  const server: BoardSnapshot = db.getSnapshot();
  applySnapshot(overTheWire(buildLiveSnapshot(db, { lite: false })));
  const pick = (board: BoardSnapshot) =>
    board.tasks.map(({ id, title, stage, ownerKind, priority, progressPct, projectId, createdAt, updatedAt }) => ({
      id, title, stage, ownerKind, priority, progressPct, projectId, createdAt, updatedAt,
    })).sort((a, b) => a.id.localeCompare(b.id));
  expect(pick(getUiState().snapshot)).toEqual(pick(server));
});

describe("the details of a task", () => {
  const evidence = (id: string) => ({
    id, taskId: "t1", subtaskId: null, authorSeatId: null, kind: "report" as const, summary: `Report ${id}`,
    details: "", attachments: [], highlights: [], caveats: [], createdAt: 1,
  });
  const packet = {
    stepName: "Build", stepIndex: 1, targetFiles: [], changedFiles: [], acceptanceCriteria: [], verifyCommands: [],
    commandsRun: [], criteriaResults: [], risks: [], summary: "The page loads", createdAt: 1,
  };
  const step = {
    id: "s1", taskId: "t1", title: "Measure the page", ownerKind: "agent" as const, assignedSeatId: null,
    status: "done" as const, progressPct: 100, evidenceSummary: "", humanOnlyReason: null, humanOnlyJustification: "",
    orderIndex: 0, createdAt: 1, updatedAt: 1,
  };
  const open = (task: ReturnType<typeof makeTask>, answer: object, list = [evidence("a")]) => {
    const props = { task, seat: null, subtasks: [], evidence: list, pipeline: null, locale: "en" as const };
    return {
      props,
      view: renderSlot({ component: TaskDetails }, props, {
        pluginId: "executive-center",
        rpc: { getTaskEvidenceDetails: () => answer } as never,
      }),
    };
  };
  const settle = () => act(async () => void (await Promise.resolve()));

  it("come with the texts and steps that the board leaves out", async () => {
    const short = makeTask("t1", "p_maj", "Ship it", { stage: "done", progressPct: 100, handoffPackets: undefined });
    const full = { ...short, handoffPackets: [packet], approvalAuditNote: "Looks right" };
    const { view } = open(short, { evidence: [], task: full, subtasks: [step] });
    await settle();
    fireEvent.click(view.getByRole("button", { name: "Technical details" }));
    expect(view.container.textContent).toContain("Last handed over (Build): The page loads");
    expect(view.getByRole("region", { name: "The steps of this work" }).textContent).toContain("Measure the page");
  });

  it("follow the board for everything that can have changed since they were loaded", async () => {
    const running = makeTask("t1", "p_maj", "Ship it", { stage: "doing" });
    const loaded = { ...running, title: "Before it was renamed", handoffPackets: [packet] };
    const { view } = open(running, { evidence: [], task: loaded, subtasks: [step] });
    await settle();
    expect(view.container.textContent).toContain("Ship it");
    expect(view.container.textContent).not.toContain("Before it was renamed");
    fireEvent.click(view.getByRole("button", { name: "Technical details" }));
    expect(view.container.textContent).toContain("Last handed over (Build): The page loads");
  });

  it("keep the note the owner is typing when the agent adds a report", async () => {
    const task = makeTask("t1", "p_maj", "Ship it", { stage: "review", reviewLane: "owner" });
    const { view, props } = open(task, { evidence: [], task, subtasks: [] });
    await settle();
    fireEvent.click(view.getByRole("button", { name: "Technical details" }));
    fireEvent.click(view.getByRole("button", { name: "Ask for changes" }));
    const note = () => view.getByRole("textbox", { name: "What should change?" }) as HTMLTextAreaElement;
    fireEvent.change(note(), { target: { value: "Check the phone" } });
    view.lifecycle.rerender(<TaskDetails {...props} evidence={[evidence("a"), evidence("b")]} />);
    await settle();
    expect(note().value).toBe("Check the phone");
  });
});

it.each([
  ["en", "Your team used 1.2 million units today and 92.7 million since the beginning. That is worth about 1133 Cloudroom credits.", "A unit is a piece of a word that a model reads or writes."],
  ["ar", "استهلك فريقك اليوم 1.2 مليون وحدة، و92.7 مليون منذ البداية. يعادل ذلك 1133 من رصيد Cloudroom.", "الوحدة جزء من كلمة يقرؤه النموذج أو يكتبه."],
] as const)("the usage of the team is told in short numbers, with a word about what they count (%s)", (locale, used, unit) => {
  const snapshot = boardFeed({ projects: [meridian] })({});
  snapshot.costSummary = {
    todayTokens: 1_200_000, totalTokens: 92_694_966, allTokens: 3_799_972_614, estimatedCredits: 1133,
    dailyLimit: null, budgetUsedPct: null, byModel: [],
  };
  applySnapshot(snapshot);
  const { container } = renderSlot({ component: UsageAndQuality }, { locale }, { pluginId: "executive-center", rpc: {} });
  expect(container.textContent).toContain(used);
  expect(container.textContent).toContain(unit);
});
