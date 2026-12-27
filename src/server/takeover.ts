import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import {
  TAKEOVER_KIND_LABELS_AR,
  TAKEOVER_KIND_LABELS_EN,
  type TakeoverKind,
  type TakeoverSession,
} from "../shared/ui-model";
import { revealOrReleaseTaskBrowser } from "./browser-and-terminal";
import type { CommandCenterDb } from "./db";
import { stopThreadTree } from "./orchestrator";
import { sendPhonePushAlert } from "./phone-push";

async function bestEffortRevokeComputerUse(
  room: RoomPluginApi,
  threadId: string | null,
): Promise<void> {
  if (!threadId || typeof room.sdk?.plugins?.callRpc !== "function") return;
  try {
    await room.sdk.plugins.callRpc({
      pluginId: "computer-use",
      method: "revokeThread",
      input: { threadId },
      outputSchema: z.unknown(),
    });
  } catch {
    // Non-fatal: thread may not hold a computer-use grant.
  }
}

function defaultInstructionsForKind(kind: TakeoverKind, summary: string): {
  ar: string;
  en: string;
} {
  const map: Record<TakeoverKind, { ar: string; en: string }> = {
    browser_auth: {
      ar: "سجّل دخولك في تبويب المتصفح المفتوح ثم اضغط «أنهيت — استئناف الوكيل».",
      en: "Sign in inside the open browser tab, then click 'Done — Resume Agent'.",
    },
    captcha_or_2fa: {
      ar: "أكمل التحقق البشري أو رمز 2FA بنفسك ثم أعد التحكم للوكيل لاستكمال المهمة.",
      en: "Complete the CAPTCHA or 2FA challenge yourself, then hand control back to the agent.",
    },
    computer_use_grant: {
      ar: "وافق على إذن التحكم بسطح المكتب في الجلسة ثم أعد التحكم للوكيل.",
      en: "Approve the Computer Use prompt in the thread, then resume the agent.",
    },
    desktop_app_uac: {
      ar: "أكمل نافذة صلاحيات المسؤول (UAC) على جهازك ثم اضغط استئناف.",
      en: "Handle the elevated OS/UAC dialog on your machine, then resume.",
    },
    secret_or_key: {
      ar: "أدخل المفتاح أو السر عبر نموذج Cloudroom الآمن داخل الجلسة ثم اضغط استئناف.",
      en: "Submit the secret via Cloudroom's secure prompt in the thread, then resume.",
    },
    payment_or_store: {
      ar: "أكمل خطوة الدفع أو المتجر بنفسك ثم أعد التحكم للوكيل.",
      en: "Complete the payment or store submission step yourself, then resume.",
    },
    manual_override: {
      ar: "أنت تتحكم الآن مباشرة بالجلسة. بعد الانتهاء اضغط «أنهيت — استئناف الوكيل» ليكمل من نفس النقطة.",
      en: "You now have live control of this thread. Click 'Done — Resume Agent' when ready to hand back.",
    },
  };
  const base = map[kind] ?? map.manual_override;
  const note = summary.trim();
  return {
    ar: note ? `${note}\n${base.ar}` : base.ar,
    en: note ? `${note}\n${base.en}` : base.en,
  };
}

/**
 * Agent -> Human Live Takeover handoff.
 * Preserves the active thread, worktree, and browser tab intact while releasing leases
 * and revealing the session to the owner.
 */
function sanitizeExternalHttpUrl(
  raw: string | null | undefined,
  requireHttps = false,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
    if (parsed.protocol === "https:") return parsed.toString().slice(0, 1000);
    if (parsed.protocol === "http:" && (!requireHttps || isLocal)) {
      return parsed.toString().slice(0, 1000);
    }
    return null;
  } catch {
    return null;
  }
}

export async function requestAgentTakeoverHandoff(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    taskId: string;
    kind: TakeoverKind;
    summary: string;
    targetUrl?: string | null;
    browserTabId?: string | null;
    desktopAppName?: string | null;
    terminalId?: string | null;
    interactionId?: string | null;
    instructionsForHuman?: string | null;
  },
): Promise<TakeoverSession> {
  const task = db.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);
  const project = db.getProject(task.projectId);
  if (project?.capabilityPolicy?.allowLiveTakeover === false) {
    throw new Error("Live takeover is disabled by project capability policy.");
  }
  const requireHttps =
    input.kind === "browser_auth" ||
    input.kind === "payment_or_store" ||
    input.kind === "secret_or_key";
  const safeTargetUrl = sanitizeExternalHttpUrl(input.targetUrl, requireHttps);
  const threadId = task.activeThreadId ?? `detached_${task.id}`;

  const existing = db.findOpenTakeoverByTask(task.id);
  const baseInst = defaultInstructionsForKind(input.kind, input.instructionsForHuman ?? "");
  const session = existing
    ? db.updateTakeoverSession(existing.id, {
        kind: input.kind,
        status: "waiting_human",
        summary: input.summary.slice(0, 500),
        instructionsAr: baseInst.ar.slice(0, 900),
        instructionsEn: baseInst.en.slice(0, 900),
        targetUrl: safeTargetUrl ?? existing.targetUrl,
        browserTabId: input.browserTabId ?? existing.browserTabId,
        desktopAppName: input.desktopAppName ?? existing.desktopAppName,
        terminalId: input.terminalId ?? existing.terminalId,
        interactionId: input.interactionId ?? existing.interactionId,
      })!
    : db.createTakeoverSession({
        taskId: task.id,
        projectId: task.projectId,
        threadId,
        kind: input.kind,
        status: "waiting_human",
        summary: input.summary.slice(0, 500),
        instructionsAr: baseInst.ar.slice(0, 900),
        instructionsEn: baseInst.en.slice(0, 900),
        targetUrl: safeTargetUrl,
        browserTabId: input.browserTabId ?? null,
        desktopAppName: input.desktopAppName ?? null,
        terminalId: input.terminalId ?? null,
        interactionId: input.interactionId ?? null,
        originalVisibility: task.threadVisibility,
      });

  // Release any exclusive browser lock and unhide thread if policy permits.
  if (task.activeThreadId) {
    if (project?.capabilityPolicy?.autoUnhideOnTakeover !== false) {
      await revealOrReleaseTaskBrowser(room, db, {
        taskId: task.id,
        tabId: input.browserTabId ?? null,
        releaseLease: true,
      }).catch(() => undefined);
    }
  }

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: task.assignedSeatId,
    kind: "takeover_requested",
    summary: `Live takeover requested (${input.kind}): ${input.summary.slice(0, 220)}`,
  });

  const ar = db.getLocale() === "ar";
  room.realtime.publish("owner-attention", {
    kind: "takeover",
    projectId: task.projectId,
    projectName: project?.name ?? task.projectId,
    taskId: task.id,
    threadId: task.activeThreadId,
    title: ar
      ? `تولّي حي مطلوب: ${TAKEOVER_KIND_LABELS_AR[input.kind]}`
      : `Live Takeover: ${TAKEOVER_KIND_LABELS_EN[input.kind]}`,
    reason: input.summary.slice(0, 260),
  });
  void sendPhonePushAlert(room, db, {
    category: "takeover",
    threadId: task.activeThreadId,
    title: ar
      ? `تولّي حي مطلوب: ${TAKEOVER_KIND_LABELS_AR[input.kind]}`
      : `Live Takeover: ${TAKEOVER_KIND_LABELS_EN[input.kind]}`,
    text: input.summary.slice(0, 240),
  }).catch(() => undefined);

  return session;
}

/**
 * Human -> Agent proactive Live Takeover on any running task.
 * Stops the active turn safely (keeping worktree/tabs intact), revokes browser/computer-use
 * locks so the user never fights the agent, and unhides the thread for split-pane opening.
 */
export async function takeOverTaskLive(
  room: RoomPluginApi,
  db: CommandCenterDb,
  taskId: string,
): Promise<{ session: TakeoverSession; threadId: string | null }> {
  const task = db.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const threadId = task.activeThreadId ?? null;

  const existing = db.findOpenTakeoverByTask(task.id);
  const inst = defaultInstructionsForKind("manual_override", task.title);
  const session = existing
    ? db.updateTakeoverSession(existing.id, {
        status: "human_active",
      })!
    : db.createTakeoverSession({
        taskId: task.id,
        projectId: task.projectId,
        threadId: threadId ?? `detached_${task.id}`,
        kind: "manual_override",
        status: "human_active",
        summary: `Owner took live control of: ${task.title}`.slice(0, 500),
        instructionsAr: inst.ar,
        instructionsEn: inst.en,
        originalVisibility: task.threadVisibility,
      });

  if (threadId) {
    await stopThreadTree(room, threadId);
    await revealOrReleaseTaskBrowser(room, db, {
      taskId: task.id,
      releaseLease: true,
    }).catch(() => undefined);
    await bestEffortRevokeComputerUse(room, threadId);
    if (typeof room.sdk?.threads?.update === "function") {
      try {
        await room.sdk.threads.update({ threadId, visibility: "visible" });
      } catch {
        // Non-fatal.
      }
    }
  }

  db.logActivity({
    projectId: task.projectId,
    taskId: task.id,
    actorSeatId: null,
    kind: "takeover_human_active",
    summary: `Owner started live takeover on: ${task.title}`.slice(0, 260),
  });

  return { session, threadId };
}

export async function markTakeoverHumanActive(
  room: RoomPluginApi,
  db: CommandCenterDb,
  takeoverId: string,
): Promise<{ session: TakeoverSession; threadId: string | null }> {
  const existing = db.getTakeoverSession(takeoverId);
  if (!existing) throw new Error(`Takeover session not found: ${takeoverId}`);
  const updated = db.updateTakeoverSession(existing.id, { status: "human_active" })!;
  const realThreadId =
    existing.threadId && !existing.threadId.startsWith("detached_")
      ? existing.threadId
      : db.getTask(existing.taskId)?.activeThreadId ?? null;
  if (realThreadId) {
    await revealOrReleaseTaskBrowser(room, db, {
      taskId: existing.taskId,
      tabId: existing.browserTabId,
      releaseLease: true,
    }).catch(() => undefined);
  }
  return { session: updated, threadId: realThreadId };
}

/**
 * Hands control back to the EXACT SAME thread and environment with an optional owner note.
 */
export async function resumeTaskFromTakeover(
  room: RoomPluginApi,
  db: CommandCenterDb,
  input: {
    takeoverId: string;
    ownerNote?: string;
    fallbackRedispatch?: (taskId: string, feedback: string) => Promise<void>;
  },
): Promise<TakeoverSession> {
  const existing = db.getTakeoverSession(input.takeoverId);
  if (!existing) throw new Error(`Takeover session not found: ${input.takeoverId}`);
  const note = (input.ownerNote ?? "").trim().slice(0, 800);
  const now = Date.now();
  const updated = db.updateTakeoverSession(existing.id, {
    status: "resumed",
    ownerNote: note,
    resolvedAt: now,
  })!;

  const task = db.getTask(existing.taskId);
  if (task && task.stage !== "done" && task.stage !== "doing") {
    db.updateTask(task.id, { stage: "doing", lastError: null }, "owner");
  }

  const continuation = [
    `[OWNER TAKEOVER COMPLETED] (${existing.kind})`,
    note ? `Owner note: ${note}` : "The owner finished the manual step.",
    "Resume this task step from where you left off. Verify the updated state before submitting evidence.",
  ].join("\n");

  const realThreadId =
    existing.threadId && !existing.threadId.startsWith("detached_")
      ? existing.threadId
      : task?.activeThreadId ?? null;

  let sent = false;
  if (realThreadId && typeof room.sdk?.threads?.send === "function") {
    try {
      await room.sdk.threads.send({
        threadId: realThreadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: continuation, mentions: [] }],
      });
      sent = true;
    } catch {
      sent = false;
    }
  }

  if (!sent && task && input.fallbackRedispatch) {
    await input.fallbackRedispatch(task.id, continuation);
  }

  db.logActivity({
    projectId: existing.projectId,
    taskId: existing.taskId,
    actorSeatId: null,
    kind: "takeover_resumed",
    summary: `Owner handed control back after ${existing.kind}${note ? `: ${note.slice(0, 140)}` : "."}`,
  });

  return updated;
}
