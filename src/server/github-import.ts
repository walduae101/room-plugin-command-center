import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { AutonomyMode } from "../shared/model";
import type { CommandCenterDb } from "./db";

const execFileAsync = promisify(execFile);

export type CommandRunner = (
  file: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunCommand: CommandRunner = async (file, args, opts) => {
  const res = await execFileAsync(file, args, {
    cwd: opts?.cwd,
    timeout: opts?.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    stdout: String(res.stdout ?? ""),
    stderr: String(res.stderr ?? ""),
  };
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
  const httpsMatch = trimmed.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)$/i);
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
import { redactSensitiveText } from "./redaction";

const WIN_RESERVED_DIR_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function sanitizeDirSegment(raw: string): string {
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

function redactError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitiveText(raw).slice(0, 260);
}

export async function getGithubImportStatus(
  runCommand: CommandRunner = defaultRunCommand,
): Promise<GithubAccountStatus> {
  let ghInstalled = false;
  let gitInstalled = false;

  try {
    await runCommand("git", ["--version"], { timeoutMs: 8000 });
    gitInstalled = true;
  } catch {
    gitInstalled = false;
  }

  try {
    await runCommand("gh", ["--version"], { timeoutMs: 8000 });
    ghInstalled = true;
  } catch {
    return {
      ghInstalled: false,
      gitInstalled,
      authenticated: false,
      login: null,
      name: null,
      error: "GitHub CLI (gh) is not installed or not in PATH.",
    };
  }

  try {
    const userRes = await runCommand("gh", ["api", "user"], { timeoutMs: 12_000 });
    const parsed = JSON.parse(userRes.stdout) as { login?: string; name?: string | null };
    if (!parsed.login) {
      return {
        ghInstalled,
        gitInstalled,
        authenticated: false,
        login: null,
        name: null,
        error: "No authenticated GitHub user returned.",
      };
    }
    return {
      ghInstalled,
      gitInstalled,
      authenticated: true,
      login: parsed.login,
      name: parsed.name ?? null,
      error: null,
    };
  } catch (err) {
    return {
      ghInstalled,
      gitInstalled,
      authenticated: false,
      login: null,
      name: null,
      error: `GitHub authentication required (run gh auth login): ${redactError(err)}`,
    };
  }
}

export function parseSlurpedReposJson(stdout: string): Array<Record<string, unknown>> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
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
  db: CommandCenterDb,
  runCommand: CommandRunner = defaultRunCommand,
): Promise<{ account: GithubAccountStatus; repos: GithubRepoCandidate[] }> {
  const account = await getGithubImportStatus(runCommand);
  if (!account.authenticated || !account.login) {
    return { account, repos: [] };
  }

  const res = await runCommand(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100",
    ],
    { timeoutMs: 30_000 },
  );

  const rawItems = parseSlurpedReposJson(res.stdout);
  const existingProjects = db.getSnapshot().projects;
  const importedBySlug = new Map<string, string>();
  const importedByPathBase = new Map<string, string>();

  for (const p of existingProjects) {
    const slug = normalizeGithubRemoteSlug(p.gitRemoteUrl);
    if (slug) importedBySlug.set(slug, p.projectId);
    if (p.sourcePath) {
      const base = path.basename(p.sourcePath.replace(/[\\/]+$/, "")).toLowerCase();
      if (base && !importedByPathBase.has(base)) {
        importedByPathBase.set(base, p.projectId);
      }
    }
  }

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

export async function importGithubRepos(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    parentDirectory: string;
    hostId?: string | null;
    repos: Array<{
      fullName: string;
      cloneUrl?: string;
      name?: string;
      customDirName?: string;
    }>;
    autonomyMode?: AutonomyMode;
  },
  runCommand: CommandRunner = defaultRunCommand,
): Promise<{
  results: GithubImportItemResult[];
  importedCount: number;
  linkedCount: number;
  skippedCount: number;
  failedCount: number;
}> {
  const parentDir = input.parentDirectory.trim();
  if (!isSafeAbsDir(parentDir)) {
    throw new Error("Please select a valid absolute parent directory.");
  }
  if (!input.repos || input.repos.length === 0) {
    throw new Error("Please select at least one repository to import.");
  }
  if (input.repos.length > 25) {
    throw new Error("At most 25 repositories can be imported in a single batch.");
  }

  fs.mkdirSync(parentDir, { recursive: true });

  const hosts = await room.sdk.hosts.list();
  const targetHostId =
    input.hostId?.trim() ||
    hosts.find((h) => h.status === "connected")?.id ||
    hosts[0]?.id;
  if (!targetHostId) {
    throw new Error("No connected Cloudroom host machine available.");
  }

  const ghStatus = await getGithubImportStatus(runCommand);
  const existingProjects = await room.sdk.projects.list({ includePersonal: false });
  const existingByPath = new Map<string, string>();
  for (const p of existingProjects) {
    const sources = (p as { sources?: Array<{ path?: string }> }).sources ?? [];
    for (const s of sources) {
      if (s.path) {
        existingByPath.set(path.resolve(s.path).toLowerCase(), p.id);
      }
    }
  }

  // Detect colliding repo names inside this batch and disambiguate with owner-repo.
  const parsedList = input.repos.map((r) => {
    const spec = parseGithubRepoSpec(r.cloneUrl || r.fullName);
    const desiredName = (r.name?.trim() || spec.name).slice(0, 120);
    const desiredDir = sanitizeDirSegment(r.customDirName?.trim() || spec.name);
    return { spec, desiredName, desiredDir };
  });
  const dirCounts = new Map<string, number>();
  for (const item of parsedList) {
    const key = item.desiredDir.toLowerCase();
    dirCounts.set(key, (dirCounts.get(key) ?? 0) + 1);
  }

  const results: GithubImportItemResult[] = [];
  let importedCount = 0;
  let linkedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const item of parsedList) {
    const finalDirName =
      (dirCounts.get(item.desiredDir.toLowerCase()) ?? 0) > 1
        ? sanitizeDirSegment(`${item.spec.owner}-${item.spec.name}`)
        : item.desiredDir;
    const targetPath = path.resolve(parentDir, finalDirName);
    const relFromParent = path.relative(path.resolve(parentDir), targetPath);
    if (!relFromParent || relFromParent.startsWith("..") || path.isAbsolute(relFromParent)) {
      skippedCount += 1;
      results.push({
        fullName: item.spec.fullName,
        name: item.desiredName,
        targetPath: "",
        status: "skipped",
        projectId: null,
        message: "Target directory escapes selected parent folder.",
      });
      continue;
    }
    const normalizedTarget = targetPath.toLowerCase();

    try {
      let mode: "cloned" | "linked" = "cloned";
      if (fs.existsSync(targetPath)) {
        const entries = fs.readdirSync(targetPath);
        if (entries.length > 0) {
          let matchesRemote = false;
          try {
            const remoteRes = await runCommand(
              "git",
              ["-C", targetPath, "remote", "get-url", "origin"],
              { timeoutMs: 8000 },
            );
            const remoteSlug = normalizeGithubRemoteSlug(remoteRes.stdout);
            matchesRemote = remoteSlug === item.spec.fullName.toLowerCase();
          } catch {
            matchesRemote = false;
          }
          if (!matchesRemote) {
            skippedCount += 1;
            results.push({
              fullName: item.spec.fullName,
              name: item.desiredName,
              targetPath,
              status: "skipped",
              projectId: existingByPath.get(normalizedTarget) ?? null,
              message: "Directory already exists and belongs to a different project.",
            });
            continue;
          }
          mode = "linked";
        }
      }

      if (mode === "cloned") {
        if (item.spec.fullName.startsWith("-") || targetPath.startsWith("-")) {
          throw new Error("Invalid repository or target path argument.");
        }
        if (ghStatus.authenticated) {
          await runCommand("gh", ["repo", "clone", "--", item.spec.fullName, targetPath, "--", "-c", "core.hooksPath=/dev/null"], {
            timeoutMs: 180_000,
          });
        } else if (ghStatus.gitInstalled) {
          await runCommand("git", ["-c", "core.hooksPath=/dev/null", "clone", "--", item.spec.cloneUrl, targetPath], {
            timeoutMs: 180_000,
          });
        } else {
          throw new Error("Neither authenticated gh CLI nor git is available.");
        }
      }

      let projectId = existingByPath.get(normalizedTarget) ?? null;
      if (!projectId) {
        const created = await room.sdk.projects.create({
          name: item.desiredName,
          source: {
            hostId: targetHostId,
            type: "local_path",
            path: targetPath,
          },
        });
        projectId = created.id;
        existingByPath.set(normalizedTarget, projectId);
        await room.sdk.projects
          .update({ projectId, gitRemoteUrl: item.spec.cloneUrl })
          .catch(() => undefined);
      }

      db.updateProjectProfile({
        projectId,
        name: item.desiredName,
        sourcePath: targetPath,
        gitRemoteUrl: item.spec.cloneUrl,
        hidden: false,
        ...(input.autonomyMode ? { autonomyMode: input.autonomyMode } : {}),
      });

      if (mode === "linked") {
        linkedCount += 1;
        results.push({
          fullName: item.spec.fullName,
          name: item.desiredName,
          targetPath,
          status: "linked_existing",
          projectId,
          message: "Linked existing local clone.",
        });
      } else {
        importedCount += 1;
        results.push({
          fullName: item.spec.fullName,
          name: item.desiredName,
          targetPath,
          status: "imported",
          projectId,
          message: "Cloned and registered as project.",
        });
      }
    } catch (err) {
      failedCount += 1;
      results.push({
        fullName: item.spec.fullName,
        name: item.desiredName,
        targetPath,
        status: "failed",
        projectId: null,
        message: redactError(err),
      });
    }
  }

  try {
    const synced = await room.sdk.projects.list({ includePersonal: false });
    db.syncProjects(synced);
  } catch {
    // Best-effort sync.
  }

  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: null,
    kind: "github_projects_imported",
    summary: `GitHub import finished: ${importedCount} imported, ${linkedCount} linked, ${skippedCount} skipped, ${failedCount} failed.`,
  });

  return {
    results,
    importedCount,
    linkedCount,
    skippedCount,
    failedCount,
  };
}
