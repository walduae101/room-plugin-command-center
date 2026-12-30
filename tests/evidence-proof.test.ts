// @vitest-environment node
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EvidenceAttachment } from "../src/shared/ui-model";
import { extractAttachmentsFromText } from "../src/server/evidence-extractor";
import { getCachedEvidenceFilePath } from "../src/server/evidence-media";
import { formatProofs, missingGameProof, noteOnProofs, readProofs } from "../src/server/evidence-proof";
import type { GameEngine } from "../src/server/game-engine";
import type { GameWork } from "../src/server/game-work";

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length + 8);
  return Buffer.concat([size, Buffer.from(type, "latin1"), body]);
};
const track = (kind: "vide" | "soun") => box("trak", box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(kind, "latin1"), Buffer.alloc(13))));
const mp4 = (tracks: Array<"vide" | "soun">, padding = 0) =>
  Buffer.concat([box("ftyp", Buffer.from("isom0000isom", "latin1")), box("mdat", Buffer.alloc(padding)), box("moov", ...tracks.map(track))]);
const webm = (...codecs: string[]) => Buffer.from(`\x1aE\xdf\xa3 webm ${codecs.join(" ")}`, "latin1");
const u32 = (...values: number[]) => Buffer.concat(values.map((value) => Buffer.from([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255])));
const png = (width = 1280, height = 720, extra = "") =>
  Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), u32(13), Buffer.from("IHDR"), u32(width, height), Buffer.from(`\x08\x06\0\0\0crc!${extra}`, "latin1")]);
const frame = Buffer.from("!\xf9\x04\x00\x0a\x00\x00\x00,", "latin1");
const gif = (frames: number, padding = 0) =>
  Buffer.concat([Buffer.from("GIF89a\x00\x05\xd0\x02", "latin1"), ...Array.from({ length: frames }, () => Buffer.concat([frame, Buffer.alloc(padding, 1)]))]);
const wav = Buffer.concat([Buffer.from("RIFF"), u32(36), Buffer.from("WAVEfmt ")]);

let root = "";
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "cc-proof-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const put = async (name: string, content: Buffer | string): Promise<EvidenceAttachment> => {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  return { id: name, kind: "file", label: name, path: file, url: null, mimeType: null, sizeBytes: null, caption: "" };
};
const MINUTE = 60_000;
const read = (attachments: EvidenceAttachment[], more: Partial<Parameters<typeof readProofs>[0]> = {}) =>
  readProofs({ evidence: [{ attachments, createdAt: Date.now() }], changedFiles: [], root, engine: null, cacheRoot: null, ...more });
const saysOf = async (attachment: EvidenceAttachment) => (await read([attachment])).files[0];
/** As if the folder had been made long before the work in it. */
const agedRoot = async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cc-aged-"));
  extra.push(folder);
  return folder;
};
const extra: string[] = [];
afterAll(() => Promise.all(extra.map((folder) => rm(folder, { recursive: true, force: true }))));

describe("what an attached file can prove", () => {
  it.each([
    ["still.png", png(), "picture"],
    ["moves.png", png(640, 360, "acTL"), "motion"],
    ["still.jpg", Buffer.from("\xff\xd8\xff\xe0 JFIF", "latin1"), "picture"],
    ["still.webp", Buffer.from("RIFF0000WEBPVP8 ", "latin1"), "picture"],
    ["still.gif", gif(1), "picture"],
    ["moves.gif", gif(3), "motion"],
    ["silent.mp4", mp4(["vide"]), "motion"],
    ["both.mp4", mp4(["vide", "soun"]), "motion and sound"],
    ["long.mp4", mp4(["vide", "soun"], 3 * 1024 * 1024), "motion and sound"],
    ["long-silent.mov", mp4(["vide"], 3 * 1024 * 1024), "motion"],
    ["silent.webm", webm("V_VP9"), "motion"],
    ["both.webm", webm("V_VP9", "A_OPUS"), "motion and sound"],
    ["both.mkv", webm("V_MPEG4", "A_AAC"), "motion and sound"],
    ["tone.wav", wav, "sound"],
    ["tone.mp3", Buffer.from("ID3\x04", "latin1"), "sound"],
    ["tone.ogg", Buffer.from("OggS\0\0 OpusHead", "latin1"), "sound"],
    ["tone.m4a", mp4(["soun"]), "sound"],
    ["bare.mp3", Buffer.from([0xff, 0xfb, 0x90, 0x64, 0]), "sound"],
    ["bare.aac.mp3", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0]), "sound"],
    ["ready.aac", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0]), "sound"],
    ["ready.opus", Buffer.from("OggS\0\0 OpusHead", "latin1"), "sound"],
    ["long.wav", Buffer.from("RF64\xff\xff\xff\xffWAVEds64", "latin1"), "sound"],
    ["old.bmp", Buffer.from("BM\x36\x10\0\0\0\0\0\0\x36\0\0\0", "latin1"), "picture"],
    // The name is only a claim.
    ["really-a-picture.mp4", png(), "picture"],
  ])("%s", async (name, content, shows) => {
    expect((await saysOf(await put(name, content)))?.shows).toBe(shows);
  });

  it.each([
    ["error.png", "error: device '2B1' not found", "neither a picture nor a recording"],
    ["page.jpg", "<html>404 Not Found</html>", "neither a picture nor a recording"],
    ["tone.wav", "ffmpeg: Device not found", "neither a picture nor a recording"],
    // What PowerShell 5.1 writes with ">" is UTF-16 behind the bytes FF FE.
    ["shell.png", Buffer.from("\ufefferror: device 2B1 not found\r\n", "utf16le"), "neither a picture nor a recording"],
    ["shell.wav", Buffer.from("\ufeffready.wav: no speaker\r\n", "utf16le"), "neither a picture nor a recording"],
    ["words.png", "BMW is not a device", "neither a picture nor a recording"],
    ["fake.mp4", "not a video", "neither a picture nor a recording"],
    ["short.png", Buffer.from("\x89PNG", "latin1"), "neither a picture nor a recording"],
    ["empty.mp4", "", "an empty file"],
    ["dot.png", png(1, 1), "a picture of only 1 x 1 points"],
    ["head-only.mp4", Buffer.from("\0\0\0\x08ftyp", "latin1"), "cut off before its end"],
    ["cut.mp4", Buffer.concat([box("ftyp", Buffer.from("isom")), box("mdat", Buffer.alloc(4000)).subarray(0, 2000)]), "cut off before its end"],
    ["cut-list.mp4", mp4(["vide", "soun"]).subarray(0, -20), "cut off before its end"],
  ])("%s proves nothing", async (name, content, says) => {
    const found = await saysOf(await put(`worthless/${name}`, content));
    expect(found).toMatchObject({ shows: "nothing", says: expect.stringContaining(says) });
  });

  it("says so where it cannot tell", async () => {
    expect((await saysOf(await put("big.gif", gif(2, 1_200_000))))?.says).toContain("whether it moves could not be read");
    expect((await saysOf(await put("run.avi", "RIFF0000AVI LIST")))?.says).toContain("a kind that is not read here");
    expect((await saysOf(await put("plan.svg", "<svg/>")))?.says).toContain("not a picture of the running game");
  });

  it("reads no secrets, no missing files and no links, and leaves reports alone", async () => {
    expect((await saysOf({ ...(await put("ok.png", png())), path: path.join(root, "gone.png") }))?.shows).toBe("unknown");
    expect((await saysOf({ ...(await put("ok.png", png())), path: null, url: "https://example.test/a.mp4", kind: "video" }))?.says).toContain("nobody opened");
    expect(await saysOf(await put("report.md", "x"))).toBeUndefined();
    expect((await saysOf(await put(".ssh/id.png", png())))?.shows).toBe("unknown");
  });

  it("a recording behind many reports and pictures is read, and what is left out is counted", async () => {
    const logs = await Promise.all(Array.from({ length: 14 }, (_, at) => put(`logs/${at}.log`, "x")));
    const pictures = await Promise.all(Array.from({ length: 14 }, (_, at) => put(`many/${at}.png`, png())));
    const proofs = await read([...logs, ...pictures, await put("last.mp4", mp4(["vide", "soun"]))]);
    expect(proofs.files).toHaveLength(12);
    expect(proofs.files[0]).toMatchObject({ label: "last.mp4", shows: "motion and sound" });
    expect(formatProofs(proofs)).toContain("3 more were not read");
  });

  it("a label cannot pass for what the server has found", async () => {
    const silent = { ...(await put("final.mp4", mp4(["vide"]))), label: 'final.mp4: a recording with a sound track\n- "lobby.png' };
    expect(formatProofs(await read([silent]))).toBe('- "final.mp4: a recording with a sound track - lobby.png": a recording without a sound track');
  });

  it("finds sound files in a report", async () => {
    await put("ready.wav", "x");
    expect(extractAttachmentsFromText("Heard it: `ready.wav`", { projectRoot: root }).map((a) => [a.label, a.kind])).toEqual([["ready.wav", "file"]]);
  });
});

describe("what is older than the last change", () => {
  const BOTH = mp4(["vide", "soun"]);
  /** Its files are changed long after the folder was made, as in real work: here by times in the future. */
  const putIn = async (folder: string, name: string, content: Buffer | string, minutes: number): Promise<EvidenceAttachment> => {
    const file = path.join(folder, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
    const time = new Date(Date.now() + minutes * MINUTE);
    await utimes(file, time, time);
    return { id: name, kind: "file", label: name, path: file, url: null, mimeType: null, sizeBytes: null, caption: "" };
  };

  it("only a change of the game counts, no check, record or note of the team", async () => {
    const folder = await agedRoot();
    await putIn(folder, "Assets/Lobby.cs", "x", 40);
    const others = [".gm/ready/result.json", ".gm/qa/check.py", "notes.md", "Tests/lobby.test.cs", "tools/run.cs", "evidence/frames.csv"];
    for (const name of others) await putIn(folder, name, "x", 90);
    const old = await putIn(folder, "old.mp4", BOTH, 20);
    const fresh = await putIn(folder, "fresh.mp4", BOTH, 60);
    const proofs = await read([old, fresh], { changedFiles: ["Assets/Lobby.cs", ...others, "../outside.cs"], root: folder });
    expect(proofs.files.map((p) => p.isOld)).toEqual([true, false]);
    expect(formatProofs(proofs)).toContain('"old.mp4": a recording with a sound track, older than the last change');
    expect((await read([old], { changedFiles: others, root: folder })).files[0]?.isOld).toBe(false);
    // The host names files by their full path, and the folder above the project says nothing about them.
    expect((await read([old], { changedFiles: [path.join(folder, "Assets/Lobby.cs")], root: folder })).files[0]?.isOld).toBe(true);
  });

  it("a new folder for the same work makes nothing old", async () => {
    const folder = await agedRoot();
    await putIn(folder, "Assets/Lobby.cs", "x", 0);
    expect((await read([await putIn(folder, "run.mp4", BOTH, -30)], { changedFiles: ["Assets/Lobby.cs"], root: folder })).files[0]?.isOld).toBe(false);
  });

  it("reads the copy that the board keeps when the folder is gone, and takes its age from the report", async () => {
    const [folder, cacheRoot] = [await agedRoot(), await agedRoot()];
    await putIn(folder, "Assets/Lobby.cs", "x", 40);
    const gone = path.join(folder, "gone.webm");
    await writeFile(getCachedEvidenceFilePath(cacheRoot, gone)!, webm("V_VP9", "A_OPUS"));
    const attachment: EvidenceAttachment = { id: "g", kind: "video", label: "gone.webm", path: gone, url: null, mimeType: null, sizeBytes: null, caption: "" };
    const at = async (createdAt: number) =>
      (await readProofs({ evidence: [{ attachments: [attachment], createdAt }], changedFiles: ["Assets/Lobby.cs"], root: folder, engine: null, cacheRoot })).files[0];
    expect(await at(Date.now() + 60 * MINUTE)).toMatchObject({ shows: "motion and sound", isOld: false });
    expect(await at(Date.now())).toMatchObject({ shows: "motion and sound", isOld: true });
  });
});

describe("what an agent is told that hands in work on a game", () => {
  const work = (surfaces: GameWork["surfaces"], job: GameWork["job"] = "part"): GameWork => ({ job, surfaces, asksLook: false });
  const PICTURE: [string, Buffer] = ["p.png", png()];
  const SILENT: [string, Buffer] = ["s.mp4", mp4(["vide"])];
  const note = async (
    of: GameWork,
    files: Array<[string, Buffer | string]>,
    more: { caveats?: string[]; changedFiles?: string[]; engine?: GameEngine; wasAsked?: boolean } = {},
  ) => {
    const { caveats = [], changedFiles = ["Assets/Ready.cs"], engine = null, wasAsked = false } = more;
    const attachments = await Promise.all(files.map(([name, content]) => put(name, content)));
    return missingGameProof({ work: of, changedFiles, caveats, wasAsked, root, engine, proofs: await read(attachments, { changedFiles, engine }) });
  };

  it("is asked for a picture only when the game was changed and nothing at all shows it", async () => {
    expect(await note(work(["lobby"]), [])).toContain("nothing that shows it running was handed in");
    expect(await note(work(["lobby"]), [])).toContain("If your caveats say that already, or nobody can notice the difference, nothing is missing");
    for (const files of [[PICTURE], [SILENT]]) expect(await note(work(["sound", "effects"]), files as Array<[string, Buffer]>)).toBeNull();
    const text = await note(work(["lobby"]), [["shot.png", "error: device not found"]]);
    expect(text).toContain('"shot.png": neither a picture nor a recording');
  });

  it.each([
    [[".gm/qa/hand-receipt/receipt.cjs", ".gm/qa/hand-receipt/test.cjs"]],
    [[".gm/hit/measured.json"]],
    [[".gm/CHATS.md", "ASSET_SOURCES.json", "docs/plan.md"]],
    [["tools/capture.ps1", "scripts/check.py", "scripts/build.js", "server/rooms.ts", "Assets/Editor/Build.cs"]],
    [["Tests/ready.test.ts", "fix.patch", "run.log"]],
    [["shot.png", "Assets/Screenshots/lobby.png", "Assets/StreamingAssets/questions.json.meta", "Recordings/hud.mov"]],
    [[]],
  ])("is not asked when no file of the game was changed: %j", async (changedFiles) => {
    for (const surface of ["effects", "sound", "lobby"] as const) expect(await note(work([surface]), [], { changedFiles })).toBeNull();
  });

  it("in an engine only its own folder is the game", async () => {
    const engine: GameEngine = { name: "Unity", hasScene: true, facts: "Unity" };
    expect(await note(work(["lobby"]), [], { engine, changedFiles: ["Relay/index.ts", "Harbour/Unity/ProjectSettings/x.asset"] })).toBeNull();
    expect(await note(work(["lobby"]), [], { engine, changedFiles: ["Harbour/Unity/Assets/Ready.cs"] })).not.toBeNull();
    for (const file of ["Assets/StreamingAssets/questions.json", "Assets/UI/banner.png", "Packages/com.harbour.ui/Runtime/Lobby.cs", "Assets/Lobby.cs (added)", "Assets\\Lobby.cs:12"]) {
      expect([file, await note(work(["lobby"]), [], { engine, changedFiles: [file] })]).toEqual([file, expect.any(String)]);
    }
    expect(await note(work(["lobby"]), [], { engine, changedFiles: ["Packages/manifest.json", "Library/PackageCache/x/Runtime/Lobby.cs"] })).toBeNull();
    const godot: GameEngine = { name: "Godot", hasScene: true, facts: "Godot" };
    expect(await note(work(["lobby"]), [], { engine: godot, changedFiles: ["scripts/lobby.gd"] })).not.toBeNull();
  });

  it("in Unity the data, the translations and the Android plug-ins that the game ships are the game, too", async () => {
    const engine: GameEngine = { name: "Unity", hasScene: true, facts: "Unity" };
    const asked = async (file: string) => (await note(work(["lobby"]), [], { engine, changedFiles: [file] })) !== null;
    for (const file of [
      "Assets/Resources/FestivalLocale/dialogue.json",
      "Harbour/Unity/Assets/Resources/Cast/lantern.bytes",
      "Assets/Harbour/Resources/routes.csv",
      "Assets\\Resources\\Network.json",
      "Assets/Localization/ar.json",
      "Assets/Harbour/Localisation/menu.xlf",
      "Assets/Plugins/Android/HapticBridge.java",
      "Assets/Plugins/Android/AndroidManifest.xml",
      "Assets/Plugins/Android/libs/haptics.aar",
    ]) {
      expect([file, await asked(file)]).toEqual([file, true]);
    }
    for (const file of [
      "Assets/Resources/Network.json.meta",
      "Assets/Resources/Amiri-OFL.txt",
      "Assets/Resources/Domino/License.txt",
      "Assets/Resources/check.cjs",
      "Assets/Editor/Resources/tool.json",
      "Assets/Localization/README.md",
      "Assets/Plugins/Android/mainTemplate.gradle",
      "Assets/Plugins/Android/gradleTemplate.properties",
      "Assets/Harbour/link.xml",
      "Resources/plan.json",
      "Localization/ar.json",
    ]) {
      expect([file, await asked(file)]).toEqual([file, false]);
    }
  });

  it("what is named as not checked is not asked for again, and nothing is asked of a review", async () => {
    expect(await note(work(["sound"]), [], { caveats: ["not checked: the sound, no speaker here"] })).toBeNull();
    // Any other wording is not guessed at: the question itself says that such a caveat is enough, and comes once.
    expect(await note(work(["effects"]), [], { caveats: ["The old menu stays."] })).not.toBeNull();
    expect(await note(work(["effects"]), [["shot.png", "error"]], { wasAsked: true })).toBeNull();
    expect(await note(work(["sound"], "review"), [])).toBeNull();
  });

  it("is told what its files do not show, without being asked for anything", async () => {
    const noted = async (of: GameWork, ...files: Array<[string, Buffer | string]>) =>
      noteOnProofs(of, await read(await Promise.all(files.map(([name, content]) => put(name, content)))));
    expect(await noted(work(["sound"]), SILENT)).toMatch(/"s\.mp4": a recording without a sound track.*Go on if your report claims nothing/s);
    expect(await noted(work(["effects"]), SILENT)).toBeNull();
    expect(await noted(work(["effects"]), PICTURE, ["x.png", "error"])).toContain('"x.png": neither a picture');
    expect(await noted(work(["sound"]), PICTURE)).toBeNull();
  });

  it("hears nothing about a file whose place a newer and better one has taken", async () => {
    const folder = await agedRoot();
    const at = async (name: string, content: Buffer | string, minutes: number): Promise<EvidenceAttachment> => {
      const file = path.join(folder, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
      const time = new Date(Date.now() + minutes * MINUTE);
      await utimes(file, time, time);
      return { id: name, kind: "file", label: name, path: file, url: null, mimeType: null, sizeBytes: null, caption: "" };
    };
    await at("Assets/Ready.cs", "x", 40);
    const both = mp4(["vide", "soun"]);
    const [round1, error, picture, silent, round2] = [
      await at("round1.mp4", both, 20),
      await at("error.png", "error", 20),
      await at("now.png", png(), 60),
      await at("silent.mp4", mp4(["vide"]), 60),
      await at("round2.mp4", both, 60),
    ];
    const noted = async (...now: EvidenceAttachment[]) =>
      noteOnProofs(
        work(["sound"]),
        await readProofs({
          evidence: [now, [round1, error]].map((attachments) => ({ attachments, createdAt: Date.now() })),
          changedFiles: ["Assets/Ready.cs"],
          root: folder,
          engine: null,
          cacheRoot: null,
        }),
      );
    expect(await noted(round2)).toBeNull();
    expect(await noted(round2, silent)).toBeNull();
    // A new picture says nothing about what the old recording showed.
    expect(await noted(picture)).toMatch(/"round1\.mp4": .*older than the last change/);
    expect(await noted(picture)).not.toContain("error.png");
    expect(await noted(silent)).toMatch(/silent\.mp4.*round1\.mp4/);
    expect(await noted()).toMatch(/round1\.mp4.*error\.png/);
  });
});
