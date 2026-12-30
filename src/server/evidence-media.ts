import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { constants as fsConstants, realpathSync } from "node:fs";
import { mkdir, open, readdir, realpath, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileError } from "../shared/file-errors";
import type { ExecutiveCenterDb } from "./db";
import { isSafeProjectSvg } from "./project-icons";

export const EVIDENCE_TEXT_MAX_BYTES = 512 * 1024;
export const EVIDENCE_CACHE_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const EVIDENCE_CACHE_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
export const EVIDENCE_CACHE_PRUNE_TARGET_BYTES = 212 * 1024 * 1024;

export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "ico", "avif", "bmp"]);
export const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
export const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "m4a", "flac"]);
export const TEXT_REPORT_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "json",
  "jsonl",
  "log",
  "patch",
  "diff",
  "csv",
  "yml",
  "yaml",
  "xml",
  "html",
]);
export const CODE_PREVIEW_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "dart",
  "css",
  "scss",
  "sql",
  "sh",
  "ps1",
  "kt",
  "swift",
  "go",
  "rs",
  "c",
  "cpp",
  "h",
  "java",
  "toml",
  "ini",
  "gradle",
  "xml",
  "svg",
]);
export const SAFE_OPEN_EXTENSIONS = new Set([
  ...[...IMAGE_EXTENSIONS].filter((e) => e !== "svg"),
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  "pdf",
  "md",
  "markdown",
  "txt",
  "json",
  "jsonl",
  "log",
  "csv",
  "patch",
  "diff",
]);

export const MEDIA_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  pdf: "application/pdf",
};

export function extractFileExtension(filePath: string): string {
  return path.extname(filePath).replace(/^\./, "").toLowerCase();
}

const WIN_RESERVED_DEV_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isSafeAbsoluteLocalPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  // Block all UNC, mixed-slash UNC, and Windows device prefixes (\\, //, /\, \/).
  if (/^[\\/]{2}/.test(trimmed)) return false;
  // Block drive-relative Windows paths (\foo) that lack a drive letter.
  if (/^\\/.test(trimmed)) return false;
  // Reject lexical parent traversal segments everywhere.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    // Reject Windows Alternate Data Streams (`:stream` / `::$DATA`) after drive prefix.
    if (trimmed.slice(2).includes(":")) return false;
    const segments = trimmed.slice(3).split(/[\\/]+/);
    if (segments.some((seg) => seg && WIN_RESERVED_DEV_RE.test(seg))) return false;
    return true;
  }
  // On Windows, reject bare leading-slash paths (`/foo:stream`, `/con.txt`) to prevent ADS/device bypass.
  if (trimmed.startsWith("/")) {
    if (process.platform === "win32") return false;
    const segments = trimmed.slice(1).split(/[\\/]+/);
    if (segments.some((seg) => seg && (seg.includes(":") || WIN_RESERVED_DEV_RE.test(seg)))) {
      return false;
    }
    return path.isAbsolute(trimmed);
  }
  return path.isAbsolute(trimmed);
}

function normalizeForPlatform(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.win32.normalize(trimmed.replaceAll("/", "\\"));
  }
  return path.normalize(trimmed);
}

export function parseByteRangeHeader(
  header: string,
  size: number,
): { start: number; end: number } | "invalid" | null {
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (size <= 0) return "invalid";

  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return "invalid";

  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";

  if (rawStart === "") {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "invalid";
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0 || start >= size) return "invalid";
  if (rawEnd === "") return { start, end: size - 1 };

  const end = Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Streams local image/video/audio/PDF files with HTTP 206 Byte-Range support.
 * Rejects UNC, relative, or null-byte paths and sandboxes SVG responses.
 */
export type EvidencePathPolicy = {
  allowedRoots?: readonly string[];
  allowedExactFiles?: readonly string[];
  evidenceCacheRoot?: string | null;
  stableRoots?: readonly string[];
  rootsPreResolved?: boolean;
};

const ALWAYS_SENSITIVE_PATH_SEG_RE =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.claude|\.codex|\.cursor|\.config[\\/](?:gh|gcloud|git)|user data|firefox[\\/]profiles)(?:[\\/]|$)/i;
const GUI_CLOUDROOM_SEG_RE = /(?:^|\/)\.gui-cloudroom(?:\/|$)/i;
const GEMINI_SEG_RE = /(?:^|\/)\.gemini(?:\/|$)/i;
const SAFE_PLUGIN_DATA_RE =
  /(?:^|\/)\.gui-cloudroom\/plugins\/(?:executive|command)-center\/(?:references|browser-evidence|evidence-cache)\/[^/]/i;
const SAFE_CLOUDROOM_WORKTREE_RE =
  /(?:^|\/)\.gui-cloudroom\/plugins\/environment-git-worktree\/host-data\/worktrees\/[^/]+\/.+/i;
const SAFE_GEMINI_BRAIN_RE =
  /(?:^|\/)\.gemini\/(?:antigravity|antigravity-cli)\/brain\/[a-z0-9_-]{8,}\/.+/i;
const GEMINI_SYSTEM_SUB_RE = /(?:^|\/)\.system_generated(?:\/|$)/i;
const GEMINI_SCRATCH_SUB_RE = /(?:^|\/)scratch(?:\/|$)/i;
const SENSITIVE_GIT_FILE_RE =
  /(?:^|[\\/])\.git[\\/](?:config|credentials|(?:worktrees|modules)[\\/][^\\/]+[\\/]config)$/i;
/** File names (without their folder) that hold keys, passwords or logins. */
const SENSITIVE_BASENAMES = [
  // Environment files and local settings of build tools
  String.raw`\.env(?:[^a-z].*)?|\.envrc|\.dev\.vars(?:\..+)?`,
  String.raw`.+\.env(?:\.(?:local|prod(?:uction)?|dev(?:elopment)?|staging|test|bak|backup|old))?`,
  String.raw`env\.(?:txt|local|prod(?:uction)?|dev(?:elopment)?|staging|bak|backup|old)`,
  String.raw`(?:gradle|local|key|keystore|signing)\.properties`,
  String.raw`(?:appsettings.*|local\.settings|settings(?:\.local)?)\.json|wp-config(?!-sample).*\.php`,
  // Logins of command line tools, package registries and servers
  String.raw`\.npmrc|\.pypirc|\.yarnrc(?:\.yml)?|[._]netrc|\.pgpass|pgpass\.conf|\.my(?:login)?\.cnf`,
  String.raw`\.gitconfig|\.git-credentials|\.s3cfg|\.boto|\.dockercfg|\.terraformrc|terraform\.rc|\.sentryclirc|\.clasprc\.json`,
  String.raw`\.?htpasswd|\.ftp(?:config|pass)|sftp(?:-config)?\.json|(?:sitemanager|recentservers)\.xml|\.?vault[-_](?:pass|token)(?:\.txt)?`,
  String.raw`\.(?:bash|zsh|python|node_repl|mysql|psql|irb|rediscli)_history|hosts\.yml`,
  // Keys of services and accounts
  String.raw`auth\.(?:json|toml)|tokens?\.json|oauth.*\.json|adc\.json|credentials\.json|secrets?\.(?:json|ya?ml|toml)`,
  String.raw`.*firebase-adminsdk.*\.json|.*service[-_]?account.*\.json|google-services\.json|googleservice-info.*\.plist|pc-api-\d.*\.json`,
  String.raw`(?:.*[-_.])?api[-_]?keys?\.(?:json|txt|csv|ya?ml)|.*[-_.]key\.(?:json|txt)|(?:rootkey|.*access_?keys?)\.csv`,
  String.raw`kubeconfig(?!.*\.(?:[cm]?[jt]sx?|go|py|rs|java|kt|cs|rb|md)$).*|.*[-_.]kubeconfig|terraform\.tfstate(?:\..+)?|.*\.tfvars(?:\.json)?`,
  String.raw`(?:.+_|id_)(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:.*[-_.])?deploy[-_]?key(?:\.(?:pub|txt))?|adbkey(?:\.pub)?`,
  String.raw`.*(?:recovery|backup)[-_ ]?codes.*\.txt|wallet\.dat`,
  // Data of browsers, of agents and of Cloudroom itself
  String.raw`local state|login data(?: for account)?|web data|cookies(?:\.txt)?|logins\.json`,
  String.raw`\.?mcp(?:[_-]config)?\.json|claude_desktop_config\.json|transcript(?:_full)?\.jsonl|\.metadata\.json`,
  String.raw`cloudroom\.(?:db|json)(?:-(?:wal|shm))?|data\.db(?:-(?:wal|shm))?`,
];
const SENSITIVE_BASENAME_RE = new RegExp(`^(?:${SENSITIVE_BASENAMES.join("|")})$`, "i");
const SENSITIVE_EXT_RE =
  /\.(?:pem|key|p8|pk8|p12|pfx|pvk|snk|jwk|keystore|jks|keychain(?:-db)?|kdbx?|ppk|ovpn|gpg|mobileprovision|publishsettings|sqlite|sqlite3|db|db-wal|db-shm|tfstate|tfvars)$/i;
const SENSITIVE_TOKEN_RE =
  /(?:^|[^a-z0-9])(?:secrets?|credentials?|apikeys?|api_keys?|private_keys?|access_keys?|auth_tokens?)(?:[^a-z0-9]|$)/i;
/** Not for pictures and videos: "forgot-password.png" shows a page of the app. */
const PASSWORD_TOKEN_RE =
  /(?:^|[^a-z0-9])(?:passwords?|passwds?)(?:[^a-z0-9]|$)|كلم(?:ة|ات)[\s_-]*(?:ال)?(?:سر|مرور)(?![\u0621-\u064a])/i;
const SAFE_DELIVERABLE_EXTENSIONS = new Set([
  "apk",
  "aab",
  "zip",
  "7z",
  "exe",
  "msi",
  "dmg",
  "ipa",
]);
const NON_SVG_VISUAL_MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "avif",
  "bmp",
  "mp4",
  "webm",
  "mov",
  "m4v",
  "ogv",
]);
const BLOCKED_APPDATA_LOCAL_APP_RE =
  /^(?:google|microsoft|mozilla|bravesoftware|chromium|opera.*|vivaldi|packages|programs|postman|jetbrains|docker|github.*|onedrive|npm-cache|pip|cloud.*|azure.*|aws.*|1password.*|bitwarden.*|keepass.*|slack|discord|telegram.*|whatsapp.*|user data|profiles|vscode.*|code|electron.*|anthropic.*|openai.*|cursor.*|antigravity.*|cloudroom.*|temp)$/i;

function isCacheableEvidenceExtension(ext: string): boolean {
  return (
    IMAGE_EXTENSIONS.has(ext) ||
    VIDEO_EXTENSIONS.has(ext) ||
    AUDIO_EXTENSIONS.has(ext) ||
    TEXT_REPORT_EXTENSIONS.has(ext) ||
    ext === "pdf"
  );
}

export function isSafeArtifactExtension(ext: string): boolean {
  return isCacheableEvidenceExtension(ext) || SAFE_DELIVERABLE_EXTENSIONS.has(ext);
}

function hasParentTraversal(normSlash: string): boolean {
  return /(?:^|\/)\.\.(?:\/|$)/.test(normSlash);
}

export function isSensitiveLocalFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").trim();
  if (!norm || norm.includes("\0") || hasParentTraversal(norm)) return true;
  if (ALWAYS_SENSITIVE_PATH_SEG_RE.test(norm)) return true;
  const rawBase = path.basename(norm).trim();
  // Strip any Windows ADS suffix (`file::$DATA`) as defense-in-depth.
  const base = rawBase.replace(/:.*$/, "").trim();
  if (!base) return true;
  if (SENSITIVE_GIT_FILE_RE.test(norm)) return true;
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (SENSITIVE_TOKEN_RE.test(base)) return true;
  if (PASSWORD_TOKEN_RE.test(base) && !NON_SVG_VISUAL_MEDIA_EXTENSIONS.has(extractFileExtension(base))) return true;

  if (GUI_CLOUDROOM_SEG_RE.test(norm)) {
    const inSafePluginData = SAFE_PLUGIN_DATA_RE.test(norm);
    const inSafeWorktree = SAFE_CLOUDROOM_WORKTREE_RE.test(norm);
    if (!inSafePluginData && !inSafeWorktree) return true;
  }

  if (GEMINI_SEG_RE.test(norm)) {
    if (!SAFE_GEMINI_BRAIN_RE.test(norm)) return true;
    if (GEMINI_SYSTEM_SUB_RE.test(norm)) return true;
    const ext = extractFileExtension(base);
    if (GEMINI_SCRATCH_SUB_RE.test(norm)) {
      if (!NON_SVG_VISUAL_MEDIA_EXTENSIONS.has(ext)) return true;
    } else if (!isCacheableEvidenceExtension(ext)) {
      return true;
    }
  }

  return false;
}

export function isPathInsideRoots(
  targetPath: string,
  roots: readonly string[] | undefined,
  rootsPreResolved = false,
): boolean {
  if (!Array.isArray(roots) || roots.length === 0) return false;
  const targetCmp = canonicalForCompare(targetPath);
  const isWinTarget = /^[a-z]:\\/.test(targetCmp);
  const sep = isWinTarget ? "\\" : "/";
  for (const root of roots) {
    if (!root) continue;
    const candidates = rootsPreResolved
      ? [canonicalForCompare(root)]
      : expandRootCandidates(root);
    for (const rootCmp of candidates) {
      if (targetCmp === rootCmp || targetCmp.startsWith(rootCmp + sep)) {
        return true;
      }
    }
  }
  return false;
}

export function isSafeExternalWorkerArtifactPath(
  filePath: string,
  extraAllowedDirs?: readonly string[],
): boolean {
  const norm = filePath.replaceAll("\\", "/").trim();
  if (!norm || hasParentTraversal(norm)) return false;
  if (!isSafeAbsoluteLocalPath(filePath) || isSensitiveLocalFile(filePath)) return false;
  const ext = extractFileExtension(filePath);
  if (!isSafeArtifactExtension(ext)) return false;
  if (
    SAFE_GEMINI_BRAIN_RE.test(norm) &&
    !GEMINI_SYSTEM_SUB_RE.test(norm) &&
    (GEMINI_SCRATCH_SUB_RE.test(norm)
      ? NON_SVG_VISUAL_MEDIA_EXTENSIONS.has(ext)
      : isCacheableEvidenceExtension(ext))
  ) {
    return true;
  }
  if (SAFE_CLOUDROOM_WORKTREE_RE.test(norm)) return true;
  if (SAFE_PLUGIN_DATA_RE.test(norm)) return true;
  if (extraAllowedDirs && extraAllowedDirs.length > 0 && isPathInsideRoots(filePath, extraAllowedDirs)) {
    return true;
  }
  // Plugin-owned temp subfolder only for general artifacts; general os.tmpdir() only for non-SVG visual media.
  if (isPathInsideRoots(filePath, [os.tmpdir()])) {
    const tmpRel = norm.slice(os.tmpdir().replaceAll("\\", "/").replace(/\/+$/, "").length + 1);
    if (/^cloudroom-(?:executive|command)-center-/i.test(tmpRel)) return true;
    return NON_SVG_VISUAL_MEDIA_EXTENSIONS.has(ext);
  }
  // AppData/Local/*: NEVER allow configs/text/json/logs/svg — ONLY non-SVG visual media outside blocked app/browser/system dirs.
  const appDataMatch = /^[A-Za-z]:\/Users\/[^/]+\/AppData\/Local\/([^/]+)\/.+/i.exec(norm);
  if (appDataMatch) {
    const appDir = appDataMatch[1] ?? "";
    if (!appDir || BLOCKED_APPDATA_LOCAL_APP_RE.test(appDir)) return false;
    return NON_SVG_VISUAL_MEDIA_EXTENSIONS.has(ext);
  }
  return false;
}

export function getCachedEvidenceFilePath(
  cacheRoot: string,
  rawPath: string,
): string | null {
  if (!cacheRoot || !rawPath) return null;
  const ext = extractFileExtension(rawPath);
  if (!isCacheableEvidenceExtension(ext)) return null;
  const canon = canonicalForCompare(rawPath);
  if (!canon) return null;
  const hash = crypto.createHash("sha256").update(canon).digest("hex").slice(0, 32);
  return path.join(cacheRoot, `evc_${hash}.${ext}`);
}

export function resolveEvidenceCacheRoot(db: ExecutiveCenterDb): string {
  const dbPath = db.getDbFilePath();
  const baseDir =
    dbPath && dbPath !== ":memory:"
      ? path.dirname(path.resolve(dbPath))
      : path.join(os.tmpdir(), "cloudroom-executive-center-evidence-cache");
  return path.join(baseDir, "evidence-cache");
}

const ORPHAN_TMP_MAX_AGE_MS = 5 * 60_000;

export async function pruneEvidenceCacheDir(
  cacheRoot: string,
  maxBytes = EVIDENCE_CACHE_MAX_TOTAL_BYTES,
  targetBytes = EVIDENCE_CACHE_PRUNE_TARGET_BYTES,
): Promise<{ removedFiles: number; removedTmp: number }> {
  let removedFiles = 0;
  let removedTmp = 0;
  try {
    const nowMs = Date.now();
    const names = await readdir(cacheRoot);
    const entries: Array<{ fullPath: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      if (!name.startsWith("evc_")) continue;
      const fullPath = path.join(cacheRoot, name);
      if (name.endsWith(".tmp")) {
        try {
          const st = await stat(fullPath);
          if (st.isFile() && nowMs - st.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) {
            await unlink(fullPath);
            removedTmp += 1;
          }
        } catch {
          // Ignore vanished tmp file.
        }
        continue;
      }
      try {
        const st = await stat(fullPath);
        if (!st.isFile()) continue;
        entries.push({ fullPath, size: st.size, mtimeMs: st.mtimeMs });
        total += st.size;
      } catch {
        // Ignore vanished entries during pruning.
      }
    }
    if (total <= maxBytes) return { removedFiles, removedTmp };
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (total <= targetBytes) break;
      try {
        await unlink(item.fullPath);
        total -= item.size;
        removedFiles += 1;
      } catch {
        // Ignore concurrent deletion.
      }
    }
  } catch {
    // Cache directory may not exist yet or be temporarily busy.
  }
  return { removedFiles, removedTmp };
}

const inFlightMirrors = new Map<string, Promise<string | null>>();
const MAX_CONCURRENT_MIRRORS = 3;
const MAX_MIRROR_QUEUE_SIZE = 128;
let activeMirrorWrites = 0;
const mirrorQueue: Array<() => void> = [];

async function acquireMirrorSlot(): Promise<boolean> {
  if (activeMirrorWrites < MAX_CONCURRENT_MIRRORS) {
    activeMirrorWrites += 1;
    return true;
  }
  if (mirrorQueue.length >= MAX_MIRROR_QUEUE_SIZE) {
    return false;
  }
  await new Promise<void>((resolve) => mirrorQueue.push(resolve));
  activeMirrorWrites += 1;
  return true;
}

function releaseMirrorSlot(): void {
  activeMirrorWrites = Math.max(0, activeMirrorWrites - 1);
  const next = mirrorQueue.shift();
  if (next) next();
}

export async function mirrorExternalEvidenceFile(
  sourcePath: string,
  opts: {
    cacheRoot: string;
    lookupPath?: string;
    stableRoots?: readonly string[];
    maxFileBytes?: number;
    maxCacheBytes?: number;
    pruneTargetBytes?: number;
  },
): Promise<string | null> {
  if (!opts.cacheRoot || !isSafeAbsoluteLocalPath(sourcePath) || isSensitiveLocalFile(sourcePath)) {
    return null;
  }
  const normalizedSource = normalizeForPlatform(sourcePath);
  const keyPath = opts.lookupPath ? normalizeForPlatform(opts.lookupPath) : normalizedSource;
  const maxFileBytes = opts.maxFileBytes ?? EVIDENCE_CACHE_MAX_FILE_BYTES;
  const dest = getCachedEvidenceFilePath(opts.cacheRoot, keyPath);
  if (!dest) return null;
  const existingPromise = inFlightMirrors.get(dest);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<string | null> => {
    const gotSlot = await acquireMirrorSlot();
    if (!gotSlot) return null;
    let tmpPath: string | null = null;
    try {
      const real = await realpath(normalizedSource);
      if (isSensitiveLocalFile(real)) return null;
      if (isPathInsideRoots(real, [opts.cacheRoot, ...(opts.stableRoots ?? [])])) {
        return null;
      }
      const keyExt = extractFileExtension(keyPath);
      const ext = extractFileExtension(real);
      if (!isCacheableEvidenceExtension(ext) || keyExt !== ext) return null;

      const readRes = await readBoundedFileNoFollow(real, maxFileBytes);
      if (!readRes.ok || readRes.truncated || readRes.size <= 0) return null;
      const srcStat = await stat(real);

      try {
        const existingStat = await stat(dest);
        if (existingStat.isFile() && existingStat.size === srcStat.size && existingStat.mtimeMs >= srcStat.mtimeMs) {
          if (Date.now() - existingStat.mtimeMs > 60 * 60_000) {
            const now = new Date();
            await utimes(dest, now, now).catch(() => undefined);
          }
          return dest;
        }
      } catch {
        // Cache entry does not exist yet.
      }

      await mkdir(opts.cacheRoot, { recursive: true });
      tmpPath = `${dest}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await writeFile(tmpPath, readRes.buf);
      await rename(tmpPath, dest);
      tmpPath = null;
      const maxCacheBytes = opts.maxCacheBytes ?? EVIDENCE_CACHE_MAX_TOTAL_BYTES;
      const pruneTarget =
        opts.pruneTargetBytes ??
        Math.min(maxCacheBytes, Math.floor(maxCacheBytes * 0.85));
      await pruneEvidenceCacheDir(opts.cacheRoot, maxCacheBytes, pruneTarget);
      return dest;
    } catch {
      if (tmpPath) {
        await unlink(tmpPath).catch(() => undefined);
      }
      return null;
    } finally {
      releaseMirrorSlot();
      inFlightMirrors.delete(dest);
    }
  })();

  inFlightMirrors.set(dest, task);
  return task;
}

export function scheduleMirrorExternalEvidenceFile(
  sourcePath: string,
  policy?: EvidencePathPolicy,
): void {
  if (!policy?.evidenceCacheRoot) return;
  if (!isSafeAbsoluteLocalPath(sourcePath) || isSensitiveLocalFile(sourcePath)) return;
  if (isPathInsideRoots(sourcePath, [policy.evidenceCacheRoot, ...(policy.stableRoots ?? [])])) {
    return;
  }
  void mirrorExternalEvidenceFile(sourcePath, {
    cacheRoot: policy.evidenceCacheRoot,
    stableRoots: policy.stableRoots,
  }).catch(() => undefined);
}

export async function resolveCachedEvidenceFallback(
  normalizedTarget: string,
  policy?: EvidencePathPolicy,
): Promise<{ real: string; info: Awaited<ReturnType<typeof stat>> } | null> {
  if (!policy?.evidenceCacheRoot) return null;
  const cached = getCachedEvidenceFilePath(policy.evidenceCacheRoot, normalizedTarget);
  if (!cached) return null;
  try {
    const real = await realpath(cached);
    if (isSensitiveLocalFile(real) || !isPathInsideRoots(real, [policy.evidenceCacheRoot])) {
      return null;
    }
    const info = await stat(real);
    if (!info.isFile()) return null;
    return { real, info };
  } catch {
    return null;
  }
}

function canonicalForCompare(raw: string): string {
  const normalized = normalizeForPlatform(raw);
  return /^[A-Za-z]:\\/.test(normalized)
    ? normalized.replace(/[\\]+$/, "").toLowerCase()
    : normalized.replace(/\/+$/, "");
}

function expandRootCandidates(root: string): string[] {
  const out = [canonicalForCompare(root)];
  try {
    const resolved = canonicalForCompare(realpathSync(normalizeForPlatform(root)));
    if (!out.includes(resolved)) out.push(resolved);
  } catch {
    // Keep lexical root fallback.
  }
  return out;
}

/**
 * Ensures resolved file paths are never sensitive secrets and, when a policy
 * specifies `allowedRoots` or `allowedExactFiles`, stay strictly inside them.
 * Resolves `allowedRoots` via `realpathSync` so macOS `/var` -> `/private/var` works.
 */
export function isPathWithinPolicy(
  realTarget: string,
  policy?: EvidencePathPolicy,
): boolean {
  if (isSensitiveLocalFile(realTarget)) return false;
  if (!policy) return true;
  const hasRoots = Array.isArray(policy.allowedRoots) && policy.allowedRoots.length > 0;
  const hasExact =
    Array.isArray(policy.allowedExactFiles) && policy.allowedExactFiles.length > 0;
  if (!hasRoots && !hasExact) return false;

  const targetCmp = canonicalForCompare(realTarget);
  if (hasRoots && isPathInsideRoots(realTarget, policy.allowedRoots, policy.rootsPreResolved === true)) {
    return true;
  }
  if (hasExact) {
    // Compare exact pre-approved canonical paths WITHOUT re-resolving symlinks at request time.
    for (const exact of policy.allowedExactFiles!) {
      if (!exact) continue;
      if (canonicalForCompare(exact) === targetCmp) return true;
    }
  }
  return false;
}

async function readBoundedFileNoFollow(
  realPath: string,
  maxBytes: number,
): Promise<{ ok: true; size: number; truncated: boolean; buf: Buffer } | { ok: false; reason: "not_file" | "io" }> {
  const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  const fh = await open(realPath, openFlags);
  try {
    const info = await fh.stat();
    if (!info.isFile()) return { ok: false, reason: "not_file" };
    const truncated = info.size > maxBytes;
    const toRead = Math.min(info.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return { ok: true, size: info.size, truncated, buf: offset === toRead ? buf : buf.subarray(0, offset) };
  } finally {
    await fh.close();
  }
}

export async function buildEvidenceMediaResponse(
  request: Request,
  rawPath: string | undefined,
  policy?: EvidencePathPolicy,
): Promise<Response> {
  if (!rawPath || !isSafeAbsoluteLocalPath(rawPath)) {
    return jsonResponse(400, { ok: false, error: "Valid absolute local path required" });
  }
  const normalizedTarget = normalizeForPlatform(rawPath);
  if (!isPathWithinPolicy(normalizedTarget, policy)) {
    return jsonResponse(403, { ok: false, error: "Path outside allowed project roots" });
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  let servedFromCache = false;
  try {
    real = await realpath(normalizedTarget);
    info = await stat(real);
  } catch {
    const fallback = await resolveCachedEvidenceFallback(normalizedTarget, policy);
    if (!fallback) {
      return jsonResponse(404, { ok: false, error: "Evidence media file not found" });
    }
    real = fallback.real;
    info = fallback.info;
    servedFromCache = true;
  }

  if (!info.isFile()) {
    return jsonResponse(404, { ok: false, error: "Target is not a file" });
  }
  if (!servedFromCache && !isPathWithinPolicy(real, policy)) {
    return jsonResponse(403, { ok: false, error: "Path outside allowed project roots" });
  }

  const ext = extractFileExtension(real);
  if (
    !IMAGE_EXTENSIONS.has(ext) &&
    !VIDEO_EXTENSIONS.has(ext) &&
    !AUDIO_EXTENSIONS.has(ext) &&
    ext !== "pdf"
  ) {
    return jsonResponse(403, { ok: false, error: "Unsupported media file extension" });
  }

  if (!servedFromCache) {
    scheduleMirrorExternalEvidenceFile(normalizedTarget, policy);
  }

  const mimeType = MEDIA_MIME_TYPES[ext] ?? "application/octet-stream";
  const isHead = request.method.toUpperCase() === "HEAD";
  const size = Number(info.size);
  const etag = `W/"${size}-${Math.trunc(Number(info.mtimeMs))}"`;

  let svgBytes: Buffer | null = null;
  if (ext === "svg") {
    try {
      const readRes = await readBoundedFileNoFollow(real, 2 * 1024 * 1024);
      if (!readRes.ok || readRes.truncated || !isSafeProjectSvg(readRes.buf)) {
        return jsonResponse(400, { ok: false, error: "SVG contains disallowed active content" });
      }
      svgBytes = readRes.buf;
    } catch {
      return jsonResponse(404, { ok: false, error: "SVG file not accessible" });
    }
  }

  const headers = new Headers({
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-cache",
    "ETag": etag,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  if (servedFromCache) {
    headers.set("X-CC-Evidence-Source", "cache");
  }

  const rangeHeader = request.headers.get("range");
  if (!rangeHeader && request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  if (svgBytes !== null) {
    headers.set("Content-Length", String(svgBytes.byteLength));
    if (isHead) return new Response(null, { status: 200, headers });
    return new Response(new Uint8Array(svgBytes), { status: 200, headers });
  }

  const openNoFollowStream = async (range?: { start: number; end: number }): Promise<ReadableStream | null> => {
    const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    try {
      const fh = await open(real, flags);
      const nodeStream = fh.createReadStream(range ? { start: range.start, end: range.end } : undefined);
      const closeHandle = () => {
        void fh.close().catch(() => undefined);
      };
      nodeStream.once("error", closeHandle);
      nodeStream.once("close", closeHandle);
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new ReadableStream({
        start(controller) {
          const reader = webStream.getReader();
          const pump = (): void => {
            reader.read().then(
              ({ done, value }) => {
                if (done) {
                  closeHandle();
                  controller.close();
                  return;
                }
                controller.enqueue(value);
                pump();
              },
              (err) => {
                closeHandle();
                controller.error(err);
              },
            );
          };
          pump();
        },
        cancel() {
          nodeStream.destroy();
          closeHandle();
        },
      });
    } catch {
      return null;
    }
  };

  if (rangeHeader) {
    const parsed = parseByteRangeHeader(rangeHeader, size);
    if (parsed === "invalid") {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    if (parsed) {
      headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${size}`);
      headers.set("Content-Length", String(parsed.end - parsed.start + 1));
      if (isHead) return new Response(null, { status: 206, headers });
      const stream = await openNoFollowStream({ start: parsed.start, end: parsed.end });
      if (!stream) return jsonResponse(404, { ok: false, error: "Evidence media file not accessible" });
      return new Response(stream, { status: 206, headers });
    }
  }

  headers.set("Content-Length", String(size));
  if (isHead) return new Response(null, { status: 200, headers });
  const stream = await openNoFollowStream();
  if (!stream) return jsonResponse(404, { ok: false, error: "Evidence media file not accessible" });
  return new Response(stream, { status: 200, headers });
}

/** Why the policy refuses a path: it may hold secrets, or it lies outside the project folders. */
function refusedPathError(target: string): string {
  return isSensitiveLocalFile(target)
    ? fileError("FILE_PROTECTED", "Sensitive file blocked.")
    : fileError("FILE_OUTSIDE_PROJECTS", "Path outside allowed project roots.");
}

/**
 * Reads local text/report evidence safely (<= 512 KiB, non-binary).
 */
export async function buildEvidenceTextResponse(
  rawPath: string | undefined,
  policy?: EvidencePathPolicy,
): Promise<Response> {
  if (!rawPath || !isSafeAbsoluteLocalPath(rawPath)) {
    return jsonResponse(400, {
      ok: false,
      error: fileError("FILE_PATH_INVALID", "Valid absolute local path required"),
    });
  }
  const normalizedTarget = normalizeForPlatform(rawPath);
  if (!isPathWithinPolicy(normalizedTarget, policy)) {
    return jsonResponse(403, { ok: false, error: refusedPathError(normalizedTarget) });
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  let servedFromCache = false;
  try {
    real = await realpath(normalizedTarget);
    info = await stat(real);
  } catch {
    const fallback = await resolveCachedEvidenceFallback(normalizedTarget, policy);
    if (!fallback) {
      return jsonResponse(404, {
        ok: false,
        error: fileError("FILE_NOT_FOUND", "Report file not found"),
      });
    }
    real = fallback.real;
    info = fallback.info;
    servedFromCache = true;
  }

  if (!info.isFile()) {
    return jsonResponse(400, {
      ok: false,
      error: fileError("FILE_TYPE_NOT_SHOWN", "Target is not a file"),
    });
  }
  if (!servedFromCache && !isPathWithinPolicy(real, policy)) {
    return jsonResponse(403, { ok: false, error: refusedPathError(real) });
  }

  const ext = extractFileExtension(real);
  if (!TEXT_REPORT_EXTENSIONS.has(ext)) {
    return jsonResponse(403, {
      ok: false,
      error: fileError("FILE_TYPE_NOT_SHOWN", "File type not allowed for text preview"),
    });
  }

  if (!servedFromCache) {
    scheduleMirrorExternalEvidenceFile(normalizedTarget, policy);
  }

  let truncated = false;
  let sizeBytes = info.size;
  let buf: Buffer;
  try {
    const readRes = await readBoundedFileNoFollow(real, EVIDENCE_TEXT_MAX_BYTES);
    if (!readRes.ok) {
      return jsonResponse(400, {
        ok: false,
        error: fileError("FILE_TYPE_NOT_SHOWN", "Target is not a file"),
      });
    }
    sizeBytes = readRes.size;
    truncated = readRes.truncated;
    buf = readRes.buf;
  } catch {
    return jsonResponse(500, {
      ok: false,
      error: fileError("FILE_UNREADABLE", "Could not read report file"),
    });
  }

  if (buf.includes(0)) {
    return jsonResponse(415, {
      ok: false,
      error: fileError("FILE_TYPE_NOT_SHOWN", "Binary file cannot be previewed as text"),
    });
  }

  return jsonResponse(200, {
    ok: true,
    path: real,
    name: path.basename(real),
    ext,
    sizeBytes,
    truncated,
    text: buf.toString("utf8"),
  });
}

export type LocalOpenResult = {
  ok: boolean;
  action: "open" | "reveal";
  error?: string;
};

/** From this length on Explorer shows the Documents or Desktop folder instead and reports nothing. */
const EXPLORER_MAX_PATH = 260;

/**
 * Explorer splits its command line at commas and shows the Documents folder for a path it cannot
 * read, so callers quote the path themselves (a Windows path cannot contain a quote).
 */
function runExplorer(commandLine: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      "explorer.exe",
      [commandLine],
      { timeout: 10_000, windowsVerbatimArguments: true },
      (err) => {
        // explorer.exe exits with code 1 even when it showed the folder.
        if (!err || Number((err as { code?: unknown }).code) === 1) resolve();
        else reject(err);
      },
    );
  });
}

/**
 * Opens safe media/report files in the default app, or safely reveals packages/executables
 * (such as `.apk`, `.zip`, `.exe`) in Explorer/Finder without ever executing them.
 */
export async function openOrRevealLocalAsset(
  rawPath: string,
  reveal = false,
  platform: NodeJS.Platform = process.platform,
  policy?: EvidencePathPolicy,
): Promise<LocalOpenResult> {
  if (!isSafeAbsoluteLocalPath(rawPath)) {
    return {
      ok: false,
      action: "reveal",
      error: fileError("FILE_PATH_INVALID", "Path must be an absolute local path."),
    };
  }
  const normalizedTarget = normalizeForPlatform(rawPath);
  if (!isPathWithinPolicy(normalizedTarget, policy)) {
    return { ok: false, action: "reveal", error: refusedPathError(normalizedTarget) };
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  let servedFromCache = false;
  try {
    real = await realpath(normalizedTarget);
    info = await stat(real);
  } catch {
    const fallback = await resolveCachedEvidenceFallback(normalizedTarget, policy);
    if (!fallback) {
      return {
        ok: false,
        action: "reveal",
        error: fileError("FILE_NOT_FOUND", "File not found on disk."),
      };
    }
    real = fallback.real;
    info = fallback.info;
    servedFromCache = true;
  }
  if (!servedFromCache && !isPathWithinPolicy(real, policy)) {
    return { ok: false, action: "reveal", error: refusedPathError(real) };
  }

  const ext = extractFileExtension(real);
  const isFolder = info.isDirectory();
  // On macOS an application is a folder (`Tool.app`), and opening it would start it.
  const isProgramFolder = isFolder && platform === "darwin" && ext !== "";
  const action: "open" | "reveal" =
    !reveal && !isProgramFolder && (isFolder || SAFE_OPEN_EXTENSIONS.has(ext)) ? "open" : "reveal";

  if (platform === "win32") {
    const winPath = path.win32.normalize(real.replaceAll("/", "\\"));
    if ((action === "reveal" || isFolder) && winPath.length >= EXPLORER_MAX_PATH) {
      return { ok: false, action };
    }
    if (action === "reveal") {
      await runExplorer(`/select,"${winPath}"`);
      return { ok: true, action };
    }
    if (isFolder) {
      // Never through a shell: asked for the folder `build`, it starts a `build.cmd` beside it.
      await runExplorer(`"${winPath}"`);
      return { ok: true, action };
    }

    await new Promise<void>((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:CC_OPEN_TARGET"],
        {
          timeout: 10_000,
          windowsHide: true,
          env: { ...process.env, CC_OPEN_TARGET: winPath },
        },
        (err) => (err ? reject(err) : resolve()),
      );
    });
    return { ok: true, action };
  }

  if (platform === "darwin") {
    await new Promise<void>((resolve, reject) => {
      execFile("/usr/bin/open", action === "reveal" ? ["-R", real] : [real], { timeout: 10_000 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    return { ok: true, action };
  }

  await new Promise<void>((resolve, reject) => {
    execFile("xdg-open", [action === "reveal" ? path.dirname(real) : real], { timeout: 10_000 }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
  return { ok: true, action };
}

/**
 * Safely opens an HTTP/HTTPS URL using the OS default browser (zero shell interpolation).
 */
export async function openExternalHttpUrl(
  rawUrl: string,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: fileError("LINK_NOT_A_WEB_PAGE", "Invalid URL.") };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      error: fileError("LINK_NOT_A_WEB_PAGE", "Only http:// and https:// URLs are allowed."),
    };
  }
  const safeHref = parsed.toString();

  try {
    if (platform === "win32") {
      await new Promise<void>((resolve, reject) => {
        execFile(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:CC_OPEN_URL"],
          {
            timeout: 10_000,
            windowsHide: true,
            env: { ...process.env, CC_OPEN_URL: safeHref },
          },
          (err) => (err ? reject(err) : resolve()),
        );
      });
    } else if (platform === "darwin") {
      await new Promise<void>((resolve, reject) => {
        execFile("/usr/bin/open", [safeHref], { timeout: 10_000 }, (err) =>
          err ? reject(err) : resolve(),
        );
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        execFile("xdg-open", [safeHref], { timeout: 10_000 }, (err) =>
          err ? reject(err) : resolve(),
        );
      });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err).slice(0, 160) };
  }
}

export type ChatFilePreviewResult = {
  ok: boolean;
  kind: "markdown" | "text" | "image" | "external" | "url";
  resolvedPath: string;
  resolvedUrl?: string;
  isDirectory?: boolean;
  revealOnly?: boolean;
  name: string;
  ext: string;
  line: number | null;
  text?: string;
  truncated?: boolean;
  mediaUrl?: string;
  error?: string;
};

export type ExtractedMarkdownLink = {
  label: string;
  normalizedLabel: string;
  href: string;
};

function normalizeLinkLabel(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/__([^_]*)__/g, "$1")
    .replace(/~~([^~]*)~~/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1")
    .replace(/_([^_]*)_/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findMatchingCloseParen(line: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripOptionalLinkTitle(dest: string): string {
  const trimmed = dest.trim();
  const quoted = /^(.+?)\s+["'](?:\\.|[^"'])*["']$/.exec(trimmed);
  return (quoted ? quoted[1]! : trimmed).trim();
}

/**
 * Extracts inline Markdown links `[label](href)` and `[label](<href>)` from message
 * text, skipping fenced code blocks and image syntax `![alt](...)`.
 */
export function extractMarkdownLinksFromText(markdown: string): ExtractedMarkdownLink[] {
  if (!markdown || !markdown.includes("](")) return [];
  const results: ExtractedMarkdownLink[] = [];
  const lines = markdown.split(/\r?\n/);
  let fence: { char: string; len: number } | null = null;

  const MAX_EXTRACTED_LINKS = 200;
  const MAX_LINE_SCAN_LEN = 65_536;
  for (const line of lines) {
    if (results.length >= MAX_EXTRACTED_LINKS) break;
    if (line.length > MAX_LINE_SCAN_LEN) continue;
    const trimmedStart = line.replace(/^ {0,3}/, "");
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
    if (fence) {
      if (
        fenceMatch &&
        fenceMatch[1]![0] === fence.char &&
        fenceMatch[1]!.length >= fence.len &&
        trimmedStart.slice(fenceMatch[1]!.length).trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1]![0]!, len: fenceMatch[1]!.length };
      continue;
    }

    let i = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        let tickEnd = i;
        while (tickEnd < line.length && line[tickEnd] === "`") tickEnd += 1;
        const tickLen = tickEnd - i;
        const closing = line.indexOf("`".repeat(tickLen), tickEnd);
        i = closing !== -1 ? closing + tickLen : tickEnd;
        continue;
      }
      if (line[i] !== "[") {
        i += 1;
        continue;
      }
      if (i > 0 && line[i - 1] === "!") {
        i += 1;
        continue;
      }
      let depth = 1;
      let j = i + 1;
      while (j < line.length && depth > 0) {
        if (line[j] === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === "[") depth += 1;
        else if (line[j] === "]") depth -= 1;
        j += 1;
      }
      if (depth !== 0 || line[j] !== "(") {
        i += 1;
        continue;
      }
      const label = line.slice(i + 1, j - 1);
      const openParen = j;
      let destStart = openParen + 1;
      while (destStart < line.length && (line[destStart] === " " || line[destStart] === "\t")) {
        destStart += 1;
      }
      let href = "";
      let endIdx = -1;
      if (line[destStart] === "<") {
        const closeAngle = line.indexOf(">", destStart + 1);
        if (closeAngle !== -1) {
          let afterAngle = closeAngle + 1;
          while (afterAngle < line.length && (line[afterAngle] === " " || line[afterAngle] === "\t")) {
            afterAngle += 1;
          }
          if (line[afterAngle] === ")") {
            href = line.slice(destStart + 1, closeAngle).trim();
            endIdx = afterAngle;
          } else {
            const closeParen = findMatchingCloseParen(line, openParen);
            if (closeParen !== -1) {
              href = line.slice(destStart + 1, closeAngle).trim();
              endIdx = closeParen;
            }
          }
        }
      } else {
        const closeParen = findMatchingCloseParen(line, openParen);
        if (closeParen !== -1) {
          href = stripOptionalLinkTitle(line.slice(destStart, closeParen));
          endIdx = closeParen;
        }
      }

      if (endIdx !== -1 && href) {
        if (href.startsWith("<") && href.endsWith(">")) {
          href = href.slice(1, -1).trim();
        }
        const normalizedLabel = normalizeLinkLabel(label);
        if (normalizedLabel && href) {
          results.push({ label, normalizedLabel, href });
        }
        i = endIdx + 1;
        continue;
      }
      i += 1;
    }
  }

  return results;
}

function scoreContextOverlap(messageText: string, contextText: string): number {
  const normMsg = messageText.replace(/\s+/g, " ").trim().toLowerCase();
  const normCtx = contextText.replace(/\s+/g, " ").trim().toLowerCase();
  if (!normMsg || !normCtx) return 0;
  let score = 0;
  if (normMsg.includes(normCtx.slice(0, 80))) score += 50;
  const tokens = new Set(
    normCtx
      .split(/[^\p{L}\p{N}_]+/u)
      .filter((t) => t.length >= 2)
      .slice(0, 40),
  );
  for (const tok of tokens) {
    if (normMsg.includes(tok)) score += 1;
  }
  return score;
}

export type RecoveredChatLinkMatch = {
  href: string;
  fromThread: boolean;
};

/**
 * Recovers the original Markdown link destination for a link whose `href` was stripped
 * by React Markdown's `defaultUrlTransform` on a plugin surface.
 * Distinguishes actual matches found inside thread messages (`fromThread: true`)
 * from bare-text path fallbacks (`fromThread: false`).
 */
export function findRecoveredChatLinkMatch(
  messages: readonly string[],
  query: {
    linkText: string;
    messageContext?: string | null;
    occurrenceIndex?: number | null;
  },
): RecoveredChatLinkMatch | null {
  const normTarget = normalizeLinkLabel(query.linkText);
  if (!normTarget) return null;
  const lowerTarget = normTarget.toLowerCase();

  type Candidate = {
    msgIdx: number;
    score: number;
    matches: ExtractedMarkdownLink[];
  };
  const exactCandidates: Candidate[] = [];
  const ciCandidates: Candidate[] = [];

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
    const msg = messages[msgIdx] ?? "";
    const links = extractMarkdownLinksFromText(msg);
    if (links.length === 0) continue;
    const exact = links.filter((l) => l.normalizedLabel === normTarget);
    if (exact.length > 0) {
      exactCandidates.push({
        msgIdx,
        score: query.messageContext ? scoreContextOverlap(msg, query.messageContext) : 0,
        matches: exact,
      });
      continue;
    }
    const ci = links.filter((l) => l.normalizedLabel.toLowerCase() === lowerTarget);
    if (ci.length > 0) {
      ciCandidates.push({
        msgIdx,
        score: query.messageContext ? scoreContextOverlap(msg, query.messageContext) : 0,
        matches: ci,
      });
    }
  }

  const pool = exactCandidates.length > 0 ? exactCandidates : ciCandidates;
  if (pool.length > 0) {
    pool.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.msgIdx - b.msgIdx));
    const best = pool[0]!;
    const idx =
      typeof query.occurrenceIndex === "number" &&
      query.occurrenceIndex >= 0 &&
      query.occurrenceIndex < best.matches.length
        ? query.occurrenceIndex
        : 0;
    return { href: best.matches[idx]!.href, fromThread: true };
  }

  const trimmed = query.linkText.trim();
  if (
    isSafeAbsoluteLocalPath(trimmed) ||
    /^\.{1,2}[\\/]/.test(trimmed) ||
    (/^[^\s<>]+\.[A-Za-z0-9]{1,8}$/.test(trimmed) && !/^https?:\/\//i.test(trimmed))
  ) {
    return { href: trimmed, fromThread: false };
  }
  return null;
}

export function findRecoveredChatLinkHref(
  messages: readonly string[],
  query: {
    linkText: string;
    messageContext?: string | null;
    occurrenceIndex?: number | null;
  },
): string | null {
  return findRecoveredChatLinkMatch(messages, query)?.href ?? null;
}

function joinTextParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (part && typeof part === "object") {
      const rec = part as { type?: unknown; text?: unknown };
      if ((rec.type === "text" || rec.type === undefined) && typeof rec.text === "string") {
        texts.push(rec.text);
      }
    }
  }
  return texts.join("\n").trim();
}

/**
 * Extracts raw Markdown message texts from `ThreadEventRow`-shaped event records
 * while preserving the caller's ordering (newest-first) and deduplicating adjacent entries.
 */
export function extractTextFromThreadEvents(events: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as Record<string, unknown>;
    const type = typeof ev.type === "string" ? ev.type : "";
    const data =
      ev.data && typeof ev.data === "object"
        ? (ev.data as Record<string, unknown>)
        : ev;
    let text = "";

    if (type === "item/completed") {
      const item =
        data.item && typeof data.item === "object"
          ? (data.item as Record<string, unknown>)
          : null;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        text = item.text.trim();
      } else if (item?.type === "userMessage") {
        text = joinTextParts(item.content);
      }
    } else if (type === "client/turn/requested" || type === "turn/input/accepted") {
      text =
        joinTextParts(data.input) ||
        (typeof data.text === "string" ? data.text.trim() : "") ||
        (typeof data.prompt === "string" ? data.prompt.trim() : "");
    }

    if (text && out[out.length - 1] !== text) {
      out.push(text);
    }
  }
  return out;
}

function stripFileFragmentAndLine(rawHref: string): { pathText: string; line: number | null } {
  let clean = rawHref.trim();
  while (clean.startsWith("<") && clean.endsWith(">")) {
    clean = clean.slice(1, -1).trim();
  }
  let line: number | null = null;
  const hashMatch = /#L(\d+)(?:-\d+)?$/i.exec(clean);
  if (hashMatch) {
    line = Number.parseInt(hashMatch[1]!, 10);
    clean = clean.slice(0, hashMatch.index);
  }
  if (/^file:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      if (u.hostname && u.hostname.toLowerCase() !== "localhost") {
        return { pathText: "", line: null };
      }
      clean = decodeURIComponent(u.pathname);
      if (/^[\\/]{2}/.test(clean)) {
        return { pathText: "", line: null };
      }
      if (/^\/[A-Za-z]:\//.test(clean)) {
        clean = clean.slice(1);
      }
    } catch {
      return { pathText: "", line: null };
    }
  } else {
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // Keep raw if not valid URI encoding.
    }
  }
  if (/^[\\/]{2}/.test(clean)) {
    return { pathText: "", line: null };
  }
  if (/^\.\/([A-Za-z]:[\\/]|\/)/.test(clean)) {
    clean = clean.slice(2);
  }
  const colonLine = /:(\d+)(?::\d+)?$/.exec(clean);
  if (colonLine && colonLine.index > 2) {
    line = line ?? Number.parseInt(colonLine[1]!, 10);
    clean = clean.slice(0, colonLine.index);
  }
  return { pathText: clean.trim(), line };
}

/**
 * Safely resolves a chat link (`file://`, absolute path, or project-relative path)
 * within allowed project roots, blocks secrets, and returns read-only preview content
 * or indicates that external open/reveal should be used.
 */
export async function resolveAndPreviewChatFile(
  rawHref: string,
  opts: {
    projectSourcePath?: string | null;
    policy: EvidencePathPolicy;
    allowedVerifiedExtraRoots?: readonly string[];
    allowVerifiedThreadFile?: boolean;
    inspectOnly?: boolean;
  },
): Promise<ChatFilePreviewResult> {
  const { pathText, line } = stripFileFragmentAndLine(rawHref);
  if (!pathText || pathText.includes("\0") || /^[\\/]{2}/.test(pathText)) {
    return { ok: false, kind: "external", resolvedPath: "", name: "", ext: "", line: null, error: fileError("FILE_PATH_INVALID", "Network UNC or invalid file path blocked.") };
  }

  let candidate = pathText;
  if (!isSafeAbsoluteLocalPath(candidate)) {
    const cleanRel = candidate.replace(/^\.\//, "");
    if (/^[\\/]{2}/.test(cleanRel) || /^\\/.test(cleanRel)) {
      return { ok: false, kind: "external", resolvedPath: "", name: "", ext: "", line: null, error: fileError("FILE_PATH_INVALID", "Network UNC paths are blocked.") };
    }
    if (opts.projectSourcePath && opts.projectSourcePath.trim()) {
      candidate = path.resolve(opts.projectSourcePath.trim(), cleanRel);
    } else if (opts.policy.allowedRoots && opts.policy.allowedRoots.length > 0) {
      candidate = path.resolve(opts.policy.allowedRoots[0]!, cleanRel);
    } else {
      return { ok: false, kind: "external", resolvedPath: "", name: "", ext: "", line, error: fileError("FILE_PATH_INVALID", "Cannot resolve relative path without project folder.") };
    }
  }
  const normCandidate = normalizeForPlatform(candidate);
  if (!isSafeAbsoluteLocalPath(normCandidate)) {
    return { ok: false, kind: "external", resolvedPath: "", name: "", ext: "", line: null, error: fileError("FILE_PATH_INVALID", "Network UNC or invalid file path blocked.") };
  }
  if (isSensitiveLocalFile(normCandidate)) {
    return { ok: false, kind: "external", resolvedPath: "", name: path.basename(candidate), ext: extractFileExtension(candidate), line, error: fileError("FILE_PROTECTED", "Sensitive file blocked.") };
  }
  const verifiedPolicy: EvidencePathPolicy | null = opts.allowVerifiedThreadFile
    ? {
        allowedRoots: [
          ...(opts.policy.allowedRoots ?? []),
          ...(opts.allowedVerifiedExtraRoots ?? []),
        ],
        allowedExactFiles: opts.policy.allowedExactFiles ?? [],
      }
    : null;
  if (!opts.allowVerifiedThreadFile && !isPathWithinPolicy(normCandidate, opts.policy)) {
    return { ok: false, kind: "external", resolvedPath: "", name: path.basename(candidate), ext: extractFileExtension(candidate), line, error: fileError("FILE_OUTSIDE_PROJECTS", "Path outside allowed project roots or sensitive file blocked.") };
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    real = await realpath(normCandidate);
    info = await stat(real);
  } catch {
    return { ok: false, kind: "external", resolvedPath: candidate, name: path.basename(candidate), ext: extractFileExtension(candidate), line, error: fileError("FILE_NOT_FOUND", "File not found on disk.") };
  }

  if (isSensitiveLocalFile(real)) {
    return { ok: false, kind: "external", resolvedPath: "", name: path.basename(real), ext: extractFileExtension(real), line, error: fileError("FILE_PROTECTED", "Sensitive file blocked.") };
  }
  const insidePrimaryPolicy = isPathWithinPolicy(real, opts.policy);
  const insideVerifiedRoots =
    insidePrimaryPolicy || (verifiedPolicy ? isPathWithinPolicy(real, verifiedPolicy) : false);
  if (!opts.allowVerifiedThreadFile && !insidePrimaryPolicy) {
    return { ok: false, kind: "external", resolvedPath: "", name: path.basename(real), ext: extractFileExtension(real), line, error: fileError("FILE_OUTSIDE_PROJECTS", "Path outside allowed project roots or sensitive file blocked.") };
  }
  if (!info.isFile()) {
    return { ok: true, kind: "external", isDirectory: info.isDirectory(), resolvedPath: real, name: path.basename(real), ext: "", line };
  }

  const ext = extractFileExtension(real);
  const name = path.basename(real);

  // Defense against indirect prompt injection: verified links outside known roots are reveal-only.
  if (!insideVerifiedRoots) {
    return {
      ok: true,
      kind: "external",
      isDirectory: false,
      revealOnly: true,
      resolvedPath: real,
      name,
      ext,
      line,
    };
  }

  if (opts.inspectOnly) {
    const inspectKind =
      IMAGE_EXTENSIONS.has(ext) && ext !== "svg"
        ? "image"
        : TEXT_REPORT_EXTENSIONS.has(ext) || CODE_PREVIEW_EXTENSIONS.has(ext)
          ? ext === "md" || ext === "markdown"
            ? "markdown"
            : "text"
          : "external";
    return { ok: true, kind: inspectKind, isDirectory: false, resolvedPath: real, name, ext, line };
  }

  if (IMAGE_EXTENSIONS.has(ext) && ext !== "svg") {
    return {
      ok: true,
      kind: "image",
      resolvedPath: real,
      name,
      ext,
      line,
      mediaUrl: `/api/v1/plugins/executive-center/http/evidence-media?path=${encodeURIComponent(real)}`,
    };
  }

  if (TEXT_REPORT_EXTENSIONS.has(ext) || CODE_PREVIEW_EXTENSIONS.has(ext)) {
    try {
      const readRes = await readBoundedFileNoFollow(real, EVIDENCE_TEXT_MAX_BYTES);
      if (!readRes.ok || readRes.buf.includes(0)) {
        return { ok: true, kind: "external", isDirectory: false, resolvedPath: real, name, ext, line };
      }
      return {
        ok: true,
        kind: ext === "md" || ext === "markdown" ? "markdown" : "text",
        resolvedPath: real,
        name,
        ext,
        line,
        text: readRes.buf.toString("utf8"),
        truncated: readRes.truncated,
      };
    } catch {
      return { ok: false, kind: "external", resolvedPath: real, name, ext, line, error: fileError("FILE_UNREADABLE", "Could not read file.") };
    }
  }

  return { ok: true, kind: "external", isDirectory: false, resolvedPath: real, name, ext, line };
}

const DOCUMENT_PREVIEW_EXTENSIONS = new Set(["pdf", "docx", "xlsx", "pptx"]);

/**
 * Whether Cloudroom's own file preview shows this answer. Packages, scripts, folders and files
 * outside the projects are shown in their place on the disk instead.
 */
export function fitsCloudroomPreview(res: ChatFilePreviewResult): boolean {
  if (!res.ok || !res.resolvedPath || res.isDirectory || res.revealOnly) return false;
  return (
    res.kind !== "external" ||
    DOCUMENT_PREVIEW_EXTENSIONS.has(res.ext) ||
    VIDEO_EXTENSIONS.has(res.ext) ||
    AUDIO_EXTENSIONS.has(res.ext)
  );
}

/**
 * Validates that a local directory is safe to bind as a project source root or clone parent.
 * Rejects filesystem roots, bare home/tmp roots, OS directories, and sensitive config trees.
 */
export function isSafeProjectSourceDir(rawDir: string): boolean {
  if (!isSafeAbsoluteLocalPath(rawDir)) return false;
  const norm = path.resolve(rawDir.trim()).replaceAll("\\", "/").replace(/\/+$/, "");
  const cmp = process.platform === "win32" ? norm.toLowerCase() : norm;
  if (!cmp || cmp === "/" || /^[a-z]:$/i.test(cmp)) return false;
  const homeCmp = path.resolve(os.homedir()).replaceAll("\\", "/").replace(/\/+$/, "");
  const homeNorm = process.platform === "win32" ? homeCmp.toLowerCase() : homeCmp;
  if (cmp === homeNorm) return false;
  const tmpCmp = path.resolve(os.tmpdir()).replaceAll("\\", "/").replace(/\/+$/, "");
  const tmpNorm = process.platform === "win32" ? tmpCmp.toLowerCase() : tmpCmp;
  if (cmp.startsWith(`${tmpNorm}/`)) return true;
  if (
    /^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata)(?:\/|$)/i.test(cmp) ||
    /^\/(?:etc|usr|bin|sbin|var|proc|sys|dev|boot)(?:\/|$)/i.test(cmp) ||
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/(?:gh|gcloud|git)|appdata)(?:\/|$)/i.test(cmp)
  ) {
    return false;
  }
  return true;
}
