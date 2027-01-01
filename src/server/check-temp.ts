import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExecutiveCenterDb } from "./db";

/**
 * A folder for what the checks of one task put into the system's temporary folder. A test that is stopped halfway
 * cannot clean up after itself: one in a real project leaves 1 GB behind each time.
 */

const PREFIX = "executive-center-check-";
/** In the data, so that the next start finds what a crash left behind. */
const LEFT_KEY = "check_temp";

const tempRoot = () => fs.realpathSync.native(os.tmpdir());
const remove = (folder: string) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
const remember = (db: ExecutiveCenterDb, folders: readonly string[]) => db.setMeta(LEFT_KEY, folders.length > 0 ? JSON.stringify(folders) : "");

function listLeft(db: ExecutiveCenterDb): string[] {
  try {
    const folders: unknown = JSON.parse(db.getMeta(LEFT_KEY) || "[]");
    return Array.isArray(folders) ? folders.map(String) : [];
  } catch {
    return [];
  }
}

/** Runs `work` with the variables that point programs to such a folder, and removes the folder afterwards. */
export async function withOwnTemp<T>(db: ExecutiveCenterDb, work: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const folder = fs.mkdtempSync(path.join(tempRoot(), PREFIX));
  remember(db, [...listLeft(db), folder]);
  try {
    return await work({ TEMP: folder, TMP: folder, TMPDIR: folder });
  } finally {
    // What a program still holds goes at the next start.
    const gone = await remove(folder).then(() => true, () => false);
    if (gone) remember(db, listLeft(db).filter((left) => left !== folder));
  }
}

/** At the start of the plugin. Removes nothing but folders of ours, whatever stands in the data. */
export async function removeLeftTemp(db: ExecutiveCenterDb): Promise<void> {
  const left = listLeft(db);
  if (left.length === 0) return;
  remember(db, []);
  for (const folder of left) {
    if (path.basename(folder).startsWith(PREFIX) && path.dirname(folder) === tempRoot()) await remove(folder).catch(() => undefined);
  }
}
