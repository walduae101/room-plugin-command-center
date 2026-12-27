// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { CommandCenterDb } from "../src/server/db";
import {
  buildEvidenceMediaResponse,
  findRecoveredChatLinkMatch,
  isPathWithinPolicy,
  isSafeAbsoluteLocalPath,
  isSensitiveLocalFile,
  resolveAndPreviewChatFile,
} from "../src/server/evidence-media";
import { registerCommandCenterHttpRoutes } from "../src/server/http-routes";
import { ProjectIconCache, findProjectIcon, type ProjectIconAsset } from "../src/server/project-icons";
import {
  maybeCompactThreadContext,
  resetContextCompactionCooldownForTest,
} from "../src/server/context-hygiene";
import { rpcContract } from "../src/server/rpc-contract";
import { detectFirstWordDir } from "../src/shared/ui-model";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { DeskMonitor } from "../src/app/DeskMonitor";
import { sanitizeSvgMarkup } from "../src/app/design-preview";

describe("Final Pre-Release Deep Sweep Regressions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetContextCompactionCooldownForTest();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createDb(): CommandCenterDb {
    return new CommandCenterDb(new Database(":memory:"));
  }

  it("distinguishes matched thread links from bare-path fallback in findRecoveredChatLinkMatch", () => {
    const msgs = ["See [Build Log](C:/Projects/App/build.log) for details."];
    expect(findRecoveredChatLinkMatch(msgs, { linkText: "Build Log" })).toEqual({
      href: "C:/Projects/App/build.log",
      fromThread: true,
    });
    expect(
      findRecoveredChatLinkMatch([], { linkText: "C:\\Users\\demo\\private.txt" }),
    ).toEqual({
      href: "C:\\Users\\demo\\private.txt",
      fromThread: false,
    });
  });

  it("blocks mixed-slash UNC, Windows ADS, DOS devices, and non-local file:// URLs", async () => {
    const root = makeTempDir("cc-final-paths-");
    expect(isSafeAbsoluteLocalPath("/\\attacker\\share\\logo.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("\\/attacker/share/logo.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("\\\\attacker\\share\\logo.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("//attacker/share/logo.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("\\drive-relative.png")).toBe(false);
    expect(isSafeAbsoluteLocalPath("C:\\proj\\.env::$DATA")).toBe(false);
    expect(isSafeAbsoluteLocalPath("C:\\proj\\CON.txt")).toBe(false);

    const policy = { allowedRoots: [root] };
    expect((await resolveAndPreviewChatFile("file:///%5Cattacker/share/a.txt", { policy })).ok).toBe(false);
    expect((await resolveAndPreviewChatFile("<file://attacker/share/a.txt>", { policy })).ok).toBe(false);
    expect((await resolveAndPreviewChatFile("/\\attacker\\share\\a.txt", { policy })).ok).toBe(false);
  });

  it("expands sensitive file blocking to plural secrets, git config, agent dirs, and key formats", () => {
    expect(isSensitiveLocalFile("C:\\repo\\.git\\config")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.git-credentials")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\application_default_credentials.json")).toBe(true);
    expect(isSensitiveLocalFile("C:\\repo\\secrets.yml")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.codex\\auth.toml")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\demo\\.gui-cloudroom\\state.json")).toBe(true);
    expect(isSensitiveLocalFile("C:\\keys\\vault.kdbx")).toBe(true);
    expect(isSensitiveLocalFile("C:\\keys\\AuthKey.p8")).toBe(true);
    expect(isSensitiveLocalFile("C:\\repo\\.env::$DATA")).toBe(true);
    expect(isSensitiveLocalFile("C:\\repo\\README.md")).toBe(false);
  });

  it("never re-resolves symlinks for allowedExactFiles and limits verified outside-root files to reveal-only", async () => {
    const allowedDir = makeTempDir("cc-final-allow-");
    const outsideDir = makeTempDir("cc-final-out-");
    const outsideSecret = path.join(outsideDir, "notes.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_NOTE", "utf8");
    const orig = path.join(allowedDir, "ok.png");
    fs.writeFileSync(orig, "png", "utf8");

    // Pre-approved exact file path must NOT match a different canonical target.
    expect(isPathWithinPolicy(outsideSecret, { allowedRoots: [], allowedExactFiles: [orig] })).toBe(false);

    // Verified thread file OUTSIDE both primary policy and verified extra roots is reveal-only (no text leak).
    const res = await resolveAndPreviewChatFile(outsideSecret, {
      policy: { allowedRoots: [allowedDir] },
      allowedVerifiedExtraRoots: [],
      allowVerifiedThreadFile: true,
      inspectOnly: false,
    });
    expect(res.ok).toBe(true);
    expect(res.kind).toBe("external");
    expect(res.text).toBeUndefined();
    expect(res.mediaUrl).toBeUndefined();
  });

  it("hardens /preview-image, /evidence-media SVG checks, and /project-icon unknown project lookup", async () => {
    const db = createDb();
    const projRoot = makeTempDir("cc-final-http-");
    db.updateProjectProfile({
      projectId: "proj_ok",
      name: "OK Project",
      sourcePath: projRoot,
    });
    const safeSvg = path.join(projRoot, "safe.svg");
    const badSvg = path.join(projRoot, "bad.svg");
    fs.writeFileSync(safeSvg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>', "utf8");
    fs.writeFileSync(badSvg, '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/t.png"/></svg>', "utf8");

    const loaderSpy = vi.fn(async () => null);
    const cache = new ProjectIconCache<ProjectIconAsset>(loaderSpy);
    const routes = new Map<string, (c: unknown) => Promise<Response>>();
    const fakeRoom = {
      http: {
        route(method: string, routePath: string, handler: (c: unknown) => Promise<Response>) {
          if (method === "GET") {
            routes.set(routePath, handler);
          }
        },
      },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as RoomPluginApi;

    registerCommandCenterHttpRoutes(fakeRoom, db, cache, () => ({
      allowedRoots: [projRoot],
      allowedExactFiles: [],
    }));

    const callGet = async (rawPathAndQuery: string): Promise<Response> => {
      const url = new URL(`http://127.0.0.1${rawPathAndQuery}`);
      const handler = routes.get(url.pathname);
      if (!handler) throw new Error(`Missing route: ${url.pathname}`);
      return handler({
        req: {
          raw: new Request(url.toString()),
          query: (k: string) => url.searchParams.get(k) ?? undefined,
        },
        json: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      });
    };

    // Unknown projectId returns 404 without hitting iconCache loader.
    const unknownIconRes = await callGet("/project-icon?projectId=does-not-exist");
    expect(unknownIconRes.status).toBe(404);
    expect(loaderSpy).not.toHaveBeenCalled();

    // Mixed-slash UNC rejected before realpath (400, not 404).
    const uncRes = await callGet("/preview-image?path=" + encodeURIComponent("/\\attacker\\share\\x.png"));
    expect(uncRes.status).toBe(400);

    // Outside-root path returns 403 (policy before realpath -> no existence oracle).
    const outsideRes = await callGet(
      "/preview-image?path=" + encodeURIComponent(path.join(os.tmpdir(), "nonexistent-secret-12345.png")),
    );
    expect(outsideRes.status).toBe(403);

    // Unsafe SVG rejected by both /preview-image and buildEvidenceMediaResponse.
    const badSvgRes = await callGet("/preview-image?path=" + encodeURIComponent(badSvg));
    expect(badSvgRes.status).toBe(400);
    const badMediaRes = await buildEvidenceMediaResponse(
      new Request("http://local/evidence-media"),
      badSvg,
      { allowedRoots: [projRoot] },
    );
    expect(badMediaRes.status).toBe(400);

    // Safe SVG returns strict CSP.
    const goodSvgRes = await callGet("/preview-image?path=" + encodeURIComponent(safeSvg));
    expect(goodSvgRes.status).toBe(200);
    expect(goodSvgRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");

    // design-preview strict SVG rejection.
    expect(sanitizeSvgMarkup('<svg><image href="https://evil.example/x.png"/></svg>')).toBeNull();
    expect(sanitizeSvgMarkup('<svg><rect width="4" height="4"/></svg>')).toContain("<svg");
  });

  it("loads local project icons first without invoking slow remote SDK", async () => {
    const projRoot = makeTempDir("cc-final-icon-");
    fs.writeFileSync(
      path.join(projRoot, "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
      "utf8",
    );
    const listFiles = vi.fn(async () => ({ files: [] }));
    const readFile = vi.fn(async () => {
      throw new Error("should not call remote SDK");
    });
    const icon = await findProjectIcon(
      {
        listFiles,
        readFile,
        getSourcePath: () => projRoot,
      },
      "proj_local",
      new AbortController().signal,
    );
    expect(icon?.mimeType).toBe("image/svg+xml");
    expect(listFiles).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("treats HTTP 409 already-compacting as a quiet cooldown in context hygiene", async () => {
    const db = createDb();
    const warnSpy = vi.fn();
    const debugSpy = vi.fn();
    const compactSpy = vi.fn(async () => {
      throw new Error("RoomHttpError: HTTP 409: This thread is already compacting or has a compaction queued");
    });
    const room = {
      sdk: {
        threads: {
          context: vi.fn(async () => ({ usage: { usedTokens: 90_000, modelContextWindow: 100_000 } })),
          compact: compactSpy,
        },
      },
      log: { warn: warnSpy, debug: debugSpy, info: vi.fn(), error: vi.fn() },
    } as unknown as RoomPluginApi;

    const first = await maybeCompactThreadContext(room, db, {
      threadId: "thr_409_test",
      projectId: null,
      role: "gm",
      now: 1_000_000,
    });
    expect(first.compacted).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledTimes(1);

    // Cooldown prevents repeating compact immediately.
    await maybeCompactThreadContext(room, db, {
      threadId: "thr_409_test",
      projectId: null,
      role: "gm",
      now: 1_010_000,
    });
    expect(compactSpy).toHaveBeenCalledTimes(1);
  });

  it("fixes task_cost_daily cleanup/merge, hidden unpinning, and preserves updatedAt on unpin", () => {
    const db = createDb();
    const oldTs = 1_000_000;
    db.updateProjectProfile({ projectId: "p1", name: "Keep" });
    db.updateProjectProfile({ projectId: "p2", name: "MergeSrc" });
    db.updateProjectProfile({ projectId: "p3", name: "DeleteMe" });

    // Force old updated_at on p1 and pin/unpin it.
    (db as unknown as { db: Database.Database }).db
      .prepare("UPDATE project_profiles SET updated_at = ? WHERE project_id = ?")
      .run(oldTs, "p1");
    db.updateProjectPinOrder({ projectId: "p1", pinned: true });
    expect(db.getProject("p1")?.pinned).toBe(true);
    expect(db.getProject("p1")?.updatedAt).toBe(oldTs);
    db.updateProjectPinOrder({ projectId: "p1", pinned: false });
    expect(db.getProject("p1")?.pinned).toBe(false);
    expect(db.getProject("p1")?.updatedAt).toBe(oldTs);

    // Seed daily cost rows for all three projects for today UTC.
    const dateUtc = new Date().toISOString().slice(0, 10);
    const rawDb = (db as unknown as { db: Database.Database }).db;
    const insertDaily = rawDb.prepare(
      "INSERT INTO task_cost_daily (date_utc, project_id, model_key, delta_tokens, estimated_credits, updated_at) VALUES (?, ?, 'gpt', ?, 0, ?)",
    );
    insertDaily.run(dateUtc, "p1", 1000, oldTs);
    insertDaily.run(dateUtc, "p2", 2500, oldTs);
    insertDaily.run(dateUtc, "p3", 9000, oldTs);

    // Pin p2 then merge with hideSources: true -> merges daily tokens AND clears pinned.
    db.updateProjectPinOrder({ projectId: "p2", pinned: true });
    db.mergeProjects({
      sourceProjectIds: ["p2"],
      targetProjectId: "p1",
      mergeGoals: false,
      hideSources: true,
    });
    expect(db.getProject("p2")?.hidden).toBe(true);
    expect(db.getProject("p2")?.pinned).toBe(false);
    expect(db.getCostSummary("p1").todayTokens).toBe(3500);
    expect(db.getCostSummary("p2").todayTokens).toBe(0);

    // Deleting p3 clears task_cost_daily so global todayTokens no longer includes it.
    db.deleteProjectCascade("p3");
    expect(db.getCostSummary(null).todayTokens).toBe(3500);

    // RPC schema rejects empty or mismatched pin payloads.
    expect(rpcContract.updateProjectPinOrder.input.safeParse({}).success).toBe(false);
    expect(rpcContract.updateProjectPinOrder.input.safeParse({ projectId: "p1" }).success).toBe(false);
    expect(rpcContract.updateProjectPinOrder.input.safeParse({ projectId: "p1", pinned: true }).success).toBe(true);
  });

  it("blocks dangerous URI schemes across Ctrl+Click and right-click, portals UI, and supports Escape close", async () => {
    const resolveSpy = vi.fn(async () => ({
      ok: true,
      kind: "markdown" as const,
      resolvedPath: "C:/Repo/README.md",
      name: "README.md",
      ext: "md",
      line: null,
      text: "# Hello",
    }));

    const slot = renderSlot(
      {
        component: () => (
          <InteractiveLinkBoundary locale="ar" projectId="p1" threadId="thr_1">
            <div data-markdown-preview="true">
              <a href={"java\tscript:alert(1)"} data-testid="bad-js">JS</a>
              <a href="data:text/html,<script>1</script>" data-testid="bad-data">Data</a>
              <a href="/plugins/command-center" data-testid="readme-link">README</a>
            </div>
          </InteractiveLinkBoundary>
        ),
      },
      {},
      {
        rpc: {
          resolveAndPreviewChatFile: resolveSpy,
          openLocalChatFile: () => ({ ok: true, action: "reveal" as const }),
          openExternalUrl: () => ({ ok: false, error: "blocked" }),
        },
      },
    );

    const jsLink = slot.getByTestId("bad-js");
    expect(fireEvent.click(jsLink, { ctrlKey: true })).toBe(false);
    expect(fireEvent.contextMenu(jsLink)).toBe(false);
    const dataLink = slot.getByTestId("bad-data");
    expect(fireEvent.click(dataLink, { shiftKey: true })).toBe(false);
    expect(fireEvent.contextMenu(dataLink)).toBe(false);
    expect(resolveSpy).not.toHaveBeenCalled();

    // Opening preview modal renders in document.body portal and closes via Escape.
    fireEvent.click(slot.getByTestId("readme-link"));
    await waitFor(() => {
      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(slot.container.contains(dialog)).toBe(false);
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    });
    slot.lifecycle.unmount();
  });

  it("handles BOM, Arabic-Indic digits, and bold task prefixes in detectFirstWordDir", () => {
    expect(detectFirstWordDir("\uFEFFمرحبا", "ltr")).toBe("rtl");
    expect(detectFirstWordDir("\uFEFFHello", "rtl")).toBe("ltr");
    expect(detectFirstWordDir("١٢٣", "ltr")).toBe("ltr");
    expect(detectFirstWordDir("**A3.2 · مهمة عربية**", "ltr")).toBe("rtl");
    expect(detectFirstWordDir("**A3.2 · English task**", "rtl")).toBe("ltr");
  });

  it("excludes hidden projects from DeskMonitor counts and paused state", () => {
    const db = createDb();
    db.updateProjectProfile({ projectId: "vis", name: "VisibleApp", pausedByOwner: false });
    db.updateProjectProfile({ projectId: "hid", name: "HiddenLegacy", pausedByOwner: true, hidden: true });
    const snap = db.getSnapshot();

    const slot = renderSlot(
      {
        component: () => (
          <DeskMonitor
            snapshot={snap}
            selectedProject={null}
            locale="en"
            onInspectTask={() => undefined}
          />
        ),
      },
      {},
      {
        rpc: {
          getLiveDeskSnapshot: () => ({ swarms: [], updatedAt: Date.now() }),
        },
      },
    );

    expect(slot.container.textContent).toContain("All Projects (1)");
    expect(slot.container.textContent).not.toContain("HiddenLegacy");
    slot.lifecycle.unmount();
  });
});
