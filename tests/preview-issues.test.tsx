// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import { buildTaskApprovalPackage } from "../src/server/evidence-extractor";
import {
  ApprovalEvidenceView,
  resetApprovalPackageCache,
} from "../src/app/ApprovalEvidenceView";
import { ProjectReferencesPanel } from "../src/app/ProjectReferencesPanel";
import type { EvidenceItem, ProjectReferenceImage } from "../src/shared/ui-model";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-preview-ui-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetApprovalPackageCache();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("preview DB registered paths & relative resolution", () => {
  it("registers evidence paths (resolving relative paths), reference images, and design previewPaths", async () => {
    const projDir = makeTmpDir();
    const qaDir = path.join(projDir, ".gm", "qa");
    fs.mkdirSync(qaDir, { recursive: true });
    const relReport = path.join(qaDir, "report.md");
    fs.writeFileSync(relReport, "# OK\nAll checks passed", "utf8");
    const absShot = path.join(makeTmpDir(), "shot.png");
    fs.writeFileSync(absShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const rawDb = new Database(":memory:");
    const db = new CommandCenterDb(rawDb);
    db.syncProjects([{ id: "proj_prev", name: "PreviewTest", sources: [{ path: projDir, isDefault: true }] }]);
    const task = db.createTask({
      projectId: "proj_prev",
      title: "Preview check",
    });
    db.updateTask(task.id, { stage: "review" }, "owner");

    db.addEvidence({
      taskId: task.id,
      kind: "report",
      summary: "Relative and external evidence",
      attachments: [
        {
          id: "att_rel",
          kind: "report",
          label: "report.md",
          path: ".gm/qa/report.md",
          url: null,
          mimeType: "text/markdown",
          sizeBytes: null,
          caption: "",
        },
        {
          id: "att_abs",
          kind: "image",
          label: "shot.png",
          path: absShot,
          url: null,
          mimeType: "image/png",
          sizeBytes: 8,
          caption: "",
        },
      ],
    });
    const refPath = path.join(projDir, "ref.png");
    fs.writeFileSync(refPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    db.addProjectReferenceImage({
      projectId: "proj_prev",
      kind: "image",
      label: "Reference",
      filePath: refPath,
      mimeType: "image/png",
    });
    const designPath = path.join(projDir, "opt1.png");
    fs.writeFileSync(designPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    db.askDecision({
      projectId: "proj_prev",
      taskId: task.id,
      prompt: "Pick UI",
      choices: ["Option A"],
      category: "design",
      designOptions: [
        {
          id: "opt_a",
          title: "Option A",
          concept: "Clean",
          layout: "Grid",
          palette: ["#0ea5e9"],
          uxStrengths: "Clear",
          tradeoffs: "",
          tags: [],
          recommended: true,
          previewPath: designPath,
        },
      ],
    });

    const split = db.getRegisteredMediaAndEvidencePathsSplit();
    const registered = split.allPaths;
    expect(registered.some((p) => p.toLowerCase() === path.resolve(relReport).toLowerCase())).toBe(true);
    expect(registered.some((p) => p.toLowerCase() === path.resolve(absShot).toLowerCase())).toBe(true);
    expect(registered.some((p) => p.toLowerCase() === path.resolve(refPath).toLowerCase())).toBe(true);
    // [P0-1]: design previewPaths live strictly in imagePaths (never text allowlist)
    expect(registered.some((p) => p.toLowerCase() === path.resolve(designPath).toLowerCase())).toBe(false);
    expect(split.imagePaths.some((p) => p.toLowerCase() === path.resolve(designPath).toLowerCase())).toBe(true);

    const mockRoom = {
      sdk: {
        projects: { get: async () => ({ sources: [{ path: projDir, isDefault: true }] }) },
        threads: { output: async () => ({ output: "" }) },
        environments: { get: async () => null, diffFiles: async () => ({ files: [] }) },
      },
    } as unknown as Parameters<typeof buildTaskApprovalPackage>[0];

    const pkg = await buildTaskApprovalPackage(mockRoom, db, task.id);
    const resolvedReportAtt = pkg.attachments.find((a) => a.id === "att_rel");
    expect(resolvedReportAtt?.path).toBeTruthy();
    expect(path.isAbsolute(resolvedReportAtt!.path!)).toBe(true);
    expect(resolvedReportAtt!.path!.toLowerCase()).toBe(fs.realpathSync(relReport).toLowerCase());
    rawDb.close();
  });
});

describe("ApprovalEvidenceView & ProjectReferencesPanel previews", () => {
  const twoImgEvidence: EvidenceItem[] = [
    {
      id: "ev_1",
      taskId: "task_prev_1",
      subtaskId: null,
      authorSeatId: null,
      kind: "report",
      summary: "Two screenshots",
      details: "",
      highlights: [],
      caveats: [],
      createdAt: 1,
      attachments: [
        {
          id: "img_a",
          kind: "image",
          label: "home-android.png",
          path: "C:\\shots\\home-android.png",
          url: null,
          mimeType: "image/png",
          sizeBytes: 2048,
          caption: "",
        },
        {
          id: "img_b",
          kind: "image",
          label: "map-android.png",
          path: "C:\\shots\\map-android.png",
          url: null,
          mimeType: "image/png",
          sizeBytes: 4096,
          caption: "",
        },
      ],
    },
  ];

  it("shows exact HTTP failure reason, supports Retry with cache-buster, and resets failedMedia on task switch", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 403 }),
    );
    const baseTask = {
      id: "task_prev_1",
      projectId: "proj_1",
      criticVerdict: "pass" as const,
      criticSummary: "OK",
      targetOutcome: "Verify",
    };

    const view = renderSlot(
      {
        component: () => (
          <ApprovalEvidenceView
            task={baseTask}
            evidence={twoImgEvidence}
            mode="card"
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          getTaskApprovalPackage: async () => ({
            package: {
              taskId: baseTask.id,
              projectId: baseTask.projectId,
              summary: "OK",
              criticVerdict: "pass",
              criticSummary: "OK",
              highlights: [],
              caveats: [],
              attachments: twoImgEvidence[0]!.attachments,
              workerReplyExcerpt: "",
              diffSummary: null,
              subtaskCounts: { done: 0, total: 0 },
              evidenceCount: 1,
            },
          }),
        },
      },
    );

    const w = within(view.container);
    const firstImg = w.getByAltText("home-android.png") as HTMLImageElement;
    fireEvent.error(firstImg);

    await waitFor(() => {
      expect(w.getByText("الوصول للملف محظور أمنياً")).toBeTruthy();
    });

    const retryBtn = w.getByRole("button", { name: "إعادة المحاولة" });
    fireEvent.click(retryBtn);
    await waitFor(() => {
      const retriedImg = w.getByAltText("home-android.png") as HTMLImageElement;
      expect(retriedImg.getAttribute("src")).toContain("&r=1");
    });

    // Fail again, then switch task id inside the same mount -> failedMedia must reset cleanly
    fireEvent.error(w.getByAltText("home-android.png"));
    await waitFor(() => {
      expect(w.getByText("تعذّر عرض الصورة")).toBeTruthy();
    });

    let switchTask: ((id: string) => void) | null = null;
    const secondTask = { ...baseTask, id: "task_prev_2" };
    view.lifecycle.unmount();

    const React = await import("react");
    function StatefulHarness() {
      const [tid, setTid] = React.useState(baseTask.id);
      switchTask = setTid;
      return (
        <ApprovalEvidenceView
          task={{ ...baseTask, id: tid }}
          evidence={twoImgEvidence}
          mode="card"
          locale="ar"
        />
      );
    }
    const view2 = renderSlot(
      { component: StatefulHarness },
      {},
      {
        rpc: {
          getTaskApprovalPackage: async (args: unknown) => ({
            package: {
              taskId: (args as { taskId: string }).taskId,
              projectId: baseTask.projectId,
              summary: "OK",
              criticVerdict: "pass",
              criticSummary: "OK",
              highlights: [],
              caveats: [],
              attachments: twoImgEvidence[0]!.attachments,
              workerReplyExcerpt: "",
              diffSummary: null,
              subtaskCounts: { done: 0, total: 0 },
              evidenceCount: 1,
            },
          }),
        },
      },
    );
    const w2 = within(view2.container);
    fireEvent.error(w2.getByAltText("home-android.png"));
    await waitFor(() => {
      expect(w2.getByText("تعذّر عرض الصورة")).toBeTruthy();
    });
    switchTask!(secondTask.id);
    await waitFor(() => {
      expect(w2.getByAltText("home-android.png")).toBeTruthy();
      expect(w2.queryByText("تعذّر عرض الصورة")).toBeNull();
    });
    view2.lifecycle.unmount();
  });

  it("renders Lightbox in document.body via Portal with RTL arrow nav, 100% zoom toggle, and filmstrip", async () => {
    const baseTask = {
      id: "task_lb_1",
      projectId: "proj_1",
      criticVerdict: "pass" as const,
      criticSummary: "OK",
      targetOutcome: "Verify",
    };

    const view = renderSlot(
      {
        component: () => (
          <ApprovalEvidenceView
            task={baseTask}
            evidence={twoImgEvidence}
            mode="card"
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          getTaskApprovalPackage: async () => ({
            package: {
              taskId: baseTask.id,
              projectId: baseTask.projectId,
              summary: "OK",
              criticVerdict: "pass",
              criticSummary: "OK",
              highlights: [],
              caveats: [],
              attachments: twoImgEvidence[0]!.attachments,
              workerReplyExcerpt: "",
              diffSummary: null,
              subtaskCounts: { done: 0, total: 0 },
              evidenceCount: 1,
            },
          }),
        },
      },
    );

    const w = within(view.container);
    fireEvent.click(w.getByRole("button", { name: "تكبير صورة home-android.png" }));
    const dialog = within(document.body).getByRole("dialog", { name: "home-android.png" });
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByText("1/2")).toBeTruthy();

    // RTL: ArrowLeft moves to Next (2/2)
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => {
      const nextDialog = within(document.body).getByRole("dialog", { name: "map-android.png" });
      expect(within(nextDialog).getByText("2/2")).toBeTruthy();
    });

    // Zoom toggle 100% -> ملاءمة للشاشة
    const nextDialog = within(document.body).getByRole("dialog", { name: "map-android.png" });
    const zoomBtn = within(nextDialog).getByRole("button", { name: "100%" });
    fireEvent.click(zoomBtn);
    expect(within(nextDialog).getByRole("button", { name: "ملاءمة للشاشة" })).toBeTruthy();

    // Filmstrip click back to first image
    const tabs = within(nextDialog).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    fireEvent.click(tabs[0]!);
    await waitFor(() => {
      expect(within(document.body).getByRole("dialog", { name: "home-android.png" })).toBeTruthy();
    });
    view.lifecycle.unmount();
  });

  it("renders ProjectReferencesPanel Portal Lightbox and Retry fallback on error", async () => {
    const refs: ProjectReferenceImage[] = [
      {
        id: "ref_1",
        projectId: "proj_1",
        kind: "image",
        label: "Brand Spec",
        filePath: "C:\\refs\\brand.png",
        mimeType: "image/png",
        createdAt: 1,
      },
    ];
    const view = renderSlot(
      {
        component: () => (
          <ProjectReferencesPanel projectId="proj_1" references={refs} locale="ar" />
        ),
      },
      {},
      { rpc: {} },
    );

    const w = within(view.container);
    const img = w.getByAltText("Brand Spec");
    fireEvent.error(img);
    await waitFor(() => {
      expect(w.getByText("تعذّر عرض الصورة")).toBeTruthy();
    });
    fireEvent.click(w.getByRole("button", { name: "إعادة المحاولة" }));
    await waitFor(() => {
      expect((w.getByAltText("Brand Spec") as HTMLImageElement).getAttribute("src")).toContain("&r=1");
    });

    fireEvent.click(w.getByRole("button", { name: "تكبير" }));
    const dialog = within(document.body).getByRole("dialog", { name: "Brand Spec" });
    expect(dialog.parentElement).toBe(document.body);
    expect(within(dialog).getByRole("button", { name: "100%" })).toBeTruthy();
    view.lifecycle.unmount();
  });
});
