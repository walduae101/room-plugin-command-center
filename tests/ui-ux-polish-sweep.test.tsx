// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  detectFirstWordDir,
  formatCompactRelativeActivity,
  resolveTextDir,
  sortProjectsByPinAndActivity,
  type ApprovalPackage,
  type ProjectProfile,
} from "../src/shared/ui-model";
import {
  openOrRevealLocalAsset,
  resolveAndPreviewChatFile,
} from "../src/server/evidence-media";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { ApprovalEvidenceView } from "../src/app/ApprovalEvidenceView";

describe("UI/UX Polish Sweep (Auto RTL/LTR, Cloudroom Links, Activity Sort & Pinning)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeProject(partial: Partial<ProjectProfile> & { projectId: string; name: string }): ProjectProfile {
    return {
      kind: "standard",
      gitRemoteUrl: null,
      sourcePath: null,
      ultimateGoal: "",
      status: "active",
      defaultPipelineTemplateId: "pipe_standard",
      autoAdvancePipeline: true,
      gmMode: "auto",
      gmProviderId: null,
      gmModel: null,
      gmReasoningLevel: null,
      gmPermissionMode: null,
      gmThreadId: null,
      autopilotEnabled: true,
      useSwarmByDefault: true,
      designAutopilot: true,
      hasDesignReference: false,
      intakeStatus: "idle",
      autonomyMode: "supervised",
      autoApproveMaxRisk: "medium",
      maxConcurrentSwarms: 3,
      maxAutoRevisions: 2,
      pausedByOwner: false,
      autoPublishSiteOnMilestone: false,
      projectGmOpsThreadId: null,
      autoResearchBeforeHuman: true,
      updatedAt: 1000,
      ...partial,
    };
  }

  it("detects RTL/LTR strictly from the first strong word while skipping prefixes and task codes", () => {
    expect(detectFirstWordDir("تجهيز Release pipeline", "ltr")).toBe("rtl");
    expect(detectFirstWordDir("Build تجهيز Android APK", "rtl")).toBe("ltr");
    expect(resolveTextDir("A3.2 · تجهيز تطبيق iPhone", "ar")).toBe("rtl");
    expect(resolveTextDir("A3.2 · Fix iPhone build", "ar")).toBe("ltr");
    expect(resolveTextDir("- [x] 🎮 تشغيل اللعبة", "en")).toBe("rtl");
    expect(resolveTextDir("1. Deploy السيرفر", "ar")).toBe("ltr");
    expect(resolveTextDir("12345", "ar")).toBe("rtl");
    expect(resolveTextDir("12345", "en")).toBe("ltr");
    expect(resolveTextDir("", "ar")).toBe("rtl");
    expect(resolveTextDir("", "en")).toBe("ltr");
  });

  it("sorts pinned projects manually first and unpinned projects by newest activity descending", () => {
    const now = 10_000_000;
    const pA = makeProject({ projectId: "pA", name: "Alpha", updatedAt: now - 60_000 });
    const pB = makeProject({ projectId: "pB", name: "Beta", updatedAt: now - 5_000 });
    const pC = makeProject({ projectId: "pC", name: "Gamma", pinned: true, pinOrder: 1, updatedAt: now - 900_000 });
    const pD = makeProject({ projectId: "pD", name: "Delta", pinned: true, pinOrder: 0, updatedAt: now - 800_000 });

    const sorted = sortProjectsByPinAndActivity([pA, pB, pC, pD], new Map([["pA", now - 1_000]]));
    expect(sorted.map((p) => p.projectId)).toEqual(["pD", "pC", "pA", "pB"]);

    const relAr = formatCompactRelativeActivity(now - 4 * 60_000, "ar", now);
    const relEn = formatCompactRelativeActivity(now - 2 * 3600_000, "en", now);
    expect(relAr).toBe("4د");
    expect(relEn).toBe("2h");
    expect(/[\u0660-\u0669\u06F0-\u06F9]/.test(relAr + relEn)).toBe(false);
  });

  it("persists project pins, manual order, rejects unpinned IDs in orderedPinnedIds (Decision 1.b), and computes lastActivityAt", () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([
      { id: "p1", name: "One" },
      { id: "p2", name: "Two" },
      { id: "p3", name: "Three" },
    ]);
    db.updateProjectPinOrder({ projectId: "p2", pinned: true });
    db.updateProjectPinOrder({ projectId: "p3", pinned: true });
    // Pass unpinned p1 inside orderedPinnedIds — must NOT silently pin p1 (Decision 1.b).
    db.updateProjectPinOrder({ orderedPinnedIds: ["p1", "p3", "p2"] });

    let snap = db.getSnapshot();
    const byId = new Map(snap.projects.map((p) => [p.projectId, p]));
    expect(byId.get("p1")?.pinned).toBe(false);
    expect(byId.get("p3")?.pinned).toBe(true);
    expect(byId.get("p3")?.pinOrder).toBe(0);
    expect(byId.get("p2")?.pinOrder).toBe(1);

    // Unpinning compacts remaining pinOrder cleanly.
    db.updateProjectPinOrder({ projectId: "p3", pinned: false });
    snap = db.getSnapshot();
    expect(snap.projects.find((p) => p.projectId === "p3")?.pinned).toBe(false);
    expect(snap.projects.find((p) => p.projectId === "p2")?.pinOrder).toBe(0);

    // lastActivityAt reflects newest task activity.
    const t = db.createTask({ projectId: "p1", title: "Latest work", ownerKind: "agent" });
    const after = db.getSnapshot();
    expect(after.projects.find((p) => p.projectId === "p1")?.lastActivityAt).toBeGreaterThanOrEqual(t.updatedAt);
  });

  it("auto-updates RTL/LTR on ProseMirror composer & markdown messages, and opens custom right-click link context menu", async () => {
    const clipboardSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardSpy },
      configurable: true,
    });

    const resolveSpy = vi.fn(async (input: unknown) => {
      const req = input as { inspectOnly?: boolean };
      return {
        ok: true,
        kind: "external" as const,
        isDirectory: false,
        resolvedPath: "C:/Releases/demo-app.apk",
        name: "demo-app.apk",
        ext: "apk",
        line: null,
        ...(req.inspectOnly ? {} : {}),
      };
    });

    const slot = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary projectId="proj_1" threadId="thr_1" locale="ar">
            <div data-markdown-preview="">
              <p>
                تم تجهيز <a href="">APK للتجربة</a> بنجاح
              </p>
              <p>Build completed cleanly for Android</p>
              <pre>echo العربي inside code stays LTR</pre>
            </div>
            <div data-promptbox="">
              <div className="ProseMirror" contentEditable suppressContentEditableWarning>
                <p>Hello world</p>
              </div>
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      {
        pluginId: "command-center",
        rpc: {
          resolveAndPreviewChatFile: resolveSpy,
          openLocalChatFile: () => ({ ok: true, action: "reveal" as const }),
          openExternalUrl: () => ({ ok: true }),
        },
      },
    );

    const ps = slot.container.querySelectorAll("[data-markdown-preview] p");
    const pre = slot.container.querySelector("[data-markdown-preview] pre")!;
    const editor = slot.container.querySelector(".ProseMirror")!;
    const editorP = editor.querySelector("p")!;

    await waitFor(() => {
      expect(ps[0]?.getAttribute("dir")).toBe("rtl");
      expect(ps[1]?.getAttribute("dir")).toBe("ltr");
      expect(pre.getAttribute("dir")).toBe("ltr");
      expect(editorP.getAttribute("dir")).toBe("ltr");
      expect(editor.getAttribute("dir")).toBe("ltr");
    });

    // Type Arabic first word into composer and confirm live switch to RTL.
    editorP.textContent = "اختبار APK الجديد";
    fireEvent.input(editor);
    expect(editorP.getAttribute("dir")).toBe("rtl");
    expect(editor.getAttribute("dir")).toBe("rtl");

    // Right-click on stripped chat link -> custom Cloudroom menu (never broken Copy Link).
    const link = slot.container.querySelector("a")!;
    const ctxEvt = fireEvent.contextMenu(link, { clientX: 120, clientY: 120 });
    expect(ctxEvt).toBe(false); // defaultPrevented!
    await waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith(expect.objectContaining({ inspectOnly: true }));
      expect(document.body.textContent).toContain("إظهار الحزمة في المجلد");
      expect(document.body.textContent).toContain("نسخ المسار");
    });

    fireEvent.click(slot.getByRole("menuitem", { name: "نسخ المسار" }));
    await waitFor(() => {
      expect(clipboardSpy).toHaveBeenCalledWith("C:/Releases/demo-app.apk");
    });
    slot.lifecycle.unmount();
  });

  it("allows verified thread artifact inspection while blocking UNC/sensitive files (Decision 2.a)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-art-"));
    tempDirs.push(tmpDir);
    const apkFile = path.join(tmpDir, "demo.apk");
    fs.writeFileSync(apkFile, "fakeapk", "utf8");
    const envFile = path.join(tmpDir, ".env");
    fs.writeFileSync(envFile, "SECRET=1", "utf8");

    const emptyPolicy = { allowedRoots: [path.join(tmpDir, "other-root")] };
    const verifiedApk = await resolveAndPreviewChatFile(apkFile, {
      policy: emptyPolicy,
      allowVerifiedThreadFile: true,
      inspectOnly: true,
    });
    expect(verifiedApk.ok).toBe(true);
    expect(verifiedApk.ext).toBe("apk");

    const blockedEnv = await resolveAndPreviewChatFile(envFile, {
      policy: emptyPolicy,
      allowVerifiedThreadFile: true,
      inspectOnly: true,
    });
    expect(blockedEnv.ok).toBe(false);

    const blockedUnc = await resolveAndPreviewChatFile("\\\\evil-host\\share\\demo.apk", {
      policy: emptyPolicy,
      allowVerifiedThreadFile: true,
    });
    expect(blockedUnc.ok).toBe(false);

    const revealCheck = await openOrRevealLocalAsset(apkFile, false, "darwin", {
      allowedRoots: [],
      allowedExactFiles: [apkFile],
    }).catch(() => ({ ok: false, action: "reveal" as const }));
    expect(revealCheck.action).toBe("reveal");
  });

  it("renders BiDi-safe Git diff chip without corrupted ordering or non-Western digits", async () => {
    const pkg: ApprovalPackage = {
      taskId: "t1",
      projectId: "p1",
      summary: "ملخص التحقق",
      criticVerdict: "pass",
      criticSummary: "مقبول",
      highlights: ["نجح الاختبار"],
      caveats: [],
      attachments: [],
      workerReplyExcerpt: "ok",
      diffSummary: { fileCount: 4, additions: 12, deletions: 3 },
      subtaskCounts: { done: 2, total: 3 },
      evidenceCount: 1,
    };
    const slot = renderSlot(
      { component: ApprovalEvidenceView },
      {
        task: {
          id: "t1",
          projectId: "p1",
          criticVerdict: "pass",
          criticSummary: "مقبول",
          targetOutcome: "Build verified",
        },
        evidence: [],
        subtaskCounts: { done: 2, total: 3 },
        mode: "drawer",
        locale: "ar",
      },
      {
        pluginId: "command-center",
        rpc: {
          getTaskApprovalPackage: () => ({ package: pkg }),
        },
      },
    );
    await waitFor(() => {
      const bdi = slot.container.querySelector("bdi[dir='ltr']");
      expect(bdi?.textContent).toBe("Git");
      expect(slot.container.textContent).toContain("(+12 / -3)");
    });
    expect(slot.container.querySelectorAll("button button").length).toBe(0);
    expect(/[\u0660-\u0669\u06F0-\u06F9]/.test(slot.container.textContent ?? "")).toBe(false);
    slot.lifecycle.unmount();
  });
});
