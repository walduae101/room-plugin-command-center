// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { CommandCenterDb } from "../src/server/db";
import {
  isSafeAbsoluteLocalPath,
  isSafeExternalWorkerArtifactPath,
  isSensitiveLocalFile,
} from "../src/server/evidence-media";
import { isSafeMcpCustomUrl } from "../src/server/capability-registry";
import { parseSafeVerifyCommand } from "../src/server/verification-harness";
import { executeMergeProjects, previewMergeProjects } from "../src/server/project-merge";
import { isSafeProjectSvg } from "../src/server/project-icons";
import { redactSensitiveText } from "../src/server/redaction";
import {
  autoResolveAutonomousInteractions,
  syncThreadPendingInteractions,
  clearInteractionBridgeState,
} from "../src/server/interaction-bridge";
import {
  withSingleFlightEnsure,
  clearAutonomousContinuationState,
  EXECUTIVE_OPS_TOOL_NAMES,
} from "../src/server/orchestrator";
import { runPreflightCheck, runPreflightSelfHeal } from "../src/server/preflight";
import { buildQuickIgnitePitch } from "../src/server/goal-planner";
import { computePortfolioVelocity } from "../src/shared/portfolio-velocity";
import { buildLiveExecutiveFollowUps } from "../src/shared/executive-followups";
import { emptyBoardSnapshot } from "../src/shared/ui-model";
import { registerCommandCenterHttpRoutes } from "../src/server/http-routes";
import { ProjectIconCache, type ProjectIconAsset } from "../src/server/project-icons";
import { CommandPalette } from "../src/app/CommandPalette";
import { VelocityPulseStrip } from "../src/app/VelocityPulseStrip";
import { ApprovalEvidenceView } from "../src/app/ApprovalEvidenceView";
import { ExecutiveLiveFollowUps } from "../src/app/ExecutiveLiveFollowUps";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Pre-Ship Deep Audit Security & Reliability Fixes", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    cleanup();
    clearInteractionBridgeState();
    clearAutonomousContinuationState();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("P0-1: db excludes non-image designOptions[].previewPath and isolates image paths from text allowlist", () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([
      {
        id: "proj_a",
        name: "Alpha",
        kind: "standard",
        gitRemoteUrl: null,
        sources: [{ path: "C:\\projects\\Alpha", isDefault: true }],
      },
    ]);
    db.askDecision({
      projectId: "proj_a",
      prompt: "Pick UI direction",
      choices: ["Modern", "Classic"],
      designOptions: [
        {
          id: "opt1",
          title: "Modern",
          concept: "Clean dark",
          layout: "Grid",
          palette: ["#111111", "#ffffff"],
          uxStrengths: "Fast",
          tradeoffs: "Bold",
          tags: [],
          recommended: true,
          previewPath: "C:\\Windows\\System32\\drivers\\etc\\hosts.txt",
        },
        {
          id: "opt2",
          title: "Classic",
          concept: "Warm paper",
          layout: "List",
          palette: ["#faf8f5", "#222222"],
          uxStrengths: "Calm",
          tradeoffs: "Dense",
          tags: [],
          recommended: false,
          previewPath: "C:\\projects\\Alpha\\mock.png",
        },
      ],
    });
    const split = db.getRegisteredMediaAndEvidencePathsSplit();
    expect(split.allPaths).not.toContain("C:\\Windows\\System32\\drivers\\etc\\hosts.txt");
    expect(split.allPaths).not.toContain("C:\\projects\\Alpha\\mock.png");
    expect(split.imagePaths).toContain("C:\\projects\\Alpha\\mock.png");
    expect(split.imagePaths).not.toContain("C:\\Windows\\System32\\drivers\\etc\\hosts.txt");
  });

  it("P0-2 & P1-1: blocks AppData/Local browser secrets, .. traversal, and bare Windows / ADS/device paths while keeping live QA screenshots working", () => {
    expect(isSafeAbsoluteLocalPath("/con.txt")).toBe(false);
    expect(isSafeAbsoluteLocalPath("/foo:stream::$DATA")).toBe(false);
    expect(isSafeAbsoluteLocalPath("C:\\projects\\a\\..\\b\\img.png")).toBe(false);
    expect(isSensitiveLocalFile("C:\\Users\\PC\\AppData\\Local\\Google\\Chrome\\User Data\\Profile 1\\Preferences.json")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\PC\\.gemini\\antigravity\\brain\\12345678abcd\\scratch\\secret.json")).toBe(true);
    expect(isSensitiveLocalFile("C:\\Users\\PC\\.gemini\\antigravity\\brain\\12345678abcd\\scratch\\screen.png")).toBe(false);
    expect(isSensitiveLocalFile("C:\\projects\\repo\\.git\\worktrees\\wt1\\config")).toBe(true);
    expect(
      isSafeExternalWorkerArtifactPath("C:\\Users\\PC\\AppData\\Local\\AryoonQA\\report.json"),
    ).toBe(false);
    expect(
      isSafeExternalWorkerArtifactPath("C:\\Users\\PC\\AppData\\Local\\Google\\Chrome\\screen.png"),
    ).toBe(false);
    // Live QA screenshots stay 100% functional!
    expect(
      isSafeExternalWorkerArtifactPath("C:\\Users\\PC\\AppData\\Local\\AryoonQA\\screen.png"),
    ).toBe(true);
    expect(
      isSafeExternalWorkerArtifactPath("C:\\Users\\PC\\AppData\\Local\\Aryoon\\qa\\home.webp"),
    ).toBe(true);
  });

  it("P1-4: SSRF protection blocks IPv6 bracketed private, link-local, metadata, creds, and RFC1918 URLs", () => {
    expect(isSafeMcpCustomUrl("https://[fd00::1]/mcp")).toBe(false);
    expect(isSafeMcpCustomUrl("https://[::1]/mcp")).toBe(false);
    expect(isSafeMcpCustomUrl("https://[::ffff:169.254.169.254]/latest")).toBe(false);
    expect(isSafeMcpCustomUrl("https://169.254.170.2/v2/credentials")).toBe(false);
    expect(isSafeMcpCustomUrl("https://10.0.0.5/internal")).toBe(false);
    expect(isSafeMcpCustomUrl("https://192.168.1.1/admin")).toBe(false);
    expect(isSafeMcpCustomUrl("https://100.100.100.200/meta")).toBe(false);
    expect(isSafeMcpCustomUrl("https://user:pass@example.com/mcp")).toBe(false);
    expect(isSafeMcpCustomUrl("http://localhost:80/mcp")).toBe(false);
    expect(isSafeMcpCustomUrl("https://mcp.example.com/v1")).toBe(true);
    expect(isSafeMcpCustomUrl("http://localhost:3100/mcp")).toBe(true);
  });

  it("P1-5: interaction-bridge auto-resolver strictly prefers allow_once (never session-wide allow_for_session)", async () => {
    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([
      {
        id: "proj_auto",
        name: "AutoProj",
        kind: "standard",
        gitRemoteUrl: null,
        sources: [],
      },
    ]);
    db.updateProjectProfile({
      projectId: "proj_auto",
      autonomyMode: "full_autonomous",
      status: "active",
    });
    const task = db.createTask({ projectId: "proj_auto", title: "Run tests" });
    db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_auto_1" }, "owner");
    const resolveMock = vi.fn(async () => ({ ok: true }));
    const room = {
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          interactions: {
            list: vi.fn(async () => [
              {
                id: "int_1",
                status: "pending",
                createdAt: Date.now(),
                payload: {
                  kind: "approval",
                  reason: "Run safe tests",
                  availableDecisions: ["allow_for_session", "allow_once", "deny"],
                  subject: { kind: "command", command: "npm test", cwd: "/proj" },
                },
              },
            ]),
            resolve: resolveMock,
          },
        },
      },
    };
    await syncThreadPendingInteractions(room as never, db, "thr_auto_1");
    await autoResolveAutonomousInteractions(room as never, db, "thr_auto_1");
    expect(resolveMock).toHaveBeenCalledWith({
      threadId: "thr_auto_1",
      interactionId: "int_1",
      resolution: { decision: "allow_once", grantedPermissions: null },
    });
  });

  it("P1-6 & P1-7 & P2-3: restricts executive_ops toolset, blocks go -exec / npm exec / quotes, blocks xml-stylesheet SVG & redacts new tokens", () => {
    expect(EXECUTIVE_OPS_TOOL_NAMES).not.toContain("hq_set_project_goal");
    expect(EXECUTIVE_OPS_TOOL_NAMES).not.toContain("hq_publish_board_site");
    expect(EXECUTIVE_OPS_TOOL_NAMES).not.toContain("hq_manage_agent_seats");
    expect(parseSafeVerifyCommand("go test -exec /bin/sh ./...")).toBeNull();
    expect(parseSafeVerifyCommand("npm exec evil-pkg")).toBeNull();
    expect(parseSafeVerifyCommand("cargo run --bin app")).toBeNull();
    expect(parseSafeVerifyCommand('npm run "build"')).toBeNull();
    expect(parseSafeVerifyCommand("npm test")).not.toBeNull();
    expect(
      isSafeProjectSvg(
        new TextEncoder().encode(
          '<?xml-stylesheet href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>',
        ),
      ),
    ).toBe(false);
    expect(redactSensitiveText("Authorization: Basic dXNlcjpwYXNzMTIzNDU2 glpat-abcdef1234567890")).not.toContain("dXNlcjpwYXNzMTIzNDU2");
    expect(redactSensitiveText("Authorization: Basic dXNlcjpwYXNzMTIzNDU2 glpat-abcdef1234567890")).not.toContain("glpat-");
  });

  it("P1-8: project-merge skips .env and *.key files and emits safety warning", async () => {
    const srcDir = makeTempDir("cc-merge-src-");
    const dstDir = makeTempDir("cc-merge-dst-");
    tempDirs.push(srcDir, dstDir);
    fs.writeFileSync(path.join(srcDir, "index.ts"), "export const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(srcDir, ".env"), "API_KEY=supersecret12345\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "signing.key"), "PRIVATE KEY", "utf8");

    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([
      { id: "p_src", name: "Source", kind: "standard", gitRemoteUrl: null, sources: [{ path: srcDir, isDefault: true }] },
      { id: "p_dst", name: "Target", kind: "standard", gitRemoteUrl: null, sources: [{ path: dstDir, isDefault: true }] },
    ]);
    const room = {
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: { list: vi.fn(async () => ({ items: [] })), move: vi.fn(), archive: vi.fn() },
        projects: { update: vi.fn(async () => ({})), delete: vi.fn(async () => ({})) },
      },
    };
    const preview = await previewMergeProjects(room as never, db, {
      sourceProjectIds: ["p_src"],
      targetProjectId: "p_dst",
      fileMode: "subfolder",
    });
    expect(preview.totals.files).toBe(1);
    expect(preview.warnings.some((w) => w.includes("sensitive/secret"))).toBe(true);

    const exec = await executeMergeProjects(room as never, db, {
      sourceProjectIds: ["p_src"],
      targetProjectId: "p_dst",
      fileMode: "subfolder",
      afterMergeSourceAction: "hide",
    });
    expect(exec.copiedFiles).toBe(1);
    const copiedDir = exec.destinationDirs[0]!.destDir;
    expect(fs.existsSync(path.join(copiedDir, "index.ts"))).toBe(true);
    expect(fs.existsSync(path.join(copiedDir, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(copiedDir, "signing.key"))).toBe(false);
  });

  it("P0-3: scoped Project GM and worker cannot cross project/task boundaries", async () => {
    const dir = makeTempDir("cc-scope-");
    tempDirs.push(dir);
    const { bb, harness } = createFakePluginHost({
      pluginId: "command-center",
      dataDir: dir,
      sdk: {
        projects: {
          list: async () => [
            { id: "proj_a", name: "Alpha", kind: "standard", sources: [] },
            { id: "proj_b", name: "Beta", kind: "standard", sources: [] },
          ],
        },
        threads: { list: async () => ({ items: [] }), get: async () => null },
        hosts: { list: async () => [] },
      },
    });
    const dispose = await plugin(bb as never);
    try {
      await harness.behavior.callRpc("syncCloudroomProjects", null);
      const gmCfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          pluginMetadata: { boardRole: "gm", projectId: "proj_a", version: 3 },
        }),
      );
      const createTool = gmCfg.tools.find((t) => t.name === "hq_create_task")!;
      const steerTool = gmCfg.tools.find((t) => t.name === "hq_steer_or_stop_agent")!;
      const portfolioTool = gmCfg.tools.find((t) => t.name === "hq_portfolio_overview")!;

      const parseTool = (res: unknown): Record<string, unknown> => {
        if (typeof res === "string") return JSON.parse(res) as Record<string, unknown>;
        const obj = res as { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
        const txt = obj?.content?.find((c) => c.type === "text")?.text ?? "";
        if (obj?.isError) return { ok: false, error: txt };
        return JSON.parse(txt) as Record<string, unknown>;
      };

      // Scoped Project GM trying to create task in proj_b must be rejected.
      const crossCreate = parseTool(
        await createTool.execute(
          { projectId: "proj_b", title: "Unauthorized" },
          {
            threadId: "thr_pgm_a",
            thread: { pluginMetadata: { boardRole: "gm", projectId: "proj_a" } },
            signal: new AbortController().signal,
          } as never,
        ),
      ) as { ok: boolean; error?: string };
      expect(crossCreate.ok).toBe(false);
      expect(crossCreate.error).toContain("CROSS_PROJECT_ACCESS_DENIED");

      // Create legitimate task in proj_b via executive GM context.
      const okB = parseTool(
        await createTool.execute(
          { projectId: "proj_b", title: "Beta task" },
          {
            threadId: "thr_exec",
            thread: { pluginMetadata: { boardRole: "gm" } },
            signal: new AbortController().signal,
          } as never,
        ),
      ) as { ok: boolean; task: { id: string } };
      expect(okB.ok).toBe(true);

      // Scoped Project GM trying to steer task in proj_b must fail closed.
      const crossSteer = parseTool(
        await steerTool.execute(
          { action: "stop", taskId: okB.task.id },
          {
            threadId: "thr_pgm_a",
            thread: { pluginMetadata: { boardRole: "gm", projectId: "proj_a" } },
            signal: new AbortController().signal,
          } as never,
        ),
      ) as { ok: boolean; error?: string };
      expect(crossSteer.ok).toBe(false);
      expect(crossSteer.error).toContain("CROSS_PROJECT_ACCESS_DENIED");

      // Scoped portfolio overview filters strictly to proj_a (never leaks proj_b).
      const ovRaw = await portfolioTool.execute(
        {},
        {
          threadId: "thr_pgm_a",
          thread: { pluginMetadata: { boardRole: "gm", projectId: "proj_a" } },
          signal: new AbortController().signal,
        } as never,
      );
      const ovText = typeof ovRaw === "string" ? ovRaw : JSON.stringify(ovRaw);
      expect(ovText).toContain("proj_a");
      expect(ovText).not.toContain("proj_b");
      expect(ovText).not.toContain("Beta task");

      // Worker assigned to task_1 cannot report progress on proj_b's task.
      const workerCfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          pluginMetadata: { boardRole: "worker", projectId: "proj_a", taskId: "task_1" },
        }),
      );
      const progTool = workerCfg.tools.find((t) => t.name === "hq_worker_progress")!;
      const crossWorker = parseTool(
        await progTool.execute(
          { taskId: okB.task.id, progressPct: 50 },
          {
            threadId: "thr_w1",
            thread: { pluginMetadata: { boardRole: "worker", projectId: "proj_a", taskId: "task_1" } },
            signal: new AbortController().signal,
          } as never,
        ),
      ) as { ok: boolean; error?: string };
      expect(crossWorker.ok).toBe(false);
      expect(crossWorker.error).toContain("CROSS_PROJECT_ACCESS_DENIED");
    } finally {
      await Promise.resolve((dispose as unknown as (() => unknown) | undefined)?.());
    }
  });

  it("Single-flight ensure mutex deduplicates concurrent spawns & http-routes works when c.req.header is absent", async () => {
    let calls = 0;
    const fn = () =>
      withSingleFlightEnsure("exec_gm", false, async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return { threadId: `thr_${calls}` };
      });
    const [a, b] = await Promise.all([fn(), fn()]);
    expect(calls).toBe(1);
    expect(a.threadId).toBe(b.threadId);

    // http-routes mock WITHOUT c.req.header()
    const dir = makeTempDir("cc-http-");
    tempDirs.push(dir);
    const pngPath = path.join(dir, "ok.png");
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const db = new CommandCenterDb(new Database(":memory:"));
    const routes = new Map<string, (c: unknown) => Promise<Response>>();
    const room = {
      log: { debug: vi.fn() },
      http: {
        route: (method: string, routePath: string, handler: (c: unknown) => Promise<Response>) => {
          routes.set(`${method} ${routePath}`, handler);
        },
      },
    };
    const cache = new ProjectIconCache<ProjectIconAsset>(async () => null);
    registerCommandCenterHttpRoutes(room as never, db, cache, () => ({ allowedRoots: [dir], rootsPreResolved: true }));
    const handler = routes.get("GET /preview-image")!;
    const res = await handler({
      req: {
        query: (k: string) => (k === "path" ? pngPath : undefined),
        raw: new Request(`http://127.0.0.1/preview-image?path=${encodeURIComponent(pngPath)}`),
      },
      json: (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
    });
    expect(res.status).toBe(200);
  });
});

describe("5 Pre-Ship Upgrades", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    cleanup();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("Upgrade 1: CommandPalette filters projects/actions and supports Enter selection", () => {
    const snap = emptyBoardSnapshot();
    snap.projects = [
      {
        ...snap.projects[0]!,
        projectId: "p_maj",
        name: "Majalis",
        ultimateGoal: "Ship 10 games",
      } as never,
    ];
    const onSelectProject = vi.fn();
    render(
      <CommandPalette
        open
        onClose={vi.fn()}
        snapshot={snap}
        visibleProjects={snap.projects}
        locale="ar"
        onSelectProject={onSelectProject}
        onOpenExecutiveGm={vi.fn()}
        onOpenProjectGm={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenGithubImport={vi.fn()}
        onToggleLocale={vi.fn()}
        onRefresh={vi.fn()}
        onRunPreflight={vi.fn()}
      />,
    );
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "Majalis" } });
    fireEvent.click(screen.getByText("Majalis"));
    expect(onSelectProject).toHaveBeenCalledWith("p_maj", "plan");
  });

  it("Upgrade 2: PreFlightCheck detects same-wave ownedPaths conflict and Self-Heal cleans orphan .tmp", async () => {
    const cacheDir = makeTempDir("cc-cache-");
    tempDirs.push(cacheDir);
    const tmpFile = path.join(cacheDir, "evc_deadbeef.png.123.tmp");
    fs.writeFileSync(tmpFile, "junk");
    const oldDate = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(tmpFile, oldDate, oldDate);

    const db = new CommandCenterDb(new Database(":memory:"));
    db.syncProjects([
      { id: "p_pf", name: "PF", kind: "standard", gitRemoteUrl: null, sources: [] },
    ]);
    db.createTask({ projectId: "p_pf", title: "Task A", ownedPaths: ["src/auth/"] });
    db.createTask({ projectId: "p_pf", title: "Task B", ownedPaths: ["src/auth/login.ts"] });

    const report = await runPreflightCheck(db, { cacheRoot: cacheDir });
    expect(report.waveForecast.conflicts.length).toBe(1);
    expect(report.storage.orphanTmpCount).toBe(1);

    const room = { log: { info: vi.fn(), warn: vi.fn() } };
    const healed = await runPreflightSelfHeal(room as never, db, { cacheRoot: cacheDir });
    expect(healed.storage.orphanTmpCount).toBe(0);
    expect(healed.healedSummary?.length).toBeGreaterThan(0);
  });

  it("Upgrade 3: ApprovalEvidenceView Lightbox toggles Before/After Visual Diff Slider", () => {
    const atts = [
      { id: "i1", kind: "image" as const, label: "Before home", path: "C:\\proj\\before.png", url: null, mimeType: "image/png", sizeBytes: 100, caption: "" },
      { id: "i2", kind: "image" as const, label: "After home", path: "C:\\proj\\after.png", url: null, mimeType: "image/png", sizeBytes: 120, caption: "" },
    ];
    renderSlot(
      {
        component: () => (
          <ApprovalEvidenceView
            task={{ id: "t_diff", projectId: "p1", criticVerdict: "pass", criticSummary: "", targetOutcome: "" }}
            evidence={[
              {
                id: "ev1",
                taskId: "t_diff",
                subtaskId: null,
                authorSeatId: null,
                kind: "report",
                summary: "Visual check",
                details: "",
                highlights: [],
                caveats: [],
                attachments: atts,
                createdAt: Date.now(),
              },
            ]}
            mode="drawer"
            locale="ar"
          />
        ),
      },
      {},
      {
        rpc: {
          getTaskApprovalPackage: async () => ({
            package: {
              taskId: "t_diff",
              projectId: "p1",
              summary: "ok",
              criticVerdict: "pass",
              criticSummary: "",
              highlights: [],
              caveats: [],
              attachments: atts,
              workerReplyExcerpt: "",
              diffSummary: null,
              subtaskCounts: { done: 0, total: 0 },
              evidenceCount: 1,
            },
          }),
        },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /Before home/i }));
    fireEvent.click(screen.getByRole("button", { name: /مقارنة قبل \/ بعد/ }));
    expect(screen.getByRole("slider", { name: /مؤشر مقارنة قبل وبعد/ })).toBeTruthy();
  });

  it("Upgrade 4: buildQuickIgnitePitch reads repo metadata safely & ExecutiveLiveFollowUps triggers Quick-Ignite with stable IDs", async () => {
    const repoDir = makeTempDir("cc-ignite-");
    tempDirs.push(repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo App\nAPI_KEY=sk-1234567890abcdef1234\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo", description: "Fast tool", scripts: { test: "vitest" } }), "utf8");

    const db = new CommandCenterDb(new Database(":memory:"));
    db.setLocale("ar");
    db.syncProjects([
      { id: "p_dorm", name: "DormantDemo", kind: "standard", gitRemoteUrl: null, sources: [{ path: repoDir, isDefault: true }] },
    ]);
    const pitch = await buildQuickIgnitePitch(db, "p_dorm");
    expect(pitch.detectedStack).toContain("Node/TypeScript");
    expect(pitch.prompt).not.toContain("sk-1234567890abcdef1234");
    expect(pitch.prompt).toContain("Quick-Ignite");

    const snap = db.getSnapshot();
    const followUps = buildLiveExecutiveFollowUps(snap, { locale: "ar", lens: "inactive" });
    expect(followUps.some((f) => f.id === "inactive_proj_p_dorm")).toBe(true);
    const onQuickIgnite = vi.fn(async () => undefined);
    render(
      <ExecutiveLiveFollowUps
        snapshot={snap}
        locale="ar"
        onSendPrompt={vi.fn(async () => undefined)}
        onSaveCustomFollowUps={vi.fn(async () => undefined)}
        onQuickIgnite={onQuickIgnite}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: /خاملة وبلا هدف/ }));
    fireEvent.click(screen.getByRole("button", { name: "شرارة انطلاق" }));
    expect(onQuickIgnite).toHaveBeenCalledWith("p_dorm");
  });

  it("Upgrade 5: VelocityPulseStrip renders 7-day SVG sparkline & KPI pills with Western 0-9 numerals", () => {
    const snap = emptyBoardSnapshot();
    snap.projects = [{ projectId: "p1", name: "One", ultimateGoal: "Go", hidden: false } as never];
    snap.tasks = [
      { id: "t1", projectId: "p1", title: "Done 1", stage: "done", approvalSource: "gm_executive", ownerKind: "agent", updatedAt: Date.now(), createdAt: Date.now() } as never,
    ];
    const vel = computePortfolioVelocity(snap);
    expect(vel.doneLast24h).toBe(1);
    expect(vel.autoApprovalPct).toBe(100);
    const { container } = render(<VelocityPulseStrip snapshot={snap} locale="ar" />);
    expect(container.querySelector("svg.cc-velocity-svg")).toBeTruthy();
    expect(container.textContent).not.toMatch(/[٠-٩۰-۹]/);
  });
});
