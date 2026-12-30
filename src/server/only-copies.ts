import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { HEAVY_CACHE_DIRS } from "./heavy-cache-dirs";
import { runGit } from "./merge-train";

/** What a build or an emulator writes by itself. A folder with only this in it holds nothing of its own. */
const MADE_BY_TOOLS =
  /(^|\/)((dist|build|coverage)([-_.][^/]*)?|\.(cache|vite|parcel-cache|dart_tool|pytest_cache|expo|firebase|idea)|[^/]*\.(log|tsbuildinfo)|\.flutter-plugins[^/]*|GeneratedPluginRegistrant\.[^/]*|local\.properties|capacitor(-cordova-[a-z]+-plugins|\.(config|plugins)\.json)|\.DS_Store|Thumbs\.db)(\/|$)|(^|\/)android\/app\/src\/main\/(assets\/public|res\/xml\/config\.xml)(\/|$)|(^|\/)functions\/lib(\/|$)/;
const FILES_COMPARED = 3000;

const isMade = (name: string) => MADE_BY_TOOLS.test(name) || name.split("/").some((part) => HEAVY_CACHE_DIRS.has(part));

async function digest(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

async function isSameFile(a: string, b: string): Promise<boolean> {
  const [one, other] = await Promise.all([fs.promises.stat(a), fs.promises.stat(b).catch(() => null)]);
  if (!other?.isFile() || one.size !== other.size) return false;
  return (await digest(a)) === (await digest(b));
}

/**
 * A file in the folder that Git ignores and that the project does not have too, for example settings with keys
 * or a recording. Git reports such a folder as clean, but the file would be lost with it. Null when there is none.
 */
export async function findOnlyCopy(
  folder: string,
  project: string,
  copied: ReadonlySet<string> = new Set(),
): Promise<string | null> {
  const [tops, listed] = await Promise.all([
    runGit(project, ["rev-parse", "--show-toplevel"], 30_000),
    runGit(folder, ["status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=normal"], 60_000),
  ]);
  if (!tops.ok || !listed.ok) throw new Error("Git could not list the ignored files.");
  const top = tops.stdout.trim();
  const waiting = listed.stdout
    .split("\0")
    .filter((line) => line.startsWith("!! "))
    .map((line) => line.slice(3).replace(/\/$/, ""));
  for (let seen = 0; waiting.length > 0; seen += 1) {
    const name = waiting.pop()!;
    if (isMade(name)) continue;
    if (seen >= FILES_COMPARED) return name;
    const info = await fs.promises.lstat(path.join(folder, name)).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      for (const child of await fs.promises.readdir(path.join(folder, name))) waiting.push(`${name}/${child}`);
    } else if (copied.has(await fs.promises.realpath(path.join(folder, name)))) {
      continue;
    } else if (!(await isSameFile(path.join(folder, name), path.join(top, name)))) {
      return name;
    }
  }
  return null;
}
