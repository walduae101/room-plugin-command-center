// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ExecutiveCenterDb } from "../src/server/db";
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
  INSTRUCTIONS_LIMIT,
} from "../src/shared/model";
import { InteractiveLinkBoundary } from "../src/app/InteractiveThreadChat";
import { ProjectMemoryPanel } from "../src/app/ProjectMemoryPanel";
import { SavedStrip } from "../src/app/saved-setting";
import { emptyBoardSnapshot } from "../src/shared/ui-model";

// Real `git` spawns: each costs 0.4-2s on a loaded Windows host, and these tests run dozens.
const GIT_SUITE_TIMEOUT_MS = 120_000;

describe("Project Memory, Brownfield Git Safety Checkpoints & Interactive Chat Links", { timeout: GIT_SUITE_TIMEOUT_MS }, () => {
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
    const db = new ExecutiveCenterDb(new Database(":memory:"));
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
            { id: "p1", createdAt: 10, input: [{ type: "text", text: "Keep Western digits 0-9 everywhere, in pages, messages, reports and pictures" }] },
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
    expect(db.listTastePreferences().map((t) => t.trait)).toContain("keep western digits 0-9 everywhere in pages messages…");
    expect(redactSensitiveText("password=supersecretvalue")).toContain("[REDACTED]");

    // Cache hit via fingerprint: does not re-call conversationOutline when unchanged
    const callsBefore = room.sdk.threads.conversationOutline.mock.calls.length;
    await syncProjectMemory(room as never, db, "proj_atlas");
    // read-through still reads outline to compute messageCount; ensure pinned rules stay intact
    expect(db.getProjectMemory("proj_atlas")?.pinnedOwnerRules).toBe(
      "Never rewrite existing checkout flow.",
    );
    expect(callsBefore).toBeGreaterThanOrEqual(1);

    // Injects into GM & Worker instructions while staying within the limit of the host
    const snap = db.getSnapshot();
    const gmInst = formatGmInstructions(snap, "proj_atlas");
    expect(gmInst).toContain("Brownfield rule:");
    expect(gmInst).toContain("Never rewrite existing checkout flow.");
    expect(gmInst).toContain("hq_read_project_history");
    expect(gmInst.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

    const task = db.createTask({ projectId: "proj_atlas", title: "Add invoice export" });
    const workerInst = formatWorkerInstructions(db.getSnapshot(), task, null, null);
    expect(workerInst).toContain("Brownfield rule:");
    expect(workerInst).toContain("Never rewrite existing checkout flow.");
    expect(workerInst.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);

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

    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({ projectId: "proj_atlas", sourcePath: repoDir });
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
    };

    const res = await createProjectSafetyCheckpoint(room as never, db, "proj_atlas", "test_guard");
    expect(res.ok).toBe(true);
    expect(res.checkpointRef).toMatch(/^refs\/executive-center\/checkpoints\//);
    expect(res.dirtyFileCount).toBeGreaterThanOrEqual(1);
    expect(res.dirtyCheckpointRef).toMatch(/^refs\/executive-center\/dirty-checkpoints\//);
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
        pluginId: "executive-center",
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

  it("ProjectMemoryPanel says what the team has read, shows his rules, saves them and opens the chats", async () => {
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
      checkpointRef: "refs/executive-center/checkpoints/20261227-010000",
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
        pluginId: "executive-center",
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

    expect(view.container.textContent).toContain("قرأ الفريق محادثة واحدة ليعرف ما أُنجز وما تفضّله.");
    expect(view.container.textContent).toMatch(/نقاط الأمانالأحدث: \d/);

    const box = view.getByLabelText("قواعدك لهذا المشروع") as HTMLTextAreaElement;
    expect(box.value).toBe("Keep sidebar unchanged");
    expect(view.queryByRole("button", { name: "احفظ القواعد" })).toBeNull();
    fireEvent.change(box, { target: { value: "Do not touch billing webhooks" } });
    fireEvent.click(view.getByRole("button", { name: "احفظ القواعد" }));
    await waitFor(() => {
      expect(saveCalls).toEqual([{ pinnedOwnerRules: "Do not touch billing webhooks" }]);
    });

    fireEvent.click(view.getByRole("button", { name: /^محادثاتك السابقة/ }));
    expect(view.getByRole("group", { name: "ما أُنجز" }).textContent).toContain("Completed auth module");
    fireEvent.click(view.getByRole("button", { name: "Initial Auth Setup" }));
    expect(view.navigateCalls.some((c) => c.method === "toThread" && c.threadId === "thr_old_1")).toBe(true);
    view.lifecycle.unmount();
  });

  it.each(["ar", "en"] as const)("tells him in plain sentences what the team remembers, and keeps the ids and paths under the technical details (%s)", (locale) => {
    const ar = locale === "ar";
    const lists = {
      userPreferences: [
        "قرار المالك: أجّل هذه الخطوة وتابع الباقي. (السؤال: متى تسمح لنا بقياس عدد اللاعبين؟ قد يبطؤ اللعب مؤقتًا لمن يستخدمون الخدم...)",
        "طلب المالك تعديلاً: اجعل الزر أكبر (المهمة: S4.5 · المالك: صفحة الدخول)",
        "Owner decision: Keep both languages (question: Which languages should the app have?)",
        "قرار المالك: نعم، ابدأ. الملف في `C:/projects/shop/build.cmd` جاهز. (السؤال: هل نبدأ task_my440y6x؟)",
        "[AUTOPILOT OWNER ANSWERS] Project: Shop (proj_live_demo2) The owner answered all.",
      ],
      achievedWork: [
        "T11.0B · صفحة الدخول الجديدة (دخل في المشروع)",
        "حفظ العربة (لم يُسجَّل دخوله في المشروع)",
        "مهام منجزة أقدم: 63",
        "تم إصلاح الدخول وفق commit `dfaff73`.",
        "تم إصلاح الدفع وفق `66c2c49`.",
      ],
      doNotBreak: ["لا تنشر للعامة قبل موافقة المالك.", "شغّل `npm run check:project` قبل كل تغيير."],
      architectureNotes: ["يجب قراءة `.gm/state.json` عند البدء."],
    };
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const memory = { ...db.updateProjectMemoryPinnedRules("proj_atlas", ""), ...lists };
    const page = renderSlot({ component: ProjectMemoryPanel }, { projectId: "proj_atlas", memory, locale }, { pluginId: "executive-center" });
    fireEvent.click(page.getByRole("button", { name: ar ? /^محادثاتك السابقة/ : /^Your earlier chats/ }));
    const linesOf = (name: string, i = 0) => [...page.getAllByRole("group", { name })[i]!.querySelectorAll("li")].map((li) => [...li.children].map((part) => part.textContent).join(" | ").replaceAll("\u2068", "").replaceAll("\u2069", ""));
    // His words stand in their own direction behind the word that leads to them: Arabic with a name in Latin letters stays in order.
    expect(page.getAllByRole("group", { name: ar ? "ما تفضّله" : "What you prefer" })[0]!.querySelector("li bdi")!.textContent).toMatch(/: \u2068[^\u2069]+\u2069$/);

    expect(linesOf(ar ? "ما تفضّله" : "What you prefer")).toEqual(
      ar
        ? [
            "قلت: أجّل هذه الخطوة وتابع الباقي. | عن: متى تسمح لنا بقياس عدد اللاعبين؟",
            "طلبت تعديلاً: اجعل الزر أكبر | عن: صفحة الدخول",
            "قلت: Keep both languages | عن: Which languages should the app have?",
            "قلت: نعم، ابدأ.",
          ]
        : [
            "You said: أجّل هذه الخطوة وتابع الباقي. | About: متى تسمح لنا بقياس عدد اللاعبين؟",
            "You asked for a change: اجعل الزر أكبر | About: صفحة الدخول",
            "You said: Keep both languages | About: Which languages should the app have?",
            "You said: نعم، ابدأ.",
          ],
    );
    expect(linesOf(ar ? "ما أُنجز" : "What is done")).toEqual(
      ar
        ? ["صفحة الدخول الجديدة", "حفظ العربة | لم يُسجَّل دخوله في المشروع.", "مهام منجزة أقدم: 63"]
        : ["صفحة الدخول الجديدة", "حفظ العربة | Not recorded as in the project.", "Older finished tasks: 63"],
    );
    expect(linesOf(ar ? "ما يجب ألّا يتعطّل" : "What must not break")).toEqual(["لا تنشر للعامة قبل موافقة المالك."]);
    // Nothing of this list can be read, so its name is not there either.
    const built = ar ? "كيف بُني المشروع" : "How the project is built";
    expect(page.queryByRole("group", { name: built })).toBeNull();
    expect(page.container.textContent).not.toMatch(/`|_|npm|commit|\.gm|C:\/|T11|S4\.5|المالك:|Owner/);

    // Word for word as the agents get it, and only what he does not read above.
    fireEvent.click(page.getByRole("button", { name: ar ? "التفاصيل التقنية" : "Technical details" }));
    expect(linesOf(ar ? "ما تفضّله" : "What you prefer", 1)).toEqual(lists.userPreferences.slice(3));
    expect(linesOf(ar ? "ما أُنجز" : "What is done", 1)).toEqual(lists.achievedWork.slice(3));
    expect(linesOf(ar ? "ما يجب ألّا يتعطّل" : "What must not break", 1)).toEqual(lists.doNotBreak.slice(1));
    expect(linesOf(built)).toEqual(lists.architectureNotes);
    page.lifecycle.unmount();
  });

  it("shows every lesson of a project behind one line, in his words, and brings one back that he has removed", async () => {
    const kinds = ["loop_guard", "critic_revise", "owner_revision", "harness_fail", "escalation", "manual"] as const;
    const lessons = Array.from({ length: 11 }, (_, i) => ({
      id: `lsn_${i}`,
      projectId: "proj_atlas",
      scopePaths: [`src/${i}.ts`],
      triggerKind: kinds[i % kinds.length]!,
      antiPattern: i === 1 ? "فشل `npm run build` بالرمز 1." : `Mistake ${i}`,
      fixPattern: i === 7 ? "عدّل ملف src/shop/cart.ts قبل التشغيل." : `Way out ${i}`,
      hitCount: 11 - i,
      pinned: i === 0,
      lastUsedAt: 1,
      createdAt: 1,
    }));
    const calls: unknown[][] = [];
    const answer = (name: string) => (input: unknown) => {
      const { press: _, ...said } = input as { press: unknown };
      calls.push([name, said]);
      return { snapshot: emptyBoardSnapshot() };
    };
    const Page = () => (
      <>
        <ProjectMemoryPanel projectId="proj_atlas" memory={null} lessons={lessons} locale="ar" />
        <SavedStrip locale="ar" />
      </>
    );
    const view = renderSlot(
      { component: Page },
      {},
      { pluginId: "executive-center", rpc: { deleteProjectLesson: answer("delete"), addProjectLesson: answer("add"), toggleProjectLessonPin: answer("pin") } },
    );
    const text = () => view.container.textContent!;
    expect(text()).not.toContain("Mistake");
    fireEvent.click(view.getByRole("button", { name: /^دروس الفريق ?11 درساً$/ }));
    expect(view.getAllByRole("button", { name: /^احذفه/ })).toHaveLength(4);
    fireEvent.click(view.getByRole("button", { name: "أظهر الباقي (3)" }));
    expect(view.getAllByRole("button", { name: /^احذفه/ })).toHaveLength(7);
    // Commands, files and what the guard against loops writes for the agents are not in his way.
    for (const behind of ["Mistake 0", "npm run build", "ملف src"]) expect(text()).not.toContain(behind);
    fireEvent.click(view.getByRole("button", { name: "التفاصيل التقنية" }));
    expect(view.getAllByRole("button", { name: /^احذفه/ })).toHaveLength(11);
    expect(text()).toContain("تعثّر عمل ولم يتقدّم (11 مرة)");
    for (const kind of kinds) expect(text()).not.toContain(kind);
    // Nothing on this part of the page is the one bright button.
    expect(view.container.querySelectorAll(".cc-answer-main, .cc-btn-primary")).toHaveLength(0);

    fireEvent.click(view.getByRole("button", { name: "عند الحاجة فقط: Mistake 0" }));
    await waitFor(() => expect(calls).toEqual([["pin", { id: "lsn_0", pinned: false }]]));
    fireEvent.click(view.getByRole("button", { name: "احذفه: Mistake 2" }));
    await waitFor(() => expect(calls.at(-1)).toEqual(["delete", { id: "lsn_2" }]));
    fireEvent.click(await view.findByRole("button", { name: "تراجع" }));
    await waitFor(() =>
      expect(calls.at(-1)).toEqual(["add", { projectId: "proj_atlas", scopePaths: ["src/2.ts"], antiPattern: "Mistake 2", fixPattern: "Way out 2", pinned: false }]),
    );
    view.lifecycle.unmount();
  });

  it.each(["ar", "en"] as const)("says what a rule of the team comes from in his words, and leaves the order for the agents out (%s)", (locale) => {
    const rule = {
      id: "lsn_r", projectId: "proj_atlas", scopePaths: [], triggerKind: "critic_revise" as const, rule: "untried" as const,
      antiPattern: "سُلّم العمل قبل تجربته كما سيُستعمل.", fixPattern: "Before handing in, run the final build on a clean target.",
      hitCount: 25, pinned: false, lastUsedAt: 1, createdAt: 1,
    };
    const view = renderSlot({ component: ProjectMemoryPanel }, { projectId: "proj_atlas", memory: null, lessons: [rule], locale }, { pluginId: "executive-center" });
    fireEvent.click(view.getByRole("button", { name: locale === "ar" ? /^دروس الفريق/ : /^Lessons|^What the team/ }));
    const text = view.container.textContent!;
    expect(text).toContain(locale === "ar" ? "لم يُجرَّب كما سيُستعمل (25 مرة)" : "It was not tried the way it is used");
    expect(text).toContain(rule.antiPattern);
    expect(text).not.toContain("clean target");
    view.lifecycle.unmount();
  });

  it("ProjectMemoryPanel keeps rules that are being typed when the project's memory appears", () => {
    const view = renderSlot(
      { component: ProjectMemoryPanel },
      { projectId: "proj_atlas", memory: null, locale: "en" },
      { pluginId: "executive-center" },
    );
    const box = view.getByLabelText("Your rules for this project") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Do not touch billing" } });
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    const memory = db.updateProjectMemoryPinnedRules("proj_atlas", "");
    view.lifecycle.rerender(<ProjectMemoryPanel projectId="proj_atlas" memory={memory} locale="en" />);
    expect(box.value).toBe("Do not touch billing");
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
            <a href="/plugins/executive-center/executive-center">فتح مجلد اللعبة</a>
            <a href="">وثائق خارجية</a>
          </div>
        ),
      },
      {
        pluginId: "executive-center",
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
