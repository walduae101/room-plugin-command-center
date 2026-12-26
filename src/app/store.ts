import { useSyncExternalStore } from "react";
import {
  emptyBoardSnapshot,
  type BoardLocale,
  type BoardSnapshot,
} from "../shared/ui-model";

export type BoardTabId = "focus" | "projects" | "plan" | "settings";
export type PlanViewMode = "list" | "kanban" | "studio";

export type UiState = {
  snapshot: BoardSnapshot;
  hydrated: boolean;
  locale: BoardLocale;
  selectedProjectId: string | null;
  activeTab: BoardTabId;
  planView: PlanViewMode;
  inspectedTaskId: string | null;
  inspectedSeatId: string | null;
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
};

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

export function applySnapshot(snapshot: BoardSnapshot): void {
  uiState = {
    ...uiState,
    snapshot,
    hydrated: true,
    locale: snapshot.locale,
    selectedProjectId:
      uiState.selectedProjectId &&
      snapshot.projects.some((p) => p.projectId === uiState.selectedProjectId)
        ? uiState.selectedProjectId
        : snapshot.focusedProjectId,
  };
  emit();
}

export function setSelectedProjectId(projectId: string | null): void {
  uiState = { ...uiState, selectedProjectId: projectId };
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
