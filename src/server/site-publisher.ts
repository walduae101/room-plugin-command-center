import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { FIELD_LIMITS } from "../shared/field-limits";
import { heldKey } from "../shared/held-action";
import { computeProjectProgress, type BoardSnapshot } from "../shared/model";
import { saidNo } from "../shared/owner-meaning";
import type { PublishedSiteInfo } from "../shared/ui-model";
import type { ExecutiveCenterDb } from "./db";
import { buildDecisionUiSpec } from "./generative-ui";
import { publishSnapshot } from "./orchestrator";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const WIN_CMD_UNSAFE_RE = /[&|<>^%!()"\r\n]/;

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function resolveRoomCli(): string {
  if (process.platform === "win32") {
    return path.join(os.homedir(), ".local", "bin", "room-cli.CMD");
  }
  return "room-cli";
}

type CliAnswer = {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** The plugin stopped waiting; the command itself may still go on. */
  timedOut: boolean;
};

/** The only way from here to Cloudroom's hosting. Tests replace `run`. */
export const roomCli = {
  async run(args: string[], timeoutMs: number): Promise<CliAnswer> {
    // A test that forgets its stand-in must fail here, not publish from the account of whoever runs it.
    if (process.env.VITEST) throw new Error("room-cli is never started in tests.");
    const cli = resolveRoomCli();
    const windows = process.platform === "win32";
    if (windows && [cli, ...args].some((part) => WIN_CMD_UNSAFE_RE.test(part))) {
      throw new Error("Unsafe characters in a page command.");
    }
    return new Promise((resolve) => {
      execFile(
        windows ? process.env.ComSpec || "cmd.exe" : cli,
        windows ? ["/d", "/s", "/c", cli, ...args] : args,
        { timeout: timeoutMs, windowsHide: true },
        (err, stdout, stderr) =>
          resolve({
            ok: !err,
            stdout: String(stdout ?? ""),
            stderr: String(stderr || err?.message || ""),
            timedOut: err?.killed === true,
          }),
      );
    });
  },
};

export async function getSitesPluginStatus(room: RoomPluginApi): Promise<{
  installed: boolean;
  enabled: boolean;
  status: string;
}> {
  try {
    const raw = await room.sdk.plugins.list();
    const list = Array.isArray(raw)
      ? raw
      : ((raw as { plugins?: Array<{ id: string; enabled?: boolean; status?: string }> }).plugins ?? []);
    const sites = list.find((p) => p.id === "sites");
    if (!sites) return { installed: false, enabled: false, status: "missing" };
    return {
      installed: true,
      enabled: sites.enabled === true,
      status: String(sites.status ?? (sites.enabled ? "running" : "disabled")),
    };
  } catch {
    return { installed: false, enabled: false, status: "unknown" };
  }
}

export async function enableSitesPlugin(room: RoomPluginApi): Promise<{
  ok: boolean;
  enabled: boolean;
  status: string;
}> {
  await room.sdk.plugins.enable({ pluginId: "sites" } as never);
  const st = await getSitesPluginStatus(room);
  return { ok: st.enabled, enabled: st.enabled, status: st.status };
}

/**
 * Generates a self-contained zero-CDN static HTML snapshot of Executive Center
 * suitable for hosting on *.cloudroom.page via Cloudroom Sites & files.
 */
export function renderStaticBoardHtml(snapshot: BoardSnapshot): string {
  const ar = snapshot.locale === "ar";
  const visibleProjects = snapshot.projects.filter((p) => !p.hidden);
  const visibleIds = new Set(visibleProjects.map((p) => p.projectId));
  const rows = visibleProjects
    .map((p) => {
      const r = computeProjectProgress(p.projectId, snapshot.tasks, snapshot.subtasks);
      return `<tr><td><strong>${esc(redactSensitiveText(p.name))}</strong></td><td>${esc(redactSensitiveText(p.ultimateGoal || (ar ? "—" : "-")))}</td><td>${r.verifiedPct}% / ${r.activePct}%</td><td>${r.doneTasks}/${r.totalTasks}</td><td>${r.reviewTasks}</td></tr>`;
    })
    .join("");
  const openDecs = snapshot.decisions
    .filter((d) => d.status === "open" && (!d.projectId || visibleIds.has(d.projectId)))
    .map(
      (d) =>
        `<li><strong>${esc(redactSensitiveText(d.prompt))}</strong> <span>(${esc(d.selectionMode)})</span></li>`,
    )
    .join("");
  const seats = snapshot.seats
    .filter((s) => !s.archived)
    .map(
      (s) => {
        const safeColor = SAFE_HEX_COLOR_RE.test(s.color) ? s.color : "#3b82f6";
        return `<div class="seat"><span class="dot" style="background:${safeColor}"></span><strong>${esc(s.name)}</strong><span>${esc(s.role)} (${esc(s.modelMode)})</span></div>`;
      },
    )
    .join("");

  return `<!doctype html>
<html lang="${ar ? "ar-AE-u-nu-latn" : "en"}" dir="${ar ? "rtl" : "ltr"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Executive Center</title>
<style>
body{margin:0;padding:24px;background:#181818;color:#f4f4f5;font:14px/1.6 system-ui,-apple-system,"Segoe UI","Noto Sans Arabic",sans-serif;font-variant-numeric:lining-nums tabular-nums}
h1,h2{margin:0 0 16px}section{margin-bottom:24px}
table{width:100%;border-collapse:collapse}th,td{padding:12px;border-bottom:1px solid #2e2e34;text-align:start}
.seats{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}
.seat{display:flex;align-items:center;gap:8px;padding:12px;background:#222224;border:1px solid #2e2e34;border-radius:8px}
.dot{width:10px;height:10px;border-radius:99px;flex-shrink:0}
</style>
</head>
<body>
<h1>${ar ? "المركز التنفيذي — Executive Center" : "Executive Center Snapshot"}</h1>
<p>${ar ? "آخر تحديث:" : "Updated:"} ${new Date(snapshot.updatedAt).toISOString().replace("T", " ").slice(0, 16)} UTC</p>
<section><h2>${ar ? `المشاريع (${visibleProjects.length})` : `Projects (${visibleProjects.length})`}</h2>
<table><thead><tr><th>${ar ? "المشروع" : "Project"}</th><th>${ar ? "الهدف النهائي" : "Ultimate Goal"}</th><th>${ar ? "اكتمل / يعمل الآن" : "Finished / At work"}</th><th>${ar ? "المهام" : "Tasks"}</th><th>${ar ? "مراجعة" : "Review"}</th></tr></thead><tbody>${rows}</tbody></table></section>
<section><h2>${ar ? "فريق الوكلاء" : "Agent Roster"}</h2><div class="seats">${seats}</div></section>
<section><h2>${ar ? "القرارات المفتوحة" : "Open Decisions"}</h2>${openDecs ? `<ul>${openDecs}</ul>` : `<p>${ar ? "لا توجد قرارات مفتوحة." : "No open decisions."}</p>`}</section>
</body></html>`;
}

const COMMAND_MS = 20_000;
const UPLOAD_MS = 60_000;

/** Page commands run one after another, because two at the same time could undo each other. */
let lastTurn: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(work);
  lastTurn = turn.catch(() => undefined);
  return turn;
}

/** `reason` is Cloudroom's own sentence for the person ("A public site needs a paid plan."), or empty. */
async function pageCommand(room: RoomPluginApi, args: string[], timeoutMs = COMMAND_MS) {
  const answer = await roomCli
    .run(["deploy", ...args, "--json"], timeoutMs)
    .catch((err: unknown): CliAnswer => ({ ok: false, stdout: "", stderr: String(err), timedOut: false }));
  const reason = redactSensitiveText(/^Error: (.+)$/m.exec(answer.stderr)?.[1]?.trim() ?? "").slice(0, 200);
  if (!answer.ok) {
    const why = answer.timedOut ? "no answer in time" : redactSensitiveText(answer.stderr).slice(0, 300);
    room.log.warn(`Board page: ${path.isAbsolute(args[0]!) ? "upload" : args[0]} failed: ${why}`);
  }
  return { ok: answer.ok, timedOut: answer.timedOut, stdout: answer.stdout, reason };
}

type HostedPage = Pick<PublishedSiteInfo, "slug" | "url" | "isPublic">;

function pageUrl(slug: string, reported?: unknown): string {
  try {
    const url = new URL(String(reported));
    if (url.protocol === "https:" && url.hostname.endsWith(".cloudroom.page")) return url.href.replace(/\/$/, "");
  } catch {
    // Then the address follows from the name.
  }
  return `https://${slug}.cloudroom.page`;
}

/** The pages of the account as Cloudroom reports them; `null` when it does not say. */
async function readPages(room: RoomPluginApi): Promise<{ pages: HostedPage[] | null; reason: string }> {
  const answer = await pageCommand(room, ["list"]);
  if (!answer.ok) return { pages: null, reason: answer.reason };
  try {
    const { sites } = JSON.parse(answer.stdout) as { sites: Array<Record<string, unknown>> };
    const pages = sites
      // A name whose upload never finished has nothing online.
      .filter((site) => site.deployBytes !== 0)
      .map((site) => {
        const slug = String(site.slug);
        // Only what Cloudroom calls private is private.
        return { slug, url: pageUrl(slug, site.url), isPublic: site.visibility !== "private" };
      });
    return { pages, reason: "" };
  } catch (err) {
    room.log.warn(`Board page: the list of pages could not be read: ${redactSensitiveText(String(err)).slice(0, 200)}`);
    return { pages: null, reason: "" };
  }
}

const DEFAULT_NAME = "executive-center-hq";
const pageName = (raw: string | undefined) =>
  (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "") || DEFAULT_NAME;

function readMeta<T>(db: ExecutiveCenterDb, key: string): T | null {
  try {
    return JSON.parse(db.getMeta(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

/** How the owner last wanted the page. `publishedSite` holds what Cloudroom reports, which can differ. */
type ChosenPage = { slug: string; isPublic: boolean; at: number };
const CHOSEN = "site_chosen_json";

function getChosen(db: ExecutiveCenterDb): ChosenPage | null {
  const chosen = readMeta<ChosenPage>(db, CHOSEN);
  if (chosen) return chosen;
  // Older versions stored what was wanted as if it were the state of the page.
  const site = db.getPublishedSite();
  return site && { slug: site.slug, isPublic: site.isPublic, at: site.publishedAt };
}

const setChosen = (db: ExecutiveCenterDb, chosen: ChosenPage | null) =>
  db.setMeta(CHOSEN, chosen && JSON.stringify(chosen));

/** The board's page: under the name we know, or under the chosen one when the answer to a move or upload never came. */
function findOwnPage(db: ExecutiveCenterDb, pages: HostedPage[]): HostedPage | null {
  const names = [db.getPublishedSite()?.slug, getChosen(db)?.slug];
  return names.map((name) => pages.find((p) => p.slug === name)).find(Boolean) ?? null;
}

/** Stores what Cloudroom reports about the page; `null` when it did not say. */
function keepReport(
  db: ExecutiveCenterDb,
  chosen: ChosenPage,
  page: HostedPage | null,
  publishedAt = db.getPublishedSite()?.publishedAt ?? chosen.at,
): PublishedSiteInfo {
  const slug = page?.slug ?? db.getPublishedSite()?.slug ?? chosen.slug;
  const isPublic = page?.isPublic ?? chosen.isPublic;
  const problem = !page ? "unconfirmed" : isPublic && !chosen.isPublic ? "not_private" : null;
  const site: PublishedSiteInfo = {
    slug,
    url: page?.url ?? pageUrl(slug),
    isPublic,
    publishedAt,
    ...(problem ? { problem } : {}),
  };
  // A name that was only wanted must not make a later page with that name look like the board's.
  setChosen(db, page ? { ...chosen, slug } : chosen);
  db.setPublishedSite(site);
  return site;
}

function forgetPage(db: ExecutiveCenterDb) {
  db.setPublishedSite(null);
  setChosen(db, null);
}

/** Runs a command on the page and reads back what became of it. */
async function changePage(room: RoomPluginApi, db: ExecutiveCenterDb, command: "public" | "private" | "delete", slug: string) {
  const run = async (name: string) => {
    const answer = await pageCommand(room, [command, name]);
    const { pages, reason } = await readPages(room);
    return { known: pages !== null, page: pages && findOwnPage(db, pages), reason: answer.reason || reason };
  };
  const seen = await run(slug);
  // It may be online under the name of a move whose answer never came.
  return seen.page && seen.page.slug !== slug ? run(seen.page.slug) : seen;
}

async function upload(room: RoomPluginApi, db: ExecutiveCenterDb, slug: string, isPublic: boolean) {
  const html = renderStaticBoardHtml(db.getSnapshot());
  let folder = "";
  try {
    folder = await mkdtemp(path.join(os.tmpdir(), "cc-site-"));
    await writeFile(path.join(folder, "index.html"), html, "utf8");
    return await pageCommand(room, [folder, "--name", slug, ...(isPublic ? ["--public"] : [])], UPLOAD_MS);
  } catch (err) {
    room.log.warn(`Board page: the files for the upload could not be written: ${redactSensitiveText(String(err)).slice(0, 200)}`);
    return { ok: false, timedOut: false, reason: "" };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

const withReason = (text: string, reason: string, ar: boolean) =>
  reason ? `${text} ${ar ? "رد Cloudroom" : "Cloudroom says"}: ${reason}` : text;

const siteText = {
  noPlugin: (ar: boolean) =>
    ar
      ? "فعّل إضافة Sites & files أولًا، ثم انشر الصفحة."
      : "Activate the Sites & files plugin first, then publish the page.",
  noPage: (ar: boolean) => (ar ? "لا توجد صفحة منشورة." : "No page is published."),
  unseen: (ar: boolean) =>
    ar
      ? "لم يخبرنا Cloudroom أي صفحات لديك، فلم يُنشر شيء."
      : "Cloudroom did not say which pages you have, so nothing was published.",
  nameTaken: (ar: boolean) =>
    ar
      ? "لديك صفحة أخرى بهذا الاسم. اختر اسمًا آخر حتى لا يُستبدل محتواها."
      : "You have another page with this name. Choose another name, so that its content is not replaced.",
  stillPublic: (ar: boolean) =>
    ar
      ? "ما زالت الصفحة مفتوحة لكل من لديه الرابط. أعد المحاولة أو احذف الصفحة."
      : "The page is still open to everyone with the link. Try again or delete the page.",
  noAnswer: (ar: boolean) =>
    ar
      ? "لم يرد Cloudroom في الوقت المحدد، ولا نعرف إن اكتمل النشر. عُد إلى هنا بعد قليل لترى حالة الصفحة."
      : "Cloudroom did not answer in time, so it is not certain that the page was published. Come back here in a moment to see its state.",
};

const isArabic = (db: ExecutiveCenterDb) => db.getLocale() === "ar";

export type PublishPageResult = {
  ok: boolean;
  requiresSitesPlugin?: boolean;
  url?: string;
  slug?: string;
  isPublic?: boolean;
  /** Why the page is not the way it was wanted, in the board's language. */
  error?: string;
};

type PageWish = { slug?: string; isPublic?: boolean };

/**
 * Brings the page into the wanted state and stores what Cloudroom then reports. A redeploy keeps the visibility
 * a page has, so closing or opening it is a step of its own.
 */
async function publishPage(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  wish: PageWish,
  alreadyRead?: HostedPage[],
): Promise<PublishPageResult> {
  const ar = isArabic(db);
  const no = (text: string, reason = ""): PublishPageResult => ({ ok: false, error: withReason(text, reason, ar) });
  if (!(await getSitesPluginStatus(room)).enabled) return { ...no(siteText.noPlugin(ar)), requiresSitesPlugin: true };

  const { pages, reason } = alreadyRead ? { pages: alreadyRead, reason: "" } : await readPages(room);
  if (!pages) return no(siteText.unseen(ar), reason);
  const chosen: ChosenPage = { slug: pageName(wish.slug), isPublic: wish.isPublic === true, at: Date.now() };
  const { slug, isPublic } = chosen;
  let page = findOwnPage(db, pages);
  if (page?.slug !== slug && pages.some((p) => p.slug === slug)) return no(siteText.nameTaken(ar));

  const before = getChosen(db);
  if (page?.isPublic && !isPublic) {
    // First of all: what is meant to be private must not stay public, whatever works or fails after this.
    const closed = await changePage(room, db, "private", page.slug);
    const { problem } = keepReport(db, { ...chosen, slug: page.slug }, closed.page);
    if (problem) {
      const unconfirmed = ar
        ? "لم يؤكد Cloudroom أن الصفحة أصبحت خاصة، فلم يُرفع شيء جديد."
        : "Cloudroom did not confirm that the page is private now, so nothing new was uploaded.";
      return no(problem === "unconfirmed" ? unconfirmed : siteText.stillPublic(ar), closed.reason);
    }
  }

  // Until Cloudroom has answered, the page may be found under this name.
  setChosen(db, chosen);
  const refused = (answer: { timedOut: boolean; reason: string }, text: string) => {
    if (answer.timedOut) return no(siteText.noAnswer(ar));
    setChosen(db, page ? { ...chosen, slug: page.slug } : before);
    return no(text, answer.reason);
  };
  if (page && page.slug !== slug) {
    const moved = await pageCommand(room, ["rename", page.slug, slug]);
    if (!moved.ok) {
      return refused(
        moved,
        ar ? "بقي اسم الصفحة كما كان، ولم يُنشر شيء جديد." : "The page kept its name, and nothing new was published.",
      );
    }
    page = { ...page, isPublic: page.isPublic && isPublic, slug, url: pageUrl(slug) };
    keepReport(db, chosen, page);
  }

  const sent = await upload(room, db, slug, isPublic && !page);
  if (!sent.ok) return refused(sent, ar ? "لم تُنشر الصفحة." : "The page was not published.");
  const after = await readPages(room);
  let seen = { page: after.pages && findOwnPage(db, after.pages), reason: after.reason };
  if (seen.page && seen.page.isPublic !== isPublic) {
    seen = await changePage(room, db, isPublic ? "public" : "private", slug);
  }
  const site = keepReport(db, chosen, seen.page, Date.now());
  if (site.problem === "unconfirmed") {
    return no(
      ar
        ? "رُفعت الصفحة، لكن Cloudroom لم يؤكد من يستطيع فتحها."
        : "The page was uploaded, but Cloudroom did not confirm who can open it.",
      seen.reason,
    );
  }
  if (site.isPublic && !isPublic) return no(siteText.stillPublic(ar), seen.reason);
  if (!site.isPublic && isPublic) {
    const why = ar ? "تحتاج الصفحة العامة إلى خطة Cloudroom مدفوعة." : "A public page needs a paid Cloudroom plan.";
    const stayed = ar ? "نُشرت الصفحة لكنها بقيت خاصة." : "The page was published but stayed private.";
    return no(seen.reason ? stayed : `${stayed} ${why}`, seen.reason);
  }
  return { ok: true, url: site.url, slug: site.slug, isPublic };
}

/** The question an agent's wish has become. Only one is open at a time, and a "no" to it is remembered. */
type PageRequest = { decisionId: string; slug: string; isPublic: boolean; yes: string };
const REQUEST = "site_request_json";

function readRequest(db: ExecutiveCenterDb): (PageRequest & { state: "open" | "yes" | "no" }) | null {
  const request = readMeta<PageRequest>(db, REQUEST);
  if (!request) return null;
  const card = db.getDecision(request.decisionId);
  const state = card?.status === "open" ? "open" : card?.selectedChoices.includes(request.yes) && !saidNo(card.pressed) ? "yes" : "no";
  return { ...request, state };
}

/** The question whether the page may be published, as long as it waits for his answer. */
export function pageQuestionId(db: ExecutiveCenterDb): string | null {
  const request = readRequest(db);
  return request?.state === "open" ? request.decisionId : null;
}

/** The owner has just decided about the page himself, so an open question about it is settled. */
function withdrawRequest(db: ExecutiveCenterDb) {
  const request = readRequest(db);
  if (request?.state !== "open") return;
  db.deleteDecision(request.decisionId);
  db.setMeta(REQUEST, null);
}

/** The owner's own click on "publish". */
export function publishBoardSite(room: RoomPluginApi, db: ExecutiveCenterDb, wish: PageWish = {}): Promise<PublishPageResult> {
  return inTurn(async () => {
    const result = await publishPage(room, db, wish);
    if (result.ok) withdrawRequest(db);
    return result;
  });
}

export type PageActionResult = { ok: boolean; message: string };

/** Asks Cloudroom how the page is now: it may have been changed there, or an upload was answered too late. */
export function checkBoardSite(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<PageActionResult> {
  return inTurn(async () => {
    const ar = isArabic(db);
    const chosen = getChosen(db);
    if (!chosen) return { ok: true, message: siteText.noPage(ar) };
    const { pages, reason } = await readPages(room);
    if (!pages) {
      const text = ar
        ? "تعذّر سؤال Cloudroom عن الصفحة. هذه آخر حالة معروفة لها."
        : "Cloudroom could not be asked about the page. This is its last known state.";
      return { ok: false, message: withReason(text, reason, ar) };
    }
    const page = findOwnPage(db, pages);
    if (page) keepReport(db, chosen, page);
    else if (db.getPublishedSite()) forgetPage(db);
    return { ok: true, message: page ? "" : siteText.noPage(ar) };
  });
}

function logPageChange(db: ExecutiveCenterDb, kind: string, summary: string) {
  db.logActivity({ projectId: null, taskId: null, actorSeatId: null, kind, summary });
}

export function makeBoardSitePrivate(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<PageActionResult> {
  return inTurn(async () => {
    const ar = isArabic(db);
    const site = db.getPublishedSite();
    if (!site) return { ok: false, message: siteText.noPage(ar) };
    const chosen: ChosenPage = { ...getChosen(db)!, isPublic: false };
    setChosen(db, chosen);
    const seen = await changePage(room, db, "private", site.slug);
    if (seen.known && !seen.page) {
      forgetPage(db);
      return { ok: true, message: ar ? "لم تعد الصفحة على الإنترنت." : "The page is no longer online." };
    }
    const { problem, url } = keepReport(db, chosen, seen.page);
    if (problem) {
      const unconfirmed = ar
        ? "لم يؤكد Cloudroom أن الصفحة أصبحت خاصة. أعد المحاولة."
        : "Cloudroom did not confirm that the page is private now. Try again.";
      return { ok: false, message: withReason(problem === "unconfirmed" ? unconfirmed : siteText.stillPublic(ar), seen.reason, ar) };
    }
    withdrawRequest(db);
    logPageChange(db, "site_made_private", `${db.viaLocalCall("The board page was made private", "أصبحت صفحة اللوحة خاصة")}: ${url}`);
    return { ok: true, message: ar ? "أصبحت الصفحة خاصة، ولا يفتحها أحد سواك." : "The page is private now. Only you can open it." };
  });
}

export function deleteBoardSite(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<PageActionResult> {
  return inTurn(async () => {
    const ar = isArabic(db);
    const site = db.getPublishedSite();
    if (!site) return { ok: true, message: siteText.noPage(ar) };
    const seen = await changePage(room, db, "delete", site.slug);
    if (seen.page || !seen.known) {
      keepReport(db, getChosen(db)!, seen.page);
      const text = seen.page
        ? ar
          ? "ما زالت الصفحة على الإنترنت. أعد المحاولة."
          : "The page is still online. Try again."
        : ar
          ? "لم يؤكد Cloudroom أن الصفحة حُذفت. أعد المحاولة."
          : "Cloudroom did not confirm that the page was deleted. Try again.";
      return { ok: false, message: withReason(text, seen.reason, ar) };
    }
    forgetPage(db);
    withdrawRequest(db);
    logPageChange(db, "site_deleted", `${db.viaLocalCall("The board page was deleted", "حُذفت صفحة اللوحة")}: ${site.url}`);
    return { ok: true, message: ar ? "حُذفت الصفحة، ولم يعد رابطها يعمل." : "The page was deleted. Its link no longer works." };
  });
}

function askAboutPage(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  wish: { slug: string; isPublic: boolean },
  page: PublishedSiteInfo | null,
) {
  const ar = isArabic(db);
  const { slug, isPublic } = wish;
  const kind = isPublic ? (ar ? "عامة" : "public") : ar ? "خاصة" : "private";
  let lead: string;
  if (!page) {
    lead = ar ? `هل تُنشر اللوحة كصفحة ${kind} على الإنترنت؟` : `Publish the board as a ${kind} website?`;
  } else if (page.problem === "not_private") {
    lead = ar
      ? `صفحة اللوحة مفتوحة لكل من لديه الرابط، مع أنك نشرتها خاصة. هل ${isPublic ? "تبقى مفتوحة" : "تعود خاصة"} وتُحدَّث؟`
      : `The board page is open to everyone with the link, although you published it as private. ${isPublic ? "Leave it open" : "Make it private again"} and update it?`;
  } else if (page.isPublic !== isPublic) {
    lead = ar ? `هل تصبح صفحة اللوحة ${kind} وتُحدَّث؟` : `Make the board page ${kind} and update it?`;
  } else {
    lead = ar ? "هل تنتقل صفحة اللوحة إلى عنوان آخر وتُحدَّث؟" : "Move the board page to another address and update it?";
  }
  const address = new URL(pageUrl(slug)).hostname;
  const instead = page && page.slug !== slug ? `${ar ? " بدلًا من" : " instead of"} ${new URL(page.url).hostname}` : "";
  const prompt = [
    lead,
    `${ar ? "العنوان" : "Address"}: ${address}${instead}.`,
    isPublic
      ? ar
        ? "كل من لديه الرابط يستطيع فتحها."
        : "Anyone with the link can open it."
      : ar
        ? "لا يفتحها أحد سواك."
        : "Only you can open it.",
    ar
      ? "تعرض أسماء مشاريعك وأهدافها ووكلاءك والأسئلة المفتوحة."
      : "It shows the names and goals of your projects, your agents and the open questions.",
    ...(page ? [] : [ar ? "تستهلك استضافتها من رصيد Cloud Credits لديك." : "Hosting it uses your Cloud Credits."]),
  ].join(" ");
  const yes = isPublic
    ? ar
      ? "نعم، انشرها لكل من لديه الرابط"
      : "Yes, publish it for everyone with the link"
    : ar
      ? "نعم، انشرها لي وحدي"
      : "Yes, publish it for me only";
  const card = db.askDecision({
    projectId: null,
    taskId: null,
    prompt,
    choices: [yes, ar ? "لا، لا تنشر شيئًا" : "No, publish nothing"],
    selectionMode: "single",
    allowManual: false,
    category: "approval",
    blocking: true,
    ownerGate: "live_public_release",
  });
  db.updateDecisionUiSpec(card.id, buildDecisionUiSpec(card, db.getLocale()));
  const request: PageRequest = { decisionId: card.id, slug, isPublic, yes };
  db.setMeta(REQUEST, JSON.stringify(request));
  sendScreenNotice(room, {
    key: heldKey.answer(card.id),
    kind: "approval",
    projectId: null,
    projectName: ar ? "صفحة اللوحة" : "Board page",
    taskId: null,
    title: lead,
    reason: ar ? "بانتظار قرارك." : "Waiting for your decision.",
    createdAt: card.createdAt,
  });
}

export type RefreshPageResult = PublishPageResult & {
  status: "refreshed" | "failed" | "asked" | "waiting" | "declined";
  /** For the agent that asked. */
  note?: string;
};

/**
 * What agents and the automatic update may do with the page: bring new content to the one the owner has published,
 * under its name and as public or private as it is. Anything else becomes a question to him, and the plugin itself
 * carries out his yes.
 */
export function refreshBoardSite(room: RoomPluginApi, db: ExecutiveCenterDb, wish: PageWish = {}): Promise<RefreshPageResult> {
  return inTurn(async () => {
    const ar = isArabic(db);
    const failed = (result: PublishPageResult): RefreshPageResult => ({ ...result, status: "failed" });
    const waiting: RefreshPageResult = {
      ok: false,
      status: "waiting",
      note: "A question about the board page is waiting for the owner. Nothing was published. Executive Center carries out his answer itself.",
    };
    const request = readRequest(db);
    if (request?.state === "yes") return waiting;
    if (!(await getSitesPluginStatus(room)).enabled) {
      return failed({ ok: false, requiresSitesPlugin: true, error: siteText.noPlugin(ar) });
    }
    const { pages, reason } = await readPages(room);
    if (!pages) return failed({ ok: false, error: withReason(siteText.unseen(ar), reason, ar) });

    const chosen = getChosen(db);
    const page = findOwnPage(db, pages);
    const site = chosen && page && keepReport(db, chosen, page);
    if (!site && db.getPublishedSite()) forgetPage(db);
    const wanted = {
      slug: wish.slug === undefined ? (site ?? chosen)?.slug ?? DEFAULT_NAME : pageName(wish.slug),
      isPublic: wish.isPublic ?? (site?.problem ? false : (site ?? chosen)?.isPublic ?? false),
    };
    if (site && !site.problem && wanted.slug === site.slug && wanted.isPublic === site.isPublic) {
      const result = await publishPage(room, db, wanted, pages);
      publishSnapshot(room, db);
      return result.ok ? { ...result, status: "refreshed" } : failed(result);
    }
    if (request?.state === "open") return waiting;
    if (site?.slug !== wanted.slug && pages.some((p) => p.slug === wanted.slug)) {
      return failed({ ok: false, error: siteText.nameTaken(ar) });
    }
    if (request?.slug === wanted.slug && request.isPublic === wanted.isPublic) {
      return {
        ok: false,
        status: "declined",
        note: "The owner has declined this. Nothing was published. He can publish the page himself in the settings of Executive Center, under Advanced.",
      };
    }
    askAboutPage(room, db, wanted, site);
    publishSnapshot(room, db);
    return {
      ok: false,
      status: "asked",
      note: "Nothing was published: the owner has been asked. Executive Center carries out his answer itself, so do not publish the page in any other way.",
    };
  });
}

/** Publishes what the owner has just said yes to, and tells him how it went. Never rejects. */
export async function carryOutPageAnswer(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<void> {
  try {
    if (readRequest(db)?.state !== "yes") return;
    await inTurn(async () => {
      const request = readRequest(db);
      if (request?.state !== "yes") return;
      const result = await publishPage(room, db, request);
      // Only now: a restart in the middle of the upload must not lose his yes.
      db.setMeta(REQUEST, null);
      const ar = isArabic(db);
      if (result.ok) {
        const text = result.isPublic
          ? db.viaLocalCall("The board page was made public", "نُشرت صفحة اللوحة للعموم")
          : db.viaLocalCall("The board page was published as private", "نُشرت صفحة اللوحة خاصة");
        logPageChange(db, result.isPublic ? "site_made_public" : "site_published", `${text}: ${result.url}`);
      } else {
        const title = ar
          ? "لم يتأكد أن صفحة اللوحة أصبحت كما وافقت"
          : "The board page is not confirmed to be as you approved it";
        logPageChange(db, "site_not_published", `${title}: ${result.error}`);
        sendScreenNotice(room, {
          key: null,
          kind: "escalation",
          projectId: null,
          projectName: ar ? "صفحة اللوحة" : "Board page",
          taskId: null,
          title,
          reason: result.error ?? "",
          createdAt: Date.now(),
        });
      }
      publishSnapshot(room, db);
    });
  } catch (err) {
    room.log.warn(`Board page: the owner's answer could not be carried out: ${redactSensitiveText(String(err)).slice(0, 200)}`);
  }
}
