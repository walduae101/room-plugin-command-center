import { promises as fsp } from "node:fs";
import path from "node:path";
import { SafetyStop, addFiles, copyIndex, joinZ, openPrivate, splitZ, type FolderState, type Place } from "./safety-git";
import { findSourceFiles, type SourceFile } from "./source-files";

const MB = 1024 * 1024;

export const SOURCE_LIMITS = {
  /** The first copy of a game with 170,000 files takes about 10 minutes, a later one less than one. */
  timeoutMs: 60 * 60_000,
  files: 250_000,
  bytes: 40_960 * MB,
  /** Of what is free on the disk of the copies, so much at most. */
  shareOfFreeDisk: 1 / 20,
  /** After each part the next copy could go on from there. */
  partFiles: 20_000,
  partBytes: 1024 * MB,
};

/** The same place, with as much time as a copy of the source takes. */
export const forSource = (place: Place, deadline: number, config: string[] = []): Place => ({
  ...place,
  git: openPrivate(place.gitDir, place.top, deadline, config),
});

/**
 * Git makes one file for each small thing it stores. With 100,000 of them that takes half an hour; in packs, a
 * minute. The store remembers this, and by it that it holds such copies.
 */
const IN_PACKS = "core.bigFileThreshold";

/** Also true when the folder has become small since: that may be the very loss these copies are there for. */
export async function holdsSource({ store, git }: Place): Promise<boolean> {
  return store === "private" && (await git(["config", "--get", IN_PACKS], { soft: true })).out.trim() === "1";
}

export async function storeBytes({ git }: Place): Promise<number> {
  const { out } = await git(["count-objects", "-v"]);
  const value = (name: string) => Number(new RegExp(`^${name}: (\\d+)`, "m").exec(out)?.[1] ?? 0);
  return (value("size") + value("size-pack")) * 1024;
}

/** How large one copy may be. What the copies take already counts as free, or each one would hold less than the last. */
export async function sourceBytes(place: Place): Promise<number> {
  const disk = await fsp.statfs(place.gitDir);
  const free = disk.bavail * disk.bsize + (await storeBytes(place));
  return Math.min(SOURCE_LIMITS.bytes, free * SOURCE_LIMITS.shareOfFreeDisk);
}

/** A copy that was cut off leaves a file as large as what it had written. */
async function removeCutOff(gitDir: string): Promise<void> {
  const folder = path.join(gitDir, "objects", "pack");
  const names = await fsp.readdir(folder).catch(() => []);
  const left = names.filter((name) => name.startsWith("tmp_"));
  // One that is still being written cannot be removed, and need not be.
  await Promise.all(left.map((name) => fsp.rm(path.join(folder, name), { force: true }).catch(() => undefined)));
}

function* parts(files: readonly SourceFile[]): Generator<string[]> {
  let part: string[] = [];
  let bytes = 0;
  for (const file of files) {
    if (part.length >= SOURCE_LIMITS.partFiles || (part.length > 0 && bytes + file.size > SOURCE_LIMITS.partBytes)) {
      yield part;
      part = [];
      bytes = 0;
    }
    part.push(file.path);
    bytes += file.size;
  }
  if (part.length > 0) yield part;
}

/** Writes the source files of the folder as a tree. `place` is one of `forSource`, `index` a copy of its last index. */
export async function readSource(
  place: Place,
  index: string,
  skip: readonly string[],
  fileBytes: number,
  isSecret: (file: string) => boolean,
  deadline: number,
  isStopped: () => boolean,
): Promise<FolderState> {
  const { git, gitDir, top } = place;
  const env = { GIT_INDEX_FILE: index };
  const stopIfLate = () => {
    if (isStopped()) throw new SafetyStop("timeout", "the plugin was stopped");
    if (Date.now() > deadline) throw new SafetyStop("timeout");
  };
  await removeCutOff(gitDir);
  await git(["config", IN_PACKS, "1"]);
  const limits = { files: SOURCE_LIMITS.files, bytes: await sourceBytes(place), fileBytes };
  const found = await findSourceFiles(top, skip, limits, isSecret, () => isStopped() || Date.now() > deadline);
  if (!found) stopIfLate();
  // Then a copy of the source is the whole copy again that was too large a moment ago.
  if (!found || found.isWhole) throw new SafetyStop("too_large", "there is nothing but source in it");

  const { files, leftOut, gaps } = found;
  const inIndex = async () => splitZ((await git(["ls-files", "-z"], { env })).out);
  const wanted = new Set(files.map((file) => file.path));
  const gone = (await inIndex()).filter((file) => !wanted.has(file));
  if (gone.length > 0) await git(["update-index", "--force-remove", "-z", "--stdin"], { env, input: joinZ(gone) });

  const add = async (some: readonly SourceFile[], compression: number) => {
    const { git: writer } = forSource(place, deadline, [`core.compression=${compression}`]);
    for (const part of parts(some)) {
      stopIfLate();
      leftOut.push(...(await addFiles(writer, env, part)));
      await copyIndex(index, `${gitDir}/index.new`);
      await fsp.rename(`${gitDir}/index.new`, path.join(gitDir, "index"));
    }
  };
  await add(files.filter((file) => !file.isMedia), 1);
  // Media is compressed already: to try it again takes five times as long and saves nothing.
  await add(files.filter((file) => file.isMedia), 0);

  const tree = (await git(["write-tree"], { env })).out.trim();
  return { tree, count: (await inIndex()).length, leftOut, gaps };
}
