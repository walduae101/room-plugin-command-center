import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import { vi } from "vitest";
import plugin from "../server";
import { clearCostGovernorState } from "../src/server/cost-governor";
import { ExecutiveCenterDb } from "../src/server/db";
import { clearAutonomousContinuationState, PROJECT_GM_TOOLS_FINGERPRINT } from "../src/server/orchestrator";
import type { ScreenNotice } from "../src/server/screen-notice";
import { runWatchdogSweep } from "../src/server/watchdog";
import type { BoardSnapshot } from "../src/shared/ui-model";

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

type FakeThread = ReturnType<typeof makeThreadResponse>;
type Send = { threadId: string; mode?: string; input: Array<{ text?: string }>; queued?: { id: string; createdAt: number } };
export type Team = Awaited<ReturnType<typeof startTeam>>;

const opened: Array<() => Promise<void>> = [];
export const afterTeam = (close: () => Promise<void>) => void opened.push(close);

/** For `afterEach`. */
export async function closeTeams(): Promise<void> {
  vi.useRealTimers();
  while (opened.length > 0) await opened.pop()!();
  clearAutonomousContinuationState();
  clearCostGovernorState();
}

/** Lets detached work of the plugin run to its next real wait. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 25; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The real server on a pretend Cloudroom that keeps its chats, with two projects that work by themselves.
 * With `chats` it also lists them, puts a message that starts a turn before the plugin first, and says when a
 * turn has ended, as Cloudroom does; every chat is nearly full there. Without, it answers only for one chat at
 * a time and a message wakes nobody.
 */
export async function startTeam({ chats = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-team-"));
  const threads = new Map<string, FakeThread>();
  const spawned: Array<{
    projectId?: string;
    title?: string;
    prompt?: string;
    input?: Array<{ text?: string }>;
    pluginMetadata?: { boardRole?: string };
  }> = [];
  const stopped: string[] = [];
  /** What `threads.stop` does for a chat, when it is not simply stopped. */
  const stopping = new Map<string, () => Promise<unknown>>();
  /** What a message to a chat waits for on its way there. */
  const underWay = new Map<string, () => Promise<unknown>>();
  const stops = { now: 0, most: 0 };
  const compacted: string[] = [];
  const warnings: string[] = [];
  /** What reached the owner's phone. */
  const pushes: Array<{ title: string; text: string }> = [];
  /** What agents wait for in the middle of their work, by chat. */
  const requests = new Map<string, Array<Record<string, unknown>>>();
  /** Messages that arrived, and those that the plugin keeps back. */
  const sent: Array<{ threadId: string; text: string }> = [];
  const held: Array<{ send: Send; reason: string }> = [];
  const projects = ["atlas", "nova"].map((name) => ({
    id: `proj_${name}`,
    name: name[0]!.toUpperCase() + name.slice(1),
    kind: "standard",
    createdAt: 1,
    updatedAt: 1,
    sources: [],
  }));

  const putThread = (id: string, status: FakeThread["status"], projectId = "proj_atlas", more: Partial<FakeThread> = {}) => {
    const thread = makeThreadResponse({ ...(threads.get(id) ?? { id, projectId }), status, ...more } as Partial<FakeThread>);
    threads.set(id, thread);
    return thread;
  };

  const deliver = async (send: Send, fromComposer = false) => {
    const text = send.input.map((part) => part.text ?? "").join("\n");
    const thread = threads.get(send.threadId);
    if (!chats) return void sent.push({ threadId: send.threadId, text });
    if (!thread) throw new Error(`Thread not found: ${send.threadId}`);
    const attempt = thread.status === "idle" || thread.status === "error" ? "start-turn" : "join-turn";
    const decision = await host.harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({ thread, attempt, fromComposer, input: { blocks: [], text }, queuedMessages: send.queued ? [send.queued] : [] } as never),
    );
    if (decision.action === "wait") return void held.push({ send, reason: decision.reason });
    sent.push({ threadId: send.threadId, text });
    putThread(send.threadId, "active");
  };

  let host = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      hosts: { list: async () => [] },
      projects: { list: async () => projects },
      cloudroom: {
        phonePush: async (push: (typeof pushes)[number]) => {
          pushes.push(push);
          return { ok: true };
        },
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const thread = threads.get(threadId);
          if (!thread) throw new Error(`Thread not found: ${threadId}`);
          return thread;
        },
        ...(chats
          ? {
              list: async () => [...threads.values()],
              experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => {
                const below = (id: string): string[] =>
                  [...threads.values()].filter((t) => t.parentThreadId === id).flatMap((t) => [t.id, ...below(t.id)]);
                return { threads: threadIds.map((id) => ({ threadId: id, descendantIds: below(id) })) };
              },
              context: async () => ({ usage: { usedTokens: 95, modelContextWindow: 100 } }),
              compact: async ({ threadId }: { threadId: string }) => {
                compacted.push(threadId);
                putThread(threadId, "active");
              },
            }
          : {}),
        spawn: async (args: (typeof spawned)[number]) => {
          spawned.push(args);
          return putThread(`thr_new_${spawned.length}`, "active", args.projectId, { originPluginId: "executive-center" });
        },
        send: async (send: Send) => {
          await underWay.get(send.threadId)?.();
          await deliver(send);
          return { ok: true };
        },
        stop: async ({ threadId }: { threadId: string }) => {
          stops.most = Math.max(stops.most, (stops.now += 1));
          try {
            await stopping.get(threadId)?.();
            stopped.push(threadId);
            const wasAtRest = threads.get(threadId)?.status === "idle";
            const thread = putThread(threadId, "idle");
            if (chats && !wasAtRest) void host.harness.behavior.emitThreadEvent("thread.idle", { thread } as never);
          } finally {
            stops.now -= 1;
          }
          return { ok: true };
        },
        output: async () => ({ output: "", error: null }),
        interactions: { list: async ({ threadId }: { threadId: string }) => requests.get(threadId) ?? [] },
        events: { list: async () => [] },
      },
    } as never,
  });
  const start = () => {
    vi.spyOn(host.bb.log, "warn").mockImplementation((text) => void warnings.push(String(text)));
    // Cloudroom asks again about every message that was kept back.
    host.bb.experimental_hooks!.recheck = async () => {
      for (const { send } of held.splice(0)) await deliver(send);
    };
  };
  start();
  await plugin(host.bb);
  opened.push(async () => {
    await host.harness.lifecycle.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Something Cloudroom shows in the chat of an agent until it is answered. */
  const comesUp = async (threadId: string, request: Record<string, unknown>) => {
    const row = { id: `int_${threadId}`, status: "pending", createdAt: Date.now(), ...request };
    requests.set(threadId, [row]);
    await host.harness.behavior.emitThreadEvent("interaction.pending", { thread: threads.get(threadId), interaction: row } as never);
    await settle();
  };
  const team = {
    db: new ExecutiveCenterDb(host.bb.storage.database() as never),
    room: host.bb,
    /** What Cloudroom was asked, and other answers of it with `stub`. */
    cloudroom: () => host.harness.inspection.sdk,
    threads,
    putThread,
    spawned,
    stopped,
    stopping,
    underWay,
    stops,
    compacted,
    warnings,
    pushes,
    /** What came up on his screen. */
    notices: () =>
      host.harness.inspection.realtimeSignals.flatMap(({ channel, payload }) =>
        channel === "owner-attention" ? [payload as ScreenNotice] : [],
      ),
    /** An agent wants to do something that needs his permission: a command, or anything else as Cloudroom puts it. */
    asksPermission: (threadId: string, asked: string | Record<string, unknown>) =>
      comesUp(threadId, { payload: { kind: "approval", subject: typeof asked === "string" ? { kind: "command", command: asked } : asked } }),
    /** An agent wants to use a program on his computer. */
    asksForComputer: (threadId: string, app: string) =>
      comesUp(threadId, {
        origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
        payload: { title: "Allow this thread to use Computer Use?", data: { app: { name: app }, tool: "run_steps", purpose: "Verify UI" } },
      }),
    /** Nobody answered in time, and Cloudroom took it back. */
    requestEnds: (threadId: string) => void requests.delete(threadId),
    sent,
    held,
    rpc: async (method: string, input: unknown = null) =>
      (await host.harness.behavior.callRpc(method, input)) as { snapshot: BoardSnapshot },
    board: async () => (await team.rpc("getBoardSnapshot")).snapshot,
    /** What a manager does with one of his tools. */
    managerTool: async (name: string, input: Record<string, unknown>, ofProject?: { projectId: string; threadId: string }) => {
      const ctx = {
        ...makePluginAgentConfigurationContext({ pluginMetadata: ofProject ? { boardRole: "project_gm", projectId: ofProject.projectId } : { boardRole: "gm" } }),
        ...(ofProject ? { threadId: ofProject.threadId } : {}),
      };
      const { tools } = await host.harness.behavior.resolveAgentConfiguration(ctx);
      return JSON.stringify(await tools.find((tool) => tool.name === name)!.execute(input as never, ctx as never));
    },
    /** A turn has ended, well or with an error. */
    turnEnds: async (threadId: string, error?: string) => {
      const thread = putThread(threadId, error ? "error" : "idle");
      await host.harness.behavior.emitThreadEvent(error ? "thread.failed" : "thread.idle", { thread, error } as never);
      await settle();
    },
    /** He writes in the chat itself. */
    writeIn: (threadId: string, text: string, queued?: Send["queued"]) => deliver({ threadId, input: [{ text }], queued }, true),
    /** A task whose agent is at work. */
    working: (projectId: string, threadId: string, title: string) => {
      const task = team.db.createTask({ projectId, title, ownerKind: "agent" });
      putThread(threadId, "active", projectId);
      return team.db.updateTask(task.id, { stage: "doing", activeThreadId: threadId }, "owner");
    },
    workers: () => spawned.filter((args) => args.pluginMetadata?.boardRole === "worker"),
    /** Everything the agents of tasks were told: their first instructions, and the messages after that. */
    agentsHeard: () => {
      const isAgent = (threadId: string) =>
        !threadId.startsWith("thr_new_")
          ? threadId.startsWith("thr_w")
          : spawned[Number(threadId.slice(8)) - 1]?.pluginMetadata?.boardRole === "worker";
      return [
        ...team.workers().map((args) => (args.input ?? []).map((part) => part.text ?? "").join("\n") || (args.prompt ?? "")),
        ...sent.filter((m) => isAgent(m.threadId)).map((m) => m.text),
      ];
    },
    /** The plugin's own regular check after some time. It also carries out what he pressed. */
    check: async (ms = MINUTE) => {
      vi.setSystemTime(Date.now() + ms);
      await host.harness.behavior.runSchedule("executive-center-watchdog");
      await settle();
    },
    /** The next look of the watchdog. */
    sweep: async (minutes = 1) => {
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      await runWatchdogSweep(team.room, team.db, { now: Date.now() });
      await settle();
    },
    restart: async () => {
      host = await host.harness.lifecycle.reload(plugin);
      start();
      team.room = host.bb;
      team.db = new ExecutiveCenterDb(host.bb.storage.database() as never);
    },
  };
  team.db.syncProjects(projects as never);
  for (const { id } of projects) {
    team.db.updateProjectProfile({
      projectId: id,
      ultimateGoal: "A shop",
      autonomyMode: "full_autonomous",
      autopilotEnabled: true,
      pausedByOwner: false,
    });
  }
  return team;
}

/** Only the date is pretended; the plugin's own timers stay real. */
export async function teamAtNoon(options?: Parameters<typeof startTeam>[0]): Promise<Team> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 28, 12));
  return startTeam(options);
}

/** The first project has a manager at rest. */
export async function teamWithManager(): Promise<Team> {
  const team = await teamAtNoon({ chats: true });
  team.putThread("thr_gm_atlas", "idle");
  team.db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_gm_atlas" });
  team.db.setProjectGmToolsFingerprint("proj_atlas", "custom", PROJECT_GM_TOOLS_FINGERPRINT);
  return team;
}

export const stopAll = async (team: Team) => {
  await team.rpc("pauseOrResumeProject", { projectId: null, paused: true, stopActive: true });
  await settle();
};
export const isPaused = (team: Team, id: string) => team.db.getProject(id)!.pausedByOwner;
