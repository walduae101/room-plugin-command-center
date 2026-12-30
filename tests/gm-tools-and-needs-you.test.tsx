// @vitest-environment jsdom
import { fireEvent } from "@testing-library/react";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  GM_TOOLS_FINGERPRINT,
  PROJECT_GM_TOOLS_FINGERPRINT,
  ensureExecutiveGmThread,
  rotateStaleGmThreadsIfIdle,
} from "../src/server/orchestrator";
import {
  STUCK_RESEARCH_MS,
  cancelAllEscalationTimers,
  ensureOperationalProjectGmThread,
  submitResearchOptions,
  sweepTimedOutEscalations,
  triggerResearchForEscalation,
} from "../src/server/escalations";
import { humanizeTechnicalText } from "../src/shared/ui-model";
import { TaskDetails } from "../src/app/TaskSheet";

function makeMockRoom(opts?: {
  threads?: Record<string, { id: string; status?: string; archivedAt?: number | null; deletedAt?: number | null; output?: string }>;
}) {
  let seq = 0;
  const spawned: Array<Record<string, unknown>> = [];
  const archived: string[] = [];
  const store = new Map(Object.entries(opts?.threads ?? {}));

  const room = {
    pluginId: "executive-center",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    realtime: { publish: vi.fn() },
    sdk: {
      projects: {
        list: vi.fn(async () => [{ id: "proj_personal", name: "Personal", kind: "personal" }]),
      },
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) => {
          const t = store.get(threadId);
          if (!t) throw new Error(`missing ${threadId}`);
          return { archivedAt: null, deletedAt: null, status: "idle", ...t };
        }),
        output: vi.fn(async ({ threadId }: { threadId: string }) => ({
          output: store.get(threadId)?.output ?? "",
        })),
        spawn: vi.fn(async (args: Record<string, unknown>) => {
          seq += 1;
          const id = `thr_new_${seq}`;
          spawned.push({ id, ...args });
          store.set(id, { id, status: "idle", archivedAt: null, deletedAt: null });
          return { id };
        }),
        archive: vi.fn(async ({ threadId }: { threadId: string }) => {
          archived.push(threadId);
          const t = store.get(threadId);
          if (t) t.archivedAt = Date.now();
          return { ok: true };
        }),
        update: vi.fn(async () => ({ ok: true })),
        send: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
      },
    },
  };
  return { room: room as never, spawned, archived, store };
}

describe("GM tool-manifest auto-rotation, stuck research recovery & the details of a task", () => {
  it("rotates stale idle Executive GM thread with handoff and archives old thread, while deferring busy threads", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.setGmThreadId("thr_legacy_gm");
    // No fingerprint saved -> stale!
    expect(db.getGmThreadToolsFingerprint()).toBeNull();

    // Case 1: busy thread must NOT be interrupted mid-turn
    const busy = makeMockRoom({
      threads: {
        thr_legacy_gm: { id: "thr_legacy_gm", status: "active", output: "Working on review..." },
      },
    });
    const busyRes = await ensureExecutiveGmThread(busy.room, db);
    expect(busyRes.threadId).toBe("thr_legacy_gm");
    expect(busyRes.staleToolsPending).toBe(true);
    expect(busy.spawned.length).toBe(0);
    expect(busy.archived.length).toBe(0);

    // Case 2: once idle, rotates cleanly with continuity tail and archives old thread
    busy.store.get("thr_legacy_gm")!.status = "idle";
    const rotatedIds = await rotateStaleGmThreadsIfIdle(busy.room, db);
    expect(rotatedIds).toEqual(["thr_new_1"]);
    expect(db.getGmThreadId()).toBe("thr_new_1");
    expect(db.getGmThreadToolsFingerprint()).toBe(GM_TOOLS_FINGERPRINT);
    expect(busy.archived).toEqual(["thr_legacy_gm"]);
    expect(String(busy.spawned[0]?.prompt ?? "")).toContain("Working on review...");
    expect((busy.spawned[0]?.pluginMetadata as { toolsFingerprint?: string })?.toolsFingerprint).toBe(
      GM_TOOLS_FINGERPRINT,
    );

    // Case 3: subsequent call reuses fresh thread idempotently
    const reused = await ensureExecutiveGmThread(busy.room, db);
    expect(reused.created).toBe(false);
    expect(reused.threadId).toBe("thr_new_1");
    expect(busy.spawned.length).toBe(1);
  });

  it("rotates stale hidden L1 operational Project GM thread", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({ projectId: "proj_atlas", projectGmOpsThreadId: "thr_old_ops" });

    const { room, spawned, archived } = makeMockRoom({
      threads: { thr_old_ops: { id: "thr_old_ops", status: "idle" } },
    });
    const res = await ensureOperationalProjectGmThread(room, db, "proj_atlas");
    expect(res.created).toBe(true);
    expect(res.threadId).toBe("thr_new_1");
    expect(archived).toEqual(["thr_old_ops"]);
    expect(db.getProjectGmToolsFingerprint("proj_atlas", "ops")).toBe(PROJECT_GM_TOOLS_FINGERPRINT);
    expect((spawned[0]?.pluginMetadata as { boardRole?: string })?.boardRole).toBe("project_gm");
  });

  it("recovers stuck researching escalations via fallback after 90s and localizes L2 timeout", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    const task = db.createTask({ projectId: "proj_atlas", title: "Blocked build", ownerKind: "agent" });
    const esc = db.createEscalation({
      projectId: "proj_atlas",
      taskId: task.id,
      level: "human",
      obstacleSummary: "External host unreachable",
      choices: ["Retry", "Defer"],
    });
    db.updateEscalation(esc.id, {
      researchStatus: "researching",
      researchThreadId: "thr_dead_res",
    });

    const { room } = makeMockRoom();
    const res = await sweepTimedOutEscalations(room, db, Date.now() + STUCK_RESEARCH_MS + 5000);
    expect(res.recoveredResearch).toEqual([esc.id]);
    const updated = db.getEscalation(esc.id)!;
    expect(updated.researchStatus).toBe("ready");
    expect(updated.researchSolutions.length).toBe(3);

    // L2 timeout localization, after the Executive GM has used up his attempts
    const task2 = db.createTask({ projectId: "proj_atlas", title: "Stuck L2", ownerKind: "agent" });
    const esc2 = db.createEscalation({
      projectId: "proj_atlas",
      taskId: task2.id,
      level: "executive_gm",
      obstacleSummary: "Needs GM check",
      choices: [],
    });
    db.updateEscalation(esc2.id, { l2Attempts: 2 });
    await sweepTimedOutEscalations(room, db, esc2.levelEnteredAt + 10 * 60 * 1000);
    // What is not the owner's to decide never reaches him because time ran out, unless he asked for everything.
    expect(db.getEscalation(esc2.id)!.level).toBe("executive_gm");
    db.updateProjectProfile({ projectId: "proj_atlas", capabilityPolicy: { neverEscalateCodeBugsToHuman: false } });
    db.updateEscalation(esc2.id, { l2Attempts: 2 });
    await sweepTimedOutEscalations(room, db, db.getEscalation(esc2.id)!.levelEnteredAt + 20 * 60 * 1000);
    const l3 = db.getEscalation(esc2.id)!;
    expect(l3.level).toBe("human");
    expect(l3.whyHumanNeeded).toBe("لم يستطع الفريق حل هذا وحده.");
    expect(l3.whyHumanNeeded).not.toContain("Executive GM did not resolve");
  });

  it("strips tool names, broken braces, UTC timestamps, and translates Executive GM timeout", () => {
    const cleaned = humanizeTechnicalText(
      "خطة مكتملة في .md.}. لم أستدع hq_worker_submit_evidence (عند 17:12Z بلا manifest/REPORT). .Executive GM did not resolve within 6m",
      true,
    );
    expect(cleaned.hadJargon).toBe(true);
    expect(cleaned.plain).not.toContain("hq_worker_submit_evidence");
    expect(cleaned.plain).not.toContain("17:12Z");
    expect(cleaned.plain).not.toContain(".md.}.");
    expect(cleaned.plain).not.toContain("manifest/REPORT");
    expect(cleaned.plain).toContain("لم يستطع المدير حسم هذا وحده، فصار القرار لك");
    expect(cleaned.plain).not.toContain("Executive GM");
  });

  it("auto-recovers stuck researching escalation via 90s in-process timer and cancels when options arrive", async () => {
    vi.useFakeTimers();
    try {
      const db = new ExecutiveCenterDb(new Database(":memory:"));
      db.setLocale("ar");
      db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
      const t1 = db.createTask({ projectId: "proj_atlas", title: "Device check", ownerKind: "agent" });
      const e1 = db.createEscalation({
        projectId: "proj_atlas",
        taskId: t1.id,
        level: "human",
        obstacleSummary: "Need real device",
        choices: ["Connect device"],
      });
      const { room } = makeMockRoom();
      await triggerResearchForEscalation(room, db, e1.id);
      expect(db.getEscalation(e1.id)?.researchStatus).toBe("researching");

      // Advance past 90s fallback timer -> automatically resolves with 3 solutions!
      await vi.advanceTimersByTimeAsync(STUCK_RESEARCH_MS + 500);
      expect(db.getEscalation(e1.id)?.researchStatus).toBe("ready");
      expect(db.getEscalation(e1.id)?.researchSolutions.length).toBe(3);

      // Cancel test: submitting solutions before 90s prevents double fallback overwrite
      const t2 = db.createTask({ projectId: "proj_atlas", title: "Fast research", ownerKind: "agent" });
      const e2 = db.createEscalation({
        projectId: "proj_atlas",
        taskId: t2.id,
        level: "human",
        obstacleSummary: "Choose cache",
        choices: ["Memory", "Disk"],
      });
      await triggerResearchForEscalation(room, db, e2.id);
      await submitResearchOptions(room, db, e2.id, [
        { rank: 1, title: "Memory LRU", plainSummary: "Fast", pros: "Low latency", cons: "RAM", effort: "5m", risk: "low", confidence: 90, executionPlan: "Add LRU", recommended: true },
        { rank: 2, title: "Disk cache", plainSummary: "Persistent", pros: "Survives restart", cons: "Slower", effort: "10m", risk: "low", confidence: 80, executionPlan: "Add disk", recommended: false },
        { rank: 3, title: "No cache", plainSummary: "Simple", pros: "Zero bugs", cons: "Slow", effort: "0m", risk: "low", confidence: 70, executionPlan: "Skip", recommended: false },
      ]);
      await vi.advanceTimersByTimeAsync(STUCK_RESEARCH_MS + 500);
      expect(db.getEscalation(e2.id)?.researchSolutions[0]?.title).toBe("Memory LRU");
      cancelAllEscalationTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the details of a task show committed files under the changed files and say in plain words when there are none", async () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_atlas", title: "Add tabs to the map" });
    const file = { additions: 2, deletions: 0, changeKind: "added", patch: null, truncated: false };
    let answer: unknown = {
      outcome: "available",
      environmentId: "env_1",
      files: [
        { ...file, path: "src/tabs.ts" },
        { ...file, path: "logo.png" },
      ],
      message: null,
    };
    const readFiles: string[] = [];
    const getTaskDiffFile = (input: unknown) => {
      const { path } = input as { path: string };
      readFiles.push(path);
      const patch = path === "src/tabs.ts" ? "@@ -0,0 +1,2 @@\n+first tab\n+second tab\n" : null;
      return { patch, truncated: false, error: null };
    };
    const open = (locale: "ar" | "en") => {
      const view = renderSlot(
        { component: TaskDetails },
        { task, seat: null, subtasks: [], evidence: [], pipeline: null, locale },
        {
          pluginId: "executive-center",
          rpc: { getTaskEvidenceDetails: () => ({ evidence: [] }), getTaskDiffFiles: () => answer, getTaskDiffFile },
        },
      );
      fireEvent.click(view.getByRole("button", { name: locale === "ar" ? "التفاصيل التقنية" : "Technical details" }));
      fireEvent.click(view.getByRole("button", { name: locale === "ar" ? "الملفات التي تغيّرت" : "Changed files" }));
      return view;
    };

    const view = open("en");
    // The first file is opened by itself.
    expect(await view.findByText(/first tab/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: /logo\.png/ }));
    expect(await view.findByText(/cannot be shown as text/)).toBeTruthy();
    expect(readFiles).toEqual(["src/tabs.ts", "logo.png"]);
    view.lifecycle.unmount();

    for (const [outcome, en, ar] of [
      ["available", "This work has not changed any files.", "لم يغيّر هذا العمل أي ملف."],
      ["error", /could not be read right now/, /تعذّرت قراءة التغييرات الآن/],
    ] as const) {
      answer = { outcome, environmentId: "env_1", files: [], message: "git failed: exit 128" };
      for (const [locale, text] of [
        ["en", en],
        ["ar", ar],
      ] as const) {
        const empty = open(locale);
        expect(await empty.findByText(text)).toBeTruthy();
        expect(empty.queryByText(/exit 128/)).toBeNull();
        empty.lifecycle.unmount();
      }
    }
  });

  it("the details of a task say in the owner's language what the project's checks found", () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas", kind: "standard" }]);
    const { id } = db.createTask({ projectId: "proj_atlas", title: "Add tabs to the map" });
    const check = (exitCode: number | null) => ({
      command: "npm test",
      exitCode,
      durationMs: 1,
      source: "harness" as const,
      outputTail: "raw output",
    });
    for (const [verifyCommands, commands, harnessPassed, en, ar] of [
      [[], [], null, "This project has no automatic checks.", "لا توجد فحوص تلقائية لهذا المشروع."],
      [["npm test"], [], null, "The project's checks have not run on this work yet.", "لم تُشغَّل فحوص المشروع على هذا العمل بعد."],
      [["npm test"], [check(0)], true, "All checks of the project passed: 1.", "نجحت كل فحوص المشروع: 1."],
      [["npm test"], [check(1)], false, "This check did not pass: npm test", "لم ينجح هذا الفحص: npm test"],
      [["npm test"], [check(null)], null, /could not finish, so it has no result yet: npm test/, /لم يكتمل هذا الفحص/],
    ] as const) {
      const project = db.updateProjectProfile({ projectId: "proj_atlas", verifyCommands: [...verifyCommands] });
      const task = db.updateTask(
        id,
        {
          lastExecutionReceipt: {
            capturedAt: 1,
            commands: [...commands],
            changedFiles: [],
            harnessPassed,
            harnessSummary: "raw summary",
          },
        },
        "owner",
      );
      for (const [locale, text] of [
        ["en", en],
        ["ar", ar],
      ] as const) {
        const view = renderSlot(
          { component: TaskDetails },
          { task, project, seat: null, subtasks: [], evidence: [], pipeline: null, locale },
          { pluginId: "executive-center", rpc: { getTaskEvidenceDetails: () => ({ evidence: [] }) } },
        );
        fireEvent.click(view.getByRole("button", { name: locale === "ar" ? "التفاصيل التقنية" : "Technical details" }));
        expect(view.getByText(text)).toBeTruthy();
        expect(view.queryByText(/raw/)).toBeNull();
        view.lifecycle.unmount();
      }
    }
  });
});
