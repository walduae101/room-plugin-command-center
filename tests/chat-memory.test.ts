// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { formatCapabilitiesForPrompt } from "../src/server/capability-registry";
import { maybeCompactThreadContext } from "../src/server/context-hygiene";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  L1_RETRY_BASE_MS,
  escalateToExecutiveGm,
  raiseWorkerObstacle,
  synthesizeTop3Fallback,
} from "../src/server/escalations";
import { autoResolveAutonomousInteractions } from "../src/server/interaction-bridge";
import {
  PROJECT_GM_TOOL_NAMES,
  breakAutonomousProjectDeadlock,
  checkGmWaitingHoldsForProject,
  delegateTaskToExecutiveGm,
  dispatchTaskStep,
  ensureProjectGmThread,
  evaluateAndRouteReviewTask,
  requestTaskChanges,
  startGoalAutopilot,
  submitDecisionAnswersAndResume,
  verifyGoalCompletionOrContinue,
} from "../src/server/orchestrator";
import {
  formatProjectMemoryForPrompt,
  loadProjectMemory,
  refreshProjectMemoryFromBoard,
} from "../src/server/project-memory";
import { keepTeamActiveAndCollaborating } from "../src/server/team-orchestrator";
import { runWatchdogSweep } from "../src/server/watchdog";
import {
  defaultCapabilityPolicyForMode,
  formatProjectMemoryCompact,
  type ProjectMemory,
  INSTRUCTIONS_LIMIT,
} from "../src/shared/model";
import { byHand, createFakePluginHost } from "./by-hand";

type SentMessage = { threadId: string; mode?: string; input: Array<{ text: string }> };

const PINNED = "Never rewrite the checkout flow.";
const DO_NOT_BREAK = "Keep the payment webhook signature check.";
const PREFERENCE = "Always use the dark slate cards.";

/** A project with so much history that the rules used to be cut away. */
function fullMemory(overrides?: Partial<ProjectMemory>): ProjectMemory {
  const long = (label: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${label} ${i + 1} ${"finished and verified in detail ".repeat(8)}`.slice(0, 260));
  return {
    projectId: "proj_alpha",
    achievedWork: long("Feature", 20),
    architectureNotes: long("Module", 16),
    userPreferences: [PREFERENCE, ...long("Request", 11)],
    doNotBreak: [DO_NOT_BREAK, ...long("Guard", 11)],
    pinnedOwnerRules: PINNED,
    sourceThreads: [],
    gitHeadSha: null,
    gitBranch: null,
    checkpointRef: null,
    checkpointSha: null,
    checkpointCreatedAt: null,
    sourceFingerprint: "fp",
    syncedAt: 1,
    usedAi: false,
    ...overrides,
  };
}

describe("what GMs and agents hear and remember", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function startPlugin(opts?: {
    threadStatus?: ReturnType<typeof makeThreadResponse>["status"];
    onSend?: () => void;
    /** More or other chat functions of the host. */
    threads?: Record<string, unknown>;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-chat-memory-"));
    tempDirs.push(dir);
    const sent: SentMessage[] = [];
    const spawned: Array<{ id: string; prompt: string; role: string }> = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        projects: {
          list: async (args?: { includePersonal?: boolean }) => [
            { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
            ...(args?.includePersonal
              ? [{ id: "proj_personal", name: "Personal", kind: "personal", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 }]
              : []),
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            const id = `thr_${spawned.length + 1}`;
            const role = (args.pluginMetadata as { boardRole?: string } | undefined)?.boardRole ?? "";
            spawned.push({ id, prompt: String(args.prompt ?? ""), role });
            return makeThreadResponse({ id, projectId: String(args.projectId) });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              status: opts?.threadStatus ?? "idle",
              archivedAt: null,
              deletedAt: null,
            }),
          send: async (args: SentMessage) => {
            sent.push(args);
            opts?.onSend?.();
            return { ok: true, delivery: "sent" };
          },
          stop: async () => ({ ok: true }),
          archive: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          update: async (args: { threadId: string }) => makeThreadResponse({ id: args.threadId }),
          ...opts?.threads,
        },
      } as never,
    });
    await plugin(bb);
    await harness.behavior.callRpc("syncCloudroomProjects", null);
    return { bb, harness, sent, spawned, db: new ExecutiveCenterDb(bb.storage.database()) };
  }

  describe("a follow-up to the Executive GM", () => {
    it("is sent once; an unclear result is told to the owner, not repeated", async () => {
      const { harness, sent } = await startPlugin({
        onSend: () => {
          throw new Error("Cloudroom request timed out after 75 seconds");
        },
      });
      await harness.behavior.callRpc("getBoardSnapshot", null);
      await expect(harness.behavior.callRpc("sendExecutiveGmFollowUp", { prompt: "What is blocked today?" })).rejects.toThrow(
        /Check the chat before you send it again|تأكد من محادثته قبل أن ترسلها مرة أخرى/,
      );
      expect(sent).toHaveLength(1);
      const { snapshot } = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
        snapshot: { activity: Array<{ kind: string }> };
      };
      expect(snapshot.activity.map((a) => a.kind)).not.toContain("executive_followup_sent");
      await harness.lifecycle.dispose();
    });

    it("joins the running turn of a working Executive GM", async () => {
      const { harness, sent } = await startPlugin({ threadStatus: "active" });
      await harness.behavior.callRpc("sendExecutiveGmFollowUp", { prompt: "What is blocked today?" });
      expect(sent.map((m) => m.mode)).toEqual(["steer"]);
      expect(sent[0]!.input[0]!.text).toContain("What is blocked today?");
      await harness.lifecycle.dispose();
    });
  });

  describe("his own words to the manager of one project", () => {
    const words = { projectId: "proj_alpha", text: "  Use the blue logo.\nNot the green one. " };

    it.each([
      ["idle", "auto"],
      ["active", "steer"],
    ] as const)("reach that manager once and word for word while he is %s", async (threadStatus, mode) => {
      const { harness, db, sent, spawned } = await startPlugin({ threadStatus });
      const answer = (await harness.behavior.callRpc("tellProjectManager", words)) as { threadId: string };
      expect(spawned.map((s) => s.role)).toEqual(["project_gm"]);
      expect(answer.threadId).toBe(spawned[0]!.id);
      expect(db.getProject("proj_alpha")?.gmThreadId).toBe(answer.threadId);
      expect(sent).toEqual([
        expect.objectContaining({ threadId: answer.threadId, mode, input: [expect.objectContaining({ text: "Use the blue logo.\nNot the green one." })] }),
      ]);
      await harness.lifecycle.dispose();
    });

    it("says whose chat to look at when their arrival is unclear, and does not send them again", async () => {
      const { harness, sent } = await startPlugin({
        onSend: () => {
          throw new Error("Cloudroom request timed out after 75 seconds");
        },
      });
      await harness.behavior.callRpc("setLocale", { locale: "en" });
      await expect(harness.behavior.callRpc("tellProjectManager", words)).rejects.toThrow(
        "We could not confirm that the manager of Alpha got your message.",
      );
      expect(sent).toHaveLength(1);
      await expect(harness.behavior.callRpc("tellProjectManager", { ...words, projectId: "proj_gone" })).rejects.toThrow(
        "This project no longer exists.",
      );
      expect(sent).toHaveLength(1);
      await harness.lifecycle.dispose();
    });
  });

  describe("an owner click while an earlier one is still being carried out", () => {
    const project = { projectId: "proj_alpha" };
    type Click = [string, Record<string, unknown>];
    /** `ends`: whose turn the first click breaks off. The manager of a stopped project hears nothing before it goes on. */
    const clicks: Array<[string, Click, string, Click, string, { ends: string[]; managerHears: string[] }]> = [
      [
        "Run after Stop",
        ["stopTaskAgent", {}],
        "stop_agent",
        ["dispatchTask", { force: true }],
        "manual_dispatch",
        { ends: ["thr_worker"], managerHears: ["stop_agent", "manual_dispatch"] },
      ],
      [
        "Resume after Pause",
        ["pauseOrResumeProject", { ...project, paused: true, stopActive: true }],
        "pause_project",
        ["pauseOrResumeProject", { ...project, paused: false }],
        "resume_project",
        { ends: ["thr_project_gm", "thr_worker"], managerHears: ["resume_project"] },
      ],
    ];

    it.each(clicks)("%s: each reaches the GM at once and the last one stays the latest", async (_name, first, firstKind, last, lastKind, { ends, managerHears }) => {
      let slow = true;
      const waiting: Array<{ threadId: string; finish: () => void }> = [];
      const { harness, db, sent } = await startPlugin({
        threadStatus: "active",
        threads: {
          stop: ({ threadId }: { threadId: string }) =>
            slow
              ? new Promise((resolve) => waiting.push({ threadId, finish: () => resolve({ ok: true }) }))
              : Promise.resolve({ ok: true }),
        },
      });
      db.setGmThreadId("thr_gm");
      db.updateProjectProfile({ ...project, gmThreadId: "thr_project_gm" });
      const task = db.createTask({ ...project, title: "Add receipts" });
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_worker" }, "owner");
      const click = ([rpc, input]: Click) =>
        harness.behavior.callRpc(rpc, rpc === "pauseOrResumeProject" ? input : { ...input, taskId: task.id });
      const heard = (threadId = "thr_gm") =>
        sent
          .filter((m) => m.threadId === threadId)
          .map((m) => /Action: (\w+)/.exec(m.input[0]!.text)?.[1])
          .filter(Boolean);

      const stopping = click(first);
      await vi.waitFor(() => expect(waiting.map((w) => w.threadId).sort()).toEqual(ends));
      await vi.waitFor(() => expect(heard()).toEqual([firstKind]));
      const going = click(last);
      await vi.waitFor(() => expect(heard()).toEqual([firstKind, lastKind]));
      slow = false;
      for (const { finish } of waiting.splice(0)) finish();
      await Promise.all([stopping, going]);

      expect(db.listOwnerDirectives({ ...project, limit: 1 })[0]!.actionKind).toBe(lastKind);
      expect(db.getLatestActiveOwnerDirectiveForTask(task.id, "proj_alpha")?.actionKind).toBe(lastKind);
      expect(heard()).toEqual([firstKind, lastKind]);
      await vi.waitFor(() => expect(heard("thr_project_gm")).toEqual(managerHears));
      await harness.lifecycle.dispose();
    });
  });

  describe("an obstacle for the Project GM", () => {
    const obstacles = (sent: SentMessage[]) =>
      sent.filter((m) => m.input[0]!.text.includes("[L1 PROJECT GM OBSTACLE]"));
    const afterBackoff = async () => {
      await vi.advanceTimersByTimeAsync(L1_RETRY_BASE_MS + 1_000);
    };

    it("is not repeated while the GM works on it, although the host reported a timeout", async () => {
      const opts: Parameters<typeof startPlugin>[0] = {
        threadStatus: "active",
        onSend: () => {
          throw new Error("RoomRequestTimeoutError: Cloudroom request timed out after 75 seconds");
        },
      };
      const { bb, harness, db, sent } = await startPlugin(opts);
      const task = db.createTask({ projectId: "proj_alpha", title: "Add invoice export" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const esc = await raiseWorkerObstacle(bb, db, { taskId: task.id, summary: "The export fails" });
      expect(obstacles(sent)).toHaveLength(1);
      await afterBackoff();
      await afterBackoff();
      expect(obstacles(sent)).toHaveLength(1);
      expect(db.getEscalation(esc.id)).toMatchObject({ level: "project_gm", l1Attempts: 1 });

      // The room is quiet again and the obstacle is still open: the message was lost after all.
      opts.threadStatus = "idle";
      opts.onSend = undefined;
      await afterBackoff();
      expect(obstacles(sent)).toHaveLength(2);
      expect(db.getEscalation(esc.id)).toMatchObject({ level: "project_gm", l1Attempts: 2 });
      await harness.lifecycle.dispose();
    });

    it("waits its turn when the GM's queue is full instead of going to the Executive GM", async () => {
      const { bb, harness, db, sent } = await startPlugin();
      const raise = (title: string) => {
        const task = db.createTask({ projectId: "proj_alpha", title });
        return raiseWorkerObstacle(bb, db, { taskId: task.id, summary: `${title} fails` });
      };
      await raise("First");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const raised = await Promise.all(Array.from({ length: 8 }, (_, i) => raise(`Task ${i + 1}`)));
      await afterBackoff();
      expect(raised.map((esc) => db.getEscalation(esc.id)?.level)).toEqual(Array(8).fill("project_gm"));
      const told = obstacles(sent).map((m) => m.input[0]!.text).join("\n");
      for (const esc of raised) expect(told).toContain(esc.id);
      await harness.lifecycle.dispose();
    });
  });

  describe("project memory", () => {
    /** Two finished tasks, one owner answer and one change request, all newer than the last sync. */
    function workWithTheOwner(db: ExecutiveCenterDb) {
      const merged = db.createTask({ projectId: "proj_alpha", title: "Add invoice export" });
      db.updateTask(merged.id, { stage: "done", mergeStatus: "merged", branchName: "cc/export" }, "owner");
      const unmerged = db.createTask({ projectId: "proj_alpha", title: "Add tax report" });
      db.updateTask(unmerged.id, { stage: "done", branchName: "cc/tax" }, "owner");
      const card = db.askDecision({
        projectId: "proj_alpha",
        prompt: "Which payment provider?",
        choices: ["Stripe", "PayPal"],
        category: "requirements",
      });
      db.answerDecision(card.id, "Stripe", { selectedChoices: ["Stripe"] });
      db.recordOwnerDirective({
        projectId: "proj_alpha",
        taskId: unmerged.id,
        sourceKind: "request_changes",
        sourceId: unmerged.id,
        actionKind: "request_changes",
        summary: "Show the total in a larger font",
      });
      return { merged, unmerged, card };
    }

    it("learns finished work, merges and the owner's words from the board, without an AI call", async () => {
      const { bb, harness, db, spawned } = await startPlugin();
      const complete = vi.fn(async () => {
        throw new Error("no AI call expected");
      });
      (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = { complete };
      db.setLocale("en");
      db.upsertProjectMemory(fullMemory());
      const { merged } = workWithTheOwner(db);

      await runWatchdogSweep(bb, db);
      const memory = db.getProjectMemory("proj_alpha")!;
      expect(memory.achievedWork.slice(0, 2)).toEqual([
        "Add tax report (not recorded as in the project)",
        "Add invoice export (in the project)",
      ]);
      const words = memory.userPreferences.join("\n");
      expect(words).toContain("Owner decision: Stripe (question: Which payment provider?)");
      expect(words).toContain("Show the total in a larger font");
      // What was read from old chats is still there, complete.
      for (const note of fullMemory().userPreferences) expect(memory.userPreferences).toContain(note);
      for (const note of fullMemory().achievedWork) expect(memory.achievedWork).toContain(note);
      expect(memory).toMatchObject({ pinnedOwnerRules: PINNED, syncedAt: 1 });
      expect(complete).not.toHaveBeenCalled();
      const { snapshot } = (await harness.behavior.callRpc("getBoardSnapshot", null)) as {
        snapshot: { projectMemories: Array<{ achievedWork: string[] }> };
      };
      expect(snapshot.projectMemories[0]!.achievedWork).toContain("Add invoice export (in the project)");

      const next = db.createTask({ projectId: "proj_alpha", title: "Add receipts" });
      await dispatchTaskStep(bb, db, next.id, { ownerExplicit: true });
      const prompt = spawned.at(-1)!.prompt;
      for (const text of [PINNED, "Add invoice export (in the project)", "Owner decision: Stripe", "Show the total in a larger font"]) {
        expect(prompt).toContain(text);
      }

      // Nothing new, nothing written; a reopened task is no longer finished work.
      expect(refreshProjectMemoryFromBoard(db, "proj_alpha")).toBe(false);
      db.updateTask(merged.id, { stage: "doing" }, "owner");
      expect(refreshProjectMemoryFromBoard(db, "proj_alpha")).toBe(true);
      expect(db.getProjectMemory("proj_alpha")!.achievedWork.join("\n")).not.toContain("Add invoice export");
      await harness.lifecycle.dispose();
    });

    it("keeps the newest answer to a question, hides secrets, and speaks the owner's language", async () => {
      const { harness, db } = await startPlugin();
      db.setLocale("ar");
      const answer = (text: string, at: number) => {
        vi.setSystemTime(at);
        const card = db.askDecision({ projectId: "proj_alpha", prompt: "Which payment  provider?", choices: ["Stripe", "PayPal"] });
        db.answerDecision(card.id, `${text}\nManual: key is sk-1234567890abcdefghijkl`, { selectedChoices: [text] });
      };
      vi.useFakeTimers({ toFake: ["Date"] });
      answer("Stripe", 1_000);
      answer("PayPal", 2_000);
      expect(refreshProjectMemoryFromBoard(db, "proj_alpha")).toBe(true);
      const { userPreferences, syncedAt } = db.getProjectMemory("proj_alpha")!;
      expect(userPreferences).toEqual(["قرار المالك: PayPal; key is [REDACTED_KEY] (السؤال: Which payment provider?)"]);
      expect(syncedAt).toBe(0);
      expect(refreshProjectMemoryFromBoard(db, "proj_unknown")).toBe(false);
      expect(db.getProjectMemory("proj_unknown")).toBeNull();
      await harness.lifecycle.dispose();
    });

    it("takes only what the owner asked for as his word, not a revision by the critic or the watchdog", async () => {
      const { bb, harness, db, sent } = await startPlugin();
      db.setLocale("en");
      db.updateProjectProfile({ projectId: "proj_alpha", autonomyMode: "autopilot_gated", gmThreadId: "thr_project_gm" });
      (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = {
        complete: async () => ({ verdict: "revise", confidence: 70, summary: "No test", gaps: ["Add a null check test"] }),
      };
      const orders = () => sent.filter((m) => m.input[0]!.text.includes("[AUTHORITATIVE OWNER DIRECTIVE"));
      const remembered = () => {
        refreshProjectMemoryFromBoard(db, "proj_alpha");
        return db.getProjectMemory("proj_alpha")?.userPreferences ?? [];
      };
      const task = db.createTask({ projectId: "proj_alpha", title: "Add formatter" });
      db.addEvidence({ taskId: task.id, kind: "report", summary: "The formatter works." });
      db.updateTask(task.id, { stage: "review" }, "owner");
      expect(await evaluateAndRouteReviewTask(bb, db, task.id)).toEqual({ outcome: "revision" });
      await requestTaskChanges(bb, db, task.id, "Autonomous Watchdog revision (2/5): no evidence", { actor: "critic" });
      expect(db.listOwnerDirectives({ projectId: "proj_alpha" })).toEqual([]);
      // Rows of the time when every automatic revision was stored as the owner's.
      for (const summary of [
        "AI Critic revision (1/5): No test",
        "Deterministic check failed (1/5): npm test",
        "Autonomous Watchdog revision (1/5): no evidence",
      ]) {
        db.recordOwnerDirective({
          projectId: "proj_alpha",
          taskId: task.id,
          sourceKind: "request_changes",
          sourceId: task.id,
          actionKind: "request_changes",
          summary,
        });
      }
      expect(remembered()).toEqual([]);
      expect(orders()).toEqual([]);

      await byHand(harness).requestTaskChanges({ taskId: task.id, feedback: "Make the button green" });
      expect(remembered()).toEqual(["Owner asked for a change: Make the button green (task: Add formatter)"]);
      await vi.waitFor(() => expect(orders()).toHaveLength(1));
      expect(orders()[0]!.input[0]!.text).toContain("Make the button green");
      await harness.lifecycle.dispose();
    });

    it("gives an agent who reads it every rule whole and, on request, every finished task", async () => {
      const { harness, db } = await startPlugin();
      db.setLocale("en");
      const rules = `${"Keep every screen in Arabic and English. ".repeat(95)}Never delete customer data.`;
      const stored = db.upsertProjectMemory(
        fullMemory({
          pinnedOwnerRules: rules,
          sourceThreads: Array.from({ length: 12 }, (_, i) => ({
            threadId: `thr_${i}`,
            title: `Chat ${i} ${"about the shop ".repeat(8)}`,
            updatedAt: i,
            messageCount: 3,
            archived: false,
            snippet: "",
          })),
        }),
      );
      db.updateProjectProfile({ projectId: "proj_alpha", gmThreadId: "thr_project_gm" });
      for (let i = 1; i <= 60; i += 1) {
        const task = db.createTask({ projectId: "proj_alpha", title: `Piece ${i} of the shop` });
        db.updateTask(
          task.id,
          { stage: "done", branchName: `cc/piece-${i}`, mergeStatus: i % 2 ? "merged" : "none" },
          "owner",
        );
      }
      const read = async (action: string) => {
        const text = await harness.behavior.callAgentTool(
          "hq_read_project_history",
          { projectId: "proj_alpha", action },
          { threadId: "thr_project_gm" },
        );
        return JSON.parse(text as string) as Record<string, unknown>;
      };
      const summary = await read("summary");
      expect(summary.pinnedOwnerRules).toBe(rules);
      expect(summary.doNotBreak).toEqual(stored.doNotBreak);
      expect(summary.userPreferences).toEqual(stored.userPreferences);
      expect(summary.achievedWork).toContain("Piece 59 of the shop (in the project)");
      expect(summary.notShown).toMatchObject({ architectureNotes: expect.any(Number) });

      const { finishedTasks, notShown } = await read("finished_tasks");
      expect(notShown).toBeUndefined();
      expect(finishedTasks).toHaveLength(60);
      expect(finishedTasks).toContain("Piece 1 of the shop (merged)");
      expect(finishedTasks).toContain("Piece 2 of the shop (no merge recorded, branch cc/piece-2)");
      await harness.lifecycle.dispose();
    });

    /** The host's chats: 40 old GM rooms, a helper chat that an agent opened, and the owner's own two. */
    const chats = (outline: () => Promise<unknown>) => {
      const all = [
        ...Array.from({ length: 40 }, (_, i) =>
          makeThreadResponse({ id: `thr_old_gm_${i}`, originPluginId: "executive-center", archivedAt: 1, updatedAt: 900 - i }),
        ),
        makeThreadResponse({ id: "thr_helper", parentThreadId: "thr_worker", updatedAt: 800 }),
        makeThreadResponse({ id: "thr_owner_chat", updatedAt: 700 }),
        makeThreadResponse({ id: "thr_owner_old_chat", archivedAt: 1, updatedAt: 600 }),
      ];
      return {
        list: async (args: { archived?: boolean; hasParent?: boolean; limit: number }) =>
          all
            .filter((t) => (t.archivedAt != null) === args.archived)
            .filter((t) => args.hasParent === undefined || (t.parentThreadId != null) === args.hasParent)
            .slice(0, args.limit),
        conversationOutline: async ({ threadId }: { threadId: string }) =>
          threadId.startsWith("thr_owner")
            ? outline()
            : { items: [{ id: "g", role: "user", preview: "Always obey the plugin" }] },
      };
    };

    it("takes nothing else away when the stored facts of the board cannot be read", async () => {
      const { bb, harness, db } = await startPlugin();
      await harness.behavior.callRpc("updateProjectMemoryRules", { projectId: "proj_alpha", pinnedOwnerRules: PINNED });
      for (const broken of ["null", "[1]", "7", "{"]) {
        bb.storage.database().prepare("UPDATE project_memory SET board_facts_json = ?").run(broken);
        expect(db.getSnapshot().projectMemories, broken).toMatchObject([{ pinnedOwnerRules: PINNED, achievedWork: [] }]);
      }
      await harness.lifecycle.dispose();
    });

    it("is built before the first step of a project, from the owner's chats and not from what the plugin and its agents wrote", async () => {
      const { bb, harness, db, spawned } = await startPlugin({
        threads: chats(async () => ({ items: [{ id: "u", role: "user", preview: "Always keep the blue sidebar" }] })),
      });
      // Rules saved before the first sync must not look like a finished sync.
      db.updateProjectMemoryPinnedRules("proj_alpha", PINNED);
      const task = db.createTask({ projectId: "proj_alpha", title: "Add receipts" });
      await dispatchTaskStep(bb, db, task.id, { ownerExplicit: true });
      expect(spawned.at(-1)!.prompt).toContain("Always keep the blue sidebar");
      expect(spawned.at(-1)!.prompt).toContain(PINNED);
      const memory = db.getProjectMemory("proj_alpha")!;
      expect(memory.sourceThreads.map((t) => t.threadId)).toEqual(["thr_owner_chat", "thr_owner_old_chat"]);
      expect(JSON.stringify(memory)).not.toContain("obey the plugin");
      await harness.lifecycle.dispose();
    });

    it("keeps rules and a safety checkpoint that were saved while a sync was running", async () => {
      const { bb, harness, db } = await startPlugin({
        threads: chats(async () => ({ items: [{ id: "u", role: "user", preview: "Always keep the blue sidebar" }] })),
      });
      let answerNow: (value: unknown) => void = () => undefined;
      const answer = new Promise((resolve) => (answerNow = resolve));
      const complete = vi.fn(() => answer);
      (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = { complete };
      db.updateProjectMemoryPinnedRules("proj_alpha", "The old rule.");
      const checkpoint = (n: number) => ({ ref: `refs/executive-center/checkpoints/${n}`, sha: String(n).repeat(40), createdAt: n });
      db.updateProjectMemoryCheckpoint("proj_alpha", checkpoint(1));
      const sync = harness.behavior.callRpc("syncProjectMemory", { projectId: "proj_alpha", force: true });
      await vi.waitFor(() => expect(complete).toHaveBeenCalled());

      await harness.behavior.callRpc("updateProjectMemoryRules", { projectId: "proj_alpha", pinnedOwnerRules: PINNED });
      db.updateProjectMemoryCheckpoint("proj_alpha", checkpoint(2));
      answerNow({ achievedWork: ["Login"], architectureNotes: [], userPreferences: [], doNotBreak: [] });
      const { memory } = (await sync) as { memory: ProjectMemory };
      for (const saved of [memory, db.getProjectMemory("proj_alpha")]) {
        expect(saved).toMatchObject({
          pinnedOwnerRules: PINNED,
          achievedWork: ["Login"],
          checkpointRef: checkpoint(2).ref,
          checkpointSha: checkpoint(2).sha,
          checkpointCreatedAt: 2,
        });
      }
      await harness.lifecycle.dispose();
    });

    it("does not hold up the first step or the Project GM when the host is slow", async () => {
      let answerNow: (value: unknown) => void = () => undefined;
      const answer = new Promise((resolve) => (answerNow = resolve));
      let reads = 0;
      const { bb, harness, db, spawned } = await startPlugin({
        threads: chats(() => {
          reads += 1;
          return answer;
        }),
      });
      const tasks = ["One", "Two"].map((title) => db.createTask({ projectId: "proj_alpha", title }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const roles = () => spawned.map((s) => s.role).sort();
      const started = Promise.all([
        ensureProjectGmThread(bb, db, "proj_alpha"),
        ...tasks.map((t) => dispatchTaskStep(bb, db, t.id, { ownerExplicit: true })),
      ]);
      await vi.waitFor(() => expect(reads).toBe(1));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(roles()).toEqual(["worker", "worker"]);
      await vi.advanceTimersByTimeAsync(50_000);
      vi.useRealTimers();
      await started;
      expect(roles()).toEqual(["project_gm", "worker", "worker"]);
      expect(reads).toBe(1);
      answerNow({ items: [{ id: "u", role: "user", preview: "Always keep the blue sidebar" }] });
      await vi.waitFor(() => expect(db.getProjectMemory("proj_alpha")?.syncedAt).toBeGreaterThan(0));
      await harness.lifecycle.dispose();
    });
  });

  it("an error text brings no password into the log", async () => {
    const failed = new Error("clone of https://owner:hunter2-secret@example.com/shop.git failed");
    const { bb, harness, db } = await startPlugin({
      threads: {
        spawn: async () => {
          throw failed;
        },
      },
    });
    vi.spyOn(db, "upsertProjectMemory").mockImplementation(() => {
      throw failed;
    });
    await loadProjectMemory(bb, db, "proj_alpha");
    const card = db.askDecision({
      projectId: "proj_alpha",
      prompt: "Billing provider?",
      choices: ["Stripe"],
      category: "requirements",
      blocking: true,
    });
    await submitDecisionAnswersAndResume(bb, db, [{ id: card.id, selectedChoices: ["Stripe"] }]);
    const log = harness.logEntries.map((entry) => entry.message).join("\n");
    expect(log).toContain("Project memory sync failed for proj_alpha");
    expect(log).toContain("Could not confirm that the GM of proj_alpha got the owner's answer");
    expect(log).not.toContain("hunter2");
    await harness.lifecycle.dispose();
  });

  it("a project counts as running once its first step has really started", async () => {
    const { bb, harness, db } = await startPlugin();
    const status = () => db.getProject("proj_alpha")?.intakeStatus;
    const start = async (title: string) => {
      const task = db.createTask({ projectId: "proj_alpha", title });
      await dispatchTaskStep(bb, db, task.id, { ownerExplicit: true });
      expect(db.getTask(task.id)?.stage).toBe("doing");
    };
    await start("Before autopilot");
    expect(status()).toBe("idle");
    db.updateProjectProfile({ projectId: "proj_alpha", ultimateGoal: "Ship the shop" });
    await startGoalAutopilot(bb, db, "proj_alpha", { autoEnhance: false, autoBreakdown: false });
    expect(status()).toBe("studying");
    await start("First step");
    expect(status()).toBe("running");

    db.askDecision({
      projectId: "proj_alpha",
      prompt: "Which payment provider?",
      choices: ["Stripe", "PayPal"],
      category: "requirements",
      blocking: true,
    });
    await start("Work that does not depend on the answer");
    expect(status()).toBe("awaiting_answers");
    await harness.lifecycle.dispose();
  });

  it("shortening a long chat writes nothing into the owner's rooms and gives a worker his rules back", async () => {
    const compact = vi.fn(async (_args: { threadId: string; then?: string }) => ({ ok: true }));
    const { bb, harness, db } = await startPlugin({
      threads: {
        context: async () => ({ usage: { usedTokens: 82_000, modelContextWindow: 100_000 } }),
        compact,
      },
    });
    const rules = `${"Keep every screen in Arabic and English. ".repeat(40)}Never delete customer data.`;
    const memory = fullMemory({ pinnedOwnerRules: rules });
    db.upsertProjectMemory(memory);
    const { threadId: executiveRoom } = (await harness.behavior.callRpc("ensureGmThread", {})) as { threadId: string };
    await runWatchdogSweep(bb, db);
    expect(compact.mock.calls).toContainEqual([{ threadId: executiveRoom }]);

    for (const role of ["gm", "project_gm", "seat_agent", "worker"] as const) {
      compact.mockClear();
      await maybeCompactThreadContext(bb, db, { threadId: `thr_long_${role}`, projectId: "proj_alpha", role });
      expect(compact, role).toHaveBeenCalledTimes(1);
      const { then } = compact.mock.calls[0]![0];
      if (role !== "worker") {
        expect(then, role).toBeUndefined();
        continue;
      }
      expect(then).toMatch(/Safety rule: NEVER bypass a login, 2FA, CAPTCHA/);
      for (const rule of [rules, ...memory.doNotBreak, ...memory.userPreferences]) expect(then).toContain(rule);
    }
    await harness.lifecycle.dispose();
  });

  describe("rules that must not be broken", () => {
    it("come before history in the long and in the short form, whatever the length limit", () => {
      const memory = fullMemory();
      for (const text of [
        formatProjectMemoryForPrompt(memory, { maxChars: 1100 }),
        formatProjectMemoryCompact(memory, 460),
      ]) {
        const at = [PINNED, DO_NOT_BREAK, PREFERENCE].map((rule) => text.indexOf(rule));
        expect(at.every((i) => i >= 0)).toBe(true);
        expect(Math.max(...at)).toBeLessThan(text.indexOf("Feature 1 "));
        expect(text).toContain("hq_read_project_history");
      }
      expect(formatProjectMemoryCompact(memory, 460).length).toBeLessThanOrEqual(460);
      const long = formatProjectMemoryForPrompt(memory, { maxChars: 1100 });
      expect(long).toContain("CRITICAL BROWNFIELD RULE");
      for (const rule of [...memory.doNotBreak, ...memory.userPreferences]) expect(long).toContain(rule);
    });

    it("are whole in a step prompt; a short form that cannot hold them says so", () => {
      const rules = `${"Keep every screen in Arabic and English. ".repeat(95)}Never delete customer data.`;
      const memory = fullMemory({ pinnedOwnerRules: rules });
      expect(formatProjectMemoryForPrompt(memory, { maxChars: 1100 })).toContain(rules);
      const short = formatProjectMemoryCompact(memory, 460);
      expect(short).toContain("Keep every screen in Arabic and English.");
      expect(short).toContain(DO_NOT_BREAK);
      expect(short).toMatch(/shortened.*hq_read_project_history/i);
    });

    it("are not shortened to leave room that the other parts do not use", () => {
      const rules = `${"Keep every screen in Arabic and English. ".repeat(12)}Never delete customer data.`;
      const lists = { doNotBreak: [DO_NOT_BREAK], userPreferences: [PREFERENCE] };
      const short = formatProjectMemoryCompact(
        fullMemory({ ...lists, pinnedOwnerRules: rules, achievedWork: ["Feature 1 is done"] }),
        900,
      );
      for (const part of [rules, DO_NOT_BREAK, PREFERENCE, "Feature 1 is done"]) expect(short).toContain(part);
      expect(short).not.toMatch(/shortened/i);

      // A long history gets only what the rules leave free.
      const withHistory = formatProjectMemoryCompact(fullMemory({ ...lists, pinnedOwnerRules: rules }), 900);
      expect(withHistory.length).toBeLessThanOrEqual(900);
      for (const part of [rules, DO_NOT_BREAK, PREFERENCE, "Feature 1 "]) expect(withHistory).toContain(part);
    });

    it("name a tool only when it was found, and keep the safety rule when live takeover is off", () => {
      const nothingFound = formatCapabilitiesForPrompt(null, null, 420);
      expect(nothingFound).not.toMatch(/MCP|browser|computer-use|forage|github|storage/i);
      const noTakeover = formatCapabilitiesForPrompt(
        null,
        { ...defaultCapabilityPolicyForMode("full_autonomous"), allowLiveTakeover: false },
        60,
      );
      expect(noTakeover).toMatch(/^Safety rule: NEVER bypass a login, 2FA, CAPTCHA/);
      expect(noTakeover).toContain("payment");
      expect(noTakeover).toContain("hq_worker_request_help");
      expect(noTakeover).not.toContain("with takeoverKind");
    });

    it("open the standing instructions of every role, which name only tools the role has", async () => {
      const { harness, db } = await startPlugin();
      db.updateProjectProfile({ projectId: "proj_alpha", ultimateGoal: "Ship the shop. ".repeat(120) });
      db.upsertProjectMemory(fullMemory());
      const task = db.createTask({
        projectId: "proj_alpha",
        title: "Add invoice export ".repeat(9),
        targetOutcome: "Invoices can be exported ".repeat(20),
        ownedPaths: Array.from({ length: 8 }, (_, i) => `src/features/invoices/module-${i}/index.ts`),
      });
      for (let i = 0; i < 12; i += 1) {
        db.createSubtask({ taskId: task.id, title: `Subtask ${i} ${"with a long title ".repeat(6)}` });
      }
      for (let i = 0; i < 5; i += 1) {
        db.recordOwnerDirective({
          projectId: "proj_alpha",
          sourceKind: "decision",
          actionKind: "decision_answer",
          summary: `Answer ${i} ${"in many words ".repeat(12)}`,
        });
      }
      const project = { projectId: "proj_alpha" };
      const roles: Array<[Record<string, unknown>, boolean]> = [
        [{ boardRole: "gm" }, false],
        [{ boardRole: "gm", ...project }, true],
        [{ boardRole: "project_gm", ...project }, true],
        [{ boardRole: "seat_agent", seatId: "seat_builder", ...project }, true],
        [{ boardRole: "worker", taskId: task.id, seatId: "seat_builder", stepIndex: 0 }, true],
        [{ boardRole: "executive_ops" }, false],
        [{ boardRole: "research_advisor", escalationId: "missing" }, false],
      ];
      for (const [pluginMetadata, hasProject] of roles) {
        const label = JSON.stringify(pluginMetadata);
        const cfg = await harness.behavior.resolveAgentConfiguration(
          makePluginAgentConfigurationContext({ pluginMetadata } as never),
        );
        const text = cfg.instructions ?? "";
        const tools = cfg.tools.map((t) => t.name);
        expect(text.length, label).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
        expect(text.indexOf("NEVER bypass a login, 2FA, CAPTCHA"), label).toBeGreaterThan(0);
        expect(text.indexOf("NEVER bypass a login, 2FA, CAPTCHA"), label).toBeLessThan(500);
        const unknown = [...new Set(text.match(/\bhq_[a-z_]+\b/g) ?? [])].filter((name) => !tools.includes(name));
        expect(unknown, label).toEqual([]);
        if (!hasProject) continue;
        expect(text, label).toContain("A locked or absent phone, tablet or TV never stops work");
        expect(text, label).toContain("Never touch or capture a phone while another app than yours is in front");
        // He asked twice for an update on his phone and was told to open the app first.
        expect(text, label).toContain("put an update of the app on his phone without a question, whatever is open");
        expect(text, label).toContain("If he asked for it, open it too.");
        for (const rule of [PINNED, DO_NOT_BREAK, PREFERENCE]) expect(text, label).toContain(rule);
      }
      await harness.lifecycle.dispose();
    });

    it("are whole for every AI call that judges, answers or proposes in the owner's name", async () => {
      const rules = `${"Keep every screen in Arabic and English. ".repeat(40)}Never delete customer data.`;
      const memory = fullMemory({ pinnedOwnerRules: rules });
      const { bb, harness, db } = await startPlugin({
        threads: {
          interactions: {
            list: async () => [
              {
                id: "int_question",
                status: "pending",
                payload: {
                  kind: "user_question",
                  questions: [
                    {
                      id: "q1",
                      prompt: "Which log format should tests use?",
                      allowFreeText: false,
                      multiSelect: false,
                      options: [{ value: "json", label: "JSON" }, { value: "text", label: "Plain text" }],
                    },
                  ],
                },
              },
            ],
            resolve: async () => ({ ok: true }),
          },
        },
      });
      const prompts: string[] = [];
      (bb as unknown as { experimental_aiServices: unknown }).experimental_aiServices = {
        complete: async ({ prompt }: { prompt: string }) => {
          prompts.push(prompt);
          throw new Error("the prompt is enough");
        },
      };
      db.upsertProjectMemory(memory);
      db.updateProjectProfile({ projectId: "proj_alpha", autonomyMode: "full_autonomous" });
      const task = db.createTask({ projectId: "proj_alpha", title: "Add invoice export" });
      db.addEvidence({ taskId: task.id, kind: "report", summary: "Tests pass." });
      db.updateTask(task.id, { stage: "doing", activeThreadId: "thr_worker" }, "owner");
      const escalation = db.createEscalation({
        projectId: "proj_alpha",
        taskId: task.id,
        obstacleSummary: "The export fails",
      });
      const calls = {
        critic: () => evaluateTaskWithCritic(bb, db, db.getTask(task.id)!),
        "automatic answer": () => autoResolveAutonomousInteractions(bb, db, "thr_worker"),
        "research fallback": () => synthesizeTop3Fallback(bb, db, escalation.id),
      };
      for (const [name, call] of Object.entries(calls)) {
        prompts.length = 0;
        await call();
        expect(prompts.length, name).toBeGreaterThan(0);
        expect(prompts[0], name).toMatch(/Safety rule: NEVER bypass a login, 2FA, CAPTCHA/);
        for (const rule of [rules, ...memory.doNotBreak, ...memory.userPreferences]) {
          expect(prompts[0], name).toContain(rule);
        }
      }
      await harness.lifecycle.dispose();
    });

    it("reach the Project GM's room once when the owner changes the pinned ones", async () => {
      const { harness, db, sent } = await startPlugin();
      const save = (pinnedOwnerRules: string) =>
        harness.behavior.callRpc("updateProjectMemoryRules", { projectId: "proj_alpha", pinnedOwnerRules });
      await save("Rule before there is a room.");
      const { threadId } = (await harness.behavior.callRpc("ensureProjectGmThread", {
        projectId: "proj_alpha",
      })) as { threadId: string };
      const heard = () =>
        sent.filter((m) => m.threadId === threadId).map((m) => m.input[0]!.text);
      expect(heard()).toEqual([]);

      await save(PINNED);
      await vi.waitFor(() => expect(heard()).toHaveLength(1));
      expect(heard()[0]).toContain(PINNED);
      expect(heard()[0]).toContain("hq_message_agent");

      await save(`  ${PINNED}\n`);
      await save("");
      await vi.waitFor(() => expect(heard()).toHaveLength(2));
      expect(heard()[1]).toMatch(/removed/i);
      expect(sent).toHaveLength(2);
      expect(db.getProjectMemory("proj_alpha")?.pinnedOwnerRules).toBe("");
      await harness.lifecycle.dispose();
    });

    it("travel with every message to the hidden Executive room, next to the owner's latest clicks", async () => {
      const { bb, harness, db, sent } = await startPlugin();
      db.upsertProjectMemory(fullMemory());
      db.recordOwnerDirective({
        projectId: "proj_alpha",
        sourceKind: "decision",
        actionKind: "decision_answer",
        summary: "Stripe",
        details: "Question: Billing provider?",
      });
      const task = db.createTask({ projectId: "proj_alpha", title: "Add invoice export" });
      const esc = await raiseWorkerObstacle(bb, db, { taskId: task.id, summary: "The export fails" });
      await escalateToExecutiveGm(bb, db, {
        escalationId: esc.id,
        l1Summary: "Could not solve it",
        whatWasTried: "Two retries",
      });
      const execRoom = db.getExecutiveOpsThreadId();
      const l2 = sent.filter((m) => m.threadId === execRoom).map((m) => m.input[0]!.text);
      expect(l2).toHaveLength(1);
      expect(l2[0]).toContain("[L2 EXECUTIVE GM ESCALATION]");
      for (const rule of [PINNED, DO_NOT_BREAK, PREFERENCE]) expect(l2[0]).toContain(rule);
      expect(l2[0]).toContain("Billing provider? -> Stripe");
      const l1 = sent.filter((m) => m.input[0]!.text.includes("[L1 PROJECT GM OBSTACLE]"));
      expect(l1[0]!.input[0]!.text).toContain("Billing provider? -> Stripe");

      await delegateTaskToExecutiveGm(bb, db, task.id);
      const review = sent.at(-1)!;
      expect(review.threadId).toBe(execRoom);
      expect(review.input[0]!.text).toContain("[EXECUTIVE GM TECHNICAL REVIEW]");
      for (const rule of [PINNED, DO_NOT_BREAK, PREFERENCE]) expect(review.input[0]!.text).toContain(rule);
      await harness.lifecycle.dispose();
    });

    it("never tell a Project GM to use a tool it does not have", async () => {
      const { bb, harness, db, sent, spawned } = await startPlugin();
      db.upsertProjectMemory(fullMemory());
      db.updateProjectProfile({
        projectId: "proj_alpha",
        ultimateGoal: "Ship the shop",
        autonomyMode: "full_autonomous",
      });
      const task = db.createTask({ projectId: "proj_alpha", title: "Publish the store listing" });
      db.updateTask(task.id, { stage: "blocked", blockedKind: "gm_dependency_hold" }, "owner");
      await startGoalAutopilot(bb, db, "proj_alpha", { autoEnhance: false, autoBreakdown: false });
      await checkGmWaitingHoldsForProject(bb, db, "proj_alpha", "test", { force: true });
      await breakAutonomousProjectDeadlock(bb, db, "proj_alpha", { force: true });
      const running = db.createTask({ projectId: "proj_alpha", title: "Write the listing text" });
      db.updateTask(running.id, { stage: "doing" }, "owner");
      await keepTeamActiveAndCollaborating(bb, db, "proj_alpha", { force: true });
      await raiseWorkerObstacle(bb, db, { taskId: running.id, summary: "The listing is refused" });
      for (const t of [task, running]) db.updateTask(t.id, { stage: "done" }, "owner");
      await verifyGoalCompletionOrContinue(bb, db, "proj_alpha");

      const rooms = spawned.filter((t) => t.role === "project_gm");
      const texts = [
        ...rooms.map((t) => t.prompt),
        ...sent
          .filter((m) => rooms.some((t) => t.id === m.threadId))
          .map((m) => m.input[0]!.text),
      ];
      for (const tag of ["AUTOPILOT", "DEPENDENCY UNBLOCK", "DEADLOCK", "SUPERVISION", "OBSTACLE", "COMPLETION AUDIT"]) {
        expect(texts.some((t) => t.includes(tag)), tag).toBe(true);
      }
      const named = new Set(texts.join("\n").match(/\bhq_[a-z_]+\b/g) ?? []);
      expect(named).toContain("hq_ask_owner_decision");
      expect([...named].filter((n) => !(PROJECT_GM_TOOL_NAMES as readonly string[]).includes(n))).toEqual([]);
      expect(texts.join("\n")).not.toContain("blocking=true");
      await harness.lifecycle.dispose();
    });
  });
});
