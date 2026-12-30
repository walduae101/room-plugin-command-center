import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isolated } from "../shared/isolated";
import { folderNotWritable, noComputerConnected, OwnerError, sayInBoardLanguage, type Say } from "./board-language";
import type { ExecutiveCenterDb } from "./db";
import { inOrder } from "./in-order";
import { stopProcessTree } from "./verification-harness";

/** A large repository on a slow connection needs a while; a stuck copy still ends here. */
export const CLONE_TIMEOUT_MINUTES = 30;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export type CommandRunner = (
  file: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export class CommandTimeoutError extends Error {}

/** Runs one command. When it takes too long or is called off, everything it started stops with it: gh runs git. */
export const runImportCommand: CommandRunner = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const timeoutMs = opts?.timeoutMs ?? 60_000;
    const child = spawn(file, args, {
      cwd: opts?.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      // Nobody answers a sign-in question here, so a command that needs one has to fail at once.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        GH_PROMPT_DISABLED: "1",
      },
    });
    let stopReason: Error | null = null;
    const stop = (reason: Error) => {
      if (stopReason) return;
      stopReason = reason;
      stopProcessTree(child);
      // Normally "close" answers below. A process that refuses to die must not hold the import.
      setTimeout(() => reject(reason), 30_000).unref();
    };
    const timer = setTimeout(
      () => stop(new CommandTimeoutError(`${file} was stopped after ${Math.round(timeoutMs / 1000)} s.`)),
      timeoutMs,
    );
    const callOff = () => stop(new Error(`${file} was called off.`));
    if (opts?.signal?.aborted) callOff();
    opts?.signal?.addEventListener("abort", callOff);
    const ended = () => {
      clearTimeout(timer);
      opts?.signal?.removeEventListener("abort", callOff);
    };
    let outputBytes = 0;
    const collect = (stream: NodeJS.ReadableStream): Buffer[] => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) stop(new Error(`${file} wrote more than 16 MB.`));
        else chunks.push(chunk);
      });
      // Without a listener an error of the stream would end the whole Cloudroom server.
      stream.on("error", () => undefined);
      return chunks;
    };
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    child.on("error", (err) => {
      ended();
      reject(err);
    });
    child.on("close", (code) => {
      ended();
      const errorText = Buffer.concat(stderr).toString("utf8");
      if (stopReason) reject(stopReason);
      else if (code === 0) resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: errorText });
      else reject(new Error(errorText.trim() || `${file} ended with code ${code}.`));
    });
  });

/** What an import uses unless it is given another runner. A test brings its own: gh acts for the owner. */
export const importCommands: { run: CommandRunner } = {
  run: async (file, args, opts) => {
    if (process.env.VITEST) throw new Error(`A test must not start ${file} for an import.`);
    return runImportCommand(file, args, opts);
  },
};

export type GithubAccountStatus = {
  ghInstalled: boolean;
  gitInstalled: boolean;
  authenticated: boolean;
  login: string | null;
  name: string | null;
  error: string | null;
};

export type GithubRepoCandidate = {
  fullName: string;
  owner: string;
  name: string;
  description: string;
  cloneUrl: string;
  htmlUrl: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  isOrg: boolean;
  language: string | null;
  defaultBranch: string;
  updatedAt: string;
  alreadyImportedProjectId: string | null;
};

export type GithubImportItemResult = {
  fullName: string;
  name: string;
  targetPath: string;
  status: "imported" | "linked_existing" | "skipped" | "failed";
  projectId: string | null;
  message: string;
};

const VALID_GH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

export function normalizeGithubRemoteSlug(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  const httpsMatch = trimmed.match(
    /^https?:\/\/(?:[^/@\s]+@)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)$/i,
  );
  if (httpsMatch) {
    return `${httpsMatch[1]!.toLowerCase()}/${httpsMatch[2]!.toLowerCase()}`;
  }
  const sshMatch = trimmed.match(/^git@github\.com:([^/\s]+)\/([^/\s]+)$/i);
  if (sshMatch) {
    return `${sshMatch[1]!.toLowerCase()}/${sshMatch[2]!.toLowerCase()}`;
  }
  const bareMatch = trimmed.match(/^([^/\s:]+)\/([^/\s]+)$/);
  if (bareMatch && !trimmed.includes("..")) {
    return `${bareMatch[1]!.toLowerCase()}/${bareMatch[2]!.toLowerCase()}`;
  }
  return null;
}

export function parseGithubRepoSpec(raw: string): {
  owner: string;
  name: string;
  fullName: string;
  cloneUrl: string;
} {
  const input = raw.trim();
  if (!input || input.includes("\0") || input.includes("..")) {
    throw new Error("Invalid GitHub repository URL or owner/repo.");
  }
  const slug = normalizeGithubRemoteSlug(input);
  if (!slug) {
    throw new Error("Expected https://github.com/owner/repo, git@github.com:owner/repo, or owner/repo.");
  }
  const parts = slug.split("/");
  const owner = parts[0] ?? "";
  const name = parts[1] ?? "";
  if (!VALID_GH_SEGMENT_RE.test(owner) || !VALID_GH_SEGMENT_RE.test(name)) {
    throw new Error("GitHub repository owner or name contains unsupported characters.");
  }
  // Preserve original casing from input when possible
  const origMatch = input
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .match(/([^/:]+)\/([^/]+)$/);
  const origOwner = origMatch?.[1] && VALID_GH_SEGMENT_RE.test(origMatch[1]) ? origMatch[1] : owner;
  const origName = origMatch?.[2] && VALID_GH_SEGMENT_RE.test(origMatch[2]) ? origMatch[2] : name;
  return {
    owner: origOwner,
    name: origName,
    fullName: `${origOwner}/${origName}`,
    cloneUrl: `https://github.com/${origOwner}/${origName}.git`,
  };
}

import { isSafeAbsoluteLocalPath, isSafeProjectSourceDir } from "./evidence-media";
import { redactError } from "./redaction";

const WIN_RESERVED_DIR_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function sanitizeDirSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\.+$/g, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  if (!cleaned || cleaned === "." || cleaned === ".." || WIN_RESERVED_DIR_RE.test(cleaned)) {
    return "repo";
  }
  return cleaned;
}

function isSafeAbsDir(raw: string): boolean {
  return isSafeAbsoluteLocalPath(raw) && isSafeProjectSourceDir(raw);
}

/** A program that only answers slowly is there: the computer is busy. */
const isInstalled = (program: "git" | "gh", runCommand: CommandRunner): Promise<boolean> =>
  runCommand(program, ["--version"], { timeoutMs: 8000 }).then(
    () => true,
    (err) => err instanceof CommandTimeoutError,
  );

const gitMissing = (say: Say) =>
  new OwnerError(
    say(
      "برنامج Git غير مثبت على الكمبيوتر، والنسخ من GitHub يحتاج إليه. ثبّته من git-scm.com ثم حاول مرة أخرى.",
      "Git is not installed on your computer, and copying from GitHub needs it. Install it from git-scm.com, then try again.",
    ),
  );

/** Throws a sentence for the owner when nothing can be copied from GitHub here. */
export async function requireGit(say: Say): Promise<void> {
  if (!(await isInstalled("git", importCommands.run))) throw gitMissing(say);
}

/** What git and gh say when nobody answers, whoever is signed in. */
const lacksConnection = (err: unknown): boolean =>
  err instanceof CommandTimeoutError ||
  /could not resolve host|unable to access|failed to connect|error connecting|connect(?:ion|ex)|dial tcp|network|timeout|early eof/i.test(String(err));

const noConnection = (say: Say): string =>
  say("انقطع الاتصال بـ GitHub. انظر هل يعمل الإنترنت، ثم أعد المحاولة.", "The connection to GitHub failed. Check your internet connection, then try again.");

/** `isOffline`: nobody could say whether he is signed in. */
async function readAccount(runCommand: CommandRunner): Promise<{ account: GithubAccountStatus; isOffline?: boolean }> {
  const gitInstalled = await isInstalled("git", runCommand);
  const ghInstalled = await isInstalled("gh", runCommand);
  const nobody = (error: string): GithubAccountStatus => ({
    ghInstalled,
    gitInstalled,
    authenticated: false,
    login: null,
    name: null,
    error,
  });
  if (!ghInstalled) return { account: nobody("GitHub CLI (gh) is not installed or not in PATH.") };
  try {
    const userRes = await runCommand("gh", ["api", "user"], { timeoutMs: 12_000 });
    const parsed = JSON.parse(userRes.stdout) as { login?: string; name?: string | null };
    if (!parsed.login) return { account: nobody("No authenticated GitHub user returned.") };
    return {
      account: {
        ghInstalled,
        gitInstalled,
        authenticated: true,
        login: parsed.login,
        name: parsed.name ?? null,
        error: null,
      },
    };
  } catch (err) {
    if (lacksConnection(err)) return { account: nobody(`No connection to GitHub: ${redactError(err)}`), isOffline: true };
    return { account: nobody(`GitHub authentication required (run gh auth login): ${redactError(err)}`) };
  }
}

/** Null when this is not a list at all. */
export function parseSlurpedReposJson(stdout: string): Array<Record<string, unknown>> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: Array<Record<string, unknown>> = [];
  for (const item of parsed) {
    if (Array.isArray(item)) {
      for (const inner of item) {
        if (inner && typeof inner === "object") {
          out.push(inner as Record<string, unknown>);
        }
      }
    } else if (item && typeof item === "object") {
      out.push(item as Record<string, unknown>);
    }
  }
  return out;
}

export async function scanGithubAccountRepos(
  db: ExecutiveCenterDb,
  runCommand: CommandRunner = importCommands.run,
): Promise<{ account: GithubAccountStatus; repos: GithubRepoCandidate[] }> {
  const say = sayInBoardLanguage(db);
  const { account, isOffline } = await readAccount(runCommand);
  if (isOffline) throw new OwnerError(noConnection(say));
  if (!account.authenticated || !account.login) {
    return { account, repos: [] };
  }
  const notLoaded = (cause?: unknown) =>
    new Error(
      say(
        "تعذّر تحميل قائمة مشاريعك من GitHub. حاول مرة أخرى بعد قليل.",
        "The list of your projects could not be loaded from GitHub. Try again in a moment.",
      ),
      { cause },
    );

  const res = await runCommand(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100",
    ],
    { timeoutMs: 30_000 },
  ).catch((cause: unknown) => {
    throw notLoaded(cause);
  });

  const rawItems = parseSlurpedReposJson(res.stdout);
  if (!rawItems) throw notLoaded();
  const importedBySlug = new Map<string, string>();
  await Promise.all(
    db.getSnapshot().projects.map(async (p) => {
      if (p.pauseReason === "removed") return;
      // Most projects have no saved address, but their folder knows where it came from.
      const folderSlug = p.sourcePath ? await readFolderOrigin(p.sourcePath, runCommand) : null;
      for (const slug of [normalizeGithubRemoteSlug(p.gitRemoteUrl), folderSlug]) {
        if (slug) importedBySlug.set(slug, p.projectId);
      }
    }),
  );

  const seen = new Set<string>();
  const repos: GithubRepoCandidate[] = [];
  for (const item of rawItems) {
    const fullName = String(item.full_name ?? "").trim();
    const ownerObj = (item.owner ?? {}) as { login?: string; type?: string };
    const owner = String(ownerObj.login ?? fullName.split("/")[0] ?? "").trim();
    const name = String(item.name ?? fullName.split("/")[1] ?? "").trim();
    if (!fullName || !owner || !name) continue;
    const key = fullName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const alreadyImportedProjectId = importedBySlug.get(key) ?? null;

    repos.push({
      fullName,
      owner,
      name,
      description: String(item.description ?? "").trim().slice(0, 240),
      cloneUrl: String(item.clone_url ?? `https://github.com/${fullName}.git`),
      htmlUrl: String(item.html_url ?? `https://github.com/${fullName}`),
      private: Boolean(item.private),
      archived: Boolean(item.archived),
      fork: Boolean(item.fork),
      isOrg: ownerObj.type === "Organization" || owner.toLowerCase() !== account.login.toLowerCase(),
      language: typeof item.language === "string" ? item.language : null,
      defaultBranch: String(item.default_branch ?? "main"),
      updatedAt: String(item.updated_at ?? ""),
      alreadyImportedProjectId,
    });
  }

  repos.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  return { account, repos };
}

/** The GitHub repository that a folder is a copy of, as the folder itself says. */
async function readFolderOrigin(dir: string, runCommand: CommandRunner): Promise<string | null> {
  // Without its own .git the answer would be about a repository further up.
  if (!fs.existsSync(path.join(dir, ".git"))) return null;
  try {
    const res = await runCommand("git", ["-C", dir, "remote", "get-url", "origin"], {
      timeoutMs: 8000,
    });
    return normalizeGithubRemoteSlug(res.stdout);
  } catch {
    return null;
  }
}

/**
 * False for a copy that was interrupted. Git writes the origin first, the commits after the
 * download, and the index only when every file is in place.
 */
async function isCompleteClone(dir: string, runCommand: CommandRunner): Promise<boolean> {
  try {
    const res = await runCommand("git", ["-C", dir, "rev-parse", "HEAD", "--git-path", "index"], {
      timeoutMs: 8000,
    });
    const indexPath = res.stdout.trim().split(/\r?\n/)[1];
    return Boolean(indexPath) && fs.existsSync(path.resolve(dir, indexPath!));
  } catch {
    return false;
  }
}

/** A virus scanner can hold new files for a moment, and Windows refuses to move them meanwhile. */
async function moveFolder(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

/** Marks a folder that a copy grows in, with the time when it began. */
const COPY_UNDER_WAY = "copy_under_way:";
/** Those that grow now. The clock alone can not tell: the computer may have slept in between. */
const growing = new Set<string>();

const removeCopy = (folder: string) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** Removes what a restart left of copies, as soon as none of those that it cut off could still go on. */
export async function removeBrokenCopies(db: ExecutiveCenterDb): Promise<void> {
  const oldest = Date.now() - (CLONE_TIMEOUT_MINUTES + 5) * 60_000;
  for (const [folder, since] of db.listMeta(COPY_UNDER_WAY)) {
    if (growing.has(folder) || Number(since) > oldest) continue;
    // One that a program still holds open keeps its mark and goes the next time.
    const isGone = await removeCopy(folder).then(
      () => true,
      () => false,
    );
    if (isGone) db.setMeta(COPY_UNDER_WAY + folder, null);
  }
}

/**
 * Copies a repository into `targetPath`, which is missing or empty. The copy grows in a folder next
 * to it and takes its place only when complete, so an interrupted copy never looks like a project.
 */
async function cloneRepository(
  db: ExecutiveCenterDb,
  spec: { fullName: string; cloneUrl: string },
  targetPath: string,
  signedInToGh: boolean,
  runCommand: CommandRunner,
  signal?: AbortSignal,
): Promise<void> {
  if (spec.fullName.startsWith("-") || targetPath.startsWith("-")) {
    throw new Error("Invalid repository or target path argument.");
  }
  const workDir = path.join(path.dirname(targetPath), `.cc-${randomUUID().slice(0, 8)}`);
  const limits = { timeoutMs: CLONE_TIMEOUT_MINUTES * 60_000, signal };
  db.setMeta(COPY_UNDER_WAY + workDir, String(Date.now()));
  growing.add(workDir);
  try {
    if (signedInToGh) {
      await runCommand(
        "gh",
        ["repo", "clone", spec.fullName, workDir, "--", "-c", "core.hooksPath=/dev/null"],
        limits,
      );
      // `git clone -c` also saves the setting in the copy, where it would switch off its own hooks.
      await runCommand("git", ["-C", workDir, "config", "--unset", "core.hooksPath"], {
        timeoutMs: 8000,
      }).catch(() => undefined);
    } else {
      await runCommand(
        "git",
        ["-c", "core.hooksPath=/dev/null", "clone", "--", spec.cloneUrl, workDir],
        limits,
      );
    }
    if (fs.existsSync(targetPath)) await fs.promises.rmdir(targetPath);
    await moveFolder(workDir, targetPath);
  } catch (err) {
    await removeCopy(workDir).catch(() => undefined);
    throw err;
  } finally {
    growing.delete(workDir);
    // The regular check looks after one that would not go, and after those of a plugin that has ended.
    if (!signal?.aborted && !fs.existsSync(workDir)) db.setMeta(COPY_UNDER_WAY + workDir, null);
  }
}

/** What a failed copy means for the owner. The raw error goes to the log. */
function describeCloneFailure(say: Say, err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (err instanceof CommandTimeoutError) {
    return say(
      `استغرق النسخ أكثر من ${CLONE_TIMEOUT_MINUTES} دقيقة فأُوقف. أعد المحاولة باتصال أسرع.`,
      `Copying took more than ${CLONE_TIMEOUT_MINUTES} minutes and was stopped. Try again on a faster connection.`,
    );
  }
  // First what this computer refuses: the names of files stand in the same line and can look like an answer of GitHub.
  if (/no space left|not enough space|disk full/i.test(raw)) {
    return say(
      "لا توجد مساحة كافية على القرص لهذا المشروع.",
      "There is not enough free disk space for this project.",
    );
  }
  if (/filename too long/i.test(raw)) {
    return say(
      "أسماء ملفات هذا المشروع طويلة على المجلد المختار. اختر مجلداً أقصر مساراً مثل C:\\projects.",
      "The file names of this project are too long for the chosen folder. Choose a folder with a shorter path, such as C:\\projects.",
    );
  }
  // GitHub says "Permission denied (publickey)".
  if (/permission denied(?! \()|operation not permitted|\bE(?:ACCES|PERM|BUSY|ROFS)\b|could not create (?:work tree|leading director)/i.test(raw)) {
    return folderNotWritable(say).message;
  }
  if (/\b40[134]\b|not found|could not resolve to a repository|denied|authentication|could not read username/i.test(raw)) {
    return say(
      "تعذر فتح هذا المشروع في GitHub. انظر إلى اسمه، وسجّل الدخول إلى GitHub على الكمبيوتر إن كان خاصاً.",
      "This project could not be opened on GitHub. Check its name, and sign in to GitHub on your computer if it is private.",
    );
  }
  if (lacksConnection(err)) return noConnection(say);
  return say(
    "تعذر نسخ هذا المشروع من GitHub. أعد المحاولة، وإن تكرر ذلك فانسخه بنفسك ثم اكتب مسار مجلده في «مشروع جديد».",
    'This project could not be copied from GitHub. Try again. If it keeps failing, copy it yourself and write the path of its folder in "New project".',
  );
}

export const folderKey = (dir: string) => path.resolve(dir).toLowerCase();

const slugOf = (repo: { fullName: string }) => repo.fullName.toLowerCase();

export type KnownProject = { id: string; name: string; hidden: boolean; gitRemoteUrl: string | null };

/** Every folder that already is a Cloudroom project, hidden ones included, by `folderKey`. */
export async function listProjectFolders(room: RoomPluginApi) {
  const folders = new Map<string, KnownProject & { path: string }>();
  for (const hidden of [true, false]) {
    for (const p of await room.sdk.projects.list({ includePersonal: false, hidden })) {
      for (const source of p.sources ?? []) {
        if (!source.path) continue;
        folders.set(folderKey(source.path), {
          id: p.id,
          name: p.name,
          hidden,
          gitRemoteUrl: p.gitRemoteUrl,
          path: source.path,
        });
      }
    }
  }
  return folders;
}

/** The project that is a copy of this repository already; a hidden one only when no other is. */
export async function findProjectOfRepo(
  db: ExecutiveCenterDb,
  folders: Awaited<ReturnType<typeof listProjectFolders>>,
  fullName: string,
  runCommand: CommandRunner = importCommands.run,
): Promise<KnownProject | undefined> {
  const his = [...folders.values()].sort((a, b) => Number(a.hidden) - Number(b.hidden));
  const isIt = (address: string | null | undefined) => normalizeGithubRemoteSlug(address) === fullName.toLowerCase();
  const byAddress = his.find((p) => isIt(p.gitRemoteUrl) || isIt(db.getProject(p.id)?.gitRemoteUrl));
  if (byAddress) return byAddress;
  // Most projects have no saved address, but their folder knows where it came from.
  const origins = await Promise.all(his.map((p) => readFolderOrigin(p.path, runCommand)));
  return his[origins.indexOf(fullName.toLowerCase())];
}

/** This name, or with the next number when one of his projects has it. */
function freeName(db: ExecutiveCenterDb, wanted: string): string {
  const his = db.listProjects().filter((p) => p.pauseReason !== "removed");
  const taken = new Set(his.map((p) => p.name.trim().toLowerCase()));
  let name = wanted;
  for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${wanted} ${n}`;
  return name;
}

/** Makes a folder a project. `isNameOurs`: he did not choose the name, so it gives way to one that he has. */
export const addToCloudroom = (
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: { name: string; isNameOurs?: boolean; hostId: string; path: string },
) =>
  // One at a time, so that two new projects do not get the same name either.
  inOrder("name of a new project", async () => {
    const added = await room.sdk.projects.create({
      name: input.isNameOurs ? freeName(db, input.name) : input.name,
      source: { hostId: input.hostId, type: "local_path", path: input.path },
    });
    db.syncProjects([added]);
    return added;
  });

export async function importGithubRepos(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: {
    parentDirectory: string;
    hostId?: string | null;
    repos: Array<{
      fullName: string;
      cloneUrl?: string;
      name?: string;
      customDirName?: string;
    }>;
    /** Gets each project that was not there before, as soon as it is. */
    onNew?: (projectId: string) => void;
    /** Ends the copying. */
    signal?: AbortSignal;
  },
  runCommand: CommandRunner = importCommands.run,
): Promise<{
  results: GithubImportItemResult[];
  importedCount: number;
  linkedCount: number;
  skippedCount: number;
  failedCount: number;
}> {
  const say = sayInBoardLanguage(db);
  const parentDir = input.parentDirectory.trim();
  if (!isSafeAbsDir(parentDir)) {
    throw new OwnerError(
      say(
        "اختر مجلداً صالحاً على الكمبيوتر لتُحفظ المشاريع داخله.",
        "Choose a valid folder on your computer to keep the projects in.",
      ),
    );
  }
  if (!input.repos || input.repos.length === 0) {
    throw new OwnerError(say("اختر مشروعاً واحداً على الأقل.", "Select at least one project."));
  }
  if (input.repos.length > 25) {
    throw new Error("At most 25 repositories can be imported in a single batch.");
  }

  try {
    fs.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    room.log.warn(`GitHub import could not create the parent folder: ${redactError(err)}`);
    throw new OwnerError(
      say("تعذر إنشاء هذا المجلد. اختر مجلداً آخر.", "This folder could not be created. Choose another one."),
    );
  }

  const noAnswer = (err: unknown): never => {
    room.log.warn(`GitHub import could not read the hosts and projects: ${redactError(err)}`);
    throw new OwnerError(
      say("لم يستجب Cloudroom. أعد المحاولة بعد قليل.", "Cloudroom did not answer. Try again in a moment."),
    );
  };
  const hosts = await room.sdk.hosts.list().catch(noAnswer);
  const targetHostId = input.hostId?.trim() || hosts.find((h) => h.status === "connected")?.id;
  if (!targetHostId) throw noComputerConnected(say);

  const { account: ghStatus } = await readAccount(runCommand);
  if (!ghStatus.gitInstalled) throw gitMissing(say);

  // Detect colliding repo names inside this batch and disambiguate with owner-repo.
  const parsedList = input.repos.map((r) => {
    let spec: ReturnType<typeof parseGithubRepoSpec>;
    try {
      spec = parseGithubRepoSpec(r.cloneUrl || r.fullName);
    } catch {
      throw new OwnerError(
        say(
          "هذا ليس رابط مشروع على GitHub. اكتبه مثل https://github.com/owner/repo.",
          "This is not a link to a project on GitHub. Write it like https://github.com/owner/repo.",
        ),
      );
    }
    const desiredName = (r.name?.trim() || spec.name).slice(0, 120);
    const desiredDir = sanitizeDirSegment(r.customDirName?.trim() || spec.name);
    return { spec, desiredName, desiredDir };
  });
  const dirCounts = new Map<string, number>();
  for (const item of parsedList) {
    const key = item.desiredDir.toLowerCase();
    dirCounts.set(key, (dirCounts.get(key) ?? 0) + 1);
  }

  const targetOf = ({ spec, desiredDir }: (typeof parsedList)[number]): string => {
    const finalDirName =
      (dirCounts.get(desiredDir.toLowerCase()) ?? 0) > 1
        ? sanitizeDirSegment(`${spec.owner}-${spec.name}`)
        : desiredDir;
    return path.resolve(parentDir, finalDirName);
  };

  const importOne = async (item: (typeof parsedList)[number]): Promise<GithubImportItemResult> => {
    const { spec } = item;
    let name = item.desiredName;
    const isNameOurs = name === spec.name;
    let targetPath = targetOf(item);
    const folders = await listProjectFolders(room).catch(noAnswer);
    const origin = await readFolderOrigin(targetPath, runCommand);
    const there = folders.get(folderKey(targetPath));
    const isTaken = origin ? origin !== slugOf(spec) : there && normalizeGithubRemoteSlug(there.gitRemoteUrl) !== slugOf(spec);
    if (isTaken) {
      // By another project of his, or a copy of another repository with this name.
      targetPath = path.resolve(parentDir, sanitizeDirSegment(`${spec.owner}-${spec.name}`));
      if (isNameOurs) name = `${spec.owner}-${spec.name}`;
    }
    const result = (
      status: GithubImportItemResult["status"],
      message: string,
      projectId: string | null = null,
    ) => ({ fullName: spec.fullName, name, targetPath, status, projectId, message });

    const relFromParent = path.relative(path.resolve(parentDir), targetPath);
    if (!relFromParent || relFromParent.startsWith("..") || path.isAbsolute(relFromParent)) {
      return {
        ...result(
          "skipped",
          say(
            "اسم مجلد هذا المشروع يقع خارج المجلد المختار.",
            "The folder name of this project leads outside the chosen folder.",
          ),
        ),
        targetPath: "",
      };
    }

    const existing = folders.get(folderKey(targetPath));
    const folderInUse = fs.existsSync(targetPath) && fs.readdirSync(targetPath).length > 0;
    if (folderInUse) {
      if ((await readFolderOrigin(targetPath, runCommand)) !== slugOf(spec)) {
        return result(
          "skipped",
          say(
            "في هذا المجلد ملفات لا تخص المشروع، فلم يُنسخ شيء.",
            "This folder has files that do not belong to the project, so nothing was copied.",
          ),
        );
      }
      if (!(await isCompleteClone(targetPath, runCommand))) {
        return result(
          "failed",
          say(
            "في هذا المجلد نسخة لم تكتمل من المشروع. احذف المجلد ثم أعد الاستيراد.",
            "This folder holds an unfinished copy of the project. Delete the folder, then import again.",
          ),
        );
      }
    } else {
      try {
        await cloneRepository(db, spec, targetPath, ghStatus.authenticated, runCommand, input.signal);
      } catch (err) {
        if (input.signal?.aborted) throw err;
        room.log.warn(`GitHub import could not copy ${spec.fullName}: ${redactError(err)}`);
        return result("failed", describeCloneFailure(say, err));
      }
    }

    let projectId = existing?.id;
    if (!projectId) {
      try {
        const created = await addToCloudroom(room, db, { name, isNameOurs, hostId: targetHostId, path: targetPath });
        projectId = created.id;
        name = created.name;
      } catch (err) {
        room.log.warn(`GitHub import could not add ${spec.fullName} as a project: ${redactError(err)}`);
        return result(
          "failed",
          say(
            "نُسخت ملفات المشروع، لكن Cloudroom لم يُضفه. أعد الاستيراد لإكماله.",
            "The files of the project were copied, but Cloudroom did not add it. Import it again to finish.",
          ),
        );
      }
      input.onNew?.(projectId);
    }

    const addressKnown = normalizeGithubRemoteSlug(existing?.gitRemoteUrl) === slugOf(spec);
    if (!addressKnown) {
      // The board copies this address from Cloudroom, so one that is only saved here would not last.
      await room.sdk.projects
        .update({ projectId, gitRemoteUrl: spec.cloneUrl })
        .catch((err) => room.log.warn(`Could not save the address of ${spec.fullName}: ${redactError(err)}`));
    }
    db.updateProjectProfile({
      projectId,
      sourcePath: targetPath,
      ...(addressKnown ? {} : { gitRemoteUrl: spec.cloneUrl }),
      ...(existing ? {} : { name, hidden: false }),
    });

    if (!existing) {
      db.logActivity({
        projectId,
        taskId: null,
        actorSeatId: null,
        kind: "github_projects_imported",
        summary: say(`أُضيف المشروع من GitHub: ${isolated(spec.fullName)}.`, `Added from GitHub: ${isolated(spec.fullName)}.`),
      });
    }
    return result(
      folderInUse ? "linked_existing" : "imported",
      existing?.hidden
        ? say(
            "هذا المشروع موجود لكنه مخفي. أظهره من قائمة المشاريع المخفية.",
            "This project already exists but is hidden. Show it from the hidden projects list.",
          )
        : existing
          ? say(
              "هذا المشروع موجود من قبل، وبقيت إعداداته كما هي.",
              "This project already exists. Its settings were not changed.",
            )
          : folderInUse
            ? say(
                "ملفات المشروع كانت على الكمبيوتر من قبل، فأُضيف دون نسخ.",
                "The files of the project were already on the computer, so it was added without copying.",
              )
            : say("نُسخ المشروع وأُضيف.", "Copied and added."),
      projectId,
    );
  };

  const results: GithubImportItemResult[] = [];
  for (const item of parsedList) {
    // Somebody who asks for the same copy waits for the one that is being made.
    const res = await inOrder(`copy ${folderKey(targetOf(item))}`, () => importOne(item));
    results.push(res);
    if (res.status === "failed" || res.status === "skipped") {
      db.logActivity({
        projectId: null,
        taskId: null,
        actorSeatId: null,
        kind: "github_import_failed",
        summary: say(
          `لم يُستورد ${isolated(res.fullName)} من GitHub. ${res.message}`,
          `${isolated(res.fullName)} was not imported from GitHub. ${res.message}`,
        ),
      });
    }
  }

  try {
    const synced = await room.sdk.projects.list({ includePersonal: false });
    db.syncProjects(synced);
  } catch {
    // Best-effort sync.
  }

  const tally = (status: GithubImportItemResult["status"]) =>
    results.filter((r) => r.status === status).length;
  return {
    results,
    importedCount: tally("imported"),
    linkedCount: tally("linked_existing"),
    skippedCount: tally("skipped"),
    failedCount: tally("failed"),
  };
}
