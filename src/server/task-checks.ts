import fs from "node:fs";
import path from "node:path";

/**
 * Finds the checks that belong to one task when its project has none that the owner chose: the tests it wrote or
 * touched, and the types of the code it changed. Each runs in the folder of its own manifest, because the folder of a
 * project often holds several apps. What is found here only informs the reviewer.
 */

export type TaskCheck = {
  /** Where it runs, relative to the folder of the task. Empty for that folder itself. */
  folder: string;
  command: string;
  kind: "types" | "tests";
  /** To ask when `command` says that it knows none of these tests: another configuration of the same runner. */
  otherwise: string[];
};

/** Tools make these folders, or they hold copies of older files. */
const NOT_ITS_OWN =
  /(?:^|\/)(?:node_modules|\.git|dist|build|out|coverage|vendor|Pods|\.dart_tool|\.gradle|Library|Temp|rollback|test-sources|e2e)(?:\/|$)|(?:^|\/)integration_test\/.*\.dart$/;
const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|[_-]test\.(?:[cm]?js|ts|dart|py))$|(?:^|\/)test_[^/]+\.py$/;
const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
const TYPED_FILE = /\.[cm]?tsx?$/;
/** It needs a device, a browser or a local service that nobody has started for it. */
const NEEDS_MORE =
  /rules-unit-testing|process\.env\.\w*EMULATOR_HOST|@playwright\/test|\bpuppeteer\b|\bwebdriver|\bappium\b|package:integration_test|flutter_driver/;
/** No sign that a command line would act on. */
const PLAIN_PATH = /^[\w@+=,./[\]-]+$/;

const MOST_TESTS = 24;
const MOST_FILES_LOOKED_AT = 3_000;
/** A command line of Windows ends at 8191 signs. */
export const MOST_COMMAND_CHARS = 2_000;

type Manifest = { folder: string; scripts: Record<string, string>; declares: (name: string) => boolean };

const slashed = (file: string): string => file.replace(/\\/g, "/");
const at = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readText(file: string, most = 200_000): string {
  try {
    return fs.readFileSync(file, "utf8").slice(0, most);
  } catch {
    return "";
  }
}

/** A path as it stands in the folder of the task, or null when it lies outside of it. */
function insideOf(root: string, file: string): string | null {
  const rel = slashed(path.relative(root, path.resolve(root, file)));
  return rel === "" || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel) ? null : rel;
}

/** The folders above a file, the nearest first, down to the folder of the task. */
function foldersAbove(file: string): string[] {
  const parts = file.split("/").slice(0, -1);
  return Array.from({ length: parts.length + 1 }, (_, i) => parts.slice(0, parts.length - i).join("/"));
}

function readManifest(root: string, folder: string): Manifest | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, folder, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    return { folder, scripts: pkg.scripts ?? {}, declares: (name) => name in declared };
  } catch {
    return null;
  }
}

function manifestsAbove(root: string, file: string): Manifest[] {
  return foldersAbove(file).flatMap((folder) => readManifest(root, folder) ?? []);
}

/** The test files in a folder that the task owns. */
function testsIn(root: string, folder: string): string[] {
  const found: string[] = [];
  const open = [folder];
  let looked = 0;
  while (open.length > 0 && looked < MOST_FILES_LOOKED_AT) {
    const here = open.shift()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(root, here), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      looked += 1;
      const rel = at(here, entry.name);
      if (NOT_ITS_OWN.test(`${rel}/`)) continue;
      if (entry.isDirectory()) open.push(rel);
      else if (entry.isFile() && TEST_FILE.test(rel)) found.push(rel);
    }
  }
  return found;
}

/** Where the test of a source file usually stands. */
function testsBeside(root: string, file: string): string[] {
  const { dir, name, ext } = path.posix.parse(file);
  if (ext === ".dart") {
    const mirrored = file.replace(/(^|\/)lib\//, "$1test/");
    return mirrored === file ? [] : [mirrored.replace(/\.dart$/, "_test.dart")].filter((rel) => isFile(path.join(root, rel)));
  }
  if (!SCRIPT_FILE.test(file)) return [];
  const names = [ext, ext.endsWith("x") ? ext.slice(0, -1) : `${ext}x`].flatMap((e) => [`${name}.test${e}`, `${name}.spec${e}`]);
  return names.flatMap((n) => [at(dir, n), at(dir, `__tests__/${n}`)]).filter((rel) => isFile(path.join(root, rel)));
}

export type TaskFiles = {
  /** The folder of the task. */
  root: string;
  /** What it changed, with any kind of path. */
  changed: readonly string[];
  /** Files and folders that belong to it. */
  owned: readonly string[];
  /**
   * The commands that its agent ran, for a folder that is the project itself. A test could change something there, so
   * only those are repeated that already ran in it.
   */
  onlyIfRan: readonly string[] | null;
};

const FOR_NODE = /["']node:test["']/;

/** Joins files to as few commands as fit on a command line. */
function commandsFor(start: string, files: readonly string[]): string[] {
  const commands: string[] = [];
  for (const file of files) {
    const last = commands.at(-1);
    if (last && last.length + file.length < MOST_COMMAND_CHARS) commands[commands.length - 1] = `${last} ${file}`;
    else commands.push(`${start} ${file}`);
  }
  return commands;
}

function planTests(root: string, tests: readonly string[]): TaskCheck[] {
  const groups = new Map<string, { folder: string; start: string; files: string[]; scripts: string[] }>();
  const add = (folder: string, start: string, file: string, scripts: string[] = []) => {
    const key = `${folder}\n${start}`;
    const group = groups.get(key) ?? { folder, start, files: [], scripts };
    group.files.push(folder ? file.slice(folder.length + 1) : file);
    groups.set(key, group);
  };
  for (const file of tests) {
    const text = readText(path.join(root, file));
    if (NEEDS_MORE.test(text)) continue;
    if (file.endsWith(".dart")) {
      const folder = foldersAbove(file).find((dir) => isFile(path.join(root, dir, "pubspec.yaml")));
      if (folder === undefined) continue;
      const isFlutter = /^\s*sdk:\s*flutter\s*$/m.test(readText(path.join(root, folder, "pubspec.yaml")));
      add(folder, isFlutter ? "flutter test --no-pub" : "dart test", file);
    } else if (file.endsWith(".py")) {
      const name = path.posix.basename(file, ".py");
      if (/^\s*(?:import|from)\s+pytest\b/m.test(text)) add(path.posix.dirname(file).replace(/^\.$/, ""), "python -m pytest", file);
      else if (/\bunittest\b/.test(text) && /^\w+$/.test(name)) add(path.posix.dirname(file).replace(/^\.$/, ""), "python -m unittest", file);
    } else {
      const manifests = manifestsAbove(root, file);
      if (FOR_NODE.test(text)) {
        const withTsx = manifests.find((m) => m.declares("tsx"));
        if (!TYPED_FILE.test(file)) add(manifests[0]?.folder ?? "", "node --test", file);
        else if (withTsx) add(withTsx.folder, "npx --no-install tsx --test", file);
        continue;
      }
      const tool = ["vitest", "jest"].find((name) => manifests.some((m) => m.declares(name)));
      const home = manifests.find((m) => tool && m.declares(tool));
      if (home && tool) {
        const configured = Object.entries(home.scripts)
          .filter(([name, body]) => /^[\w:.-]+$/.test(name) && !/rules|emulator|e2e|integration|live|device|smoke/i.test(name) && new RegExp(`^${tool} (?:run )?--config \\S+$`).test(body.trim()))
          .map(([name]) => name);
        add(home.folder, tool === "vitest" ? "npx --no-install vitest run" : "npx --no-install jest", file, configured);
      }
    }
  }
  return [...groups.values()].flatMap(({ folder, start, files, scripts }) =>
    commandsFor(start, files).map((command) => ({
      folder,
      command,
      kind: "tests" as const,
      otherwise: scripts.map((name) => command.replace(start, `npm run ${name} --`)),
    })),
  );
}

/** The type check of each app whose typed code changed. It changes no file. */
function planTypes(root: string, changed: readonly string[]): TaskCheck[] {
  const checks = new Map<string, TaskCheck>();
  for (const file of changed) {
    if (!TYPED_FILE.test(file)) continue;
    const home = manifestsAbove(root, file).find((m) => isFile(path.join(root, m.folder, "tsconfig.json")));
    if (!home || checks.has(home.folder)) continue;
    const named = home.scripts.typecheck?.trim() ? "typecheck" : Object.keys(home.scripts).find((name) => /^tsc --noEmit$/.test(home.scripts[name]!.trim()));
    const command = named && /^[\w:.-]+$/.test(named) ? `npm run ${named}` : home.declares("typescript") ? "npx --no-install tsc --noEmit" : null;
    if (command) checks.set(home.folder, { folder: home.folder, command, kind: "types", otherwise: [] });
  }
  const dart = new Map<string, string[]>();
  for (const file of changed) {
    if (!file.endsWith(".dart")) continue;
    const folder = foldersAbove(file).find((dir) => isFile(path.join(root, dir, "pubspec.yaml")));
    if (folder !== undefined) dart.set(folder, [...(dart.get(folder) ?? []), folder ? file.slice(folder.length + 1) : file]);
  }
  return [
    ...checks.values(),
    // Only what is wrong for sure ends it with a failure, not hints.
    ...[...dart].flatMap(([folder, files]) =>
      commandsFor("dart analyze --no-fatal-warnings", files.slice(0, 40)).map((command) => ({ folder, command, kind: "types" as const, otherwise: [] })),
    ),
  ];
}

/** One of the commands names this test together with its folder: tests of two folders often have the same name. */
export function hasRun(commands: readonly string[], test: string): boolean {
  const name = path.posix.basename(test).replace(/\.py$/, "");
  const folder = path.posix.dirname(test);
  const place = folder === "." ? "" : folder.split("/").slice(-2).join("/");
  return commands.some((command) => command.includes(name) && command.replace(/[\\/]+/g, "/").includes(place));
}

/** What the server can check about this task by itself, the quick checks first. Empty when nothing belongs to it. */
export function planTaskChecks({ root, changed, owned, onlyIfRan }: TaskFiles): TaskCheck[] {
  if (!root || !fs.existsSync(root)) return [];
  const usable = (rel: string | null): rel is string => rel !== null && PLAIN_PATH.test(rel) && !rel.startsWith("-") && !NOT_ITS_OWN.test(rel);
  const touched = [...new Set(changed.map((file) => insideOf(root, file)))].filter(usable).filter((rel) => isFile(path.join(root, rel)));
  const own = [...new Set(owned.map((file) => insideOf(root, file.replace(/[\\/]?\*+.*$/, ""))))].filter(usable);
  const tests = [
    ...touched.filter((rel) => TEST_FILE.test(rel)),
    ...touched.filter((rel) => !TEST_FILE.test(rel)).flatMap((rel) => testsBeside(root, rel)),
    ...own.flatMap((rel) => (isFile(path.join(root, rel)) ? (TEST_FILE.test(rel) ? [rel] : testsBeside(root, rel)) : testsIn(root, rel))),
  ].filter(usable);
  const repeatable = [...new Set(tests)].filter((rel) => onlyIfRan === null || hasRun(onlyIfRan, rel));
  return [...planTypes(root, touched), ...planTests(root, repeatable.slice(0, MOST_TESTS))];
}

/** The check ran, but none of the files it was given is a test for it. */
export function foundNoTests(output: string): boolean {
  return /No test files found|No tests found|No tests ran|NO TESTS RAN|No tests match/.test(output);
}

/** The errors of a type check without their place in the file, which moves with every change above it. */
function typeErrors(output: string): Map<string, string> {
  const lines = output.split(/\r?\n/).filter((line) => /\berror\b/i.test(line) && /TS\d+|\.dart\b/.test(line));
  return new Map(lines.map((line) => [line.replace(/\(\d+,\d+\)|:\d+:\d+/g, "").trim(), line.trim()]));
}

/** The errors of a type check that the project does not have without this task. Null when the outputs cannot be compared. */
export function newTypeErrors(output: string, before: string): string[] | null {
  const known = typeErrors(before);
  const now = typeErrors(output);
  return now.size === 0 || known.size === 0 ? null : [...now].filter(([error]) => !known.has(error)).map(([, line]) => line);
}

/** The part of a long output that says what went wrong, at most `most` signs. */
export function tellingPart(output: string, most: number): string {
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(/\u001b\[[\d;]*m/g, "").split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const says = /\bFAIL(?:ED)?\b|\bERROR\b|\b\w*(?:Error|Exception)\b|\berror\b|✗|×|\bnot ok\b|\[E\]|Expected|Actual|Received|expected\b|Cannot find|ECONN|ENOENT/;
  const telling = lines.flatMap((line, i) => (says.test(line) ? [i] : []));
  const first = telling.length > 0 ? telling : lines.map((_, i) => i).slice(-12);
  const short = (i: number): string => lines[i]!.trim().slice(0, 240);
  const chosen = new Map<string, number>();
  let left = most;
  const take = (i: number): boolean => {
    const line = short(i);
    if (chosen.has(line)) return true;
    if (line.length + 1 > left) return false;
    left -= line.length + 1;
    chosen.set(line, i);
    return true;
  };
  // What a test printed before it failed often names the reason: a file, a port or a program that is not there.
  if (first.every(take)) for (const i of telling) for (const near of [i - 1, i - 2, i - 3]) if (near >= 0 && short(near).length >= 8) take(near);
  if (chosen.size === 0) return first.map(short).join("\n").slice(0, most);
  return [...chosen].sort(([, a], [, b]) => a - b).map(([line]) => line).join("\n");
}
