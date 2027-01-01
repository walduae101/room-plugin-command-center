import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  CommandReceiptEntry,
  ExecutionReceipt,
  TaskItem,
} from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { readTreeId, repositoryOf } from "./git";
import { limitedStart } from "./machine-limit";
import { redactSensitiveText } from "./redaction";
import { evidenceThreadKey } from "./review-rounds";
import { runTaskChecks, type TaskCheckPlace } from "./run-task-checks";
import { planTaskChecks, type TaskCheck } from "./task-checks";
import { readTaskChanges } from "./task-diff";
import { projectSharesOneFolder } from "./task-start";

export const SAFE_VERIFY_BINARIES = new Set([
  "npm",
  "npm.cmd",
  "pnpm",
  "pnpm.cmd",
  "yarn",
  "yarn.cmd",
  "npx",
  "npx.cmd",
  "node",
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "python",
  "python3",
  "flutter",
  "dart",
  "cargo",
  "go",
  "dotnet",
  "gradle",
  "gradlew",
  "gradlew.bat",
  "mvn",
]);

const SHELL_META_RE = /[;&|`$<>()%!^\r\n"']/;
const WIN_CMD_SHIMS = new Set([
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "flutter",
  "dart",
  "tsc",
  "vitest",
  "jest",
]);
const ALLOWED_PYTHON_MODULES = new Set(["pytest", "unittest"]);
const ALLOWED_NPX_TOOLS = new Set(["tsc", "vitest", "jest", "eslint", "playwright", "tsx"]);
/** Node runs any code it is given, so it may only run test files that are named, inside the folder. */
const namesOnlyTests = (args: readonly string[]): boolean =>
  args[0] === "--test" && args.length > 1 && args.slice(1).every((a) => !a.startsWith("-") && !path.win32.isAbsolute(a) && !path.isAbsolute(a));
const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9:._-]+$/;
const ALLOWED_NODE_PM_SUBCMDS = new Set(["test", "run"]);
const ALLOWED_GO_SUBCMDS = new Set(["test", "vet", "build", "fmt"]);
const ALLOWED_CARGO_SUBCMDS = new Set(["test", "check", "clippy", "build"]);
const ALLOWED_DART_FLUTTER_SUBCMDS = new Set(["analyze", "test", "format", "build"]);
const ALLOWED_DOTNET_SUBCMDS = new Set(["test", "build", "format"]);
const ALLOWED_JVM_TASKS = new Set(["test", "check", "verify", "compile", "compiletestjava", "build", "lint"]);

function splitCommandTokens(raw: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        i += 1;
        cur += raw[i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Strictly validates and tokenizes a verification command against `SAFE_VERIFY_BINARIES`
 * with zero shell interpolation allowed.
 */
export function parseSafeVerifyCommand(
  raw: string,
  platform: NodeJS.Platform = process.platform,
  mostChars = 240,
): { bin: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > mostChars) return null;
  if (SHELL_META_RE.test(trimmed)) return null;
  const tokens = splitCommandTokens(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const rawBin = tokens[0]!;
  if (/[\\/:]/.test(rawBin) || rawBin.includes("..")) return null;
  const base = rawBin.toLowerCase();
  if (!SAFE_VERIFY_BINARIES.has(base)) return null;
  const args = tokens.slice(1);
  const sub = (args[0] ?? "").toLowerCase();
  const baseNoCmd = base.replace(/\.cmd$|\.bat$/, "");

  if (args.some((a) => a === ".." || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(a))) {
    return null;
  }
  if (
    args.some((a) =>
      /^(?:--init-script|--config|--rulesdir|--require|--loader|--import|--script-shell|--shell|-r)(?:=|$)/i.test(a),
    )
  ) {
    return null;
  }

  if (base === "python" || base === "python3") {
    if (args[0] !== "-m" || !args[1] || !ALLOWED_PYTHON_MODULES.has(args[1].toLowerCase())) {
      return null;
    }
  } else if (baseNoCmd === "npx") {
    if (args.some((a) => a === "-y" || a === "--yes" || a === "-p" || a === "--package" || a.startsWith("--package="))) {
      return null;
    }
    const toolIdx = args[0] === "--no-install" ? 1 : 0;
    const toolName = (args[toolIdx] ?? "").toLowerCase();
    if (!toolName || !ALLOWED_NPX_TOOLS.has(toolName)) {
      return null;
    }
    if (toolName === "tsx" && !namesOnlyTests(args.slice(toolIdx + 1))) return null;
  } else if (base === "node") {
    if (!namesOnlyTests(args)) return null;
  } else if (baseNoCmd === "npm" || baseNoCmd === "pnpm" || baseNoCmd === "yarn") {
    let idx = 0;
    if (args[idx] === "--prefix") {
      const prefixDir = args[idx + 1] ?? "";
      if (
        !prefixDir ||
        prefixDir.startsWith("-") ||
        path.isAbsolute(prefixDir) ||
        prefixDir.includes("..") ||
        /^[A-Za-z]:/.test(prefixDir)
      ) {
        return null;
      }
      idx += 2;
    } else if (args[idx]?.startsWith("--prefix=")) {
      const prefixDir = args[idx]!.slice("--prefix=".length);
      if (
        !prefixDir ||
        path.isAbsolute(prefixDir) ||
        prefixDir.includes("..") ||
        /^[A-Za-z]:/.test(prefixDir)
      ) {
        return null;
      }
      idx += 1;
    }
    const pmSub = (args[idx] ?? "").toLowerCase();
    const isVersionProbe = args.length === idx + 1 && pmSub === "--version";
    if (
      !isVersionProbe &&
      (!ALLOWED_NODE_PM_SUBCMDS.has(pmSub) ||
        args.some((a) => /^--script-shell(?:=|$)|^--shell(?:=|$)|^exec$|^dlx$/i.test(a)))
    ) {
      return null;
    }
    if (pmSub === "run") {
      const scriptName = args[idx + 1] ?? "";
      if (!scriptName || !SAFE_SCRIPT_NAME_RE.test(scriptName)) return null;
    }
  } else if (baseNoCmd === "go") {
    if (
      !ALLOWED_GO_SUBCMDS.has(sub) ||
      args.some((a) => /^-?-?(?:exec|toolexec)(?:=|$)/i.test(a))
    ) {
      return null;
    }
  } else if (baseNoCmd === "cargo") {
    if (!ALLOWED_CARGO_SUBCMDS.has(sub)) return null;
  } else if (baseNoCmd === "dart" || baseNoCmd === "flutter") {
    if (!ALLOWED_DART_FLUTTER_SUBCMDS.has(sub)) return null;
  } else if (baseNoCmd === "dotnet") {
    if (!ALLOWED_DOTNET_SUBCMDS.has(sub)) return null;
  } else if (baseNoCmd === "gradle" || baseNoCmd === "gradlew" || baseNoCmd === "mvn") {
    if (!sub || !ALLOWED_JVM_TASKS.has(sub)) return null;
  }

  let bin = base;
  if (platform === "win32" && WIN_CMD_SHIMS.has(base)) {
    bin = `${base}.cmd`;
  }
  return { bin, args };
}

const foundChecksKey = (projectId: string) => `found_verify_commands:${projectId}`;

/**
 * Gives a project without check commands the ones that are found in it. Nobody has confirmed that they
 * pass, so they stay marked as found until the owner chooses them.
 */
export function adoptFoundChecks(db: ExecutiveCenterDb, projectId: string): string[] {
  const project = db.getProject(projectId);
  if (!project || (project.verifyCommands ?? []).length > 0) return [];
  const found = detectProjectVerifyCommands(project.sourcePath);
  if (found.length > 0) setFoundChecks(db, projectId, found);
  return found;
}

/** For commands that a night or a plan found: they never count as chosen by the owner. */
export function setFoundChecks(db: ExecutiveCenterDb, projectId: string, found: string[]): void {
  db.updateProjectProfile({ projectId, verifyCommands: found });
  db.setMeta(foundChecksKey(projectId), "1");
}

/** The owner chose these commands himself, so from now on they decide about merges. */
export function chooseChecks(db: ExecutiveCenterDb, projectId: string, commands: string[]): void {
  db.updateProjectProfile({ projectId, verifyCommands: commands });
  db.setMeta(foundChecksKey(projectId), null);
}

/** The check commands that decide about a merge: only what the owner chose. */
export function listOwnChecks(db: ExecutiveCenterDb, projectId: string): string[] {
  return db.getMeta(foundChecksKey(projectId)) ? [] : (db.getProject(projectId)?.verifyCommands ?? []);
}

/**
 * Auto-detects up to 3 safe verification commands from common project manifests.
 */
export function detectProjectVerifyCommands(
  sourcePath: string | null | undefined,
): string[] {
  const root = sourcePath?.trim();
  if (!root || !fs.existsSync(root)) return [];
  const commands: string[] = [];

  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      if (typeof scripts.typecheck === "string" && scripts.typecheck.trim()) {
        commands.push("npm run typecheck");
      }
      if (
        typeof scripts.test === "string" &&
        scripts.test.trim() &&
        !/no test specified/i.test(scripts.test)
      ) {
        commands.push("npm test");
      } else if (typeof scripts.build === "string" && scripts.build.trim()) {
        commands.push("npm run build");
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  if (commands.length < 3 && fs.existsSync(path.join(root, "pubspec.yaml"))) {
    commands.push("dart analyze");
    if (commands.length < 3 && fs.existsSync(path.join(root, "test"))) {
      commands.push("flutter test");
    }
  }

  if (commands.length < 3 && fs.existsSync(path.join(root, "Cargo.toml"))) {
    commands.push("cargo test");
  }

  if (commands.length < 3 && fs.existsSync(path.join(root, "go.mod"))) {
    commands.push("go test ./...");
  }

  if (
    commands.length < 3 &&
    (fs.existsSync(path.join(root, "pyproject.toml")) ||
      fs.existsSync(path.join(root, "pytest.ini")))
  ) {
    commands.push("pytest");
  }

  // Monorepo 1-level subproject scan when root has < 2 verify commands
  if (commands.length < 2) {
    const candidateDirs = [
      "apps",
      "packages",
      "app",
      "web",
      "client",
      "frontend",
      "server",
      "backend",
      "api",
      "mobile",
    ];
    const skipNames = new Set(["node_modules", ".git", "dist", "build", "out", ".next"]);
    const relDirsToProbe: string[] = [];
    for (const d of candidateDirs) {
      const full = path.join(root, d);
      if (!fs.existsSync(full)) continue;
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat?.isDirectory()) continue;
      if (fs.existsSync(path.join(full, "package.json"))) {
        relDirsToProbe.push(d);
      } else if (d === "apps" || d === "packages") {
        try {
          for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
            if (!entry.isDirectory() || skipNames.has(entry.name)) continue;
            if (!/^[A-Za-z0-9._-]+$/.test(entry.name)) continue;
            if (fs.existsSync(path.join(full, entry.name, "package.json"))) {
              relDirsToProbe.push(`${d}/${entry.name}`);
            }
          }
        } catch {
          // Ignore unreadable folders.
        }
      }
    }

    for (const rel of relDirsToProbe) {
      if (commands.length >= 3) break;
      if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.includes("..")) continue;
      try {
        const pkg = JSON.parse(
          fs.readFileSync(path.join(root, rel, "package.json"), "utf8"),
        ) as { scripts?: Record<string, string> };
        const scripts = pkg.scripts ?? {};
        if (typeof scripts.typecheck === "string" && scripts.typecheck.trim()) {
          commands.push(`npm --prefix ${rel} run typecheck`);
        }
        if (
          commands.length < 3 &&
          typeof scripts.test === "string" &&
          scripts.test.trim() &&
          !/no test specified/i.test(scripts.test)
        ) {
          commands.push(`npm --prefix ${rel} test`);
        } else if (
          commands.length < 3 &&
          typeof scripts.build === "string" &&
          scripts.build.trim()
        ) {
          commands.push(`npm --prefix ${rel} run build`);
        }
      } catch {
        // Ignore malformed subproject package.json
      }
    }
  }

  return [...new Set(commands)].slice(0, 3);
}

/** Cloudroom rejects `threads.events.list` calls whose `limit` is above this page size. */
export const THREAD_EVENTS_PAGE_LIMIT = 100;
const RECEIPT_EVENT_PAGES = 3;
const RECEIPT_MAX_COMMANDS = 30;

/**
 * Extracts the commands and file edits of a worker thread directly from its Cloudroom event log,
 * newest first, in at most 3 pages of THREAD_EVENTS_PAGE_LIMIT events.
 */
export async function extractThreadExecutionReceipt(
  room: RoomPluginApi,
  threadId: string | null,
): Promise<{ commands: CommandReceiptEntry[]; changedFiles: string[] }> {
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return { commands: [], changedFiles: [] };
  }

  const commands: CommandReceiptEntry[] = [];
  const changedSet = new Set<string>();
  // Reasoning and messages fill most completed items, and one long output can exceed what the host
  // answers with, so ask for commands and edits only and leave their output out.
  let filterKinds = true;
  let beforeSeq: string | undefined;
  const readPage = () =>
    room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: String(THREAD_EVENTS_PAGE_LIMIT),
      types: ["item/completed"],
      ...(filterKinds
        ? {
            experimental_itemKinds: ["commandExecution", "fileChange", "toolCall"] as const,
            experimental_compact: true,
          }
        : {}),
      ...(beforeSeq ? { beforeSeq } : {}),
    });

  for (let page = 0; page < RECEIPT_EVENT_PAGES && commands.length < RECEIPT_MAX_COMMANDS; page += 1) {
    let res: unknown;
    let failure: { error: unknown } | null = null;
    try {
      res = await readPage();
    } catch (err) {
      failure = { error: err };
      if (filterKinds) {
        // Hosts without these two options get plain pages of completed items.
        filterKinds = false;
        try {
          res = await readPage();
          failure = null;
        } catch (fallbackErr) {
          failure = { error: fallbackErr };
        }
      }
    }
    if (failure) {
      room.log?.warn?.(
        `Execution receipt: cannot read events of thread ${threadId} (page ${page + 1}, ${commands.length} command(s) kept): ${redactSensitiveText(String(failure.error)).slice(0, 160)}`,
      );
      break;
    }
    const rows = Array.isArray(res) ? res : [];
    collectReceiptItems(rows, commands, changedSet);
    if (rows.length < THREAD_EVENTS_PAGE_LIMIT) break;
    const seq = (rows[rows.length - 1] as { seq?: unknown } | null)?.seq;
    if ((typeof seq !== "number" && typeof seq !== "string") || String(seq) === beforeSeq) break;
    beforeSeq = String(seq);
  }

  return {
    commands,
    changedFiles: [...changedSet].slice(0, 60),
  };
}

/** The command of an item. Claude's PowerShell tool reaches the log as a plain tool call. */
function readCommand(item: Record<string, unknown>): string | null {
  const command =
    item.type === "commandExecution"
      ? item.command
      : item.type === "toolCall" && /(?:^|:)powershell$/i.test(String(item.tool))
        ? (item.arguments as { command?: unknown } | null | undefined)?.command
        : null;
  return typeof command === "string" ? command : null;
}

function readExitCode(item: Record<string, unknown>): number | null {
  const code = item.exitCode ?? (item.result as { exitCode?: unknown } | null | undefined)?.exitCode;
  if (typeof code === "number" && Number.isFinite(code)) return Math.round(code);
  return item.status === "failed" ? 1 : item.status === "completed" ? 0 : null;
}

function collectReceiptItems(
  rows: readonly unknown[],
  commands: CommandReceiptEntry[],
  changedSet: Set<string>,
): void {
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    if (ev.type !== "item/completed") continue;
    const data =
      ev.data && typeof ev.data === "object"
        ? (ev.data as Record<string, unknown>)
        : ev;
    const item =
      data.item && typeof data.item === "object"
        ? (data.item as Record<string, unknown>)
        : null;
    if (!item) continue;

    const command = readCommand(item);
    if (command !== null) {
      if (commands.length < RECEIPT_MAX_COMMANDS) {
        commands.push({
          command: redactSensitiveText(command).slice(0, 400),
          exitCode: readExitCode(item),
          durationMs:
            typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
              ? Math.round(item.durationMs)
              : null,
          source: "thread",
        });
      }
    } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch && typeof ch === "object" && typeof (ch as { path?: unknown }).path === "string") {
          changedSet.add(String((ch as { path: string }).path).slice(0, 400));
        }
      }
    }
  }
}

export type HarnessRunResult = {
  /** The checks reached a verdict. False when none ran, one was stopped, or its tool is missing. */
  ran: boolean;
  passed: boolean;
  results: CommandReceiptEntry[];
  summary: string;
  failureOutput: string;
  /** The command that failed, so a caller can repeat just that one. */
  failedCommand?: string;
  /** What the failed command could not load because it is not installed here yet. */
  missingPackages?: string[];
  /** Set when `signal` ended the run, so there is no verdict and a later run is worth it. */
  stopped?: boolean;
  /** With `wholeOutput`: what the last command printed, without secrets. */
  output?: string;
};

/** Long enough for a whole test suite on a busy PC; a stuck check still ends here. */
const CHECK_TIMEOUT_MS = 10 * 60_000;
/** Test suites of many projects at the same time would starve the PC and time each other out. */
const MAX_CHECK_RUNS = 2;
type CheckRun = { informs: boolean; repository: string };
const runningChecks: CheckRun[] = [];
const waitingChecks: Array<{ run: CheckRun; start: () => void }> = [];

/**
 * At most one suite that only informs runs, so a check that decides something always finds a place soon.
 * The deciding checks of one project run one after the other, whichever worktree they run in: they share
 * its ports, caches and databases.
 */
function checkPlaceIsFree(run: CheckRun): boolean {
  return (
    runningChecks.length < MAX_CHECK_RUNS &&
    !runningChecks.some((r) => r.informs === run.informs && (run.informs || r.repository === run.repository))
  );
}

/** Waits for a free place. Resolves to false when `signal` ends the wait. */
function takeCheckPlace(run: CheckRun, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (checkPlaceIsFree(run)) {
    runningChecks.push(run);
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const entry = {
      run,
      start: () => {
        signal?.removeEventListener("abort", giveUp);
        runningChecks.push(run);
        resolve(true);
      },
    };
    const giveUp = () => {
      waitingChecks.splice(waitingChecks.indexOf(entry), 1);
      resolve(false);
    };
    signal?.addEventListener("abort", giveUp, { once: true });
    waitingChecks.push(entry);
  });
}

function leaveCheckPlace(run: CheckRun): void {
  runningChecks.splice(runningChecks.indexOf(run), 1);
  for (const informs of [false, true]) {
    const next = waitingChecks.findIndex((w) => w.run.informs === informs && checkPlaceIsFree(w.run));
    if (next >= 0) waitingChecks.splice(next, 1)[0]!.start();
  }
}

const CHECK_OUTPUT_TAIL = 64 * 1024;
/** How long the output of a check that has ended is still read. What it left running may keep it open for ever. */
const LAST_OUTPUT_MS = 2_000;
/**
 * POSIX shells exit with 127 when a tool is missing, cmd.exe with 9009 inside a longer line (`limitedStart`).
 * A single command of cmd.exe only says so, and tests print such words too.
 */
const MISSING_TOOL_EXITS: ReadonlyArray<number | null> = [127, 9009];
const MISSING_TOOL_RE = /^'[^'\r\n]+' is not recognized as an internal or external command/m;

/** What npm takes as a name. These names reach messages, and agents write the file that has them. */
const PACKAGE_NAME_RE = /^(?:@[\w.-]+\/)?[\w.-]{1,214}$/;

/**
 * Node checks need their packages. An isolated worktree often starts without any, and a project folder
 * lacks the ones that merged work has just added.
 */
function findMissingPackages(cwd: string, { bin, args }: { bin: string; args: string[] }): { names: string[]; all: boolean } {
  const nothing = { names: [], all: false };
  if (!/^(npm|pnpm|yarn|npx)(\.cmd)?$/.test(bin)) return nothing;
  const prefix = args[0] === "--prefix" ? args[1] : /^--prefix=(.+)/.exec(args[0] ?? "")?.[1];
  const root = path.resolve(cwd, prefix ?? "");
  let declared: string[];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      dependencies?: object;
      devDependencies?: object;
    };
    declared = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => PACKAGE_NAME_RE.test(name));
  } catch {
    return nothing;
  }
  const places: string[] = [];
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".pnp.cjs"))) return nothing;
    if (fs.existsSync(path.join(dir, "node_modules"))) places.push(path.join(dir, "node_modules"));
    if (dir === path.dirname(dir)) break;
  }
  return {
    names: declared.filter((name) => !places.some((place) => fs.existsSync(path.join(place, name)))),
    all: declared.length > 0 && places.length === 0,
  };
}

/** Whether a check says in its output that it could not load this package: always in quotes, at times with a path. */
function isMissingIn(output: string, name: string): boolean {
  return ["'", '"', "`"].some((quote) => output.includes(quote + name + quote) || output.includes(`${quote}${name}/`));
}

/** Stops a command and everything it started: cmd.exe runs npm, and npm runs the actual tests. */
export function stopProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    // Windows gives the number of a process that has ended to another program.
    if (child.exitCode !== null) return;
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function runCheckCommand(
  parsed: { bin: string; args: string[] },
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env?: Record<string, string>,
): Promise<{
  exitCode: number | null;
  output: string;
  cutOff: "timeout" | "stopped" | null;
  missingTool: boolean;
}> {
  return new Promise((resolve) => {
    const viaCmd = process.platform === "win32" && /\.(cmd|bat)$/.test(parsed.bin);
    // Flutter and Dart come as `.bat`, so cmd.exe looks for the ending itself.
    const bin = viaCmd ? parsed.bin.replace(/^(flutter|dart)\.cmd$/, "$1") : parsed.bin;
    // `parseSafeVerifyCommand` lets no sign through that cmd.exe would act on.
    const limited = limitedStart([bin, ...parsed.args]);
    const child = spawn(
      limited?.file ?? (viaCmd ? process.env.ComSpec || "cmd.exe" : parsed.bin),
      limited?.args ?? (viaCmd ? ["/d", "/s", "/c", bin, ...parsed.args] : parsed.args),
      {
        cwd,
        // A check leaves no `__pycache__` in the project.
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...env },
        windowsHide: true,
        windowsVerbatimArguments: limited !== null,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let cutOff: "timeout" | "stopped" | null = null;
    let settled = false;
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-CHECK_OUTPUT_TAIL);
    };
    const finish = (exitCode: number | null, missingTool: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, output: output.trim(), cutOff, missingTool });
    };
    const stop = (why: "timeout" | "stopped") => {
      cutOff ??= why;
      stopProcessTree(child);
      // A process that refuses to die must not hold the merge train.
      setTimeout(() => finish(null, false), 5_000).unref();
    };
    const onAbort = () => stop("stopped");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (err: NodeJS.ErrnoException) => {
      output = output || err.message;
      finish(1, err.code === "ENOENT");
    });
    const ended = (code: number | null) => {
      if (cutOff) finish(null, false);
      else finish(code ?? 1, MISSING_TOOL_EXITS.includes(code) || (code !== 0 && MISSING_TOOL_RE.test(output.slice(-1200))));
    };
    child.on("close", ended);
    child.on("exit", (code) => setTimeout(ended, LAST_OUTPUT_MS, code).unref());
  });
}

type CheckOptions = {
  timeoutMs?: number;
  /** Stops the running check and everything it started; the result is then "not verified". */
  signal?: AbortSignal;
  /** Nothing waits for this result, so checks that decide something go first. */
  informs?: boolean;
  /** Longer commands than the 240 signs that people and agents may write: a list of files that the server made. */
  mostCommandChars?: number;
  wholeOutput?: boolean;
  /** Variables for the check besides those of the plugin. */
  env?: Record<string, string>;
};

/**
 * Runs configured safe verification commands sequentially inside `cwd` without a shell. A check that
 * could not finish or could not start is reported as "not verified", never as a failed check.
 */
export async function runProjectVerificationHarness(
  cwd: string,
  commands: readonly string[],
  opts?: CheckOptions,
): Promise<HarnessRunResult> {
  const cleaned = commands.map((c) => c.trim()).filter(Boolean).slice(0, 6);
  if (cleaned.length === 0 || !cwd || !fs.existsSync(cwd)) {
    return {
      ran: false,
      passed: true,
      results: [],
      summary: "No verification harness commands configured.",
      failureOutput: "",
    };
  }
  const run = { informs: opts?.informs === true, repository: repositoryOf(cwd) };
  const hasPlace = await takeCheckPlace(run, opts?.signal);
  try {
    return await runChecksInOrder(cwd, cleaned, opts);
  } finally {
    if (hasPlace) leaveCheckPlace(run);
  }
}

async function runChecksInOrder(
  cwd: string,
  commands: readonly string[],
  opts?: CheckOptions,
): Promise<HarnessRunResult> {
  const timeoutMs = opts?.timeoutMs ?? CHECK_TIMEOUT_MS;
  const results: CommandReceiptEntry[] = [];
  let lastOutput = "";
  const notVerified = (command: string, why: string, durationMs: number): HarnessRunResult => {
    results.push({
      command: redactSensitiveText(command).slice(0, 400),
      exitCode: null,
      durationMs,
      source: "harness",
      outputTail: why,
    });
    return {
      ran: false,
      passed: false,
      results,
      summary: `Not verified (${redactSensitiveText(command).slice(0, 80)}): ${why}`,
      failureOutput: "",
    };
  };

  const stopped = (command: string, durationMs: number): HarnessRunResult => ({
    ...notVerified(command, "stopped before it finished: newer work had to be merged, or the plugin restarted.", durationMs),
    stopped: true,
  });

  for (const rawCmd of commands) {
    if (opts?.signal?.aborted) return stopped(rawCmd, 0);
    const parsed = parseSafeVerifyCommand(rawCmd, process.platform, opts?.mostCommandChars);
    if (!parsed) {
      results.push({
        command: rawCmd.slice(0, 400),
        exitCode: -1,
        durationMs: 0,
        source: "harness",
        outputTail: "Blocked unsafe verification command.",
      });
      return {
        ran: true,
        passed: false,
        results,
        summary: `Unsafe verification command blocked: ${rawCmd.slice(0, 120)}`,
        failureOutput: "Command rejected by safe binary allowlist / shell operator guard.",
        failedCommand: rawCmd,
      };
    }
    const packages = findMissingPackages(cwd, parsed);
    if (packages.all) return notVerified(rawCmd, "its packages are not installed in this checkout.", 0);

    const startedAt = Date.now();
    const outcome = await runCheckCommand(parsed, cwd, timeoutMs, opts?.signal, opts?.env);
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (outcome.cutOff === "stopped") return stopped(rawCmd, durationMs);
    if (outcome.cutOff === "timeout") {
      return notVerified(rawCmd, `stopped after ${Math.max(1, Math.round(timeoutMs / 60_000))} min without a result.`, durationMs);
    }
    if (outcome.missingTool) {
      return notVerified(rawCmd, "a tool it needs is not available here.", durationMs);
    }

    const safeOutput = redactSensitiveText(outcome.output);
    lastOutput = safeOutput;
    results.push({
      command: redactSensitiveText(rawCmd).slice(0, 400),
      exitCode: outcome.exitCode,
      durationMs,
      source: "harness",
      ...(safeOutput ? { outputTail: safeOutput.slice(-500) } : {}),
    });

    if (outcome.exitCode !== 0) {
      const missingPackages = packages.names.filter((name) => isMissingIn(outcome.output, name)).slice(0, 5);
      const missing = missingPackages.length > 0 ? ` Not installed here: ${missingPackages.join(", ")}.` : "";
      return {
        ran: true,
        passed: false,
        results,
        summary: `Verification failed (${redactSensitiveText(rawCmd).slice(0, 80)}, exit ${outcome.exitCode}).${missing}`,
        failureOutput: safeOutput.slice(-1800),
        failedCommand: rawCmd,
        ...(missing ? { missingPackages } : {}),
        ...(opts?.wholeOutput ? { output: safeOutput } : {}),
      };
    }
  }

  return {
    ran: true,
    passed: true,
    results,
    summary: `All ${results.length} deterministic check(s) passed.`,
    failureOutput: "",
    ...(opts?.wholeOutput ? { output: lastOutput } : {}),
  };
}

export function resolveReceiptThreadId(db: ExecutiveCenterDb, task: TaskItem): string | null {
  // Tournament scoring and winner review each target a specific candidate.
  if (task.tournamentState?.candidates.some((c) => c.threadId === task.activeThreadId)) {
    return task.activeThreadId;
  }
  return db.getMeta(evidenceThreadKey(task.id)) || task.activeThreadId;
}

/** Names what a check ran on. Two runs with the same name cannot tell anything different. */
export function checkedWith(files: string, commands: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([files, commands])).digest("hex");
}

/** True when the review of a task ran the same commands on exactly the files that `cwd` holds now. */
export async function passedInReview(
  db: ExecutiveCenterDb,
  taskId: string,
  cwd: string,
  commands: readonly string[],
): Promise<boolean> {
  const { checked } = db.getTaskReviewState(taskId);
  if (!checked || db.getTask(taskId)?.lastExecutionReceipt?.harnessPassed !== true) return false;
  const files = await readTreeId(cwd);
  return files !== null && checkedWith(files, commands) === checked;
}

/** Checks of reviews end with the plugin; the next start reviews the same work again. */
let reviewChecks = new AbortController();

export function stopReviewChecks(): void {
  reviewChecks.abort();
  reviewChecks = new AbortController();
}

/**
 * The folder with a task's work, or null when nobody knows it: the project's main folder holds other files,
 * so a check there says nothing about the task. Without Git worktrees the main folder is the right one.
 */
async function resolveTaskFolder(room: RoomPluginApi, db: ExecutiveCenterDb, task: TaskItem): Promise<string | null> {
  if (task.environmentId && typeof room.sdk?.environments?.get === "function") {
    try {
      const { path: folder } = await room.sdk.environments.get({ environmentId: task.environmentId });
      if (folder && fs.existsSync(folder)) return folder;
    } catch {
      // The folder is gone, or Cloudroom cannot say where it is.
    }
  }
  return projectSharesOneFolder(db, task.projectId) ? (db.getProject(task.projectId)?.sourcePath ?? null) : null;
}

/** What the server can check about a task where the owner chose no checks. It informs the reviewer and decides nothing. */
async function findTaskChecks(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  root: string,
  receipt: { commands: readonly CommandReceiptEntry[]; changedFiles: readonly string[] },
): Promise<TaskCheck[]> {
  // Without a worktree nothing names the change but what the agent says about it.
  const changes = await readTaskChanges(room, db, task).catch(() => null);
  const said = [...receipt.changedFiles, ...(task.handoffPackets ?? []).flatMap((p) => p.changedFiles)];
  const planned = planTaskChecks({
    root,
    changed: changes ? changes.files.filter((f) => f.changeKind !== "deleted").map((f) => f.path) : said,
    owned: task.ownedPaths ?? [],
    onlyIfRan: checkPlaceOf(db, task, root).isProjectFolder ? receipt.commands.map((c) => c.command) : null,
  });
  if (planned.length > 0) return planned;
  // Found in the whole project, by a plan or a night.
  return (db.getProject(task.projectId)?.verifyCommands ?? []).map((command) => ({ folder: "", command, kind: "tests", otherwise: [] }));
}

const isSameFolder = (a: string, b: string | null | undefined): boolean =>
  Boolean(b) && path.relative(path.resolve(a), path.resolve(b!)) === "";

type CheckPlace = TaskCheckPlace & {
  /** The task has no folder of its own, so a check would run among the files that the owner uses. */
  isProjectFolder: boolean;
};

const checkPlaceOf = (db: ExecutiveCenterDb, task: TaskItem, root: string): CheckPlace => {
  const home = db.getProject(task.projectId)?.sourcePath;
  const isProjectFolder = isSameFolder(root, home);
  const source = home && !isProjectFolder && repositoryOf(root) === repositoryOf(home) ? home : null;
  return { root, source, isProjectFolder, signal: reviewChecks.signal, run: runProjectVerificationHarness };
};

/** Where the work of a task is checked. Null when its folder is gone. */
export async function resolveCheckPlace(room: RoomPluginApi, db: ExecutiveCenterDb, task: TaskItem): Promise<CheckPlace | null> {
  const root = await resolveTaskFolder(room, db, task);
  return root === null ? null : checkPlaceOf(db, task, root);
}

/**
 * Combines real worker thread execution events with optional deterministic verification
 * harness checks and persists the receipt onto the task. The checks run once per submission: a review
 * that is repeated on the same files takes the stored result, unless `fresh` asks for a new run.
 */
export async function buildTaskExecutionReceipt(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  task: TaskItem,
  opts?: { runHarness?: boolean; evidenceThreadId?: string | null; fresh?: boolean },
): Promise<ExecutionReceipt> {
  const { key } = db.getSubmission(task.id);
  // Bind the submission before awaiting the SDK. Later checks can run in another step or process.
  if (opts?.evidenceThreadId) {
    db.setMeta(evidenceThreadKey(task.id), opts.evidenceThreadId);
  }
  const threadId = opts?.evidenceThreadId || resolveReceiptThreadId(db, task);
  const extracted = await extractThreadExecutionReceipt(room, threadId);
  const previous = db.getTask(task.id)?.lastExecutionReceipt ?? task.lastExecutionReceipt ?? null;
  const prevThreadCommands = previous?.commands.filter((c) => c.source === "thread") ?? [];
  // An empty thread never erases thread commands captured earlier for this task.
  const threadReceipt =
    extracted.commands.length === 0 && extracted.changedFiles.length === 0 && previous
      ? { commands: prevThreadCommands, changedFiles: previous.changedFiles }
      : extracted;

  let harnessPassed: boolean | null = null;
  let harnessSummary = "No configured verification harness commands.";
  let harnessCommands: CommandReceiptEntry[] = [];
  let checked: string | null = null;

  const configured = listOwnChecks(db, task.projectId);
  if (opts?.runHarness === false) {
    // Whatever an earlier check found says nothing about work that was handed in just now.
    if (configured.length > 0) harnessSummary = "The project's checks have not run on this work yet.";
  } else {
    const cwd = await resolveTaskFolder(room, db, task);
    const found = configured.length === 0 && cwd ? await findTaskChecks(room, db, task, cwd, threadReceipt) : [];
    if (cwd === null) {
      if (configured.length > 0) {
        harnessSummary = "Not verified: the folder with the work of this task was not found, so its checks did not run.";
      }
    } else if (configured.length > 0 || found.length > 0) {
      const commands = configured.length > 0 ? configured : found.map((check) => `${check.folder}> ${check.command}`);
      // Without Git nothing names the files themselves, so the submission and its folder stand for them.
      checked = checkedWith((await readTreeId(cwd)) ?? `${key} ${cwd}`, commands);
      const stored = db.getTask(task.id)?.lastExecutionReceipt;
      if (stored && !opts?.fresh && db.getTaskReviewState(task.id).checked === checked) {
        harnessCommands = stored.commands.filter((c) => c.source === "harness");
        harnessPassed = stored.harnessPassed;
        harnessSummary = stored.harnessSummary;
      } else if (found.length > 0) {
        const passedBefore = threadReceipt.commands.filter((c) => c.exitCode === 0).map((c) => c.command);
        const run = await runTaskChecks(db, found, { ...checkPlaceOf(db, task, cwd), passedBefore });
        harnessCommands = run.results;
        harnessPassed = run.passed;
        harnessSummary = run.summary;
        if (run.stopped) checked = null;
      } else {
        const run = await runProjectVerificationHarness(cwd, configured, { signal: reviewChecks.signal });
        harnessCommands = run.results;
        if (run.ran) harnessPassed = run.passed;
        harnessSummary = run.summary;
        if (run.stopped) checked = null;
      }
    }
  }

  const receipt: ExecutionReceipt = {
    capturedAt: Date.now(),
    commands: [...harnessCommands, ...threadReceipt.commands].slice(0, 40),
    changedFiles: threadReceipt.changedFiles.slice(0, 60),
    harnessPassed,
    harnessSummary: harnessSummary.slice(0, 600),
  };

  try {
    // Checks can take many minutes. Work that was handed in meanwhile keeps its own receipt.
    if (db.getSubmission(task.id).key === key) {
      db.updateTask(task.id, { lastExecutionReceipt: receipt }, "owner");
      db.updateTaskReviewState(task.id, { checked });
    }
  } catch {
    // Task may have been deleted concurrently.
  }

  return receipt;
}
