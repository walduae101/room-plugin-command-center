// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";

type Launch = { bin: string; args: string[]; verbatim: boolean };

/** Records every program that would open something on the desktop instead of starting it. */
const desktop = vi.hoisted(() => ({ launched: [] as unknown[], explorer: null as null | Error }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const execFile = ((bin: string, args: string[], opts: { windowsVerbatimArguments?: boolean }, cb: (...a: unknown[]) => void) => {
    if (/explorer|powershell|xdg-open|\/open$/i.test(bin)) {
      desktop.launched.push({ bin, args, verbatim: opts.windowsVerbatimArguments === true });
      setImmediate(() => cb(bin === "explorer.exe" ? desktop.explorer : null, "", ""));
      return undefined;
    }
    return (real.execFile as unknown as (...a: unknown[]) => unknown)(bin, args, opts, cb);
  }) as unknown as typeof real.execFile;
  return { ...real, default: { ...real, execFile }, execFile };
});

import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { openOrRevealLocalAsset } from "../src/server/evidence-media";
import { syncThreadPendingInteractions } from "../src/server/interaction-bridge";
import { OWNER_RPCS, READ_RPCS, rpcContract } from "../src/server/rpc-contract";
import { createSelfUpdater, type SelfUpdateStatus } from "../src/server/self-update";
import { stubHosting } from "./hosting-stub";
import { UNDO_MS } from "../src/shared/held-action";
import { byHand, createFakePluginHost, letCount } from "./by-hand";

const cleanups: Array<() => Promise<void> | void> = [];
const launched = () => desktop.launched as Launch[];

beforeEach(() => {
  desktop.launched.length = 0;
  // What explorer.exe really does: it shows the folder and exits with code 1.
  desktop.explorer = Object.assign(new Error("Command failed: explorer.exe"), { code: 1 });
});
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-guard-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return realpath(dir);
}

/** The project Cloudroom itself recorded for a chat. */
const chatProjects: Record<string, string> = {
  thr_gm: "proj_personal",
  thr_ops: "proj_personal",
  thr_gm_a: "proj_a",
  thr_seat_a: "proj_a",
  thr_worker_a: "proj_a",
  thr_plain_a: "proj_a",
  thr_personal: "proj_personal",
};

async function setup(opts?: { sourcePath?: string; plugins?: object }) {
  const dir = await tempDir();
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      plugins: { list: async () => [], ...opts?.plugins },
      projects: {
        delete: async () => undefined,
        list: async () => [
          {
            id: "proj_a", name: "Alpha", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1,
            sources: opts?.sourcePath
              ? [{ id: "src_a", hostId: "host_1", type: "local_path", path: opts.sourcePath, isDefault: true }]
              : [],
          },
          { id: "proj_b", name: "Beta", kind: "standard", gitRemoteUrl: null, createdAt: 1, updatedAt: 1, sources: [] },
        ],
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          const projectId = chatProjects[threadId];
          if (!projectId) throw new Error("HTTP 404: Thread not found");
          return makeThreadResponse({ id: threadId, projectId });
        },
        interactions: { resolve: async () => undefined, respond: async () => undefined },
      },
    } as never,
  });
  const register = vi.spyOn(bb.rpc, "register");
  await plugin(bb);
  await harness.behavior.callRpc("getBoardSnapshot", null);
  const handlers = register.mock.calls[0]![1] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return { bb, harness, handlers, rpc: harness.behavior.callRpc };
}

describe("opening a folder shows the folder and never runs a script with the same name", () => {
  const winOnly = it.runIf(process.platform === "win32");

  winOnly.each([
    ["with a script of the same name beside it", "build"],
    ["with a comma, which Explorer would split", "رسوم, v1.2"],
    ["with spaces and Arabic letters", "مشروع تجريبي"],
  ])("a folder %s", async (_label, name) => {
    const root = await tempDir();
    const folder = path.join(root, name);
    await mkdir(folder);
    for (const script of [".cmd", ".bat", ".ps1", ".js"]) await writeFile(folder + script, "");

    for (const target of [folder, `${folder}\\`]) {
      desktop.launched.length = 0;
      expect(await openOrRevealLocalAsset(target, false, "win32", { allowedRoots: [root] })).toEqual({
        ok: true,
        action: "open",
      });
      expect(launched()).toEqual([{ bin: "explorer.exe", args: [`"${folder}"`], verbatim: true }]);
    }
  });

  winOnly("the project card and a link in the chat use the same way", async () => {
    const root = await tempDir();
    const folder = path.join(root, "build");
    await mkdir(folder);
    await writeFile(`${folder}.cmd`, "");
    const { rpc } = await setup({ sourcePath: folder });

    expect(await rpc("openProjectDirectory", { projectId: "proj_a" })).toEqual({ ok: true });
    expect(await rpc("openLocalChatFile", { path: folder })).toEqual({ ok: true, action: "open" });
    expect(launched().map((l) => [l.bin, l.args])).toEqual([
      ["explorer.exe", [`"${folder}"`]],
      ["explorer.exe", [`"${folder}"`]],
    ]);
  });

  winOnly("a file in a folder with a comma is highlighted in that folder", async () => {
    const root = await tempDir();
    const folder = path.join(root, "v1, final");
    await mkdir(folder);
    const file = path.join(folder, "app.apk");
    await writeFile(file, "x");
    expect(await openOrRevealLocalAsset(file, false, "win32", { allowedRoots: [root] })).toEqual({ ok: true, action: "reveal" });
    expect(launched()).toEqual([{ bin: "explorer.exe", args: [`/select,"${file}"`], verbatim: true }]);
  });

  winOnly.each([
    [259, true],
    [260, false],
  ])("Explorer shows another folder for a path of 260 characters or more, so nothing is opened then: %i", async (length, ok) => {
    const root = await tempDir();
    const parent = path.join(root, "a".repeat(100));
    const folder = path.join(parent, "b".repeat(length - parent.length - 1));
    const file = path.join(parent, `${"c".repeat(length - parent.length - 5)}.apk`);
    await mkdir(folder, { recursive: true });
    await writeFile(file, "x");
    const policy = { allowedRoots: [root] };
    expect(await openOrRevealLocalAsset(folder, false, "win32", policy)).toEqual({ ok, action: "open" });
    expect(await openOrRevealLocalAsset(file, false, "win32", policy)).toEqual({ ok, action: "reveal" });
    expect(launched().map((l) => l.args)).toEqual(ok ? [[`"${folder}"`], [`/select,"${file}"`]] : []);
  });

  winOnly("a missing Explorer is reported and not called a success", async () => {
    const root = await tempDir();
    desktop.explorer = Object.assign(new Error("spawn explorer.exe ENOENT"), { code: "ENOENT" });
    await expect(openOrRevealLocalAsset(root, false, "win32", { allowedRoots: [root] })).rejects.toThrow("ENOENT");
  });

  it("a macOS application is a folder too: it is shown in its place and not started", async () => {
    const root = await tempDir();
    const app = path.join(root, "Tool.app");
    await mkdir(app);
    expect(await openOrRevealLocalAsset(app, false, "darwin", { allowedRoots: [root] })).toMatchObject({ ok: true });
    expect(launched()).toMatchObject([{ bin: "/usr/bin/open", args: ["-R", app] }]);
  });
});

describe("updating the plugin: the answer says what really happened", () => {
  const installed = { version: "1.1.0", display: "room-plugin-executive-center@1.1.0" };
  const candidate = { version: "1.2.0", display: "room-plugin-executive-center@1.2.0" };
  /** What Cloudroom answers at once when an update needs a click in its window. */
  const clickRefusal = (message: string, requestId?: string) => {
    const code = "human_click_required";
    return Object.assign(new Error(`HTTP 403: ${message}`), {
      name: "RoomHttpError",
      code,
      status: 403,
      body: { code, message, requestId },
    });
  };
  const needsClick = () =>
    clickRefusal(
      "A person must approve this in the Cloudroom app on this computer. The app is showing the request now; room-cli waits for the answer.",
      "req_1",
    );

  async function updateWith(apply: (dispose: () => Promise<unknown>) => Promise<unknown>) {
    let dispose = async (): Promise<unknown> => undefined;
    const checkUpdates = vi.fn(async () => [
      { id: "executive-center", installed, candidate, outcome: "update-available" },
    ]);
    const { harness, rpc } = await setup({ plugins: { checkUpdates, applyUpdate: () => apply(dispose) } });
    dispose = () => harness.lifecycle.dispose();
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(await rpc("getSelfUpdateStatus", null)).toMatchObject({ hasUpdate: true, toVersion: "1.2.0" });
    return rpc("applySelfUpdate", null);
  }

  it("a finished update is a success, although Cloudroom has already replaced this instance", async () => {
    const answer = await updateWith(async (dispose) => {
      await dispose();
      return { applied: true, from: installed, to: candidate, outcome: "updated" };
    });
    expect(answer).toMatchObject({
      ok: true,
      outcome: "updated",
      waitingApproval: false,
      error: null,
      status: { hasUpdate: false, applying: false, fromVersion: "1.2.0", toVersion: null },
    });
  });

  it("a new version that did not start keeps its reason", async () => {
    const answer = await updateWith(async (dispose) => {
      await dispose();
      return { applied: false, from: installed, to: candidate, outcome: "rolled-back", detail: "factory threw" };
    });
    expect(answer).toMatchObject({ ok: false, outcome: "rolled-back", error: "factory threw", status: { applying: false } });
  });

  it("nothing to update is not reported as an update, and the offer goes away", async () => {
    const answer = await updateWith(async () => ({ applied: false, from: installed, outcome: "current" }));
    expect(answer).toMatchObject({ ok: true, outcome: "current", error: null, status: { hasUpdate: false, toVersion: null } });
  });

  it("the new version can tell that it is the one the owner was waiting for", async () => {
    const { harness, rpc } = await setup({
      plugins: { checkUpdates: async () => [{ id: "executive-center", installed: candidate, outcome: "current" }] },
    });
    await harness.behavior.runSchedule("executive-center-watchdog");
    expect(await rpc("getSelfUpdateStatus", null)).toMatchObject({ hasUpdate: false, fromVersion: "1.2.0" });
  });

  it("only a request that waits for the owner's click counts as waiting", async () => {
    expect(await updateWith(() => Promise.reject(needsClick()))).toMatchObject({
      ok: false,
      outcome: "waiting-approval",
      waitingApproval: true,
      status: { waitingApproval: true, hasUpdate: true, applying: false },
    });
    expect(
      await updateWith(() => Promise.reject(new Error("HTTP 422: EPERM, permission denied: C:\\plugins\\x"))),
    ).toMatchObject({ ok: false, outcome: "error", waitingApproval: false, status: { waitingApproval: false } });
  });

  it("does not wait for a click when Cloudroom took no request, because five others wait already", async () => {
    const full = () =>
      clickRefusal(
        "Too many requests are already waiting for a click in the Cloudroom app. Ask the user to answer them first.",
      );
    expect(await updateWith(() => Promise.reject(full()))).toMatchObject({
      ok: false,
      outcome: "too-many-requests",
      waitingApproval: false,
      status: { waitingApproval: false, hasUpdate: true },
    });
  });

  it("an update that takes longer than Cloudroom's client waits is not called failed", async () => {
    const late = Object.assign(new Error("Cloudroom request timed out after 75 seconds."), {
      name: "RoomRequestTimeoutError",
    });
    expect(await updateWith(() => Promise.reject(late))).toMatchObject({
      ok: false,
      outcome: "no-answer",
      waitingApproval: false,
      status: { hasUpdate: true, applying: false },
    });
  });

  it("stops waiting when Cloudroom drops the unanswered request after 10 minutes", async () => {
    vi.useFakeTimers();
    try {
      const published: SelfUpdateStatus[] = [];
      const updater = createSelfUpdater({
        pluginId: "executive-center",
        log: { warn: () => undefined },
        realtime: { publish: (_channel: string, status: SelfUpdateStatus) => void published.push(status) },
        sdk: {
          plugins: {
            checkUpdates: async () => [{ id: "executive-center", installed, candidate, outcome: "update-available" }],
            applyUpdate: () => Promise.reject(needsClick()),
          },
        },
      } as never);
      await updater.maybeCheck();
      await updater.applySelfUpdate();
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(updater.getStatus().waitingApproval).toBe(true);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(updater.getStatus()).toMatchObject({ waitingApproval: false, hasUpdate: true });
      expect(published.at(-1)).toMatchObject({ waitingApproval: false });
      updater.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the command line knows who is calling", () => {
  async function board() {
    const { bb, harness } = await setup();
    const db = new ExecutiveCenterDb(bb.storage.database());
    db.setGmThreadId("thr_gm");
    db.setExecutiveOpsThreadId("thr_ops");
    db.updateProjectProfile({ projectId: "proj_a", ultimateGoal: "Alpha goal", gmThreadId: "thr_gm_a" });
    db.updateProjectProfile({ projectId: "proj_b", ultimateGoal: "Beta goal" });
    db.setAgentSeatThread("seat_builder", "proj_a", "thr_seat_a");
    const human = { ownerKind: "human" as const, humanOnlyReason: "physical_device_or_hardware" as const };
    const task = db.createTask({ projectId: "proj_a", title: "Alpha work", ...human });
    db.updateTask(task.id, { activeThreadId: "thr_worker_a" }, "owner");
    db.createTask({ projectId: "proj_b", title: "Beta work", ...human });
    for (const [projectId, prompt] of [["proj_a", "Alpha question"], ["proj_b", "Beta question"]] as const) {
      db.askDecision({ projectId, taskId: null, prompt, choices: ["Yes", "No"] } as never);
    }
    const file = path.join(await tempDir(), "defaults.json");
    await writeFile(
      file,
      JSON.stringify({
        locale: db.getLocale() === "ar" ? "en" : "ar",
        smartHarnessPolicy: { allowCloudCreditsForStandardTasks: true },
        globalSeats: [{ id: "seat_builder", permissionMode: "full" }],
      }),
    );
    const cli = (argv: string[], threadId?: string, cwd?: string) =>
      harness.behavior.runCli(argv, { cwd, threadId, signal: new AbortController().signal });
    const settings = () => ({
      locale: db.getLocale(),
      policy: db.getSmartHarnessPolicy(),
      seat: db.getSeat("seat_builder"),
      mission: db.getOvernightMission(),
      log: db.getSnapshot().activity,
    });
    return { harness, db, file, cli, settings };
  }

  const READS = [["portfolio"], ["status"], ["tasks"], ["agents"], ["decisions"], ["audit-human"]];
  const scoped = [
    ["the worker of a task", "thr_worker_a"],
    ["a seat chat", "thr_seat_a"],
    ["the Project GM", "thr_gm_a"],
    ["a chat of the project that the board does not know", "thr_plain_a"],
  ] as const;

  it.each(scoped)("%s reads its own project and nothing about the others", async (_who, threadId) => {
    const { cli } = await board();
    for (const argv of READS) {
      const res = await cli(argv, threadId);
      expect(res).toMatchObject({ exitCode: 0, stderr: "" });
      expect(res.stdout).not.toMatch(/beta|proj_b/i);
    }
    expect((await cli(["portfolio"], threadId)).stdout).toContain("Alpha goal");
    expect(JSON.parse((await cli(["status"], threadId)).stdout)).toMatchObject({
      projects: 1,
      totalTasks: 1,
      openDecisions: 1,
      gmThreadId: "thr_gm_a",
    });
    expect((await cli(["tasks", "proj_a"], threadId)).stdout).toContain("Alpha work");

    for (const argv of [["tasks", "proj_b"], ["audit-human", "proj_b"], ["gm"], ["defaults"], ["sweep"], ["overnight"], ["overnight", "handover"]]) {
      expect(await cli(argv, threadId), argv.join(" ")).toMatchObject({
        exitCode: 1,
        stdout: "",
        stderr: expect.stringContaining("only its own project"),
      });
    }
  });

  it.each([
    ["that Cloudroom does not know", "thr_unknown"],
    ["outside the projects of the board", "thr_personal"],
  ])("a chat %s is told so instead of being shown an empty board", async (_which, threadId) => {
    const { cli } = await board();
    for (const argv of READS) {
      expect(await cli(argv, threadId), argv.join(" ")).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "Cloudroom names no project on the board for this chat, so it may read nothing here.",
      });
    }
  });

  it("a worker does not become the GM by changing the role stored with its own chat", async () => {
    const { harness, cli } = await board();
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_worker_a" },
        pluginMetadata: { boardRole: "gm" },
      }),
    );
    expect((await cli(["portfolio"], "thr_worker_a")).stdout).not.toContain("Beta");
    expect(await cli(["defaults"], "thr_worker_a")).toMatchObject({ exitCode: 1 });
  });

  it.each(["thr_gm", "thr_ops"])("the Executive GM (%s) reads everything", async (threadId) => {
    const { cli } = await board();
    expect((await cli(["portfolio"], threadId)).stdout).toContain("Beta goal");
    expect(JSON.parse((await cli(["status"], threadId)).stdout)).toMatchObject({ projects: 2, gmThreadId: "thr_gm" });
    for (const argv of [["tasks", "proj_b"], ["gm"], ["defaults"], ["overnight", "status"]]) {
      expect(await cli(argv, threadId)).toMatchObject({ exitCode: 0 });
    }
  });

  it("no agent changes the owner's settings or the overnight mission", async () => {
    const { cli, file, settings } = await board();
    const before = settings();
    const answers = new Set<string>();
    for (const threadId of ["thr_worker_a", "thr_seat_a", "thr_gm_a", "thr_plain_a", "thr_personal", "thr_unknown", "thr_gm", "thr_ops"]) {
      for (const argv of [
        ["apply-defaults", "--file", file],
        ["sweep", "--unblock", "proj_a"],
        ["overnight", "start"],
        ["overnight", "stop"],
      ]) {
        const res = await cli(argv, threadId);
        expect(res, `${threadId} ${argv.join(" ")}`).toMatchObject({ exitCode: 1, stdout: "" });
        answers.add(res.stderr);
      }
    }
    // The owner reads this too: a terminal he opened inside a chat carries the id of that chat.
    expect([...answers]).toEqual([
      "Nothing was changed: only the owner may run this command, from a terminal that does not belong to a chat.",
    ]);
    expect(settings()).toEqual(before);
  });

  it("the owner's terminal works as before, and every change names its caller in the activity log", async () => {
    const { cli, db, file, settings } = await board();
    const rows = () => settings().log.filter((a) => a.kind === "cli_change").map((a) => a.summary).reverse();
    expect((await cli(["portfolio"])).stdout).toContain("Beta goal");

    db.setLocale("en");
    await cli(["sweep"], "thr_gm");
    // A night in which no project would work is refused.
    expect((await cli(["overnight", "start"])).stderr).toContain("no project would work tonight");
    db.updateProjectProfile({ projectId: "proj_a", autonomyMode: "full_autonomous" });
    await cli(["overnight", "start"]);
    await cli(["overnight", "handover"]);
    await cli(["overnight", "stop"]);
    await cli(["overnight", "stop"]);
    await cli(["sweep", "--unblock", "proj_b"]);
    expect(rows()).toEqual([
      "Command line, Executive GM: ran the board check.",
      "Command line, terminal without a chat: started the overnight mode.",
      "Command line, terminal without a chat: wrote the morning report.",
      "Command line, terminal without a chat: ended the overnight mode.",
      // Nothing was running any more, so only the report was written.
      "Command line, terminal without a chat: wrote the morning report.",
      'Command line, terminal without a chat: ran the board check and tried to get "Beta" moving.',
    ]);

    // The path in the README is relative to the folder the command runs in.
    const res = await cli(["apply-defaults", "--file", `./${path.basename(file)}`], undefined, path.dirname(file));
    expect(res).toMatchObject({ exitCode: 0, stderr: "" });
    expect(settings()).toMatchObject({
      locale: "ar",
      policy: { allowCloudCreditsForStandardTasks: true },
      seat: { permissionMode: "full" },
    });
    const seat = db.getSeat("seat_builder")!.name;
    expect(rows().at(-1)).toBe(
      `سطر الأوامر، نافذة أوامر بلا محادثة: تغيير الإعدادات: اللغة، سياسة الذكاء الاصطناعي، الوكيل ${seat}.`,
    );
  });
});

describe("another plugin may ask, but not act in the owner's name", () => {
  const otherPlugin = { experimental_caller: { kind: "plugin", pluginId: "another-plugin" } } as const;

  it("every call of this plugin is listed as a question or as reserved for the owner", () => {
    expect([...READ_RPCS, ...OWNER_RPCS].sort()).toEqual(Object.keys(rpcContract).sort());
  });

  it("everything that is reserved for the owner is refused before it starts", async () => {
    const { bb, handlers } = await setup();
    const db = new ExecutiveCenterDb(bb.storage.database());
    const before = db.getTotalChanges();
    for (const name of OWNER_RPCS) {
      await expect(handlers[name]!({}, otherPlugin), name).rejects.toThrow(
        `${name} is reserved for the owner. Another plugin may only read, so nothing was changed.`,
      );
    }
    expect(db.getTotalChanges()).toBe(before);
  });

  it("an approval by another plugin changes nothing, the same call from the board works", async () => {
    const { bb, harness, rpc } = await setup();
    const db = new ExecutiveCenterDb(bb.storage.database());
    const task = db.createTask({ projectId: "proj_a", title: "Release 2.0", ownerKind: "human", humanOnlyReason: "payment_legal_or_owner_signoff" });
    db.updateTask(task.id, { stage: "review" }, "owner");
    const approve = { kind: "approve", id: task.id, note: "Go" };
    const later = async () => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + UNDO_MS + 2_000);
      await harness.behavior.runSchedule("executive-center-watchdog");
    };
    await expect(rpc("holdOwnerAction", approve, otherPlugin)).rejects.toThrow("reserved for the owner");
    await later();
    expect(db.getTask(task.id)).toMatchObject({ stage: "review", approvalSource: "none" });
    expect(await rpc("holdOwnerAction", approve)).toMatchObject({ outcome: "held" });
    await later();
    await vi.waitFor(() => expect(db.getTask(task.id)).toMatchObject({ stage: "done" }));
  });

  it("no plugin and no tool of an agent can say what he meant by his words", async () => {
    const { bb, harness, rpc } = await setup();
    const db = new ExecutiveCenterDb(bb.storage.database());
    const { id } = db.askDecision({ projectId: "proj_a", prompt: "Shall we pay 25 USD?", choices: ["Yes", "No"], category: "approval" });
    const meantYes = { kind: "answer", id, selectedChoices: [], manualAnswer: "too expensive", pressed: { meant: "yes", matter: "financial_spend" } };
    await expect(rpc("holdOwnerAction", meantYes, otherPlugin)).rejects.toThrow("reserved for the owner");
    expect(db.listHeldActions()).toEqual([]);
    const { agentTools } = harness.inspection.registrations;
    expect(agentTools.filter((tool) => JSON.stringify(tool).includes("workerGuidance")).length).toBeGreaterThan(0);
    expect(agentTools.filter((tool) => /"meant"|"pressed"/.test(JSON.stringify(tool)))).toEqual([]);
    // The page may, and it is kept as he pressed it.
    expect(await rpc("holdOwnerAction", meantYes)).toMatchObject({ outcome: "held" });
  });

  it("a question still gets its answer", async () => {
    const { rpc } = await setup();
    const { snapshot } = (await rpc("getBoardSnapshot", null, otherPlugin)) as { snapshot: { projects: Array<{ name: string }> } };
    expect(snapshot.projects.map((p) => p.name).sort()).toEqual(["Alpha", "Beta"]);
  });
});

describe("what goes public or cannot be taken back is recorded as a local call, not as the owner", () => {
  async function desk(locale: "en" | "ar") {
    stubHosting();
    const { bb, harness, rpc } = await setup({ plugins: { list: async () => [{ id: "sites", enabled: true, status: "running" }] } });
    const db = new ExecutiveCenterDb(bb.storage.database());
    db.setLocale(locale);
    const gate = db.createTask({ projectId: "proj_a", title: "Release 2.0", ownerKind: "human", humanOnlyReason: "payment_legal_or_owner_signoff" });
    db.updateTask(gate.id, { stage: "review" }, "owner");
    const rows = (kind: string) => db.getSnapshot().activity.filter((a) => a.kind === kind).map((a) => a.summary);
    return { bb, rpc, hand: byHand(harness), db, gate, rows };
  }
  type Desk = Awaited<ReturnType<typeof desk>>;

  it.each<[string, (d: Desk) => Promise<unknown>, string, string, string]>([
    [
      "the approval of a release",
      ({ hand, gate }) => hand.approveTask({ taskId: gate.id, note: "Go" }),
      "task_approved",
      "Approved by a request from your computer: Release 2.0",
      "اعتُمدت بطلب من الكمبيوتر: Release 2.0",
    ],
    [
      "the answer to a question",
      ({ hand, db }) => {
        const card = db.askDecision({ projectId: "proj_a", taskId: null, prompt: "Buy the plan?", choices: ["Yes", "No"] } as never);
        return hand.answerDecision({ id: card.id, choice: "Yes" });
      },
      "decision_answered",
      "Answered by a request from your computer: Yes",
      "أُجيب عن السؤال بطلب من الكمبيوتر: Yes",
    ],
    [
      "the choice on a card that waits for the owner",
      ({ hand, db, gate }) => {
        const card = db.createEscalation({ projectId: "proj_a", taskId: gate.id, level: "human", obstacleSummary: "No plan", choices: ["Buy it"] });
        return hand.applyEscalationChoice({ escalationId: card.id, choice: "Buy it" });
      },
      "human_escalation_resolved",
      "Solution chosen by a request from your computer: Buy it",
      "اختير الحل بطلب من الكمبيوتر: Buy it",
    ],
    [
      "a public page",
      ({ rpc }) => rpc("publishBoardSite", { slug: "my-board", isPublic: true }),
      "site_made_public",
      "The board page was made public by a request from your computer: https://my-board.cloudroom.page",
      "نُشرت صفحة اللوحة للعموم بطلب من الكمبيوتر: https://my-board.cloudroom.page",
    ],
    [
      "full permission through the project's own rules",
      async ({ rpc, bb }) => {
        for (const defaultPermissionMode of ["auto", "full", "full"]) {
          await rpc("updateProjectCapabilityPolicy", { projectId: "proj_a", policy: { defaultPermissionMode } });
          await letCount(bb);
        }
      },
      "full_permission_given",
      "Full permission given by a request from your computer: Alpha",
      "مُنح إذن كامل بطلب من الكمبيوتر: Alpha",
    ],
    [
      "full permission through the autonomy level",
      ({ rpc, bb }) => rpc("setProjectAutonomy", { projectId: "proj_a", autonomyMode: "full_autonomous" }).then(() => letCount(bb)),
      "full_permission_given",
      "Full permission given by a request from your computer: Alpha",
      "مُنح إذن كامل بطلب من الكمبيوتر: Alpha",
    ],
    [
      "the permanent removal of a project",
      ({ rpc }) => rpc("deleteCloudroomProject", { projectId: "proj_b", confirmName: "Beta" }),
      "project_deleted",
      "Project permanently deleted by a request from your computer: Beta",
      "حُذف المشروع نهائيًا بطلب من الكمبيوتر: Beta",
    ],
  ])("%s", async (_what, act, kind, en, ar) => {
    for (const locale of ["en", "ar"] as const) {
      const d = await desk(locale);
      await act(d);
      expect(d.rows(kind)).toEqual([locale === "ar" ? ar : en]);
    }
  });

  it.each([
    ["provider_approval", "allow_once", "Allowed once", "سُمح مرة واحدة", "npm publish"],
    ["provider_approval", "allow_for_session", "Allowed for the session", "سُمح للجلسة", "npm publish"],
    ["provider_approval", "deny", "Refused", "رُفض", "npm publish"],
    ["computer_use_approval", "thread", "Computer use allowed for the session", "سُمح للجلسة باستخدام الجهاز", "App: Notepad"],
    ["computer_use_approval", "always", "Computer use always allowed", "سُمح دائمًا باستخدام الجهاز", "App: Notepad"],
    ["computer_use_approval", "deny", "Refused", "رُفض", "App: Notepad"],
    ["user_question", undefined, "Answered", "أُجيب عن السؤال", "Which port?"],
  ])("the answer to an agent's request (%s, %s) is recorded in plain words with what it was about", async (category, decision, en, ar, about) => {
    const request = {
      provider_approval: { payload: { kind: "approval", subject: { kind: "command", command: "npm publish" } } },
      computer_use_approval: {
        origin: { kind: "plugin", pluginId: "computer-use", rendererId: "computer-use-approval" },
        payload: { kind: "plugin", data: { app: { name: "Notepad" } } },
      },
      user_question: { payload: { kind: "user_question", questions: [{ id: "q1", prompt: "Which port?" }] } },
    }[category];
    const list = async () => [{ id: "int_1", status: "pending", createdAt: 1, ...request }];
    const answers = category === "user_question" ? { q1: { selected: ["8080"] } } : undefined;
    for (const locale of ["en", "ar"] as const) {
      const { rpc, db, rows } = await desk(locale);
      const answer = { threadId: "thr_worker_a", interactionId: "int_1", category, decision, answers };
      const said = locale === "ar" ? `${ar} بطلب من الكمبيوتر` : `${en} by a request from your computer`;
      await syncThreadPendingInteractions({ sdk: { threads: { interactions: { list } } } } as never, db, "thr_worker_a");
      await rpc("respondPendingInteraction", answer);
      expect(rows("interaction_resolved")).toEqual([`${said}: ${about}`]);
      // After a reload the board does not know the request, and then it names none.
      await rpc("respondPendingInteraction", answer);
      expect(rows("interaction_resolved")).toContain(said);
    }
  });

  it("the task, its evidence and the order to the GMs do not name the owner either", async () => {
    const { hand, db, bb, gate } = await desk("en");
    const other = db.createTask({ projectId: "proj_a", title: "Sign the build", ownerKind: "human", humanOnlyReason: "physical_device_or_hardware" });
    db.addEvidence({ taskId: other.id, authorSeatId: null, kind: "report", summary: "Signed" });
    await hand.approveTask({ taskId: other.id });
    await hand.approveTask({ taskId: gate.id, note: "Go" });
    const { tasks } = db.getSnapshot();
    expect(tasks.map((t) => [t.title, t.stage, t.approvalSource]).sort()).toEqual([
      ["Release 2.0", "done", "local_call"],
      ["Sign the build", "done", "local_call"],
    ]);
    expect(db.listEvidenceForTask(gate.id).map((e) => e.summary)).toEqual(["Approved by a request from your computer: Go"]);
    expect(db.listOwnerDirectives({ projectId: "proj_a" }).map((d) => d.summary).sort()).toEqual([
      "Approved by a request from your computer: Sign the build",
      "Go",
    ]);

    // An older version wrote "owner" for the same unproven call.
    bb.storage.database().prepare("UPDATE tasks SET approval_source = 'owner' WHERE id = ?").run(gate.id);
    expect(db.getTask(gate.id)!.approvalSource).toBe("local_call");
  });
});
