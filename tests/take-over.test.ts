import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server";
import { ExecutiveCenterDb } from "../src/server/db";
import { oldBoardFolder } from "../src/server/take-over";
import { OLD_ID, isTeamChat, rememberTakeOver } from "../src/server/workspaces";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Command Center", "-c", "user.email=command-center@localhost", ...args], { cwd, encoding: "utf8" }).trim();
const OUR_TOOL = { kind: "agent-tool", id: "hq_create_task", label: "hq_create_task", detail: null };

/** A computer on which Command Center has worked: its data folder, one project with a safety point, and its chats. */
function computer(opts: { capabilities?: unknown[]; foreign?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ec-take-over-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const old = path.join(root, "plugins", OLD_ID);
  fs.mkdirSync(path.join(old, "evidence-cache"), { recursive: true });
  const shop = path.join(root, "shop");
  fs.mkdirSync(shop);
  git(shop, "init", "-q");
  git(shop, "commit", "-q", "--allow-empty", "-m", "point");
  const sha = git(shop, "rev-parse", "HEAD");
  git(shop, "update-ref", "refs/command-center/checkpoints/20261230-101112-013-manual", sha);
  const picture = path.join(old, "evidence-cache", "home.png");
  fs.writeFileSync(picture, "png");

  const database = new Database(path.join(old, "data.db"));
  if (opts.foreign) database.exec("CREATE TABLE board_meta (key TEXT, value TEXT); CREATE TABLE captains (id TEXT)");
  else {
    const db = new ExecutiveCenterDb(database);
    db.setMeta("locale", "ar");
    database
      .prepare("INSERT INTO project_profiles (project_id, name, kind, source_path, ultimate_goal, status, updated_at) VALUES ('p_shop', 'Shop', 'standard', ?, 'Sell shoes', 'active', 1)")
      .run(shop);
    db.setMeta("test_links", JSON.stringify({ picture, web: "/api/v1/plugins/command-center/http/evidence-media?path=x", ref: "refs/command-center/checkpoints/x", words: "Command Center is a name" }));
  }
  database.close();

  const chats = [
    { id: "t_gm", originPluginId: OLD_ID, archived: false, createdAt: 1 },
    { id: "t_done", originPluginId: OLD_ID, archived: true, createdAt: 1 },
    { id: "t_mine", originPluginId: null, archived: false, createdAt: 1 },
  ];
  const roles: Record<string, Record<string, Record<string, unknown>>> = {
    [OLD_ID]: { t_gm: { boardRole: "gm" }, t_done: { boardRole: "seat", taskId: "x" }, t_mine: {} },
    "executive-center": {},
  };
  const installed = { id: OLD_ID, enabled: true, status: "running", capabilities: opts.capabilities ?? [OUR_TOOL] };
  const calls: string[] = [];
  const refuse = new Set<string>();
  const call = (name: string) => {
    calls.push(name);
    if (refuse.has(name)) throw new Error(`${name} was refused`);
  };
  const start = async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "executive-center",
      dataDir: root,
      sdk: {
        projects: { list: async () => [] },
        providers: { list: async () => [] },
        plugins: {
          list: async () => ({ plugins: [installed] }),
          disable: async () => {
            await pc.onDisable?.();
            installed.enabled = false;
            call("disable");
          },
          enable: async () => (call("enable"), (installed.enabled = true)),
          reload: async ({ pluginId }: { pluginId: string }) => call(`reload ${pluginId}`),
        },
        threads: {
          list: async ({ archived, offset = 0 }: { archived?: boolean; offset?: number }) =>
            offset > 0 ? [] : chats.filter((chat) => chat.archived === archived),
          experimental_listPluginMetadata: async ({ pluginId, threadIds }: { pluginId: string; threadIds: string[] }) => ({
            threads: threadIds.map((threadId) => ({ threadId, metadata: roles[pluginId]?.[threadId] ?? {} })),
          }),
          updatePluginMetadata: async ({ threadId, set }: { threadId: string; set: Record<string, unknown> }) =>
            (roles["executive-center"]![threadId] = set),
        },
      },
    } as never);
    // Cloudroom keeps the data of a plugin in `plugins/<id>`; the test host has a folder of its own.
    const own = path.join(root, "plugins", "executive-center");
    fs.mkdirSync(own, { recursive: true });
    const database = new Database(path.join(own, "data.db"));
    bb.storage.database = () => database;
    const hooks: ((ctx: unknown) => unknown)[] = [];
    bb.experimental_hooks.on = ((_name: string, hook: (ctx: unknown) => unknown) => hooks.push(hook)) as never;
    await plugin(bb);
    let open = true;
    const stop = async () => {
      if (open) await harness.lifecycle.dispose();
      if (open) database.close();
      open = false;
    };
    cleanups.push(stop);
    return { bb, harness, stop, mayGoOut: () => hooks[0]!({ thread: { id: "t_gm" }, fromComposer: false, attempt: "new-turn" }) };
  };
  const pc = { onDisable: undefined as undefined | (() => Promise<void>), root, old, shop, sha, start, calls, refuse, roles, installed, points: () => git(shop, "for-each-ref", "--format=%(refname) %(objectname)", "refs/executive-center", "refs/command-center"), own: path.join(root, "plugins", "executive-center") };
  return pc;
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(done()).toBe(true);
};

describe("the board of Command Center moves to Executive Center", () => {
  it("brings projects, files, chats and safety points, and turns the old one off", async () => {
    const pc = computer();
    const first = await pc.start();
    await until(() => pc.calls.includes("reload executive-center"));
    expect(pc.calls).toEqual(["disable", "reload executive-center"]);
    expect(pc.roles["executive-center"]).toEqual({ t_gm: { boardRole: "gm" }, t_done: { boardRole: "seat", taskId: "x" } });
    expect(fs.readFileSync(path.join(pc.own, "evidence-cache", "home.png"), "utf8")).toBe("png");
    await first.stop();

    const second = await pc.start();
    await until(() => pc.points().startsWith("refs/executive-center/"));
    expect(pc.points()).toBe(`refs/executive-center/checkpoints/20261230-101112-013-manual ${pc.sha}`);
    const db = new ExecutiveCenterDb(second.bb.storage.database());
    expect(db.getMeta("locale")).toBe("ar");
    expect(db.getProject("p_shop")).toMatchObject({ name: "Shop", ultimateGoal: "Sell shoes" });
    expect(JSON.parse(db.getMeta("test_links")!)).toEqual({
      picture: path.join(pc.own, "evidence-cache", "home.png"),
      web: "/api/v1/plugins/executive-center/http/evidence-media?path=x",
      ref: "refs/executive-center/checkpoints/x",
      words: "Command Center is a name",
    });
    expect(pc.calls).toHaveLength(2);
    // Chats from before the move are the team's. A later chat with the old id belongs to somebody else's plugin.
    const chat = (originPluginId: string | null, createdAt: number) => isTeamChat(second.bb, { originPluginId, createdAt });
    expect([chat(OLD_ID, 1), chat("executive-center", 1), chat(OLD_ID, Date.now() + 60_000), chat(null, 1)]).toEqual([true, true, false, false]);
    // The old data is untouched.
    const before = new Database(path.join(pc.old, "data.db"), { readonly: true });
    expect(before.prepare("SELECT name FROM project_profiles").pluck().all()).toEqual(["Shop"]);
    before.close();
    expect(fs.existsSync(path.join(pc.old, "evidence-cache", "home.png"))).toBe(true);
  });

  it("starts empty beside another author's plugin with the old id, and leaves it alone", async () => {
    const pc = computer({ foreign: true, capabilities: [] });
    const { bb } = await pc.start();
    expect(new ExecutiveCenterDb(bb.storage.database()).getSnapshot().projects).toEqual([]);
    expect(pc.calls).toEqual([]);
    rememberTakeOver(bb, new ExecutiveCenterDb(bb.storage.database()));
    expect(isTeamChat(bb, { originPluginId: OLD_ID, createdAt: 1 })).toBe(false);
  });

  it("does not turn off another author's plugin that is installed now", async () => {
    const pc = computer({ capabilities: [{ ...OUR_TOOL, id: "captain", label: "captain" }] });
    await pc.start();
    await until(() => pc.calls.includes("reload executive-center"));
    expect(pc.calls).toEqual(["reload executive-center"]);
    expect(pc.installed.enabled).toBe(true);
  });

  it("holds messages back while neither of the two is there to say that the owner stopped the work", async () => {
    const pc = computer();
    let during: unknown;
    let first: Awaited<ReturnType<typeof pc.start>>;
    pc.onDisable = async () => void (during = first.mayGoOut());
    first = await pc.start();
    expect(first.mayGoOut()).toEqual({ action: "proceed" });
    await until(() => pc.calls.includes("reload executive-center"));
    expect(during).toMatchObject({ action: "wait" });
  });

  it("waits for an old plugin that is still starting, and turns it off again when somebody turned it on later", async () => {
    const pc = computer();
    pc.installed.status = "starting";
    pc.installed.capabilities = [];
    const first = await pc.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pc.calls).toEqual([]);
    Object.assign(pc.installed, { status: "running", capabilities: [OUR_TOOL] });
    await until(() => pc.calls.includes("reload executive-center"));
    expect(pc.calls).toEqual(["disable", "reload executive-center"]);
    await first.stop();

    pc.installed.enabled = true;
    await pc.start();
    await until(() => pc.calls.length === 4);
    expect(pc.installed.enabled).toBe(false);
  });

  it("leaves the old one off when it is stopped halfway, and the next start goes on", async () => {
    const pc = computer();
    let first: Awaited<ReturnType<typeof pc.start>>;
    pc.onDisable = async () => {
      pc.onDisable = undefined;
      await first.stop();
    };
    first = await pc.start();
    await until(() => pc.calls.includes("disable"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pc.calls).toEqual(["disable"]);
    await pc.start();
    await until(() => pc.calls.includes("reload executive-center"));
    expect(pc.calls).toEqual(["disable", "reload executive-center"]);
  });

  it("gives the old board back when the move fails, and tries again at the next start", async () => {
    const pc = computer();
    // It is carried out, and only the answer is lost.
    pc.refuse.add("disable");
    const first = await pc.start();
    await until(() => first.harness.needsConfigurationMessages.length > 0);
    expect(first.harness.needsConfigurationMessages[0]).toContain("Nothing is lost");
    expect(pc.installed.enabled).toBe(true);
    expect(oldBoardFolder(first.bb.storage.database())).toBe(pc.old);
    await first.stop();
    pc.refuse.clear();
    await pc.start();
    await until(() => pc.calls.includes("reload executive-center"));
    expect(pc.installed.enabled).toBe(false);
  });
});
