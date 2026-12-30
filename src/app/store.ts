import { useSyncExternalStore } from "react";
import { recall, remember } from "./remember";
import {
  applyBoardChanges,
  fillLeftOut,
  isOlderBoard,
  openBoard,
  type BoardChanges,
} from "../shared/live-board";
import {
  emptyBoardSnapshot,
  type BoardLocale,
  type BoardSnapshot,
} from "../shared/ui-model";

type BoardTabId = "focus" | "projects" | "plan" | "settings";
/** One task or one agent, always named in full, so that nothing of the target before stays on screen. */
export type InspectorTarget = { taskId: string; seatId: null } | { taskId: null; seatId: string };
type SnapshotSource = "rpc" | "realtime" | "hydrate";

const LOCALE_KEY = "cc_locale";
/** A load without any answer counts as failed, so that it is tried again. */
const BOARD_LOAD_TIMEOUT_MS = 30_000;

/** A project this window had open and that is no longer on the board; `movedTo` is the merge target. */
type LeftProject = { name: string; movedTo: string | null };

type UiState = {
  snapshot: BoardSnapshot;
  /** True once the server has sent a board. Before that nothing about projects or agents is known. */
  hydrated: boolean;
  /** Loads of the board that failed in a row; 0 again as soon as a board arrives. */
  failedLoads: number;
  /** When this window last received a board (ms on its own clock). */
  receivedAt: number | null;
  locale: BoardLocale;
  selectedProjectId: string | null;
  leftProject: LeftProject | null;
  activeTab: BoardTabId;
  inspectedTaskId: string | null;
  gmChatScope: string | null;
  activeChatSeatId: string | null;
  gmAutoStartProjectId: string | null;
};

/** The language of the last visit, so that the loading screen does not switch language and side. */
function initialLocale(): BoardLocale {
  const last = recall(LOCALE_KEY);
  if (last === "ar" || last === "en") return last;
  return typeof navigator !== "undefined" && navigator.language?.startsWith("ar") ? "ar" : "en";
}

function initialUiState(): UiState {
  return {
    snapshot: emptyBoardSnapshot(),
    hydrated: false,
    failedLoads: 0,
    receivedAt: null,
    locale: initialLocale(),
    selectedProjectId: null,
    leftProject: null,
    activeTab: "focus",
    inspectedTaskId: null,
    gmChatScope: null,
    activeChatSeatId: null,
    gmAutoStartProjectId: null,
  };
}

let uiState: UiState = initialUiState();

/** The remembered project of the server is only the start of a window in which nobody has chosen yet. */
let chosenInThisWindow = false;
let boardSnapshotInFlight: Promise<BoardSnapshot> | null = null;
/** The board as the server sent it, with the work of hidden projects. */
let serverBoard: BoardSnapshot | null = null;
/** The last board with nothing left out. The window asks for what changed since then. */
let completeBoard: { version: string | null; updatedAt: number } = { version: null, updatedAt: 0 };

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

/** Keys and clicks right after a card changed or moved by itself were meant for the one before it. */
export const SETTLE_MS = 600;

export function getCompleteBoard(): Readonly<typeof completeBoard> {
  return completeBoard;
}

/** The board of this window with the changes in it; null when they do not fit and all of it is needed. */
export function withBoardChanges(changes: BoardChanges): BoardSnapshot | null {
  return serverBoard && applyBoardChanges(serverBoard, changes);
}

export function fetchBoardSnapshotDeduped(
  fetcher: () => Promise<{ snapshot: BoardSnapshot }>,
  source: SnapshotSource = "hydrate",
): Promise<BoardSnapshot> {
  if (boardSnapshotInFlight) return boardSnapshotInFlight;
  const answer = fetcher().then((res) => {
    applySnapshot(res.snapshot, { source });
    return res.snapshot;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const noAnswer = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The board did not answer in time.")), BOARD_LOAD_TIMEOUT_MS);
  });
  const work = Promise.race([answer, noAnswer])
    .catch((err: unknown) => {
      uiState = { ...uiState, failedLoads: uiState.failedLoads + 1 };
      emit();
      throw err;
    })
    .finally(() => {
      clearTimeout(timer);
      boardSnapshotInFlight = null;
    });
  boardSnapshotInFlight = work;
  return work;
}

export function resetUiStateForTest(): void {
  uiState = initialUiState();
  chosenInThisWindow = false;
  boardSnapshotInFlight = null;
  serverBoard = null;
  completeBoard = { version: null, updatedAt: 0 };
  emit();
}

/**
 * A hidden project is out of the owner's sight, and so is everything in it that waits for him.
 * The server keeps it all for the day the project is shown again.
 */
function withoutHiddenProjectWork(snapshot: BoardSnapshot): BoardSnapshot {
  const hidden = new Set(snapshot.projects.filter((p) => p.hidden).map((p) => p.projectId));
  if (hidden.size === 0) return snapshot;
  const isShown = (item: { projectId?: string | null }) =>
    !item.projectId || !hidden.has(item.projectId);
  const tasks = snapshot.tasks.filter(isShown);
  const taskIds = new Set(tasks.map((t) => t.id));
  return {
    ...snapshot,
    tasks,
    subtasks: snapshot.subtasks.filter((s) => taskIds.has(s.taskId)),
    decisions: snapshot.decisions.filter(isShown),
    escalations: snapshot.escalations.filter(isShown),
    pendingInteractions: snapshot.pendingInteractions?.filter(isShown),
    takeoverSessions: snapshot.takeoverSessions?.filter(isShown),
  };
}

/**
 * Puts a board of the server on screen. Answers can arrive in any order, so an older one is dropped
 * wherever it comes from: `source` is only for the reader of the call.
 */
export function applySnapshot(
  answer: BoardSnapshot,
  _opts?: { source?: SnapshotSource },
): void {
  const prev = uiState.snapshot;
  const now = Date.now();

  if (serverBoard && isOlderBoard(answer, serverBoard)) {
    if (uiState.failedLoads > 0) {
      uiState = { ...uiState, failedLoads: 0, receivedAt: now };
      emit();
    }
    return;
  }

  const isComplete = !answer.leftOut?.length;
  if (isComplete) completeBoard = { version: answer.version ?? null, updatedAt: answer.updatedAt };
  serverBoard = serverBoard ? fillLeftOut(serverBoard, answer) : answer;
  const snapshot = openBoard(serverBoard);

  const mergedSnapshot: BoardSnapshot = withoutHiddenProjectWork({
    ...snapshot,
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
  });

  if (!uiState.hydrated || mergedSnapshot.locale !== uiState.locale) {
    remember(LOCALE_KEY, mergedSnapshot.locale);
  }
  uiState = {
    ...uiState,
    snapshot: mergedSnapshot,
    hydrated: uiState.hydrated || isComplete,
    failedLoads: 0,
    receivedAt: now,
    locale: mergedSnapshot.locale,
    ...selectionOn(mergedSnapshot),
  };
  emit();
}

/**
 * What this window shows once `next` is on screen. An update never moves the owner to another project
 * or chat: only a project that is no longer on the board is left, for its merge target or for all projects.
 */
function selectionOn(
  next: BoardSnapshot,
): Pick<UiState, "selectedProjectId" | "gmChatScope" | "activeChatSeatId" | "leftProject"> {
  const { selectedProjectId, gmChatScope, activeChatSeatId, leftProject } = uiState;
  const onBoard = (projectId: string) =>
    next.projects.find((p) => p.projectId === projectId && !p.hidden);
  if (!uiState.hydrated && !chosenInThisWindow) {
    const last = next.focusedProjectId;
    return {
      selectedProjectId: last && onBoard(last) ? last : null,
      gmChatScope,
      activeChatSeatId,
      leftProject,
    };
  }

  const gone = [selectedProjectId, gmChatScope === "executive" ? null : gmChatScope].filter(
    (id): id is string => id !== null && !onBoard(id),
  );
  if (gone.length === 0) return { selectedProjectId, gmChatScope, activeChatSeatId, leftProject };

  const follow = (projectId: string | null): string | null => {
    const seen = new Set<string>();
    let id = projectId;
    while (id && !onBoard(id) && !seen.has(id)) {
      seen.add(id);
      id = next.mergedProjects?.[id] ?? null;
    }
    return id && onBoard(id) ? id : null;
  };
  const name = [...uiState.snapshot.projects, ...next.projects].find(
    (p) => p.projectId === gone[0],
  )?.name;
  const target = follow(gone[0]!);
  // The chat follows the selection unless it was opened for a project (or the Executive GM) by name.
  const chatIsGone = gone.includes(gmChatScope ?? selectedProjectId ?? "");
  return {
    selectedProjectId: follow(selectedProjectId),
    gmChatScope: gmChatScope === "executive" ? gmChatScope : follow(gmChatScope),
    activeChatSeatId: chatIsGone ? null : activeChatSeatId,
    leftProject: name ? { name, movedTo: target ? onBoard(target)!.name : null } : leftProject,
  };
}

export function setSelectedProjectId(projectId: string | null): void {
  chosenInThisWindow = true;
  uiState = {
    ...uiState,
    selectedProjectId: projectId,
    leftProject: null,
    gmChatScope: null,
    activeChatSeatId: null,
  };
  emit();
}

export function setActiveTab(activeTab: BoardTabId): void {
  uiState = { ...uiState, activeTab };
  emit();
}

export function setInspectedTarget({ taskId }: InspectorTarget): void {
  uiState = { ...uiState, inspectedTaskId: taskId };
  emit();
}

/** Opens the GM chat of a project (or `executive`), so an agent tab that was open before is left. */
export function setGmChatScope(gmChatScope: string | null): void {
  uiState = { ...uiState, gmChatScope, activeChatSeatId: null };
  emit();
}

export function dismissLeftProject(): void {
  uiState = { ...uiState, leftProject: null };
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
