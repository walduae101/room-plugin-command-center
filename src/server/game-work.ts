import { resolveSeatRoleKey, type AgentSeat, type ProjectProfile, type SeatRoleIconKey, type TaskItem } from "../shared/ui-model";
import { AR, normalizeForMatching } from "../shared/owner-gates";
import { readGameEngine, type GameEngine } from "./game-engine";
import {
  MAYBE_REPAIR_RULE,
  MAYBE_REVIEW_RULE,
  MEASURES,
  NUMBER,
  ORDERS_CHANGE,
  PREVIEWS,
  REVIEW_RULE,
  TEAM_CHOOSES,
  buildAfterHisWords,
  formatLooks,
  jobOf,
  readReview,
  visibleWorkOf,
  words,
  type ProjectLook,
  type ScreenJob,
  type TaskWords,
  type VisibleRole,
} from "./visible-work";

/**
 * The one source of what the team is told about games: which work is work on a game, which part of the game
 * it touches, and what each step needs to know for it. It stands beside the rules for screens of apps and
 * pages in visible-work.ts and uses their looks, previews and measures. Like there, the kind is a guess from
 * words, so it only adds advice.
 */

/** Which parts of a game a task touches. The order is the way of a player through it. */
export const GAME_SURFACES = ["entry", "lobby", "controls", "banner", "loadout", "hud", "results", "sound", "effects"] as const;
export type GameSurface = (typeof GAME_SURFACES)[number];
/** - `new`: there is no game yet. `broad`: much of a game gets better. `part`: one piece. `repair`: one fault. `review`: change nothing. */
export type GameJob = "new" | "broad" | "part" | "repair" | "review";
export type GameWork = {
  job: GameJob;
  surfaces: GameSurface[];
  /** It is about the identity of the game, not only about a piece that follows it. */
  asksLook: boolean;
  /** A new identity is asked for on purpose, also where the game has one. */
  replacesLook?: boolean;
  /** It is about how fast it runs, so only a measured value shows the result. */
  isAboutSpeed?: boolean;
  /** It asks to look at something and does not clearly forbid changes. Its agent reads which it is. */
  mayBeReview?: boolean;
  /** Its title may only name a fault, such as "Crash screen", or ask to repair one. Its agent reads which it is. */
  mayBeRepair?: boolean;
};
export type GameContext = { isGame: boolean; engine: GameEngine | null };

// ---------------------------------------------------------------------------------------------------------
// Which work is work on a game.

/** Sounds like a game and is none. Taken out before anything else is read. */
const NO_GAME = [
  /https?:\/\/\S+|[a-z0-9-]+(?:\.[a-z0-9-]+){2,}/gu,
  words("(?:hotel|office|building|hospital|clinic|bank|reception|apartment) lobb(?:y|ies)|lobb(?:y|ies) (?:of|in|at) (?:the |a |our )?(?:hotel|office|building|hospital|clinic|bank)", "gu"),
  words("(?:mentor|dating|job|investor|buyer|roommate|talent) match ?-?making|(?:dark|light|night|edit|view|focus) mode cards?", "gu"),
  words("(?:call|meeting|webinar|conference) lobb(?:y|ies)|lobb(?:y|ies) (?:of|for|before|in) (?:the |a |our )?(?:video )?(?:calls?|meetings?|webinars?)", "gu"),
  words(`${AR}(?:لوبي|ردهه) ${AR}(?:فندق|شركه|مبني|عياده|مستشفي|بنك|استقبال)`, "gu"),
  words("(?:restaurant|food|lunch|dinner|breakfast|drinks?|cafe|coffee|bar) menus?|menus? (?:of|for|at) (?:the |a |our )?(?:[a-z]+ )?(?:restaurant|cafe|coffee ?shop|bar|kitchen)", "gu"),
  words(`${AR}(?:قائمه|قوائم) ${AR}(?:طعام|مطعم|مطاعم|وجبات|ماكولات|مشروبات|مقهي|اكل|اسعار)(?: ${AR}(?:مطعم|مقهي))?`, "gu"),
  words(`(?:sales|admin|analytics|reporting|finance) (?:dashboards?|panels?|boards?)|${AR}لوح(?:ه|ات) ${AR}(?:مبيعات|تقارير|اداره|تحكم|مشرف|ماليه)`, "gu"),
  words("(?:audio|voice|sound|music) (?:services?|apis?|servers?|drivers?|calls?|messages?|notes?|streams?|providers?|uploads?)|text[- ]to[- ]speech|speech[- ]to[- ]text|tts", "gu"),
  words(`${AR}خدم(?:ه|ات) ${AR}(?:صوت|صوتيات|صوتيه)|${AR}(?:مكالم(?:ه|ات)|رسال(?:ه)?|رسائل|ملاحظ(?:ه|ات)) ${AR}صوتيه`, "gu"),
  words("(?:production|release|store|launch|market)[- ]ready", "gu"),
  words(`(?:video|audio|voice|music|media|mp3|podcast) players?|${AR}مشغل[\\p{L}]* ${AR}(?:صوت|فيديو|موسيقي|وسائط)`, "gu"),
  words("sfx (?:archives?|installers?|modules?|files?)|7z sfx", "gu"),
  words("(?:warehouse|stock|store|shop|product) inventory|inventory (?:management|system|count)", "gu"),
  words(`${AR}مخزون ${AR}(?:متجر|بضائع|بضاعه|منتجات|مواد)`, "gu"),
  words(`olympic games|${AR}العاب ${AR}(?:اولمبي(?:ه)?|رياضيه|قوي|ناريه)`, "gu"),
  words("game[- ]chang(?:er|ers|ing)|game (?:plan|theory)|ball ?game|(?:third|first|3rd)[- ]party|(?:log|api|sdk|access) levels?", "gu"),
  words("(?:video |board )?(?:game|toy)s? (?:stores?|shops?)|(?:web ?site|landing page|store page|blog|press kit|trailer page) (?:for|about|of) (?:the |our |a |my )?(?:[\\p{L}-]+ ){0,2}games?", "gu"),
  words(`${AR}(?:متجر|محل|متاجر|مدينه|موقع|مدونه|صفحه (?:ال)?هبوط) (?:(?:ل|لل)?بيع )?${AR}(?:العاب|لعب(?:ه)?)(?: ${AR}اطفال)?`, "gu"),
  words(`${AR}جول(?:ه|ات) ${AR}(?:اختبار|فحص|مراجعه|تصوير|تعريفيه|قبول)`, "gu"),
  words(`${AR}مكاف(?:اه|ات) ${AR}(?:موظف|موظفين|نهايه الخدمه|سنويه)`, "gu"),
];

const GAME = words(
  `(?:video |board |card |mobile |mini[ -]?)?games?|gamers?|game ?play|${AR}(?:لعبه|لعبت(?:نا|ي|ك|ه|ها)|لعبتان|لعبتين|العاب|العاب(?:نا|ي|ك|ه|ها))`,
);
/** "A loyalty app for cafes with a small game" is an app. "A card game app" is a game. */
const ORDINARY_PRODUCT = words(
  `apps?|applications?|web ?sites?|platforms?|systems?|dashboards?|stores?|shops?|services?|${AR}(?:تطبيقا?|موقعا?|متجرا?|منصه|نظاما?|خدمه|لوحه|بوابه)`,
  "gu",
);
const WORDS_BETWEEN = 3;

const clean = (text: string | undefined) =>
  NO_GAME.reduce((rest, re) => rest.replace(re, " "), normalizeForMatching(text ?? ""))
    .replace(/[ \t]+/g, " ")
    .trim();

/** A product that plays a game with somebody, or gets one beside the rest, is no game by that. Only for a goal, where a task may well add one. */
const GAME_BESIDE = words(
  `play(?:s|ing)? (?!(?:the|our|this|my) )(?:[a-z]+ ){0,2}games?|(?:add|include|with) (?:an? )?(?:[\\p{L}-]+ ){0,2}games?|(?:يلعب|تلعب|نلعب|العب)(?: مع [\\p{L}]+)? (?:لعبه|العابا?)|[وف]?(?:اضف|اضافه|مع|فيه|فيها) (?:لعبه|العابا?)`,
  "gu",
);

function isAboutGame(cleaned: string): boolean {
  const at = cleaned.search(GAME);
  if (at < 0) return false;
  const product = [...cleaned.slice(0, at + 1).matchAll(ORDINARY_PRODUCT)].at(-1);
  if (!product) return true;
  const between = cleaned.slice(product.index + product[0].length, at).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return between.length < WORDS_BETWEEN;
}

/** Whether a project is a game, from its engine, its goal and its name. */
export function gameContextOf(
  project: Pick<ProjectProfile, "name" | "ultimateGoal" | "sourcePath"> | null | undefined,
  goal = project?.ultimateGoal,
): GameContext {
  const engine = readGameEngine(project?.sourcePath);
  return { engine, isGame: engine !== null || isAboutGame(clean(goal).replace(GAME_BESIDE, " ")) || isAboutGame(clean(project?.name)) };
}

const WIN_EN = "(?:victory|defeat|win|winning|los(?:e|ing|s)|game ?over|end[- ]of[- ](?:the[- ])?(?:round|match|game))";
const WIN_AR = "(?:ال)?(?:فوز|خساره|هزيمه|تعادل)";

/** These say "game" by themselves. */
const SURE: Partial<Record<GameSurface, RegExp>> = {
  lobby: words(
    `lobb(?:y|ies)|match ?-?mak(?:ing|er)|ready[- ](?:buttons?|checks?)|ready-up|player (?:panels?|slots?)|${AR}لوبي(?:ات|ا)?|${AR}ردهه (?:ال)?(?:لعب|لعبه|العاب|لاعبين)|${AR}(?:زرا?|علامه) ${AR}(?:جاهزيه|استعداد)|${AR}جاهزيه (?:ال)?لاعب(?:ين)?|${AR}لوح(?:ه|ات) (?:ال)?لاعب(?:ين)?|${AR}(?:مطابقه|توفيق) (?:بين )?(?:ال)?لاعبين|البحث عن (?:ال)?(?:خصم|منافس|لاعبين)`,
  ),
  controls: words(
    `game ?pads?|joy ?sticks?|dual ?(?:sense|shock)|(?:xbox|playstation) controllers?|pause menus?|${AR}(?:ذراع|اذرع|عصا|يد) (?:ال)?تحكم|${AR}زرا? ${AR}(?:جاهزيه|لعب)`,
  ),
  banner: words(`(?:game )?mode cards?|${AR}بطاق(?:ه|ات) (?:ال)?(?:طور|اطوار|انماط اللعب|نمط اللعب)`),
  loadout: words(
    `loadouts?|(?:hero|champion|weapon) (?:select(?:ion)?|picker)|${AR}(?:اختيار|تجهيز) (?:ال)?(?:بطل|سلاح|لاعب)`,
  ),
  hud: words(`huds?|game ?play|cross ?hairs?|kill ?feeds?|(?:stamina|mana) ?bars?|${AR}شريط (?:ال)?حياه|${AR}واجه(?:ه|ات) (?:ال)?(?:لعب|لاعب)|${AR}(?:حلقه|اسلوب) (?:ال)?لعب`),
  results: words(
    `${WIN_EN} (?:screens?|scenes?|moments?)|game ?over|rematch|${AR}شاش(?:ه|ات) ${WIN_AR}|${AR}(?:نهايه|نتيجه) (?:ال)?لعبه`,
  ),
  sound: words(`sfx|(?:hit|explosion|footstep|jump) sounds?|${AR}صوتا? ${AR}(?:ضربه|انفجار|خطوات|قفز(?:ه)?)`),
  effects: words(`vfx|(?:hit|explosion|muzzle) (?:effects?|flash(?:es)?|markers?|stop|sparks?)|${AR}مؤثر(?:ات|ا)? ${AR}(?:ضرب(?:ه|ات)|اصابه|انفجار|طلق(?:ه|ات))`),
};
/** These mean a game only where the text or the project already says that it is one. */
const IN_GAME: Record<GameSurface, RegExp> = {
  entry: words(
    `main menus?|home screen|title screens?|start (?:screens?|menus?)|splash|intros?|loading(?: screens?| bars?)?|log-?in|onboarding|tutorials?|${AR}قائمه (?:ال)?رئيسيه|${AR}شاش(?:ه|ات) (?:ال)?(?:بدايه|بدء|رئيسيه|تحميل|دخول)|${AR}(?:مقدمه|شاره البدايه)`,
  ),
  lobby: words(`invit(?:e|es|ations?)|part(?:y|ies)|squads?|(?:game|play|waiting) rooms?|room (?:list|screen|code)s?|player (?:cards?|profiles?)|${AR}(?:دعوه|دعوات|ردهه)|${AR}(?:غرفه|غرف) (?:ال)?(?:لعب|انتظار|لاعبين)|${AR}شاش(?:ه|ات) (?:ال)?غرف(?:ه)?|${AR}اختيار (?:ال)?(?:نمط|طور|لعبه)`),
  controls: words(`menus?|buttons?|dialogs?|modals?|pop-?ups?|settings|key ?bindings?|touch controls?|${AR}(?:قائمه|قوائم|زرا?|ازرارا?|اعدادات)|${AR}(?:نافذه|نوافذ) (?:ال)?(?:منبثقه|حوار)`),
  banner: words(`banners?|(?:event|game|level) cards?|key art|cover art|${AR}(?:بنرا?|بنرات|لافته|لافتات)|${AR}بطاق(?:ه|ات) (?:ال)?(?:لعبه|العاب|حدث|احداث|نمط|انماط)`),
  loadout: words(`inventor(?:y|ies)|skins?|equipment|equip|avatars?|outfits?|character (?:select(?:ion)?|picker)|${AR}(?:مخزون|ازياء|مقتنيات)|${AR}(?:اختيار|تجهيز) (?:ال)?(?:شخصيه|مركبه)`),
  hud: words(
    `scores?|health ?bars?|timers?|countdowns?|cameras?|mini-?maps?|levels?|enem(?:y|ies)|boss(?:es)?|player movement|physics|${AR}(?:كاميرا|عدو|اعداء|مؤقت|خريطه مصغره)|${AR}(?:مراحل|مرحله|مستويات) (?:ال)?لعب(?:ه)?|${AR}حركه (?:ال)?(?:لاعب|شخصيه)`,
  ),
  results: words(
    `results? screens?|play again|victor(?:y|ies)|defeats?|podiums?|rewards?|celebrations?|wins?|winners?|scoreboards?|leaderboards?|${AR}(?:فوز|فائز|خساره|تعادل|احتفالا?|مكاف(?:اه|ات)|تتويج)|${AR}شاش(?:ه|ات) (?:ال)?(?:نتيجه|نتائج|نهايه)|${AR}لوح(?:ه|ات) (?:ال)?(?:نتائج|صداره|نقاط)|${AR}(?:نتيجه|نتائج|نهايه) (?:ال)?(?:جوله|مباراه|لعبه)|${AR}اعاده (?:ال)?لعب`,
  ),
  sound: words(`sounds?|audio|music|soundtracks?|voice-?overs?|jingles?|${AR}(?:صوت|صوت(?:ا|ه|ها|ي|يه|يا)|اصواتا?|صوتيات|موسيقي)`),
  effects: words(`effects?|particles?|shaders?|animat(?:ions?|e|ed)|motion|transitions?|screen ?shake|haptics?|vibrations?|lighting|${AR}(?:مؤثرا?|مؤثرات|جسيمات|حركه|حركات|تحريك|انتقال|انتقالات|اهتزاز|اضاءه|توهج)`),
};
/** Work on the game itself that names none of its parts. */
const PLAYED = words(`games?|rounds?|matches|characters?|playable|play(?:ing)?|${AR}(?:لعبه|العاب|لعب|جوله|جولات|مباراه|مباريات|شخصيه|شخصيات)`);
const SPEED = words(
  `performance|frame ?(?:rates?|times?|drops?)|fps|draw ?calls?|stutter(?:s|ing)?|lag(?:s|gy)?|${AR}(?:اداء|تقطيع|سلاسه)|${AR}(?:زمن|معدل|عدد) ${AR}اطارات`,
);
const TECHNICAL = words(
  `databases?|schemas?|migrations?|apis?|endpoints?|back ?end|servers?|sql|webhooks?|ci|deploy(?:s|ing|ment)?|releas(?:e|es|ing)(?![- ](?:quality|ready))|load tests?|permissions?|audits?|evidence|provenance|sign(?:ing|ed)|upload(?:s|ing)?|publish(?:ing)?|certificates?|licen[cs]es?|backups?|restore|archives?|hash(?:es)?|receipts?|installers?|packag(?:e|es|ing)|apk|aab|ipa|telemetry|docs?|documentation|readme|${AR}(?:قاعده|قواعد) (?:ال)?بيانات|${AR}(?:خادم|خوادم|خدمه|خدمات|نشر|اصدار|توقيع|رفع(?! (?:ال)?(?:مستوي|جوده|اداء))|صلاحيات|تدقيق|جرد|ادله|ترخيص|تراخيص|حقوق|ارشيف|بصمه|ايصال|ايصالات|سجل|سجلات|حزمه|مثبت|توثيق|وثائق|ترقيه)|${AR}اختبار(?:ات)? (?:ال)?حمل|${AR}نسخ(?:ه)? (?:ال)?احتياطي(?:ه)?`,
);
/** Stored data is no surface, whatever it is stored for. */
const STORED = words(`databases?|schemas?|migrations?|backups?|${AR}(?:قاعده|قواعد) (?:ال)?بيانات|${AR}نسخ(?:ه)? (?:ال)?احتياطي(?:ه)?`);

const NO_WHOLE_GAME = "(?! (?:modes?|menus?|lobb|huds?|screens?|sounds?|servers?|cards?|settings|icons?|pages?|logos?|over|controllers?|pads?|builds?|files?|engine|state|loop|results?))";
const NEW_GAME = words(
  `(?:design|build|create|make|develop|start) (?:me |us )?(?:an?|new)(?: new)? (?:(?!(?:for|of|in|to|on|with|from|into) )[\\p{L}\\p{N}-]+ ){0,4}?games?${NO_WHOLE_GAME}|new games?${NO_WHOLE_GAME}|(?:صمم|تصميم|ابن|ابني|بناء|انشئ|انشاء|اصنع|صناعه|اعمل|طور|تطوير|نفذ|اريد|نريد)(?: (?:لي|لنا))? (?:لعبه|العابا?)`,
);
/** Work on the files of a game that is there. */
const PACKAGE = words(`apk|aab|ipa|bundle|gradle|release build|signed|build file|موقعه|حزمه|(?:اعد|اعاده) بناء`);
const LOOK = words(
  `(?:visual|art|game|brand|artistic)(?: and [a-z]+)? identity|identity (?:of|for) (?:the |our |this )?(?:[\\p{L}-]+ )?game|art (?:direction|style)|visual (?:style|direction)|look and feel|mood ?boards?|${AR}(?:هويه|اخراج) (?:ال)?(?:لعبه|بصري(?:ه)?|فني(?:ه)?|جديده)|${AR}(?:توجه|اتجاه|اسلوب|طابع) (?:ال)?(?:فني|بصري)`,
);
const BETTER_EN = "(?:re-?design|overhaul|revamp|polish|improve|elevate|refresh|upgrade|rework)";
const BETTER_AR = "[وف]?(?:حسن|تحسين|طور|تطوير|ارفع|رفع|اصقل|صقل|جدد|تجديد|(?:اعد|اعاده) تصميم)";
const BROAD = words(
  `${BETTER_EN} (?:the |our |my )?(?:whole |entire |full |complete )?(?:(?:look|feel|experience|quality|presentation|look and feel) of (?:the |our )?)?(?:game|player experience|game experience|play experience)${NO_WHOLE_GAME}|(?:all|every)(?: the| of the)? (?:game |main )?(?:screens?|menus?|scenes?)|${BETTER_AR} (?:كل |كامل |مستوي |جوده )?(?:(?:تجربه|شكل|مظهر|واجهات|شاشات|اخراج) )?${AR}لعبه(?: كامله| كلها)?|${BETTER_AR} (?:كل |كامل )?تجربه (?:ال)?(?:لاعب|لعب)|(?:كل|جميع) (?:ال)?(?:شاشات|واجهات|قوائم|مشاهد)`,
);
const FAULT = words(
  `(?:no|missing|wrong|delayed|late|broken|crackling|repeat(?:s|ed|ing)?|stuck|stutter(?:s|ing)?|flicker(?:s|ing)?) |(?:does(?:n't| not)|do(?:n't| not)|won't|not) (?:play|show|stop|work|start|respond|appear)[a-z]*|crash(?:es|ed|ing)?|${AR}(?:متاخر|مكرر|مشوه|مقطوع|متقطع)[\\p{L}]*|(?:لا|لم) (?:يعمل|تعمل|يظهر|تظهر|يصدر|يسمع|يتوقف|يستجيب|يبدا)|(?:يتكرر|يتاخر|يتقطع|تتكرر|ينقطع|يومض)`,
);
const LARGE = 3;

/** Only what no ordinary project has: a web server keeps files in Content, too. */
const GAME_FILES = /(?:^|[\\/])ProjectSettings[\\/]|\.(?:unity|prefab|uasset|umap|uproject|tscn|gd|gdshader|shadergraph)$/;
/** "Assets/UI/LobbyView.cs" says "lobby view". */
const wordsOfPaths = (paths: readonly string[]) =>
  normalizeForMatching(paths.join(" ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^\p{L}\p{N}]+/gu, " "));

/** Folders where the team keeps its checks and records. Work that owns nothing else is none on the game, whatever its title names. */
const RECORDS = /(?:^|\/)(?:\.[^/]+|qa|evidence|docs?|reports?|logs?|tools?|screenshots?|captures?|recordings?)(?:\/|$)/i;
const SOURCES = /(?:^|\/)(?:src|assets|scenes|content|source)\//i;
export function isRecord(file: string): boolean {
  const name = file.replaceAll("\\", "/");
  return RECORDS.test(name) && !SOURCES.test(name) && !GAME_FILES.test(name);
}

/** A server, a release or a record is what a title is about when it is named first: "the inventory of the sounds", not "the button waits for the server". */
function isTechnicalTitle(title: string, isGame: boolean): boolean {
  const technical = title.search(TECHNICAL);
  if (technical < 0 || surfacesIn(title, false).length > 0) return false;
  const parts = isGame ? GAME_SURFACES.map((surface) => title.search(IN_GAME[surface])).filter((at) => at >= 0) : [];
  return parts.length === 0 || technical < Math.min(...parts);
}

const surfacesIn = (text: string, isGame: boolean): GameSurface[] =>
  GAME_SURFACES.filter((surface) => SURE[surface]?.test(text) || (isGame && IN_GAME[surface].test(text)));

/** Null for all work that is not on a game, also in a project that is one: its servers, releases and records. */
export function gameWorkOf(task: TaskWords, context: GameContext | null = null): GameWork | null {
  const title = clean(task.title).replace(NUMBER, "");
  const [details, outcome] = [clean(task.description), clean(task.targetOutcome)] as const;
  const paths = task.ownedPaths ?? [];
  const more = `${details}\n${outcome}`;
  const isGame =
    Boolean(context?.isGame) ||
    [title, outcome, details].some(isAboutGame) ||
    surfacesIn(`${title}\n${outcome}`, false).length > 0 ||
    paths.some((file) => GAME_FILES.test(file));

  if (paths.length > 0 && paths.every(isRecord)) return null;
  // A game that has scenes has a look as well, however a title sounds that builds or develops it.
  const isThere = context?.engine?.hasScene === true;
  const isNew = !isThere && NEW_GAME.test(title) && !PACKAGE.test(title);
  const isBroad = BROAD.test(title) || BROAD.test(outcome);
  const isAboutLook = isGame && LOOK.test(`${title}\n${outcome}`);
  const replacesLook = isAboutLook && visibleWorkOf(task).screen?.replacesLook === true;
  const asksLook = replacesLook || (isAboutLook && !isThere);
  // As for screens: a long description names much in passing, so without help from the title only what is to be changed counts.
  const changed = more.split(/[.\n؛;]/).filter((part) => ORDERS_CHANGE.test(part.trim()));
  const inTitle = surfacesIn(title, isGame);
  const isTechnical = isTechnicalTitle(title, isGame);
  const elsewhere = isTechnical ? [] : surfacesIn([...changed, outcome].join("\n"), isGame);
  const inPaths = isGame && !isTechnical && inTitle.length + elsewhere.length === 0 ? surfacesIn(wordsOfPaths(paths), false) : [];
  const found = new Set(isTechnical ? [] : [...inTitle, ...elsewhere, ...inPaths]);
  const surfaces = GAME_SURFACES.filter((surface) => found.has(surface));

  if (STORED.test(title) && !isNew) return null;
  const isAboutSpeed = isGame && !isTechnical && SPEED.test(title);
  const isOnGame = surfaces.length > 0 || isAboutSpeed || (isGame && !isTechnical && (isNew || isBroad || isAboutLook || PLAYED.test(title)));
  if (!isOnGame) return null;

  const review = readReview(title, more);
  const { job, mayBeRepair } = jobOf(title, review, isNew, FAULT.test(title));
  return {
    job: job !== "follow" ? job : isBroad || isAboutLook || inTitle.length > LARGE ? "broad" : "part",
    surfaces,
    asksLook: asksLook || isNew,
    ...(replacesLook ? { replacesLook } : {}),
    ...(isAboutSpeed ? { isAboutSpeed } : {}),
    ...(review === "maybe" ? { mayBeReview: true } : {}),
    ...(mayBeRepair ? { mayBeRepair } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------
// What each step is told.

const SURFACE_RULES: Record<GameSurface, string> = {
  entry:
    "Entry and main menu: open with what this game is and one clear action, go on or start. A player who comes back is in the game quickly, and no intro plays that cannot be skipped. Loading shows the real state, and a failure shows the way out of it.",
  lobby:
    "Lobby and player panel: the scene in the middle explains the chosen mode, such as a table with its pieces, a vehicle in its garage or a crew at the place of its mission. Ready, invitation and connection stand beside the player they belong to. Play stands out, together with what still keeps the round from starting; progress, missions and news come after it. Party and selection are still there when the player comes back.",
  controls:
    "Menus and buttons: normal, focus, hover, pressed, cancelled, disabled with the reason, waiting, done and failed all look different, and the touch area keeps its size in each. A press is answered at once, but success only when it is certain. Quick presses repeat neither the request nor its effect. A closed window gives the focus back.",
  banner:
    "Banners and mode cards: original art with one point of attention, room for the text and a fitting crop for each shape. Title, time and action are texts of their own in the player's language, never part of the picture. A missing picture and an event that is over each have a proper substitute. No made-up countdowns, and nothing changes under the player's hand.",
  loadout:
    "Choice, equipment and inventory: show the item on the character or where it is used, and tell a preview from what is owned and what is worn. Show what a decision changes before it is confirmed. Going back loses no selection.",
  hud:
    "HUD and play: view, hand and path of play stay free. What the player decides by now stands apart from the background. An important warning is understood without sound and not by colour alone. A pause really stops a game for one; in connected play it says what goes on.",
  results:
    "End of a round: the result, why it came to that and what has changed, then play again and back. Win, loss, draw and a lost connection differ. Skipping the celebration doubles no reward and hides no next step.",
  sound:
    "Sound: moving, confirming, going back, warning and reward are one family of sounds. Set what goes first, the mix, how many sound at once and what keeps them from piling up; the background steps back for a critical signal. Music, effects and voices each have a volume and can be muted, and vibration is a choice.",
  effects:
    "Effects: particles and light come from where the event happens and cover neither a text nor the target. They end by themselves, and with reduced motion something calm says the same.",
};

/** The player's way through a game, for work that names none of its parts. */
const WHOLE_WAY = "entry, choice of the mode, ready, start of the round, result and the way back";

const BRIEF =
  "genre, players, length of a session, platform, engine with its version and renderer, means of control, and the performance targets the project really has";
const DIRECTION =
  "One direction that can be built: what the player feels; what they recognise this game by without its logo; a silhouette of its own; material, light, typeface and colours; how the interface moves and which sound is its own. Pick the one moment that deserves the strongest scene, and keep calm what happens dozens of times. The interface belongs to the world of the game: no admin dashboard, no glow over everything, no rows of equal cards.";
const CORE_IDEA =
  "Tie the scenes together with one idea out of the core of play. In a sea race, for example, each player's seal settles on the chart in the lobby, the course opens once the crew is complete, and in the results it returns to show where the race was decided. Find this game's own idea instead of using that one.";
const ONLY_ITS_OWN = "Take only what this game has. Add no shop, seasons, connected play or currency of your own.";
const EVENT_RULE =
  "which event starts it, who holds the state, what the player sees, hears and feels, and when it ends or is cancelled. For Ready: the button goes down with the press and shows that it waits; only when the server, or the game's own rules, confirm it, the player's mark settles with one short sound and a little light; a refusal gives the state back and shows how to try again; an answer that comes after the player has left is dropped. A request that has only started is no success.";
const FOLLOW =
  "The reference is the game as it is: its scenes, art, sounds, components and design notes. No new identity and no options to choose from.";
/** Once he has answered about the look in his own words, they say whether new options are made. */
const maybeThereRule = (hasHisWords: boolean): string =>
  `Look first whether this game was there before this task. If it had a scene that can be played, this is work on that game: change only what the task names, ${hasHisWords ? "" : "follow its look, ask nobody about a look "}and leave out what is said here about a new game.`;
const GAME_PREVIEWS =
  "For a game the previews show one moment of play and differ in composition and in how the interface belongs to its world. The concept of each says in short what the player feels, its material and light, how it moves and how it sounds, because all later work goes by it.";
const REPAIR_RULE =
  "This is one fault, so nothing is redesigned and nobody is asked about the look. Reproduce it, find the cause and change only that. Then try it again with quick presses, with leaving while it waits, in a second round and after a change of scene, and make sure that everything around it looks and sounds as before.";
const ASSETS =
  "Pictures, sounds and models: first what the project has and its licensed libraries, then free ones that fit, adapted or made for this game where needed. Write source and rights of each into the project's register and settle doubts in the team, never with the owner; keep one art style and the editable sources. Copy no characters, art or music of other games and upload nothing private.";
const PLAY_CHECKS =
  "Play it, from the first press to the next round. As far as the game has them: touch, mouse, keyboard and gamepad; Arabic right to left, English left to right and mixed lines; enlarged text and safe areas; and for sound and effects start, stop, repeat, skip, a change of scene, reduced motion and flicker.";
const DEVICES =
  "The order of devices for a game on Android: a phone of the owner that is connected and that nobody is using, then the emulator, then a service with cloud devices if the team has one, within budget and privacy. Each has a result of its own. A device named for the acceptance stays a caveat until the game ran on it.";
const PROOF =
  "A picture proves a still screen, a recording proves motion, and only a recording of the running game with its sound proves what is heard and whether both come together. All of them from after the last change. Say what you have played and what you saw or heard in it: a file that exists was not played, and a level meter does not tell how something sounds. What you could not hear or see in motion goes into caveats as \"not checked: ...\".";
const MEASURED =
  "Where speed matters, measure on the target device: frame time, CPU, GPU, memory, draw calls and how late a sound comes. Keep the target and the measured value apart, and the editor and the device too.";

/** Only what fits the engine and the work, and nothing the work depends on. */
function toolRule(work: GameWork, engine: GameEngine | null, role: VisibleRole): string {
  const has = (...surfaces: GameSurface[]) => surfaces.some((surface) => work.surfaces.includes(surface));
  const isLarge = work.job === "new" || work.job === "broad";
  const skills = [
    engine?.name === "Unity" ? "unity-development" : "",
    !engine || engine.name === "Unity" || engine.name === "Unreal" || engine.name === "Godot" ? "aaa-game-development for a 3D game" : "",
    ...(engine?.name === "Unity"
      ? [
          role !== "verify" && (isLarge || has("entry", "lobby", "controls", "banner", "loadout", "hud", "results")) ? "create-ui" : "",
          isLarge || has("sound") ? "route-audio-to-mixer-groups and optimize-audio" : "",
          role === "verify" || isLarge || work.isAboutSpeed || has("effects", "hud") ? "analyze-profiler-captures" : "",
        ]
      : []),
  ].filter(Boolean);
  return [
    skills.length > 0 ? `If your session lists them, these skills help: ${skills.join(", ")}.` : "",
    "Keep the project's interface system and renderer, and use the engine's own tools first.",
    role !== "verify" && (isLarge || has("effects")) ? "Effekseer only for an effect they cannot do." : "",
    "No skill, MCP server or tool is a condition: without it go on with the engine and the files, and note what could not be checked. Install no generator, buy nothing and publish nothing.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The rules of the parts this work touches; the first ones when it names many. */
const MAX_SURFACES = 4;
const rulesOf = (surfaces: readonly GameSurface[]) => surfaces.slice(0, MAX_SURFACES).map((surface) => SURFACE_RULES[surface]);

/**
 * What one step is told about work on a game. The planner settles one direction and what is built first,
 * the builder gets the parts he touches and how motion and sound meet in one event, the verifier plays it.
 */
export function formatGameWork(input: {
  work: GameWork;
  taskId?: string;
  role: VisibleRole;
  engine?: GameEngine | null;
  looks: readonly ProjectLook[];
  /** No step before this one could have made previews. */
  isFirstStep?: boolean;
  /** What this message says already, such as the choice the owner has just made. */
  told?: string;
  isTeamsChoice?: boolean;
}): string {
  const { work, role, engine = null } = input;
  // As for screens: a task that shall replace the look, or that he has answered in his own words, goes only by its own question.
  const own = input.looks.filter((look) => look.card.taskId === input.taskId);
  const hisWords = own.find((look) => look.by === "words");
  const looks = work.replacesLook || hisWords ? own : input.looks;
  const { job } = work;
  const isLarge = job === "new" || job === "broad";
  const hasLook = looks.length > 0;
  const isEvent = isLarge || work.surfaces.some((surface) => surface !== "banner");
  const previews = `${PREVIEWS}${input.isTeamsChoice ? TEAM_CHOOSES : ""} ${GAME_PREVIEWS}`;
  const lines: string[] = [
    engine
      ? `Found in the project's files: ${engine.facts}.`
      : job === "new"
        ? ""
        : "Its files did not tell the engine. Find it out before you change anything.",
    work.mayBeReview ? MAYBE_REVIEW_RULE : "",
    work.mayBeRepair ? MAYBE_REPAIR_RULE : "",
    // "Build the game" is said of both, and only the files tell which it is.
    job === "new" && role !== "verify" ? maybeThereRule(hisWords !== undefined) : "",
  ];

  if (job === "review") {
    lines.push(REVIEW_RULE, ...rulesOf(work.surfaces), role === "plan" ? "" : [PLAY_CHECKS, PROOF].join("\n"));
  } else if (job === "repair") {
    lines.push(REPAIR_RULE);
    if (role !== "plan") lines.push(PROOF);
    if (role === "verify") lines.push(DEVICES);
  } else {
    if (role === "plan") {
      lines.push(
        `Find out first, from the goal, the files and what the owner has said: ${BRIEF}. Ask only for what nobody can find out.`,
        job === "new"
          ? "Begin with a loop that can be played from the start to a result and again. Everything else comes after it."
          : job === "broad"
            ? `Begin with one short, connected way in release quality, as far as the game has it: ${WHOLE_WAY}. Only when it holds, the rest follows its style.`
            : "",
        ONLY_ITS_OWN,
        ...(isLarge ? [hisWords ? "" : hasLook ? "The direction stands above, as far as it is settled. Work that out and open no other." : DIRECTION, CORE_IDEA] : []),
        `Put into the handoffPacket for the builder: ${isLarge ? "the direction, the strongest moment, " : ""}what is built in which order, the events with their state, and as acceptance criteria what a player does, sees and hears, also when it is refused, cancelled or cut off. The rules for each part of the game reach the builder by themselves.`,
      );
    } else if (role === "build") {
      lines.push(
        `Work from the direction and the events in the handoff. Where they are missing, settle them first: ${isLarge ? "what the player feels, what is built first and " : ""}what the player does, sees and hears.`,
        isLarge
          ? `Finish one short, connected way first, as far as the game has it (${WHOLE_WAY}), and only then the rest. ${ONLY_ITS_OWN}`
          : ONLY_ITS_OWN,
      );
    } else {
      lines.push(
        "Do not take the builder's word for it. Judge as a player: is it clear what to do, does each press answer, is this the same game as in the other scenes, and would one play another round?",
        hisWords ? "Judge the look by his words: the option he names, with his changes. If he wants none of them, none of them may be built." : "",
      );
    }
    if (role !== "verify") {
      // Whether his words name an option or want others, only the agent can read. The message that brought them says already what to do in each case.
      const isTold = Boolean(input.told?.includes(PREVIEWS));
      if (hisWords || isTold) {
        lines.push(isTold ? "" : `${buildAfterHisWords(!input.isFirstStep)}${input.isTeamsChoice ? TEAM_CHOOSES : ""}`, GAME_PREVIEWS);
      } else if (work.asksLook && !hasLook) {
        lines.push(
          `${work.replacesLook ? "This asks for a new identity on purpose. Tell the Project GM so, because it replaces the look that the game may have. It" : `${job === "new" ? "If the game was not there before, its" : "The"} identity is new, so its look`} is chosen once, before it is built. ${
            input.isFirstStep ? "Make" : "If the handoff says that previews were sent, send none again and build only what every option needs. Otherwise make"
          } ${previews}`,
          work.replacesLook || job === "new" ? "" : "If the game turns out to have a look already, follow that instead and ask nothing.",
        );
      } else {
        lines.push(FOLLOW, !hasLook && input.isFirstStep && !engine?.hasScene ? `Only if the game has no scene at all yet, this one sets its look. Then first make ${previews}` : "");
      }
    }
    if (role !== "plan") {
      lines.push(...rulesOf(work.surfaces), isEvent ? `${role === "build" ? "Settle for each effect" : "Try for each effect"}: ${EVENT_RULE}` : "");
      if (isLarge && !work.surfaces.includes("sound")) lines.push(SURFACE_RULES.sound);
      if (role === "build") lines.push(ASSETS);
      lines.push(MEASURES, PLAY_CHECKS);
      if (role === "verify") lines.push(DEVICES);
      lines.push(PROOF, isLarge || work.isAboutSpeed || role === "verify" ? MEASURED : "");
    }
    lines.push(toolRule(work, engine, role));
  }
  return [
    formatLooks(looks, job === "repair" || job === "review" ? job : "follow", input.told, input.taskId),
    ["## This is work on a game", ...lines.filter(Boolean)].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** For the plan of a goal that is a game. It takes the place of the rule for the screens of an app. */
export function formatGamePlanRule(looks: readonly ProjectLook[], seat: { id: string; role: string } | null): string {
  return [
    `- This is a game. If it cannot be played yet, the first task ends in a loop that can be played from the start to a result and again. If much of it is to get better, the first task brings one short, connected way to release quality, as far as the game has it: ${WHOLE_WAY}. The tasks that carry its style on name it in dependsOnTitles.`,
    looks.length > 0
      ? "- The look of this game is chosen already, or the task that asked the owner settles it. No other task settles a look or an identity."
      : "- If the game has no look yet, that first task settles it, with its sound and motion. If it has one, that is the look.",
    "- The outcome of a task says what the player does, sees and hears, and where: platform and means of control. Motion and sound belong to the task of their event. No tasks of their own for mood boards, style guides or polishing.",
    "- Plan no shop, seasons, connected play or currency that the goal does not name.",
    seat ? `- Work on the game itself belongs to seatId ${seat.id} (${seat.role}).` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** For the independent review. It only adds to its rules, so nothing that could pass before is held back by it. */
export const GAME_REVIEW_RULE = [
  "- This is work on a game. A picture proves a still screen, a recording proves motion, and only a recording with a sound track, together with what the worker says they heard, proves the sound. An attached file was not thereby played.",
  "- What is older than the last change, a picture too, shows the game as it was before. A recording that is missing or older is a gap only where the point of this task is motion or sound and the worker does not name it as not checked. Say what has to be recorded, once. Where the worker says why it cannot be done here, it is open and no gap.",
  "- Checks that pass show that the code holds, not that anybody played it. Say in the summary what nobody has played, heard or measured. A target is no measurement, and one from the editor says nothing about the device.",
].join("\n");

/** What is asked of a task that people see or hear, whether it is a game or an ordinary screen. */
export function visibleJobOf(task: TaskWords, project: Parameters<typeof gameContextOf>[0]): GameJob | ScreenJob | null {
  return gameWorkOf(task, gameContextOf(project))?.job ?? visibleWorkOf(task).screen?.job ?? null;
}

/** Who takes work on a game. Null for all other work, and for a review, which stays with whoever reviews. */
export function gameRoleOf(task: TaskWords, context: GameContext): Extract<SeatRoleIconKey, "mobile" | "designer"> | null {
  const work = gameWorkOf(task, context);
  if (!work || work.job === "review") return null;
  return work.asksLook && work.job === "broad" && work.surfaces.length === 0 ? "designer" : "mobile";
}

/** Whoever checks for a living. He gets no work to build, or he would judge his own. */
export const isCheckerSeat = (seat: Pick<AgentSeat, "role" | "specialty">): boolean =>
  /\b(qa|test|verif|review|audit|security)\b|جودة|فحص|مراجع|تدقيق|أمان/i.test(`${seat.role} ${seat.specialty}`);

const TESTER = /\btesters?\b|مختبر/i;

/** Where a title speaks of a design, a designer whom the project has takes it before the one who builds games. */
const DESIGN = words(`(?:re-?)?design(?:s|ing)?|ui|ux|layouts?|${AR}(?:تصميم|صمم|واجهه|واجهات)`);

/** The seat that the project has for this work on a game. Nobody is hired for it here. */
export function gameSeatOf(task: TaskItem, project: ProjectProfile | null, listSeats: () => readonly AgentSeat[]): AgentSeat | null {
  const game = gameContextOf(project);
  const role = project && gameRoleOf(task, game);
  if (!role) return null;
  const seats = listSeats().filter(
    (seat) =>
      seat.scope === "project" &&
      seat.projectId === project.projectId &&
      !seat.archived &&
      seat.lifecycleStatus === "active" &&
      !isCheckerSeat(seat) &&
      !TESTER.test(seat.role),
  );
  const title = clean(task.title);
  const isDesign = (DESIGN.test(title) || LOOK.test(title)) && gameWorkOf(task, game)?.job !== "repair";
  const roles = isDesign ? ["designer", role, "mobile"] : [role, "mobile"];
  return roles.map((key) => seats.find((seat) => resolveSeatRoleKey(seat) === key)).find(Boolean) ?? null;
}

/** Said to the manager who has just created a task on a game. */
export function gameHint(task: TaskItem, project: ProjectProfile | null, listSeats: () => readonly AgentSeat[]): string | null {
  const work = gameWorkOf(task, gameContextOf(project));
  if (!work || work.job === "review" || task.ownerKind !== "agent") return null;
  const seat = gameSeatOf(task, project, listSeats);
  const isLarge = work.job === "new" || work.job === "broad";
  return [
    "This is work on a game. Its agents get the rules for it by themselves.",
    seat ? `${seat.id} (${seat.role}) plans and builds it, unless you gave it to another specialist of the project.` : "",
    isLarge && !task.targetOutcome.trim() ? "Its targetOutcome is empty: say which short way the player can go through from the start to a result and again." : "",
    work.job === "repair" ? "It is one fault: ask nobody about the look." : "",
  ]
    .filter(Boolean)
    .join(" ");
}
