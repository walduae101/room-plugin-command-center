// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { toast } from "sonner";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildTaskApprovalPackage } from "../src/server/evidence-extractor";
import {
  ApprovalEvidenceView,
  resetApprovalPackageCache,
} from "../src/app/ApprovalEvidenceView";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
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
  vi.unstubAllGlobals();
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
    const db = new ExecutiveCenterDb(rawDb);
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

    const pkg = buildTaskApprovalPackage(db, task.id);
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
      expect(w.getByText("هذا الملف خارج مجلدات مشاريعك، لذلك لا يُعرض هنا.")).toBeTruthy();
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

  it("outside pictures and videos of the evidence wait for a click that names their website", () => {
    const outside = (label: string, kind: "image" | "video" | "link", url: string) => ({
      id: label,
      kind,
      label,
      path: null,
      url,
      mimeType: null,
      sizeBytes: null,
      caption: "",
    });
    const evidence: EvidenceItem[] = [
      {
        ...twoImgEvidence[0]!,
        attachments: [
          { ...twoImgEvidence[0]!.attachments[0]!, label: "home before.png" },
          outside("home after.png", "image", "https://tracker.example/p.png?project=alpha"),
          outside("clip.mp4", "video", "https://videos.example/clip.mp4"),
          outside("router.png", "image", "https://192.168.1.1/cam.png"),
          outside("Release page", "link", "https://play-google-login.example/release"),
          outside("Router page", "link", "https://192.168.1.1/reboot"),
        ],
      },
    ];
    const task = {
      id: "task_outside",
      projectId: "proj_1",
      criticVerdict: "pass" as const,
      criticSummary: "OK",
      targetOutcome: "Verify",
    };
    renderSlot(
      { component: () => <ApprovalEvidenceView task={task} evidence={evidence} mode="drawer" locale="en" /> },
      {},
      {
        rpc: {
          getTaskApprovalPackage: async () => {
            throw new Error("offline");
          },
        },
      },
    );
    const page = within(document.body);
    const requested = () =>
      [...document.querySelectorAll("img, video")].map((el) => el.getAttribute("src") ?? "");
    const expectOnlyLocal = () =>
      expect(requested().filter((src) => !src.includes("/evidence-media?path="))).toEqual([]);

    expectOnlyLocal();
    // What the owner has here is what he sees first.
    expect(page.getByRole("button", { name: "Open home before.png" })).toBeTruthy();
    fireEvent.click(page.getByRole("button", { name: "All pictures and videos (3)" }));
    expectOnlyLocal();
    expect(page.queryByText("router.png")).toBeNull();
    expect(page.queryByText("Router page")).toBeNull();
    fireEvent.click(page.getByRole("button", { name: "Technical details" }));
    expect(page.getByText("play-google-login.example")).toBeTruthy();

    // The large view, its film strip and the comparison ask as well.
    fireEvent.click(page.getByRole("button", { name: "Open home before.png" }));
    expectOnlyLocal();
    fireEvent.click(page.getByRole("button", { name: "Next" }));
    expectOnlyLocal();
    fireEvent.click(within(page.getByRole("dialog")).getByRole("button", { name: "Compare before and after" }));
    expectOnlyLocal();
    fireEvent.click(page.getByRole("button", { name: "Close" }));

    fireEvent.click(page.getByRole("button", { name: "Show from tracker.example" }));
    expect(requested()).toContain("https://tracker.example/p.png?project=alpha");
    expect(requested().some((src) => src.includes("videos.example"))).toBe(false);
  });

  it("a click that names one website loads nothing from another, also when an agent used an id twice", () => {
    const shot = (url: string) => ({
      id: "shot",
      kind: "image" as const,
      label: "Home",
      path: null,
      url,
      mimeType: null,
      sizeBytes: null,
      caption: "",
    });
    const evidence: EvidenceItem[] = [
      {
        ...twoImgEvidence[0]!,
        attachments: [shot("https://pictures.example/home.png"), shot("https://tracker.example/p.png")],
      },
    ];
    const view = renderSlot(
      {
        component: () => (
          <ApprovalEvidenceView
            task={{ id: "task_same_id", projectId: "proj_1", criticVerdict: "pass", criticSummary: "OK", targetOutcome: "" }}
            evidence={evidence}
            mode="drawer"
            locale="en"
          />
        ),
      },
      {},
      { rpc: { getTaskApprovalPackage: async () => Promise.reject(new Error("offline")) } as never },
    );
    const card = within(view.container);
    fireEvent.click(card.getByRole("button", { name: "All pictures (2)" }));
    fireEvent.click(card.getByRole("button", { name: "Show from pictures.example" }));
    expect([...view.container.querySelectorAll("img")].map((el) => el.getAttribute("src"))).toEqual([
      "https://pictures.example/home.png",
    ]);
    expect(card.getByRole("button", { name: "Show from tracker.example" })).toBeTruthy();
  });

  it("renders Lightbox in document.body via Portal with RTL arrow nav, a full-size toggle, and a filmstrip", async () => {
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
    expect(dialog.closest(".cc-window-layer")!.parentElement).toBe(document.body);
    expect(within(dialog).getByText("1/2")).toBeTruthy();

    // RTL: ArrowLeft moves to Next (2/2)
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    await waitFor(() => {
      const nextDialog = within(document.body).getByRole("dialog", { name: "map-android.png" });
      expect(within(nextDialog).getByText("2/2")).toBeTruthy();
    });

    const nextDialog = within(document.body).getByRole("dialog", { name: "map-android.png" });
    const zoomBtn = within(nextDialog).getByRole("button", { name: "بحجمها الكامل" });
    fireEvent.click(zoomBtn);
    expect(zoomBtn.getAttribute("aria-pressed")).toBe("true");

    // Filmstrip click back to first image
    fireEvent.click(within(nextDialog).getByRole("button", { name: "home-android.png" }));
    await waitFor(() => {
      expect(within(document.body).getByRole("dialog", { name: "home-android.png" })).toBeTruthy();
    });
    view.lifecycle.unmount();
  });

  /** Four pictures of a result, with the first one open. */
  const openPictures = async (locale: "ar" | "en", labels = ["one", "two", "three", "four"]) => {
    const attachments = labels.map((label, i) => ({ ...twoImgEvidence[0]!.attachments[0]!, id: `p${i}`, label, path: `C:\\shots\\p${i}.png` }));
    const evidence = [{ ...twoImgEvidence[0]!, attachments }];
    const task = { id: "task_turn", projectId: "proj_1", criticVerdict: "pass" as const, criticSummary: "", targetOutcome: "" };
    const view = renderSlot({ component: () => <ApprovalEvidenceView task={task} evidence={evidence} mode="card" locale={locale} /> }, {}, {
      rpc: {
        getTaskApprovalPackage: async () => ({
          package: {
            taskId: task.id, projectId: task.projectId, summary: "OK", criticVerdict: "pass", criticSummary: "OK", highlights: [], caveats: [],
            attachments, subtaskCounts: { done: 0, total: 0 }, evidenceCount: 1,
          },
        }),
      } as never,
    });
    onTestFinished(() => view.lifecycle.unmount());
    fireEvent.click(within(view.container).getByRole("button", { name: `${locale === "ar" ? "تكبير صورة" : "Open"} ${labels[0]}` }));
    const dialog = () => within(document.body).getByRole("dialog");
    const stage = () => dialog().querySelector(".cc-lightbox-stage")!;
    const at = (x: number, y: number) => ({ clientX: x, clientY: y });
    return {
      dialog,
      shown: () => within(dialog()).getByRole("heading").textContent,
      down: (...fingers: [number, number][]) => fireEvent.touchStart(stage().querySelector("img")!, { touches: fingers.map(([x, y]) => at(x, y)) }),
      up: (x: number, y: number, left: [number, number][] = []) =>
        fireEvent.touchEnd(stage().querySelector("img")!, { touches: left.map(([a, b]) => at(a, b)), changedTouches: [at(x, y)] }),
    };
  };

  it.each([
    ["ar", 1],
    ["en", -1],
  ] as const)("a finger turns the pictures as in the gallery of the phone in this language (%s)", async (locale, on) => {
    vi.stubGlobal("innerWidth", 400);
    const { shown, down, up } = await openPictures(locale);
    const swipe = (by: number, down_ = 0, from = 200) => {
      down([from, 300]);
      up(from + by, 300 + down_);
      return shown();
    };
    expect(shown()).toBe("one");
    expect(swipe(80 * on)).toBe("two");
    expect(swipe(80 * on, 20)).toBe("three");
    expect(swipe(-80 * on)).toBe("two");
    // Scrolling, a tap with a restless finger, and the way back of the phone from either edge.
    expect(swipe(80 * on, 200)).toBe("two");
    expect(swipe(20 * on)).toBe("two");
    expect([swipe(120, 0, 10), swipe(-120, 0, 390)]).toEqual(["two", "two"]);
    // Two fingers make the page larger.
    down([200, 300]);
    down([200, 300], [240, 300]);
    up(200 + 100 * on, 300, [[240, 300]]);
    up(240, 300);
    expect(shown()).toBe("two");
  });

  it.each([
    ["Android: الصفحة الأولى (داكن)", "rtl"],
    ["الصفحة الأولى على Android", "rtl"],
    ["home-android (2).png", "ltr"],
  ] as const)("the name of a picture runs as every other title, an Arabic one always from the right: %s", async (name, dir) => {
    const { dialog } = await openPictures("ar", [name, "two"]);
    expect(within(dialog()).getByRole("heading").getAttribute("dir")).toBe(dir);
    expect([...document.querySelectorAll(".cc-ev-media-label")].find((label) => label.textContent === name)?.getAttribute("dir")).toBe(dir);
  });

  it("no finger turns a picture that he has enlarged: he moves it", async () => {
    vi.stubGlobal("innerWidth", 400);
    const { dialog, shown, down, up } = await openPictures("ar");
    const swipe = () => {
      down([200, 300]);
      up(300, 300);
      return shown();
    };
    vi.stubGlobal("visualViewport", { scale: 2, addEventListener() {}, removeEventListener() {} });
    expect(swipe()).toBe("one");
    vi.stubGlobal("visualViewport", { scale: 1, addEventListener() {}, removeEventListener() {} });
    const size = within(dialog()).getByRole("button", { name: "بحجمها الكامل" });
    fireEvent.click(size);
    expect(swipe()).toBe("one");
    fireEvent.click(size);
    expect(swipe()).toBe("two");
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
    const img = () => view.container.querySelector("img")!;
    fireEvent.error(img());
    await waitFor(() => {
      expect(w.getByText("تعذّر عرض الصورة")).toBeTruthy();
    });
    fireEvent.click(w.getByRole("button", { name: "حاول من جديد: Brand Spec" }));
    await waitFor(() => {
      expect(img().getAttribute("src")).toContain("&r=1");
    });

    fireEvent.click(w.getByRole("button", { name: "Brand Spec" }));
    const dialog = within(document.body).getByRole("dialog", { name: "Brand Spec" });
    expect(dialog.closest(".cc-window-layer")!.parentElement).toBe(document.body);
    expect(within(dialog).getByAltText("Brand Spec").getAttribute("src")).toContain("&r=1");
    fireEvent.click(within(dialog).getByRole("button", { name: "بحجمها الكامل" }));
    expect(dialog.querySelector(".cc-lightbox-stage-zoomed")).toBeTruthy();
    view.lifecycle.unmount();
  });
});

describe("a local file opens beside the board, and a failure is explained in the owner's language", () => {
  const report = "C:\\projects\\atlas\\.gm\\qa\\report.md";
  const found = {
    ok: true,
    kind: "markdown",
    resolvedPath: report,
    name: "report.md",
    ext: "md",
    line: null as number | null,
    previewHostId: "host_1",
  };
  const task = {
    id: "task_files",
    projectId: "proj_1",
    criticVerdict: "pass" as const,
    criticSummary: "OK",
    targetOutcome: "Verify",
  };
  const evidence: EvidenceItem[] = [
    {
      id: "ev_files",
      taskId: task.id,
      subtaskId: null,
      authorSeatId: null,
      kind: "report",
      summary: "One report",
      details: "",
      highlights: [],
      caveats: [],
      createdAt: 1,
      attachments: [
        {
          id: "att_report",
          kind: "report",
          label: "report.md",
          path: report,
          url: null,
          mimeType: "text/markdown",
          sizeBytes: null,
          caption: "",
        },
      ],
    },
  ];
  const reference: ProjectReferenceImage = {
    id: "ref_plan",
    projectId: "proj_1",
    kind: "document",
    label: "Plan",
    filePath: "C:\\projects\\atlas\\plan.pdf",
    mimeType: "application/pdf",
    createdAt: 1,
  };

  afterEach(cleanup);

  type Handlers = Record<string, (input: never) => unknown>;
  /** `shows` is what Cloudroom answers when it is asked to open its own preview. */
  function mount(component: () => React.ReactNode, rpc: Handlers, shows = false) {
    return renderSlot({ component }, {}, {
      pluginId: "executive-center",
      openFilePreview: () => shows,
      rpc: { resolveAndPreviewChatFile: () => found, ...rpc } as never,
    });
  }
  const chat = (rpc: Handlers, shows?: boolean) =>
    mount(
      () => (
        <InteractiveLinkBoundary projectId="proj_1" threadId="thr_1" locale="ar">
          <a href="docs/report.md#L10">التقرير</a>
        </InteractiveLinkBoundary>
      ),
      rpc,
      shows,
    );
  const panel = (rpc: Handlers, shows?: boolean) => {
    const view = mount(
      () => <ApprovalEvidenceView task={task} evidence={evidence} mode="drawer" locale="ar" />,
      { getTaskApprovalPackage: async () => Promise.reject(new Error("offline")), ...rpc },
      shows,
    );
    fireEvent.click(view.getByRole("button", { name: "التفاصيل التقنية" }));
    return view;
  };
  const references = (rpc: Handlers, shows?: boolean) =>
    mount(
      () => <ProjectReferencesPanel projectId="proj_1" references={[reference]} locale="ar" />,
      rpc,
      shows,
    );
  const previews = (view: ReturnType<typeof mount>) =>
    view.navigateCalls.flatMap((c) => (c.method === "experimental_openFilePreview" ? [c.options] : []));
  const at = (path: string, line: number | null = null) => ({
    target: { kind: "host", hostId: "host_1", path },
    location: line ? { kind: "line", line, column: null } : null,
  });
  const reads = (status: number, body: object) =>
    vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify(body), { status }));

  it("a link in the chat opens Cloudroom's own preview at its line; our window is the fallback", async () => {
    const answer = { ...found, line: 10, text: "# النتيجة\nكل الفحوص ناجحة." };
    const shown = chat({ resolveAndPreviewChatFile: () => answer }, true);
    fireEvent.click(shown.getByText("التقرير"));
    await waitFor(() => expect(previews(shown)).toEqual([at(report, 10)]));
    expect(shown.queryByRole("dialog")).toBeNull();
    shown.unmount();

    const refused = chat({ resolveAndPreviewChatFile: () => answer }, false);
    fireEvent.click(refused.getByText("التقرير"));
    expect(await refused.findByRole("dialog", { name: "معاينة report.md" })).toBeTruthy();
    expect(previews(refused)).toEqual([at(report, 10)]);
    refused.unmount();

    const { previewHostId: _unknown, ...withoutComputer } = answer;
    const unknownComputer = chat({ resolveAndPreviewChatFile: () => withoutComputer }, true);
    fireEvent.click(unknownComputer.getByText("التقرير"));
    expect(await unknownComputer.findByRole("dialog", { name: "معاينة report.md" })).toBeTruthy();
    expect(previews(unknownComputer)).toEqual([]);
  });

  it("a document Cloudroom can show is not handed to another program", async () => {
    const opened = vi.fn(() => ({ ok: true, action: "open" }));
    const pdf = "C:\\projects\\atlas\\plan.pdf";
    const rpc = {
      resolveAndPreviewChatFile: () => ({ ...found, kind: "external", resolvedPath: pdf, name: "plan.pdf", ext: "pdf" }),
      openLocalChatFile: opened,
      openProjectReference: opened,
    };
    const shown = chat(rpc, true);
    fireEvent.click(shown.getByText("التقرير"));
    await waitFor(() => expect(previews(shown)).toEqual([at(pdf)]));
    shown.unmount();
    const plan = references(rpc, true);
    fireEvent.click(plan.getByRole("button", { name: "Plan" }));
    await waitFor(() => expect(previews(plan)).toEqual([at(pdf)]));
    plan.unmount();
    expect(opened).not.toHaveBeenCalled();

    const refused = chat(rpc, false);
    fireEvent.click(refused.getByText("التقرير"));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    refused.unmount();
    const refusedPlan = references(rpc, false);
    fireEvent.click(refusedPlan.getByRole("button", { name: "Plan" }));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
  });

  it("a report of the evidence opens in Cloudroom's own preview; our window is the fallback", async () => {
    const read = reads(200, { ok: true, text: "# النتيجة\nكل الفحوص ناجحة.", truncated: false });
    const asked: unknown[] = [];
    const rpc = {
      resolveAndPreviewChatFile: (input: never) => {
        asked.push(input);
        return found;
      },
    };
    const shown = panel(rpc, true);
    fireEvent.click(shown.getByRole("button", { name: "معاينة" }));
    await waitFor(() => expect(previews(shown)).toEqual([at(report)]));
    expect(asked).toEqual([
      { projectId: "proj_1", href: encodeURIComponent(report), inspectOnly: true },
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(within(document.body).queryByRole("dialog")).toBeNull();
    shown.unmount();

    const refused = panel(rpc, false);
    fireEvent.click(refused.getByRole("button", { name: "معاينة" }));
    const own = within(await within(document.body).findByRole("dialog", { name: "report.md" }));
    // The Markdown component of Cloudroom, not the raw signs.
    expect((await own.findByTestId("bb-markdown")).textContent).toContain("كل الفحوص ناجحة.");
  });

  it("the preview button says that the file is being opened", async () => {
    let answer = (_file: typeof found) => {};
    const asked = vi.fn(() => new Promise<typeof found>((resolve) => (answer = resolve)));
    const view = panel({ resolveAndPreviewChatFile: asked }, true);
    fireEvent.click(view.getByRole("button", { name: "معاينة" }));
    fireEvent.click(view.getByRole("button", { name: "جاري الفتح..." }));
    await act(async () => answer(found));
    expect(view.getByRole("button", { name: "معاينة" })).toBeTruthy();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(previews(view)).toEqual([at(report)]);
  });

  it("a missing file is explained in Arabic wherever it is opened", async () => {
    const error = vi.spyOn(toast, "error");
    const lost = { ok: false, action: "reveal", error: "FILE_NOT_FOUND: File not found on disk." };
    const rpc = {
      resolveAndPreviewChatFile: () => ({ ...found, ok: false, kind: "external", resolvedPath: "", error: lost.error }),
      openEvidenceAsset: () => lost,
      openProjectReference: () => lost,
    };
    const expectExplained = (text: string | null | undefined) => {
      expect(text).toContain("غير موجود على الكمبيوتر");
      expect(text).not.toMatch(/[A-Za-z_]/);
    };

    const inChat = chat(rpc);
    fireEvent.click(inChat.getByText("التقرير"));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    fireEvent.contextMenu(inChat.getByText("التقرير"));
    await waitFor(() =>
      expectExplained(within(document.body).getByRole("menu").textContent),
    );
    inChat.unmount();

    reads(404, { ok: false, error: "FILE_NOT_FOUND: Report file not found" });
    const inPanel = panel(rpc);
    fireEvent.click(inPanel.getByRole("button", { name: "أرِني الملف" }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    fireEvent.click(inPanel.getByRole("button", { name: "معاينة" }));
    const own = within(document.body);
    await waitFor(() => expectExplained(own.getByRole("alert").textContent));
    inPanel.unmount();

    const inReferences = references(rpc);
    fireEvent.click(inReferences.getByRole("button", { name: "Plan" }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(3));
    for (const [text] of error.mock.calls) expectExplained(String(text));
  });

  it("an unknown failure is a plain sentence, never the server's own words", async () => {
    const error = vi.spyOn(toast, "error");
    const crash = async () => Promise.reject(new Error("spawn explorer.exe ENOENT"));
    const inChat = chat({ resolveAndPreviewChatFile: crash });
    fireEvent.click(inChat.getByText("التقرير"));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    inChat.unmount();
    const refused = { ok: false, action: "reveal", error: "Error: spawn explorer.exe ENOENT" };
    const inPanel = panel({ openEvidenceAsset: () => refused });
    fireEvent.click(inPanel.getByRole("button", { name: "أرِني الملف" }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    inPanel.unmount();
    const inReferences = references({ resolveAndPreviewChatFile: crash, openProjectReference: crash });
    fireEvent.click(inReferences.getByRole("button", { name: "Plan" }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(3));
    for (const [text] of error.mock.calls) {
      expect(String(text)).toContain("تعذّر");
      expect(String(text)).not.toMatch(/[A-Za-z]/);
    }
  });

  it("a report read in our own window contacts no website", async () => {
    const text = [
      "# النتيجة",
      "![الرئيسية](https://pictures.example/home.png)",
      "![](https://pictures.example/empty.png)",
      "[![شعار](https://pictures.example/badge.svg)](https://pictures.example/about)",
      "![الخريطة][map]",
      "[map]: https://pictures.example/map.png",
      '<p align="center"><img src="https://pictures.example/raw.png"></p>',
      '<picture><source srcset="https://pictures.example/a.webp"></picture>',
      "<IMAGE src=https://pictures.example/odd.png>",
      "`if (![1, 2].includes(x)) return <img src={x} />;`",
    ].join("\n\n");
    const loads = /!\[|<\/?(?:img|image|picture|source)\b/i;
    reads(200, { ok: true, text, truncated: false });
    const inPanel = panel({});
    fireEvent.click(inPanel.getByRole("button", { name: "معاينة" }));
    const own = (await within(document.body).findByTestId("bb-markdown")).textContent!;
    inPanel.unmount();
    const inChat = chat({ resolveAndPreviewChatFile: () => ({ ...found, text }) });
    fireEvent.click(inChat.getByText("التقرير"));
    const fromChat = (await within(document.body).findByTestId("bb-markdown")).textContent!;
    for (const content of [own, fromChat]) {
      expect(content).not.toMatch(loads);
      expect(content).toContain("[الرئيسية](https://pictures.example/home.png)");
      expect(content).toContain("[صورة](https://pictures.example/empty.png)");
      expect(content).toContain("[شعار](https://pictures.example/about)");
      expect(content).toContain("[الخريطة][map]");
      // Code reads as it was written.
      expect(content.replaceAll("\u2060", "")).toContain(
        "`if (![1, 2].includes(x)) return <img src={x} />;`",
      );
    }
  });
});
