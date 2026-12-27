import { execFile, type ExecFileException } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  CommandReceiptEntry,
  ExecutionReceipt,
  TaskItem,
} from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";

export const SAFE_VERIFY_BINARIES = new Set([
  "npm",
  "npm.cmd",
  "pnpm",
  "pnpm.cmd",
  "yarn",
  "yarn.cmd",
  "npx",
  "npx.cmd",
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
const ALLOWED_NPX_TOOLS = new Set(["tsc", "vitest", "jest", "eslint", "playwright"]);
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
): { bin: string; args: string[] } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) return null;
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

/**
 * Extracts factual `commandExecution` and `fileChange` items directly from a worker thread's
 * Cloudroom event log.
 */
export async function extractThreadExecutionReceipt(
  room: RoomPluginApi,
  threadId: string | null,
): Promise<{ commands: CommandReceiptEntry[]; changedFiles: string[] }> {
  if (!threadId || typeof room.sdk?.threads?.events?.list !== "function") {
    return { commands: [], changedFiles: [] };
  }

  let rows: unknown[] = [];
  try {
    const res = await room.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: "250",
      types: ["item/completed"],
    });
    rows = Array.isArray(res) ? res : [];
  } catch {
    try {
      const fallback = await room.sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: "200",
      });
      rows = Array.isArray(fallback) ? fallback : [];
    } catch {
      return { commands: [], changedFiles: [] };
    }
  }

  const commands: CommandReceiptEntry[] = [];
  const changedSet = new Set<string>();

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

    if (item.type === "commandExecution" && typeof item.command === "string") {
      if (commands.length < 30) {
        const exitCode =
          typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
            ? Math.round(item.exitCode)
            : item.status === "failed"
              ? 1
              : item.status === "completed"
                ? 0
                : null;
        const output =
          typeof item.aggregatedOutput === "string"
            ? item.aggregatedOutput.trim().slice(-400)
            : undefined;
        commands.push({
          command: redactSensitiveText(item.command).slice(0, 400),
          exitCode,
          durationMs:
            typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
              ? Math.round(item.durationMs)
              : null,
          source: "thread",
          ...(output ? { outputTail: redactSensitiveText(output).slice(-400) } : {}),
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

  return {
    commands,
    changedFiles: [...changedSet].slice(0, 60),
  };
}

export type HarnessRunResult = {
  ran: boolean;
  passed: boolean;
  results: CommandReceiptEntry[];
  summary: string;
  failureOutput: string;
};

/**
 * Runs configured safe verification commands sequentially inside `cwd` without a shell.
 */
export async function runProjectVerificationHarness(
  cwd: string,
  commands: readonly string[],
  opts?: { timeoutMs?: number },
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

  const timeoutMs = opts?.timeoutMs ?? 90_000;
  const results: CommandReceiptEntry[] = [];

  for (const rawCmd of cleaned) {
    const parsed = parseSafeVerifyCommand(rawCmd);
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
      };
    }

    const startedAt = Date.now();
    const outcome = await new Promise<{
      exitCode: number;
      output: string;
    }>((resolve) => {
      const cb = (
        err: ExecFileException | null,
        stdout: string | Buffer,
        stderr: string | Buffer,
      ) => {
        const combined = [String(stdout ?? ""), String(stderr ?? "")]
          .filter(Boolean)
          .join("\n")
          .trim();
        if (!err) {
          resolve({ exitCode: 0, output: combined });
          return;
        }
        const rawCode = (err as { code?: unknown }).code;
        const exitCode =
          typeof rawCode === "number" && Number.isFinite(rawCode) ? Math.round(rawCode) : 1;
        resolve({
          exitCode,
          output: combined || err.message,
        });
      };
      try {
        const isWinCmd =
          process.platform === "win32" &&
          (parsed.bin.endsWith(".cmd") || parsed.bin.endsWith(".bat"));
        if (isWinCmd) {
          execFile(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/s", "/c", parsed.bin, ...parsed.args],
            {
              cwd,
              timeout: timeoutMs,
              windowsHide: true,
              maxBuffer: 2 * 1024 * 1024,
            },
            cb,
          );
        } else {
          execFile(
            parsed.bin,
            parsed.args,
            {
              cwd,
              timeout: timeoutMs,
              windowsHide: true,
              maxBuffer: 2 * 1024 * 1024,
            },
            cb,
          );
        }
      } catch (syncErr) {
        resolve({
          exitCode: 1,
          output: syncErr instanceof Error ? syncErr.message : String(syncErr),
        });
      }
    });

    const safeOutput = redactSensitiveText(outcome.output);
    const durationMs = Math.max(0, Date.now() - startedAt);
    results.push({
      command: redactSensitiveText(rawCmd).slice(0, 400),
      exitCode: outcome.exitCode,
      durationMs,
      source: "harness",
      ...(safeOutput ? { outputTail: safeOutput.slice(-500) } : {}),
    });

    if (outcome.exitCode !== 0) {
      return {
        ran: true,
        passed: false,
        results,
        summary: `Verification failed (${redactSensitiveText(rawCmd).slice(0, 80)}, exit ${outcome.exitCode}).`,
        failureOutput: safeOutput.slice(-1800),
      };
    }
  }

  return {
    ran: true,
    passed: true,
    results,
    summary: `All ${results.length} deterministic check(s) passed.`,
    failureOutput: "",
  };
}

/**
 * Combines real worker thread execution events with optional deterministic verification
 * harness checks and persists the receipt onto the task.
 */
export async function buildTaskExecutionReceipt(
  room: RoomPluginApi,
  db: CommandCenterDb,
  task: TaskItem,
  opts?: { runHarness?: boolean },
): Promise<ExecutionReceipt> {
  const project = db.getProject(task.projectId);
  const threadReceipt = await extractThreadExecutionReceipt(room, task.activeThreadId);

  let harnessPassed: boolean | null = null;
  let harnessSummary = "No configured verification harness commands.";
  let harnessCommands: CommandReceiptEntry[] = [];

  const configured = project?.verifyCommands ?? [];
  if (opts?.runHarness !== false && configured.length > 0) {
    let cwd = project?.sourcePath ?? "";
    if (task.environmentId && typeof room.sdk?.environments?.get === "function") {
      try {
        const env = await room.sdk.environments.get({ environmentId: task.environmentId });
        const envPath = (env as { path?: string | null } | null)?.path;
        if (envPath && fs.existsSync(envPath)) {
          cwd = envPath;
        }
      } catch {
        // Fall back to project sourcePath.
      }
    }
    const run = await runProjectVerificationHarness(cwd, configured);
    harnessCommands = run.results;
    if (run.ran) {
      harnessPassed = run.passed;
      harnessSummary = run.summary;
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
    db.updateTask(task.id, { lastExecutionReceipt: receipt }, "owner");
  } catch {
    // Task may have been deleted concurrently.
  }

  return receipt;
}
