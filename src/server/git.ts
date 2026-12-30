import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type GitAnswer = { ok: boolean; stdout: string; stderr: string; code: number };

/** Runs one git command without a shell. It never throws: `ok` says whether git agreed. */
export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
  opts?: { env?: Record<string, string>; /** Keep the output exactly as git wrote it. */ raw?: boolean },
): Promise<GitAnswer> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
      },
      (err, out, errOut) => {
        const stdout = opts?.raw ? String(out ?? "") : String(out ?? "").trim();
        if (!err) {
          resolve({ ok: true, stdout, stderr: String(errOut ?? "").trim(), code: 0 });
          return;
        }
        const rawCode = (err as { code?: unknown }).code;
        resolve({
          ok: false,
          stdout,
          stderr: String(errOut || err.message || "").trim(),
          code: typeof rawCode === "number" ? rawCode : 1,
        });
      },
    );
  });
}

/**
 * Names the repository of a folder, the same for its main folder and all its worktrees. Only for
 * comparing: the case of the letters is gone. A folder without Git stands for itself.
 */
export function repositoryOf(folder: string): string {
  const start = path.resolve(folder);
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    try {
      if (fs.statSync(dotGit).isDirectory()) return dotGit.toLowerCase();
      // A worktree has a file here that names "<repository>/worktrees/<name>".
      const link = /^gitdir: (.+)/.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim();
      return (link ? path.resolve(dir, link, "../..") : dotGit).toLowerCase();
    } catch {
      if (dir === path.dirname(dir)) return start.toLowerCase();
    }
  }
}

/** The Git folder of a folder that has a `.git` of its own; a worktree has a file there that names it. */
function gitDirOf(folder: string): string {
  const dotGit = path.join(folder, ".git");
  if (fs.statSync(dotGit).isDirectory()) return dotGit;
  return path.resolve(folder, /^gitdir: (.+)/.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? "");
}

/** Where all worktrees of a repository keep their branches. */
function commonDirOf(gitDir: string): string {
  const link = path.join(gitDir, "commondir");
  return fs.existsSync(link) ? path.resolve(gitDir, fs.readFileSync(link, "utf8").trim()) : gitDir;
}

const reposWithCommits = new Set<string>();

/** Whether a folder has a repository with something to start a worktree from. Starts no program. */
export function hasCommits(folder: string): boolean {
  if (!fs.existsSync(path.join(folder, ".git"))) return false;
  if (reposWithCommits.has(folder)) return true;
  try {
    const gitDir = gitDirOf(folder);
    const common = commonDirOf(gitDir);
    const packed = path.join(common, "packed-refs");
    const heads = path.join(common, "refs", "heads");
    const isUnborn =
      fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").startsWith("ref: ") &&
      !fs.existsSync(path.join(common, "reftable")) &&
      !(fs.existsSync(heads) && fs.readdirSync(heads).length > 0) &&
      !(fs.existsSync(packed) && fs.readFileSync(packed, "utf8").includes(" refs/heads/"));
    if (!isUnborn) reposWithCommits.add(folder);
    return !isUnborn;
  } catch {
    // Unreadable for a moment: Cloudroom says itself when it cannot make a worktree.
    return true;
  }
}

/** The branch a folder stands on, read without starting Git. Null when it stands on none, or without Git. */
export function checkedOutBranch(folder: string): string | null {
  try {
    const head = fs.readFileSync(path.join(gitDirOf(folder), "HEAD"), "utf8");
    // The newer way to store branches leaves a name here that never exists.
    return /^ref: refs\/heads\/(?!\.invalid\s*$)(.+?)\s*$/.exec(head)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The commit behind a full reference name; undefined when there is none. */
function readRef(commonDir: string, name: string): string | undefined {
  const loose = path.join(commonDir, name);
  if (fs.existsSync(loose)) return fs.readFileSync(loose, "utf8").trim();
  const packed = path.join(commonDir, "packed-refs");
  if (!fs.existsSync(packed)) return undefined;
  return fs.readFileSync(packed, "utf8").split(/\r?\n/).find((line) => line.endsWith(` ${name}`))?.split(" ")[0];
}

/** The commit that a folder stands on, read without starting Git. Null when only Git can tell. */
export function readHead(folder: string): string | null {
  try {
    const gitDir = gitDirOf(folder);
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) return head;
    return readRef(commonDirOf(gitDir), head.slice(5)) ?? null;
  } catch {
    return null;
  }
}

/** Whether a branch is still there, read without starting Git. True when only Git can tell. */
export function hasBranch(folder: string, name: string): boolean {
  try {
    const common = commonDirOf(gitDirOf(folder));
    return fs.existsSync(path.join(common, "reftable")) || readRef(common, `refs/heads/${name}`) !== undefined;
  } catch {
    return true;
  }
}

/**
 * Git's id of all files in a folder as they are now, uncommitted and new ones included: the tree that a
 * commit of everything would get. The repository stays as it is. Null when Git cannot tell.
 */
export async function readTreeId(cwd: string): Promise<string | null> {
  const paths = await runGit(cwd, ["rev-parse", "--git-path", "index", "--git-path", "objects"]);
  const [index, objects] = paths.stdout.split(/\r?\n/).map((p) => path.resolve(cwd, p));
  if (!paths.ok || !index || !objects) return null;
  let work: string | null = null;
  try {
    work = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cc-tree-"));
    const env = {
      GIT_INDEX_FILE: path.join(work, "index"),
      GIT_OBJECT_DIRECTORY: work,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    };
    await fs.promises.copyFile(index, env.GIT_INDEX_FILE);
    if (!(await runGit(cwd, ["add", "--all", "--", ":/"], 60_000, { env })).ok) return null;
    const tree = await runGit(cwd, ["write-tree"], 30_000, { env });
    return tree.ok ? tree.stdout : null;
  } catch {
    return null;
  } finally {
    if (work) await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
