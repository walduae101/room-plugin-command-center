import "./app.css";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  definePluginApp,
  experimental_useAppPanel,
  experimental_useFixedTabTarget,
  experimental_useSidebarThreads,
  useRealtime,
  useRoomContext,
  useRoomNavigate,
  useRpc,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./src/app/toast";
import type { rpcContract } from "./server";
import {
  isBudgetPause,
  taskName,
  type ProjectProfile,
} from "./src/shared/ui-model";
import {
  applySnapshot,
  getUiState,
  setActiveChatSeatId,
  setActiveTab,
  setGmAutoStartProjectId,
  setGmChatScope,
  setInspectedTarget,
  setLocalLocale,
  setSelectedProjectId,
  useBoardUi,
  type InspectorTarget,
} from "./src/app/store";
import { ChatRoom, useAtWork } from "./src/app/ChatRoom";
import { AllResults } from "./src/app/AllResults";
import { CommandPalette } from "./src/app/CommandPalette";
import { TaskSheet } from "./src/app/TaskSheet";
import { ProjectMenu } from "./src/app/ProjectMenu";
import { ProjectPage } from "./src/app/ProjectPage";
import { ProjectSettings } from "./src/app/ProjectSettings";
import { ModelListPage, SettingsPage } from "./src/app/SettingsPage";
import type { SettingsPlace } from "./src/app/settings-places";
import { AllProjects, SEARCH_FROM } from "./src/app/AllProjects";
import { boardAction } from "./src/app/board-action";
import { ModalPortal } from "./src/app/ModalPortal";
import {
  NOT_SAVED,
  ORDER_NOT_SAVED,
  ownerErrorText,
} from "./src/app/owner-errors";
import {
  ProjectManagerModal,
  describeHiddenProject,
  type ProjectManagerModalMode,
} from "./src/app/ProjectManagerModal";
import { ProjectMergeModal } from "./src/app/ProjectMergeModal";
import { HeldStrip, useOrderOnCard } from "./src/app/HeldStrip";
import { SavedStrip } from "./src/app/saved-setting";
import { HomePage } from "./src/app/HomePage";
import { KeepFocus } from "./src/app/KeepFocus";
import { useKeyboardRoom } from "./src/app/keyboard";
import { busyProjects, inHisOrder, waitingText } from "./src/app/project-now";
import { restsForHim, workState } from "./src/app/project-work";
import { ASKS_STOP } from "./src/app/stop-work";
import { HOME, useSteps } from "./src/app/page-steps";
import { bringBackNewProject, NewProject } from "./src/app/NewProject";
import { Onward, OwnDir } from "./src/app/ui";
import {
  LeftProjectLine,
  LostLinkLine,
  StaleBoardLine,
  WithBoard,
  useBoardNotices,
  useBoardSync,
} from "./src/app/BoardStatus";
import { SelfUpdateBar } from "./src/app/SelfUpdateBar";
import { StartQuestion } from "./src/app/StartWait";
import { Guarded, MISSING } from "./src/app/Guarded";
import { AwarenessTopBanner, BOARD_FOLLOWS_MS, matterOf, mayHaveCard, NOTICE_TIME_MS, noticeWords } from "./src/app/NotificationCenter";
import {
  forgetPressedNotice,
  isAwarenessBarOnScreen,
  pressNotice,
  pushAwarenessEvent,
  useAwareness,
} from "./src/app/notifications-store";
import { useNightLook } from "./src/app/night-look";
import { MorningCard, NightReport } from "./src/app/NightReport";
import { NightButton, NightSheet } from "./src/app/NightSheet";
import { unlockCcAudioContext } from "./src/shared/sound-catalog";
import { heldKey, type HeldAction } from "./src/shared/held-action";
import { ownerQueue, type OwnerQueueItem } from "./src/shared/owner-queue";
import { arabic } from "./src/shared/arabic";

function isInspectorTarget(value: unknown): value is InspectorTarget {
  if (!value || typeof value !== "object") return false;
  const { taskId, seatId } = value as Record<string, unknown>;
  return typeof taskId === "string"
    ? seatId === null
    : taskId === null && typeof seatId === "string";
}

const INSPECTOR_TAB = {
  id: "agent-inspector",
  panelId: "executive-center",
  title: arabic`Details (التفاصيل)`,
  icon: "Search",
  layout: "flush" as const,
  experimental_target: { validate: isInspectorTarget },
  component: AgentInspectorFixedTab,
};

const GM_TAB = {
  id: "gm-chat",
  panelId: "executive-center",
  title: "GM Chat",
  icon: "MessageSquare",
  layout: "flush" as const,
  component: GmChatFixedTab,
};

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1-2 2-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21h-3v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1-2-2 .1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3v-3h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1 2-2 .1.1a1.6 1.6 0 0 0 1.8.3 1.6 1.6 0 0 0 1-1.5V3h3v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1 2 2-.1.1a1.6 1.6 0 0 0-.3 1.8 1.6 1.6 0 0 0 1.5 1H21v3h-.1a1.6 1.6 0 0 0-1.5 1Z" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-4-4" />
    </svg>
  );
}

/* ── Global Bridge (hydration + realtime) ─────────────────────────────────── */

function ExecutiveCenterBridge() {
  const { snapshot, locale } = useBoardUi();
  const navigate = useRoomNavigate();

  useNightLook();
  useBoardNotices(useBoardSync().load);

  // A task or a goal, from the owner or from a manager, makes a completed project active again.
  const completedProjectIds = useRef(new Set<string>());
  useEffect(() => {
    const wasCompleted = completedProjectIds.current;
    completedProjectIds.current = new Set(
      snapshot.projects.filter((p) => p.status === "completed").map((p) => p.projectId),
    );
    for (const project of snapshot.projects) {
      if (project.status !== "active" || !wasCompleted.has(project.projectId)) continue;
      const waitsForOwner = project.pausedByOwner && !isBudgetPause(project);
      toast.success(
        locale === "ar"
          ? arabic`كان «${project.name}» مكتملاً وعاد إلى العمل.${waitsForOwner ? arabic` يبقى متوقفاً مؤقتاً حتى تستأنفه.` : ""}`
          : `"${project.name}" was completed and is active again.${waitsForOwner ? " It stays paused until you resume it." : ""}`,
      );
    }
  }, [snapshot.projects, locale]);

  useEffect(() => {
    const onGesture = () => unlockCcAudioContext();
    window.addEventListener("pointerdown", onGesture, { once: true, passive: true });
    window.addEventListener("keydown", onGesture, { once: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", onGesture);
      window.removeEventListener("keydown", onGesture);
    };
  }, []);

  useRealtime("owner-attention", (payload) => {
    if (!payload || typeof payload !== "object") return;
    const p = payload as {
      kind?: string;
      projectId?: string | null;
      projectName?: string | null;
      taskId?: string | null;
      title?: string;
      reason?: string;
      createdAt?: number;
      opens?: string;
      key?: string | null;
    };
    const { item: notice } = pushAwarenessEvent(p);
    if (!notice || notice.kind === "team") return;
    /** He is in another part of Cloudroom: the notice comes there, and leads to the board. */
    const tell = () => {
      if (isAwarenessBarOnScreen()) return;
      const { snapshot: board, locale: language } = getUiState();
      const { title, note } = noticeWords(notice, matterOf(notice, ownerQueue(board)), board, language === "ar");
      const show = notice.kind === "milestone" ? toast.success : notice.kind === "harness" ? toast.info : toast.warning;
      show(title, {
        description: note || undefined,
        duration: NOTICE_TIME_MS,
        action: {
          label: language === "ar" ? arabic`افتحه` : "Open it",
          onClick: () => {
            pressNotice(notice);
            navigate.toPluginPanel("executive-center");
          },
        },
      });
    };
    if (mayHaveCard(notice)) setTimeout(tell, BOARD_FOLLOWS_MS);
    else tell();
  });

  return (
    <>
      <SelfUpdateBar />
      <StartQuestion />
    </>
  );
}

/* ── Fixed Tab 1: Executive GM (Golden) & Per-Project GM Chat ─────────────── */

export function GmChatFixedTab() {
  return (
    <Guarded says={MISSING.part} frame="cc-fixed-flush">
      <WithBoard place="chat">
        <GmChat />
      </WithBoard>
    </Guarded>
  );
}

function GmChat() {
  const openInspector = useOpenInspector();
  return <ChatRoom onOpenTask={(taskId) => void openInspector({ taskId, seatId: null })} />;
}

/* ── Fixed Tab 2: the details of a piece of work ───────────────────────────── */

function AgentInspectorFixedTab() {
  return (
    <Guarded says={MISSING.part} frame="cc-fixed-flush">
      <WithBoard place="details">
        <AgentInspector />
      </WithBoard>
    </Guarded>
  );
}

/** Opens the details beside the page. False when the app has no place for them here. */
function useOpenInspector(): (target: InspectorTarget) => boolean {
  const appPanel = useRoomAppPanelSafe();
  return (target) => {
    setInspectedTarget(target);
    return (
      appPanel?.openFixedTab({ surface: { kind: "current" }, tab: INSPECTOR_TAB, target }) ?? false
    );
  };
}

/** Leaves a chat to the panel beside the page, which starts it when there is none yet. False when there is no place. */
function useOpenChat(): (scope: string, seatId: string | null) => boolean {
  const appPanel = useRoomAppPanelSafe();
  return (scope, seatId) => {
    setGmChatScope(scope);
    setActiveChatSeatId(seatId);
    setGmAutoStartProjectId(scope);
    return appPanel?.openFixedTab({ surface: { kind: "current" }, tab: GM_TAB }) ?? false;
  };
}

function AgentInspector() {
  const { inspectedTaskId } = useBoardUi();
  const targetState = experimental_useFixedTabTarget(INSPECTOR_TAB);
  const navigate = useRoomNavigate();
  const openChat = useOpenChat();
  return (
    <div className="cc-inspector-frame">
      <StaleBoardLine />
      <TaskSheet
        taskId={targetState ? targetState.target?.taskId ?? null : inspectedTaskId}
        onLeave={() => navigate.toPluginPanel("executive-center")}
        onOpenChat={openChat}
      />
    </div>
  );
}

/* ── Thread Header Badge ──────────────────────────────────────────────────── */

function ThreadHeaderBadge() {
  const { snapshot, hydrated, locale } = useBoardUi();
  const navigate = useRoomNavigate();
  const { threadId } = useRoomContext();
  const [open, setOpen] = useState(false);
  const ar = locale === "ar";

  const queue = useMemo(() => ownerQueue(snapshot), [snapshot]);
  const { waiting } = queue;
  const isAtWork = useAtWork();
  const said = `${waitingText(waiting.length, ar)}.`;
  const task = threadId ? snapshot.tasks.find((t) => t.activeThreadId === threadId) : undefined;
  const project = task && snapshot.projects.find((p) => p.projectId === task.projectId);

  if (!hydrated) return null;
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={waiting.length > 0 ? "cc-badge-trigger cc-badge-alert" : "cc-badge-trigger"}
          aria-label={`Executive Center: ${said}`}
        >
          {waiting.length > 0 ? (ar ? arabic`ينتظرك: ${waiting.length}` : `For you: ${waiting.length}`) : "Executive Center"}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="cc-popover"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          dir={ar ? "rtl" : "ltr"}
        >
          <span className="cc-popover-title">{said}</span>
          {task && project ? (
            <span>
              {ar ? arabic`هنا: ` : "Here: "}
              <OwnDir>{taskName(task)}</OwnDir>
              {` (${workState(task, snapshot, project, restsForHim(snapshot, queue), ar, isAtWork(project.gmThreadId)).text})`}
            </span>
          ) : null}
          <button
            type="button"
            className="cc-answer-btn cc-answer-main"
            onClick={() => {
              setOpen(false);
              navigate.toPluginPanel("executive-center");
            }}
          >
            {ar ? arabic`افتح اللوحة` : "Open the board"}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ── Main App-Like Executive Board ────────────────────────────────────────── */

function ExecutiveCenterPanel({ subPath }: { subPath: string }) {
  return (
    <KeepFocus>
      <Guarded says={MISSING.page} frame="cc-shell">
        <WithBoard place="page">
          <ExecutiveCenterBoard subPath={subPath} />
        </WithBoard>
      </Guarded>
    </KeepFocus>
  );
}

const SEES_ALL = { ar: arabic`تظهر الآن كل المشاريع.`, en: "You now see all projects." };

function ExecutiveCenterBoard({ subPath }: { subPath: string }) {
  const {
    snapshot,
    locale,
    selectedProjectId,
    activeTab,
    leftProject,
  } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const openInspector = useOpenInspector();
  const openChat = useOpenChat();
  const sidebar = experimental_useSidebarThreads();
  const ar = locale === "ar";
  const act = boardAction(ar);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [resultsOpen, setResultsOpen] = useState(false);
  /** The setting he asked for. Each time counts, also for the same one. */
  const [settingsAt, setSettingsAt] = useState<{ asked: number; at?: SettingsPlace; comesBack?: boolean }>({ asked: 0 });
  /** The word that the list of his models opens with. Null while it is closed. */
  const [modelList, setModelList] = useState<string | null>(null);
  /** The matter that a notice led to: its card is shown first. */
  const [askedCard, setAskedCard] = useState<string | null>(null);
  /** A link led to a project he cannot see. */
  const [lostLink, setLostLink] = useState<{ project: ProjectProfile | null } | null>(null);
  // Used once, so the next notice about the same card works too, and a later visit does not jump to it.
  useEffect(() => setAskedCard(null), [askedCard]);
  const [projectSettingsOf, setProjectSettingsOf] = useState<string | null>(null);
  const [chatOverPage, setChatOverPage] = useState(false);
  /** The work whose details lie over the page, because there is no room beside it. */
  const [workOverPage, setWorkOverPage] = useState<string | null>(null);
  const keyboardRoom = useKeyboardRoom();
  const [night, setNight] = useState<"sheet" | "report" | null>(null);
  const [projectModal, setProjectModal] = useState<{
    mode: ProjectManagerModalMode;
    project: ProjectProfile | null;
  } | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [mergeModal, setMergeModal] = useState<{
    sourceProjectId: string | null;
  } | null>(null);
  const [optimisticPinOrder, setOptimisticPinOrder] = useState<string[] | null>(null);
  const pinOrderReqIdRef = useRef(0);
  const pinOrderInFlightRef = useRef(false);
  const pendingPinOrderRef = useRef<string[] | null>(null);

  const selectedProject = selectedProjectId
    ? snapshot.projects.find((p) => p.projectId === selectedProjectId) ?? null
    : null;

  // The page of a project that is gone closes. The first page shows the ones that are left.
  useEffect(() => {
    if (activeTab === "plan" && !selectedProjectId && leftProject) setActiveTab("focus");
  }, [activeTab, selectedProjectId, leftProject]);

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onGlobalKey);
    return () => window.removeEventListener("keydown", onGlobalKey);
  }, []);

  const [clock, moveClock] = useReducer((n: number) => n + 1, 0);
  const queue = useMemo(
    () => ownerQueue(snapshot),
    [
      snapshot.projects,
      snapshot.tasks,
      snapshot.subtasks,
      snapshot.evidence,
      snapshot.decisions,
      snapshot.escalations,
      snapshot.pendingInteractions,
      snapshot.takeoverSessions,
      snapshot.heldActions,
      snapshot.postponed,
      snapshot.signIns,
      clock,
    ],
  );
  // What he put off comes back at its time, also when nothing else happens on the board. Its notice comes then too.
  const backAt = Math.min(...queue.later.map((item) => item.until ?? Infinity));
  useEffect(() => {
    const timer = setTimeout(moveClock, Math.max(0, Math.min(60_000, backAt - Date.now())));
    return () => clearTimeout(timer);
  }, [backAt, clock]);

  const visibleProjects = useMemo(
    () => snapshot.projects.filter((p) => !p.hidden),
    [snapshot.projects],
  );

  const runningProjectIds = useMemo(() => busyProjects(snapshot, queue, sidebar.threads ?? []), [snapshot.tasks, queue, sidebar.threads]);

  const sortedVisibleProjects = useMemo(() => {
    const base = inHisOrder(visibleProjects, snapshot.tasks);
    if (!optimisticPinOrder || optimisticPinOrder.length === 0) return base;
    const rank = new Map(optimisticPinOrder.map((id, idx) => [id, idx]));
    const pinned = base
      .filter((p) => p.pinned)
      .sort((a, b) => (rank.get(a.projectId) ?? 9999) - (rank.get(b.projectId) ?? 9999));
    const unpinned = base.filter((p) => !p.pinned);
    return [...pinned, ...unpinned];
  }, [visibleProjects, snapshot.tasks, optimisticPinOrder]);

  const pinnedProjects = useMemo(
    () => sortedVisibleProjects.filter((p) => p.pinned),
    [sortedVisibleProjects],
  );

  const handleToggleProjectPin = async (projectId: string, pinned: boolean) => {
    await act(() => rpc.call("updateProjectPinOrder", { projectId, pinned }), {
      failed: ORDER_NOT_SAVED,
      done: pinned
        ? ar
          ? arabic`ثُبّت المشروع في الأعلى. رتّبه بالسحب أو من قائمة خياراته.`
          : "Project pinned to the top. Drag it or use its menu to reorder."
        : ar
          ? arabic`تم إلغاء تثبيت المشروع`
          : "Project unpinned",
    });
  };

  const handleReorderPinned = async (orderedPinnedIds: string[]) => {
    const reqId = ++pinOrderReqIdRef.current;
    setOptimisticPinOrder(orderedPinnedIds);
    pendingPinOrderRef.current = orderedPinnedIds;
    if (pinOrderInFlightRef.current) return;
    pinOrderInFlightRef.current = true;
    try {
      while (pendingPinOrderRef.current) {
        const nextOrder = pendingPinOrderRef.current;
        pendingPinOrderRef.current = null;
        const currentReq = pinOrderReqIdRef.current;
        const res = await rpc.call("updateProjectPinOrder", { orderedPinnedIds: nextOrder });
        if (currentReq === pinOrderReqIdRef.current && !pendingPinOrderRef.current) {
          applySnapshot(res.snapshot);
        }
      }
    } catch (err) {
      toast.error(ownerErrorText(err, ORDER_NOT_SAVED, ar));
    } finally {
      pinOrderInFlightRef.current = false;
      if (reqId === pinOrderReqIdRef.current || !pendingPinOrderRef.current) {
        setOptimisticPinOrder(null);
      }
    }
  };

  /** Moves a pinned project past its neighbor in `shown`: the list that the owner is looking at. */
  const handleMovePinned = (
    projectId: string,
    delta: -1 | 1,
    shown: readonly ProjectProfile[] = pinnedProjects,
  ) => {
    const shownIdx = shown.findIndex((p) => p.projectId === projectId);
    const neighborId = shownIdx === -1 ? undefined : shown[shownIdx + delta]?.projectId;
    if (!neighborId) return;
    const allPinnedIds = pinnedProjects.map((p) => p.projectId);
    if (!allPinnedIds.includes(projectId) || !allPinnedIds.includes(neighborId)) return;
    const nextIds = allPinnedIds.filter((id) => id !== projectId);
    const neighborIdx = nextIds.indexOf(neighborId);
    if (neighborIdx === -1) return;
    nextIds.splice(delta === 1 ? neighborIdx + 1 : neighborIdx, 0, projectId);
    void handleReorderPinned(nextIds);
  };

  const handleShowProjectAgain = async (projectId: string, name: string) => {
    const res = await act(
      () => rpc.call("manageCloudroomProject", { projectId, hidden: false }),
      {
        failed: { ar: arabic`تعذّرت استعادة المشروع`, en: "Could not restore project" },
        done: ({ snapshot: board }) =>
          (ar ? arabic`عاد «${name}» إلى القائمة.` : `"${name}" is shown again.`) +
          (board.projects.find((p) => p.projectId === projectId)?.pausedByOwner
            ? ar
              ? arabic` عمله ما زال متوقفاً حتى تستأنفه.`
              : " Its work is still paused until you resume it."
            : ""),
      },
    );
    return res !== null;
  };

  /** He hid or deleted a project: its own page closes with it. */
  const leaveProject = (projectId: string) => {
    if (selectedProjectId === projectId) focusProject(null, activeTab === "plan" ? "focus" : undefined);
  };

  const handleHideProject = async (project: ProjectProfile) => {
    const res = await act(
      () => rpc.call("manageCloudroomProject", { projectId: project.projectId, hidden: true }),
      {
        failed: { ar: arabic`تعذّر إخفاء المشروع`, en: "Could not hide project" },
        done: ({ stoppedAgents }) => describeHiddenProject(project.name, stoppedAgents ?? 0, ar),
      },
    );
    if (res) leaveProject(project.projectId);
  };

  /** Opens a chat beside the page, or over it where Cloudroom has no place beside it. */
  const openGmTab = (scope: string | null, seatId: string | null = null) =>
    setChatOverPage(!openChat(scope ?? "executive", seatId));

  /** Opens the details of a piece of work beside the page, or over it where there is no room: always on a phone, also held sideways. */
  const openWork = (taskId: string): boolean => {
    const isNarrow = window.matchMedia?.("(max-width: 767px), (max-height: 479px)").matches ?? false;
    setWorkOverPage(!isNarrow && openInspector({ taskId, seatId: null }) ? null : taskId);
    return true;
  };

  const focusProject = (projectId: string | null, targetTab?: "focus" | "plan") => {
    setSelectedProjectId(projectId);
    setProjectSettingsOf(null);
    if (targetTab) setActiveTab(projectId ? "plan" : "focus");
    // Only the start value of the next window, so nothing here waits for it.
    void rpc.call("focusGmProject", { projectId }).catch(() => undefined);
  };

  const openSettings = (at?: SettingsPlace, comesBack = false) => {
    setSettingsAt(({ asked }) => ({ asked: asked + 1, at, comesBack }));
    setModelList(null);
    setActiveTab("settings");
  };
  const whenAskedForNew = () => {
    setNewProjectOpen(false);
    setProjectModal(null);
    openSettings("asked");
  };
  const openProjectSettings = (projectId: string) => {
    focusProject(projectId, "plan");
    setProjectSettingsOf(projectId);
  };

  const showCard = (key: string) => {
    focusProject(null, "focus");
    setAskedCard(key);
  };

  const { pressed } = useAwareness();
  useEffect(() => {
    if (!pressed) return;
    forgetPressedNotice();
    const matter = matterOf(pressed, ownerQueue(getUiState().snapshot));
    if (matter) showCard(matter.key);
    else if (pressed.opens === "morning_report") setNight("report");
    else if (pressed.opens === "home") focusProject(null, "focus");
    else if (pressed.taskId) openWork(pressed.taskId);
    else if (pressed.projectId) focusProject(pressed.projectId, "plan");
    else openSettings();
  }, [pressed]);

  /** He took back what he had pressed: it stands in front of him again. */
  const bringBack = (held: HeldAction) => {
    if (held.kind === "new_project") {
      bringBackNewProject(held);
      setNewProjectOpen(true);
      return;
    }
    const isAbout = (item: OwnerQueueItem) =>
      item.key === held.key ||
      (item.taskId !== null && heldKey.task(item.taskId) === held.key) ||
      (item.kind === "own_step" && item.steps.some((step) => heldKey.step(step.id) === held.key));
    const cardIn = (projectId: string | null) => {
      const { waiting, decided } = ownerQueue(getUiState().snapshot, projectId);
      return [...waiting, ...decided].find(isAbout);
    };
    // On the page of its project it comes back there.
    const here = openProject && cardIn(openProject.projectId);
    // Work he deleted on the page of its project has no card: it is back in its list, where he is.
    const card = here || cardIn(null);
    if (!card) return;
    if (!here) return showCard(card.key);
    setProjectSettingsOf(null);
    setAskedCard(card.key);
  };

  const handleSyncProjects = async () => {
    await act(() => rpc.call("syncCloudroomProjects", null), {
      failed: { ar: arabic`تعذّرت المزامنة`, en: "Sync failed" },
      done: ({ syncedCount }) =>
        ar ? arabic`تمت مزامنة ${syncedCount} مشروعاً` : `Synced ${syncedCount} projects`,
    });
  };

  const handleSetLocale = async (next: "ar" | "en") => {
    setLocalLocale(next);
    const saved = await act(() => rpc.call("setLocale", { locale: next }), { failed: NOT_SAVED });
    if (!saved) setLocalLocale(locale);
    return saved;
  };

  const openProject = activeTab === "plan" ? selectedProject : null;
  /** Without a project the first page takes the place of the page of one. */
  const page = activeTab === "plan" && !openProject ? "focus" : activeTab;
  const openProjectQueue = useMemo(
    () => ownerQueue(snapshot, openProject?.projectId ?? null),
    [queue, openProject?.projectId],
  );
  const inProjectSettings = openProject !== null && projectSettingsOf === openProject.projectId;
  const inModelList = page === "settings" && modelList !== null;
  const address =
    page === "focus"
      ? HOME
      : openProject
        ? `project/${openProject.projectId}${inProjectSettings ? "/settings" : ""}`
        : inModelList
          ? "settings/models"
          : page;
  const { place, from } = useSteps(address, subPath, (asked) => {
    const [kind, id, part] = asked.split("/");
    if (kind === "projects") setActiveTab(kind);
    else if (kind === "settings" && id) {
      setModelList("");
      setActiveTab(kind);
    } else if (kind === "settings") openSettings(inModelList ? "list" : fromSettings ? "projects" : undefined, true);
    else {
      const linked = kind === "project" ? snapshot.projects.find((p) => p.projectId === id) ?? null : null;
      const project = linked && !linked.hidden ? linked.projectId : null;
      focusProject(project, "plan");
      setLostLink(kind === "project" && !project ? { project: linked } : null);
      if (part) setProjectSettingsOf(project);
    }
  });
  /** On a low screen the whole board scrolls. A new page begins at its top; one he comes back to goes to its place after this. */
  const topbar = useRef<HTMLElement>(null);
  useLayoutEffect(() => void (topbar.current!.parentElement!.scrollTop = 0), [address]);
  useEffect(() => {
    if (page !== "focus") setLostLink(null);
  }, [page]);
  const fromAll = from === "projects";
  /** He opened the settings of this project from the page with all settings. */
  const fromSettings = inProjectSettings && from === "settings";
  const openProjectPlace = pinnedProjects.findIndex((p) => p.projectId === openProject?.projectId);
  const isAtWork = useAtWork();
  const managerAtWork = isAtWork(openProject?.gmThreadId);

  const waitingCount = queue.waiting.length;
  useEffect(() => {
    if (typeof document === "undefined") return;
    const prev = document.title;
    if (waitingCount > 0) {
      document.title = `(${waitingCount}) Executive Center`;
    }
    return () => {
      document.title = prev;
    };
  }, [waitingCount]);

  const [orderOnCard] = useOrderOnCard();
  const held = (
    <Guarded says={MISSING.part}>
      <HeldStrip acts={(snapshot.heldActions ?? []).filter((act) => act.key !== orderOnCard)} boardTime={snapshot.updatedAt} locale={locale} onTakenBack={bringBack} />
    </Guarded>
  );

  return (
    <div className="cc-shell" dir={ar ? "rtl" : "ltr"}>
      <header ref={topbar} className="cc-topbar">
        {page === "focus" ? (
          <span className="cc-topbar-name">
            <span className="cc-brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="9" />
                <polygon points="10,10 16,8 14,14 8,16" fill="currentColor" />
              </svg>
            </span>
            <bdi dir="ltr">Executive Center</bdi>
          </span>
        ) : (
          <>
            {/* One for each page: where it leaves with its page, the keyboard goes on at the title. */}
            <button
              key={`${page} ${inProjectSettings}`}
              type="button"
              className="cc-round-btn"
              aria-label={
                inModelList || fromSettings
                  ? ar ? arabic`رجوع إلى الإعدادات` : "Back to the settings"
                  : inProjectSettings
                    ? ar ? arabic`رجوع إلى ${openProject.name}` : `Back to ${openProject.name}`
                  : fromAll
                    ? ar ? arabic`رجوع إلى كل المشاريع` : "Back to all projects"
                    : ar ? arabic`رجوع إلى الرئيسية` : "Back to the home page"
              }
              onClick={() => {
                if (inModelList) return openSettings("list", true);
                if (fromSettings) {
                  focusProject(null);
                  return openSettings("projects", true);
                }
                if (inProjectSettings) return setProjectSettingsOf(null);
                focusProject(null, "focus");
                if (fromAll) setActiveTab("projects");
              }}
            >
              <Onward back />
            </button>
            <h1 className="cc-topbar-name">
              <bdi>
                {inModelList
                  ? ar ? arabic`قائمتك` : "Your list"
                  : page === "settings"
                  ? ar ? arabic`الإعدادات` : "Settings"
                  : openProject
                    ? inProjectSettings
                      ? ar ? arabic`إعدادات ${openProject.name}` : `Settings of ${openProject.name}`
                      : openProject.name
                    : ar ? arabic`كل المشاريع` : "All projects"}
              </bdi>
            </h1>
          </>
        )}
        <div className="cc-topbar-actions">
          {openProject && !inProjectSettings ? (
            <ProjectMenu
              project={openProject}
              place={openProjectPlace < 0 ? null : { at: openProjectPlace, of: pinnedProjects.length }}
              locale={locale}
              onPin={(pinned) => void handleToggleProjectPin(openProject.projectId, pinned)}
              onMove={(step) => handleMovePinned(openProject.projectId, step)}
              onEdit={() => setProjectModal({ mode: "edit", project: openProject })}
              onSettings={() => setProjectSettingsOf(openProject.projectId)}
              onMerge={() => setMergeModal({ sourceProjectId: openProject.projectId })}
              onHide={() => void handleHideProject(openProject)}
              onDelete={() => setProjectModal({ mode: "delete", project: openProject })}
            />
          ) : null}
          {page === "focus" ? (
            <NightButton mission={snapshot.overnightMission} locale={locale} onOpen={() => setNight("sheet")} />
          ) : null}
          {page === "focus" || (page === "settings" && !inModelList) || (page === "projects" && sortedVisibleProjects.length < SEARCH_FROM) ? (
            <button type="button" className="cc-round-btn" aria-label={ar ? arabic`بحث سريع` : "Quick search"} onClick={() => setPaletteOpen(true)}>
              <SearchIcon />
            </button>
          ) : null}
          {page === "settings" || openProject ? null : (
            <button
              type="button"
              className="cc-round-btn"
              aria-label={ar ? arabic`الإعدادات` : "Settings"}
              onClick={() => openSettings()}
            >
              <GearIcon />
            </button>
          )}
        </div>
      </header>

      <Guarded says={MISSING.part}>
        <AwarenessTopBanner snapshot={snapshot} queue={queue} atHome={page === "focus"} locale={locale} />
      </Guarded>

      <StaleBoardLine />
      <LeftProjectLine
        nowOpen={
          selectedProject && (page === "plan" || page === "settings")
            ? ar
              ? arabic`يظهر الآن مشروع «${selectedProject.name}».`
              : `You now see “${selectedProject.name}”.`
            : SEES_ALL[locale]
        }
      />
      {lostLink ? (
        <LostLinkLine
          project={lostLink.project}
          nowOpen={SEES_ALL[locale]}
          onShowAgain={() => {
            const { projectId, name } = lostLink.project!;
            void handleShowProjectAgain(projectId, name).then((back) => {
              if (back) focusProject(projectId, "plan");
            });
          }}
          onDismiss={() => setLostLink(null)}
        />
      ) : null}

      <Guarded says={MISSING.page} shows={`${page} ${selectedProjectId} ${inModelList}`}>
      {page === "focus" ? (
        <HomePage
          snapshot={snapshot}
          queue={queue}
          askedCard={askedCard}
          place={place}
          projects={sortedVisibleProjects}
          busyProjectIds={runningProjectIds}
          locale={locale}
          onOpenTask={openWork}
          onOpenResults={() => setResultsOpen(true)}
          onOpenProject={(projectId) => focusProject(projectId, "plan")}
          onReorderPinned={(projectIds) => void handleReorderPinned(projectIds)}
          onOpenOtherProjects={() => setActiveTab("projects")}
          onNewProject={() => setNewProjectOpen(true)}
          onOpenChat={() => openGmTab("executive")}
          onOpenOrder={(scope) => openGmTab(scope)}
          onWhenAsked={() => openSettings("asked")}
          onOpenReport={() => setNight("report")}
          held={held}
          night={
            <Guarded says={MISSING.part}>
              <MorningCard snapshot={snapshot} locale={locale} onOpenReport={() => setNight("report")} onOpenTask={openWork} />
            </Guarded>
          }
        />
      ) : openProject ? (
        inProjectSettings ? (
          <ProjectSettings key={openProject.projectId} snapshot={snapshot} project={openProject} locale={locale} />
        ) : (
          <ProjectPage
            key={openProject.projectId}
            snapshot={snapshot}
            project={openProject}
            queue={openProjectQueue}
            askedCard={askedCard}
            place={place}
            atWork={runningProjectIds.has(openProject.projectId)}
            managerAtWork={managerAtWork}
            locale={locale}
            onOpenTask={openWork}
            onOpenChat={(seatId) => openGmTab(openProject.projectId, seatId)}
            onOpenOrder={(scope) => openGmTab(scope)}
            onWhenAsked={() => openSettings("asked")}
            held={held}
          />
        )
      ) : page === "projects" ? (
        <AllProjects
          place={place}
          snapshot={snapshot}
          queue={queue}
          projects={sortedVisibleProjects}
          busyProjectIds={runningProjectIds}
          locale={locale}
          onOpen={(projectId) => focusProject(projectId, "plan")}
          onShowCard={showCard}
          onReorderPinned={(projectIds) => void handleReorderPinned(projectIds)}
          onNewProject={() => setNewProjectOpen(true)}
          onSearchAll={() => setPaletteOpen(true)}
          onShowAgain={handleShowProjectAgain}
          onDeleteRest={(project) => setProjectModal({ mode: "delete", project })}
        />
      ) : (
        inModelList ? (
          <ModelListPage key="list" locale={locale} search={modelList} />
        ) : (
          <SettingsPage
            key={settingsAt.asked}
            projects={sortedVisibleProjects}
            locale={locale}
            place={place}
            at={settingsAt.at}
            comesBack={settingsAt.comesBack}
            onOpenModelList={setModelList}
            onOpenProjectSettings={openProjectSettings}
            onChangeLocale={handleSetLocale}
            onReadProjects={() => void handleSyncProjects()}
          />
        )
      )}
      </Guarded>
      {page === "focus" || (openProject && !inProjectSettings) ? null : (
        <div className="cc-foot">
          {held}
          <SavedStrip locale={locale} />
        </div>
      )}

      <Guarded
        says={MISSING.window}
        shows={[newProjectOpen && "new", projectModal?.mode, mergeModal && "merge", night, paletteOpen && "search", chatOverPage && "chat", workOverPage].filter(Boolean).join()}
        onClose={() => {
          setNewProjectOpen(false);
          setProjectModal(null);
          setMergeModal(null);
          setNight(null);
          setPaletteOpen(false);
          setResultsOpen(false);
          setChatOverPage(false);
          setWorkOverPage(null);
        }}
      >
      <ModalPortal open={chatOverPage} onClose={() => setChatOverPage(false)}>
        <div className="cc-modal-backdrop">
          <div className="cc-chat-window" role="dialog" aria-modal="true" aria-label={ar ? arabic`المحادثة` : "Chat"}>
            <ChatRoom onOpenTask={openWork} onClose={() => setChatOverPage(false)} />
          </div>
        </div>
      </ModalPortal>
      <ModalPortal open={workOverPage !== null} onClose={() => setWorkOverPage(null)}>
        <div className="cc-modal-backdrop" style={keyboardRoom}>
          <div className="cc-chat-window" role="dialog" aria-modal="true" aria-label={ar ? arabic`تفاصيل العمل` : "The details of this work"}>
            <TaskSheet
              taskId={workOverPage}
              onClose={() => setWorkOverPage(null)}
              onLeave={() => setWorkOverPage(null)}
              onOpenChat={(projectId, seatId) => {
                setWorkOverPage(null);
                openGmTab(projectId, seatId);
              }}
            />
          </div>
        </div>
      </ModalPortal>
      <NightSheet
        open={night === "sheet"}
        onClose={() => setNight(null)}
        snapshot={snapshot}
        busyProjectIds={runningProjectIds}
        locale={locale}
        onOpenTask={openWork}
        onOpenModels={() => {
          setNight(null);
          openSettings("order");
        }}
        onOpenReport={() => setNight("report")}
      />
      <NightReport
        open={night === "report"}
        onClose={() => setNight(null)}
        snapshot={snapshot}
        queue={queue}
        locale={locale}
        onOpenTask={openWork}
        onShowCard={showCard}
      />
      <AllResults open={resultsOpen} onClose={() => setResultsOpen(false)} snapshot={snapshot} locale={locale} onOpenTask={openWork} />
      <CommandPalette
        open={paletteOpen}
        startWith={page === "projects" ? place.query : ""}
        isAtWork={isAtWork}
        onClose={() => setPaletteOpen(false)}
        snapshot={snapshot}
        visibleProjects={visibleProjects}
        locale={locale}
        onShowCard={showCard}
        onOpenProject={(projectId) => focusProject(projectId, "plan")}
        onOpenProjectSettings={openProjectSettings}
        onDeleteProject={(project) => setProjectModal({ mode: "delete", project })}
        onOpenTask={openWork}
        onOpenAllProjects={() => setActiveTab("projects")}
        onOpenResults={() => setResultsOpen(true)}
        onOpenChat={openGmTab}
        onOpenSettings={openSettings}
        onOpenNight={() => setNight("sheet")}
        onStop={(projectId) => {
          focusProject(projectId, "plan");
          setAskedCard(ASKS_STOP);
        }}
        onNewProject={() => setNewProjectOpen(true)}
        onOpenGithubImport={() => setProjectModal({ mode: "import_github", project: null })}
        onToggleLocale={() => void handleSetLocale(ar ? "en" : "ar")}
      />
      <StartQuestion />

      <NewProject
        open={newProjectOpen}
        onClose={() => setNewProjectOpen(false)}
        onFromAccount={() => setProjectModal({ mode: "import_github", project: null })}
        onWhenAsked={whenAskedForNew}
        onOpenProject={(project) => {
          setNewProjectOpen(false);
          if (project.hidden) void handleShowProjectAgain(project.projectId, project.name);
          else focusProject(project.projectId, "plan");
        }}
        projects={snapshot.projects}
        acts={snapshot.heldActions}
        locale={locale}
      />
      {projectModal ? (
        <ProjectManagerModal
          mode={projectModal.mode}
          project={projectModal.project}
          projects={snapshot.projects}
          locale={locale}
          onClose={() => setProjectModal(null)}
          onAdded={() => {
            setProjectModal(null);
            setNewProjectOpen(false);
          }}
          onPasteLink={() => {
            setProjectModal(null);
            setNewProjectOpen(true);
          }}
          onWhenAsked={whenAskedForNew}
          onGone={leaveProject}
        />
      ) : null}
      {mergeModal ? (
        <ProjectMergeModal
          projects={visibleProjects}
          initialSourceProjectId={mergeModal.sourceProjectId}
          locale={locale}
          onClose={() => setMergeModal(null)}
          onMerged={(targetProjectId) => {
            void focusProject(targetProjectId, "focus");
          }}
        />
      ) : null}
      </Guarded>
    </div>
  );
}

function useRoomAppPanelSafe() {
  try {
    return experimental_useAppPanel();
  } catch {
    return null;
  }
}

/* ── Plugin entry ──────────────────────────────────────────────────────────── */

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "executive-center-bridge",
    component: ExecutiveCenterBridge,
  });

  app.slots.navPanel({
    id: "executive-center",
    title: "Executive Center",
    icon: "Compass",
    path: "executive-center",
    component: ExecutiveCenterPanel,
    fixedTabs: [GM_TAB, INSPECTOR_TAB],
  });

  app.slots.experimental_threadHeaderAction({
    id: "cc-header-badge",
    title: "Executive Center",
    component: ThreadHeaderBadge,
  });
});
