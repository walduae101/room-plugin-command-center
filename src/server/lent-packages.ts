import fs from "node:fs";
import path from "node:path";
import { repositoryOf } from "./git";
import { redactSensitiveText } from "./redaction";

/**
 * A worktree starts without the packages of its project, so no check could run in it. For the minutes of a check it
 * borrows them from the project's own folder: a folder of links stands beside the worktree, where Node looks last.
 * Inside the worktree Git could take them into a commit, and an agent that installs something would write through the
 * link into the project.
 */

type Meta = { getMeta(key: string): string | null; setMeta(key: string, value: string | null): void };

const LENT_KEY = "lent_packages";
/** Without it a folder of this name belongs to somebody else. */
const MARK = ".lent-by-executive-center";

const readLent = (db: Meta): string[] => {
  try {
    const folders: unknown = JSON.parse(db.getMeta(LENT_KEY) ?? "[]");
    return Array.isArray(folders) ? folders.map(String) : [];
  } catch {
    return [];
  }
};

const writeLent = (db: Meta, folders: readonly string[]): void =>
  db.setMeta(LENT_KEY, folders.length > 0 ? JSON.stringify(folders) : null);

const entriesOf = (folder: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Empties a folder without ever following a link: what a link points to belongs to the project. */
function empty(folder: string, except?: string): void {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    if (entry.name === except) continue;
    const place = path.join(folder, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      empty(place);
      fs.rmdirSync(place);
    } else fs.unlinkSync(place);
  }
}

/** The mark goes last, so a folder that could not be removed is still known as ours. */
function takeAway(folder: string): void {
  if (path.basename(folder) !== "node_modules" || !fs.existsSync(path.join(folder, MARK))) return;
  // Vite and others leave a cache of their own beside the links.
  empty(folder, MARK);
  fs.unlinkSync(path.join(folder, MARK));
  fs.rmdirSync(folder);
}

/** Folders that a check uses now. */
const inUse = new Set<string>();

/** After a crash: links that a check could not take away itself. */
export function takeBackLentPackages(db: Meta, warn: (text: string) => void): void {
  const left = readLent(db).filter((folder) => {
    try {
      takeAway(folder);
      return false;
    } catch (err) {
      warn(`Packages lent to a check are still linked: ${redactSensitiveText(String(err)).slice(0, 160)}`);
      return true;
    }
  });
  writeLent(db, left);
}

/** Folders of the worktree that have a manifest for Node: itself, and those one or two levels down. */
function manifestFolders(root: string): string[] {
  const folders = (dir: string) =>
    entriesOf(path.join(root, dir))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
      .map((entry) => path.join(dir, entry.name));
  const first = folders("");
  return ["", ...first, ...first.flatMap(folders)].filter((dir) => fs.existsSync(path.join(root, dir, "package.json")));
}

/** Every package in a `node_modules`, with the folder it stands in. */
function packagesIn(folder: string): Array<[string, string]> {
  return entriesOf(folder).flatMap((entry): Array<[string, string]> => {
    if (entry.name.startsWith(".") && entry.name !== ".bin") return [];
    if (!entry.name.startsWith("@")) return [[entry.name, path.join(folder, entry.name)]];
    return entriesOf(path.join(folder, entry.name)).map((inner) => [`${entry.name}/${inner.name}`, path.join(folder, entry.name, inner.name)]);
  });
}

const isInside = (folder: string, parent: string): boolean => {
  const rel = path.relative(parent, folder);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Vite and Vitest keep a cache in a `node_modules` that they make for it, so a folder of this name may hold no package. */
const hasPackages = (folder: string): boolean =>
  entriesOf(path.join(folder, "node_modules")).some((entry) => !/^\.(?:vite|vitest|cache)/.test(entry.name));

function dropCacheFolder(folder: string): void {
  const made = path.join(folder, "node_modules");
  if (hasPackages(folder) || !fs.existsSync(made)) return;
  empty(made);
  fs.rmdirSync(made);
}

/**
 * Lends the worktree `root` the packages that `source`, the project's own folder, has and it lacks. Those of `folder`,
 * where the check runs, come first. Returns what takes them back, or null when nothing is missing.
 */
export function lendPackages(db: Meta, { root, folder, source }: { root: string; folder: string; source: string }): (() => void) | null {
  const beside = path.dirname(path.resolve(root));
  const lent = path.join(beside, "node_modules");
  // Only a worktree of the same project, and never a folder beside the project itself.
  if (repositoryOf(root) !== repositoryOf(source) || isInside(source, beside) || inUse.has(lent)) return null;
  try {
    // What an earlier check could not take away.
    takeAway(lent);
  } catch {
    return null;
  }
  if (fs.existsSync(lent)) return null;
  const here = path.relative(root, folder);
  const lacking = manifestFolders(root)
    .filter((dir) => !hasPackages(path.join(root, dir)) && hasPackages(path.join(source, dir)))
    .sort((a, b) => Number(b === here) - Number(a === here) || a.length - b.length);
  if (lacking.length === 0) return null;

  const packages = new Map<string, string>();
  for (const dir of lacking) {
    for (const [name, place] of packagesIn(path.join(source, dir, "node_modules"))) if (!packages.has(name)) packages.set(name, place);
  }
  writeLent(db, [...readLent(db).filter((other) => other !== lent), lent]);
  inUse.add(lent);
  const giveBack = () => {
    inUse.delete(lent);
    try {
      takeAway(lent);
      for (const dir of lacking) dropCacheFolder(path.join(root, dir));
      writeLent(db, readLent(db).filter((other) => other !== lent));
    } catch {
      // A program still holds a file in it, or the plugin has ended. The next check or start removes it.
    }
  };
  try {
    fs.mkdirSync(lent);
    fs.writeFileSync(path.join(lent, MARK), "");
    for (const [name, place] of packages) {
      const link = path.join(lent, name);
      if (name.includes("/")) fs.mkdirSync(path.dirname(link), { recursive: true });
      // A file in there is no package, and only folders can be linked without special rights.
      if (fs.statSync(place).isDirectory()) fs.symlinkSync(fs.realpathSync(place), link, "junction");
    }
  } catch {
    giveBack();
    return null;
  }
  return giveBack;
}

/** The list of packages, and the graph beside it that newer versions of Flutter read too. */
const DART_PACKAGES = path.join(".dart_tool", "package_config.json");
const DART_LISTS = [DART_PACKAGES, path.join(".dart_tool", "package_graph.json")];

const sameText = (a: string, b: string): boolean => {
  try {
    return fs.readFileSync(a, "utf8") === fs.readFileSync(b, "utf8");
  } catch {
    return false;
  }
};

/** Whether an app in Dart or Flutter knows where its packages are. */
export const hasDartPackages = (folder: string): boolean => fs.existsSync(path.join(folder, DART_PACKAGES));

/** The same for Dart: its lists name places that all folders share, so copies of them are enough. */
export function lendDartPackages({ root, folder, source }: { root: string; folder: string; source: string }): (() => void) | null {
  const home = path.join(source, path.relative(root, folder));
  if (hasDartPackages(folder) || !hasDartPackages(home)) return null;
  if (!["pubspec.yaml", "pubspec.lock"].every((name) => sameText(path.join(folder, name), path.join(home, name)))) return null;
  const lent = DART_LISTS.filter((list) => fs.existsSync(path.join(home, list)) && !fs.existsSync(path.join(folder, list)));
  const giveBack = () => {
    for (const list of lent) fs.rmSync(path.join(folder, list), { force: true });
  };
  try {
    fs.mkdirSync(path.join(folder, ".dart_tool"), { recursive: true });
    for (const list of lent) fs.copyFileSync(path.join(home, list), path.join(folder, list));
  } catch {
    giveBack();
    return null;
  }
  return giveBack;
}
