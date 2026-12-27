import { useSyncExternalStore } from "react";
import {
  emptyBoardSnapshot,
  type BoardLocale,
  type BoardSnapshot,
  type ProjectProfile,
  type TaskItem,
} from "../shared/ui-model";

export type BoardTabId = "focus" | "projects" | "plan" | "settings";
export type PlanViewMode = "list" | "kanban" | "dag" | "studio";
export type SnapshotSource = "rpc" | "realtime" | "hydrate";

const PENDING_FOCUS_TTL_MS = 15_000;
const PENDING_ESCALATION_TTL_MS = 120_000;
const PENDING_DECISION_TTL_MS = 60_000;
const PENDING_TASK_TTL_MS = 45_000;
const PENDING_PROJECT_TTL_MS = 30_000;

export type UiState = {
  snapshot: BoardSnapshot;
  hydrated: boolean;
  locale: BoardLocale;
  selectedProjectId: string | null;
  activeTab: BoardTabId;
  planView: PlanViewMode;
  inspectedTaskId: string | null;
  inspectedSeatId: string | null;
  gmChatScope: string | null;
  activeChatSeatId: string | null;
  gmAutoStartProjectId: string | null;
};

let uiState: UiState = {
  snapshot: emptyBoardSnapshot(),
  hydrated: false,
  locale: "en",
  selectedProjectId: null,
  activeTab: "focus",
  planView: "list",
  inspectedTaskId: null,
  inspectedSeatId: null,
  gmChatScope: null,
  activeChatSeatId: null,
  gmAutoStartProjectId: null,
};

let pendingFocusTarget: { projectId: string | null; setAt: number } | null = null;
const pendingResolvedEscalations = new Map<
  string,
  { resolvedAt: number; label: string }
>();
const pendingAnsweredDecisions = new Map<string, number>();
const pendingTaskOverrides = new Map<
  string,
  { setAt: number; patch: Partial<TaskItem> }
>();
const pendingProjectOverrides = new Map<
  string,
  { setAt: number; patch: Partial<ProjectProfile> }
>();
let boardSnapshotInFlight: Promise<BoardSnapshot> | null = null;

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function getUiState(): UiState {
  return uiState;
}

export function subscribeUiState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBoardUi(): UiState {
  return useSyncExternalStore(subscribeUiState, getUiState, getUiState);
}

export function markEscalationResolvedOptimistic(
  escalationId: string,
  label: string,
): void {
  const now = Date.now();
  pendingResolvedEscalations.set(escalationId, { resolvedAt: now, label });
  const nextEscalations = uiState.snapshot.escalations.map((esc) =>
    esc.id === escalationId
      ? {
          ...esc,
          level: "resolved" as const,
          resolvedBy: "owner" as const,
          resolutionSummary: label,
        }
      : esc,
  );
  uiState = {
    ...uiState,
    snapshot: {
      ...uiState.snapshot,
      escalations: nextEscalations,
    },
  };
  emit();
}

export function clearEscalationResolvedOptimistic(escalationId: string): void {
  pendingResolvedEscalations.delete(escalationId);
}

export function markDecisionsAnsweredOptimistic(decisionIds: readonly string[]): void {
  if (decisionIds.length === 0) return;
  const now = Date.now();
  const idSet = new Set(decisionIds);
  for (const id of decisionIds) {
    pendingAnsweredDecisions.set(id, now);
  }
  uiState = {
    ...uiState,
    snapshot: {
      ...uiState.snapshot,
      decisions: uiState.snapshot.decisions.map((d) =>
        idSet.has(d.id) ? { ...d, status: "answered" as const } : d,
      ),
    },
  };
  emit();
}

export function clearDecisionsAnsweredOptimistic(decisionIds: readonly string[]): void {
  for (const id of decisionIds) pendingAnsweredDecisions.delete(id);
}

export function markTasksPatchedOptimistic(
  taskIds: readonly string[],
  patch: Partial<TaskItem>,
): void {
  if (taskIds.length === 0) return;
  const now = Date.now();
  const idSet = new Set(taskIds);
  for (const id of taskIds) {
    const prev = pendingTaskOverrides.get(id);
    pendingTaskOverrides.set(id, {
      setAt: now,
      patch: prev ? { ...prev.patch, ...patch } : { ...patch },
    });
  }
  uiState = {
    ...uiState,
    snapshot: {
      ...uiState.snapshot,
      tasks: uiState.snapshot.tasks.map((t) =>
        idSet.has(t.id) ? { ...t, ...patch } : t,
      ),
    },
  };
  emit();
}

export function clearTasksPatchedOptimistic(taskIds: readonly string[]): void {
  for (const id of taskIds) pendingTaskOverrides.delete(id);
}

export function markProjectsPatchedOptimistic(
  projectIds: readonly string[],
  patch: Partial<ProjectProfile>,
): void {
  if (projectIds.length === 0) return;
  const now = Date.now();
  const idSet = new Set(projectIds);
  for (const id of projectIds) {
    const prev = pendingProjectOverrides.get(id);
    pendingProjectOverrides.set(id, {
      setAt: now,
      patch: prev ? { ...prev.patch, ...patch } : { ...patch },
    });
  }
  uiState = {
    ...uiState,
    snapshot: {
      ...uiState.snapshot,
      projects: uiState.snapshot.projects.map((p) =>
        idSet.has(p.projectId) ? { ...p, ...patch } : p,
      ),
    },
  };
  emit();
}

export function clearProjectsPatchedOptimistic(projectIds: readonly string[]): void {
  for (const id of projectIds) pendingProjectOverrides.delete(id);
}

export function fetchBoardSnapshotDeduped(
  fetcher: () => Promise<{ snapshot: BoardSnapshot }>,
  source: SnapshotSource = "hydrate",
): Promise<BoardSnapshot> {
  if (boardSnapshotInFlight) return boardSnapshotInFlight;
  const work = fetcher()
    .then((res) => {
      applySnapshot(res.snapshot, { source });
      return res.snapshot;
    })
    .finally(() => {
      boardSnapshotInFlight = null;
    });
  boardSnapshotInFlight = work;
  return work;
}

export function clearPendingFocusTarget(): void {
  pendingFocusTarget = null;
}

export function resetUiStateForTest(): void {
  uiState = {
    snapshot: emptyBoardSnapshot(),
    hydrated: false,
    locale: "en",
    selectedProjectId: null,
    activeTab: "focus",
    planView: "list",
    inspectedTaskId: null,
    inspectedSeatId: null,
    gmChatScope: null,
    activeChatSeatId: null,
    gmAutoStartProjectId: null,
  };
  pendingFocusTarget = null;
  pendingResolvedEscalations.clear();
  pendingAnsweredDecisions.clear();
  pendingTaskOverrides.clear();
  pendingProjectOverrides.clear();
  boardSnapshotInFlight = null;
  emit();
}

export function applySnapshot(
  snapshot: BoardSnapshot,
  opts?: { source?: SnapshotSource },
): void {
  const source = opts?.source ?? "rpc";
  const prev = uiState.snapshot;
  const now = Date.now();

  if (
    (source === "realtime" || source === "hydrate") &&
    uiState.hydrated &&
    snapshot.updatedAt > 0 &&
    prev.updatedAt > 0 &&
    snapshot.updatedAt < prev.updatedAt
  ) {
    return;
  }

  for (const [id, entry] of pendingResolvedEscalations) {
    if (now - entry.resolvedAt > PENDING_ESCALATION_TTL_MS) {
      pendingResolvedEscalations.delete(id);
    }
  }

  const nextEscalations =
    pendingResolvedEscalations.size === 0
      ? snapshot.escalations
      : snapshot.escalations.map((esc) => {
          const entry = pendingResolvedEscalations.get(esc.id);
          if (!entry) return esc;
          if (esc.level === "human" && esc.levelEnteredAt > entry.resolvedAt + 1000) {
            pendingResolvedEscalations.delete(esc.id);
            return esc;
          }
          if (esc.level !== "resolved") {
            return {
              ...esc,
              level: "resolved" as const,
              resolvedBy: "owner" as const,
              resolutionSummary: entry.label,
            };
          }
          return esc;
        });

  for (const [id, setAt] of pendingAnsweredDecisions) {
    if (now - setAt > PENDING_DECISION_TTL_MS) pendingAnsweredDecisions.delete(id);
  }
  for (const [id, entry] of pendingTaskOverrides) {
    if (now - entry.setAt > PENDING_TASK_TTL_MS) pendingTaskOverrides.delete(id);
  }
  for (const [id, entry] of pendingProjectOverrides) {
    if (now - entry.setAt > PENDING_PROJECT_TTL_MS) pendingProjectOverrides.delete(id);
  }

  const nextDecisions =
    pendingAnsweredDecisions.size === 0
      ? snapshot.decisions
      : snapshot.decisions.map((d) => {
          if (!pendingAnsweredDecisions.has(d.id)) return d;
          if (d.status !== "open") {
            pendingAnsweredDecisions.delete(d.id);
            return d;
          }
          return { ...d, status: "answered" as const };
        });

  const nextTasks =
    pendingTaskOverrides.size === 0
      ? snapshot.tasks
      : snapshot.tasks.map((t) => {
          const entry = pendingTaskOverrides.get(t.id);
          if (!entry) return t;
          const entries = Object.entries(entry.patch) as Array<[keyof TaskItem, unknown]>;
          const allMatched = entries.every(([k, v]) => t[k] === v);
          if (allMatched) {
            pendingTaskOverrides.delete(t.id);
            return t;
          }
          return { ...t, ...entry.patch };
        });

  const nextProjects =
    pendingProjectOverrides.size === 0
      ? snapshot.projects
      : snapshot.projects.map((p) => {
          const entry = pendingProjectOverrides.get(p.projectId);
          if (!entry) return p;
          const entries = Object.entries(entry.patch) as Array<[keyof ProjectProfile, unknown]>;
          const allMatched = entries.every(([k, v]) => p[k] === v);
          if (allMatched) {
            pendingProjectOverrides.delete(p.projectId);
            return p;
          }
          return { ...p, ...entry.patch };
        });

  const mergedSnapshot: BoardSnapshot = {
    ...snapshot,
    projects: nextProjects,
    tasks: nextTasks,
    decisions: nextDecisions,
    escalations: nextEscalations,
    capabilities:
      snapshot.capabilities !== undefined ? snapshot.capabilities : prev.capabilities,
    pendingInteractions:
      snapshot.pendingInteractions !== undefined
        ? snapshot.pendingInteractions
        : prev.pendingInteractions,
    costSummaryByProject:
      snapshot.costSummaryByProject !== undefined
        ? snapshot.costSummaryByProject
        : prev.costSummaryByProject,
  };

  const focusChanged =
    !uiState.hydrated ||
    mergedSnapshot.focusedProjectId !== prev.focusedProjectId;

  if (pendingFocusTarget !== null) {
    if (
      mergedSnapshot.focusedProjectId === pendingFocusTarget.projectId ||
      source === "rpc"
    ) {
      pendingFocusTarget = null;
    } else if (now - pendingFocusTarget.setAt > PENDING_FOCUS_TTL_MS) {
      pendingFocusTarget = null;
    }
  }

  let nextSelectedProjectId: string | null;
  if (pendingFocusTarget !== null) {
    if (pendingFocusTarget.projectId === null) {
      nextSelectedProjectId = null;
    } else if (
      mergedSnapshot.projects.some(
        (p) => p.projectId === pendingFocusTarget!.projectId,
      )
    ) {
      nextSelectedProjectId = pendingFocusTarget.projectId;
    } else {
      nextSelectedProjectId = mergedSnapshot.focusedProjectId;
    }
  } else if (focusChanged) {
    nextSelectedProjectId = mergedSnapshot.focusedProjectId;
  } else if (uiState.selectedProjectId === null) {
    nextSelectedProjectId = null;
  } else if (
    mergedSnapshot.projects.some((p) => p.projectId === uiState.selectedProjectId)
  ) {
    nextSelectedProjectId = uiState.selectedProjectId;
  } else {
    nextSelectedProjectId = mergedSnapshot.focusedProjectId;
  }

  const clearChatScope = pendingFocusTarget === null && focusChanged;
  uiState = {
    ...uiState,
    snapshot: mergedSnapshot,
    hydrated: true,
    locale: mergedSnapshot.locale,
    selectedProjectId: nextSelectedProjectId,
    gmChatScope: clearChatScope ? null : uiState.gmChatScope,
    activeChatSeatId: clearChatScope ? null : uiState.activeChatSeatId,
  };
  emit();
}

export function setSelectedProjectId(projectId: string | null): void {
  pendingFocusTarget = { projectId, setAt: Date.now() };
  uiState = {
    ...uiState,
    selectedProjectId: projectId,
    gmChatScope: null,
    activeChatSeatId: null,
  };
  emit();
}

export function setActiveTab(activeTab: BoardTabId): void {
  uiState = { ...uiState, activeTab };
  emit();
}

export function setPlanView(planView: PlanViewMode): void {
  uiState = { ...uiState, planView };
  emit();
}

export function setInspectedTarget(target: {
  taskId?: string | null;
  seatId?: string | null;
}): void {
  uiState = {
    ...uiState,
    inspectedTaskId:
      target.taskId !== undefined ? target.taskId : uiState.inspectedTaskId,
    inspectedSeatId:
      target.seatId !== undefined ? target.seatId : uiState.inspectedSeatId,
  };
  emit();
}

export function setGmChatScope(gmChatScope: string | null): void {
  uiState = { ...uiState, gmChatScope };
  emit();
}

export function setActiveChatSeatId(activeChatSeatId: string | null): void {
  uiState = { ...uiState, activeChatSeatId };
  emit();
}

export function setGmAutoStartProjectId(gmAutoStartProjectId: string | null): void {
  uiState = { ...uiState, gmAutoStartProjectId };
  emit();
}

export function setLocalLocale(locale: BoardLocale): void {
  uiState = { ...uiState, locale };
  emit();
}

/**
 * Picks localized Arabic or English copy cleanly while preserving Western 0-9 numerals.
 */
export function useT() {
  const { locale } = useBoardUi();
  return (ar: string, en: string) => (locale === "ar" ? ar : en);
}
