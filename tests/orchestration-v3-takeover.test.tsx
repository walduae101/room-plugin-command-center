// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { CommandCenterDb } from "../src/server/db";
import {
  discoverHostCapabilities,
  formatCapabilitiesForPrompt,
  resetCapabilityCacheForTest,
} from "../src/server/capability-registry";
import {
  clearInteractionBridgeState,
  listCachedPendingInteractions,
  respondToPendingInteraction,
} from "../src/server/interaction-bridge";
import {
  captureTaskBrowserEvidence,
  inspectTaskRuntimeResources,
  revealOrReleaseTaskBrowser,
} from "../src/server/browser-and-terminal";
import {
  requestAgentTakeoverHandoff,
  resumeTaskFromTakeover,
  takeOverTaskLive,
} from "../src/server/takeover";
import { dispatchTaskStep, handleThreadEvent } from "../src/server/orchestrator";
import {
  defaultCapabilityPolicyForMode,
  emptyBoardSnapshot,
  evaluateHumanOnlyClaim,
  formatWorkerInstructions,
} from "../src/shared/model";
import { CapabilitiesHub } from "../src/app/CapabilitiesHub";
import { DeskMonitor } from "../src/app/DeskMonitor";

describe("AI Agent Orchestration v3.0 — Full Capabilities, Interaction Bridge & Bidirectional Live Takeover", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    resetCapabilityCacheForTest();
    clearInteractionBridgeState();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDb(mode: "supervised" | "autopilot_gated" | "full_autonomous" = "full_autonomous") {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      autonomyMode: mode,
      autopilotEnabled: true,
      autoAdvancePipeline: true,
    });
    return db;
  }

  function makeBaseRoom(overrides?: Record<string, unknown>) {
    return {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: {
          list: vi.fn(async () => [
            {
              id: "host_1",
              name: "Atlas-PC",
              platform: "win32",
              status: "connected",
              maxPermissionMode: "full",
            },
          ]),
        },
        cloudroom: {
          connectors: vi.fn(async ({ action }: { action: string }) => {
            if (action === "list") {
              return {
                connectors: [
                  {
                    id: "conn_1",
                    name: "media-kit",
                    status: "connected",
                    authKind: "oauth",
                    toolCount: 24,
                    url: "https://example.com/mcp",
                  },
                ],
                catalog: [
                  {
                    slug: "supabase",
                    label: "Supabase",
                    description: "Postgres & SQL",
                    url: "https://mcp.supabase.com/mcp",
                    authKind: "oauth",
                  },
                ],
              };
            }
            return { ok: true, status: "connected" };
          }),
        },
        experimental_desktopBrowsers: {
          listInstances: vi.fn(async () => ({
            instances: [{ instanceId: "inst_1", generation: "gen_1" }],
          })),
          listTabs: vi.fn(async () => ({
            tabs: [
              {
                tabId: "tab_1",
                url: "http://localhost:5173",
                title: "Atlas Preview",
                controlled: true,
                leaseId: "lease_1",
              },
            ],
          })),
          releaseControl: vi.fn(async () => ({ ok: true })),
          revealTab: vi.fn(async () => ({ ok: true })),
          captureTab: vi.fn(async () => ({
            mimeType: "image/jpeg",
            width: 320,
            height: 200,
            base64: Buffer.from("fake-jpeg-bytes").toString("base64"),
          })),
        },
        plugins: {
          list: vi.fn(async () => [
            { id: "computer-use", status: "running", enabled: true },
            { id: "secrets", status: "running", enabled: true },
            { id: "forage", status: "running", enabled: true },
          ]),
          callRpc: vi.fn(async () => ({ threads: [] })),
        },
        skills: {
          list: vi.fn(async () => [
            { name: "browser-harness" },
            { name: "computer-use" },
            { name: "room-cli" },
          ]),
        },
        terminals: {
          list: vi.fn(async () => ({
            sessions: [{ id: "term_1", title: "vite dev", status: "running" }],
          })),
          output: vi.fn(async () => ({
            chunks: [
              {
                seq: 1,
                dataBase64: Buffer.from("Local: http://localhost:5173/\n").toString("base64"),
              },
            ],
            nextSeq: 2,
            truncated: false,
          })),
        },
        threads: {
          spawn: vi.fn(async () => ({ id: "thr_spawned", environmentId: "env_1" })),
          get: vi.fn(async () => ({ id: "thr_1", status: "active" })),
          update: vi.fn(async () => ({ ok: true })),
          send: vi.fn(async () => ({ ok: true })),
          stop: vi.fn(async () => ({ ok: true, cancelledRetries: 0 })),
          interactions: {
            list: vi.fn(async () => []),
            respond: vi.fn(async () => ({ ok: true })),
            resolve: vi.fn(async () => ({ ok: true })),
          },
        },
        ...(overrides ?? {}),
      },
    };
  }

  it("Pillar 1: discovers live host capabilities & injects Execution Ladder digest within <= 3500 chars", async () => {
    const db = makeDb("full_autonomous");
    const room = makeBaseRoom();
    const inv = await discoverHostCapabilities(room as never, {
      force: true,
      projectId: "proj_atlas",
    });

    expect(inv.hostId).toBe("host_1");
    expect(inv.maxPermissionMode).toBe("full");
    expect(inv.browserWindowAvailable).toBe(true);
    expect(inv.computerUseRunning).toBe(true);
    expect(inv.connectors[0]?.name).toBe("media-kit");
    expect(inv.connectors[0]?.toolCount).toBe(24);
    expect(inv.connectorCatalog[0]?.slug).toBe("supabase");

    const digest = formatCapabilitiesForPrompt(
      inv,
      defaultCapabilityPolicyForMode("full_autonomous"),
      420,
    );
    expect(digest).toContain("MCP(media-kit:24)");
    expect(digest).toContain("GUI(room-cli computer-use)");
    expect(digest).toContain("LiveTakeover");

    const task = db.createTask({ projectId: "proj_atlas", title: "Verify UI in browser" });
    const inst = formatWorkerInstructions(db.getSnapshot(), task, null, null, [], digest);
    expect(inst).toContain("Tools Ladder:");
    expect(inst.length).toBeLessThanOrEqual(3500);
  });

  it("Pillar 2: applies permissionMode=full on full_autonomous, auto on supervised, and blocks offloading browser/GUI/MCP/terminal tasks to humans", async () => {
    const dbFull = makeDb("full_autonomous");
    const taskFull = dbFull.createTask({ projectId: "proj_atlas", title: "Run full flow" });
    const room = makeBaseRoom();
    await discoverHostCapabilities(room as never, { force: true });
    await dispatchTaskStep(room as never, dbFull, taskFull.id);
    expect(room.sdk.threads.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "full" }),
    );

    const dbSup = makeDb("supervised");
    const taskSup = dbSup.createTask({ projectId: "proj_atlas", title: "Run supervised flow" });
    (room.sdk.threads.spawn as ReturnType<typeof vi.fn>).mockClear();
    await dispatchTaskStep(room as never, dbSup, taskSup.id);
    expect(room.sdk.threads.spawn).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "auto" }),
    );

    expect(
      evaluateHumanOnlyClaim({
        title: "Open localhost and run browser UI QA screenshot check",
        humanOnlyReason: "physical_device_or_hardware",
        humanOnlyJustification: "Want human to click the buttons in browser manually.",
        requireJustification: true,
      }).allowed,
    ).toBe(false);

    expect(
      evaluateHumanOnlyClaim({
        title: "Test desktop GUI window via computer-use automation",
        humanOnlyReason: "physical_device_or_hardware",
        humanOnlyJustification: "Needs clicking desktop app buttons.",
        requireJustification: true,
      }).allowed,
    ).toBe(false);

    expect(
      evaluateHumanOnlyClaim({
        title: "Call MCP connector tool via room-cli connectors",
        requireJustification: true,
      }).allowed,
    ).toBe(false);

    expect(
      evaluateHumanOnlyClaim({
        title: "Start vite dev server in persistent PTY terminal",
        requireJustification: true,
      }).allowed,
    ).toBe(false);
  });

  it("Pillar 3: intercepts interaction.pending (computer-use-approval & approval) without blocking task and responds officially", async () => {
    const db = makeDb("autopilot_gated");
    const task = db.createTask({ projectId: "proj_atlas", title: "Inspect desktop app" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_cu" }, "owner");

    const cuInteraction = {
      id: "int_cu_1",
      status: "pending",
      createdAt: Date.now(),
      origin: {
        kind: "plugin",
        pluginId: "computer-use",
        rendererId: "computer-use-approval",
      },
      payload: {
        kind: "plugin",
        title: "Allow this thread to use Computer Use?",
        data: { app: { name: "Notepad" }, tool: "run_steps", purpose: "Verify UI" },
      },
    };
    const cmdInteraction = {
      id: "int_cmd_1",
      status: "pending",
      createdAt: Date.now() + 1,
      payload: {
        kind: "approval",
        reason: "Needs write permission",
        availableDecisions: ["allow_once", "allow_for_session", "deny"],
        subject: { kind: "command", command: "npm test", cwd: "/atlas" },
      },
    };

    const respondMock = vi.fn(async () => ({ ok: true }));
    const resolveMock = vi.fn(async () => ({ ok: true }));
    const room = makeBaseRoom({
      threads: {
        list: vi.fn(),
        spawn: vi.fn(),
        get: vi.fn(async () => ({ id: "thr_cu", status: "active" })),
        update: vi.fn(async () => ({ ok: true })),
        send: vi.fn(async () => ({ ok: true })),
        stop: vi.fn(async () => ({ ok: true })),
        interactions: {
          list: vi.fn(async () => [cuInteraction, cmdInteraction]),
          respond: respondMock,
          resolve: resolveMock,
        },
      },
    });

    await handleThreadEvent(room as never, db, "attention", "thr_cu");

    // Task stays doing — NOT blocked!
    expect(db.getTask(task.id)?.stage).toBe("doing");
    const cached = listCachedPendingInteractions("proj_atlas");
    expect(cached.length).toBe(2);
    expect(cached[0]?.category).toBe("computer_use_approval");
    expect(cached[1]?.category).toBe("provider_approval");

    await respondToPendingInteraction(room as never, db, {
      threadId: "thr_cu",
      interactionId: "int_cu_1",
      category: "computer_use_approval",
      decision: "thread",
    });
    expect(respondMock).toHaveBeenCalledWith({
      threadId: "thr_cu",
      interactionId: "int_cu_1",
      value: { decision: "thread" },
    });

    await respondToPendingInteraction(room as never, db, {
      threadId: "thr_cu",
      interactionId: "int_cmd_1",
      category: "provider_approval",
      decision: "allow_once",
    });
    expect(resolveMock).toHaveBeenCalledWith({
      threadId: "thr_cu",
      interactionId: "int_cmd_1",
      resolution: { decision: "allow_once", grantedPermissions: null },
    });
    expect(listCachedPendingInteractions("proj_atlas").length).toBe(0);
  });

  it("Pillar 4: inspects browser tabs & PTY terminals, reveals/releases lease, and captures JPEG evidence", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-v3-ev-"));
    tempDirs.push(repoDir);
    const db = makeDb("full_autonomous");
    db.updateProjectProfile({ projectId: "proj_atlas", sourcePath: repoDir });
    const task = db.createTask({ projectId: "proj_atlas", title: "Preview web UI" });
    db.updateTask(
      task.id,
      { stage: "doing", activeThreadId: "thr_web", environmentId: "env_web" },
      "owner",
    );

    const room = makeBaseRoom();
    const resources = await inspectTaskRuntimeResources(room as never, db, task.id);
    expect(resources.browserTabs.length).toBe(1);
    expect(resources.browserTabs[0]?.leaseId).toBe("lease_1");
    expect(resources.terminals.length).toBe(1);
    expect(resources.terminals[0]?.tailText).toContain("localhost:5173");

    await revealOrReleaseTaskBrowser(room as never, db, {
      taskId: task.id,
      tabId: "tab_1",
      releaseLease: true,
    });
    expect(room.sdk.experimental_desktopBrowsers.releaseControl).toHaveBeenCalledWith(
      expect.objectContaining({ leaseId: "lease_1" }),
    );
    expect(room.sdk.experimental_desktopBrowsers.revealTab).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: "tab_1" }),
    );
    expect(room.sdk.threads.update).toHaveBeenCalledWith({
      threadId: "thr_web",
      visibility: "visible",
    });

    const cap = await captureTaskBrowserEvidence(room as never, db, {
      taskId: task.id,
      tabId: "tab_1",
    });
    expect(cap.ok).toBe(true);
    expect(cap.filePath && fs.existsSync(cap.filePath)).toBe(true);
    expect(db.listEvidenceForTask(task.id).length).toBe(1);
  });

  it("Pillar 5: executes bidirectional Live Takeover (agent->human via hq_worker_request_help, human->agent live, and resume same thread)", async () => {
    const sqlite = new Database(":memory:");
    const tools = new Map<string, { execute: (p: unknown) => Promise<unknown> }>();
    const sendMock = vi.fn(async () => ({ ok: true }));
    const stopMock = vi.fn(async () => ({ ok: true, cancelledRetries: 0 }));
    const updateMock = vi.fn(async () => ({ ok: true }));
    let disposeFn: (() => void) | null = null;

    const base = makeBaseRoom({
      projects: { list: vi.fn(async () => [{ id: "proj_atlas", name: "Atlas" }]) },
      threads: {
        spawn: vi.fn(async () => ({ id: "thr_tko" })),
        get: vi.fn(async () => ({ id: "thr_tko", status: "active" })),
        update: updateMock,
        send: sendMock,
        stop: stopMock,
        interactions: { list: vi.fn(async () => []), respond: vi.fn(), resolve: vi.fn() },
      },
    });
    const room = {
      ...base,
      storage: {
        database: () => sqlite,
        kv: {
          get: vi.fn(async () => undefined),
          set: vi.fn(async () => undefined),
          delete: vi.fn(async () => undefined),
          list: vi.fn(async () => []),
        },
      },
      agents: {
        configure: vi.fn(),
        registerTool: (def: { name: string; execute: (p: unknown) => Promise<unknown> }) => {
          tools.set(def.name, def);
        },
      },
      rpc: { register: vi.fn() },
      cli: { register: vi.fn() },
      background: { schedule: vi.fn() },
      http: { route: vi.fn() },
      events: { on: vi.fn() },
      experimental_hooks: { on: vi.fn() },
      onDispose: (fn: () => void) => {
        disposeFn = fn;
      },
    };

    await plugin(room as never);

    try {
      const db = new CommandCenterDb(sqlite);
      const task = db.createTask({ projectId: "proj_atlas", title: "OAuth login check" });
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_tko" }, "owner");

      // Agent -> Human handoff via extended hq_worker_request_help
      const helpTool = tools.get("hq_worker_request_help");
      expect(helpTool).toBeDefined();
      const rawToolRes = (await helpTool!.execute({
        taskId: task.id,
        prompt: "Hit 2FA challenge on sign-in",
        choices: ["I completed 2FA"],
        takeoverKind: "captcha_or_2fa",
        targetUrl: "https://example.com/login",
      })) as string | { content?: Array<{ text?: string }> };
      const resText =
        typeof rawToolRes === "string"
          ? rawToolRes
          : (rawToolRes?.content?.[0]?.text ?? "{}");
      const res = JSON.parse(resText) as { ok: boolean; routedTo: string };
      expect(res.ok).toBe(true);
      expect(res.routedTo).toBe("human_takeover");

      const open = db.findOpenTakeoverByTask(task.id);
      expect(open?.status).toBe("waiting_human");
      expect(open?.kind).toBe("captcha_or_2fa");
      expect(updateMock).toHaveBeenCalledWith({
        threadId: "thr_tko",
        visibility: "visible",
      });

      // Idle while takeover open must NOT stop the thread
      stopMock.mockClear();
      await handleThreadEvent(room as never, db, "idle", "thr_tko");
      expect(stopMock).not.toHaveBeenCalled();

      // Human -> Agent manual takeover
      const live = await takeOverTaskLive(room as never, db, task.id);
      expect(live.session.status).toBe("human_active");

      // Resume exact same thread
      const resumed = await resumeTaskFromTakeover(room as never, db, {
        takeoverId: live.session.id,
        ownerNote: "2FA completed and session saved.",
      });
      expect(resumed.status).toBe("resumed");
      expect(sendMock).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thr_tko",
          mode: "queue-if-active",
        }),
      );

      // Direct helper smoke check
      const t2 = db.createTask({ projectId: "proj_atlas", title: "Secondary handoff" });
      const s2 = await requestAgentTakeoverHandoff(room as never, db, {
        taskId: t2.id,
        kind: "secret_or_key",
        summary: "Provide API key securely",
      });
      expect(s2.status).toBe("waiting_human");
    } finally {
      (disposeFn as (() => void) | null)?.();
      sqlite.close();
    }
  });

  it("Pillar 6: renders CapabilitiesHub & DeskMonitor live approvals/takeover tray in Arabic RTL with Western digits and 0 nested buttons", async () => {
    const db = makeDb("full_autonomous");
    const task = db.createTask({ projectId: "proj_atlas", title: "اختبار واجهة سطح المكتب" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_ui" }, "owner");
    const tko = db.createTakeoverSession({
      taskId: task.id,
      projectId: "proj_atlas",
      threadId: "thr_ui",
      kind: "captcha_or_2fa",
      status: "waiting_human",
      summary: "مطلوب إكمال رمز 2FA للمتابعة",
      instructionsAr: "أكمل الرمز في التبويب ثم اضغط استئناف.",
      instructionsEn: "Finish 2FA then resume.",
    });

    const snap = emptyBoardSnapshot();
    snap.projects = db.getSnapshot().projects;
    snap.tasks = [db.getTask(task.id)!];
    snap.takeoverSessions = [tko];
    snap.pendingInteractions = [
      {
        id: "int_ui_1",
        threadId: "thr_ui",
        taskId: task.id,
        projectId: "proj_atlas",
        taskTitle: task.title,
        category: "computer_use_approval",
        pluginId: "computer-use",
        rendererId: "computer-use-approval",
        title: "السماح بالتحكم في التطبيق؟",
        detail: "App: Notepad · Tool: run_steps",
        availableDecisions: ["thread", "always", "deny"],
        questions: [],
        createdAt: Date.now(),
        expiresAt: null,
      },
    ];
    snap.capabilities = {
      hostId: "host_1",
      hostName: "Atlas-PC",
      platform: "win32",
      maxPermissionMode: "full",
      browserWindowAvailable: true,
      browserInstanceId: "inst_1",
      browserGeneration: "gen_1",
      browserHarnessInstalled: true,
      computerUseRunning: true,
      computerUseActiveThreadIds: [],
      connectors: [
        {
          id: "conn_1",
          name: "media-kit",
          status: "connected",
          authKind: "oauth",
          toolCount: 24,
        },
      ],
      connectorCatalog: [
        {
          slug: "supabase",
          label: "Supabase",
          description: "Postgres & SQL",
          url: "https://mcp.supabase.com/mcp",
          authKind: "oauth",
        },
      ],
      availablePluginClis: ["computer-use", "secrets", "forage"],
      skillCount: 12,
      keySkills: ["browser-harness", "computer-use"],
      refreshedAt: Date.now(),
    };

    const responded: unknown[] = [];
    const resumed: unknown[] = [];
    const connected: unknown[] = [];

    const hub = renderSlot(
      { component: CapabilitiesHub },
      { project: snap.projects[0]!, capabilities: snap.capabilities, locale: "ar" },
      {
        pluginId: "command-center",
        rpc: {
          connectMcpConnector: (input: unknown) => {
            connected.push(input);
            return { ok: true, capabilities: snap.capabilities, snapshot: snap };
          },
          getCapabilitiesAndPolicies: () => ({ capabilities: snap.capabilities, snapshot: snap }),
        },
      },
    );
    expect(hub.container.textContent).toContain("القدرات الكاملة وموصّلات MCP");
    expect(hub.container.textContent).toContain("media-kit");
    expect(hub.container.textContent).toContain("24 أداة");
    expect(hub.container.querySelectorAll("button button").length).toBe(0);
    expect(/[٠-٩۰-۹]/.test(hub.container.textContent ?? "")).toBe(false);
    fireEvent.click(hub.getByRole("button", { name: "+ ربط موصّل MCP" }));
    fireEvent.click(hub.getByRole("button", { name: "ربط" }));
    await waitFor(() => expect(connected.length).toBe(1));
    hub.lifecycle.unmount();

    const desk = renderSlot(
      { component: DeskMonitor },
      {
        snapshot: snap,
        selectedProject: snap.projects[0]!,
        locale: "ar",
        onInspectTask: vi.fn(),
      },
      {
        pluginId: "command-center",
        rpc: {
          getLiveDeskSnapshot: () => ({
            activeSwarms: [],
            providerHealth: [],
            recentBrief: null,
            snapshot: snap,
          }),
          respondPendingInteraction: (input: unknown) => {
            responded.push(input);
            return { snapshot: { ...snap, pendingInteractions: [] } };
          },
          resumeTaskFromTakeover: (input: unknown) => {
            resumed.push(input);
            return { session: { ...tko, status: "resumed" }, snapshot: { ...snap, takeoverSessions: [] } };
          },
        },
      },
    );
    expect(desk.container.textContent).toContain("موافقة Computer Use");
    expect(desk.container.textContent).toContain("مطلوب إكمال رمز 2FA للمتابعة");
    expect(desk.container.querySelectorAll("button button").length).toBe(0);
    expect(/[٠-٩۰-۹]/.test(desk.container.textContent ?? "")).toBe(false);

    fireEvent.click(desk.getByRole("button", { name: "سماح لهذه الجلسة" }));
    await waitFor(() => expect(responded.length).toBe(1));

    fireEvent.click(desk.getByRole("button", { name: "أنهيت — استئناف الوكيل" }));
    await waitFor(() => expect(resumed.length).toBe(1));
    desk.lifecycle.unmount();
  });
});
