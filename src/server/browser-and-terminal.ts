import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import type { CapabilityInventory, TaskItem, TaskRuntimeResources } from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { discoverHostCapabilities } from "./capability-registry";
import type { ExecutiveCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const PAGES_LEFT_OPEN_TIMEOUT_MS = 5_000;
const LOCAL_HOST_RE = /^(?:(?:.+\.)?localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/;
/** Where previews and finished apps are published. The consoles of these services have other addresses. */
const PREVIEW_HOSTS = [
  "cloudroom.page", "vercel.app", "netlify.app", "pages.dev", "workers.dev", "web.app", "firebaseapp.com", "run.app",
  "github.io", "app.github.dev", "onrender.com", "fly.dev", "up.railway.app", "herokuapp.com", "azurewebsites.net",
  "azurestaticapps.net", "amplifyapp.com", "surge.sh", "trycloudflare.com", "devtunnels.ms", "loca.lt",
  "ngrok.app", "ngrok.dev", "ngrok-free.app", "ngrok-free.dev",
];

function pruneBrowserEvidenceDir(dir: string, maxTotalBytes: number): void {
  try {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const p = path.join(dir, e.name);
        const st = fs.statSync(p);
        return { p, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = entries.reduce((sum, f) => sum + f.size, 0);
    for (const f of entries) {
      if (total <= maxTotalBytes) break;
      try {
        fs.unlinkSync(f.p);
        total -= f.size;
      } catch {
        // Skip busy file.
      }
    }
  } catch {
    // Non-fatal cleanup.
  }
}

function parseWebAddress(raw: unknown): URL | null {
  try {
    const url = new URL(String(raw));
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** Only the site and the path are kept: sign-in pages put tokens behind "?" and "#". */
function sanitizeBrowserUrl(rawUrl: unknown): string {
  const url = parseWebAddress(rawUrl);
  return url ? redactSensitiveText(url.origin + url.pathname).slice(0, 1000) : "about:blank";
}

export function resolveBrowserEvidenceRoot(db: ExecutiveCenterDb): string {
  const dbPath = db.getDbFilePath();
  if (dbPath && dbPath !== ":memory:") {
    return path.join(path.dirname(path.resolve(dbPath)), "browser-evidence");
  }
  return path.join(os.tmpdir(), "cc-evidence");
}

const fileNameOf = (projectId: string) => projectId.replace(/[^\w-]/g, "_");
const pictureNameOf = (projectId: string) => `browser_${fileNameOf(projectId)}_`;

/**
 * Where the files that a project's reports show stay when the agent's folder goes away. The size limit for
 * pictures does not reach in here.
 */
export function resolveKeptFilesRoot(db: ExecutiveCenterDb, projectId: string): string {
  return path.join(resolveBrowserEvidenceRoot(db), "kept", fileNameOf(projectId));
}

/** The pictures and kept files of a project that are still stored, also those of tasks that no longer exist. */
export function listBrowserPictures(db: ExecutiveCenterDb, projectId: string): string[] {
  const list = (root: string, start = "") => {
    try {
      return fs.readdirSync(root).flatMap((name) => (name.startsWith(start) ? path.join(root, name) : []));
    } catch {
      return []; // Nothing was ever stored there.
    }
  };
  return [...list(resolveBrowserEvidenceRoot(db), pictureNameOf(projectId)), ...list(resolveKeptFilesRoot(db, projectId))];
}

type BrowserTab = TaskRuntimeResources["browserTabs"][number];
/** `address` is the page's full address. It may hold secrets, so it stays inside this module. */
type OpenTab = BrowserTab & { address: string };

function normalizeBrowserTab(raw: unknown): OpenTab | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const rawTabId =
    typeof r.tabId === "string"
      ? r.tabId
      : typeof r.id === "string"
        ? r.id
        : "";
  const tabId = rawTabId.slice(0, 200);
  if (!tabId) return null;
  const ctrlObj =
    r.control && typeof r.control === "object"
      ? (r.control as Record<string, unknown>)
      : r.lease && typeof r.lease === "object"
        ? (r.lease as Record<string, unknown>)
        : null;
  const rawLeaseId =
    typeof ctrlObj?.leaseId === "string"
      ? ctrlObj.leaseId
      : typeof r.leaseId === "string"
        ? r.leaseId
        : null;
  const leaseId = rawLeaseId ? rawLeaseId.slice(0, 200) : null;
  return {
    tabId,
    url: sanitizeBrowserUrl(r.url),
    title: typeof r.title === "string" ? redactSensitiveText(r.title).slice(0, 320) : "",
    controlled: Boolean(ctrlObj || r.controlled || leaseId || r.controllerLabel),
    leaseId,
    address: typeof r.url === "string" ? r.url : "",
  };
}

/** The tabs of an agent's browser, or null when Cloudroom did not say. */
async function listOpenTabs(
  room: RoomPluginApi,
  caps: CapabilityInventory,
  threadId: string | null,
): Promise<OpenTab[] | null> {
  if (
    !threadId ||
    !caps.browserWindowAvailable ||
    !caps.hostId ||
    !caps.browserInstanceId ||
    !caps.browserGeneration ||
    typeof room.sdk?.experimental_desktopBrowsers?.listTabs !== "function"
  ) {
    return [];
  }
  try {
    const res: unknown = await room.sdk.experimental_desktopBrowsers.listTabs({
      hostId: caps.hostId,
      instanceId: caps.browserInstanceId,
      generation: caps.browserGeneration,
      threadId,
    });
    const rows = Array.isArray(res) ? res : ((res as { tabs?: unknown } | null)?.tabs ?? []);
    return Array.isArray(rows)
      ? rows.map(normalizeBrowserTab).filter((t): t is OpenTab => t !== null)
      : [];
  } catch {
    return null; // The window was closed or replaced meanwhile.
  }
}

const pageKey = (tab: OpenTab) =>
  createHash("sha256").update(`${tab.tabId}\n${tab.address}`).digest("hex").slice(0, 16);

/**
 * Notes which pages are open when the owner gives the browser back: none of them is photographed
 * before the agent has moved on. What cannot be found out in time counts as unknown.
 */
export async function notePagesLeftOpen(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  takeover: { id: string; projectId: string },
  threadId: string | null,
): Promise<void> {
  const listed = discoverHostCapabilities(room, { projectId: takeover.projectId, force: true })
    .then((caps) => listOpenTabs(room, caps, threadId))
    .catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PAGES_LEFT_OPEN_TIMEOUT_MS);
  });
  const tabs = await Promise.race([listed, tooLate]);
  clearTimeout(timer);
  db.savePagesLeftOpen(takeover.id, tabs?.map(pageKey) ?? null);
}

/** The app itself: on this PC, or published as a preview or a finished site. */
function isAppPage({ hostname }: URL): boolean {
  return LOCAL_HOST_RE.test(hostname) || PREVIEW_HOSTS.some((host) => hostname.endsWith(`.${host}`));
}

/** True when the text names this page, or a page above it. */
function isPageNamedIn(text: string, page: URL): boolean {
  const host = page.host.replace(/^www\./, "").replace(/[^\w-]/g, "\\$&");
  const named = new RegExp(`(?<![\\w.@-])(?:www\\.)?${host}(?!\\.?[\\w-]|:\\d)(/[^\\s"'<>()*،؛?#]*)?`, "gi");
  return [...text.matchAll(named)].some((m) => {
    const path = parseWebAddress(page.origin + (m[1] ?? "").replace(/[.,:!/]+$/, ""))?.pathname;
    return path === "/" || path === page.pathname || page.pathname.startsWith(`${path}/`);
  });
}

/**
 * The page that is photographed without a question: the app itself, or an address that the task names.
 * After a takeover the owner's own pages may be open. Then only the app counts, and only a page that
 * the agent opened after the hand-back.
 */
function pickPageOfTheWork(db: ExecutiveCenterDb, task: TaskItem, tabs: OpenTab[]): OpenTab | null {
  if (db.findOpenTakeoverByTask(task.id)) return null;
  const takeovers = db.listPagesLeftOpen(task.id);
  // Another chat has a browser of its own.
  if (takeovers.some((t) => t.pages === null && t.threadId === task.activeThreadId)) return null;
  const leftOpen = new Set(takeovers.flatMap((t) => t.pages ?? []));
  const pages = tabs.flatMap((tab) => {
    const page = leftOpen.has(pageKey(tab)) ? null : parseWebAddress(tab.address);
    return page ? [{ tab, page }] : [];
  });
  const app = pages.find(({ page }) => isAppPage(page));
  if (app || takeovers.length > 0) return app?.tab ?? null;
  const text = [
    task.title,
    task.targetOutcome,
    task.description,
    ...db.listSubtasksForTask(task.id).map((s) => s.title),
  ].join("\n");
  return pages.find(({ page }) => isPageNamedIn(text, page))?.tab ?? null;
}

/**
 * Collects live built-in browser tabs, persistent PTY terminals (with bounded tail output),
 * and active Computer Use state for a task.
 */
export async function inspectTaskRuntimeResources(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  taskId: string,
): Promise<TaskRuntimeResources> {
  const task = db.getTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const threadId = task.activeThreadId ?? null;
  const envId = task.environmentId ?? null;
  const caps = await discoverHostCapabilities(room, { projectId: task.projectId });

  const browserTabs: BrowserTab[] = ((await listOpenTabs(room, caps, threadId)) ?? []).map(
    ({ address: _, ...tab }) => tab,
  );

  const terminals: TaskRuntimeResources["terminals"] = [];
  const seenTermIds = new Set<string>();
  if (typeof room.sdk?.terminals?.list === "function") {
    const scopes: Array<
      | { kind: "thread"; threadId: string }
      | { kind: "environment"; environmentId: string }
    > = [];
    if (threadId) scopes.push({ kind: "thread", threadId });
    if (envId) scopes.push({ kind: "environment", environmentId: envId });

    for (const scope of scopes) {
      try {
        const listRes = (await room.sdk.terminals.list({ scope })) as unknown;
        const rawList = Array.isArray((listRes as { sessions?: unknown[] })?.sessions)
          ? (listRes as { sessions: unknown[] }).sessions
          : Array.isArray((listRes as { terminals?: unknown[] })?.terminals)
            ? (listRes as { terminals: unknown[] }).terminals
            : Array.isArray(listRes)
              ? listRes
              : [];
        for (const row of rawList) {
          if (!row || typeof row !== "object") continue;
          const t = row as Record<string, unknown>;
          const tid =
            typeof t.id === "string"
              ? t.id
              : typeof t.terminalId === "string"
                ? t.terminalId
                : "";
          if (!tid || seenTermIds.has(tid)) continue;
          seenTermIds.add(tid);
          let tailText = "";
          if (terminals.length < 3 && typeof room.sdk?.terminals?.output === "function") {
            try {
              const out = (await room.sdk.terminals.output({
                terminalId: tid,
                // More than is shown, so that a secret at the cut is still recognised as one.
                tailBytes: 8000,
              })) as unknown;
              const chunks = (out as { chunks?: Array<Record<string, unknown>> })?.chunks;
              if (Array.isArray(chunks)) {
                tailText = chunks
                  .map((c) => {
                    if (typeof c.dataBase64 === "string" && c.dataBase64) {
                      return Buffer.from(c.dataBase64, "base64").toString("utf8");
                    }
                    return String(c.data ?? c.text ?? "");
                  })
                  .join("");
              } else if (typeof (out as { output?: unknown })?.output === "string") {
                tailText = String((out as { output: string }).output);
              }
            } catch {
              tailText = "";
            }
          }
          terminals.push({
            terminalId: tid.slice(0, 200),
            title:
              typeof t.title === "string" && t.title
                ? redactSensitiveText(t.title).slice(0, 160)
                : tid.slice(0, 24),
            status: (typeof t.status === "string" ? t.status : "running").slice(0, 60),
            tailText: redactSensitiveText(tailText).slice(-1200),
          });
        }
      } catch {
        // Ignore unavailable terminal scope.
      }
    }
  }

  let computerUseActive = Boolean(
    threadId && caps.computerUseActiveThreadIds.includes(threadId),
  );
  let computerUseAppName: string | null = null;
  if (threadId && caps.computerUseRunning && typeof room.sdk?.plugins?.callRpc === "function") {
    try {
      const active = (await room.sdk.plugins.callRpc({
        pluginId: "computer-use",
        method: "getActive",
        outputSchema: z.unknown(),
      })) as Record<string, unknown> | null;
      const rows = Array.isArray(active?.threads)
        ? active.threads
        : Array.isArray(active?.active)
          ? active.active
          : [];
      for (const r of rows) {
        if (r && typeof r === "object" && (r as { threadId?: unknown }).threadId === threadId) {
          computerUseActive = true;
          const appObj = (r as { app?: unknown }).app;
          computerUseAppName = (
            typeof appObj === "string"
              ? appObj
              : appObj && typeof appObj === "object" && typeof (appObj as { name?: unknown }).name === "string"
                ? String((appObj as { name: string }).name)
                : ""
          ).slice(0, 200) || null;
          break;
        }
      }
    } catch {
      // Non-fatal.
    }
  }

  return {
    taskId: task.id,
    threadId,
    environmentId: envId,
    browserTabs: browserTabs.slice(0, 20),
    terminals: terminals.slice(0, 12),
    computerUseActive,
    computerUseAppName,
  };
}

/**
 * Releases any exclusive browser automation lease on a task's tab(s), unhides the
 * owning thread so Cloudroom can reveal it, and focuses the native tab in the side panel.
 */
export async function revealOrReleaseTaskBrowser(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  /** `releaseAll` releases every tab of the thread, while `tabId` only picks the one to show. */
  input: { taskId: string; tabId?: string | null; releaseLease?: boolean; releaseAll?: boolean },
): Promise<{ ok: boolean; threadId: string | null }> {
  const task = db.getTask(input.taskId);
  if (!task?.activeThreadId) return { ok: false, threadId: null };
  const project = db.getProject(task.projectId);
  if (project?.capabilityPolicy?.allowBrowserAutomation === false) {
    return { ok: false, threadId: task.activeThreadId };
  }
  const threadId = task.activeThreadId;
  const caps = await discoverHostCapabilities(room, { projectId: task.projectId });
  const resources = await inspectTaskRuntimeResources(room, db, task.id);

  if (typeof room.sdk?.threads?.update === "function") {
    try {
      await room.sdk.threads.update({ threadId, visibility: "visible" });
    } catch {
      // Ignore if host rejects visibility toggle.
    }
  }

  if (
    !caps.hostId ||
    !caps.browserInstanceId ||
    !caps.browserGeneration ||
    !room.sdk?.experimental_desktopBrowsers
  ) {
    return { ok: true, threadId };
  }

  const scope = {
    hostId: caps.hostId,
    instanceId: caps.browserInstanceId,
    generation: caps.browserGeneration,
    threadId,
  };

  if (input.releaseLease && typeof room.sdk.experimental_desktopBrowsers.releaseControl === "function") {
    for (const tab of resources.browserTabs) {
      if (tab.leaseId && (input.releaseAll || !input.tabId || tab.tabId === input.tabId)) {
        try {
          await room.sdk.experimental_desktopBrowsers.releaseControl({
            ...scope,
            leaseId: tab.leaseId,
          });
        } catch {
          // Lease may already be expired or released.
        }
      }
    }
  }

  const targetTabId = input.tabId ?? resources.browserTabs[0]?.tabId ?? null;
  if (
    targetTabId &&
    typeof room.sdk.experimental_desktopBrowsers.revealTab === "function"
  ) {
    try {
      await room.sdk.experimental_desktopBrowsers.revealTab({
        ...scope,
        tabId: targetTabId,
      });
    } catch {
      // Tab may already be closed.
    }
  }
  return { ok: true, threadId };
}

/**
 * Captures a live JPEG screenshot from a task's built-in browser tab without stealing focus,
 * writes it safely under the project evidence directory, and attaches it to the task.
 * Only a page that belongs to the work is taken.
 */
export async function captureTaskBrowserEvidence(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  input: { taskId: string },
): Promise<{ ok: boolean; filePath: string | null }> {
  const task = db.getTask(input.taskId);
  if (!task?.activeThreadId) return { ok: false, filePath: null };
  const projectPolicy = db.getProject(task.projectId)?.capabilityPolicy;
  if (projectPolicy?.allowBrowserAutomation === false) {
    return { ok: false, filePath: null };
  }
  const caps = await discoverHostCapabilities(room, { projectId: task.projectId });
  if (
    !caps.hostId ||
    !caps.browserInstanceId ||
    !caps.browserGeneration ||
    typeof room.sdk?.experimental_desktopBrowsers?.captureTab !== "function"
  ) {
    return { ok: false, filePath: null };
  }

  const tabs = (await listOpenTabs(room, caps, task.activeThreadId)) ?? [];
  const targetTab = pickPageOfTheWork(db, task, tabs);
  if (!targetTab) return { ok: false, filePath: null };

  const capture = await room.sdk.experimental_desktopBrowsers.captureTab({
    hostId: caps.hostId,
    instanceId: caps.browserInstanceId,
    generation: caps.browserGeneration,
    threadId: task.activeThreadId,
    tabId: targetTab.tabId,
  });
  const base64 = (capture as { base64?: unknown })?.base64;
  if (typeof base64 !== "string" || !base64) return { ok: false, filePath: null };
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_CAPTURE_BYTES) {
    return { ok: false, filePath: null };
  }
  // Meanwhile the owner can have opened his own page in this tab, taken over, or deleted the project.
  const stillTheWork =
    pickPageOfTheWork(db, task, (await listOpenTabs(room, caps, task.activeThreadId)) ?? [])?.tabId === targetTab.tabId;
  if (!stillTheWork || !db.getTask(task.id)) return { ok: false, filePath: null };

  const baseDir = resolveBrowserEvidenceRoot(db);
  fs.mkdirSync(baseDir, { recursive: true });
  const filePath = path.join(baseDir, `${pictureNameOf(task.projectId)}${task.id}_${Date.now()}.jpg`);
  fs.writeFileSync(filePath, bytes);
  pruneBrowserEvidenceDir(baseDir, 200 * 1024 * 1024);

  db.addEvidence({
    taskId: task.id,
    authorSeatId: task.assignedSeatId,
    kind: "report",
    summary: `Live built-in browser capture: ${targetTab.title || targetTab.url}`.slice(0, 480),
    origin: "capture",
    attachments: [
      {
        id: `att_br_${Date.now()}`,
        kind: "image",
        label: (targetTab.title || "Browser Capture").slice(0, 120),
        path: filePath,
        url: targetTab.url || null,
        mimeType: "image/jpeg",
        sizeBytes: bytes.length,
        caption: targetTab.url.slice(0, 260),
      },
    ],
  });

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "browser_captured",
    summary: sayInBoardLanguage(db)("حُفظت صورة مما يعرضه المتصفح.", "A picture of what the browser shows was kept."),
  });
  return { ok: true, filePath };
}
