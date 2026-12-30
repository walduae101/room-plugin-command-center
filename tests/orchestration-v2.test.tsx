// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { selectAdaptiveModelCandidates } from "../src/server/adaptive-router";
import {
  maybeCompactThreadContext,
  resetContextCompactionCooldownForTest,
} from "../src/server/context-hygiene";
import { evaluateTaskWithCritic } from "../src/server/critic";
import {
  clearAllLoopGuardState,
  observeThreadEventForLoopGuard,
} from "../src/server/loop-guard";
import {
  enqueueTaskForMergeTrain,
  hydrateTaskEnvironmentFromThread,
  processMergeQueueForProject,
} from "../src/server/merge-train";
import { kickAutoSwarmQueue } from "../src/server/orchestrator";
import { captureLessonFromFailure } from "../src/server/project-playbook";
import {
  detectProjectVerifyCommands,
  parseSafeVerifyCommand,
} from "../src/server/verification-harness";
import {
  doOwnedPathsOverlap,
  emptyBoardSnapshot,
  formatWorkerInstructions,
  isTaskWaitingOnDependencies,
  INSTRUCTIONS_LIMIT,
} from "../src/shared/model";
import { ProjectMemoryPanel } from "../src/app/ProjectMemoryPanel";
import { applySnapshot } from "../src/app/store";
import { UsageAndQuality } from "../src/app/UsageAndQuality";

// Real `git` spawns: each costs 0.4-2s on a loaded Windows host, and these tests run dozens.
const GIT_SUITE_TIMEOUT_MS = 120_000;

describe("AI Agent Orchestration v2.0 (All 7 Pillars)", { timeout: GIT_SUITE_TIMEOUT_MS }, () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    clearAllLoopGuardState();
    resetContextCompactionCooldownForTest();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // Built once and copied: every `git` process costs a second or more on a busy machine.
  let repoTemplate = "";
  afterAll(() => {
    if (repoTemplate) fs.rmSync(repoTemplate, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makeTempGitRepo() {
    if (!repoTemplate) {
      repoTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "cc-orch2-tpl-"));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repoTemplate, stdio: "pipe" });
      git("init", "-q", "--template=", "-b", "main");
      fs.appendFileSync(
        path.join(repoTemplate, ".git", "config"),
        "[user]\n\temail = test@example.com\n\tname = Tester\n[core]\n\tautocrlf = false\n",
      );
      fs.writeFileSync(path.join(repoTemplate, "app.txt"), "base line 1\nbase line 2\n", "utf8");
      fs.writeFileSync(
        path.join(repoTemplate, "package.json"),
        JSON.stringify({
          name: "atlas-app",
          scripts: { typecheck: "tsc --noEmit", test: "vitest run" },
          devDependencies: { vitest: "4.0.0" },
        }),
        "utf8",
      );
      git("add", ".");
      git("commit", "-q", "-m", "init");
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-orch2-"));
    tempDirs.push(dir);
    fs.cpSync(repoTemplate, dir, { recursive: true });
    return dir;
  }

  function makeDb() {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale("en");
    db.syncProjects([{ id: "proj_atlas", name: "Atlas" }]);
    db.updateProjectProfile({
      projectId: "proj_atlas",
      autonomyMode: "full_autonomous",
      autopilotEnabled: true,
      autoAdvancePipeline: true,
      maxConcurrentSwarms: 3,
    });
    return db;
  }

  it("Pillar 1: enforces DAG dependencies, rejects cycles, detects ownedPaths overlap, and gates kickAutoSwarmQueue", async () => {
    const db = makeDb();
    const t1 = db.createTask({
      projectId: "proj_atlas",
      title: "Schema migration",
      ownedPaths: ["src/server/db.ts"],
    });
    const t2 = db.createTask({
      projectId: "proj_atlas",
      title: "API layer",
      dependsOn: [t1.id],
      ownedPaths: ["src/server/api.ts"],
    });
    const t3 = db.createTask({
      projectId: "proj_atlas",
      title: "DB helper overlap",
      ownedPaths: ["src/server/*"],
    });

    expect(doOwnedPathsOverlap(["src/server/*"], ["src/server/db.ts"])).toBe(true);
    expect(doOwnedPathsOverlap(["src/app/a.tsx"], ["src/server/db.ts"])).toBe(false);
    expect(() => db.setTaskDependencies(t1.id, [t2.id])).toThrow(/cycle/i);

    const allTasks = db.getSnapshot().tasks;
    expect(isTaskWaitingOnDependencies(t2, allTasks)).toBe(true);

    const spawnedTitles: string[] = [];
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          spawn: vi.fn(async (args: { title: string }) => {
            spawnedTitles.push(args.title);
            return { id: `thr_${spawnedTitles.length}`, environmentId: null };
          }),
          get: vi.fn(async () => ({ status: "idle" })),
        },
      },
    };

    const startedWave1 = await kickAutoSwarmQueue(room as never, db, "proj_atlas");
    // t1 starts; t2 blocked by DAG dep; t3 blocked by ownedPaths overlap with t1 (no worktree).
    expect(startedWave1).toEqual([t1.id]);

    // Completing t1 unlocks t2; t3 waits while t2 is active because src/server/* overlaps src/server/api.ts.
    db.updateTask(t1.id, { stage: "done", progressPct: 100 }, "owner");
    const startedWave2 = await kickAutoSwarmQueue(room as never, db, "proj_atlas");
    expect(startedWave2).toEqual([t2.id]);

    // Completing t2 unlocks t3!
    db.updateTask(t2.id, { stage: "done", progressPct: 100 }, "owner");
    const startedWave3 = await kickAutoSwarmQueue(room as never, db, "proj_atlas");
    expect(startedWave3).toEqual([t3.id]);
  });

  it("Pillar 2: hydrates async environmentId/branchName and merges cleanly via Merge Train (aborting safely on conflict)", async () => {
    const repoDir = makeTempGitRepo();
    const db = makeDb();
    db.updateProjectProfile({
      projectId: "proj_atlas",
      sourcePath: repoDir,
      mergePolicy: "auto_local",
    });

    // Clean merge branch
    execFileSync("git", ["checkout", "-b", "feat/clean"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "clean.txt"), "hello merge train\n", "utf8");
    execFileSync("git", ["add", "clean.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "feat: clean file"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    const worktree = `${repoDir}-wt`;
    tempDirs.push(worktree);
    execFileSync("git", ["worktree", "add", "-q", worktree, "feat/clean"], { cwd: repoDir });

    const taskClean = db.createTask({ projectId: "proj_atlas", title: "Clean feature" });
    db.updateTask(taskClean.id, { stage: "done", activeThreadId: "thr_clean" }, "owner");

    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: {
        threads: {
          get: vi.fn(async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            environmentId: threadId === "thr_clean" ? "env_clean" : "env_conflict",
            environmentBranchName:
              threadId === "thr_clean" ? "feat/clean" : "feat/conflict",
          })),
          spawn: vi.fn(async () => ({ id: "thr_resolver" })),
        },
        environments: {
          commit: vi.fn(async () => ({ ok: true })),
          status: vi.fn(async () => ({
            outcome: "available",
            workspace: { workingTree: { files: [], hasUncommittedChanges: false, state: "clean" } },
          })),
          delete: vi.fn(async () => ({ ok: true })),
          get: vi.fn(async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            branchName: environmentId === "env_clean" ? "feat/clean" : "feat/conflict",
            path: environmentId === "env_clean" ? worktree : null,
          })),
        },
      },
    };

    const hydrated = await hydrateTaskEnvironmentFromThread(room as never, db, taskClean.id, "thr_clean");
    expect(hydrated).toEqual({ environmentId: "env_clean", branchName: "feat/clean" });

    // The train runs in the background; asking for it joins the run that is going.
    const cleanItem = await enqueueTaskForMergeTrain(room as never, db, taskClean.id);
    expect(cleanItem?.status).toBe("queued");
    await processMergeQueueForProject(room as never, db, "proj_atlas");
    const mergedItem = db.getMergeItem(cleanItem!.id);
    expect(mergedItem?.status).toBe("merged");
    expect(mergedItem?.checkpointSha).toBeTruthy();
    expect(fs.existsSync(path.join(repoDir, "clean.txt"))).toBe(true);
    // Its folder stays for a day; the clean-up puts it away together with its chats.
    expect(room.sdk.environments.delete).not.toHaveBeenCalled();

    // Conflicting branch -> aborted safely & Conflict Resolver dispatched
    execFileSync("git", ["checkout", "-b", "feat/conflict"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.txt"), "branch change\nbase line 2\n", "utf8");
    execFileSync("git", ["add", "app.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "feat: conflict branch"], { cwd: repoDir });
    execFileSync("git", ["checkout", "main"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.txt"), "main change\nbase line 2\n", "utf8");
    execFileSync("git", ["add", "app.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "main: conflict edit"], { cwd: repoDir });

    const taskConflict = db.createTask({ projectId: "proj_atlas", title: "Conflict feature" });
    db.updateTask(
      taskConflict.id,
      { stage: "done", environmentId: "env_conflict", branchName: "feat/conflict" },
      "owner",
    );
    const queuedConflict = await enqueueTaskForMergeTrain(room as never, db, taskConflict.id);
    await processMergeQueueForProject(room as never, db, "proj_atlas");
    const conflictItem = db.getMergeItem(queuedConflict!.id);
    expect(conflictItem?.status).toBe("resolving_conflict");
    expect(conflictItem?.conflictFiles).toContain("app.txt");
    expect(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8")).toContain("main change");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir }).toString().trim()).toBe("");
  });

  it("Pillar 3: validates safe verify commands, detects package.json scripts, and short-circuits Critic on deterministic failure", async () => {
    const repoDir = makeTempGitRepo();
    expect(parseSafeVerifyCommand("npm run typecheck && rm -rf /")).toBeNull();
    expect(parseSafeVerifyCommand("node -e process.exit(1)")).toBeNull();
    expect(parseSafeVerifyCommand("npm run typecheck")).not.toBeNull();
    expect(detectProjectVerifyCommands(repoDir)).toEqual(["npm run typecheck", "npm test"]);

    const db = makeDb();
    db.updateProjectProfile({
      projectId: "proj_atlas",
      sourcePath: repoDir,
      verifyCommands: ["npm run typecheck && echo pwned"],
    });
    const created = db.createTask({ projectId: "proj_atlas", title: "Broken check task" });
    const task = db.updateTask(created.id, { environmentId: "env_broken_check" }, "owner");
    db.addEvidence({ taskId: task.id, kind: "report", summary: "Claims tests pass" });

    const aiComplete = vi.fn(async () => ({ verdict: "pass", confidence: 99, summary: "ok", gaps: [] }));
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      experimental_aiServices: { complete: aiComplete },
      sdk: {
        threads: { events: { list: vi.fn(async () => []) } },
        environments: { get: vi.fn(async () => ({ path: repoDir })) },
      },
    };

    const verdict = await evaluateTaskWithCritic(room as never, db, task);
    expect(verdict.verdict).toBe("revise");
    expect(verdict.deterministicFailed).toBe(true);
    expect(aiComplete).not.toHaveBeenCalled();
  });

  it("Pillar 4 & 5: detects doom loops (3x fail, 4x file oscillation), auto-compacts context >=75%, and injects HandoffPacket + Playbook", async () => {
    const now = Date.now();
    expect(
      observeThreadEventForLoopGuard("thr_loop", { type: "item/completed", data: { item: { type: "commandExecution", command: "npm test", exitCode: 1 } } }, now),
    ).toBeNull();
    expect(
      observeThreadEventForLoopGuard("thr_loop", { type: "item/completed", data: { item: { type: "commandExecution", command: "npm test", exitCode: 1 } } }, now + 1000),
    ).toBeNull();
    const hitCmd = observeThreadEventForLoopGuard(
      "thr_loop",
      { type: "item/completed", data: { item: { type: "commandExecution", command: "npm test", exitCode: 1 } } },
      now + 2000,
    );
    expect(hitCmd?.kind).toBe("repeated_command_failure");

    for (let i = 0; i < 3; i += 1) {
      expect(
        observeThreadEventForLoopGuard("thr_osc", { type: "item/completed", data: { item: { type: "fileChange", changes: [{ path: "src/a.ts" }] } } }, now + i * 500),
      ).toBeNull();
    }
    const hitOsc = observeThreadEventForLoopGuard(
      "thr_osc",
      { type: "item/completed", data: { item: { type: "fileChange", changes: [{ path: "src/a.ts" }] } } },
      now + 2000,
    );
    expect(hitOsc?.kind).toBe("file_oscillation");

    const db = makeDb();
    const compactMock = vi.fn(async () => ({ ok: true }));
    const room = {
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      sdk: {
        threads: {
          context: vi.fn(async () => ({ usage: { usedTokens: 82_000, modelContextWindow: 100_000, estimated: false } })),
          compact: compactMock,
        },
      },
    };
    const res1 = await maybeCompactThreadContext(room as never, db, {
      threadId: "thr_gm",
      projectId: "proj_atlas",
      role: "project_gm",
      thresholdPct: 75,
      now,
    });
    expect(res1).toEqual({ compacted: true, usedPct: 82 });
    expect(compactMock).toHaveBeenCalledTimes(1);

    // Cooldown prevents compaction loop
    const res2 = await maybeCompactThreadContext(room as never, db, {
      threadId: "thr_gm",
      projectId: "proj_atlas",
      role: "project_gm",
      thresholdPct: 75,
      now: now + 60_000,
    });
    expect(res2.compacted).toBe(false);

    // Pillar 6: Playbook deduplication, secret redaction & HandoffPacket injection
    const l1 = captureLessonFromFailure(db, {
      projectId: "proj_atlas",
      ownedPaths: ["src/server/db.ts"],
      triggerKind: "critic_revise",
      antiPattern: "Forgot migration with key sk-1234567890abcdefghijkl",
      fixPattern: "Always add ensureColumn before reading new fields",
    });
    const l2 = captureLessonFromFailure(db, {
      projectId: "proj_atlas",
      ownedPaths: ["src/server/db.ts"],
      triggerKind: "critic_revise",
      antiPattern: "Forgot migration with key sk-1234567890abcdefghijkl",
      fixPattern: "Always add ensureColumn before reading new fields",
    });
    expect(l2?.id).toBe(l1?.id);
    expect(l2?.hitCount).toBe(2);
    expect(l2?.antiPattern).not.toContain("sk-1234567890");

    const task = db.createTask({ projectId: "proj_atlas", title: "Add index", ownedPaths: ["src/server/db.ts"] });
    const withHandoff = db.appendTaskHandoffPacket(task.id, {
      stepName: "Plan",
      stepIndex: 0,
      targetFiles: ["src/server/db.ts"],
      changedFiles: [],
      acceptanceCriteria: ["Index created idempotently"],
      verifyCommands: ["npm test"],
      commandsRun: [],
      criteriaResults: [],
      risks: [],
      summary: "Plan ready for index addition.",
      createdAt: now,
    });
    const relevant = db.selectRelevantLessons("proj_atlas", ["src/server/db.ts"], 5);
    const workerInst = formatWorkerInstructions(db.getSnapshot(), withHandoff, null, null, relevant);
    expect(workerInst).toContain("Project Playbook:");
    expect(workerInst).toContain("ensureColumn");
    expect(workerInst).toContain("Prior handoff (Plan)");
    expect(workerInst.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
  });

  it("Pillar 7: promotes reasoning & routes around soft-throttled providers, and shows what the team learned and how often its work was right at once", async () => {
    const db = makeDb();
    db.upsertSeat({
      id: "seat_builder",
      name: "Builder",
      role: "Implementation Engineer",
      modelMode: "custom",
      modelPool: [
        { providerId: "prov_a", model: "model-fast", reasoningLevel: "medium" },
        { providerId: "prov_b", model: "model-alt", reasoningLevel: "medium" },
      ],
    });
    db.upsertProviderHealth({ providerId: "prov_a", status: "warning", usedPercent: 86 });
    db.upsertProviderHealth({ providerId: "prov_b", status: "allowed", usedPercent: 25 });

    const routedLow = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_atlas",
      riskLevel: "low",
      attemptIndex: 0,
    });
    expect(routedLow.quotaRouted).toBe(true);
    expect(routedLow.candidates[0]?.providerId).toBe("prov_b");

    const promoted = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_atlas",
      riskLevel: "high",
      attemptIndex: 1,
      excludeProviderId: "prov_a",
    });
    expect(promoted.promotedReasoning).toBe(true);
    expect(promoted.candidates[0]?.reasoningLevel).toBe("high");

    const promotedTwice = selectAdaptiveModelCandidates(db, {
      seatId: "seat_builder",
      projectId: "proj_atlas",
      riskLevel: "critical",
      attemptIndex: 2,
      excludeProviderId: "prov_a",
    });
    expect(promotedTwice.candidates[0]?.reasoningLevel).toBe("xhigh");

    const deletedLessonIds: string[] = [];
    const lesson = {
      id: "lsn_1",
      projectId: "proj_atlas",
      scopePaths: ["src/server/db.ts"],
      triggerKind: "critic_revise" as const,
      antiPattern: "Missing null check",
      fixPattern: "Guard optional fields",
      hitCount: 3,
      pinned: true,
      lastUsedAt: Date.now(),
      createdAt: Date.now(),
    };
    const memView = renderSlot(
      { component: ProjectMemoryPanel },
      { projectId: "proj_atlas", memory: null, lessons: [lesson], locale: "ar" },
      {
        pluginId: "executive-center",
        rpc: {
          deleteProjectLesson: (input: unknown) => {
            deletedLessonIds.push((input as { id: string }).id);
            return { snapshot: emptyBoardSnapshot() };
          },
        },
      },
    );
    expect(memView.container.textContent).not.toContain("Missing null check");
    fireEvent.click(memView.getByRole("button", { name: /^دروس الفريق ?درس واحد$/ }));
    expect(memView.container.textContent).toContain("Missing null check");
    fireEvent.click(memView.getByRole("button", { name: "احذفه: Missing null check" }));
    await waitFor(() => expect(deletedLessonIds).toEqual(["lsn_1"]));
    memView.lifecycle.unmount();

    applySnapshot({
      ...db.getSnapshot(),
      orchestrationScorecard: {
        totalTasks: 2,
        doneTasks: 1,
        firstPassRatePct: 100,
        deterministicPassRatePct: 95,
        waitingDepsCount: 1,
        worktreeCoveragePct: 100,
        activeMerges: 1,
        mergedCount: 3,
        conflictCount: 0,
        doomLoopsCaught: 2,
        contextCompactions: 1,
        lessonsLearnedCount: 4,
        modelStats: [{ modelKey: "prov_b/model-alt", total: 5, passed: 5, revised: 0, failed: 0 }],
      },
    });
    const usage = renderSlot({ component: UsageAndQuality }, { locale: "ar" }, { pluginId: "executive-center", rpc: {} });
    expect(usage.container.textContent).toContain("نجح من أول محاولة: 100% من الأعمال. 3 أعمال أُضيفت إلى المشاريع. أوقفنا مرتين وكيلاً كان يكرر نفسه.");
    usage.lifecycle.unmount();
  });

  it("live wiring: injects Playbook lessons in agents.configure, hydrates worktree & fires loop guard via SDK experimental_thread.events, and enforces message.dispatch pause hook", async () => {
    const sqlite = new Database(":memory:");
    const eventHandlers = new Map<string, (event: unknown) => unknown>();
    const hookHandlers = new Map<string, (ctx: unknown) => unknown>();
    const refs: {
      configureAgent:
        | ((ctx: { pluginMetadata: Record<string, unknown> }) => {
            tools: string[];
            skills: string[];
            instructions?: string;
          })
        | null;
      disposeFn: (() => void) | null;
    } = {
      configureAgent: null,
      disposeFn: null,
    };

    // Rows as the host stores them; the first look at a thread asks for the newest ones first.
    const failure = (seq: number) => ({
      id: `evt_${seq}`,
      seq,
      createdAt: Date.now(),
      threadId: "thread_w1",
      type: "item/completed",
      scope: { kind: "turn", turnId: "turn_1" },
      data: {
        item: { id: `cmd_${seq}`, type: "commandExecution", command: "npm test", exitCode: 1, status: "failed" },
      },
    });
    const eventsListMock = vi.fn(async () => [failure(3), failure(2), failure(1)]);
    const sendMock = vi.fn(async () => ({ ok: true }));
    const stopMock = vi.fn(async () => ({ ok: true, cancelledRetries: 0 }));

    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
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
        configure: (fn: typeof refs.configureAgent) => {
          refs.configureAgent = fn;
        },
        registerTool: vi.fn(),
      },
      rpc: { register: vi.fn() },
      cli: { register: vi.fn() },
      background: { schedule: vi.fn() },
      http: { route: vi.fn() },
      events: {
        on: (name: string, handler: (event: unknown) => unknown) => {
          eventHandlers.set(name, handler);
        },
      },
      experimental_hooks: {
        on: (name: string, handler: (ctx: unknown) => unknown) => {
          hookHandlers.set(name, handler);
        },
      },
      onDispose: (fn: () => void) => {
        refs.disposeFn = fn;
      },
      sdk: {
        projects: {
          list: vi.fn(async () => [{ id: "proj_atlas", name: "Atlas" }]),
        },
        threads: {
          events: { list: eventsListMock },
          send: sendMock,
          stop: stopMock,
          get: vi.fn(async () => ({
            id: "thread_w1",
            environmentId: "env_wt_1",
            environmentBranchName: "wt/atlas-1",
          })),
        },
      },
    };

    await plugin(room as never);

    try {
      const db = new ExecutiveCenterDb(sqlite);
      db.updateProjectProfile({
        projectId: "proj_atlas",
        autonomyMode: "full_autonomous",
        autopilotEnabled: true,
        pausedByOwner: false,
      });
      db.recordProjectLesson({
        projectId: "proj_atlas",
        scopePaths: ["src/server/db.ts"],
        triggerKind: "critic_revise",
        antiPattern: "Skipping migration guards",
        fixPattern: "Always run ensureColumn before reading new SQLite columns",
        pinned: true,
      });
      const seat = db.upsertSeat({
        id: "seat_live_w1",
        name: "Live Builder",
        role: "Engineer",
        modelMode: "auto",
      });
      const task = db.createTask({
        projectId: "proj_atlas",
        title: "Wire live loop guard",
        assignedSeatId: seat.id,
        ownedPaths: ["src/server/db.ts"],
      });
      db.updateTask(
        task.id,
        { stage: "doing", activeThreadId: "thread_w1" },
        "owner",
      );

      // 1) Worker instructions include Playbook lesson from agents.configure
      expect(refs.configureAgent).not.toBeNull();
      const configured = refs.configureAgent!({
        pluginMetadata: {
          boardRole: "worker",
          taskId: task.id,
          seatId: seat.id,
          stepIndex: 0,
        },
      });
      expect(configured.instructions).toContain("Project Playbook:");
      expect(configured.instructions).toContain("ensureColumn");

      // 2) Real SDK experimental_thread.events shape hydrates worktree & fires loop guard
      const evHandler = eventHandlers.get("experimental_thread.events");
      expect(evHandler).toBeDefined();
      evHandler!({
        thread: {
          id: "thread_w1",
          environmentId: "env_wt_1",
          environmentBranchName: "wt/atlas-1",
        },
        sequence: 3,
      });

      await waitFor(() => {
        expect(eventsListMock).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: "thread_w1",
            order: "desc",
            limit: "50",
            types: ["item/completed"],
          }),
        );
        expect(sendMock).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: "thread_w1",
            mode: "steer",
          }),
        );
      });

      const hydratedTask = db.getTask(task.id);
      expect(hydratedTask?.environmentId).toBe("env_wt_1");
      expect(hydratedTask?.branchName).toBe("wt/atlas-1");

      // 3) message.dispatch hook pauses automated turns when pausedByOwner=true, never composer
      const dispatchHook = hookHandlers.get("message.dispatch");
      expect(dispatchHook).toBeDefined();
      db.updateProjectProfile({ projectId: "proj_atlas", pausedByOwner: true });

      expect(
        dispatchHook!({
          thread: { id: "thread_w1" },
          fromComposer: false,
          attempt: "new-turn",
        }),
      ).toMatchObject({ action: "wait" });

      expect(
        dispatchHook!({
          thread: { id: "thread_w1" },
          fromComposer: true,
          attempt: "new-turn",
        }),
      ).toEqual({ action: "proceed" });
    } finally {
      refs.disposeFn?.();
      sqlite.close();
    }
  });
});
