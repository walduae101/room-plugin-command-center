import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

export const EVIDENCE_TEXT_MAX_BYTES = 512 * 1024;

export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "ico"]);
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
export const SAFE_OPEN_EXTENSIONS = new Set([
  ...IMAGE_EXTENSIONS,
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
  "html",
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

export function isSafeAbsoluteLocalPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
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
};

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|cloudroom\.(?:db|json)(?:-(?:wal|shm))?|data\.db(?:-(?:wal|shm))?|credentials\.json|secrets?\.json)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;
const SENSITIVE_TOKEN_RE = /(?:^|[^a-z0-9])(?:secret|credential|apikey|api_key|private_key)(?:[^a-z0-9]|$)/i;

export function isSensitiveLocalFile(filePath: string): boolean {
  const base = path.basename(filePath.replaceAll("\\", "/")).trim();
  if (!base) return true;
  if (SENSITIVE_BASENAME_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  return SENSITIVE_TOKEN_RE.test(base);
}

function canonicalForCompare(raw: string): string {
  const normalized = normalizeForPlatform(raw);
  return /^[A-Za-z]:\\/.test(normalized)
    ? normalized.replace(/[\\]+$/, "").toLowerCase()
    : normalized.replace(/\/+$/, "");
}

/**
 * Ensures resolved file paths are never sensitive secrets and, when a policy
 * specifies `allowedRoots` or `allowedExactFiles`, stay strictly inside them.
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
  if (hasExact) {
    for (const exact of policy.allowedExactFiles!) {
      if (exact && canonicalForCompare(exact) === targetCmp) return true;
    }
  }
  if (hasRoots) {
    const isWinTarget = /^[a-z]:\\/.test(targetCmp);
    const sep = isWinTarget ? "\\" : "/";
    for (const root of policy.allowedRoots!) {
      if (!root) continue;
      const rootCmp = canonicalForCompare(root);
      if (targetCmp === rootCmp || targetCmp.startsWith(rootCmp + sep)) {
        return true;
      }
    }
  }
  return false;
}

export async function buildEvidenceMediaResponse(
  request: Request,
  rawPath: string | undefined,
  policy?: EvidencePathPolicy,
): Promise<Response> {
  if (!rawPath || !isSafeAbsoluteLocalPath(rawPath)) {
    return jsonResponse(400, { ok: false, error: "Valid absolute local path required" });
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    real = await realpath(normalizeForPlatform(rawPath));
    info = await stat(real);
  } catch {
    return jsonResponse(404, { ok: false, error: "Evidence media file not found" });
  }

  if (!info.isFile()) {
    return jsonResponse(404, { ok: false, error: "Target is not a file" });
  }
  if (!isPathWithinPolicy(real, policy)) {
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

  const mimeType = MEDIA_MIME_TYPES[ext] ?? "application/octet-stream";
  const isHead = request.method.toUpperCase() === "HEAD";
  const size = info.size;

  const headers = new Headers({
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=60",
    "X-Content-Type-Options": "nosniff",
  });
  if (ext === "svg") {
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  }

  const rangeHeader = request.headers.get("range");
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
      const stream = Readable.toWeb(
        createReadStream(real, { start: parsed.start, end: parsed.end }),
      ) as ReadableStream;
      return new Response(stream, { status: 206, headers });
    }
  }

  headers.set("Content-Length", String(size));
  if (isHead) return new Response(null, { status: 200, headers });
  const stream = Readable.toWeb(createReadStream(real)) as ReadableStream;
  return new Response(stream, { status: 200, headers });
}

/**
 * Reads local text/report evidence safely (<= 512 KiB, non-binary).
 */
export async function buildEvidenceTextResponse(
  rawPath: string | undefined,
  policy?: EvidencePathPolicy,
): Promise<Response> {
  if (!rawPath || !isSafeAbsoluteLocalPath(rawPath)) {
    return jsonResponse(400, { ok: false, error: "Valid absolute local path required" });
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    real = await realpath(normalizeForPlatform(rawPath));
    info = await stat(real);
  } catch {
    return jsonResponse(404, { ok: false, error: "Report file not found" });
  }

  if (!info.isFile()) {
    return jsonResponse(400, { ok: false, error: "Target is not a file" });
  }
  if (!isPathWithinPolicy(real, policy)) {
    return jsonResponse(403, { ok: false, error: "Path outside allowed project roots" });
  }

  const ext = extractFileExtension(real);
  if (!TEXT_REPORT_EXTENSIONS.has(ext)) {
    return jsonResponse(403, { ok: false, error: "File type not allowed for text preview" });
  }

  const truncated = info.size > EVIDENCE_TEXT_MAX_BYTES;
  let buf: Buffer;
  try {
    if (truncated) {
      const chunks: Buffer[] = [];
      let total = 0;
      await new Promise<void>((resolve, reject) => {
        const rs = createReadStream(real, { start: 0, end: EVIDENCE_TEXT_MAX_BYTES - 1 });
        rs.on("data", (chunk) => {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(b);
          total += b.length;
        });
        rs.on("end", () => resolve());
        rs.on("error", reject);
      });
      buf = Buffer.concat(chunks, total);
    } else {
      buf = await readFile(real);
    }
  } catch {
    return jsonResponse(500, { ok: false, error: "Could not read report file" });
  }

  if (buf.includes(0)) {
    return jsonResponse(415, { ok: false, error: "Binary file cannot be previewed as text" });
  }

  return jsonResponse(200, {
    ok: true,
    path: real,
    name: path.basename(real),
    ext,
    sizeBytes: info.size,
    truncated,
    text: buf.toString("utf8"),
  });
}

export type LocalOpenResult = {
  ok: boolean;
  action: "open" | "reveal";
  error?: string;
};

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
    return { ok: false, action: "reveal", error: "Path must be an absolute local path." };
  }

  let real: string;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    real = await realpath(normalizeForPlatform(rawPath));
    info = await stat(real);
  } catch {
    return { ok: false, action: "reveal", error: "File not found on disk." };
  }
  if (!isPathWithinPolicy(real, policy)) {
    return { ok: false, action: "reveal", error: "Path outside allowed project roots." };
  }

  const ext = extractFileExtension(real);
  const action: "open" | "reveal" =
    reveal || info.isDirectory()
      ? reveal
        ? "reveal"
        : "open"
      : SAFE_OPEN_EXTENSIONS.has(ext)
        ? "open"
        : "reveal";

  if (platform === "win32") {
    const winPath = path.win32.normalize(real.replaceAll("/", "\\"));
    if (action === "reveal") {
      await new Promise<void>((resolve, reject) => {
        execFile("explorer.exe", [`/select,${winPath}`], { timeout: 10_000 }, (err) => {
          if (!err) {
            resolve();
            return;
          }
          const code = (err as { code?: unknown }).code;
          // explorer.exe often exits with code 1 even on success.
          if ((code === 1 || code === "1") && !err.message.includes("ENOENT")) {
            resolve();
            return;
          }
          reject(err);
        });
      });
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
