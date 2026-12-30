import { execFile } from "node:child_process";
import fs, { promises as fsp } from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type Database from "better-sqlite3";
import { OLD_ID, TAKEN_OVER_AT, listChats } from "./workspaces";

/** Tables that only this app has. Another author's plugin has the same old id. */
const OWN_TABLES = ["agent_seats", "board_meta", "project_profiles", "tasks"];
const CHATS_PER_CALL = 100;
const WRITES_AT_ONCE = 6;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

function hasOwnTables(database: Database.Database, schema = "main"): boolean {
  const names = database.prepare(`SELECT name FROM ${quoted(schema)}.sqlite_master WHERE type = 'table'`).pluck().all();
  return OWN_TABLES.every((table) => names.includes(table));
}

/** Opens the old board beside the new one for `read`, and closes it again. */
function withOldBoard<T>(database: Database.Database, file: string, read: () => T): T {
  database.prepare("ATTACH DATABASE ? AS old").run(file);
  try {
    return read();
  } finally {
    database.exec("DETACH DATABASE old");
  }
}

/** The data folder of the old board. Null when this board has started before, or there is none. */
export function oldBoardFolder(database: Database.Database): string | null {
  if (!database.name || database.name === ":memory:" || hasOwnTables(database)) return null;
  const own = path.dirname(path.resolve(database.name));
  const folder = path.join(path.dirname(own), OLD_ID);
  const file = path.join(folder, "data.db");
  if (folder === own || !fs.existsSync(file)) return null;
  return withOldBoard(database, file, () => hasOwnTables(database, "old")) ? folder : null;
}

/** Everything the old board wrote down, with its own folder and its Git names under the new id. */
function copyBoard(database: Database.Database, folder: string, newId: string): void {
  const renames = [
    ...["/", "\\", "\\\\"].map((slash) => [`plugins${slash}${OLD_ID}${slash}`, `plugins${slash}${newId}${slash}`]),
    [`refs/${OLD_ID}/`, `refs/${newId}/`],
  ] as [string, string][];
  database.pragma("foreign_keys = OFF");
  withOldBoard(database, path.join(folder, "data.db"), () =>
    database.transaction(() => {
      const parts = database
        .prepare("SELECT type, name, sql FROM old.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type = 'table' DESC")
        .all() as { type: string; name: string; sql: string }[];
      const have = new Set(database.prepare("SELECT name FROM main.sqlite_master").pluck().all());
      for (const { type, name, sql } of parts) {
        if (!have.has(name)) database.exec(sql);
        if (type !== "table") continue;
        const table = quoted(name);
        database.exec(`DELETE FROM main.${table}`);
        const columns = (database.pragma(`main.table_info(${table})`) as { name: string }[]).map((column) => quoted(column.name));
        database.exec(`INSERT INTO main.${table} (${columns.join(", ")}) SELECT ${columns.join(", ")} FROM old.${table}`);
        for (const column of columns) {
          for (const [from, to] of renames) {
            database
              .prepare(`UPDATE main.${table} SET ${column} = replace(${column}, ?, ?) WHERE typeof(${column}) = 'text' AND instr(${column}, ?) > 0`)
              .run(from, to, from);
          }
        }
      }
      database.prepare("INSERT OR REPLACE INTO board_meta (key, value) VALUES (?, ?)").run(TAKEN_OVER_AT, String(Date.now()));
    })(),
  );
}

/** What each agent's chat is for: its role, project and task. Without it the agent has no tools and no rules. */
async function copyRoles(room: RoomPluginApi, seen: Set<string>, lists: boolean[]): Promise<void> {
  const { threads } = room.sdk;
  for (const archived of lists) {
    const chats = (await listChats(room, { archived }))
      .filter((chat) => chat.originPluginId === OLD_ID && !seen.has(chat.id))
      .map((chat) => chat.id);
    for (let from = 0; from < chats.length; from += CHATS_PER_CALL) {
      const threadIds = chats.slice(from, from + CHATS_PER_CALL);
      const read = async (pluginId: string) =>
        (await threads.experimental_listPluginMetadata({ pluginId, threadIds })).threads.filter(({ metadata }) => Object.keys(metadata).length > 0);
      const [old, own] = await Promise.all([read(OLD_ID), read(room.pluginId)]);
      const done = new Set(own.map((chat) => chat.threadId));
      const left = old.filter((chat) => !done.has(chat.threadId));
      await Promise.all(
        Array.from({ length: WRITES_AT_ONCE }, async () => {
          for (let chat = left.pop(); chat; chat = left.pop()) {
            await threads.updatePluginMetadata({ threadId: chat.threadId, set: chat.metadata });
          }
        }),
      );
      for (const id of threadIds) seen.add(id);
    }
  }
}

const git = (cwd: string, args: string[], input = "") =>
  new Promise<string>((resolve, reject) => {
    const child = execFile("git", args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });

/** Safety points are Git names in the owner's folders. They move in one step: all of a folder, or none. */
async function moveSafetyPoints(room: RoomPluginApi, database: Database.Database): Promise<void> {
  const projects = database
    .prepare("SELECT DISTINCT source_path FROM project_profiles WHERE source_path IS NOT NULL AND source_path != ''")
    .pluck()
    .all() as string[];
  const copies = path.join(path.dirname(path.resolve(database.name)), "safety");
  const stores = fs.existsSync(copies) ? fs.readdirSync(copies).map((name) => path.join(copies, name)) : [];
  for (const folder of [...projects, ...stores]) {
    if (!fs.existsSync(folder)) continue;
    try {
      const old = await git(folder, ["for-each-ref", "--format=%(objectname) %(refname)", `refs/${OLD_ID}`]).catch(() => "");
      const lines = old.split(/\r?\n/).filter(Boolean).map((line) => line.split(" ") as [string, string]);
      if (lines.length === 0) continue;
      const moves = lines.flatMap(([sha, name]) => [
        `update ${name.replace(`refs/${OLD_ID}/`, `refs/${room.pluginId}/`)} ${sha}`,
        `delete ${name} ${sha}`,
      ]);
      await git(folder, ["update-ref", "--stdin"], `${moves.join("\n")}\n`);
    } catch (err) {
      room.log.warn(`The safety points in ${folder} still have their old name: ${String(err)}`);
    }
  }
}

/**
 * Whether the old plugin is on. Only this app's tools begin with `hq_`: the other author's plugin is none of our
 * business. A plugin shows its tools once it has started, and Cloudroom starts all of them at the same time.
 */
async function isOldOneOn(room: RoomPluginApi): Promise<boolean> {
  for (let left = 40; ; left -= 1) {
    const { plugins } = await room.sdk.plugins.list();
    const old = plugins.find((plugin) => plugin.id === OLD_ID);
    if (!old?.enabled) return false;
    if (old.status !== "starting" || left === 0) {
      return old.capabilities.some(({ kind, label }) => kind === "agent-tool" && label.startsWith("hq_"));
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

/** A file or a chat can go away while it is being read. The second time it is no longer listed. */
const twice = (run: () => Promise<void>) => run().catch(run);

/**
 * Moves the board of Command Center here: chats and files first, while the old one still works. Then the old
 * one is turned off, because agents have no tools while both are on, and the board follows. The old data stays where it is.
 */
export async function takeOver(room: RoomPluginApi, database: Database.Database, folder: string): Promise<void> {
  const { plugins } = room.sdk;
  const own = path.dirname(path.resolve(database.name));
  let gone = false;
  let turnedOff = false;
  room.onDispose(() => {
    gone = true;
  });
  // The old one held messages back for work that the owner had stopped. Cloudroom sends them when it goes off.
  room.experimental_hooks?.on?.("message.dispatch", (ctx) =>
    turnedOff && !gone && !ctx.fromComposer && ctx.attempt !== "join-turn"
      ? { action: "wait", reason: "The team is moving to Executive Center. This message goes out in a moment." }
      : { action: "proceed" },
  );
  const copyFiles = (since: number) =>
    twice(() =>
      fsp.cp(folder, own, {
        recursive: true,
        filter: async (from) => {
          if (/^(?:data\.db.*|logs)$/.test(path.relative(folder, from))) return false;
          const file = await fsp.stat(from).catch(() => null);
          return file !== null && (file.isDirectory() || Math.max(file.mtimeMs, file.ctimeMs) >= since);
        },
      }),
    );
  try {
    room.log.info("Moving the board of Command Center here");
    const began = Date.now();
    const seen = new Set<string>();
    await twice(() => copyRoles(room, seen, [false, true]));
    await copyFiles(0);
    if (await isOldOneOn(room)) {
      turnedOff = true;
      await plugins.disable({ pluginId: OLD_ID });
      await copyFiles(began - 2_000);
    }
    await twice(() => copyRoles(room, seen, [false]));
    copyBoard(database, folder, room.pluginId);
    room.log.info(`The board of Command Center is here now, with ${seen.size} chats`);
  } catch (err) {
    // Stopped halfway, by a reload or with Cloudroom: the next start begins again.
    if (gone) return;
    room.log.error(`The board of Command Center could not be moved: ${String(err)}`);
    if (turnedOff) await plugins.enable({ pluginId: OLD_ID }).catch(() => undefined);
    turnedOff = false;
    await room.experimental_hooks?.recheck?.("message.dispatch")?.catch(() => undefined);
    room.status.needsConfiguration(
      "Your board of Command Center could not be moved here. Nothing is lost. Reload Executive Center to try again, or go on in Command Center.",
    );
    return;
  }
  // This start had no board yet. The next one has.
  await plugins.reload({ pluginId: room.pluginId }).catch((err: unknown) => {
    if (!gone) room.log.error(`Reload Executive Center once: ${String(err)}`);
  });
}

/** At every start of a board that came from Command Center: what an interrupted move left, and the old one stays off. */
export async function finishTakeOver(room: RoomPluginApi, database: Database.Database): Promise<void> {
  try {
    // Messages that the move held back: from here on this board says which of them have to wait.
    await room.experimental_hooks?.recheck?.("message.dispatch");
    await moveSafetyPoints(room, database);
    if (!(await isOldOneOn(room))) return;
    room.log.warn("Command Center was on beside Executive Center, and agents have no tools then. It is off again.");
    await room.sdk.plugins.disable({ pluginId: OLD_ID });
    await room.sdk.plugins.reload({ pluginId: room.pluginId });
  } catch (err) {
    room.log.warn(`The move from Command Center is not finished: ${String(err)}`);
  }
}
