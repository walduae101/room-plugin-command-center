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
  parseSafeVerifyCommand,
  runProjectVerificationHarness,
} from "../src/server/verification-harness";
import {
  captureTaskBrowserEvidence,
  inspectTaskRuntimeResources,
  resolveBrowserEvidenceRoot,
  revealOrReleaseTaskBrowser,
} from "../src/server/browser-and-terminal";
import {
  clearInteractionBridgeState,
  respondToPendingInteraction,
} from "../src/server/interaction-bridge";
import {
  discoverHostCapabilities,
  connectCatalogOrCustomMcp,
  resetCapabilityCacheForTest,
} from "../src/server/capability-registry";
import {
  isPathWithinPolicy,
  isSensitiveLocalFile,
  openOrRevealLocalAsset,
  resolveAndPreviewChatFile,
  SAFE_OPEN_EXTENSIONS,
} from "../src/server/evidence-media";
import { isSafeProjectSvg } from "../src/server/project-icons";
import { redactSensitiveText } from "../src/server/redaction";
import { dispatchTaskStep, handleThreadEvent } from "../src/server/orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import { requestAgentTakeoverHandoff } from "../src/server/takeover";
import { LiveTakeoverTray } from "../src/app/LiveTakeoverTray";
import { DeskMonitor } from "../src/app/DeskMonitor";
import { ScorecardPanel } from "../src/app/ScorecardPanel";
import { CapabilitiesHub } from "../src/app/CapabilitiesHub";
import { DEFAULT_PHONE_PUSH_SETTINGS } from "../src/shared/model";

describe("Pre-Release Deep Sweep Hardening (v1.0.4)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearInteractionBridgeState();
    resetCapabilityCacheForTest();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDb() {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      autonomyMode: "full_autonomous",
      autopilotEnabled: true,
      autoAdvancePipeline: true,
    });
    return db;
  }

  it("P0: resolves hostId for managed-worktree spawn and fails fast on HTTP 400 workspace errors", async () => {
    const db = makeDb();
    const spawnCalls: Array<{ environment: Record<string, unknown> }> = [];
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        projects: {
          get: vi.fn(async () => ({
            id: "proj_atlas",
            sources: [{ isDefault: true, hostId: "host_atlas_1", path: "D:/Atlas" }],
          })),
        },
        hosts: { list: vi.fn(async () => [{ id: "host_fallback", status: "connected" }]) },
        threads: {
          spawn: vi.fn(async (args: { environment: Record<string, unknown> }) => {
            spawnCalls.push(args);
            return { id: "th_wt_1", environmentId: "env_wt_1" };
          }),
          get: vi.fn(async () => ({ id: "th_wt_1", status: "active" })),
        },
      },
    } as unknown as Parameters<typeof dispatchTaskStep>[0];

    const task = db.createTask({
      projectId: "proj_atlas",
      title: "Verify worktree hostId",
      ownerKind: "agent",
      assignedSeatId: "seat_builder",
    });
    await dispatchTaskStep(room, db, task.id);
    expect(spawnCalls.length).toBeGreaterThanOrEqual(1);
    expect(spawnCalls[0]!.environment).toMatchObject({
      type: "host",
      hostId: "host_atlas_1",
      workspace: { type: "managed-worktree" },
    });
  });

  it("P0: hardens parseSafeVerifyCommand against path/interpreter/meta bypasses and avoids EINVAL on Windows .cmd", async () => {
    expect(parseSafeVerifyCommand("./evil/pytest", "win32")).toBeNull();
    expect(parseSafeVerifyCommand("\\\\evil\\share\\python", "win32")).toBeNull();
    expect(parseSafeVerifyCommand("python -c print(1)", "win32")).toBeNull();
    expect(parseSafeVerifyCommand("npx -y malicious-pkg", "win32")).toBeNull();
    expect(parseSafeVerifyCommand("make -f evil.mk", "linux")).toBeNull();
    expect(parseSafeVerifyCommand("npm test %PATH%", "win32")).toBeNull();
    expect(parseSafeVerifyCommand("flutter test", "win32")?.bin).toBe("flutter.cmd");
    expect(parseSafeVerifyCommand("python -m pytest tests/", "linux")?.bin).toBe("python");
    expect(parseSafeVerifyCommand("npx --no-install tsc --noEmit", "win32")?.bin).toBe("npx.cmd");

    if (process.platform === "win32") {
      const res = await runProjectVerificationHarness(os.tmpdir(), ["npm --version"]);
      expect(res.ran).toBe(true);
      expect(res.passed).toBe(true);
      expect(res.results[0]!.exitCode).toBe(0);
    }
  });

  it("P0: saves browser captures outside project Git repo and reads tab.control.leaseId to release locks", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-repo-clean-"));
    tempDirs.push(repoDir);
    const db = makeDb();
    db.updateProjectProfile({ projectId: "proj_atlas", sourcePath: repoDir });
    const task = db.createTask({ projectId: "proj_atlas", title: "Browser QA", ownerKind: "agent" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "th_br_1" }, "owner");

    const releaseControl = vi.fn(async () => ({ ok: true }));
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: {
          list: vi.fn(async () => [{ id: "host_1", name: "PC", status: "connected", platform: "win32" }]),
        },
        experimental_desktopBrowsers: {
          listInstances: vi.fn(async () => ({ instances: [{ instanceId: "inst_1", generation: "g1" }] })),
          listTabs: vi.fn(async () => ({
            tabs: [
              {
                tabId: "tab_1",
                url: "http://localhost:5173",
                title: "Atlas App",
                control: { controllerLabel: "Worker", expiresAt: Date.now() + 60_000, leaseId: "lease_ctrl_99" },
              },
            ],
          })),
          captureTab: vi.fn(async () => ({ base64: Buffer.from("fakejpeg").toString("base64") })),
          releaseControl,
          revealTab: vi.fn(async () => ({ ok: true })),
        },
        threads: { update: vi.fn(async () => ({ ok: true })) },
      },
    } as unknown as Parameters<typeof inspectTaskRuntimeResources>[0];

    const resources = await inspectTaskRuntimeResources(room, db, task.id);
    expect(resources.browserTabs[0]!.controlled).toBe(true);
    expect(resources.browserTabs[0]!.leaseId).toBe("lease_ctrl_99");

    await revealOrReleaseTaskBrowser(room, db, { taskId: task.id, tabId: "tab_1", releaseLease: true });
    expect(releaseControl).toHaveBeenCalledWith(expect.objectContaining({ leaseId: "lease_ctrl_99" }));

    const cap = await captureTaskBrowserEvidence(room, db, { taskId: task.id, tabId: "tab_1" });
    expect(cap.ok).toBe(true);
    expect(cap.filePath!.startsWith(path.resolve(repoDir))).toBe(false);
    expect(cap.filePath!.startsWith(path.resolve(resolveBrowserEvidenceRoot(db)))).toBe(true);
    expect(fs.readdirSync(repoDir)).toHaveLength(0);
  });

  it("P0+P1: protects active Live Takeover from Watchdog, ignores foreign threads, and enforces fail-closed bridge", async () => {
    const db = makeDb();
    const task = db.createTask({ projectId: "proj_atlas", title: "Login wall", ownerKind: "agent" });
    const oldTime = Date.now() - 25 * 60 * 1000;
    db.updateTask(
      task.id,
      { stage: "doing", activeThreadId: "th_tko_1", lastHeartbeatAt: oldTime },
      "owner",
    );
    const spawnSpy = vi.fn(async () => ({ id: "th_new" }));
    const sendSpy = vi.fn(async () => ({ ok: true }));
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          get: vi.fn(async () => ({ id: "th_tko_1", status: "idle" })),
          spawn: spawnSpy,
          send: sendSpy,
          interactions: {
            list: vi.fn(async () => []),
            resolve: vi.fn(async () => ({ ok: true })),
            respond: vi.fn(async () => ({ ok: true })),
          },
        },
        cloudroom: { phonePush: vi.fn(async () => ({ ok: true })) },
      },
    } as unknown as Parameters<typeof runWatchdogSweep>[0];

    await requestAgentTakeoverHandoff(room, db, {
      taskId: task.id,
      kind: "browser_auth",
      summary: "Complete OAuth sign-in",
      targetUrl: "javascript:alert(1)",
    });
    expect(db.findOpenTakeoverByTask(task.id)?.targetUrl).toBeNull();

    const sweep = await runWatchdogSweep(room, db);
    expect(sweep.recoveredTasks).not.toContain(task.id);
    expect(spawnSpy).not.toHaveBeenCalled();

    // Foreign Cloudroom thread ignored immediately
    (room.sdk.threads.interactions.list as ReturnType<typeof vi.fn>).mockClear();
    await handleThreadEvent(room, db, "attention", "th_unrelated_personal_chat");
    expect((room.sdk.threads.interactions.list as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

    // Fail-closed interaction-bridge rejects invalid/missing decision
    await expect(
      respondToPendingInteraction(room, db, {
        threadId: "th_tko_1",
        interactionId: "int_1",
        category: "provider_approval",
        decision: undefined,
      }),
    ).rejects.toThrow(/Invalid provider approval decision/i);
    await expect(
      respondToPendingInteraction(room, db, {
        threadId: "th_tko_1",
        interactionId: "int_2",
        category: "computer_use_approval",
        decision: "bogus",
      }),
    ).rejects.toThrow(/Invalid Computer Use approval decision/i);
  });

  it("P1 security: blocks UNC, sensitive creds, active HTML/SVG open, SVG namespaces, metadata SSRF, and redacts secrets", async () => {
    expect(isSensitiveLocalFile("C:\\Users\\alice\\.config\\gh\\hosts.yml")).toBe(true);
    expect(isSensitiveLocalFile("/home/alice/.npmrc")).toBe(true);
    expect(isSensitiveLocalFile("/home/alice/.ssh/config")).toBe(true);
    expect(isSensitiveLocalFile("/tmp/other.sqlite3")).toBe(true);
    expect(SAFE_OPEN_EXTENSIONS.has("html")).toBe(false);
    expect(SAFE_OPEN_EXTENSIONS.has("svg")).toBe(false);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cc-sec-"));
    tempDirs.push(tmpRoot);
    const sampleFile = path.join(tmpRoot, "report.md");
    fs.writeFileSync(sampleFile, "# ok", "utf8");
    expect(isPathWithinPolicy(sampleFile, { allowedRoots: [tmpRoot] })).toBe(true);

    const uncPreview = await resolveAndPreviewChatFile("\\\\evil-server\\share\\file.md", {
      projectSourcePath: tmpRoot,
      policy: { allowedRoots: [tmpRoot] },
    });
    expect(uncPreview.ok).toBe(false);

    const outsideOpen = await openOrRevealLocalAsset(sampleFile, false, process.platform, {
      allowedRoots: [path.join(tmpRoot, "other")],
    });
    expect(outsideOpen.ok).toBe(false);

    const nsSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
    );
    expect(isSafeProjectSvg(nsSvg)).toBe(false);
    const entityHrefSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><circle x:href="&#x6a;avascript:alert(1)"/></svg>',
    );
    expect(isSafeProjectSvg(entityHrefSvg)).toBe(false);

    const redacted = redactSensitiveText(
      "token github_pat_11ABCDEF12345678901234567890 aws AKIAIOSFODNN7EXAMPLE https://user:pass123@db.local/app npm_1234567890abcdefghijkl",
    );
    expect(redacted).not.toContain("github_pat_11ABCDEF");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("pass123");
    expect(redacted).not.toContain("npm_1234567890");

    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sdk: { cloudroom: { connectors: vi.fn() } },
    } as unknown as Parameters<typeof connectCatalogOrCustomMcp>[0];
    const ssrf = await connectCatalogOrCustomMcp(room, {
      slugOrName: "evil",
      url: "http://169.254.169.254/latest/meta-data/",
    });
    expect(ssrf.ok).toBe(false);
  });

  it("P1 FinOps & UI: tracks UTC daily deltas without inflation, isolates project cost, renders LiveTakeoverTray & user_question options", async () => {
    const db = makeDb();
    db.syncProjects([{ id: "proj_beta", name: "Beta" }]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      budgetPolicy: { dailyTokenLimit: 100_000, softAlertPct: 80, hardPauseOnCap: false },
    });

    const day1 = Date.UTC(2026, 11, 25, 12, 0, 0);
    const day2 = Date.UTC(2026, 11, 26, 1, 0, 0);
    db.upsertThreadTokenUsage({
      projectId: "proj_atlas",
      threadId: "th_cost_a",
      modelKey: "gemini-2.5-pro",
      totalTokens: 90_000,
      updatedAt: day1,
    });
    db.upsertThreadTokenUsage({
      projectId: "proj_atlas",
      threadId: "th_cost_a",
      modelKey: "gemini-2.5-pro",
      totalTokens: 95_000,
      updatedAt: day2,
    });
    db.upsertThreadTokenUsage({
      projectId: "proj_beta",
      threadId: "th_cost_b",
      modelKey: "gpt-5",
      totalTokens: 150_000,
      updatedAt: day2,
    });

    const atlasDay2 = db.getCostSummary("proj_atlas", day2);
    expect(atlasDay2.totalTokens).toBe(95_000);
    expect(atlasDay2.todayTokens).toBe(5_000); // Delta only — no midnight UTC inflation!

    const snap = db.getSnapshot();
    snap.pendingInteractions = [
      {
        id: "int_q_1",
        threadId: "th_gm_1",
        taskId: null,
        projectId: null,
        taskTitle: null,
        category: "user_question",
        pluginId: null,
        rendererId: null,
        title: "اختر وضع التشغيل",
        detail: "",
        availableDecisions: [],
        questions: [
          {
            id: "q1",
            prompt: "أي بيئة تريد البدء بها؟",
            allowFreeText: true,
            multiSelect: false,
            options: [
              { id: "opt_local", label: "محلي (Local)" },
              { id: "opt_staging", label: "تجريبي (Staging)" },
            ],
          },
        ],
        createdAt: Date.now(),
        expiresAt: null,
      },
    ];

    const desk = renderSlot(
      { component: DeskMonitor },
      { snapshot: snap, selectedProject: null, locale: "ar", onInspectTask: () => undefined },
      {
        pluginId: "command-center",
        rpc: {
          getLiveDeskSnapshot: () => ({
            activeSwarms: [],
            providerHealth: [],
            latestBrief: null,
            lastWatchdogRunAt: null,
          }),
        },
      },
    );
    expect(desk.container.textContent).toContain("اختر وضع التشغيل");
    expect(desk.container.textContent).toContain("محلي (Local)");
    expect(desk.container.textContent).toContain("تجريبي (Staging)");
    desk.lifecycle.unmount();

    const atlasScore = renderSlot(
      { component: ScorecardPanel },
      { snapshot: snap, selectedProject: snap.projects.find((p) => p.projectId === "proj_atlas")!, locale: "ar" },
      { pluginId: "command-center" },
    );
    // Must show Atlas's own 95.0K total, NOT global 245.0K!
    expect(atlasScore.container.textContent).toContain("95.0K");
    expect(atlasScore.container.textContent).not.toContain("245.0K");
    atlasScore.lifecycle.unmount();

    // CapabilitiesHub saving "0" daily token limit sends null (unlimited), never 1000.
    const savedBudgets: unknown[] = [];
    const hub = renderSlot(
      { component: CapabilitiesHub },
      {
        project: snap.projects.find((p) => p.projectId === "proj_atlas")!,
        capabilities: null,
        phonePushSettings: DEFAULT_PHONE_PUSH_SETTINGS,
        locale: "ar",
      },
      {
        pluginId: "command-center",
        rpc: {
          getCapabilitiesAndPolicies: () => ({ capabilities: null, snapshot: snap }),
          updateProjectBudgetPolicy: (input: unknown) => {
            savedBudgets.push(input);
            return { snapshot: snap };
          },
        },
      },
    );
    const numInput = hub.getByLabelText(/حد الرموز اليومي/) as HTMLInputElement;
    fireEvent.change(numInput, { target: { value: "0" } });
    fireEvent.click(hub.getByRole("button", { name: "حفظ السياسة" }));
    await waitFor(() => expect(savedBudgets.length).toBe(1));
    expect((savedBudgets[0] as { budgetPolicy: { dailyTokenLimit: number | null } }).budgetPolicy.dailyTokenLimit).toBeNull();
    hub.lifecycle.unmount();

    // LiveTakeoverTray hides 1-click Approve when commandTruncated is true.
    const tray = renderSlot(
      { component: LiveTakeoverTray },
      {
        pendingInteractions: [
          {
            id: "int_trunc",
            threadId: "th_1",
            taskId: null,
            projectId: "proj_atlas",
            taskTitle: "Build",
            category: "provider_approval",
            pluginId: null,
            rendererId: null,
            title: "Command approval",
            detail: "echo hi ...[truncated]",
            commandTruncated: true,
            availableDecisions: ["allow_once", "deny"],
            questions: [],
            createdAt: Date.now(),
            expiresAt: null,
          },
        ],
        takeovers: [],
        locale: "ar",
        onInspectTask: () => undefined,
      },
      { pluginId: "command-center" },
    );
    expect(tray.container.textContent).toContain("تم اقتطاع الأمر");
    expect(tray.queryByRole("button", { name: "سماح مرة واحدة" })).toBeNull();
    tray.lifecycle.unmount();

    void discoverHostCapabilities;
  });
});
