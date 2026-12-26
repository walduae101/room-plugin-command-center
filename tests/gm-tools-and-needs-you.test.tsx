// @vitest-environment jsdom
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  GM_TOOLS_FINGERPRINT,
  PROJECT_GM_TOOLS_FINGERPRINT,
  ensureExecutiveGmThread,
  rotateStaleGmThreadsIfIdle,
} from "../src/server/orchestrator";
import {
  STUCK_RESEARCH_MS,
  ensureOperationalProjectGmThread,
  sweepTimedOutEscalations,
} from "../src/server/escalations";
import { humanizeTechnicalText } from "../src/shared/governance-policy";
import { NeedsYouCard } from "../src/app/NeedsYouCard";

function makeMockRoom(opts?: {
  threads?: Record<string, { id: string; status?: string; archivedAt?: number | null; deletedAt?: number | null; output?: string }>;
}) {
  let seq = 0;
  const spawned: Array<Record<string, unknown>> = [];
  const archived: string[] = [];
  const store = new Map(Object.entries(opts?.threads ?? {}));

  const room = {
    pluginId: "command-center",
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

describe("GM tool-manifest auto-rotation, stuck research recovery & NeedsYouCard UX", () => {
  it("rotates stale idle Executive GM thread with handoff and archives old thread, while deferring busy threads", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setExpectedGmToolsFingerprint(GM_TOOLS_FINGERPRINT);
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.setGmThreadId("thr_legacy_gm");
    // No fingerprint saved -> stale!
    expect(db.getSnapshot().gmToolsUpgradePending).toBe(true);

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
    expect(db.getSnapshot().gmToolsUpgradePending).toBe(false);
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
    const db = new CommandCenterDb(new Database(":memory:"));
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
    const db = new CommandCenterDb(new Database(":memory:"));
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

    // L2 timeout localization
    const task2 = db.createTask({ projectId: "proj_atlas", title: "Stuck L2", ownerKind: "agent" });
    const esc2 = db.createEscalation({
      projectId: "proj_atlas",
      taskId: task2.id,
      level: "executive_gm",
      obstacleSummary: "Needs GM check",
      choices: [],
    });
    await sweepTimedOutEscalations(room, db, esc2.levelEnteredAt + 10 * 60 * 1000);
    const l3 = db.getEscalation(esc2.id)!;
    expect(l3.level).toBe("human");
    expect(l3.whyHumanNeeded).toContain("تعذّر على المدير التنفيذي");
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
    expect(cleaned.plain).toContain("تعذّر على المدير التنفيذي حسم النقطة تلقائياً خلال 6 دقيقة");
  });

  it("NeedsYouCard shows live progress + skeletons without a disabled research button while researching", () => {
    const baseEsc = {
      id: "esc_ui_1",
      projectId: "proj_atlas",
      taskId: "task_ui_1",
      workerThreadId: null,
      level: "human" as const,
      obstacleSummary: "Need deployment choice",
      rawDetails: "",
      attempts: [],
      l1Attempts: 1,
      l2Attempts: 1,
      plainSummary: "Need deployment choice",
      whyHumanNeeded: "Executive GM did not resolve within 6m.",
      recommendedAction: "Option A",
      choices: ["Option A", "Option B"],
      researchStatus: "researching" as const,
      researchThreadId: "thr_res_1",
      researchSolutions: [],
      resolutionSummary: "",
      resolvedBy: "none" as const,
      levelEnteredAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // 1. Researching: clear loading banner + 3 skeletons, NO disabled "لا أملك خبرة" button!
    const researchingView = renderSlot(
      { component: NeedsYouCard },
      { escalation: baseEsc, taskTitle: "Task Alpha", projectName: "Atlas", locale: "ar" },
      { pluginId: "command-center" },
    );
    expect(researchingView.container.textContent).toContain(
      "جاري تحليل المشكلة وتجهيز أفضل 3 حلول لك...",
    );
    expect(researchingView.container.querySelectorAll(".cc-solution-skeleton").length).toBe(3);
    expect(
      researchingView.queryByRole("button", { name: /لا أملك خبرة/ }),
    ).toBeNull();
    expect(researchingView.container.textContent).toContain(
      "أو اختر إجراءً سريعاً الآن دون انتظار البحث:",
    );
    researchingView.lifecycle.unmount();

    // 2. Idle: enabled clickable research help button
    const idleView = renderSlot(
      { component: NeedsYouCard },
      {
        escalation: { ...baseEsc, researchStatus: "idle" as const },
        taskTitle: "Task Alpha",
        projectName: "Atlas",
        locale: "ar",
      },
      { pluginId: "command-center" },
    );
    const researchBtn = idleView.getByRole("button", {
      name: "لا أملك خبرة — ابحث واقترح أفضل 3 حلول",
    }) as HTMLButtonElement;
    expect(researchBtn.disabled).toBe(false);
    idleView.lifecycle.unmount();
  });
});
