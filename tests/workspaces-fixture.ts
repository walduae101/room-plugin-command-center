import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@cloudroom-dev/plugin-sdk/testing";
import { vi } from "vitest";
import { ExecutiveCenterDb } from "../src/server/db";
import { actsOn } from "./by-hand";
import { git } from "./merge-train-fixture";

/** What the SDK throws when the server refuses: the text with its status, and the code beside it. */
export class HostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    text: string,
  ) {
    super(`HTTP ${status}: ${text}`);
  }
}

export type HostProject = { id: string; name: string; path: string };
type BaseBranch = { kind: "default" } | { kind: "named"; name: string };
type Placement =
  | { type: "reuse"; environmentId: string }
  | { type: "project-default" }
  | { type: "host"; hostId?: string; workspace: { type: string; baseBranch?: BaseBranch } };
/** Who asked for a turn. A chat started by a plugin and the messages of a plugin name no app. */
type Turn = {
  initiator: "user" | "agent" | "system";
  appSurface?: string;
  senderThreadId: string | null;
  target: { kind: string };
  input: Array<{ text?: string }>;
};
export type HostThread = {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  status: string;
  environmentId: string | null;
  /** The base of the worktree that Cloudroom still has to make for it; null = the project's own folder. */
  waitsFor: { base: BaseBranch | null } | null;
  base: BaseBranch | null;
  archivedAt: number | null;
  pinnedAt: number | null;
  parentThreadId: string | null;
  originPluginId: string | null;
  metadata: Record<string, unknown> | null;
  visibility: string;
  providerId: string;
  model: string;
  createdAt: number;
  turns: Turn[];
};
export type HostEnvironment = {
  id: string;
  projectId: string;
  path: string;
  branchName: string | null;
  mergeBaseBranch: string | null;
  isWorktree: boolean;
  status: "ready" | "error" | "destroyed";
  parkedAt: number | null;
};

const SAVE_MESSAGE = "Cloudroom: save unfinished work before removing the worktree";
const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "task";
const isRepository = (folder: string) => fs.existsSync(path.join(folder, ".git"));
/** The commit a name stands for, or an empty text. */
export function commitOf(folder: string, name: string): string {
  try {
    return git(folder, "rev-parse", "--verify", "--quiet", `${name}^{commit}`);
  } catch {
    return "";
  }
}

/** A repository on `main` with one commit. */
export function makeRepository(folder: string): string {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "--template=", "-b", "main");
  fs.appendFileSync(
    path.join(folder, ".git", "config"),
    "[user]\n\temail = test@local.test\n\tname = Test\n[core]\n\tautocrlf = false\n",
  );
  fs.writeFileSync(path.join(folder, "README.md"), "# start\n");
  git(folder, "add", ".");
  git(folder, "commit", "-q", "-m", "start");
  return folder;
}

/**
 * A Cloudroom that keeps its chats in worktrees the way the server does:
 * - the answer to `spawn` has no folder yet; it follows with an event, once `bringUp` has made it,
 * - chats in answers and events say nothing about branches, only list entries do,
 * - a folder with a chat that is not archived cannot be deleted, and archiving its last chat saves the
 *   rest as a commit, removes the folder and keeps the branch.
 */
export function makeCloudroom(root: string, projects: readonly HostProject[]) {
  const threads = new Map<string, HostThread>();
  const environments = new Map<string, HostEnvironment>();
  /** Starts by their request id. */
  const starts = new Map<string, string>();
  const spawned: string[] = [];
  const sent: Array<{ threadId: string; text: string }> = [];
  const hooks: {
    /** Refuses a start, before anything exists. */
    onSpawn?: (args: Record<string, unknown>, place: Placement) => void | Promise<void>;
    onEvent?: (event: string, payload: Record<string, unknown>) => Promise<unknown>;
    onCommit?: (environment: HostEnvironment) => void;
    onOutput?: (threadId: string) => string;
  } = {};
  let seq = 0;

  const projectOf = (id: string) => {
    const project = projects.find((p) => p.id === id);
    if (!project) throw new HostError(404, "project_not_found", "Project not found");
    return project;
  };
  const threadOf = (id: string) => {
    const thread = threads.get(id);
    if (!thread) throw new HostError(404, "thread_not_found", "Thread not found");
    return thread;
  };
  const environmentOf = (id: string) => {
    const environment = environments.get(id);
    if (!environment) throw new HostError(404, "environment_not_found", "Environment not found");
    return environment;
  };
  /** The folder of an environment that commands may run in. */
  const placeOf = (id: string) => {
    const environment = environmentOf(id);
    if (environment.status !== "ready") throw new HostError(409, "environment_not_ready", "Environment unavailable");
    if (environment.parkedAt !== null) {
      throw new HostError(409, "environment_parked", "Parked to save disk. Returns on your next message.");
    }
    return environment;
  };
  const liveIn = (environmentId: string) =>
    [...threads.values()].filter((t) => t.environmentId === environmentId && t.archivedAt === null);
  /** The branch a folder stands on now; empty while it stands on none. */
  const standsOn = (folder: string) => git(folder, "branch", "--show-current");
  const describe = (t: HostThread) =>
    makeThreadResponse({
      id: t.id,
      projectId: t.projectId,
      title: t.title,
      environmentId: t.environmentId,
      providerId: t.providerId,
      status: t.status,
      visibility: t.visibility,
      archivedAt: t.archivedAt,
      pinnedAt: t.pinnedAt,
      parentThreadId: t.parentThreadId,
      originPluginId: t.originPluginId,
      deletedAt: null,
      createdAt: t.createdAt,
      updatedAt: Date.now(),
    } as never);
  const describeEnvironment = (e: HostEnvironment) => {
    // Cloudroom notices a switched branch by itself; without a branch it has none to name.
    if (e.isWorktree && e.parkedAt === null && fs.existsSync(e.path)) e.branchName = standsOn(e.path) || null;
    return {
      ...e,
      path: e.status === "destroyed" ? null : e.path,
      hostId: "host_1",
      name: null,
      managed: e.isWorktree,
      isGitRepo: isRepository(projectOf(e.projectId).path),
      baseBranch: e.mergeBaseBranch,
      defaultBranch: "main",
      environmentProviderId: e.isWorktree ? "git-worktree" : "project-checkout",
      lifecycle: { phase: e.parkedAt === null ? "active" : "parked", retireAt: null, teardown: null },
      createdAt: 1,
      updatedAt: 1,
    };
  };
  const emit = async (event: string, payload: Record<string, unknown>) => {
    await hooks.onEvent?.(event, payload);
  };
  const tellAbout = (t: HostThread) =>
    emit("experimental_thread.events", { thread: describe(t), sequence: ++seq });

  function newEnvironment(environment: Omit<HostEnvironment, "id" | "status" | "parkedAt">): HostEnvironment {
    const id = `env_${String(environments.size + 1).padStart(4, "0")}`;
    const made: HostEnvironment = { id, status: "ready", parkedAt: null, ...environment };
    environments.set(id, made);
    return made;
  }

  /** Makes the folder a chat waits for. An event tells about it, unless `quietly`. */
  async function bringUp(threadId: string, opts: { quietly?: boolean } = {}): Promise<string> {
    const t = threadOf(threadId);
    const wish = t.waitsFor;
    if (!wish) return t.environmentId ? environmentOf(t.environmentId).path : "";
    t.waitsFor = null;
    if (t.status === "starting") t.status = "active";
    const project = projectOf(t.projectId);
    if (!wish.base) {
      const shared =
        [...environments.values()].find((e) => !e.isWorktree && e.projectId === project.id) ??
        newEnvironment({
          projectId: project.id,
          path: project.path,
          branchName: isRepository(project.path) ? standsOn(project.path) : null,
          mergeBaseBranch: null,
          isWorktree: false,
        });
      t.environmentId = shared.id;
    } else {
      const start = wish.base.kind === "default" ? "main" : wish.base.name;
      if (!commitOf(project.path, start)) {
        t.status = "error";
        await emit("thread.failed", {
          thread: describe(t),
          error: `Base branch ${start} was not found locally or on origin. Push it or pick another base.`,
        });
        return "";
      }
      const branchName = `room/${slug(t.title)}-${t.id.replace(/^thr_/, "").slice(-4)}`;
      const folder = path.join(root, "worktrees", t.id);
      git(project.path, "worktree", "add", "-q", "-B", branchName, folder, start);
      t.environmentId = newEnvironment({
        projectId: project.id,
        path: folder,
        branchName,
        mergeBaseBranch: start,
        isWorktree: true,
      }).id;
    }
    if (!opts.quietly) await tellAbout(t);
    return environmentOf(t.environmentId).path;
  }

  async function putIntoArchive(t: HostThread): Promise<void> {
    if (t.archivedAt !== null) return;
    t.archivedAt = Date.now();
    const environment = environments.get(t.environmentId ?? "");
    if (environment && liveIn(environment.id).length === 0) park(environment);
    await emit("thread.archived", { thread: describe(t) });
  }

  /** The last chat of a worktree is archived: the rest is saved, the folder goes, the branch stays. */
  function park(environment: HostEnvironment): void {
    if (!environment.isWorktree || environment.parkedAt !== null || !fs.existsSync(environment.path)) return;
    const { path: folder } = environment;
    const status = git(folder, "status", "--porcelain");
    if (/^(?:DD|AU|UD|UA|DU|AA|UU) /m.test(status)) return;
    if (!standsOn(folder)) {
      const saved = `cloudroom/saved-${environment.id}`;
      git(folder, "branch", "-f", saved, "HEAD");
      git(folder, "symbolic-ref", "HEAD", `refs/heads/${saved}`);
    }
    environment.branchName = standsOn(folder);
    if (status) {
      git(folder, "add", "-A");
      git(folder, "commit", "--no-verify", "-q", "-m", SAVE_MESSAGE);
    }
    git(projectOf(environment.projectId).path, "worktree", "remove", "--force", folder);
    environment.parkedAt = Date.now();
  }

  /** A new chat in a folder that was put away brings it back, at the same place and on its branch. */
  function rebuild(environment: HostEnvironment): void {
    git(projectOf(environment.projectId).path, "worktree", "add", "-q", environment.path, environment.branchName!);
    environment.parkedAt = null;
  }

  /** The folder is gone, and with it everything that was not committed. */
  function loseFolder(environmentId: string): void {
    const environment = environmentOf(environmentId);
    git(projectOf(environment.projectId).path, "worktree", "remove", "--force", environment.path);
    environment.status = "destroyed";
  }

  type Changed = { path: string; changeKind: string; additions: number; deletions: number };
  function changedFiles(folder: string, target: string, mergeBaseBranch: string | null): Changed[] {
    const rows = new Map<string, string>();
    const add = (listed: string) => {
      for (const [, status, name] of listed.matchAll(/^([A-Z])\d*\t(.+)$/gm)) rows.set(name!, status!);
    };
    const base = mergeBaseBranch ? git(folder, "merge-base", mergeBaseBranch, "HEAD") : "HEAD";
    if (target === "branch_committed") add(git(folder, "diff", "--name-status", base, "HEAD"));
    else {
      add(git(folder, "diff", "--name-status", target === "all" ? base : "HEAD"));
      for (const name of git(folder, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean)) {
        rows.set(name, "A");
      }
    }
    const kinds: Record<string, string> = { A: "added", D: "deleted", R: "renamed" };
    return [...rows].map(([name, status]) => ({ path: name, changeKind: kinds[status] ?? "modified", additions: 1, deletions: 0 }));
  }

  const sdk = {
    projects: {
      list: vi.fn(async () =>
        projects.map((p) => ({ id: p.id, name: p.name, kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1 })),
      ),
    },
    plugins: { list: vi.fn(async () => []) },
    threads: {
      spawn: vi.fn(async (args: Record<string, unknown>) => {
        const project = projectOf(String(args.projectId));
        const place = args.environment as Placement;
        await hooks.onSpawn?.(args, place);
        let environmentId: string | null = null;
        let waitsFor: HostThread["waitsFor"] = null;
        if (place.type === "reuse") {
          const reused = environmentOf(place.environmentId);
          if (reused.projectId !== project.id) {
            throw new HostError(409, "invalid_request", "Environment belongs to a different project");
          }
          if (reused.status !== "ready") throw new HostError(409, "environment_not_ready", "Environment unavailable");
          if (reused.parkedAt !== null) rebuild(reused);
          environmentId = reused.id;
        } else {
          const hasGit = isRepository(project.path);
          const hasCommits = hasGit && commitOf(project.path, "HEAD") !== "";
          if (place.type === "host" && !hasCommits) {
            throw new HostError(
              409,
              "environment_provider_rejected",
              hasGit
                ? `The project folder ${project.path} has no commits to branch from. Make a first commit, or run it as a Cloud thread.`
                : `The project folder ${project.path} is missing or git can't read it (Path is not a git repository). Change the folder in project settings, or run it as a Cloud thread.`,
            );
          }
          const base = place.type === "host" ? (place.workspace.baseBranch ?? { kind: "default" as const }) : { kind: "default" as const };
          waitsFor = { base: hasCommits ? base : null };
        }
        const id = `thr_${String(threads.size + 1).padStart(4, "0")}`;
        const metadata = (args.pluginMetadata ?? null) as Record<string, unknown> | null;
        const t: HostThread = {
          id,
          projectId: project.id,
          title: String(args.title ?? ""),
          prompt: String(args.prompt ?? ""),
          status: metadata?.boardRole !== "worker" ? "idle" : waitsFor ? "starting" : "active",
          environmentId,
          waitsFor,
          base: waitsFor?.base ?? null,
          archivedAt: null,
          pinnedAt: null,
          parentThreadId: null,
          originPluginId: "executive-center",
          metadata,
          visibility: String(args.visibility ?? "visible"),
          providerId: String(args.providerId ?? ""),
          model: String(args.model ?? ""),
          createdAt: Date.now(),
          turns: [
            { initiator: "user", senderThreadId: null, target: { kind: "thread-start" }, input: [{ text: String(args.prompt ?? "") }] },
          ],
        };
        threads.set(id, t);
        if (args.requestId) starts.set(String(args.requestId), id);
        if (metadata?.boardRole === "worker") spawned.push(id);
        return describe(t);
      }),
      get: vi.fn(async ({ threadId }: { threadId: string }) => describe(threadOf(threadId))),
      list: vi.fn(
        async (args: {
          projectId?: string;
          environmentId?: string;
          archived?: boolean;
          includeHidden?: boolean;
          limit?: number;
          offset?: number;
        } = {}) =>
          [...threads.values()]
            .filter(
              (t) =>
                (!args.projectId || t.projectId === args.projectId) &&
                (!args.environmentId || t.environmentId === args.environmentId) &&
                (args.archived === undefined || (t.archivedAt !== null) === args.archived) &&
                (args.includeHidden || t.visibility === "visible"),
            )
            .slice(args.offset ?? 0, (args.offset ?? 0) + (args.limit ?? 50))
            .map((t) => {
              const environment = environments.get(t.environmentId ?? "");
              const shown = environment && describeEnvironment(environment);
              return {
                ...describe(t),
                environmentBranchName: shown?.branchName ?? null,
                environmentPath: shown?.path ?? null,
                environmentIsWorktree: shown?.isWorktree ?? null,
                environmentWorkspaceDisplayKind: shown?.isWorktree ? "managed-worktree" : "other",
                queuedWork: "none",
              };
            }),
      ),
      send: vi.fn(async (args: { threadId: string; input: Array<{ text?: string }> }) => {
        const t = threadOf(args.threadId);
        sent.push({ threadId: t.id, text: args.input.map((i) => i.text ?? "").join("\n") });
        t.turns.push({ initiator: "user", senderThreadId: null, target: { kind: "auto" }, input: args.input });
        return { ok: true };
      }),
      stop: vi.fn(async ({ threadId }: { threadId: string }) => {
        const t = threadOf(threadId);
        if (t.status === "active" || t.status === "starting") t.status = "idle";
        return { ok: true };
      }),
      update: vi.fn(async () => undefined),
      // Takes along the chats that it started, unless they are at work.
      archive: vi.fn(async ({ threadId }: { threadId: string }) => {
        const archiveWithChildren = async (t: HostThread) => {
          for (const child of [...threads.values()].filter((c) => c.parentThreadId === t.id)) {
            if (child.status !== "active" && child.status !== "starting") await archiveWithChildren(child);
          }
          await putIntoArchive(t);
        };
        await archiveWithChildren(threadOf(threadId));
        return { ok: true };
      }),
      output: vi.fn(async ({ threadId }: { threadId: string }) => ({
        output: hooks.onOutput?.(threadId) ?? "Finished this step.",
      })),
      timeline: vi.fn(async () => ({ rows: [] })),
      events: {
        list: vi.fn(async ({ threadId, types }: { threadId: string; types?: string[] }) => {
          const type = "client/turn/requested";
          return types?.includes(type) ? threadOf(threadId).turns.map((data) => ({ type, data })).reverse() : [];
        }),
      },
      experimental_listDescendants: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
      })),
      experimental_listPluginMetadata: vi.fn(async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.flatMap((threadId) => {
          const metadata = threads.get(threadId)?.metadata;
          return metadata ? [{ threadId, metadata }] : [];
        }),
      })),
      experimental_findByRequestId: vi.fn(async ({ requestId }: { requestId: string }) => {
        const threadId = starts.get(requestId);
        return threadId
          ? { state: "created", threadId, thread: describe(threadOf(threadId)) }
          : { state: "none", threadId: null, thread: null };
      }),
    },
    environments: {
      get: vi.fn(async ({ environmentId }: { environmentId: string }) => describeEnvironment(environmentOf(environmentId))),
      // Only the chats of this folder. What they started elsewhere goes on by itself.
      archiveThreads: vi.fn(async ({ environmentId }: { environmentId: string }) => {
        const archived = liveIn(environmentOf(environmentId).id);
        for (const t of archived) {
          for (const child of threads.values()) if (child.parentThreadId === t.id) child.parentThreadId = null;
          await putIntoArchive(t);
        }
        return { ok: true, archivedThreadIds: archived.map((t) => t.id) };
      }),
      commit: vi.fn(async ({ environmentId }: { environmentId: string }) => {
        const environment = placeOf(environmentId);
        hooks.onCommit?.(environment);
        if (!git(environment.path, "status", "--porcelain")) {
          throw new HostError(409, "no_changes", "No uncommitted changes to commit");
        }
        git(environment.path, "add", "-A");
        git(environment.path, "commit", "-q", "-m", "Save the rest");
        return { ok: true, action: "commit", commitSha: commitOf(environment.path, "HEAD"), commitSubject: "Save the rest", message: "Committed" };
      }),
      status: vi.fn(async ({ environmentId }: { environmentId: string }) => {
        const { path: folder } = placeOf(environmentId);
        const files = changedFiles(folder, "uncommitted", null);
        return {
          outcome: "available",
          workspace: { workingTree: { files, hasUncommittedChanges: files.length > 0, state: files.length > 0 ? "dirty_uncommitted" : "clean" } },
        };
      }),
      diffFiles: vi.fn(
        async ({ environmentId, target, mergeBaseBranch }: { environmentId: string; target: string; mergeBaseBranch?: string }) => {
          const { path: folder } = placeOf(environmentId);
          const base = mergeBaseBranch ?? null;
          return { outcome: "available", files: changedFiles(folder, target, base), mergeBaseRef: base };
        },
      ),
      delete: vi.fn(async ({ environmentId }: { environmentId: string }) => {
        const environment = environmentOf(environmentId);
        if (liveIn(environmentId).length > 0) {
          throw new HostError(409, "invalid_request", "Environment still has live threads");
        }
        if (environment.isWorktree && environment.parkedAt === null) loseFolder(environmentId);
        environment.status = "destroyed";
        return { ok: true };
      }),
    },
  };

  return {
    sdk,
    threads,
    environments,
    spawned,
    sent,
    hooks,
    describe,
    describeEnvironment,
    threadOf,
    environmentOf,
    bringUp,
    loseFolder,
    standsOn,
    folderOf: (threadId: string) => environmentOf(threadOf(threadId).environmentId ?? "").path,
    /** The owner types a message in the chat itself. */
    ownerWrites: (threadId: string, text: string) => {
      threadOf(threadId).turns.push({
        initiator: "user", appSurface: "desktop", senderThreadId: null, target: { kind: "auto" }, input: [{ text }],
      });
    },
    /** Every chat about a task that is not in the archive. */
    liveChatsOf: (taskId: string) =>
      [...threads.values()].filter((t) => t.metadata?.taskId === taskId && t.archivedAt === null),
    /** The turn of a chat ends. */
    finish: async (threadId: string) => {
      const t = threadOf(threadId);
      t.status = "idle";
      await emit("thread.idle", { thread: describe(t), lastAssistantText: null });
    },
    fail: async (threadId: string, error: string) => {
      const t = threadOf(threadId);
      t.status = "error";
      await emit("thread.failed", { thread: describe(t), error });
    },
  };
}
export type Cloudroom = ReturnType<typeof makeCloudroom>;

export function commitFile(folder: string, name: string, text = `${name}\n`): string {
  fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  fs.writeFileSync(path.join(folder, name), text);
  git(folder, "add", name);
  git(folder, "commit", "-q", "-m", `add ${name}`);
  return commitOf(folder, "HEAD");
}

/** The whole plugin on such a Cloudroom, with one project whose work is merged by itself. */
export async function startBoard(
  opts: { folder?: (root: string) => string; before?: (root: string) => void | Promise<void> } = {},
) {
  const { default: plugin } = await import("../server");
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cc-ws-")));
  const folder = opts.folder?.(root) ?? makeRepository(path.join(root, "project"));
  await opts.before?.(root);
  const cloudroom = makeCloudroom(root, [{ id: "proj_w", name: "Workshop", path: folder }]);
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  const host = createFakePluginHost({ pluginId: "executive-center", dataDir, sdk: cloudroom.sdk as never });
  await plugin(host.bb);
  let harness = host.harness;
  cloudroom.hooks.onEvent = (event, payload) => harness.behavior.emitThreadEvent(event as never, payload as never);
  const board = {
    ...cloudroom,
    root,
    folder,
    dataDir,
    room: host.bb,
    db: new ExecutiveCenterDb(host.bb.storage.database()),
    rpc: (method: string, input?: unknown) => harness.behavior.callRpc(method, input) as Promise<never>,
    /** What the owner has pressed, carried out at once. */
    hand: actsOn(host.bb, new ExecutiveCenterDb(host.bb.storage.database())),
    schedule: (name: string) => harness.behavior.runSchedule(name),
    fetch: (route: string) => harness.behavior.fetchHttp("GET", route),
    logged: () => harness.inspection.logEntries.map((entry) => entry.message).join("\n"),
    /** The answer of an agent's tool to the chat `threadId`. */
    tool: async (name: string, input: object, threadId: string): Promise<string> => {
      const pluginMetadata = cloudroom.threadOf(threadId).metadata as never;
      const context = makePluginAgentConfigurationContext({ pluginMetadata, thread: { id: threadId } } as never);
      const { tools } = await harness.behavior.resolveAgentConfiguration(context);
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`This chat has no tool ${name}`);
      const answer = await tool.execute(input as never, { ...context, threadId } as never);
      return typeof answer === "string" ? answer : JSON.stringify(answer);
    },
    /** Cloudroom asks the plugin before a message wakes a chat. */
    wake: (threadId: string, over: object = {}) => {
      const thread = cloudroom.threadOf(threadId);
      const environment = thread.environmentId
        ? cloudroom.describeEnvironment(cloudroom.environmentOf(thread.environmentId))
        : null;
      return harness.inspection.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({ thread: cloudroom.describe(thread), environment, attempt: "start-turn", ...over } as never),
      );
    },
    close: async () => {
      await harness.lifecycle.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
    /** The plugin is replaced by a new one that only has its data. */
    reload: async (now?: () => void) => {
      vi.resetModules();
      now?.();
      const fresh = await harness.lifecycle.reload((await import("../server")).default);
      harness = fresh.harness;
      board.room = fresh.bb;
      board.db = new ExecutiveCenterDb(fresh.bb.storage.database());
      // With the fresh modules, as they know nothing of what the old ones had under way.
      board.hand = (await import("./by-hand")).actsOn(board.room, board.db);
    },
  };
  await board.rpc("getBoardSnapshot", null);
  board.db.updateProjectProfile({
    projectId: "proj_w",
    sourcePath: folder,
    status: "active",
    autonomyMode: "supervised",
    autoAdvancePipeline: true,
    mergePolicy: "auto_local",
  });
  return board;
}
export type Board = Awaited<ReturnType<typeof startBoard>>;
