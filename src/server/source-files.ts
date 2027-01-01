import { promises as fsp } from "node:fs";
import path from "node:path";
import type { SourceGaps } from "../shared/ui-model";
import { HEAVY_CACHE_DIRS } from "./heavy-cache-dirs";

const MB = 1024 * 1024;

/** Where agents and checks put what they produce. What people write into these folders is near the top. */
const RESULT_DIRS = [".gm/qa", ".gm/ops", ".cloudroom/artifacts", ".local", "Verification", "_results_archive"];
/** So many folders of results are looked into: some hold a million files. */
const RESULT_FOLDERS_READ = 2000;
const UNITY_CACHE_DIRS = new Set(["library", "temp", "obj", "logs", "build", "builds"]);
/** Only the finished build of an app has one of these. */
const BUILD_MARKS = ["unityplayer.dll", "globalgamemanagers", "appxmanifest.xml"];
/** Text that is larger than this was written by a tool. It waits with the media for room that is left. */
const TEXT_BYTES = 20 * MB;
const NAMED_GAPS = 60;

/** Pictures, sound, video, models, archives and programs. */
const MEDIA_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|tiff?|tga|exr|hdr|psd|ico|wav|mp3|ogg|flac|m4a|aac|mp4|mov|mkv|webm|avi|glb|gltf|fbx|blend|obj|frames|pack|zip|7z|rar|t?gz|tar|apk|aab|ipa|appx|msix|exe|dll|so|dylib|pdb|lib|a|bin|onnx|pt|safetensors|ttf|otf|woff2?|pdf|ress|assets|bundle|log)$/i;

type Limits = { files: number; bytes: number; fileBytes: number };
export type SourceFile = { path: string; size: number; isMedia: boolean };
export type SourceFiles = {
  /** In the order in which they matter: a limit takes from the end. */
  files: SourceFile[];
  /** Secret files, and files that are too large for a copy. */
  leftOut: string[];
  gaps: SourceGaps;
  /** Nothing but source is in this folder, so these are all its files. */
  isWhole: boolean;
};

/**
 * What people and agents have made in a folder that is too large for a whole copy: all code, texts and settings,
 * then media from the smallest on while there is room. Results of checks, finished builds and caches stay out.
 * Null when `isLate` says so on the way.
 */
export async function findSourceFiles(
  folder: string,
  skip: readonly string[],
  limits: Limits,
  isSecret: (file: string) => boolean,
  isLate: () => boolean,
): Promise<SourceFiles | null> {
  const skipped = new Set(skip);
  const outside: string[] = [];
  const leftOut: string[] = [];
  let tooLarge = 0;

  /** From the top down, so that a limit cuts off what lies deepest. */
  const walk = async (from: readonly string[], most: number, inResults: boolean) => {
    const waiting = [...from];
    const results: string[] = [];
    const found: SourceFile[] = [];
    for (let at = 0; at < waiting.length && at < most && !isLate(); at += 1) {
      const dir = waiting[at]!;
      const entries = await fsp.readdir(path.join(folder, dir), { withFileTypes: true }).catch(() => []);
      const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
      if (dir && BUILD_MARKS.some((mark) => names.has(mark))) {
        if (!inResults) outside.push(dir);
        continue;
      }
      const isUnity = names.has("assets") && names.has("projectsettings");
      const files: string[] = [];
      for (const entry of entries) {
        const { name } = entry;
        const inside = `${dir}${name}`;
        if (entry.isFile()) files.push(inside);
        if (!entry.isDirectory() || name === ".git" || HEAVY_CACHE_DIRS.has(name)) continue;
        if (skipped.has(`${name}/`) || skipped.has(`/${inside}/`)) continue;
        if (isUnity && UNITY_CACHE_DIRS.has(name.toLowerCase())) continue;
        const isResult = !inResults && RESULT_DIRS.some((result) => `/${inside}`.endsWith(`/${result}`));
        (isResult ? results : waiting).push(`${inside}/`);
      }
      const look = async (file: string) => {
        const isMedia = MEDIA_RE.test(file);
        // What a check has recorded or built is not the source of anything.
        if (inResults && isMedia) return;
        const size = (await fsp.lstat(path.join(folder, file)).catch(() => null))?.size;
        if (size === undefined) return;
        const isTooLarge = size > limits.fileBytes;
        if (isTooLarge) tooLarge += 1;
        if (isTooLarge || isSecret(file)) leftOut.push(file);
        else found.push({ path: file, size, isMedia: isMedia || size > TEXT_BYTES });
      };
      for (let i = 0; i < files.length; i += 64) await Promise.all(files.slice(i, i + 64).map(look));
    }
    return { found, results };
  };

  const source = await walk([""], Infinity, false);
  const notes = await walk(source.results, RESULT_FOLDERS_READ, true);
  if (isLate()) return null;

  const smallestFirst = (files: SourceFile[]) => files.sort((a, b) => a.size - b.size);
  const all = [
    ...smallestFirst(source.found.filter((file) => !file.isMedia)),
    ...smallestFirst(notes.found.filter((file) => !file.isMedia)),
    ...smallestFirst(source.found.filter((file) => file.isMedia)),
  ];
  let bytes = 0;
  const files = all.filter((file, i) => i < limits.files && (bytes += file.size) <= limits.bytes);
  const folders = [...outside, ...source.results].map((dir) => dir.slice(0, -1)).sort((a, b) => a.length - b.length);
  return {
    files,
    leftOut,
    gaps: { folders: folders.slice(0, NAMED_GAPS), noRoom: all.length - files.length, tooLarge },
    isWhole: folders.length === 0 && !source.found.some((file) => file.isMedia),
  };
}
