import fs from "node:fs";
import path from "node:path";

export const PROJECT_ICON_MAX_BYTES = 2 * 1024 * 1024;
const PROJECT_MANIFEST_MAX_BYTES = 1024 * 1024;

const PROJECT_ICON_EXTENSIONS = new Set(["svg", "png", "webp", "jpg", "jpeg", "ico"]);
const IGNORED_DIRECTORIES = ["/node_modules/", "/.git/", "/dist/", "/build/", "/coverage/"];
const DISCOVERABLE_ICON_RE =
  /^(?:favicon|icon|logo|apple-touch-icon)(?:[-_.](?:\d+(?:x\d+)?|dark|light|maskable|monochrome|precomposed))*\.(?:svg|png|webp|jpe?g|ico)$/i;
const ALLOWED_SVG_ROOT = /^<svg[\s>]/i;
const BLOCKED_SVG_TAGS_RE =
  /<\s*\/?\s*(?:script|foreignobject|iframe|object|embed|audio|video|image|a|style|animate|animatemotion|animatetransform|set)\b/i;
const BLOCKED_SVG_DOCTYPE_RE = /<!\s*DOCTYPE\b|<!\s*ENTITY\b/i;
const BLOCKED_SVG_PI_RE = /<\?(?!xml\b)/i;
const BLOCKED_SVG_EVENT_RE = /\s+on[a-z][a-z0-9_-]*\s*=/i;
const BLOCKED_SVG_URI_RE =
  /(?:href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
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

  const stripped = source
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  if (!ALLOWED_SVG_ROOT.test(stripped)) return false;
  if (BLOCKED_SVG_DOCTYPE_RE.test(source)) return false;
  if (BLOCKED_SVG_PI_RE.test(source)) return false;
  if (BLOCKED_SVG_TAGS_RE.test(source)) return false;
  if (BLOCKED_SVG_EVENT_RE.test(source)) return false;
  if (XML_BASE_RE.test(source)) return false;
  if (BLOCKED_SVG_CSS_RE.test(source)) return false;

  // Reject HTML/SVG entities inside attributes or external href/src references.
  BLOCKED_SVG_URI_RE.lastIndex = 0;
  let uriMatch: RegExpExecArray | null;
  while ((uriMatch = BLOCKED_SVG_URI_RE.exec(source)) !== null) {
    const val = (uriMatch[1] ?? uriMatch[2] ?? "").trim();
    if (val.length > 0 && !val.startsWith("#")) return false;
  }

  const rawUrlCalls = source.match(/url\s*\(/gi)?.length ?? 0;
  const matchedUrlCalls = source.match(URL_CALL_RE) ?? [];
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

function readIconFromLocalRoot(sourceRoot: string): ProjectIconAsset | null {
  if (!sourceRoot || sourceRoot.includes("\0") || sourceRoot.startsWith("\\\\") || sourceRoot.startsWith("//")) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(sourceRoot);
  } catch {
    return null;
  }

  let manifestIcon: string | null = null;
  const pkgPath = path.join(realRoot, "package.json");
  try {
    const pkgStat = fs.statSync(pkgPath);
    if (pkgStat.isFile() && pkgStat.size <= PROJECT_MANIFEST_MAX_BYTES) {
      const manifest = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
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

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || found.length >= 40) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (
          lower === "node_modules" ||
          lower === ".git" ||
          lower === "dist" ||
          lower === "build" ||
          lower === "coverage" ||
          lower === ".dart_tool"
        ) {
          continue;
        }
        walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(realRoot, path.join(dir, entry.name)).replaceAll("\\", "/");
        const norm = normalizeProjectIconPath(rel);
        if (norm && isDiscoverableProjectIcon(norm)) found.push(norm);
      }
    }
  };
  walk(realRoot, 0);

  const unique = [...new Set(found)].sort(
    (left, right) =>
      projectIconScore(right, manifestIcon) - projectIconScore(left, manifestIcon) ||
      left.localeCompare(right),
  );

  for (const rel of unique) {
    try {
      const candidate = path.resolve(realRoot, rel);
      const realFile = fs.realpathSync(candidate);
      if (!realFile.startsWith(`${realRoot}${path.sep}`)) continue;
      const stat = fs.statSync(realFile);
      if (!stat.isFile() || stat.size === 0 || stat.size > PROJECT_ICON_MAX_BYTES) continue;
      const mimeType = projectIconMimeType(realFile);
      if (!mimeType) continue;
      const raw = fs.readFileSync(realFile);
      const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
      copy.set(raw);
      if (mimeType === "image/svg+xml" && !isSafeProjectSvg(copy)) continue;
      return { kind: "image", bytes: copy, mimeType };
    } catch {
      continue;
    }
  }
  return null;
}

export async function findProjectIcon(
  source: ProjectIconSource,
  projectId: string,
  signal: AbortSignal,
): Promise<ProjectIconAsset | null> {
  const manifestIcon = await readManifestIconPath(source, projectId, signal);
  if (manifestIcon !== null) {
    const declared = await readProjectIconFromSdk(source, projectId, manifestIcon, signal);
    if (declared !== null) return declared;
  }

  const [iconFiles, logoFiles] = await Promise.all([
    listCandidates(source, projectId, "icon", signal),
    listCandidates(source, projectId, "logo", signal),
  ]);
  const paths = new Set([...iconFiles, ...logoFiles]);
  if (manifestIcon !== null) paths.delete(manifestIcon);

  const ranked = Array.from(paths).sort(
    (left, right) =>
      projectIconScore(right, manifestIcon) - projectIconScore(left, manifestIcon) ||
      left.localeCompare(right),
  );

  for (const rel of ranked) {
    signal.throwIfAborted();
    const asset = await readProjectIconFromSdk(source, projectId, rel, signal);
    if (asset !== null) return asset;
  }

  const fallbackRoot = source.getSourcePath?.(projectId) ?? null;
  if (fallbackRoot) {
    return readIconFromLocalRoot(fallbackRoot);
  }
  return null;
}

export class ProjectIconCache<Value> {
  readonly #entries = new Map<string, { icon: Value | null; expiresAt: number }>();
  readonly #inFlight = new Map<string, Promise<Value | null>>();
  readonly #abortController = new AbortController();
  readonly #loader: (projectId: string, signal: AbortSignal) => Promise<Value | null>;
  readonly #maxEntries: number;
  readonly #foundTtlMs: number;
  readonly #missingTtlMs: number;
  readonly #now: () => number;

  constructor(
    loader: (projectId: string, signal: AbortSignal) => Promise<Value | null>,
    options: {
      maxEntries?: number;
      foundTtlMs?: number;
      missingTtlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.#loader = loader;
    this.#maxEntries = options.maxEntries ?? 128;
    this.#foundTtlMs = options.foundTtlMs ?? 5 * 60_000;
    this.#missingTtlMs = options.missingTtlMs ?? 60_000;
    this.#now = options.now ?? Date.now;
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

    const load = this.#loader(projectId, this.#abortController.signal)
      .then((icon) => {
        if (!this.#abortController.signal.aborted) this.#store(projectId, icon);
        return icon;
      })
      .finally(() => this.#inFlight.delete(projectId));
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
