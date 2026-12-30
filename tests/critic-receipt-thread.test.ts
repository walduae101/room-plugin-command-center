// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import plugin from "../server";
import { evaluateTaskWithCritic } from "../src/server/critic";
import { ExecutiveCenterDb } from "../src/server/db";
import { buildTaskExecutionReceipt, extractThreadExecutionReceipt } from "../src/server/verification-harness";
import { byHand, createFakePluginHost } from "./by-hand";

// Regression for task 76naz9: the Critic receipt showed commands=[] although the Implement
// thread ran 17 commands, because it read the current (fresh) activeThreadId after the
// pipeline advanced instead of the thread that delivered the evidence.

const cmdEvent = (command: string) => ({
  type: "item/completed",
  data: { item: { type: "commandExecution", command, exitCode: 0, status: "completed" } },
});

// Cloudroom's threadEventsQuerySchema rejects limit > 100 (THREAD_EVENT_LIST_PAGE_SIZE).
const LIMIT_ERROR = "400 invalid_request: Thread event limit cannot exceed 100";

function eventsByThread(map: Record<string, unknown[]>) {
  return vi.fn(async ({ threadId, limit }: { threadId: string; limit?: string }) => {
    if (Number(limit) > 100) throw new Error(LIMIT_ERROR);
    return map[threadId] ?? [];
  });
}

type EventsQuery = {
  threadId: string;
  limit?: string;
  order?: "asc" | "desc";
  beforeSeq?: string;
  types?: readonly string[];
  experimental_itemKinds?: readonly string[];
  experimental_compact?: boolean;
};
type SeqEvent = { seq: number; type: string; data: { item: { type: string } } };

/** Server-like events.list: limit cap, type and item-kind filters, seq order, beforeSeq paging. */
function serverEventsList(map: Record<string, SeqEvent[]>, opts: { itemKinds: boolean }) {
  return vi.fn(async (q: EventsQuery) => {
    if (Number(q.limit ?? 100) > 100) throw new Error(LIMIT_ERROR);
    if (q.experimental_itemKinds && !opts.itemKinds) {
      throw new Error("400 invalid_request: Invalid event item kind");
    }
    const rows = (map[q.threadId] ?? []).filter(
      (r) =>
        (!q.types || q.types.includes(r.type)) &&
        (!q.experimental_itemKinds || q.experimental_itemKinds.includes(r.data.item.type)) &&
        (!q.beforeSeq || r.seq < Number(q.beforeSeq)),
    );
    rows.sort((a, b) => (q.order === "desc" ? b.seq - a.seq : a.seq - b.seq));
    return rows.slice(0, Number(q.limit ?? 100));
  });
}

const cmdItem = (command: string) => ({ type: "commandExecution", command, exitCode: 0, status: "completed" });
const cmdItems = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => cmdItem(`${prefix} ${i + 1}`));
// Claude Code threads: reasoning and messages make up most completed items.
const noiseItems = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ type: i % 2 ? "reasoning" : "agentMessage", text: `step ${i}` }));
const withSeq = (items: Array<{ type: string }>): SeqEvent[] =>
  items.map((item, i) => ({ seq: i + 1, type: "item/completed", data: { item } }));

function makeDb() {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_alpha", name: "Alpha", gitRemoteUrl: null }]);
  return db;
}

describe("Critic execution receipt reads the evidence thread", () => {
  it("uses evidenceThreadId even after activeThreadId moved to the next step", async () => {
    const db = makeDb();
    const task = db.updateTask(
      db.createTask({ projectId: "proj_alpha", title: "Receipt thread" }).id,
      { stage: "doing", activeThreadId: "thr_verify" },
      "owner",
    );
    const list = eventsByThread({
      thr_impl: [cmdEvent("npm run typecheck"), cmdEvent("npx vitest run tests/a.test.ts")],
      thr_verify: [],
    });
    const room = { sdk: { threads: { events: { list } } } };

    const receipt = await buildTaskExecutionReceipt(room as never, db, task, {
      runHarness: false,
      evidenceThreadId: "thr_impl",
    });

    expect(list).toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_impl" }));
    expect(receipt.commands.map((c) => c.command)).toEqual([
      "npm run typecheck",
      "npx vitest run tests/a.test.ts",
    ]);
    expect(db.getTask(task.id)?.lastExecutionReceipt?.commands).toHaveLength(2);
  });

  it("rebuilds the Critic prompt and receipt from the evidence thread when the next step runs other commands", async () => {
    const db = makeDb();
    const task = db.createTask({ projectId: "proj_alpha", title: "Review implementation" });
    const implementation = [cmdEvent("npm run build")];
    const list = eventsByThread({
      thr_impl: implementation,
      thr_verify: [cmdEvent("git status")],
    });
    const complete = vi.fn(async (_args: { prompt: string }) => ({
      verdict: "pass", confidence: 95, summary: "Checked.", gaps: [],
    }));
    const get = async ({ threadId }: { threadId: string }) => ({ environmentId: `env_${threadId}` });
    const room = { sdk: { threads: { get, events: { list } } }, experimental_aiServices: { complete } };
    db.addEvidence({ taskId: task.id, summary: "Built the package." });
    await buildTaskExecutionReceipt(room as never, db, task, {
      runHarness: false, evidenceThreadId: "thr_impl",
    });

    // The final command became visible after submission. Replaying a cached receipt would miss it.
    implementation.push(cmdEvent("npm run typecheck"));
    const next = db.updateTask(task.id, { stage: "review", activeThreadId: "thr_verify" });
    await evaluateTaskWithCritic(room as never, db, next);

    const reviewed = db.getTask(task.id)!;
    expect(reviewed.lastExecutionReceipt?.commands.map((c) => c.command)).toEqual(["npm run build", "npm run typecheck"]);
    expect(reviewed.environmentId).toBe("env_thr_impl");
    expect(reviewed.activeThreadId).toBe("thr_verify");
    const prompt = complete.mock.calls[0]![0].prompt;
    expect(prompt).toContain("npm run build");
    expect(prompt).toContain("npm run typecheck");
    expect(prompt).not.toContain("git status");
  });

  it("follows the latest submission but scores tournament candidates from their own threads", async () => {
    const db = makeDb();
    const task = db.createTask({ projectId: "proj_alpha", title: "Revised submission" });
    const list = eventsByThread({
      thr_first: [cmdEvent("npm run build")],
      thr_revision: [cmdEvent("npm test")],
      thr_candidate: [cmdEvent("npm run lint")],
    });
    const room = { sdk: { threads: { events: { list } } } } as never;
    await buildTaskExecutionReceipt(room, db, task, { evidenceThreadId: "thr_first" });
    await buildTaskExecutionReceipt(room, db, task, { evidenceThreadId: "thr_revision" });
    const candidate = await buildTaskExecutionReceipt(room, db, {
      ...task,
      activeThreadId: "thr_candidate",
      tournamentState: {
        active: true, triggeredAt: 1, winnerIndex: null,
        candidates: [{
          index: 0, threadId: "thr_candidate", environmentId: null, modelLabel: "A",
          status: "running", receiptPassed: null, diffLines: 0, summary: "",
        }],
      },
    });
    expect(candidate.commands.map((c) => c.command)).toEqual(["npm run lint"]);
    const rebuilt = await buildTaskExecutionReceipt(room, db, task);
    expect(rebuilt.commands.map((c) => c.command)).toEqual(["npm test"]);
  });

  it("does not erase earlier source=thread commands when the active thread is empty", async () => {
    const db = makeDb();
    const created = db.createTask({ projectId: "proj_alpha", title: "Keep receipt" });
    db.updateTask(
      created.id,
      {
        stage: "doing",
        activeThreadId: "thr_verify",
        lastExecutionReceipt: {
          capturedAt: 1,
          commands: [
            { command: "npm run typecheck", exitCode: 0, durationMs: 10, source: "thread" },
            { command: "npm test", exitCode: 0, durationMs: 20, source: "harness" },
          ],
          changedFiles: ["src/a.ts"],
          harnessPassed: true,
          harnessSummary: "old harness",
        },
      },
      "owner",
    );
    const room = { sdk: { threads: { events: { list: eventsByThread({}) } } } };

    const receipt = await buildTaskExecutionReceipt(room as never, db, db.getTask(created.id)!, {
      runHarness: true,
    });

    expect(receipt.commands).toContainEqual(
      expect.objectContaining({ command: "npm run typecheck", source: "thread" }),
    );
    expect(receipt.changedFiles).toEqual(["src/a.ts"]);
    // No verify commands configured: a fresh harness run reports none, so stale harness rows go.
    expect(receipt.commands.some((c) => c.source === "harness")).toBe(false);
  });
});

describe("hq_worker_submit_evidence captures the caller thread receipt", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("stores lastExecutionReceipt from context.threadId, not activeThreadId", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cc-receipt-"));
    tempDirs.push(dir);
    let seq = 0;
    const list = eventsByThread({
      thr_caller: [cmdEvent("npm run build"), cmdEvent("npm run typecheck"), cmdEvent("npx vitest run")],
      thr_next: [cmdEvent("git status")],
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: dir,
      sdk: {
        plugins: { list: async () => [] },
        projects: {
          list: async () => [
            { id: "proj_alpha", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 },
          ],
        },
        threads: {
          spawn: async (args: Record<string, unknown>) => {
            seq += 1;
            return makeThreadResponse({ id: `thr_${seq}`, projectId: String(args.projectId), environmentId: `env_${seq}` });
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, projectId: "proj_alpha", archivedAt: null, deletedAt: null, status: "idle" } as never),
          stop: async () => ({ ok: true }),
          send: async () => ({ ok: true }),
          output: async () => ({ output: "" }),
          events: { list },
        },
      } as never,
    });
    await plugin(bb);
    try {
      const created = (await byHand(harness).createTask({
        projectId: "proj_alpha",
        title: "Receipt capture",
      })) as { snapshot: { tasks: Array<{ id: string; activeThreadId: string | null }> } };
      const t = created.snapshot.tasks[0]!;
      const db = new ExecutiveCenterDb(bb.storage.database());
      // Only the agent of the task may report.
      db.updateTask(t.id, { stage: "doing", activeThreadId: "thr_caller" });

      const cfg = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "worker", taskId: t.id } }),
      );
      const tool = cfg.tools.find((x) => x.name === "hq_worker_submit_evidence")!;
      await tool.execute(
        { taskId: t.id, kind: "report", summary: "Implemented and checked." },
        {
          threadId: "thr_caller",
          thread: { pluginMetadata: { boardRole: "worker", taskId: t.id } },
          projectId: "proj_alpha",
          signal: new AbortController().signal,
        } as never,
      );

      // The board only counts them; the details of the task have them whole.
      type Shown = { id: string; lastExecutionReceipt: { commands: Array<{ command: string; source: string }> } | null };
      const { snapshot } = (await harness.behavior.callRpc("getBoardSnapshot", null)) as { snapshot: { tasks: Shown[] } };
      expect(snapshot.tasks.find((x) => x.id === t.id)?.lastExecutionReceipt?.commands.map((c) => c.command)).toEqual(["", "", ""]);
      const { task } = (await harness.behavior.callRpc("getTaskEvidenceDetails", { taskId: t.id })) as { task: Shown };
      const receipt = task.lastExecutionReceipt;
      expect(receipt?.commands.filter((c) => c.source === "thread").map((c) => c.command)).toEqual([
        "npm run build",
        "npm run typecheck",
        "npx vitest run",
      ]);

      db.updateTask(t.id, { stage: "doing", activeThreadId: "thr_next" });
      await harness.behavior.callRpc("runTaskVerificationNow", { taskId: t.id });
      expect(db.getTask(t.id)?.lastExecutionReceipt?.commands).toEqual(receipt?.commands);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

// Regression for fvqjs3 revision 2: the extractor asked for 250 then 200 events, the server caps
// events.list at 100, and both errors were swallowed, so 0 of 145 live receipts held a command.
describe("execution receipt respects the server events.list limits", () => {
  const limits = (list: ReturnType<typeof serverEventsList>) =>
    list.mock.calls.map(([q]) => Number(q.limit));

  it("asks for commands and edits only, never more than 100 events", async () => {
    const list = serverEventsList(
      { thr_impl: withSeq([...cmdItems(17, "npm run check"), ...noiseItems(200)]) },
      { itemKinds: true },
    );
    const room = { sdk: { threads: { events: { list } } } };

    const receipt = await extractThreadExecutionReceipt(room as never, "thr_impl");

    expect(receipt.commands).toHaveLength(17);
    expect(receipt.commands[0]!.command).toBe("npm run check 17");
    expect(limits(list)).toEqual([100]);
    expect(list.mock.calls[0]![0]).toMatchObject({
      experimental_itemKinds: ["commandExecution", "fileChange", "toolCall"],
      experimental_compact: true,
    });
  });

  it("counts the commands of Claude's PowerShell tool and no other tool", async () => {
    const powershell = (tool: string, command: string, fields: object) => ({
      type: "toolCall",
      tool,
      arguments: { command },
      status: "completed",
      ...fields,
    });
    const list = serverEventsList(
      {
        thr_impl: withSeq([
          powershell("PowerShell", "npm run build", {}),
          powershell("claude:PowerShell", "npm test", { status: "failed", result: { exitCode: 3 } }),
          powershell("PowerShell", "npm run lint", { status: "failed" }),
          powershell("mcp__docs__run", "not a command", {}),
          { type: "toolCall", tool: "PowerShell", arguments: null, status: "completed" } as { type: string },
        ]),
      },
      { itemKinds: true },
    );
    const room = { sdk: { threads: { events: { list } } } };

    const { commands } = await extractThreadExecutionReceipt(room as never, "thr_impl");

    expect(commands.map((c) => [c.command, c.exitCode])).toEqual([
      ["npm run lint", 1],
      ["npm test", 3],
      ["npm run build", 0],
    ]);
  });

  it("tells the Critic that no commands could be read, not that none were run", async () => {
    const db = makeDb();
    const task = db.createTask({ projectId: "proj_alpha", title: "Unreadable chat" });
    db.addEvidence({ taskId: task.id, summary: "Implemented and checked." });
    const list = vi.fn(async () => {
      throw new Error("503 unavailable");
    });
    const complete = vi.fn(async (_args: { prompt: string }) => ({
      verdict: "pass", confidence: 95, summary: "Checked.", gaps: [],
    }));
    const room = {
      sdk: { threads: { events: { list } } },
      experimental_aiServices: { complete },
      log: { warn: vi.fn() },
    };

    await evaluateTaskWithCritic(room as never, db, db.getTask(task.id)!);

    expect(complete.mock.calls[0]![0].prompt).toContain(
      "no commands could be read from its chat. That is no evidence that none were run.",
    );
  });

  it("falls back to at most 3 plain pages via beforeSeq when the host rejects item kinds", async () => {
    const warn = vi.fn();
    const list = serverEventsList(
      { thr_impl: withSeq([...cmdItems(17, "npm run check"), ...noiseItems(200)]) },
      { itemKinds: false },
    );
    const room = { sdk: { threads: { events: { list } } }, log: { warn } };

    const receipt = await extractThreadExecutionReceipt(room as never, "thr_impl");

    // 1 rejected filtered call, then plain pages: seq 217..118, 117..18, 17..1.
    expect(receipt.commands).toHaveLength(17);
    expect(list).toHaveBeenCalledTimes(4);
    expect(limits(list).every((n) => n <= 100)).toBe(true);
    expect(list.mock.calls.slice(1).map(([q]) => q.beforeSeq)).toEqual([undefined, "118", "18"]);
    expect(list.mock.calls.slice(1).some(([q]) => q.experimental_itemKinds)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("stops paging once 30 commands are collected", async () => {
    const list = serverEventsList({ thr_impl: withSeq(cmdItems(120, "npm test")) }, { itemKinds: false });
    const room = { sdk: { threads: { events: { list } } } };

    const receipt = await extractThreadExecutionReceipt(room as never, "thr_impl");

    expect(receipt.commands).toHaveLength(30);
    expect(receipt.commands[0]!.command).toBe("npm test 120");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("logs one short warning without command text and keeps commands read before the failure", async () => {
    const warn = vi.fn();
    const page = withSeq([...cmdItems(5, "npm run build"), ...noiseItems(95)]);
    const list = vi.fn(async (q: EventsQuery) => {
      if (q.beforeSeq) throw new Error("socket hang up");
      return [...page].reverse();
    });
    const room = { sdk: { threads: { events: { list } } }, log: { warn } };

    const receipt = await extractThreadExecutionReceipt(room as never, "thr_impl");

    expect(receipt.commands).toHaveLength(5);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("thr_impl");
    expect(line).toContain("page 2");
    expect(line).toContain("socket hang up");
    expect(line).not.toContain("npm run build");
    expect(line.length).toBeLessThan(300);
  });

  it("logs one warning and returns an empty receipt when no page can be read", async () => {
    const warn = vi.fn();
    const list = vi.fn(async () => {
      throw new Error("503 unavailable");
    });
    const room = { sdk: { threads: { events: { list } } }, log: { warn } };

    const receipt = await extractThreadExecutionReceipt(room as never, "thr_impl");

    expect(receipt).toEqual({ commands: [], changedFiles: [] });
    expect(list).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("gives the Critic the evidence thread's 17 commands after the pipeline moved on (76naz9)", async () => {
    const db = makeDb();
    const task = db.createTask({ projectId: "proj_alpha", title: "Long implementation" });
    const list = serverEventsList(
      {
        thr_impl: withSeq([...cmdItems(17, "npm run check"), ...noiseItems(200)]),
        thr_verify: withSeq([cmdItem("git status")]),
      },
      { itemKinds: true },
    );
    const complete = vi.fn(async (_args: { prompt: string }) => ({
      verdict: "pass", confidence: 95, summary: "Checked.", gaps: [],
    }));
    const room = { sdk: { threads: { events: { list } } }, experimental_aiServices: { complete } };
    db.addEvidence({ taskId: task.id, summary: "Implemented and checked." });
    await buildTaskExecutionReceipt(room as never, db, task, { runHarness: false, evidenceThreadId: "thr_impl" });

    const next = db.updateTask(task.id, { stage: "review", activeThreadId: "thr_verify" });
    await evaluateTaskWithCritic(room as never, db, next);

    const commands = db.getTask(task.id)!.lastExecutionReceipt!.commands.map((c) => c.command);
    expect(commands).toHaveLength(17);
    expect(commands).not.toContain("git status");
    const prompt = complete.mock.calls[0]![0].prompt;
    expect(prompt).toContain("npm run check 17");
    expect(prompt).not.toContain("git status");
    expect(list.mock.calls.every(([q]) => Number(q.limit) <= 100)).toBe(true);
  });
});
