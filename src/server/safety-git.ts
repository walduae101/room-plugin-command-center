import { execFile } from "node:child_process";
import { promises as fsp } from "node:fs";
import type { SafetyProblem, SafetyStore, SourceGaps } from "../shared/ui-model";

const MB = 1024 * 1024;

/** The save cannot go on; `problem` is what the owner reads, the message is for the log. */
export class SafetyStop extends Error {
  constructor(
    readonly problem: SafetyProblem,
    detail: string = problem,
  ) {
    super(detail);
  }
}

type GitCall = { input?: string; env?: Record<string, string>; soft?: boolean };
/** Rejects when Git fails, unless the call is `soft`. */
export type Git = (args: string[], call?: GitCall) => Promise<{ ok: boolean; out: string }>;

/** No hooks, no file watcher, no index parts next to the owner's: Git only does what is asked here. */
const QUIET_GIT = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.splitIndex=false",
  "core.safecrlf=false",
  "core.longpaths=true",
  // No cleaning up in the background after a commit.
  "gc.auto=0",
  "maintenance.auto=false",
];

export function openGit(cwd: string, deadline: number, location: string[] = [], config: string[] = []): Git {
  const flags = [...location, ...[...QUIET_GIT, ...config].flatMap((entry) => ["-c", entry])];
  const base: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) {
    delete base[name];
  }
  return (args, call = {}) =>
    new Promise((resolve, reject) => {
      const left = deadline - Date.now();
      if (left <= 0) return reject(new SafetyStop("timeout"));
      const child = execFile(
        "git",
        [...flags, ...args],
        {
          cwd,
          env: { ...base, ...call.env },
          timeout: left,
          killSignal: "SIGKILL",
          windowsHide: true,
          maxBuffer: 64 * MB,
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ ok: true, out: stdout });
          const code: unknown = err.code;
          if (code === "ENOENT") return reject(new SafetyStop("git_missing"));
          if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return reject(new SafetyStop("too_large"));
          if (err.killed) return reject(new SafetyStop("timeout"));
          if (call.soft) return resolve({ ok: false, out: stdout });
          reject(new SafetyStop("failed", `git ${args[0]}: ${stderr.trim()}`));
        },
      );
      // Git may stop reading early; its exit code tells why.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(call.input ?? "");
    });
}

export const splitZ = (out: string) => out.split("\0").filter(Boolean);
export const joinZ = (paths: string[]) => paths.map((p) => `${p}\0`).join("");

/** Where a project's points live and how Git reaches them. All paths are relative to `top`. */
export type Place = {
  store: SafetyStore;
  top: string;
  /** The project folder inside `top`, "" or "apps/shop/". */
  prefix: string;
  gitDir: string;
  /** The commit the owner's repository is at; null without one and in a private store. */
  head: string | null;
  git: Git;
};

export const openPrivate = (gitDir: string, workTree: string, deadline: number, config: string[] = []) =>
  openGit(
    workTree,
    deadline,
    [`--git-dir=${gitDir}`, `--work-tree=${workTree}`],
    ["core.autocrlf=false", "core.compression=1", ...config],
  );

/** A copy that Git trusts no more than the original: files changed in the same second are read again. */
export async function copyIndex(from: string, to: string): Promise<void> {
  const st = await fsp.stat(from).catch(() => null);
  if (!st) return;
  await fsp.copyFile(from, to);
  await fsp.utimes(to, st.atime, new Date(st.mtimeMs - 2000));
}

/** Puts files into the index and returns those Git cannot read: a locked file must not cost all others. */
export async function addFiles(git: Git, env: Record<string, string>, paths: string[]): Promise<string[]> {
  const refused: string[] = [];
  const add = async (part: string[]): Promise<void> => {
    if (part.length === 0) return;
    // When file after file is refused, the reason is not the files: then the whole save fails.
    const soft = part.length > 1 || refused.length < 50;
    const args = ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"];
    if ((await git(args, { env, input: joinZ(part), soft })).ok) return;
    if (part.length === 1) {
      refused.push(...part);
      return;
    }
    const half = part.length >> 1;
    await add(part.slice(0, half));
    await add(part.slice(half));
  };
  await add(paths);
  return refused;
}

export type FolderState = {
  tree: string;
  /** Private copy: files in it. Git project: changed, new and deleted files beyond the last commit. */
  count: number;
  leftOut: string[];
  /** Of a folder that is too large for a whole copy: what its copy does not hold. */
  gaps?: SourceGaps;
};
