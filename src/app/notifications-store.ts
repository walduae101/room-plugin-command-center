import { useSyncExternalStore } from "react";
import {
  playCcAwarenessSound,
  readCcAwarenessPrefs,
  writeCcAwarenessPrefs,
  type CcAwarenessKind,
  type CcAwarenessPrefs,
} from "../shared/sound-catalog";

export type AwarenessNotificationItem = {
  id: string;
  kind: CcAwarenessKind;
  projectId: string | null;
  projectName: string;
  taskId: string | null;
  title: string;
  reason: string;
  createdAt: number;
  /** Of its card on his page. Null for news that has none. */
  key: string | null;
  /** Where a click leads when it is neither a task nor a project. */
  opens?: "morning_report" | "home";
};

type AwarenessState = {
  bannerItem: AwarenessNotificationItem | null;
  /** He wants to see what it is about. The board goes there, also when it has to be opened first. */
  pressed: AwarenessNotificationItem | null;
  prefs: CcAwarenessPrefs;
};

/** The pages that show the bar now. An event needs no other message while one does. */
let bars = 0;

export function addAwarenessBar(): () => void {
  bars += 1;
  return () => {
    bars -= 1;
  };
}

export function isAwarenessBarOnScreen(): boolean {
  return bars > 0;
}

const DEDUPE_WINDOW_MS = 4000;

let state: AwarenessState = {
  bannerItem: null,
  pressed: null,
  prefs: readCcAwarenessPrefs(),
};

const listeners = new Set<() => void>();
const recentSignatures = new Map<string, number>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribeAwareness(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAwarenessState(): AwarenessState {
  return state;
}

export function useAwareness(): AwarenessState {
  return useSyncExternalStore(subscribeAwareness, getAwarenessState, getAwarenessState);
}

function normalizeKind(raw: unknown): CcAwarenessKind {
  if (
    raw === "escalation" ||
    raw === "takeover" ||
    raw === "interaction" ||
    raw === "milestone" ||
    raw === "team" ||
    raw === "harness"
  ) {
    return raw;
  }
  return "approval";
}

export function pushAwarenessEvent(
  payload: {
    kind?: string;
    projectId?: string | null;
    projectName?: string | null;
    taskId?: string | null;
    title?: string | null;
    reason?: string | null;
    createdAt?: number;
    opens?: string;
    key?: string | null;
  },
  opts?: { skipSound?: boolean },
): { added: boolean; played: boolean; item: AwarenessNotificationItem | null } {
  const now = typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
    ? payload.createdAt
    : Date.now();
  const kind = normalizeKind(payload.kind);
  const projectId = payload.projectId ? String(payload.projectId) : null;
  const projectName = (payload.projectName ?? "").trim() || (projectId ?? "Executive Center");
  const taskId = payload.taskId ? String(payload.taskId) : null;
  const title = (payload.title ?? "").trim() || "Executive Center";
  const reason = (payload.reason ?? "").trim();

  const sig = `${kind}::${projectId ?? ""}::${taskId ?? ""}::${title}`;
  const prevAt = recentSignatures.get(sig);
  if (prevAt !== undefined && now - prevAt < DEDUPE_WINDOW_MS) {
    return { added: false, played: false, item: null };
  }
  recentSignatures.set(sig, now);
  if (recentSignatures.size > 100) {
    for (const [k, ts] of recentSignatures) {
      if (now - ts >= DEDUPE_WINDOW_MS * 2) recentSignatures.delete(k);
    }
  }

  // An agent came or went: it asks nothing of the owner, so nothing is said about it.
  const quiet = kind === "team";
  const item: AwarenessNotificationItem = {
    id: `notif_${now}_${Math.random().toString(36).slice(2, 7)}`,
    kind,
    projectId,
    projectName,
    taskId,
    title,
    reason,
    createdAt: now,
    key: payload.key ?? null,
    ...(payload.opens === "morning_report" || payload.opens === "home" ? { opens: payload.opens } : {}),
  };

  // The report has a card of its own, which stays until it is read.
  if (!quiet && item.opens !== "morning_report") {
    state = { ...state, bannerItem: item };
    emit();
  }

  const played = opts?.skipSound || quiet
    ? false
    : playCcAwarenessSound(kind, {
        taskId: taskId ?? undefined,
        projectId: projectId ?? undefined,
        prefs: state.prefs,
      });

  return { added: true, played, item };
}

export function pressNotice(item: AwarenessNotificationItem): void {
  state = { ...state, pressed: item, bannerItem: state.bannerItem?.id === item.id ? null : state.bannerItem };
  emit();
}

/** The board has gone to what the pressed notice is about. */
export function forgetPressedNotice(): void {
  if (!state.pressed) return;
  state = { ...state, pressed: null };
  emit();
}

export function dismissAwarenessBanner(): void {
  if (!state.bannerItem) return;
  state = { ...state, bannerItem: null };
  emit();
}

export function updateAwarenessPrefs(patch: Partial<CcAwarenessPrefs>): void {
  const next = writeCcAwarenessPrefs(patch);
  state = { ...state, prefs: next };
  emit();
}

export function resetAwarenessStoreForTest(): void {
  recentSignatures.clear();
  state = {
    bannerItem: null,
    pressed: null,
    prefs: readCcAwarenessPrefs(),
  };
  emit();
}
