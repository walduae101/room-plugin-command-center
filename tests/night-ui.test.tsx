// @vitest-environment jsdom
import Database from "better-sqlite3";
import type { ComponentType } from "react";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import ExecutiveCenterPlugin from "../app";
import { Alerts } from "../src/app/Alerts";
import { getAwarenessState, pressNotice, pushAwarenessEvent, resetAwarenessStoreForTest } from "../src/app/notifications-store";
import { ProjectSettings } from "../src/app/ProjectSettings";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildLiveSnapshot } from "../src/server/live-board";
import type {
  BoardLocale,
  BoardSnapshot,
  MorningHandoverProjectSummary,
  MorningHandoverReport,
  OvernightMissionState,
} from "../src/shared/ui-model";

const PROJECT = "proj_night";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  resetUiStateForTest();
  keptState.clear();
});

function nightDb() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: PROJECT, name: "Atlas" }]);
  db.updateProjectProfile({ projectId: PROJECT, autonomyMode: "full_autonomous", ultimateGoal: "A map of the old town" });
  return db;
}

describe("Phone settings", () => {
  it.each([
    ["ar", "11:00 م", "07:00 ص"],
    ["en", "11:00 PM", "07:00 AM"],
  ] as const)("write an hour as every other page does in %s", (locale, late, early) => {
    const db = nightDb();
    db.setPhonePushSettings({ enabled: true, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7 });
    applySnapshot(db.getSnapshot());
    renderSlot({ component: () => <Alerts locale={locale} /> }, {}, { rpc: {} });
    const chosen = within(document.body).getAllByRole<HTMLSelectElement>("combobox").map((el) => el.selectedOptions[0]!.text);
    expect(chosen).toEqual(expect.arrayContaining([late, early]));
    expect(document.body.textContent).not.toMatch(/23:00/);
  });

  it.each([
    ["ar", /^ساعات الهدوء/, /يصلك ما يحتاجك في رسالة واحدة بعدها/],
    ["en", /^Quiet hours/, /comes in one message afterwards/],
  ] as const)("say what happens to an alert during the quiet hours in %s", (locale, label, hint) => {
    const db = nightDb();
    db.setPhonePushSettings({ enabled: true });
    applySnapshot(db.getSnapshot());
    renderSlot({ component: () => <Alerts locale={locale} /> }, {}, { rpc: {} });
    const row = within(document.body).getByRole("switch", { name: label });
    expect(row.textContent).toMatch(hint);
    expect(row.textContent).not.toMatch(/morning handover|موعد تقرير الصباح/i);
  });
});

/** A night that began at 22:45 and ends at 07:00. */
function aNight(db: ExecutiveCenterDb, patch: Partial<OvernightMissionState> = {}): OvernightMissionState {
  const night: OvernightMissionState = {
    active: true,
    startedAt: new Date(2026, 11, 28, 22, 45).getTime(),
    endedAt: null,
    wakeAt: new Date(2026, 11, 29, 7).getTime(),
    changed: null,
    warnings: [],
    wakeUpHour: 7,
    keepAwakeStatus: "working",
    autoCompactEnabled: true,
    quietHoursEnabled: true,
    quietStartHour: 23,
    quietEndHour: 7,
    projectIds: [PROJECT],
    checkpoints: [],
    providerFailovers: 0,
    autoDecomposedTasks: 0,
    morningPushSentAt: null,
    ...patch,
  };
  db.setOvernightMission(night);
  return night;
}

function aReport(
  db: ExecutiveCenterDb,
  patch: Partial<MorningHandoverReport> = {},
  project: Partial<MorningHandoverProjectSummary> = {},
): void {
  db.setMorningHandover({
    generatedAt: new Date(2026, 11, 29, 7).getTime(),
    readAt: null,
    missionStartedAt: new Date(2026, 11, 28, 22, 45).getTime(),
    missionActive: false,
    totalCompletedOvernight: 4,
    totalMergedOvernight: 2,
    totalTokensToday: 0,
    totalCreditsToday: 0,
    providerFailovers: 0,
    projects: [
      {
        projectId: PROJECT,
        projectName: "Atlas",
        completedOvernight: 4,
        totalDone: 10,
        totalTasks: 12,
        verifiedPct: 83,
        mergedBranches: 2,
        rolledBackAndReopened: 0,
        verificationPassed: null,
        verificationSummary: "",
        checkpointSha: null,
        checkpointRef: null,
        canRollback: false,
        tokensToday: 0,
        estimatedCreditsToday: 0,
        quarantinedTasks: [],
        humanWalls: [{ taskId: "task_sign", title: "Sign the app", reason: "", escalationId: null, hasSolutions: false }],
        openIssueCount: 1,
        ...project,
      },
    ],
    ...patch,
  });
}

let version = Date.now();
/** For the next one of a test: a new visit, not a change of the page that was open. */
function leave() {
  document.body.innerHTML = "";
  resetUiStateForTest();
  keptState.clear();
}

/** The page of the board, as Cloudroom shows it. */
function showBoard(db: ExecutiveCenterDb, locale: BoardLocale, rpc: Record<string, unknown> = {}) {
  let page: ComponentType | undefined;
  const slots = {
    experimental_appOverlay: () => undefined,
    experimental_threadHeaderAction: () => undefined,
    navPanel: (slot: { component: ComponentType }) => (page = slot.component),
  };
  (ExecutiveCenterPlugin as unknown as { setup(app: unknown): void }).setup({ slots });
  db.setLocale(locale);
  const read = (): BoardSnapshot => ({ ...buildLiveSnapshot(db, { lite: false }), updatedAt: (version += 1) });
  applySnapshot(read(), { source: "rpc" });
  const markOvernightRead = vi.fn(async (input: unknown) => {
    if ((input as { what: "warnings" | "report" }).what === "report") db.markMorningHandoverRead();
    else db.updateOvernightMission(db.getOvernightMission()!.startedAt, { warnings: [] });
    return { snapshot: read() };
  });
  renderSlot(
    { component: page! },
    {},
    {
      rpc: {
        markOvernightRead,
        runPreflightCheck: async () => ({ needsOwner: false }),
        getBoardSnapshot: async () => ({ snapshot: read() }),
        getLiveDeskSnapshot: async () => ({
          activeSwarms: [],
          providerHealth: [],
          latestBrief: null,
          lastWatchdogRunAt: null,
        }),
        ...rpc,
      } as never,
    },
  );
  return {
    page: within(document.body),
    markOvernightRead,
    read,
    reload: () => act(async () => void applySnapshot(read(), { source: "realtime" })),
  };
}

type Page = ReturnType<typeof within>;
const press = (page: Page, name: string | RegExp) => act(async () => void fireEvent.click(page.getByRole("button", { name })));
const openNight = async (page: Page) => {
  await press(page, /^(الليل|Night)/);
  return within(page.getByRole("dialog"));
};

/** Finished `minutes` after the night began. */
function finish(db: ExecutiveCenterDb, title: string, minutes: number, { projectId = PROJECT, picture }: { projectId?: string; picture?: string } = {}) {
  const task = db.createTask({ projectId, title });
  if (picture) {
    db.addEvidence({ taskId: task.id, kind: "report", summary: "Done", attachments: [{ path: picture, label: "Page", kind: "image" }] as never });
  }
  vi.setSystemTime(new Date(2026, 11, 28, 22, 45 + minutes));
  db.updateTask(task.id, { stage: "done" }, "owner");
  vi.setSystemTime(MORNING);
  return task;
}

const MORNING = new Date(2026, 11, 29, 7, 30);
const useMorningClock = () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: MORNING }));
  afterEach(() => void vi.useRealTimers());
};

describe("The card of the night on the first page, until he has read it", () => {
  useMorningClock();
  const card = (page: Page) => page.queryByRole("region", { name: /^(الليل|Night)$/ });

  it.each([
    ["ar", "فهمت"],
    ["en", "Got it"],
  ] as const)("says what the start had to tell him in %s", async (locale, button) => {
    const db = nightDb();
    aNight(db, { warnings: ["No copy was saved before the night of: Atlas."] });
    const { page, markOvernightRead, reload } = showBoard(db, locale);
    const notice = card(page)!;
    within(notice).getByText("No copy was saved before the night of: Atlas.");
    await reload();
    expect(notice.isConnected).toBe(true);
    expect(within(notice).getAllByRole("button")).toHaveLength(1);
    await press(page, button);
    await waitFor(() => expect(notice.isConnected).toBe(false));
    expect(markOvernightRead).toHaveBeenCalledExactlyOnceWith({ what: "warnings" });
  });

  it.each([
    ["ar", "صباح الخير. أُنجز 4 أعمال الليلة في مشروع واحد.", "اقرأ التقرير", "تقرير الليل", "إغلاق"],
    ["en", "Good morning. 4 tasks finished tonight in 1 project.", "Read the report", "Night report", "Close"],
  ] as const)("sums up the night in %s, and opening the report is reading it", async (locale, sum, open, heading, close) => {
    const db = nightDb();
    aNight(db, { active: false });
    aReport(db);
    const { page, markOvernightRead } = showBoard(db, locale);
    const notice = card(page)!;
    expect(within(notice).getByRole("heading").textContent).toBe(sum);
    await press(page, open);
    const report = within(page.getByRole("dialog", { name: heading }));
    report.getByText("Atlas");
    await waitFor(() => expect(notice.isConnected).toBe(false));
    expect(markOvernightRead).toHaveBeenCalledExactlyOnceWith({ what: "report" });
    fireEvent.click(report.getByRole("button", { name: close }));
    expect(page.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it("stands again for what came while the report was open, because nobody may have been there", async () => {
    const db = nightDb();
    aNight(db, { active: false });
    aReport(db);
    const { page, markOvernightRead, reload } = showBoard(db, "en");
    await press(page, "Read the report");
    await waitFor(() => expect(db.getMorningHandover()?.readAt).toEqual(expect.any(Number)));
    aReport(db, { totalCompletedOvernight: 9 });
    await reload();
    fireEvent.click(page.getByRole("button", { name: "Close" }));
    expect(card(page)!.textContent).toContain("9 tasks finished tonight");
    expect(markOvernightRead).toHaveBeenCalledOnce();
  });

  it.each([
    ["ar", "يحتاجك", "الإعدادات"],
    ["en", "Needs you", "Settings"],
  ] as const)("is the same one card while something waits for him, and stands on no other page, in %s", async (locale, cards, settings) => {
    const db = nightDb();
    aNight(db, { active: false, warnings: ["A note about the end."] });
    aReport(db);
    db.askDecision({ projectId: PROJECT, prompt: "Which price?", choices: ["5", "9"], blocking: true, ownerGate: "financial_spend" });
    const { page, markOvernightRead, reload } = showBoard(db, locale);
    page.getByRole("region", { name: cards });
    within(card(page)!).getByText("A note about the end.");
    fireEvent.click(within(card(page)!).getAllByRole("button")[0]!);
    const report = within(page.getByRole("dialog"));
    await waitFor(() => expect(markOvernightRead.mock.calls).toEqual([[{ what: "report" }], [{ what: "warnings" }]]));
    expect(card(page)).toBeNull();
    // They have left the board, and he still reads them.
    report.getByText("A note about the end.");
    fireEvent.click(report.getByRole("button", { name: locale === "ar" ? "إغلاق" : "Close" }));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    aReport(db);
    await reload();
    expect(card(page)).not.toBeNull();
    await press(page, settings);
    expect(card(page)).toBeNull();
  });

  it("is read with one press, the notes and the report", async () => {
    const db = nightDb();
    aNight(db, { active: false, warnings: ["A note about the end."] });
    aReport(db);
    const { page, markOvernightRead } = showBoard(db, "en");
    await press(page, "Got it");
    await waitFor(() => expect(card(page)).toBeNull());
    expect(markOvernightRead.mock.calls).toEqual([[{ what: "warnings" }], [{ what: "report" }]]);
  });

  it("does not open the report of the next night by itself", async () => {
    const db = nightDb();
    aNight(db, { active: false });
    aReport(db);
    const { page, reload } = showBoard(db, "en");
    await press(page, "Read the report");
    // The next night begins while the report stands open.
    db.setMorningHandover(null);
    await reload();
    expect(page.queryByRole("dialog")).toBeNull();
    aReport(db);
    await reload();
    expect(card(page)).not.toBeNull();
    expect(page.queryByRole("dialog")).toBeNull();
  });

  it("does not stand for a report that was read, or that came without a night", () => {
    const db = nightDb();
    aNight(db, { active: false });
    for (const old of [{ readAt: 1 }, { readAt: undefined }, { missionStartedAt: null }]) {
      aReport(db, old);
      const { page } = showBoard(db, "en");
      expect(card(page)).toBeNull();
      leave();
    }
  });

  it("shows up to three pictures that lead to their work, and none that is gone", async () => {
    const db = nightDb();
    for (let i = 1; i <= 5; i++) finish(db, `Page ${i}`, i, { picture: `C:\\shots\\page-${i}.png` });
    finish(db, "Before the night", -60, { picture: "C:\\shots\\old.png" });
    aNight(db, { active: false, endedAt: new Date(2026, 11, 29, 7).getTime() });
    aReport(db);
    const { page } = showBoard(db, "en");
    const names = () => within(card(page)!).getAllByRole("img").map((img) => img.getAttribute("alt"));
    expect(names()).toEqual(["Page 5", "Page 4", "Page 3"]);
    fireEvent.error(within(card(page)!).getByRole("img", { name: "Page 4" }));
    expect(names()).toEqual(["Page 5", "Page 3", "Page 2"]);
    await press(page, "Page 5");
    expect(page.getByRole("dialog", { name: "The details of this work" }).textContent).toContain("Page 5");
  });

  const noWork = { completedOvernight: 0 };
  it.each([
    ["nothing was finished", {}, { totalCompletedOvernight: 0 }, noWork, "صباح الخير. لم يُنجز عمل الليلة.", "Good morning. Nothing was finished tonight.", null],
    ["there was no work", {}, { totalCompletedOvernight: 0 }, { ...noWork, totalDone: 12 }, "صباح الخير. لم يكن لدى فريقك عمل الليلة.", "Good morning. Your team had no work tonight.", null],
    ["no project took part", {}, { totalCompletedOvernight: 0, projects: [] }, {}, "صباح الخير. لم يعمل فريقك على أي مشروع الليلة.", "Good morning. Your team worked on no project tonight.", null],
    [
      "the computer slept", { endedAt: new Date(2026, 11, 29, 7, 20).getTime() }, {}, {},
      "صباح الخير. أُنجز 4 أعمال الليلة في مشروع واحد.", "Good morning. 4 tasks finished tonight in 1 project.",
      ["نام جهازك أو أُغلق Cloudroom قبل نهاية الليل، فتوقف العمل حينها.", "Your computer slept or Cloudroom was closed before the night was over, and the work stopped then."],
    ],
    [
      "a check failed", {}, {}, { checks: "done", verificationPassed: false, verificationSummary: "This check failed: npm test" },
      "صباح الخير. أُنجز 4 أعمال الليلة في مشروع واحد.", "Good morning. 4 tasks finished tonight in 1 project.",
      ["وجد الفحص الأخير مشكلة في \u2068Atlas\u2069.", "The last check found a problem in \u2068Atlas\u2069."],
    ],
  ] as const)("says it in one plain sentence when %s", (_, night, report, project, ar, en, note) => {
    const db = nightDb();
    aNight(db, { active: false, endedAt: new Date(2026, 11, 29, 7).getTime(), ...night });
    aReport(db, report as never, project as never);
    for (const [locale, sentence] of [["ar", ar], ["en", en]] as const) {
      const { page } = showBoard(db, locale);
      expect(within(card(page)!).getByRole("heading").textContent).toBe(sentence);
      expect([...card(page)!.querySelectorAll("p")].map((p) => p.textContent)).toEqual(note ? [note[locale === "ar" ? 0 : 1]] : []);
      expect(card(page)!.textContent).not.toMatch(/npm/);
      // Without a project the report has nothing more to tell.
      expect(within(card(page)!).getAllByRole("button")).toHaveLength((report as Partial<MorningHandoverReport>).projects ? 1 : 2);
      leave();
    }
  });

  it("knows a night from before the new fields, and greets him only in the morning", () => {
    const db = nightDb();
    const { wakeAt: _wakeAt, warnings: _warnings, changed: _changed, ...older } = aNight(db, { active: false, endedAt: new Date(2026, 11, 29, 9).getTime() });
    db.setOvernightMission(older);
    aReport(db);
    vi.setSystemTime(new Date(2026, 11, 29, 16));
    const { page } = showBoard(db, "en");
    expect(within(card(page)!).getByRole("heading").textContent).toBe("4 tasks finished tonight in 1 project.");
    expect(card(page)!.querySelector("p")).toBeNull();
  });

  it("stands instead of a notice on the board; the one in another part of Cloudroom leads to the report", async () => {
    resetAwarenessStoreForTest();
    const db = nightDb();
    aNight(db, { active: false });
    aReport(db);
    const { page } = showBoard(db, "en");
    const { item } = pushAwarenessEvent({ kind: "milestone", title: "The morning report is ready", opens: "morning_report" }, { skipSound: true });
    expect(getAwarenessState().bannerItem).toBeNull();
    await act(async () => pressNotice(item!));
    within(page.getByRole("dialog", { name: "Night report" })).getByText("Atlas");
    resetAwarenessStoreForTest();
  });
});

function threeProjects() {
  const db = nightDb();
  db.syncProjects([
    { id: PROJECT, name: "Atlas" },
    { id: "proj_shop", name: "Shop" },
    { id: "proj_app", name: "App" },
  ]);
  db.updateProjectProfile({ projectId: "proj_shop", autonomyMode: "supervised", ultimateGoal: "A shop for tea" });
  db.updateProjectProfile({ projectId: "proj_app", autonomyMode: "full_autonomous", pausedByOwner: true, pauseReason: "owner" });
  return db;
}

describe("The report of the night", () => {
  useMorningClock();
  const summary = (patch: Partial<MorningHandoverProjectSummary>): MorningHandoverProjectSummary => ({
    projectId: PROJECT, projectName: "Atlas", completedOvernight: 0, totalDone: 0, totalTasks: 0, verifiedPct: 0, mergedBranches: 0,
    rolledBackAndReopened: 0, verificationPassed: null, verificationSummary: "", checkpointSha: null, checkpointRef: null, canRollback: false,
    tokensToday: 0, estimatedCreditsToday: 0, quarantinedTasks: [], humanWalls: [], openIssueCount: 0, ...patch,
  });
  async function openReport(db: ExecutiveCenterDb, locale: BoardLocale, rpc: Record<string, unknown> = {}) {
    const board = showBoard(db, locale, rpc);
    await openNight(board.page);
    await press(board.page, /^(تقرير آخر ليلة|The report of the last night)$/);
    return { ...board, report: within(board.page.getByRole("dialog", { name: /^(تقرير الليل|Night report)$/ })) };
  }

  it.each([
    ["ar", "عملان، 50%", "أمر واحد ينتظرك", "لم يُنجز فيها عمل (1)", "لم يتغير شيء هنا الليلة."],
    ["en", "2 tasks, 50%", "1 thing waits for you", "Nothing finished (1)", "Nothing changed here tonight."],
  ] as const)("has one row per project in %s, leads to what waits for him, and holds no technical word", async (locale, far, waits, quiet, unchanged) => {
    const db = threeProjects();
    finish(db, "Paint the door", 5);
    finish(db, "Hang the sign", 9);
    db.createTask({ projectId: PROJECT, title: "Write the menu" });
    db.createTask({ projectId: PROJECT, title: "Print the menu" });
    db.askDecision({ projectId: PROJECT, prompt: "Which price?", choices: ["5", "9"], blocking: true, ownerGate: "financial_spend" });
    aNight(db, { active: false, endedAt: new Date(2026, 11, 29, 7).getTime(), projectIds: [PROJECT, "proj_shop"] });
    aReport(db, {
      readAt: 1, totalTokensToday: 90_000, providerFailovers: 3,
      projects: [
        summary({ completedOvernight: 2, totalDone: 2, totalTasks: 4, mergedBranches: 2, rolledBackAndReopened: 1, tokensToday: 90_000 }),
        summary({ projectId: "proj_shop", projectName: "Shop" }),
      ],
    });
    const { page, report } = await openReport(db, locale);
    expect(report.getAllByRole("listitem")).toHaveLength(1);
    const row = report.getByRole("button", { name: `Atlas${far}` });
    expect(report.queryByText("Hang the sign")).toBeNull();
    fireEvent.click(row);
    expect(report.getAllByRole("button", { name: /Paint|Hang/ }).map((b) => b.textContent)).toEqual([
      expect.stringContaining("Hang the sign"), expect.stringContaining("Paint the door"),
    ]);
    fireEvent.click(report.getByRole("button", { name: quiet }));
    fireEvent.click(report.getByRole("button", { name: "Shop" }));
    report.getByText(unchanged);
    expect(page.getByRole("dialog").textContent).not.toMatch(/token|branch|merge|90|رمز|فرع|دمج/i);
    fireEvent.click(report.getByText(waits));
    expect(page.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement?.closest(".cc-owner-card")?.textContent).toContain("Which price?"));
  });

  it("leads to work that the team set aside", async () => {
    const db = nightDb();
    const aside = db.createTask({ projectId: PROJECT, title: "Fix the parser" });
    db.updateTask(aside.id, { stage: "blocked", blockedKind: "morning_quarantine", lastError: "3 rows, 5 expected" }, "owner");
    aNight(db, { active: false });
    aReport(db, { readAt: 1 }, summary({ quarantinedTasks: [{ taskId: aside.id, title: "Fix the parser", reason: "", escalationId: null, hasSolutions: false }] }));
    const { page, report } = await openReport(db, "en");
    fireEvent.click(report.getByRole("button", { name: /^Atlas/ }));
    const group = within(report.getByRole("group", { name: "Your team could not finish this and set it aside:" }));
    fireEvent.click(group.getByRole("button", { name: "Fix the parser" }));
    expect(page.getByRole("dialog", { name: "The details of this work" }).textContent).toContain("Fix the parser");
  });

  it.each([
    [{ checks: "waiting" }, "ينتظر الفحص الأخير دوره.", "The last check waits for its turn."],
    [{ checks: "running" }, "الفحص الأخير يعمل الآن.", "The last check is running now."],
    [{ checks: "none" }, null, null],
    [{ checks: "done", verificationPassed: true, verificationSummary: "Checks passed: 2" }, null, null],
    [
      { checks: "done", verificationPassed: false, verificationSummary: "This check failed: npm test" },
      "وجد الفحص الأخير مشكلة في المشروع.",
      "The last check found a problem in the project.",
    ],
    [{ checks: "done", verificationSummary: "This check did not finish: npm test" }, "لم يكتمل الفحص الأخير.", "The last check did not finish."],
  ] as const)("says about the final checks only what he can use: %o", async (project, ar, en) => {
    const db = nightDb();
    aNight(db, { active: false });
    aReport(db, { readAt: 1 }, project);
    for (const [locale, said] of [["ar", ar], ["en", en]] as const) {
      const { page, report } = await openReport(db, locale);
      fireEvent.click(report.getByRole("button", { name: /^Atlas/ }));
      if (said) report.getByText(said);
      expect(page.getByRole("dialog").textContent).not.toMatch(/npm|Checks passed/);
      if (!said) expect(page.getByRole("dialog").textContent).not.toMatch(/check|فحص/i);
      leave();
    }
  });

  const BACK = { ar: "ارجع إلى ما قبل الليل", en: "Go back to before the night" };
  function withCopy() {
    const db = nightDb();
    finish(db, "Paint the door", 5);
    aNight(db, { active: false });
    aReport(db, { readAt: 1 }, { canRollback: true });
    return db;
  }

  it.each([
    [
      "ar", { changedFiles: 12, newFilesStay: false },
      "يزول كل ما تغيّر في المشروع منذ بداية الليل: 12 ملفاً. يحتفظ فريقك بنسخة منه. ما أُنجز الليلة (عمل واحد) يبقى مكتملاً في القائمة، فاطلب من جديد ما تريده منه.",
      "نعم، أرجعه",
    ],
    [
      "en", { changedFiles: 1, newFilesStay: false },
      "Everything that changed in the project since the night began goes away: 1 file. Your team keeps a copy of it. What was finished tonight (1 task) stays finished in the list, so ask again for what you want of it.",
      "Yes, take it back",
    ],
    ["en", { changedFiles: null, newFilesStay: false }, /^Everything that changed in the project since the night began goes away\. /, "Yes, take it back"],
    ["en", { changedFiles: null, newFilesStay: true }, /^The files of the project go back to how they were when the night began, and new files stay\. /, "Yes, take it back"],
  ] as const)("goes back to before the night only after it has said what goes away (%s, %o)", async (locale, lost, says, yes) => {
    const previewOvernightRollback = vi.fn(async () => lost);
    const rollbackProjectToOvernightCheckpoint = vi.fn(async () => ({
      ok: true, restoredSha: null, stashedRef: null, previousHeadRef: null, message: "The project is back.",
    }));
    const { page, report } = await openReport(withCopy(), locale, { previewOvernightRollback, rollbackProjectToOvernightCheckpoint });
    expect(previewOvernightRollback).not.toHaveBeenCalled();
    fireEvent.click(report.getByRole("button", { name: /^Atlas/ }));
    await press(report, BACK[locale]);
    expect(previewOvernightRollback).toHaveBeenCalledExactlyOnceWith({ projectId: PROJECT });
    report.getByText(says);
    // The harmless answer has the keyboard, and Escape is the same as that.
    expect(document.activeElement?.textContent).toMatch(/^(إلغاء|Cancel)$/);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(rollbackProjectToOvernightCheckpoint).not.toHaveBeenCalled();
    await press(report, BACK[locale]);
    await press(report, yes);
    expect(rollbackProjectToOvernightCheckpoint).toHaveBeenCalledExactlyOnceWith({ projectId: PROJECT });
    report.getByText("The project is back.");
    expect(page.queryByRole("button", { name: BACK[locale] })).toBeNull();
  });

  it("does not ask when nothing has changed, and stays with the question when it did not work", async () => {
    const answers = [{ changedFiles: 0, newFilesStay: false }];
    const first = await openReport(withCopy(), "en", { previewOvernightRollback: async () => answers[0] });
    fireEvent.click(first.report.getByRole("button", { name: /^Atlas/ }));
    await press(first.report, BACK.en);
    first.report.getByText("The project is as it was before the night.");
    leave();

    const failed = vi.spyOn(toast, "error");
    const second = await openReport(withCopy(), "en", {
      previewOvernightRollback: async () => ({ changedFiles: 3, newFilesStay: false }),
      rollbackProjectToOvernightCheckpoint: async () => ({
        ok: false, restoredSha: null, stashedRef: null, previousHeadRef: null, message: "Agents still work there.",
      }),
    });
    fireEvent.click(second.report.getByRole("button", { name: /^Atlas/ }));
    await press(second.report, BACK.en);
    await press(second.report, "Yes, take it back");
    expect(failed).toHaveBeenCalledExactlyOnceWith("Agents still work there.");
    second.report.getByRole("button", { name: "Yes, take it back" });
  });

  it("offers no way back without a copy, or once another night has begun", async () => {
    const db = withCopy();
    const { report } = await openReport(db, "en");
    fireEvent.click(report.getByRole("button", { name: /^Atlas/ }));
    report.getByRole("button", { name: BACK.en });
    leave();

    aNight(db, { active: true, startedAt: Date.now() });
    aReport(db, {}, { canRollback: true });
    const next = showBoard(db, "en");
    await press(next.page, "Read the report");
    await press(within(next.page.getByRole("dialog")), /^Atlas/);
    expect(next.page.queryByRole("button", { name: BACK.en })).toBeNull();
    leave();

    aNight(db, { active: false });
    aReport(db, { readAt: 1 }, { canRollback: false });
    const without = await openReport(db, "en");
    fireEvent.click(without.report.getByRole("button", { name: /^Atlas/ }));
    expect(without.report.queryByRole("button", { name: BACK.en })).toBeNull();
  });
});

describe("The sheet of the night", () => {
  useMorningClock();
  const started = (db: ExecutiveCenterDb, read: () => BoardSnapshot, patch: Partial<OvernightMissionState> = {}) => {
    aNight(db, { startedAt: Date.now(), ...patch });
    return { mission: db.getOvernightMission(), snapshot: read() };
  };

  it.each([
    ["ar", "يعمل على مشروع واحد", "المشاريع (1)", "Shop", "يسألك عادةً قبل كل عمل. الليلة فقط يعمل وحده.", "أوقفته أنت", "يعمل على مشروعين", "ابدأ الليل"],
    ["en", "It works on 1 project", "Projects (1)", "Shop", "It usually asks you before every task. For this night only, it works by itself.", "You stopped it", "It works on 2 projects", "Start the night"],
  ] as const)("starts in %s with two presses what it names, and nothing else", async (locale, count, fold, other, asks, stopped, both, begin) => {
    const db = threeProjects();
    const startOvernightMission = vi.fn(async (_: unknown) => started(db, () => board.read()));
    const board = showBoard(db, locale, { startOvernightMission });
    const sheet = await openNight(board.page);
    sheet.getByText(count);
    // Few things to read before the button: the projects and the rest stand in two folds.
    expect(sheet.queryByText("Atlas")).toBeNull();
    fireEvent.click(sheet.getByRole("button", { name: fold }));
    expect(sheet.getByRole("checkbox", { name: "Atlas" }).getAttribute("aria-checked")).toBe("true");
    const group = within(sheet.getByRole("group", { name: asks }));
    expect(group.getByRole("checkbox", { name: other }).getAttribute("aria-checked")).toBe("false");
    expect(sheet.getByText("App").closest("li")!.textContent).toBe(`App${stopped}`);
    await press(sheet, begin);
    expect(startOvernightMission).toHaveBeenCalledExactlyOnceWith({
      projectIds: [PROJECT], includeOthers: false, wakeUpHour: 7, quietHoursEnabled: true, quietStartHour: 23, quietEndHour: 7,
    });
    // The same sheet shows the night that runs now.
    expect(sheet.getByText(locale === "ar" ? /^يعمل فريقك الليلة على مشروع واحد حتى/ : /^Your team works on 1 project tonight, until/)).toBeTruthy();
    leave();

    db.setOvernightMission(null);
    const again = vi.fn(async (_: unknown) => started(db, () => next.read()));
    const next = showBoard(db, locale, { startOvernightMission: again });
    const open = await openNight(next.page);
    fireEvent.click(open.getByRole("button", { name: fold }));
    fireEvent.click(open.getByRole("checkbox", { name: other }));
    open.getByText(both);
    await press(open, begin);
    expect(again).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectIds: [PROJECT, "proj_shop"], includeOthers: true }));
  });

  it("still says until when it goes on while the budget holds all its projects", async () => {
    const db = nightDb();
    aNight(db, { startedAt: Date.now() });
    db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: true, pauseReason: "budget" });
    const sheet = await openNight(showBoard(db, "en").page);
    sheet.getByText(/^The night goes on until 07:00 AM\. Nothing is finished yet\.$/);
  });

  it("starts with the hour and the quiet of the last time, and says when his phone may ring", async () => {
    const db = nightDb();
    aNight(db, { active: false, wakeUpHour: 9, quietHoursEnabled: false });
    db.setPhonePushSettings({ quietHoursEnabled: false, quietStartHour: 22, quietEndHour: 6 });
    const startOvernightMission = vi.fn(async (_: unknown) => started(db, () => board.read()));
    const board = showBoard(db, "en", { startOvernightMission });
    const sheet = await openNight(board.page);
    const hour = sheet.getByRole<HTMLSelectElement>("combobox", { name: "Until" });
    expect([hour.value, hour.options.length, hour.options[0]!.text, hour.options[8]!.text]).toEqual(["9", 9, "04:00 AM", "12:00 PM"]);
    const mute = sheet.getByRole("switch", { name: "Keep my phone quiet from 10:00 PM to 09:00 AM" });
    expect(mute.getAttribute("aria-checked")).toBe("false");
    sheet.getByText(/^Your team works by itself until the morning, and your phone may ring when it needs you\./);
    fireEvent.change(hour, { target: { value: "5" } });
    fireEvent.click(mute);
    await act(async () => undefined);
    sheet.getByText(/^Your team works by itself until the morning and does not wake you\./);
    await press(sheet, "Start the night");
    expect(startOvernightMission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ wakeUpHour: 5, quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 5 }),
    );
  });

  it("keeps his own quiet hours, also after a night without them and when they end later than this one", async () => {
    const db = nightDb();
    db.setPhonePushSettings({ enabled: true, quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 9 });
    aNight(db, { active: false, wakeUpHour: 6, quietHoursEnabled: false });
    const startOvernightMission = vi.fn(async (_: unknown) => started(db, () => board.read()));
    const board = showBoard(db, "en", { startOvernightMission });
    const sheet = await openNight(board.page);
    expect(sheet.queryByRole("switch")).toBeNull();
    sheet.getByText(/does not wake you\./);
    await press(sheet, "Start the night");
    expect(startOvernightMission).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 9 }),
    );
  });

  it.each([
    ["ar", "المشاريع (2)", "ألغِ الاختيار", "اختر الكل", "المشاريع (0)", "بلا هدف بعد"],
    ["en", "Projects (2)", "Choose none", "Choose all", "Projects (0)", "No goal yet"],
  ] as const)("chooses the projects that have work, and all or none of them with one press, in %s", async (locale, two, none, all, zero, noGoal) => {
    const db = nightDb();
    db.syncProjects([PROJECT, "proj_task", "proj_done", "proj_empty"].map((id) => ({ id, name: id })));
    for (const projectId of ["proj_task", "proj_done", "proj_empty"]) db.updateProjectProfile({ projectId, autonomyMode: "full_autonomous" });
    db.createTask({ projectId: "proj_task", title: "Paint the door" });
    finish(db, "Hang the sign", 5, { projectId: "proj_done" });
    const { page } = showBoard(db, locale);
    const sheet = await openNight(page);
    fireEvent.click(sheet.getByRole("button", { name: two }));
    const ticked = () => sheet.getAllByRole("checkbox").map((box) => box.getAttribute("aria-checked"));
    expect(ticked()).toEqual(["true", "true"]);
    expect(sheet.getAllByText(noGoal).map((el) => el.closest("li")!.querySelector("bdi")!.textContent)).toEqual(["proj_done", "proj_empty"]);
    fireEvent.click(sheet.getByRole("button", { name: none }));
    sheet.getByRole("button", { name: zero });
    expect(ticked()).toEqual(["false", "false"]);
    fireEvent.click(sheet.getByRole("button", { name: all }));
    expect(ticked()).toEqual(["true", "true"]);
  });

  it("keeps what he chose when it did not start, and says why", async () => {
    const failed = vi.spyOn(toast, "error");
    const startOvernightMission = vi.fn(async () => Promise.reject(new Error("socket closed")));
    const { page } = showBoard(threeProjects(), "en", { startOvernightMission });
    const sheet = await openNight(page);
    fireEvent.change(sheet.getByRole("combobox", { name: "Until" }), { target: { value: "8" } });
    await press(sheet, "Start the night");
    expect(failed).toHaveBeenCalledOnce();
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
    const again = await openNight(page);
    expect(again.getByRole<HTMLSelectElement>("combobox", { name: "Until" }).value).toBe("8");
    expect(again.getByRole<HTMLButtonElement>("button", { name: "Start the night" }).disabled).toBe(false);
  });

  it.each([
    ["ar", "متوقف: نفدت ميزانية اليوم", /^نفدت ميزانية اليوم\. ارفع الحد اليومي/, "ابدأ الليل"],
    ["en", "Paused: today's budget is used up", /^Today's budget is used up\. Raise the daily limit/, "Start the night"],
  ] as const)("leaves out a project whose daily limit is used up, and says so in %s", async (locale, line, nothing, begin) => {
    const limit = { dailyTokenLimit: 1_000, softAlertPct: 80, hardPauseOnCap: true };
    const useUp = (db: ExecutiveCenterDb, projectId: string) => {
      db.updateProjectProfile({ projectId, budgetPolicy: limit });
      db.upsertThreadTokenUsage({ projectId, threadId: "thr_past", totalTokens: 1200, inputTokens: 1200, updatedAt: Date.now() });
    };
    const db = threeProjects();
    useUp(db, "proj_shop");
    db.updateProjectProfile({ projectId: "proj_app", pausedByOwner: true, pauseReason: "budget" });
    const sheet = await openNight(showBoard(db, locale).page);
    fireEvent.click(sheet.getByRole("button", { name: /\(1\)$/ }));
    expect(sheet.getAllByText(line).map((el) => el.closest("li")!.querySelector("bdi")!.textContent)).toEqual(["App", "Shop"]);
    expect(sheet.getAllByRole("checkbox")).toHaveLength(1);
    leave();

    const only = nightDb();
    useUp(only, PROJECT);
    const none = await openNight(showBoard(only, locale).page);
    none.getByText(nothing);
    expect(none.queryByRole("button", { name: begin })).toBeNull();
  });

  it("does not start a night in which no project would work", async () => {
    const { page } = showBoard(threeProjects(), "en");
    const sheet = await openNight(page);
    fireEvent.click(sheet.getByRole("button", { name: "Projects (1)" }));
    fireEvent.click(sheet.getByRole("checkbox", { name: "Atlas" }));
    sheet.getByText("Choose at least one project.");
    expect(sheet.getByRole<HTMLButtonElement>("button", { name: "Start the night" }).disabled).toBe(true);
  });

  it.each([
    ["all are stopped", { pausedByOwner: true, pauseReason: "owner" }, "أوقفت مشاريعك. استأنف واحداً منها على الأقل، ثم ابدأ الليل.", "You stopped your projects. Resume at least one of them, then start the night."],
    ["all are finished", { status: "completed" }, "اكتملت كل مشاريعك، فلا عمل لليل.", "All your projects are finished, so there is nothing to do tonight."],
    ["none has work", { ultimateGoal: "" }, "لا عمل لفريقك الليلة. افتح مشروعاً واكتب ما تريده منه، ثم ابدأ الليل.", "Your team has nothing to do tonight. Open a project and say what you want from it, then start the night."],
    ["there is none", { hidden: true }, "لا يوجد مشروع بعد. أنشئ مشروعاً، ثم ابدأ الليل.", "There is no project yet. Create one, then start the night."],
  ] as const)("says in one sentence what to do when %s", async (_, patch, ar, en) => {
    const db = nightDb();
    db.updateProjectProfile({ projectId: PROJECT, ...patch });
    for (const [locale, sentence] of [["ar", ar], ["en", en]] as const) {
      const { page } = showBoard(db, locale);
      const sheet = await openNight(page);
      expect([...page.getByRole("dialog").querySelectorAll("p")].map((p) => p.textContent)).toEqual([sentence]);
      expect(sheet.queryByRole("button", { name: /ابدأ|Start/ })).toBeNull();
      leave();
    }
  });

  it.each([
    ["ar", "لا يقدر فريقك أن يعمل الآن: لا نموذج جاهز.", "أصلح ذلك"],
    ["en", "Your team cannot work yet: no model is ready.", "Fix this"],
  ] as const)("says before the start only what he has to do himself, and leads there (%s)", async (locale, line, fix) => {
    const { page } = showBoard(nightDb(), locale, { runPreflightCheck: async () => ({ needsOwner: true }) });
    const sheet = await openNight(page);
    await waitFor(() => sheet.getByText(line));
    await press(sheet, fix);
    expect(page.queryByRole("dialog")).toBeNull();
    page.getByRole("heading", { level: 1, name: /الإعدادات|Settings/ });
    leave();

    const failed = vi.spyOn(toast, "error");
    const quiet = showBoard(nightDb(), locale, { runPreflightCheck: async () => Promise.reject(new Error("offline")) });
    await openNight(quiet.page);
    expect(quiet.page.queryByText(line)).toBeNull();
    expect(failed).not.toHaveBeenCalled();
  });

  it("shows while it runs what it does and the last three finished works, and ends after one question", async () => {
    const db = threeProjects();
    for (const [i, title] of ["One", "Two", "Three", "Four"].entries()) finish(db, title, i + 1);
    finish(db, "Elsewhere", 5, { projectId: "proj_app" });
    aNight(db);
    const stopOvernightMission = vi.fn(async () => {
      aNight(db, { active: false, endedAt: Date.now() });
      aReport(db);
      return { snapshot: board.read() };
    });
    const board = showBoard(db, "en", { stopOvernightMission });
    const sheet = await openNight(board.page);
    expect(sheet.getByText(/4 tasks finished\.$/)).toBeTruthy();
    expect(sheet.getAllByRole("listitem").map((li) => li.querySelector(".cc-answer-title")!.textContent)).toEqual(["Four", "Three", "Two"]);
    const shown: Array<[string | null, unknown]> = [];
    Element.prototype.scrollIntoView = function (how) {
      shown.push([this.textContent, how]);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    await press(sheet, "End the night now");
    // The way back has the keyboard, and the question stays in sight all the same.
    expect(shown).toEqual([["End the night now?", { block: "nearest" }]]);
    expect(document.activeElement?.textContent).toBe("Back");
    sheet.getByText("The work goes on, with your own settings.");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(stopOvernightMission).not.toHaveBeenCalled();
    await press(sheet, "End the night now");
    await press(sheet, "Yes, end it");
    expect(stopOvernightMission).toHaveBeenCalledExactlyOnceWith({ generateHandover: true });
    board.page.getByRole("dialog", { name: "Night report" });
  });

  it.each([
    ["ar", "لم يُنجز عمل بعد.", /^قد ينام جهازك فيتوقف العمل\. أبقِه موصولاً بالكهرباء/],
    ["en", "Nothing is finished yet.", /^Your computer may fall asleep, and the work with it\. Keep it plugged in/],
  ] as const)("says in %s what to do when the computer may fall asleep, and nothing while it stays awake", async (locale, none, nap) => {
    const db = nightDb();
    for (const [keepAwakeStatus, startedAt, says] of [
      ["off", Date.now() - 3_600_000, true],
      ["off", Date.now(), false],
      ["working", Date.now() - 3_600_000, false],
      ["always", Date.now() - 3_600_000, false],
    ] as const) {
      aNight(db, { keepAwakeStatus, startedAt });
      const { page } = showBoard(db, locale);
      const sheet = await openNight(page);
      expect(page.getByRole("dialog").textContent).toContain(none);
      expect(sheet.queryByText(nap) !== null).toBe(says);
      leave();
    }
  });

  it("tells there what the start could not do, and closing it is having read it", async () => {
    const db = nightDb();
    aNight(db, { warnings: ["No copy was saved before the night of: Atlas."] });
    const { page, markOvernightRead } = showBoard(db, "en");
    const sheet = await openNight(page);
    sheet.getByText("No copy was saved before the night of: Atlas.");
    expect(markOvernightRead).not.toHaveBeenCalled();
    fireEvent.click(sheet.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(page.queryByText(/No copy was saved/)).toBeNull());
    expect(markOvernightRead).toHaveBeenCalledExactlyOnceWith({ what: "warnings" });
  });

  it.each([
    ["ar", "الليل، متوقف", /^أوقفت العمل، فتوقف الليل معه\. إن استأنفت أكمل فريقك حتى 07:00/, "استئناف", "أنهِ الليل الآن", "يستأنف فريقك العمل…"],
    ["en", "Night, stopped", /^You stopped the work, and the night with it\. If you resume, your team goes on until 07:00/, "Resume", "End the night now", "Your team is starting again…"],
  ] as const)("says in %s that he has stopped it, and goes on from there", async (locale, button, how, resume, end, starts) => {
    const db = threeProjects();
    db.createTask({ projectId: PROJECT, title: "Paint the door" });
    aNight(db);
    db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: true, pauseReason: "all" });
    const pauseOrResumeProject = vi.fn(async (_: unknown) => {
      db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: false });
      return { snapshot: board.read() };
    });
    const board = showBoard(db, locale, { pauseOrResumeProject });
    board.page.getByRole("button", { name: button });
    const sheet = await openNight(board.page);
    sheet.getByText(how);
    sheet.getByRole("button", { name: end });
    expect(sheet.queryByRole("button", { name: /ابدأ|Start/ })).toBeNull();
    await press(sheet, resume);
    // Those he stopped together go on together.
    expect(pauseOrResumeProject).toHaveBeenCalledExactlyOnceWith({ projectId: null, paused: false, stopActive: false });
    expect(sheet.queryByText(how)).toBeNull();
    sheet.getByRole("button", { name: end });
    // The first agent is still on its way, and the page behind the sheet says the same.
    expect(board.page.getByRole("dialog").querySelector("p")!.textContent).toContain(starts);
    expect(document.querySelector("h1")!.textContent).toContain(starts);
  });

  it("lets only the projects of the night go on when he stopped each by itself, and asks first about his limit", async () => {
    const db = threeProjects();
    db.updateProjectProfile({ projectId: "proj_shop", pausedByOwner: true, pauseReason: "owner" });
    db.updateProjectProfile({ projectId: PROJECT, pausedByOwner: true, pauseReason: "owner" });
    aNight(db, { projectIds: [PROJECT, "proj_shop"] });
    const pauseOrResumeProject = vi.fn(async (_: unknown) => ({ snapshot: board.read() }));
    const board = showBoard(db, "en", { pauseOrResumeProject });
    const sheet = await openNight(board.page);
    await press(sheet, "Resume");
    expect(pauseOrResumeProject.mock.calls.map(([wish]) => (wish as { projectId: string }).projectId)).toEqual([PROJECT, "proj_shop"]);
    leave();

    pauseOrResumeProject.mockClear();
    db.updateProjectProfile({ projectId: PROJECT, budgetPolicy: { dailyTokenLimit: 1_000, softAlertPct: 80, hardPauseOnCap: true } });
    const over = showBoard(db, "en", { pauseOrResumeProject });
    const cost = over.read().costSummaryByProject![PROJECT]!;
    act(() => void applySnapshot({ ...over.read(), costSummaryByProject: { [PROJECT]: { ...cost, budgetUsedPct: 120 } } }, { source: "realtime" }));
    const again = await openNight(over.page);
    await press(again, "Resume");
    again.getByText("Go on today in spite of the limit?");
    expect(pauseOrResumeProject).not.toHaveBeenCalled();
    await press(again, "Yes, go on today");
    expect(pauseOrResumeProject).toHaveBeenCalledTimes(2);
  });

  it("can only be ended when none of its projects is left", async () => {
    const db = nightDb();
    aNight(db, { projectIds: ["proj_gone"] });
    const { page } = showBoard(db, "en");
    const sheet = await openNight(page);
    sheet.getByText("No project of this night is left.");
    expect(sheet.queryByRole("button", { name: "Resume" })).toBeNull();
    sheet.getByRole("button", { name: "End the night now" });
  });
});

describe("The settings of a project in a night that lets it work by itself", () => {
  it.each([
    ["ar", "لهذه الليلة فقط. بعدها يعود اختيارك: قبل كل عمل."],
    ["en", "For this night only. After it your own choice is back: Before every task."],
  ] as const)("say what holds after the night in %s", (locale, note) => {
    const db = nightDb();
    const { startedAt } = aNight(db, {
      changed: {
        phone: null,
        projects: [
          { projectId: PROJECT, before: { autonomyMode: "supervised" }, night: { autonomyMode: "full_autonomous" } },
        ],
        autoCompact: false,
        keepAwake: false,
      },
    });
    const show = () => {
      document.body.innerHTML = "";
      const snapshot = db.getSnapshot();
      applySnapshot(snapshot);
      renderSlot({ component: ProjectSettings }, { snapshot, project: snapshot.projects[0]!, locale }, { rpc: {} });
      return within(document.body);
    };
    show().getByText(note);
    db.updateOvernightMission(startedAt, { active: false });
    expect(show().queryByText(note)).toBeNull();
  });
});
