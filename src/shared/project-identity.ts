/**
 * Shared project identity helpers matching `bb-homepage` exactly:
 * - Deterministic monogram letter (skips generic prefixes like `bb`, `plugin`, `the`, `my`)
 * - Deterministic FNV-1a palette index (0..7)
 *
 * Intentionally free of `zod` and Node-only imports so it stays browser-safe.
 */

export const MONOGRAM_COLOR_COUNT = 8;

const GENERIC_WORDS = new Set(["bb", "plugin", "the", "my"]);

function words(name: string): string[] {
  const base = name.trim().replace(/^@[^/]+\//u, "").split("/").at(-1) ?? "";
  return base
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** One letter that represents a project when no image icon is available. */
export function projectMonogramLetter(name: string): string {
  const all = words(name);
  const first =
    all.find(
      (word, index) =>
        index === all.length - 1 || !GENERIC_WORDS.has(word.toLowerCase()),
    ) ?? "";
  return first ? [...first][0]!.toLocaleUpperCase() : "#";
}

/** Stable palette index (0..7) matching `bb-homepage` FNV-1a hashing. */
export function projectMonogramColor(name: string): number {
  let hash = 0x811c9dc5;
  for (const char of name.trim().toLocaleLowerCase()) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % MONOGRAM_COLOR_COUNT;
}

export function buildProjectIconUrl(projectId: string): string {
  return `/api/v1/plugins/executive-center/http/project-icon?projectId=${encodeURIComponent(projectId)}`;
}

export function buildEvidenceMediaUrl(filePath: string): string {
  return `/api/v1/plugins/executive-center/http/evidence-media?path=${encodeURIComponent(filePath)}`;
}

export function buildEvidenceTextUrl(filePath: string): string {
  return `/api/v1/plugins/executive-center/http/evidence-text?path=${encodeURIComponent(filePath)}`;
}
