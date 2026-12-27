import fs from "node:fs";
import path from "node:path";

export const PROJECT_ICON_MAX_BYTES = 2 * 1024 * 1024;
const PROJECT_MANIFEST_MAX_BYTES = 1024 * 1024;

const PROJECT_ICON_EXTENSIONS = new Set(["svg", "png", "webp", "jpg", "jpeg", "ico"]);
const IGNORED_DIRECTORIES = ["/node_modules/", "/.git/", "/dist/", "/build/", "/coverage/"];
const DISCOVERABLE_ICON_RE =
  /^(?:favicon|icon|logo|apple-touch-icon)(?:[-_.](?:\d+(?:x\d+)?|dark|light|maskable|monochrome|precomposed))*\.(?:svg|png|webp|jpe?g|ico)$/i;
const IGNORED_LOCAL_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".dart_tool",
  ".venv",
  "venv",
  "target",
  "pods",
  "vendor",
  ".gradle",
  "library",
  "temp",
  "obj",
  "bin",
  ".next",
  ".nuxt",
  "out",
  "ephemeral",
  "android",
  "ios",
  "windows",
  "linux",
  "macos",
  ".cache",
  "tiles",
]);
const ALLOWED_SVG_ROOT = /^<svg[\s>]/i;
const BLOCKED_SVG_TAGS_RE =
  /<\s*\/?\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed|audio|video|image|feimage|handler|listener|discard|meta|link|base|a|style|use|animate|animatemotion|animatetransform|set)\b/i;
const CUSTOM_NS_TAG_RE = /<\s*\/?\s*(?!svg\b)[a-z0-9_-]+:[a-z0-9_-]+/i;
const BLOCKED_SVG_DOCTYPE_RE = /<!\s*DOCTYPE\b|<!\s*ENTITY\b|<!\[CDATA\[/i;
const BLOCKED_SVG_PI_RE = /<\?(?!xml(?:\s|\?>))/i;
const BLOCKED_SVG_EVENT_RE = /(?:^|[\s"'/])on[a-z][a-z0-9_-]*\s*=/i;
const BLOCKED_SVG_URI_RE =
  /(?:^|\s)(?:[a-z0-9_-]+:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const URL_CALL_RE = /url\s*\(([^)]*)\)/gi;
const BLOCKED_SVG_CSS_RE =
  /@import|expression\s*\(|javascript\s*:|data\s*:|-moz-binding/i;
const XML_BASE_RE = /\s+xml:base\s*=/i;

export interface ProjectIconFileContent {
  content: string;
  contentEncoding: "base64" | "utf8";
  mimeType: string;
  sizeBytes: number;
}

export interface ProjectIconSource {
  listFiles(args: {
    projectId: string;
    query: string;
    limit: string;
    signal: AbortSignal;
  }): Promise<{ files: readonly { path: string }[] }>;
  readFile(args: {
    projectId: string;
    path: string;
    signal: AbortSignal;
  }): Promise<ProjectIconFileContent>;
  getSourcePath?(projectId: string): string | null;
}

export interface ProjectIconAsset {
  kind: "image";
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
}

export function normalizeProjectIconPath(value: string): string | null {
  let target = value.trim().replaceAll("\\", "/");
  while (target.startsWith("./")) target = target.slice(2);

  const ext = target.split(".").at(-1)?.toLowerCase();
  if (
    target.length === 0 ||
    target.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/i.test(target) ||
    target.includes("\0") ||
    target.split("/").includes("..") ||
    !ext ||
    !PROJECT_ICON_EXTENSIONS.has(ext)
  ) {
    return null;
  }

  const lower = `/${target.toLowerCase()}`;
  if (IGNORED_DIRECTORIES.some((dir) => lower.includes(dir))) return null;
  return target;
}

export function isDiscoverableProjectIcon(relPath: string): boolean {
  const name = relPath.split("/").at(-1) ?? relPath;
  return DISCOVERABLE_ICON_RE.test(name);
}

export function projectIconMimeType(relPath: string): string | null {
  switch (relPath.split(".").at(-1)?.toLowerCase()) {
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "ico":
      return "image/x-icon";
    default:
      return null;
  }
}

/** Exact scoring parity with `bb-homepage/src/project-icons.ts`. */
export function projectIconScore(relPath: string, manifestIcon: string | null): number {
  if (relPath === manifestIcon) return 10_000;

  const lower = relPath.toLowerCase();
  const name = lower.split("/").at(-1) ?? lower;
  const depth = lower.split("/").length - 1;
  let score = 0;

  if (name.startsWith("favicon.")) score += 900;
  else if (name.startsWith("icon.")) score += 850;
  else if (name.startsWith("apple-touch-icon.")) score += 825;
  else if (name.startsWith("logo.")) score += 800;
  else if (name.includes("icon")) score += 650;
  else if (name.includes("logo")) score += 600;

  if (lower.startsWith("public/")) score += 120;
  else if (lower.startsWith("app/") || lower.startsWith("src/app/")) score += 100;
  else if (depth === 0) score += 90;

  if (/\.svg$/i.test(lower)) score += 60;
  else if (/\.png$/i.test(lower)) score += 50;
  else if (/\.webp$/i.test(lower)) score += 40;
  else if (/\.ico$/i.test(lower)) score += 30;

  if (/(dark|light|maskable|monochrome)/i.test(name)) score -= 80;
  return score - depth * 5;
}

/**
 * Zero-dependency strict SVG safety check: rejects scripts, foreignObject, embedded images,
 * links, event handlers, doctypes, XML processing instructions, `xml:base`, and external URLs.
 */
export function isSafeProjectSvg(bytes: Uint8Array): boolean {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }

  if (BLOCKED_SVG_DOCTYPE_RE.test(source)) return false;
  if (BLOCKED_SVG_PI_RE.test(source)) return false;
  const stripped = source
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml(?:\s+[^?]*)?\?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  if (!ALLOWED_SVG_ROOT.test(stripped)) return false;
  if (BLOCKED_SVG_DOCTYPE_RE.test(stripped)) return false;
  if (BLOCKED_SVG_PI_RE.test(stripped)) return false;
  if (CUSTOM_NS_TAG_RE.test(stripped)) return false;
  if (BLOCKED_SVG_TAGS_RE.test(stripped)) return false;
  if (BLOCKED_SVG_EVENT_RE.test(stripped)) return false;
  if (XML_BASE_RE.test(stripped)) return false;
  if (BLOCKED_SVG_CSS_RE.test(stripped)) return false;

  // Reject HTML/SVG entities inside attributes or external href/src references (quoted or unquoted).
  BLOCKED_SVG_URI_RE.lastIndex = 0;
  let uriMatch: RegExpExecArray | null;
  while ((uriMatch = BLOCKED_SVG_URI_RE.exec(stripped)) !== null) {
    const val = (uriMatch[1] ?? uriMatch[2] ?? uriMatch[3] ?? "").trim();
    if (/&#/.test(val)) return false;
    if (val.length > 0 && !val.startsWith("#")) return false;
  }

  const rawUrlCalls = stripped.match(/url\s*\(/gi)?.length ?? 0;
  const matchedUrlCalls = stripped.match(URL_CALL_RE) ?? [];
  if (rawUrlCalls !== matchedUrlCalls.length) return false;
  for (const call of matchedUrlCalls) {
    const inner = call
      .slice(call.indexOf("(") + 1, -1)
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
    if (!inner.startsWith("#")) return false;
  }

  return true;
}

async function readManifestIconPath(
  source: ProjectIconSource,
  projectId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const file = await source.readFile({ projectId, path: "package.json", signal });
    if (file.contentEncoding !== "utf8" || file.sizeBytes > PROJECT_MANIFEST_MAX_BYTES) {
      return null;
    }
    const manifest = JSON.parse(file.content) as {
      bb?: { branding?: { icon?: unknown; logo?: { light?: unknown } } };
      room?: { branding?: { icon?: unknown; logo?: { light?: unknown } } };
    };
    const candidates = [
      manifest.bb?.branding?.icon,
      manifest.room?.branding?.icon,
      manifest.bb?.branding?.logo?.light,
      manifest.room?.branding?.logo?.light,
    ];
    for (const c of candidates) {
      if (typeof c === "string") {
        const normalized = normalizeProjectIconPath(c);
        if (normalized !== null) return normalized;
      }
    }
  } catch (err) {
    if (signal.aborted) throw err;
  }
  return null;
}

async function readProjectIconFromSdk(
  source: ProjectIconSource,
  projectId: string,
  relPath: string,
  signal: AbortSignal,
): Promise<ProjectIconAsset | null> {
  try {
    const mimeType = projectIconMimeType(relPath);
    if (!mimeType) return null;
    const file = await source.readFile({ projectId, path: relPath, signal });
    if (file.sizeBytes > PROJECT_ICON_MAX_BYTES) return null;

    const rawBytes =
      file.contentEncoding === "base64"
        ? Buffer.from(file.content, "base64")
        : Buffer.from(file.content, "utf8");
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > PROJECT_ICON_MAX_BYTES) {
      return null;
    }
    const copy = new Uint8Array(new ArrayBuffer(rawBytes.byteLength));
    copy.set(rawBytes);
    if (mimeType === "image/svg+xml" && !isSafeProjectSvg(copy)) return null;
    return { kind: "image", bytes: copy, mimeType };
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  }
}

async function listCandidates(
  source: ProjectIconSource,
  projectId: string,
  query: string,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    const res = await source.listFiles({ projectId, query, limit: "100", signal });
    return res.files
      .map((f) => normalizeProjectIconPath(f.path))
      .filter((p): p is string => p !== null && isDiscoverableProjectIcon(p));
  } catch (err) {
    if (signal.aborted) throw err;
    return [];
  }
}

async function readIconFromLocalRoot(
  sourceRoot: string,
  signal?: AbortSignal,
): Promise<ProjectIconAsset | null> {
  if (!sourceRoot || sourceRoot.includes("\0") || sourceRoot.startsWith("\\\\") || sourceRoot.startsWith("//")) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(sourceRoot);
  } catch {
    return null;
  }

  let manifestIcon: string | null = null;
  const pkgPath = path.join(realRoot, "package.json");
  try {
    const pkgStat = await fs.promises.stat(pkgPath);
    if (pkgStat.isFile() && pkgStat.size <= PROJECT_MANIFEST_MAX_BYTES) {
      const manifest = JSON.parse(await fs.promises.readFile(pkgPath, "utf8")) as {
        bb?: { branding?: { icon?: unknown; logo?: { light?: unknown } } };
        room?: { branding?: { icon?: unknown; logo?: { light?: unknown } } };
      };
      for (const c of [
        manifest.bb?.branding?.icon,
        manifest.room?.branding?.icon,
        manifest.bb?.branding?.logo?.light,
        manifest.room?.branding?.logo?.light,
      ]) {
        if (typeof c === "string") {
          const norm = normalizeProjectIconPath(c);
          if (norm) {
            manifestIcon = norm;
            break;
          }
        }
      }
    }
  } catch {
    // Missing/invalid package.json is fine.
  }

  const found: string[] = [];
  if (manifestIcon) found.push(manifestIcon);

  const deadlineMs = Date.now() + 800;
  const maxDirs = 40;
  let dirsVisited = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: realRoot, depth: 0 }];

  while (queue.length > 0 && dirsVisited < maxDirs && found.length < 40) {
    if (signal?.aborted || Date.now() >= deadlineMs) break;
    const current = queue.shift()!;
    dirsVisited += 1;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (current.depth >= 3) continue;
        if (IGNORED_LOCAL_DIRS.has(entry.name.toLowerCase())) continue;
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      } else if (entry.isFile()) {
        const rel = path.relative(realRoot, path.join(current.dir, entry.name)).replaceAll("\\", "/");
        const norm = normalizeProjectIconPath(rel);
        if (norm && isDiscoverableProjectIcon(norm)) found.push(norm);
      }
    }
  }

  const unique = [...new Set(found)].sort(
    (left, right) =>
      projectIconScore(right, manifestIcon) - projectIconScore(left, manifestIcon) ||
      left.localeCompare(right),
  );

  for (const rel of unique) {
    if (signal?.aborted || Date.now() >= deadlineMs) break;
    try {
      const candidate = path.resolve(realRoot, rel);
      const realFile = await fs.promises.realpath(candidate);
      const rootCmp = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
      const fileCmp = process.platform === "win32" ? realFile.toLowerCase() : realFile;
      if (!fileCmp.startsWith(`${rootCmp}${path.sep}`)) continue;
      const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
      const fh = await fs.promises.open(realFile, flags);
      let copy: Uint8Array<ArrayBuffer>;
      try {
        const stat = await fh.stat();
        if (!stat.isFile() || stat.size === 0 || stat.size > PROJECT_ICON_MAX_BYTES) continue;
        const mimeType = projectIconMimeType(realFile);
        if (!mimeType) continue;
        const buf = Buffer.allocUnsafe(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          const { bytesRead } = await fh.read(buf, offset, stat.size - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        const finalBuf = offset === stat.size ? buf : buf.subarray(0, offset);
        copy = new Uint8Array(new ArrayBuffer(finalBuf.byteLength));
        copy.set(finalBuf);
        if (mimeType === "image/svg+xml" && !isSafeProjectSvg(copy)) continue;
        return { kind: "image", bytes: copy, mimeType };
      } finally {
        await fh.close().catch(() => undefined);
      }
    } catch {
      continue;
    }
  }
  return null;
}

const SDK_ICON_TIMEOUT_MS = 1_500;

function createTimeoutSignal(
  parent: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  parent.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("icon_sdk_timeout")), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}

export async function findProjectIcon(
  source: ProjectIconSource,
  projectId: string,
  signal: AbortSignal,
): Promise<ProjectIconAsset | null> {
  // Fast local-first lookup: avoid 15s-30s host SDK round-trips for local projects on disk.
  const localRoot = source.getSourcePath?.(projectId) ?? null;
  if (localRoot && !localRoot.includes("\0") && !/^[\\/]{2}/.test(localRoot.trim())) {
    let localExists = false;
    try {
      await fs.promises.realpath(localRoot);
      localExists = true;
    } catch {
      localExists = false;
    }
    if (localExists) {
      return readIconFromLocalRoot(localRoot, signal);
    }
  }

  const { signal: sdkSignal, cleanup } = createTimeoutSignal(signal, SDK_ICON_TIMEOUT_MS);
  try {
    const manifestIcon = await readManifestIconPath(source, projectId, sdkSignal);
    if (manifestIcon !== null) {
      const declared = await readProjectIconFromSdk(source, projectId, manifestIcon, sdkSignal);
      if (declared !== null) return declared;
    }

    const [iconFiles, logoFiles] = await Promise.all([
      listCandidates(source, projectId, "icon", sdkSignal),
      listCandidates(source, projectId, "logo", sdkSignal),
    ]);
    const paths = new Set([...iconFiles, ...logoFiles]);
    if (manifestIcon !== null) paths.delete(manifestIcon);

    const ranked = Array.from(paths).sort(
      (left, right) =>
        projectIconScore(right, manifestIcon) - projectIconScore(left, manifestIcon) ||
        left.localeCompare(right),
    );

    for (const rel of ranked) {
      if (sdkSignal.aborted) break;
      const asset = await readProjectIconFromSdk(source, projectId, rel, sdkSignal);
      if (asset !== null) return asset;
    }
    return null;
  } catch (err) {
    if (signal.aborted) throw err;
    return null;
  } finally {
    cleanup();
  }
}

export class ProjectIconCache<Value> {
  readonly #entries = new Map<string, { icon: Value | null; expiresAt: number }>();
  readonly #inFlight = new Map<string, Promise<Value | null>>();
  readonly #abortController = new AbortController();
  readonly #loader: (projectId: string, signal: AbortSignal) => Promise<Value | null>;
  readonly #maxEntries: number;
  readonly #foundTtlMs: number;
  readonly #missingTtlMs: number;
  readonly #maxConcurrent: number;
  readonly #now: () => number;
  #activeLoads = 0;
  readonly #waiters: Array<() => void> = [];

  constructor(
    loader: (projectId: string, signal: AbortSignal) => Promise<Value | null>,
    options: {
      maxEntries?: number;
      foundTtlMs?: number;
      missingTtlMs?: number;
      maxConcurrent?: number;
      now?: () => number;
    } = {},
  ) {
    this.#loader = loader;
    this.#maxEntries = options.maxEntries ?? 128;
    this.#foundTtlMs = options.foundTtlMs ?? 5 * 60_000;
    this.#missingTtlMs = options.missingTtlMs ?? 15 * 60_000;
    this.#maxConcurrent = Math.max(1, options.maxConcurrent ?? 3);
    this.#now = options.now ?? Date.now;
  }

  #acquireSlot(): Promise<void> {
    if (this.#activeLoads < this.#maxConcurrent) {
      this.#activeLoads += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#waiters.push(() => {
        this.#activeLoads += 1;
        resolve();
      });
    });
  }

  #releaseSlot(): void {
    this.#activeLoads = Math.max(0, this.#activeLoads - 1);
    const next = this.#waiters.shift();
    if (next) next();
  }

  get(projectId: string): Promise<Value | null> {
    const cached = this.#entries.get(projectId);
    if (cached && cached.expiresAt > this.#now()) {
      this.#entries.delete(projectId);
      this.#entries.set(projectId, cached);
      return Promise.resolve(cached.icon);
    }
    if (cached) this.#entries.delete(projectId);

    const pending = this.#inFlight.get(projectId);
    if (pending) return pending;

    const load = this.#acquireSlot()
      .then(() =>
        this.#abortController.signal.aborted
          ? null
          : this.#loader(projectId, this.#abortController.signal),
      )
      .then((icon) => {
        if (!this.#abortController.signal.aborted) this.#store(projectId, icon);
        return icon;
      })
      .finally(() => {
        this.#releaseSlot();
        this.#inFlight.delete(projectId);
      });
    this.#inFlight.set(projectId, load);
    return load;
  }

  invalidate(projectId: string): void {
    this.#entries.delete(projectId);
    this.#inFlight.delete(projectId);
  }

  clear(): void {
    this.#entries.clear();
  }

  dispose(): void {
    this.#abortController.abort();
    this.#entries.clear();
  }

  #store(projectId: string, icon: Value | null): void {
    this.#entries.delete(projectId);
    this.#entries.set(projectId, {
      icon,
      expiresAt: this.#now() + (icon === null ? this.#missingTtlMs : this.#foundTtlMs),
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.#entries.delete(oldest);
    }
  }
}
