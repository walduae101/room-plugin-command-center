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
  read: boolean;
};

type AwarenessState = {
  items: AwarenessNotificationItem[];
  bannerItem: AwarenessNotificationItem | null;
  prefs: CcAwarenessPrefs;
};

const MAX_INBOX_ITEMS = 15;
const DEDUPE_WINDOW_MS = 4000;

let state: AwarenessState = {
  items: [],
  bannerItem: null,
  prefs: readCcAwarenessPrefs(),
};

const listeners = new Set<() => void>();
const recentSignatures = new Map<string, number>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeAwareness(listener: () => void): () => void {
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
  },
  opts?: { skipSound?: boolean },
): { added: boolean; played: boolean; item: AwarenessNotificationItem | null } {
  const now = typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
    ? payload.createdAt
    : Date.now();
  const kind = normalizeKind(payload.kind);
  const projectId = payload.projectId ? String(payload.projectId) : null;
  const projectName = (payload.projectName ?? "").trim() || (projectId ?? "Command Center");
  const taskId = payload.taskId ? String(payload.taskId) : null;
  const title = (payload.title ?? "").trim() || "Command Center";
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

  const item: AwarenessNotificationItem = {
    id: `notif_${now}_${Math.random().toString(36).slice(2, 7)}`,
    kind,
    projectId,
    projectName,
    taskId,
    title,
    reason,
    createdAt: now,
    read: false,
  };

  state = {
    ...state,
    items: [item, ...state.items].slice(0, MAX_INBOX_ITEMS),
    bannerItem: item,
  };
  emit();

  const played = opts?.skipSound
    ? false
    : playCcAwarenessSound(kind, {
        taskId: taskId ?? undefined,
        projectId: projectId ?? undefined,
        prefs: state.prefs,
      });

  return { added: true, played, item };
}

export function markNotificationRead(id: string): void {
  const next = state.items.map((item) =>
    item.id === id ? { ...item, read: true } : item,
  );
  const bannerItem =
    state.bannerItem && state.bannerItem.id === id ? null : state.bannerItem;
  state = { ...state, items: next, bannerItem };
  emit();
}

export function markAllNotificationsRead(): void {
  state = {
    ...state,
    items: state.items.map((item) => ({ ...item, read: true })),
    bannerItem: null,
  };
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

export function setSnoozeMinutes(minutes: number | null): void {
  const mutedUntilMs =
    minutes && minutes > 0 ? Date.now() + Math.round(minutes * 60_000) : null;
  updateAwarenessPrefs({ mutedUntilMs });
}

export function resetAwarenessStoreForTest(): void {
  recentSignatures.clear();
  state = {
    items: [],
    bannerItem: null,
    prefs: readCcAwarenessPrefs(),
  };
  emit();
}
