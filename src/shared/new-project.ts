import { arabic } from "./arabic";
/** What the owner typed to start a project: a link to GitHub, a folder, or his idea. `words` is the goal he gave. */
export type ProjectIdea =
  | { kind: "github"; fullName: string; name: string; words: string }
  | { kind: "folder"; path: string; name: string; words: string }
  | { kind: "idea"; name: string; words: string };

const GITHUB_LINK =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#]\S*)?(?=\s|$)|^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=\s|$)/iu;
const FOLDER_LINE = /^(?:[a-z]:[\\/]|\\\\[^\\]|~?\/)/iu;

/** Everything in front of the thing itself: "I want you to build me a …", "أريد أن تبني لي …". */
const ASKING =
  /^(?:please|kindly|can you|could you|i(?:'d| would)? (?:want|need|like)(?: you)?(?: to)?|let'?s|build|make|create|develop|design|write|code|me|us|a|an|the|من فضلك|لو سمحت|(?:أ|ا)ريد(?: منكم?)?|(?:أ|ا)بغى|(?:أ|ا)بي|(?:أ|ا)حتاج|نريد|نحتاج|(?:أ|ا)ن|ابن[يِ]?|تبن(?:ي|وا)|اعمل|تعمل(?:وا)?|تصنع(?:وا)?|(?:أ|ا)نشئ|تنشئ(?:وا)?|صمم|تصمم(?:وا)?|اكتب|(?:أ|ا)يض(?:اً|ًا)|مثل(?:اً|ًا)|سو[يِّ]*|لي|لنا)(?=\s)\s+/iu;
/** Here the thing itself is named and the sentence goes on about it: "a site for dates | that works on phones". */
const GOES_ON =
  /^(?:that|which|who|where|when|so|because|الذي|التي|الذين|حيث|بحيث|لكي|كي|حتى|وهو|وهي|[يت](?:عمل|كون|مكن|ساعد|عرض|سمح|ستطيع|تيح)(?:ني|نا|ك|كم|ه|ها|هم|ون|ين)?)$/iu;
/** The next phrase of the sentence begins with one of these: "a site for dates | on phones". */
const JOINS = /^(?:and|or|of|for|on|in|at|to|by|with|from|about|و|أو|على|في|من|إلى|الى|عن|مع|بين|عند|بدون)$/iu;
/** A name does not end with one of these: "a site for dates on". */
const LEADS_ON = new RegExp(arabic`${JOINS.source}|^(?:the|a|an|my|our|كل)$`, "iu");
const LINK = /(?:https?:\/\/|www\.)\S+/giu;
const MOST_WORDS = 5;
const MOST_CHARS = 40;
/** Where the name of a sentence that goes on ends with a whole phrase, in English also a little later. */
const LAST_END = MOST_WORDS + 2;

/** The page of a link is a name: "https://www.perfume.com/shop/" is the "shop", "https://perfume.com" is "perfume". */
function nameOfLink(link: string): string {
  const [host = "", ...path] = link.replace(/^https?:\/\//iu, "").replace(/^www\./iu, "").split(/[?#]/u)[0]!.split("/").filter(Boolean);
  return path.at(-1) ?? host.split(".")[0]!;
}

const lengthOf = (words: readonly string[]) => words.join(" ").length;

/** How many of the words are the name. One that breaks off in the middle of a phrase reads like a mistake. */
function wordsOfName(words: readonly string[]): number {
  if (words.length <= MOST_WORDS && lengthOf(words) <= MOST_CHARS) return words.length;
  if (/\p{Script=Arabic}/u.test(words[0]!)) {
    // The thing comes first here and what is said about it after: «متجر عطور على الإنترنت | سهل على الهاتف».
    const join = words.findIndex((word, at) => at > 0 && JOINS.test(word));
    if (join > 3 && join <= MOST_WORDS && !words.slice(0, join).some((word) => word.startsWith(arabic`وال`))) return join;
    const end = join > 0 && join <= 3 ? join + 2 : 3;
    // «منصة تعليم لغة» is not «منصة تعليم لغة الإشارة», nor «موقع عن تاريخ» «موقع عن تاريخ دبي».
    return !words[end - 1]?.startsWith(arabic`ال`) && (join === 1 || words[end]?.startsWith(arabic`ال`)) ? end + 1 : end;
  }
  // The thing comes last here: "my small family restaurant | in Dubai".
  const ends = words.flatMap((word, at) => (at > 1 && at <= LAST_END && JOINS.test(word) && lengthOf(words.slice(0, at)) <= MOST_CHARS ? [at] : []));
  return ends.at(-1) ?? MOST_WORDS;
}

/** A short name out of a longer sentence: its first words without the asking around them. */
export function nameFromWords(sentence: string): string {
  const link = sentence.match(LINK)?.[0];
  const words = sentence.replace(LINK, " ").trim() || (link ? nameOfLink(link) : "");
  const said = words.trim().split(/[\n.!?؟،,;؛:]/u)[0]!.trim();
  let rest = said;
  while (ASKING.test(rest)) rest = rest.replace(ASKING, "");
  const all = (rest || words.trim()).split(/\s+/);
  const goesOn = all.findIndex((word, at) => at > 1 && GOES_ON.test(word));
  const thing = goesOn < 0 ? all : all.slice(0, goesOn);
  const kept = thing.slice(0, wordsOfName(thing));
  while (kept.length > 1 && (lengthOf(kept) > MOST_CHARS || LEADS_ON.test(kept.at(-1)!))) kept.pop();
  // «أريد متجراً كبيراً»: alone it is «متجر كبير».
  for (let at = 0; rest !== said && /(?:اً|ًا)$/u.test(kept[at] ?? ""); at += 1) kept[at] = kept[at]!.slice(0, -2);
  const name = kept.join(" ").slice(0, MOST_CHARS);
  return name.charAt(0).toLocaleUpperCase("en") + name.slice(1);
}

/** The last part of a path, however it is written. */
export const folderName = (path: string): string => path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";

/** A link that nothing can be fetched from: only a project on GitHub can. */
export const startsWithOtherLink = (text: string): boolean =>
  /^(?:https?:\/\/|www\.)/iu.test(text.trim()) && readProjectIdea(text).kind === "idea";

export function readProjectIdea(text: string): ProjectIdea {
  const typed = text.trim();
  const link = GITHUB_LINK.exec(typed);
  if (link) {
    const [owner, name] = [link[1] ?? link[3]!, link[2] ?? link[4]!];
    return { kind: "github", fullName: `${owner}/${name}`, name, words: typed.slice(link[0].length).trim() };
  }
  const [firstLine = "", ...more] = typed.split(/\r?\n/);
  const path = firstLine.trim().replace(/^["'«]|["'»]$/gu, "").trim();
  if (FOLDER_LINE.test(path)) return { kind: "folder", path, name: folderName(path), words: more.join("\n").trim() };
  return { kind: "idea", name: nameFromWords(typed), words: typed };
}

/**
 * Where most of his projects are kept, or null before he has one. Sorted, because the page and the server
 * list them in a different order, and he starts with the folder that he read on the page.
 */
export function usualParentFolder(paths: readonly (string | null | undefined)[]): string | null {
  const counted = new Map<string, { folder: string; count: number }>();
  for (const path of [...paths].sort()) {
    const cut = path?.replace(/[\\/]+$/, "") ?? "";
    const end = Math.max(cut.lastIndexOf("\\"), cut.lastIndexOf("/"));
    if (end <= 0) continue;
    const folder = cut.slice(0, end);
    // "C:" alone is the drive, not a folder for projects.
    if (/^[a-z]:$/i.test(folder)) continue;
    const key = folder.replaceAll("\\", "/").toLowerCase();
    const known = counted.get(key);
    counted.set(key, { folder: known?.folder ?? folder, count: (known?.count ?? 0) + 1 });
  }
  return [...counted.values()].sort((a, b) => b.count - a.count)[0]?.folder ?? null;
}
