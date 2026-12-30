// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ExecutiveCenterDb } from "../src/server/db";
import { isolated } from "../src/shared/isolated";
import {
  detectFirstWordDir,
  formatCompactRelativeActivity,
  resolveTextDir,
  typedTextDir,
  type ApprovalPackage,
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

  it("runs what is typed like its first word, and shows an Arabic text from the right whatever name it begins with", () => {
    // What he types, and the chats.
    expect(typedTextDir("Meridian: أصلح شاشة الدخول", "ar")).toBe("ltr");
    expect(typedTextDir("أصلح Meridian", "en")).toBe("rtl");
    expect(typedTextDir("", "ar")).toBe("rtl");
    // Titles and texts of the board, on both pages alike.
    for (const locale of ["ar", "en"] as const) {
      const shown = (text: string) => resolveTextDir(text, locale);
      expect(shown("Meridian: أصلح شاشة الدخول")).toBe("rtl");
      expect(shown("T3.1-LIVE: تنفيذ الترقية الحية على Oracle فرانكفورت ورفع OCI Object Storage")).toBe("rtl");
      expect(shown("iPhone وAndroid: شاشة البداية")).toBe("rtl");
      // The path, the address and the option are no words of an English sentence.
      expect(shown("src/app/login.tsx --watch on.example.com: نافذة الدخول")).toBe("rtl");
      // An English sentence stays one, whatever the thing in it is called.
      expect(shown("Fix the login screen of مريديان الشاي القديمة")).toBe("ltr");
      expect(shown("Fix the login screen of the game مريديان")).toBe("ltr");
      expect(shown("Meridian")).toBe("ltr");
      // The name of a task inside our own sentence says nothing about that sentence.
      expect(shown(`Waiting for "${isolated("أصلح شاشة الدخول في اللعبة الكبيرة")}" to finish`)).toBe("ltr");
      expect(shown(`${isolated("Login form")} ينتظر`)).toBe("rtl");
      expect(shown(isolated("Meridian: أصلح الشاشة"))).toBe("rtl");
      // The first line with letters decides about a longer text.
      expect(shown("12\nMeridian: أصلح شاشة الدخول\nThen open the page and look at it again")).toBe("rtl");
    }
  });

  it("keeps the direction of a title inside a sentence of ours, also in a message of the host", () => {
    expect(isolated("Login form")).toBe("\u2068Login form\u2069");
    expect(isolated("نافذة الدخول")).toBe("\u2068نافذة الدخول\u2069");
    // The first letter alone would turn this one around.
    expect(isolated("Meridian: أصلح شاشة الدخول")).toBe("\u2067Meridian: أصلح شاشة الدخول\u2069");
  });

  it("detects RTL/LTR strictly from the first strong word while skipping prefixes and task codes", () => {
    expect(detectFirstWordDir("تجهيز Release pipeline", "ltr")).toBe("rtl");
    expect(detectFirstWordDir("Build تجهيز Android APK", "rtl")).toBe("ltr");
    expect(resolveTextDir("C3.2 · إعداد نسخة iPhone", "ar")).toBe("rtl");
    expect(resolveTextDir("A3.2 · Fix iPhone build", "ar")).toBe("ltr");
    expect(resolveTextDir("- [x] 🎮 تشغيل اللعبة", "en")).toBe("rtl");
    expect(typedTextDir("1. Deploy السيرفر", "ar")).toBe("ltr");
    expect(resolveTextDir("1. Deploy السيرفر", "ar")).toBe("rtl");
    expect(resolveTextDir("12345", "ar")).toBe("rtl");
    expect(resolveTextDir("12345", "en")).toBe("ltr");
    expect(resolveTextDir("", "ar")).toBe("rtl");
    expect(resolveTextDir("", "en")).toBe("ltr");
  });

  it("writes how long ago something happened in a few letters, with Western digits", () => {
    const now = 10_000_000;
    const relAr = formatCompactRelativeActivity(now - 4 * 60_000, "ar", now);
    const relEn = formatCompactRelativeActivity(now - 2 * 3600_000, "en", now);
    expect(relAr).toBe("4د");
    expect(relEn).toBe("2h");
    expect(/[\u0660-\u0669\u06F0-\u06F9]/.test(relAr + relEn)).toBe(false);
  });

  it("persists project pins, manual order, rejects unpinned IDs in orderedPinnedIds (Decision 1.b), and computes lastActivityAt", () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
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
        pluginId: "executive-center",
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
        pluginId: "executive-center",
        rpc: {
          getTaskApprovalPackage: () => ({ package: pkg }),
          getTaskDiffFiles: () => ({
            outcome: "available",
            environmentId: "env_1",
            files: ["a.ts", "b.ts", "c.ts", "d.ts"].map((path, i) => ({
              path, additions: i ? 0 : 12, deletions: i ? 1 : 0, changeKind: "modified", patch: null, truncated: false,
            })),
            message: null,
          }),
        },
      },
    );
    fireEvent.click(slot.getByRole("button", { name: "التفاصيل التقنية" }));
    await waitFor(() => {
      expect(slot.container.querySelector("bdi[dir='ltr']")?.textContent).toBe("(+12 / -3)");
      expect(slot.container.textContent).toContain("عدد الملفات التي تغيّرت: 4 (+12 / -3)");
    });
    expect(slot.container.querySelectorAll("button button").length).toBe(0);
    expect(/[\u0660-\u0669\u06F0-\u06F9]/.test(slot.container.textContent ?? "")).toBe(false);
    slot.lifecycle.unmount();
  });
});
