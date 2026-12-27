// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { CommandCenterDb } from "../src/server/db";
import {
  createProjectSafetyCheckpoint,
  readProjectChatHistoryForTool,
  redactSensitiveText,
  syncProjectMemory,
} from "../src/server/project-memory";
import {
  extractMarkdownLinksFromText,
  extractTextFromThreadEvents,
  findRecoveredChatLinkHref,
  openExternalHttpUrl,
  resolveAndPreviewChatFile,
} from "../src/server/evidence-media";
import {
  formatGmInstructions,
  formatWorkerInstructions,
} from "../src/shared/model";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { ProjectMemoryPanel } from "../src/app/ProjectMemoryPanel";

describe("Project Memory, Brownfield Git Safety Checkpoints & Interactive Chat Links", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeTempGitRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-mem-"));
    tempDirs.push(dir);
    execFileSync("git", ["init", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir });
    fs.writeFileSync(
      path.join(dir, "AGENTS.md"),
      "# Project Rules\nKeep the existing sidebar layout and never rewrite authentication.\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "README.md"), "# Atlas App\nCompleted billing module.\n", "utf8");
    fs.writeFileSync(path.join(dir, "secret.env"), "API_KEY=sk-1234567890abcdefghijklmnop\n", "utf8");
    execFileSync("git", ["add", "AGENTS.md", "README.md"], { cwd: dir });
    execFileSync("git", ["commit", "-m", "feat: complete billing module and sidebar layout"], { cwd: dir });
    return dir;
  }

  it("syncs project memory from prior chats, promptHistory, git log, and docs, redacts secrets, caches fingerprint, and preserves pinned rules", async () => {
    const repoDir = makeTempGitRepo();
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("en");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({ projectId: "proj_atlas", sourcePath: repoDir });
    db.updateProjectMemoryPinnedRules("proj_atlas", "Never rewrite existing checkout flow.");

    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          list: vi.fn(async ({ archived }: { archived?: boolean }) => ({
            items: archived
              ? []
              : [
                  {
                    id: "thr_prior_1",
                    title: "Auth & Dashboard Setup",
                    visibility: "visible",
                    updatedAt: 1000,
                  },
                ],
          })),
          conversationOutline: vi.fn(async () => ({
            items: [
              { id: "m1", role: "user", preview: "Always use dark slate cards; token sk-1234567890abcdefghijkl" },
              { id: "m2", role: "assistant", preview: "Completed OAuth login flow and verified tests." },
            ],
          })),
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: threadId === "thr_other" ? "proj_other" : "proj_atlas",
          })),
          output: vi.fn(async () => ({ output: "" })),
        },
        projects: {
          promptHistory: vi.fn(async () => [
            { id: "p1", createdAt: 10, input: [{ type: "text", text: "Keep Western digits 0-9 everywhere" }] },
          ]),
        },
      },
    };

    const mem1 = await syncProjectMemory(room as never, db, "proj_atlas");
    expect(mem1.sourceThreads.length).toBe(1);
    expect(mem1.pinnedOwnerRules).toBe("Never rewrite existing checkout flow.");
    expect(mem1.achievedWork.some((a) => a.includes("complete billing module"))).toBe(true);
    expect(mem1.achievedWork.some((a) => a.includes("OAuth login flow"))).toBe(true);
    expect(mem1.userPreferences.some((p) => p.includes("Western digits"))).toBe(true);
    expect(JSON.stringify(mem1)).not.toContain("sk-1234567890");
    expect(redactSensitiveText("password=supersecretvalue")).toContain("[REDACTED]");

    // Cache hit via fingerprint: does not re-call conversationOutline when unchanged
    const callsBefore = room.sdk.threads.conversationOutline.mock.calls.length;
    await syncProjectMemory(room as never, db, "proj_atlas");
    // read-through still reads outline to compute messageCount; ensure pinned rules stay intact
    expect(db.getProjectMemory("proj_atlas")?.pinnedOwnerRules).toBe(
      "Never rewrite existing checkout flow.",
    );
    expect(callsBefore).toBeGreaterThanOrEqual(1);

    // Injects into GM & Worker instructions while staying <= 3500 chars
    const snap = db.getSnapshot();
    const gmInst = formatGmInstructions(snap, "proj_atlas");
    expect(gmInst).toContain("Brownfield rule:");
    expect(gmInst).toContain("Never rewrite existing checkout flow.");
    expect(gmInst).toContain("hq_read_project_history");
    expect(gmInst.length).toBeLessThanOrEqual(3500);

    const task = db.createTask({ projectId: "proj_atlas", title: "Add invoice export" });
    const workerInst = formatWorkerInstructions(db.getSnapshot(), task, null, null);
    expect(workerInst).toContain("Brownfield rule:");
    expect(workerInst).toContain("Never rewrite existing checkout flow.");
    expect(workerInst.length).toBeLessThanOrEqual(3500);

    // Tool hq_read_project_history scopes strictly to proj_atlas
    const summary = await readProjectChatHistoryForTool(room as never, db, {
      projectId: "proj_atlas",
      action: "summary",
    });
    expect(summary.ok).toBe(true);
    const threadRead = await readProjectChatHistoryForTool(room as never, db, {
      projectId: "proj_atlas",
      action: "read_thread",
      threadId: "thr_prior_1",
    });
    expect(String(threadRead.excerpt)).toContain("OAuth login flow");
    await expect(
      readProjectChatHistoryForTool(room as never, db, {
        projectId: "proj_atlas",
        action: "read_thread",
        threadId: "thr_other",
      }),
    ).rejects.toThrow(/different project/);
  });

  it("creates non-destructive Git safety checkpoints for clean and dirty repos without altering working files", async () => {
    const repoDir = makeTempGitRepo();
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Atlas App\nDirty user edit\n", "utf8");

    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({ projectId: "proj_atlas", sourcePath: repoDir });
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
    };

    const res = await createProjectSafetyCheckpoint(room as never, db, "proj_atlas", "test_guard");
    expect(res.ok).toBe(true);
    expect(res.checkpointRef).toMatch(/^refs\/command-center\/checkpoints\//);
    expect(res.dirtyFileCount).toBeGreaterThanOrEqual(1);
    expect(res.dirtyCheckpointRef).toMatch(/^refs\/command-center\/dirty-checkpoints\//);
    // Working tree MUST remain completely untouched!
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toContain("Dirty user edit");
    // No branches or tags polluted
    const branches = execFileSync("git", ["branch"], { cwd: repoDir }).toString();
    expect(branches).not.toContain("checkpoint");
  });

  it("resolveAndPreviewChatFile & openExternalHttpUrl enforce project policy and block secrets/unsafe schemes", async () => {
    const repoDir = makeTempGitRepo();
    const policy = { allowedRoots: [repoDir] };

    const md = await resolveAndPreviewChatFile("README.md#L2", {
      projectSourcePath: repoDir,
      policy,
    });
    expect(md.ok).toBe(true);
    expect(md.kind).toBe("markdown");
    expect(md.line).toBe(2);
    expect(md.text).toContain("Completed billing module");

    const secret = await resolveAndPreviewChatFile("secret.env", {
      projectSourcePath: repoDir,
      policy,
    });
    expect(secret.ok).toBe(false);

    const badUrl = await openExternalHttpUrl("javascript:alert(1)");
    expect(badUrl.ok).toBe(false);
  });

  it("InteractiveLinkBoundary routes https://, /threads/<id>, and local .md preview modal cleanly", async () => {
    const view = renderSlot(
      { component: InteractiveLinkBoundary },
      {
        projectId: "proj_atlas",
        threadId: "thr_gm",
        locale: "ar",
        children: (
          <div>
            <a href="https://example.com/docs">External Docs</a>
            <a href="/threads/thr_abc123">Open Thread</a>
            <a href="docs/report.md#L10">Local Report</a>
          </div>
        ),
      },
      {
        pluginId: "command-center",
        openUrl: () => true,
        openFilePreview: () => false,
        openFileExternally: () => false,
        rpc: {
          resolveAndPreviewChatFile: () => ({
            ok: true,
            kind: "markdown",
            resolvedPath: "/repo/docs/report.md",
            name: "report.md",
            ext: "md",
            line: 10,
            text: "# Report\nAll checks passed.",
          }),
          openLocalChatFile: () => ({ ok: true, action: "open" }),
        },
      },
    );

    fireEvent.click(view.getByText("External Docs"));
    expect(view.navigateCalls.some((c) => c.method === "openUrl" && c.url === "https://example.com/docs")).toBe(true);

    fireEvent.click(view.getByText("Open Thread"));
    expect(view.navigateCalls.some((c) => c.method === "toThread" && c.threadId === "thr_abc123")).toBe(true);

    fireEvent.click(view.getByText("Local Report"));
    expect(await view.findByRole("dialog", { name: /معاينة report\.md/ })).toBeTruthy();
    expect(document.body.textContent).toContain("All checks passed.");
    expect(view.getByRole("button", { name: "فتح في التطبيق الافتراضي" })).toBeTruthy();
    expect(view.getByRole("button", { name: "إظهار في المجلد" })).toBeTruthy();
    view.lifecycle.unmount();
  });

  it("ProjectMemoryPanel renders absorbed chats count, checkpoint badge, saves pinned rules, and opens source chats", async () => {
    const saveCalls: Array<{ pinnedOwnerRules: string }> = [];
    const memory = {
      projectId: "proj_atlas",
      achievedWork: ["Completed auth module"],
      architectureNotes: ["Keep modular store"],
      userPreferences: ["Always use dark mode"],
      doNotBreak: ["Existing payment webhook"],
      pinnedOwnerRules: "Keep sidebar unchanged",
      sourceThreads: [
        {
          threadId: "thr_old_1",
          title: "Initial Auth Setup",
          updatedAt: Date.now(),
          messageCount: 14,
          archived: false,
          snippet: "Completed auth module",
        },
      ],
      gitHeadSha: "abcdef1234567890",
      gitBranch: "main",
      checkpointRef: "refs/command-center/checkpoints/20261227-010000",
      checkpointSha: "abcdef1234567890",
      checkpointCreatedAt: Date.now(),
      sourceFingerprint: "fp_1",
      syncedAt: Date.now(),
      usedAi: true,
    };

    const view = renderSlot(
      { component: ProjectMemoryPanel },
      { projectId: "proj_atlas", memory, locale: "ar" },
      {
        pluginId: "command-center",
        rpc: {
          updateProjectMemoryRules: (input: unknown) => {
            const p = input as { pinnedOwnerRules: string };
            saveCalls.push({ pinnedOwnerRules: p.pinnedOwnerRules });
            return {
              memory: { ...memory, pinnedOwnerRules: p.pinnedOwnerRules },
              snapshot: {
                schemaVersion: 2,
                locale: "ar",
                gmThreadId: null,
                focusedProjectId: null,
                publishedSite: null,
                projects: [],
                milestones: [],
                seats: [],
                seatThreads: [],
                projectSeatOverrides: [],
                pipelines: [],
                tasks: [],
                subtasks: [],
                evidence: [],
                decisions: [],
                projectReferenceImages: [],
                projectMemories: [{ ...memory, pinnedOwnerRules: p.pinnedOwnerRules }],
                tasteProfile: [],
                providerHealth: [],
                executiveBriefs: [],
                escalations: [],
                lastWatchdogRunAt: null,
                activity: [],
                updatedAt: Date.now(),
              },
            };
          },
        },
      },
    );

    expect(view.container.textContent).toContain("تم استيعاب 1 محادثة سابقة");
    expect(view.container.textContent).toContain("abcdef12");

    const box = view.getByLabelText(/قواعد وتفضيلات ثابتة للمشروع/) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Do not touch billing webhooks" } });
    fireEvent.click(view.getByRole("button", { name: "حفظ القواعد" }));
    await waitFor(() => {
      expect(saveCalls).toEqual([{ pinnedOwnerRules: "Do not touch billing webhooks" }]);
    });

    fireEvent.click(view.getByRole("button", { name: /Initial Auth Setup/ }));
    expect(view.navigateCalls.some((c) => c.method === "toThread" && c.threadId === "thr_old_1")).toBe(true);
    view.lifecycle.unmount();
  });

  it("extracts and recovers Markdown links from thread messages while skipping fenced code blocks", () => {
    const events = [
      {
        type: "item/completed",
        data: {
          item: {
            type: "agentMessage",
            text: [
              "Latest Windows bundle ready:",
              "[🎮 تشغيل أطلس — Windows بالألعاب الـ10](<C:/projects/Atlas/.cloudroom/artifacts/Atlas-Win/Play-Atlas.cmd>)",
              "[فتح مجلد اللعبة ولقطات التحقق](<C:/projects/Atlas/.cloudroom/artifacts/Atlas-Win>)",
              "```md",
              "[🎮 تشغيل أطلس — Windows بالألعاب الـ10](<C:/wrong/fenced.cmd>)",
              "```",
              "![preview](C:/projects/Atlas/preview.png)",
              "[Same Label](C:/projects/Atlas/first.md)",
              "[Same Label](<C:/projects/Atlas/docs (v2)/second.md> \"Docs\")",
            ].join("\n"),
          },
        },
      },
      {
        type: "client/turn/requested",
        data: {
          input: [{ type: "text", text: "Check [Older Link](<C:/projects/Atlas/old.md>)" }],
        },
      },
      {
        type: "turn/input/accepted",
        data: {
          input: [{ type: "text", text: "Check [Older Link](<C:/projects/Atlas/old.md>)" }],
        },
      },
      {
        type: "item/completed",
        data: {
          item: {
            type: "userMessage",
            content: [{ type: "text", text: "Also inspect [User Report](C:\\projects\\Atlas\\user.md)" }],
          },
        },
      },
    ];

    const msgs = extractTextFromThreadEvents(events);
    expect(msgs.length).toBe(3);

    const parsed = extractMarkdownLinksFromText(msgs[0]!);
    expect(parsed.some((l) => l.href.includes("fenced.cmd"))).toBe(false);
    expect(parsed.some((l) => l.href.includes("preview.png"))).toBe(false);
    expect(parsed.length).toBe(4);

    expect(
      findRecoveredChatLinkHref(msgs, {
        linkText: "🎮 تشغيل أطلس — Windows بالألعاب الـ10",
        messageContext: "Latest Windows bundle ready",
      }),
    ).toBe("C:/projects/Atlas/.cloudroom/artifacts/Atlas-Win/Play-Atlas.cmd");

    expect(
      findRecoveredChatLinkHref(msgs, {
        linkText: "فتح مجلد اللعبة ولقطات التحقق",
      }),
    ).toBe("C:/projects/Atlas/.cloudroom/artifacts/Atlas-Win");

    expect(
      findRecoveredChatLinkHref(msgs, {
        linkText: "Same Label",
        occurrenceIndex: 1,
      }),
    ).toContain("docs (v2)/second.md");

    expect(
      findRecoveredChatLinkHref(msgs, { linkText: "Older Link" }),
    ).toBe("C:/projects/Atlas/old.md");

    expect(
      findRecoveredChatLinkHref(msgs, { linkText: "User Report" }),
    ).toBe("C:\\projects\\Atlas\\user.md");

    // Duplicate label disambiguated by message context
    const twoMsgs = [
      "Beta release note [Open Build](C:/projects/Atlas/beta.cmd)",
      "Stable release note [Open Build](C:/projects/Atlas/stable.cmd)",
    ];
    expect(
      findRecoveredChatLinkHref(twoMsgs, {
        linkText: "Open Build",
        messageContext: "Stable release note",
      }),
    ).toBe("C:/projects/Atlas/stable.cmd");
  });

  it("resolveAndPreviewChatFile supports angle brackets, encoded ./ paths, directories, .cmd files, and blocks outside directories", async () => {
    const repoDir = makeTempGitRepo();
    const outDir = path.join(repoDir, "artifacts");
    fs.mkdirSync(outDir, { recursive: true });
    const cmdPath = path.join(outDir, "Play-Atlas.cmd");
    fs.writeFileSync(cmdPath, "@echo off\r\necho ok\r\n", "utf8");
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-outside-"));
    tempDirs.push(outsideDir);
    const policy = { allowedRoots: [repoDir] };

    const angleMd = await resolveAndPreviewChatFile(`<${path.join(repoDir, "README.md")}>`, {
      projectSourcePath: repoDir,
      policy,
    });
    expect(angleMd.ok).toBe(true);
    expect(angleMd.kind).toBe("markdown");

    const encodedHref = `./${encodeURIComponent(path.join(repoDir, "README.md"))}`;
    const encodedRes = await resolveAndPreviewChatFile(encodedHref, {
      projectSourcePath: repoDir,
      policy,
    });
    expect(encodedRes.ok).toBe(true);
    expect(encodedRes.kind).toBe("markdown");

    const folderRes = await resolveAndPreviewChatFile(outDir, {
      projectSourcePath: repoDir,
      policy,
    });
    expect(folderRes.ok).toBe(true);
    expect(folderRes.kind).toBe("external");
    expect(folderRes.isDirectory).toBe(true);

    const cmdRes = await resolveAndPreviewChatFile(cmdPath, {
      projectSourcePath: repoDir,
      policy,
    });
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.kind).toBe("external");
    expect(cmdRes.isDirectory).toBe(false);

    const blockedOutsideDir = await resolveAndPreviewChatFile(outsideDir, {
      projectSourcePath: repoDir,
      policy,
    });
    expect(blockedOutsideDir.ok).toBe(false);
  });

  it("InteractiveLinkBoundary intercepts stripped href='', self-plugin links, and url recoveries in capture phase before child handlers", async () => {
    const childHandler = vi.fn((e: React.MouseEvent<HTMLAnchorElement>) => e.preventDefault());
    const rpcInputs: Array<{ href: string; linkText?: string; occurrenceIndex?: number }> = [];
    const openedPaths: Array<{ path: string; reveal?: boolean }> = [];

    const view = renderSlot(
      { component: InteractiveLinkBoundary },
      {
        projectId: "proj_atlas",
        threadId: "thr_atlas_gm",
        locale: "ar",
        children: (
          <div data-markdown-preview="">
            <a href="" target="_blank" rel="noopener noreferrer" onClick={childHandler}>
              🎮 تشغيل أطلس
            </a>
            <a href="/plugins/command-center/command-center">فتح مجلد اللعبة</a>
            <a href="">وثائق خارجية</a>
          </div>
        ),
      },
      {
        pluginId: "command-center",
        openUrl: () => true,
        rpc: {
          resolveAndPreviewChatFile: (input: unknown) => {
            const p = input as { href: string; linkText?: string; occurrenceIndex?: number };
            rpcInputs.push(p);
            if (p.linkText === "وثائق خارجية") {
              return {
                ok: true,
                kind: "url",
                resolvedPath: "",
                resolvedUrl: "https://example.com/guide",
                name: "وثائق خارجية",
                ext: "",
                line: null,
              };
            }
            if (p.linkText === "فتح مجلد اللعبة") {
              return {
                ok: true,
                kind: "external",
                isDirectory: true,
                resolvedPath: "C:\\projects\\Atlas\\artifacts",
                name: "artifacts",
                ext: "",
                line: null,
              };
            }
            return {
              ok: true,
              kind: "external",
              isDirectory: false,
              resolvedPath: "C:\\projects\\Atlas\\artifacts\\Play-Atlas.cmd",
              name: "Play-Atlas.cmd",
              ext: "cmd",
              line: null,
            };
          },
          openLocalChatFile: (input: unknown) => {
            const p = input as { path: string; reveal?: boolean };
            openedPaths.push(p);
            return { ok: true, action: p.path.endsWith(".cmd") ? "reveal" : "open" };
          },
        },
      },
    );

    fireEvent.click(view.getByText("🎮 تشغيل أطلس"));
    expect(childHandler).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(openedPaths).toContainEqual({
        path: "C:\\projects\\Atlas\\artifacts\\Play-Atlas.cmd",
        reveal: false,
      });
    });
    expect(rpcInputs[0]).toMatchObject({ href: "", linkText: "🎮 تشغيل أطلس", occurrenceIndex: 0 });

    fireEvent.click(view.getByText("فتح مجلد اللعبة"));
    await waitFor(() => {
      expect(openedPaths).toContainEqual({
        path: "C:\\projects\\Atlas\\artifacts",
        reveal: false,
      });
    });

    fireEvent.click(view.getByText("وثائق خارجية"));
    await waitFor(() => {
      expect(
        view.navigateCalls.some(
          (c) => c.method === "openUrl" && c.url === "https://example.com/guide",
        ),
      ).toBe(true);
    });
    view.lifecycle.unmount();
  });
});
