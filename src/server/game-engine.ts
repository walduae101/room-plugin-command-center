import fs from "node:fs";
import path from "node:path";
import { BoundedMap } from "./bounded-map";
import { isSafeAbsoluteLocalPath } from "./evidence-media";
import { readSafeText } from "./safe-text";

/** What a project's own files say about its engine. Only names and versions, never other text of the files. */
export type GameEngine = {
  name: "Unity" | "Unreal" | "Godot" | "Flame" | "Web";
  facts: string;
  /** It has a scene of its own that a build starts with, so there is a game already. False: nobody can tell from here. */
  hasScene: boolean;
};

const VERSION = "[~^]?\\d[\\w.-]{0,30}";
const WEB_ENGINES = ["phaser", "playcanvas", "excalibur", "melonjs", "kaplay", "kaboom"];
const NO_GAME_FOLDERS = new Set(["node_modules", "Library", "Temp", "Logs", "dist", "build", "obj", "bin"]);
/** A game often lies beside its server and its notes, for example in "Game/Unity". */
const MAX_DEPTH = 2;
const MAX_FOLDERS = 120;
/** The scene that comes with a new Unity project is no game yet. */
const UNITY_SCENE = /^\s*path: (?!.*\/SampleScene\.unity).+\.unity\s*$/m;

/** Without `devDependencies`: what a site only uses to try something out does not make it a game. */
function dependenciesOf(file: string, root: string): Record<string, unknown> {
  try {
    const { dependencies } = JSON.parse(readSafeText(file, root) || "{}") as Record<string, object | undefined>;
    return { ...dependencies };
  } catch {
    return {};
  }
}

function engineIn(folder: string, names: readonly string[], root: string): GameEngine | null {
  const read = (name: string) => (names.includes(name.split("/")[0]!) ? readSafeText(path.join(folder, name), root) : "");
  const say = (...facts: Array<string | undefined>) => facts.filter(Boolean).join(", ");

  const unity = read("ProjectSettings/ProjectVersion.txt").match(new RegExp(`m_EditorVersion:\\s*(${VERSION})`))?.[1];
  if (unity) {
    const packages = names.includes("Packages") ? dependenciesOf(path.join(folder, "Packages/manifest.json"), root) : {};
    const has = (name: string, words: string) => (name in packages ? words : undefined);
    return {
      name: "Unity",
      hasScene: UNITY_SCENE.test(read("ProjectSettings/EditorBuildSettings.asset")),
      facts: say(
        `Unity ${unity}`,
        has("com.unity.render-pipelines.universal", "URP package"),
        has("com.unity.render-pipelines.high-definition", "HDRP package"),
        has("com.unity.inputsystem", "Input System package"),
        has("com.unity.netcode.gameobjects", "Netcode package"),
      ),
    };
  }
  const godot = read("project.godot");
  if (godot) {
    const features = godot.match(/config\/features=PackedStringArray\(([^)\n]{0,200})\)/)?.[1] ?? "";
    return {
      name: "Godot",
      hasScene: /^run\/main_scene="[^"\n]+"/m.test(godot),
      facts: say("Godot", ...[...features.matchAll(/"([A-Za-z0-9][A-Za-z0-9.+ ]{0,23})"/g)].slice(0, 3).map((found) => found[1])),
    };
  }
  const uproject = names.find((name) => name.toLowerCase().endsWith(".uproject"));
  if (uproject) {
    const version = read(uproject).match(/"EngineAssociation"\s*:\s*"([\d.]{1,12})"/)?.[1];
    return {
      name: "Unreal",
      hasScene: /^GameDefaultMap=\/Game\//m.test(read("Config/DefaultEngine.ini")),
      facts: say(version ? `Unreal Engine ${version}` : "Unreal Engine"),
    };
  }
  if (/^\s+flame:/m.test(read("pubspec.yaml"))) return { name: "Flame", hasScene: false, facts: "Flutter with Flame" };
  if (!names.includes("package.json")) return null;
  const web = dependenciesOf(path.join(folder, "package.json"), root);
  const library = WEB_ENGINES.find((name) => name in web);
  if (!library) return null;
  const version = String(web[library]).match(new RegExp(`^${VERSION}$`))?.[0];
  return { name: "Web", hasScene: false, facts: say(version ? `${library} ${version}` : library) };
}

/** Folder by folder, the nearest first. A library of a page stands back behind an engine: it may be a small demo of the game. */
function findEngine(root: string): GameEngine | null {
  let web: GameEngine | null = null;
  let seen = 0;
  let level = [root];
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const folder of level) {
      if ((seen += 1) > MAX_FOLDERS) return web;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        continue; // A folder that cannot be read says nothing.
      }
      const engine = engineIn(folder, entries.map(({ name }) => name), root);
      if (engine && engine.name !== "Web") return engine;
      web ??= engine;
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith(".") && !NO_GAME_FOLDERS.has(entry.name)) next.push(path.join(folder, entry.name));
      }
    }
    level = next;
  }
  return web;
}

/** A look into the folder on every start of an agent would be too much, and an engine does not change by the minute. */
const known = new BoundedMap<string, { engine: GameEngine | null }>(200, 5 * 60_000);

/** The engine in a project's folder or up to two folders down. Null: none was found. */
export function readGameEngine(root: string | null | undefined): GameEngine | null {
  if (!root || !isSafeAbsoluteLocalPath(root)) return null;
  const before = known.get(root);
  if (before) return before.engine;
  const engine = findEngine(root);
  known.set(root, { engine });
  return engine;
}
