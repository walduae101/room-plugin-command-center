import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import type { TaskRuntimeResources } from "../shared/ui-model";
import { discoverHostCapabilities } from "./capability-registry";
import type { CommandCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";

const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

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
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "key",
  "api_key",
  "apikey",
  "secret",
  "code",
  "auth",
  "sig",
  "signature",
  "password",
  "access_token",
  "session",
]);

function sanitizeBrowserUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "about:blank";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return "about:blank";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "about:blank";
    }
    for (const k of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(k.toLowerCase())) {
        parsed.searchParams.set(k, "[REDACTED]");
      }
    }
    return parsed.toString().slice(0, 1000);
  } catch {
    return "about:blank";
  }
}

export function resolveBrowserEvidenceRoot(db: CommandCenterDb): string {
  const dbPath = db.getDbFilePath();
  if (dbPath && dbPath !== ":memory:") {
    return path.join(path.dirname(path.resolve(dbPath)), "browser-evidence");
  }
  return path.join(os.tmpdir(), "cc-evidence");
}

function normalizeBrowserTab(raw: unknown): {
  tabId: string;
  url: string;
  title: string;
  controlled: boolean;
  leaseId: string | null;
} | null {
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
    title: typeof r.title === "string" ? r.title.slice(0, 320) : "",
    controlled: Boolean(ctrlObj || r.controlled || leaseId || r.controllerLabel),
    leaseId,
  };
}

/**
 * Collects live built-in browser tabs, persistent PTY terminals (with bounded tail output),
 * and active Computer Use state for a task.
 */
export async function inspectTaskRuntimeResources(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
): Promise<TaskRuntimeResources> {
  const task = db.getTask(taskId);
  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const threadId = task.activeThreadId ?? null;
  const envId = task.environmentId ?? null;
  const caps = await discoverHostCapabilities(room, { projectId: task.projectId });

  const browserTabs: TaskRuntimeResources["browserTabs"] = [];
  if (
    threadId &&
    caps.browserWindowAvailable &&
    caps.hostId &&
    caps.browserInstanceId &&
    caps.browserGeneration &&
    typeof room.sdk?.experimental_desktopBrowsers?.listTabs === "function"
  ) {
    try {
      const res = await room.sdk.experimental_desktopBrowsers.listTabs({
        hostId: caps.hostId,
        instanceId: caps.browserInstanceId,
        generation: caps.browserGeneration,
        threadId,
      });
      const rawTabs = Array.isArray((res as { tabs?: unknown[] })?.tabs)
        ? (res as { tabs: unknown[] }).tabs
        : Array.isArray(res)
          ? res
          : [];
      for (const raw of rawTabs) {
        const mapped = normalizeBrowserTab(raw);
        if (mapped) browserTabs.push(mapped);
      }
    } catch {
      // Browser window may have changed generation or have no tabs.
    }
  }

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
                tailBytes: 1200,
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
                  .join("")
                  .slice(-1200);
              } else if (typeof (out as { output?: unknown })?.output === "string") {
                tailText = String((out as { output: string }).output).slice(-1200);
              }
            } catch {
              tailText = "";
            }
          }
          terminals.push({
            terminalId: tid.slice(0, 200),
            title:
              typeof t.title === "string" && t.title
                ? t.title.slice(0, 160)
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
  db: CommandCenterDb,
  input: { taskId: string; tabId?: string | null; releaseLease?: boolean },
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
      if (tab.leaseId && (!input.tabId || tab.tabId === input.tabId)) {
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
 */
export async function captureTaskBrowserEvidence(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: { taskId: string; tabId?: string | null },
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

  const resources = await inspectTaskRuntimeResources(room, db, task.id);
  const targetTab = input.tabId
    ? resources.browserTabs.find((t) => t.tabId === input.tabId) ?? null
    : resources.browserTabs[0] ?? null;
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

  const baseDir = resolveBrowserEvidenceRoot(db);
  fs.mkdirSync(baseDir, { recursive: true });
  const filePath = path.join(baseDir, `browser_${task.id}_${Date.now()}.jpg`);
  fs.writeFileSync(filePath, bytes);
  pruneBrowserEvidenceDir(baseDir, 200 * 1024 * 1024);

  db.addEvidence({
    taskId: task.id,
    authorSeatId: task.assignedSeatId,
    kind: "report",
    summary: `Live built-in browser capture: ${targetTab.title || targetTab.url}`.slice(0, 480),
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
    summary: `Captured live browser evidence (${bytes.length} bytes).`,
  });
  return { ok: true, filePath };
}
