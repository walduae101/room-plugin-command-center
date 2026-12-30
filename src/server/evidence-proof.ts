import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { EvidenceItem } from "../shared/ui-model";
import {
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  extractFileExtension,
  isPathInsideRoots,
  isPathWithinPolicy,
  isSafeAbsoluteLocalPath,
  resolveCachedEvidenceFallback,
} from "./evidence-media";
import type { GameEngine } from "./game-engine";
import type { GameWork } from "./game-work";

/**
 * What an attached file can prove, read from the file itself: its name and its label are only a claim, and a
 * recording without a sound track says nothing about sound. Nobody has played or judged it with that.
 */
export type Proof = {
  label: string;
  /** `nothing`: it holds no picture, motion or sound that anybody can open. `unknown`: nobody could tell here. */
  shows: "picture" | "motion" | "sound" | "motion and sound" | "nothing" | "unknown";
  says: string;
  /** Older than the last change of the task, so it shows something else than what is handed in. */
  isOld: boolean;
  /** Handed in with a report before the newest one. */
  isEarlier: boolean;
};
/** `notRead`: how many more pictures and recordings are attached. */
export type Proofs = { files: Proof[]; notRead: number };

const MAX_FILES = 12;
const WINDOW = 1024 * 1024;
/** The list of the tracks of a very long recording. */
const MAX_TRACK_LIST = 8 * WINDOW;
/** Clocks and copies are not exact. */
const TOLERANCE_MS = 60_000;

async function readPart(file: FileHandle, from: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(Math.max(0, length));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
  return buffer.subarray(0, bytesRead);
}

type Finding = Pick<Proof, "shows" | "says">;
const nothing = (says: string): Finding => ({ shows: "nothing", says });
const unknown = (says: string): Finding => ({ shows: "unknown", says });
const recording = (hasPicture: boolean, hasSound: boolean): Finding => {
  if (hasPicture) return hasSound ? { shows: "motion and sound", says: "a recording with a sound track" } : { shows: "motion", says: "a recording without a sound track" };
  return hasSound ? { shows: "sound", says: "a sound without a picture" } : nothing("a recording without any track");
};
const SOUND_UNREAD: Finding = { shows: "motion", says: "a recording; whether it has a sound track could not be read" };

/** MP4 and MOV are a row of boxes. `moov` lists the tracks, and without it no player can open the file. */
async function readMp4(file: FileHandle, size: number): Promise<Finding> {
  for (let at = 0, boxes = 0; at + 8 <= size && boxes < 10_000; boxes += 1) {
    const header = await readPart(file, at, 16);
    let length = header.readUInt32BE(0);
    if (length === 1 && header.length === 16) length = Number(header.readBigUInt64BE(8));
    if (length === 0) length = size - at;
    if (length < 8) break;
    if (header.toString("latin1", 4, 8) === "moov") {
      if (at + length > size) break;
      const list = await readPart(file, at, Math.min(length, MAX_TRACK_LIST));
      const kinds = new Set<string>();
      for (let hdlr = list.indexOf("hdlr", 0, "latin1"); hdlr >= 0; hdlr = list.indexOf("hdlr", hdlr + 4, "latin1")) kinds.add(list.toString("latin1", hdlr + 12, hdlr + 16));
      if (length > list.length && !kinds.has("soun")) return SOUND_UNREAD;
      return recording(kinds.has("vide"), kinds.has("soun"));
    }
    at += length;
  }
  return nothing("a recording that was cut off before its end, so no player opens it");
}

function readWebm(head: Buffer): Finding {
  const text = head.toString("latin1");
  const hasSound = /A_(?:OPUS|VORBIS|AAC|MPEG|PCM|FLAC|AC3|EAC3)/.test(text);
  const hasPicture = /V_(?:VP8|VP9|AV1|MPEG|THEORA|FFV1)/.test(text);
  return hasPicture || hasSound ? recording(hasPicture, hasSound) : SOUND_UNREAD;
}

/** Smaller than this in both directions it is a dot or an icon and shows nobody anything. */
const TINY = 32;
function readPicture(head: Buffer, isWhole: boolean): Finding | null {
  const text = head.toString("latin1");
  const still: Finding = { shows: "picture", says: "a still picture" };
  const moving: Finding = { shows: "motion", says: "a moving picture without sound" };
  const isTiny = (width: number, height: number) => width < TINY && height < TINY;
  const tiny = (width: number, height: number) => nothing(`a picture of only ${width} x ${height} points`);
  if (text.startsWith("\x89PNG\r\n\x1a\n") && head.length >= 24) {
    const [width, height] = [head.readUInt32BE(16), head.readUInt32BE(20)];
    if (isTiny(width, height)) return tiny(width, height);
    return /^[^]{33,300}acTL/.test(text) ? moving : still;
  }
  if (/^GIF8[79]a/.test(text) && head.length >= 10) {
    const [width, height] = [head.readUInt16LE(6), head.readUInt16LE(8)];
    if (isTiny(width, height)) return tiny(width, height);
    if ((text.match(/!\xf9\x04[^]{4}\0/g) ?? []).length > 1) return moving;
    return isWhole ? still : { shows: "picture", says: "a GIF; whether it moves could not be read" };
  }
  if (/^RIFF[^]{4}WEBP/.test(text)) return /^[^]{12}VP8X[^]{14}ANIM/.test(text) ? moving : still;
  if (/^(?:\xff\xd8\xff|BM[^]{4}\0{4})|^[^]{4}ftypavi[fs]/.test(text)) return still;
  return null;
}

/** A frame of MP3, MP2 or AAC. Layer 1 is left out: what PowerShell 5.1 writes with ">" begins with FF FE, just like it. */
function isSoundFrame(head: Buffer): boolean {
  const [first = 0, second = 0, third = 0] = head;
  if (first !== 0xff) return false;
  if ((second & 0xf6) === 0xf0) return ((third >> 2) & 15) < 13;
  const [version, layer] = [(second >> 3) & 3, (second >> 1) & 3];
  return second >= 0xe0 && version !== 1 && (layer === 1 || layer === 2) && third >> 4 !== 15 && ((third >> 2) & 3) !== 3;
}
const isSound = (head: Buffer) => /^(?:RIFF|RF64)[^]{4}WAVE|^ID3|^fLaC|^OggS/.test(head.toString("latin1", 0, 12)) || isSoundFrame(head);
const isMp4 = (head: Buffer) => /^(?:ftyp|moov|mdat|wide|free|skip)$/.test(head.toString("latin1", 4, 8));

async function readFinding(file: FileHandle, size: number): Promise<Finding> {
  if (size === 0) return nothing("an empty file");
  const head = await readPart(file, 0, Math.min(WINDOW, size));
  const picture = readPicture(head, size <= head.length);
  if (picture) return picture;
  if (isMp4(head)) return readMp4(file, size);
  const text = head.toString("latin1", 0, 4096);
  if (text.startsWith("\x1aE\xdf\xa3")) return readWebm(head);
  if (text.startsWith("OggS")) return recording(/\x80theora/.test(text), /OpusHead|\x01vorbis|Speex/.test(text));
  if (isSound(head)) return recording(false, true);
  if (/^RIFF[^]{4}AVI /.test(text)) return unknown("an AVI recording, a kind that is not read here");
  if (/^G[^]{187}G[^]{187}G/.test(text)) return unknown("an MPEG-TS recording, a kind that is not read here");
  return nothing("neither a picture nor a recording, whatever its name says");
}

/** Recordings of these kinds are no media for the pages of the board, but may well be handed in. */
const OTHER_RECORDINGS = new Set(["mkv", "avi", "3gp", "opus", "aac"]);
const DRAWINGS = new Set(["svg", "ico"]);
export const isRecordingName = (kind: string) =>
  VIDEO_EXTENSIONS.has(kind) || AUDIO_EXTENSIONS.has(kind) || OTHER_RECORDINGS.has(kind);

type Handed = { label: string; file: string | null; at: number; isEarlier: boolean };

async function proofOf({ label, file, at, isEarlier }: Handed, changedAt: number | null, cacheRoot: string | null): Promise<Proof> {
  const say = (finding: Finding, isOld = false): Proof => ({ label, ...finding, isOld, isEarlier });
  if (!file) return say(unknown("a link that nobody opened here"));
  if (DRAWINGS.has(extractFileExtension(file))) return say(unknown("a drawing, not a picture of the running game"));
  let handle: FileHandle | null = null;
  try {
    const own = await realpath(file).catch(() => null);
    // The board keeps a copy, because the folder of a task is cleaned up. Its time says nothing, the hand-in does.
    const kept = own ? null : await resolveCachedEvidenceFallback(file, { evidenceCacheRoot: cacheRoot ?? undefined });
    const real = own ?? kept?.real;
    if (!real || (own && !isPathWithinPolicy(own, { allowedExactFiles: [file] }))) return say(unknown("could not be read"));
    handle = await open(real, "r");
    const { size, mtimeMs } = await handle.stat();
    const finding = await readFinding(handle, size);
    return say(finding, changedAt !== null && (own ? mtimeMs : at) + TOLERANCE_MS < changedAt);
  } catch {
    return say(unknown("could not be read"));
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Which changed files a player can notice. This asks an agent for a picture, so it counts only what is certain.

/** Files a game is made of. Check scripts, logs, records and pictures of the team are none, wherever they lie. */
const PLAYED =
  /\.(?:cs|cpp|h|hpp|gd|dart|jsx?|tsx?|lua|html|css|scss|shader|shadergraph|shadersubgraph|hlsl|cginc|compute|gdshader|unity|prefab|asset|mat|anim|controller|overridecontroller|playable|mixer|vfx|uss|uxml|tscn|scn|tres|uasset|umap|fbx|glb|gltf|blend|wav|mp3|ogg|flac|ttf|otf|spriteatlas)$/i;
/** What an engine ships as it is, whatever its kind: pictures of the interface, questions, texts. */
const SHIPPED = [
  /(?:^|\/)StreamingAssets\/.*\.(?!meta$|md$)\w+$/i,
  /(?:^|\/)(?:assets|content)\/.*\.(?:png|jpe?g|webp|tga|psd|svg|exr|hdr)$/i,
  // Unity: what the game loads as data, its translations, and what it does on Android beside the engine.
  /(?:^|\/)assets\/(?:.*\/)?resources\/.*\.(?:json|bytes|txt|xml|csv|ya?ml)$/i,
  /(?:^|\/)assets\/(?:.*\/)?locali[sz]ation\/.*\.(?:json|csv|tsv|xlf|xliff|po|xml|txt|ya?ml)$/i,
  /(?:^|\/)assets\/(?:.*\/)?plugins\/android\/.*\.(?:java|kt|xml|aar|jar|so)$/i,
];
/** The licence of a font lies beside the font. Nobody sees it in the game. */
const PAPERS = /(?:^|[/_-])(?:licen[cs]es?|ofl|readme)\.txt$/i;
const BESIDE = /(?:^|\/)(?:\.[^/]+|tests?|__tests__|editor|node_modules|screenshots?|captures?|recordings?)\/|^scripts?\/.*\.[jt]sx?$|^(?:docs?|qa|evidence|reports?|logs?|tools?|ci|build|dist|servers?|services?|backend)\/|\.(?:test|spec)\./i;
/** Where an engine keeps the game. The rest of such a project is its server, its notes and its tools. */
const GAME_FOLDER: Partial<Record<GameEngine["name"], RegExp>> = { Unity: /(?:^|\/)(?:Assets|Packages\/[^/]+\/Runtime)\//, Unreal: /(?:^|\/)(?:Content|Source)\// };

/** "Assets/Lobby.cs (added)" and "Assets/Lobby.cs:12" name the file and say something about it. */
const REMARK = /\s*\([^()/]*\)$|:\d[\d,:-]*$/;

const MAX_CHANGED = 60;
/** Relative to the folder of the task, because the folders above it say nothing about the file. */
function playedFiles(files: readonly string[], root: string | null, engine: GameEngine | null): string[] {
  const inside = (file: string) => {
    if (!isSafeAbsoluteLocalPath(file)) return file;
    return root && isPathInsideRoots(file, [root]) ? path.relative(root, file) : null;
  };
  const relative = [...new Set(files.map((file) => file.trim().replace(REMARK, "")))].map((file) => inside(file)?.replaceAll("\\", "/").replace(/^\.\//, ""));
  const folder = engine ? GAME_FOLDER[engine.name] : undefined;
  const isPlayed = (file: string) => PLAYED.test(file) || (SHIPPED.some((shipped) => shipped.test(file)) && !PAPERS.test(file));
  return relative.filter((file) => file !== undefined && isPlayed(file) && !BESIDE.test(file) && (!folder || folder.test(file))) as string[];
}

/** A new folder for the same work gives every file the time of the copy. */
const COPIED_WITHIN_MS = 5 * 60_000;

/** When the game was changed last, by the times of its files. Null when nobody can tell. */
async function lastChange(files: readonly string[], root: string | null): Promise<number | null> {
  if (!root || !isSafeAbsoluteLocalPath(root)) return null;
  const born = await stat(root).then((found) => found.birthtimeMs, () => null);
  if (born === null) return null;
  const times = await Promise.all(
    files.slice(0, MAX_CHANGED).map(async (file) => {
      const full = path.resolve(root, file);
      if (!isPathInsideRoots(full, [root])) return null;
      return stat(full).then((found) => (found.isFile() ? found.mtimeMs : null), () => null);
    }),
  );
  const found = times.filter((time) => time !== null && !(time >= born - TOLERANCE_MS && time <= born + COPIED_WITHIN_MS)) as number[];
  return found.length > 0 ? Math.max(...found) : null;
}

export async function readProofs(input: {
  /** Newest first, as the board lists it. */
  evidence: ReadonlyArray<Pick<EvidenceItem, "attachments" | "createdAt">>;
  changedFiles: readonly string[];
  /** The folder the task works in. */
  root: string | null;
  engine: GameEngine | null;
  /** Where the board keeps its copies of handed in files. */
  cacheRoot: string | null;
}): Promise<Proofs> {
  const media = new Map<string, Handed>();
  for (const [index, { attachments, createdAt }] of input.evidence.entries()) {
    for (const { path: file, url, label, kind } of attachments) {
      const ending = file ? extractFileExtension(file) : "";
      const isMedia = file ? IMAGE_EXTENSIONS.has(ending) || isRecordingName(ending) : kind === "image" || kind === "video";
      const key = file ?? url;
      if (isMedia && key && !media.has(key)) media.set(key, { label: label || path.basename(key), file, at: createdAt, isEarlier: index > 0 });
    }
  }
  // Recordings first: they are few, say most, and must not be lost behind a row of pictures.
  const rank = ({ file }: Handed) => (file && isRecordingName(extractFileExtension(file)) ? 0 : 1);
  const chosen = [...media.values()].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_FILES);
  const changedAt = await lastChange(playedFiles(input.changedFiles, input.root, input.engine), input.root);
  return { files: await Promise.all(chosen.map((handed) => proofOf(handed, changedAt, input.cacheRoot))), notRead: media.size - chosen.length };
}

/** The label is the agent's own text: on one line and in quotes it cannot pass for what the server has found. */
const named = (label: string) => `"${label.replace(/["\s\p{C}]+/gu, " ").trim().slice(0, 100)}"`;
const lineOf = ({ label, says, isOld }: Proof) => `${named(label)}: ${says}${isOld ? ", older than the last change" : ""}`;

export const formatProofs = ({ files, notRead }: Proofs): string =>
  [...files.map((proof) => `- ${lineOf(proof)}`), notRead > 0 ? `- ${notRead} more were not read` : ""].filter(Boolean).join("\n");

/** The words that the rules for a game give an agent for what he could not check. No other wording is guessed at. */
const NOT_CHECKED = /not checked/i;

/**
 * Said to an agent on facts alone, because each word of it can cost him a turn: files of the game were changed, and
 * nothing that shows it was handed in. Whether anybody can notice the change is his to say, no title tells it.
 * Asked once for a task: whatever he answers then is his answer, and the step that checks is not asked again.
 */
export function missingGameProof(input: {
  work: GameWork;
  changedFiles: readonly string[];
  root: string | null;
  engine: GameEngine | null;
  proofs: Proofs;
  /** Of every report of this task. */
  caveats: readonly string[];
  wasAsked: boolean;
}): string | null {
  const { files, notRead } = input.proofs;
  if (input.wasAsked || input.work.job === "review" || playedFiles(input.changedFiles, input.root, input.engine).length === 0) return null;
  if (notRead > 0 || files.some(({ shows }) => shows !== "nothing") || input.caveats.some((caveat) => NOT_CHECKED.test(caveat))) return null;
  const worthless = files.slice(0, 3).map(lineOf).join("; ");
  return `Files of the game were changed, and nothing that shows it running was handed in${worthless ? ` (${worthless})` : ""}. If a player sees or hears the difference, submit evidence once more with a picture of the running game, or a recording where it moves or sounds, or name in caveats why it cannot be shown. If your caveats say that already, or nobody can notice the difference, nothing is missing.`;
}

const PARTS: Record<Proof["shows"], readonly string[]> = {
  picture: ["picture"],
  motion: ["picture", "motion"],
  sound: ["sound"],
  "motion and sound": ["picture", "motion", "sound"],
  nothing: [],
  unknown: [],
};

/**
 * What the server found in the handed in files, where that is less than their names say. It asks for nothing by
 * itself, and is silent about a file whose place a newer and better one has taken.
 */
export function noteOnProofs(work: GameWork, { files }: Proofs): string | null {
  const lacksSound = ({ shows }: Proof) => shows === "motion" && work.surfaces.includes("sound");
  const good = files.filter(({ shows, isOld }) => !isOld && PARTS[shows].length > 0);
  const isReplaced = (file: Proof) => {
    const needed = [...PARTS[file.shows], ...(lacksSound(file) ? ["sound"] : [])];
    if (needed.length === 0) return file.isEarlier && good.length > 0;
    return good.some(({ shows }) => needed.every((part) => PARTS[shows].includes(part)));
  };
  const odd = files.filter((file) => (file.shows === "nothing" || file.isOld || lacksSound(file)) && !isReplaced(file));
  if (odd.length === 0) return null;
  return `Read by the server from your files: ${odd.slice(0, 4).map(lineOf).join("; ")}. Go on if your report claims nothing that they do not show. Otherwise correct it, and name in caveats what is "not checked".`;
}
