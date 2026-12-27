import "./app.css";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  UrlLink,
  definePluginApp,
  experimental_useAppPanel,
  experimental_useFixedTabTarget,
  experimental_useSidebarThreads,
  useRealtime,
  useRoomContext,
  useRoomNavigate,
  useRpc,
} from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  AUTONOMY_MODES,
  OWNER_LABELS_AR,
  OWNER_LABELS_EN,
  STAGE_LABELS_AR,
  STAGE_LABELS_EN,
  SUBTASK_STATUS_LABELS_AR,
  SUBTASK_STATUS_LABELS_EN,
  TASK_STAGES,
  auditSnapshotHumanItems,
  classifyBlockedTaskHandling,
  computeMilestoneProgress,
  computeProjectProgress,
  computeTaskProgress,
  evaluateHumanOnlyClaim,
  formatCompactRelativeActivity,
  humanizeTechnicalText,
  nextSubtaskStatus,
  resolveTextDir,
  sortProjectsByPinAndActivity,
  type AgentSeat,
  type AutonomyMode,
  type IntakeStatus,
  type OwnerKind,
  type ProjectProfile,
  type SubtaskItem,
  type TaskItem,
  type TaskStage,
  type ThreadRuntimeHint,
} from "./src/shared/ui-model";
import {
  applySnapshot,
  fetchBoardSnapshotDeduped,
  setActiveChatSeatId,
  setActiveTab,
  setGmAutoStartProjectId,
  setGmChatScope,
  setInspectedTarget,
  setLocalLocale,
  setPlanView,
  setSelectedProjectId,
  useBoardUi,
  type BoardTabId,
} from "./src/app/store";
import { AgentChatTabs, TeamChatterStrip } from "./src/app/AgentChatTabs";
import { CommandPalette } from "./src/app/CommandPalette";
import { ModalPortal } from "./src/app/ModalPortal";
import { VelocityPulseStrip } from "./src/app/VelocityPulseStrip";
import { ExecutiveLiveFollowUps } from "./src/app/ExecutiveLiveFollowUps";
import { buildExecutivePortfolioSummary } from "./src/shared/executive-followups";
import { TeamStudio } from "./src/app/TeamStudio";
import { ReviewDrawer } from "./src/app/ReviewDrawer";
import { RosterAndDecisions } from "./src/app/RosterAndDecisions";
import { ProjectAgentModelsPanel } from "./src/app/ProjectAgentModelsPanel";
import { ProjectReferencesPanel } from "./src/app/ProjectReferencesPanel";
import { ProjectMemoryPanel } from "./src/app/ProjectMemoryPanel";
import { CapabilitiesHub } from "./src/app/CapabilitiesHub";
import { SettingsStudio } from "./src/app/SettingsStudio";
import { TaskDagView } from "./src/app/TaskDagView";
import { InteractiveThreadChat, copyTextToClipboard } from "./src/app/InteractiveThreadChat";
import {
  ProjectManagerModal,
  type ProjectManagerModalMode,
} from "./src/app/ProjectManagerModal";
import { ProjectMergeModal } from "./src/app/ProjectMergeModal";
import { ClarificationCards } from "./src/app/ClarificationCards";
import { DeskMonitor } from "./src/app/DeskMonitor";
import { SelfUpdateBar } from "./src/app/SelfUpdateBar";
import { ProjectAvatar, ProjectBadge } from "./src/app/ProjectAvatar";
import {
  AwarenessBellPopover,
  AwarenessTopBanner,
} from "./src/app/NotificationCenter";
import {
  pushAwarenessEvent,
  type AwarenessNotificationItem,
} from "./src/app/notifications-store";
import { NeedsYouCard } from "./src/app/NeedsYouCard";
import { SmartHarnessRadarPill } from "./src/app/SmartHarnessRadarPill";
import { OvernightHeaderControl } from "./src/app/OvernightBanner";
import { unlockCcAudioContext } from "./src/shared/sound-catalog";
import { projectAccentHex } from "./src/shared/project-identity";

type InspectorTarget = {
  taskId?: string | null;
  seatId?: string | null;
};

function isInspectorTarget(value: unknown): value is InspectorTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const okTask =
    v.taskId === undefined || v.taskId === null || typeof v.taskId === "string";
  const okSeat =
    v.seatId === undefined || v.seatId === null || typeof v.seatId === "string";
  return okTask && okSeat;
}

const INSPECTOR_TAB = {
  id: "agent-inspector",
  panelId: "command-center",
  title: "Agent Inspector",
  icon: "Search",
  layout: "flush" as const,
  experimental_target: { validate: isInspectorTarget },
  component: AgentInspectorFixedTab,
};

const GM_TAB = {
  id: "gm-chat",
  panelId: "command-center",
  title: "GM Chat",
  icon: "MessageSquare",
  layout: "flush" as const,
  component: GmChatFixedTab,
};

const INTAKE_LABELS_AR: Record<IntakeStatus, string> = {
  idle: "جاهز",
  studying: "يدرس المتطلبات",
  awaiting_answers: "بانتظار إجاباتك",
  running: "يعمل الآن",
  completed: "مكتمل",
};

const INTAKE_LABELS_EN: Record<IntakeStatus, string> = {
  idle: "Ready",
  studying: "Studying",
  awaiting_answers: "Needs answers",
  running: "Running",
  completed: "Completed",
};

/* ── Minimal crisp stroke icons (16px, zero external deps) ────────────────── */

function ExecutiveCrownIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 18h18l-1.5-11-5 4.5L12 5l-2.5 6.5-5-4.5L3 18Z" />
      <path d="M4 21h16" />
    </svg>
  );
}

function NavIcon({ kind }: { kind: BoardTabId }) {
  const props = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (kind === "focus") {
    return (
      <svg {...props}>
        <rect x="2" y="3" width="20" height="14" rx="2" />
        <path d="M8 21h8" />
        <path d="M12 17v4" />
        <path d="M6 10h3l2-3 2 6 2-3h3" />
      </svg>
    );
  }
  if (kind === "projects") {
    return (
      <svg {...props}>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    );
  }
  if (kind === "plan") {
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="4.5" />
        <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1-2 2-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21h-3v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1-2-2 .1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3v-3h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1 2-2 .1.1a1.6 1.6 0 0 0 1.8.3 1.6 1.6 0 0 0 1-1.5V3h3v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1 2 2-.1.1a1.6 1.6 0 0 0-.3 1.8 1.6 1.6 0 0 0 1.5 1H21v3h-.1a1.6 1.6 0 0 0-1.5 1Z" />
    </svg>
  );
}

function ProgressRing({
  verifiedPct,
  activePct,
}: {
  verifiedPct: number;
  activePct: number;
}) {
  const r = 24;
  const c = 2 * Math.PI * r;
  const activeOff = c * (1 - Math.max(0, Math.min(100, activePct)) / 100);
  const verifiedOff = c * (1 - Math.max(0, Math.min(100, verifiedPct)) / 100);
  return (
    <div className="cc-ring-wrap" aria-label={`${verifiedPct}% verified, ${activePct}% active`}>
      <svg width="64" height="64" viewBox="0 0 64 64">
        <circle cx="32" cy="32" r={r} className="cc-ring-track" />
        <circle
          cx="32"
          cy="32"
          r={r}
          className="cc-ring-active"
          strokeDasharray={c}
          strokeDashoffset={activeOff}
        />
        <circle
          cx="32"
          cy="32"
          r={r}
          className="cc-ring-verified"
          strokeDasharray={c}
          strokeDashoffset={verifiedOff}
        />
      </svg>
      <span className="cc-ring-text">{verifiedPct}%</span>
    </div>
  );
}

/* ── Global Bridge (hydration + realtime) ─────────────────────────────────── */

let overnightBodyDatasetCount = 0;

function useSyncOvernightBodyDataset(active: boolean) {
  useEffect(() => {
    if (typeof document === "undefined" || !active) return;
    overnightBodyDatasetCount += 1;
    document.body.dataset.ccOvernight = "true";
    return () => {
      overnightBodyDatasetCount = Math.max(0, overnightBodyDatasetCount - 1);
      if (overnightBodyDatasetCount === 0) {
        delete document.body.dataset.ccOvernight;
      }
    };
  }, [active]);
}

function CommandCenterBridge() {
  const { snapshot } = useBoardUi();
  const isOvernightActive = Boolean(snapshot.overnightMission?.active);
  const rpc = useRpc<typeof rpcContract>();

  useSyncOvernightBodyDataset(isOvernightActive);

  useEffect(() => {
    let cancelled = false;
    fetchBoardSnapshotDeduped(() => rpc.call("getBoardSnapshot", null), "hydrate")
      .then((snap) => {
        if (!cancelled) applySnapshot(snap, { source: "hydrate" });
      })
      .catch(() => {
        // Panel retries cleanly on mount.
      });
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  useRealtime("state-changed", (payload) => {
    if (payload && typeof payload === "object" && "schemaVersion" in payload) {
      applySnapshot(payload as Parameters<typeof applySnapshot>[0], { source: "realtime" });
    }
  });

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
    };
    const res = pushAwarenessEvent(p);
    if (!res.added || !res.item) return;
    const text = res.item.reason
      ? `${res.item.projectName}: ${res.item.title} — ${res.item.reason}`
      : `${res.item.projectName}: ${res.item.title}`;
    if (
      res.item.kind === "escalation" ||
      res.item.kind === "takeover" ||
      res.item.kind === "interaction"
    ) {
      toast.warning(text);
    } else if (res.item.kind === "milestone" || res.item.kind === "team") {
      toast.success(text);
    } else {
      toast.info(text);
    }
  });

  return <SelfUpdateBar />;
}

function useHydrateSnapshot() {
  const { hydrated } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  useEffect(() => {
    if (hydrated) return;
    let cancelled = false;
    fetchBoardSnapshotDeduped(() => rpc.call("getBoardSnapshot", null), "hydrate")
      .then((snap) => {
        if (!cancelled) applySnapshot(snap, { source: "hydrate" });
      })
      .catch(() => {
        // Keep default empty state if host offline.
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, rpc]);
}

/* ── Fixed Tab 1: Executive GM (Golden) & Per-Project GM Chat ─────────────── */

export function GmChatFixedTab() {
  useHydrateSnapshot();
  const {
    snapshot,
    locale,
    selectedProjectId,
    gmChatScope,
    activeChatSeatId,
    gmAutoStartProjectId,
  } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const sidebar = experimental_useSidebarThreads();
  const ar = locale === "ar";
  const [starting, setStarting] = useState(false);
  const [staffingBusy, setStaffingBusy] = useState(false);

  const projectActivityById = useMemo(() => {
    const act = new Map<string, number>();
    for (const t of sidebar.threads ?? []) {
      if (t.isArchived || !t.projectId) continue;
      const ts = Math.max(t.updatedAt || 0, t.latestAttentionAt || 0);
      if (ts > (act.get(t.projectId) ?? 0)) act.set(t.projectId, ts);
    }
    return act;
  }, [sidebar.threads]);
  const visibleProjects = useMemo(
    () =>
      sortProjectsByPinAndActivity(
        snapshot.projects.filter((p) => !p.hidden),
        projectActivityById,
      ),
    [snapshot.projects, projectActivityById],
  );
  const execPortfolioSummary = useMemo(
    () => buildExecutivePortfolioSummary(snapshot, projectActivityById),
    [snapshot, projectActivityById],
  );
  const quickProject =
    selectedProjectId && visibleProjects.some((p) => p.projectId === selectedProjectId)
      ? visibleProjects.find((p) => p.projectId === selectedProjectId) ?? null
      : null;
  const fallbackScope =
    selectedProjectId && visibleProjects.some((p) => p.projectId === selectedProjectId)
      ? selectedProjectId
      : "executive";
  const activeScope =
    gmChatScope === "executive"
      ? "executive"
      : gmChatScope && visibleProjects.some((p) => p.projectId === gmChatScope)
        ? gmChatScope
        : fallbackScope;
  const focusedProject =
    activeScope !== "executive"
      ? snapshot.projects.find((p) => p.projectId === activeScope) ?? null
      : null;

  const selectedSeat =
    activeChatSeatId && activeChatSeatId !== "executive" && activeChatSeatId !== "project_gm"
      ? snapshot.seats.find(
          (s) => s.id === activeChatSeatId && !s.archived && !s.isGm && s.lifecycleStatus !== "retired",
        ) ?? null
      : null;

  const effectiveView: "executive" | "project" | "seat" = selectedSeat
    ? "seat"
    : activeChatSeatId === "executive"
      ? "executive"
      : focusedProject
        ? "project"
        : "executive";
  const isExecutive = effectiveView === "executive";
  const isSeatView = effectiveView === "seat" && Boolean(selectedSeat);
  const activeTabValue = isSeatView
    ? selectedSeat!.id
    : isExecutive
      ? "executive"
      : "project_gm";

  const seatProjectScope = selectedSeat
    ? selectedSeat.scope === "project" && selectedSeat.projectId
      ? selectedSeat.projectId
      : focusedProject?.projectId ?? null
    : null;
  const seatThreadRec = selectedSeat
    ? (snapshot.seatThreads ?? []).find(
        (st) =>
          st.seatId === selectedSeat.id &&
          (st.projectId ?? null) === (seatProjectScope ?? null),
      ) ?? null
    : null;
  const seatActiveTask = selectedSeat
    ? snapshot.tasks.find(
        (t) =>
          t.assignedSeatId === selectedSeat.id &&
          (!focusedProject || t.projectId === focusedProject.projectId) &&
          t.stage === "doing",
      ) ?? null
    : null;

  const activeThreadId = isSeatView
    ? seatThreadRec?.threadId ?? null
    : effectiveView === "project"
      ? focusedProject?.gmThreadId ?? null
      : snapshot.gmThreadId;
  const projectAccent = focusedProject ? projectAccentHex(focusedProject.name) : undefined;
  const frameMessages = (snapshot.agentMessages ?? []).filter(
    (m) => !focusedProject || m.projectId === focusedProject.projectId,
  );

  const ensureSeatChat = async (seat: AgentSeat, forceRecreate = false) => {
    setStarting(true);
    try {
      const targetProj =
        seat.scope === "project" && seat.projectId
          ? seat.projectId
          : focusedProject?.projectId ?? null;
      const res = await rpc.call("ensureAgentSeatThread", {
        seatId: seat.id,
        projectId: targetProj,
        forceRecreate,
      });
      applySnapshot(res.snapshot);
      toast.success(
        res.created
          ? ar
            ? `تم تشغيل محادثة ${seat.name}`
            : `Opened chat for ${seat.name}`
          : ar
            ? `تم الاتصال بمحادثة ${seat.name}`
            : `Connected to ${seat.name}`,
      );
    } catch (err) {
      toast.error(
        `${ar ? "تعذّر فتح محادثة الوكيل" : "Could not open agent chat"}: ${String(err).slice(0, 100)}`,
      );
    } finally {
      setStarting(false);
    }
  };

  const startOrReconnectGm = async (forceRecreate = false) => {
    if (isSeatView && selectedSeat) {
      await ensureSeatChat(selectedSeat, forceRecreate);
      return;
    }
    setStarting(true);
    try {
      if (effectiveView === "project" && focusedProject) {
        const res = await rpc.call("ensureProjectGmThread", {
          projectId: focusedProject.projectId,
          forceRecreate,
        });
        applySnapshot(res.snapshot);
        toast.success(
          res.created
            ? ar
              ? `تم تشغيل GM الخاص بـ ${focusedProject.name}`
              : `Project GM ready for ${focusedProject.name}`
            : ar
              ? "تم الاتصال بـ GM المشروع"
              : "Connected to project GM",
        );
      } else {
        const res = await rpc.call("ensureGmThread", { forceRecreate });
        applySnapshot(res.snapshot);
        toast.success(
          res.created
            ? ar
              ? "تم إطلاق المدير العام الموحّد"
              : "Executive GM thread ready"
            : ar
              ? "تم الاتصال بالمدير العام الحالي"
              : "Connected to existing Executive GM",
        );
      }
    } catch (err) {
      toast.error(`${ar ? "تعذّر تشغيل المدير العام" : "Could not start GM"}: ${String(err).slice(0, 100)}`);
    } finally {
      setStarting(false);
    }
  };

  const handleStaffAndWakeTeam = async () => {
    if (!focusedProject) return;
    setStaffingBusy(true);
    try {
      const res = await rpc.call("triggerTeamStaffing", {
        projectId: focusedProject.projectId,
      });
      applySnapshot(res.snapshot);
      toast.success(
        ar
          ? `تم تنشيط الفريق: توظيف ${res.hiredSeatIds.length}، إيقاظ ${res.awakenedSeatIds.length}، تشغيل ${res.kickedTaskIds.length}`
          : `Team active: ${res.hiredSeatIds.length} hired, ${res.awakenedSeatIds.length} awakened, ${res.kickedTaskIds.length} kicked`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setStaffingBusy(false);
    }
  };

  useEffect(() => {
    if (
      !gmAutoStartProjectId ||
      !focusedProject ||
      focusedProject.projectId !== gmAutoStartProjectId ||
      starting
    ) {
      return;
    }
    setGmAutoStartProjectId(null);
    if (!focusedProject.gmThreadId) {
      void startOrReconnectGm(false);
    }
  }, [gmAutoStartProjectId, focusedProject?.projectId, focusedProject?.gmThreadId, starting]);

  const isOvernightActive = Boolean(snapshot.overnightMission?.active);

  return (
    <div
      className={
        (isExecutive
          ? "cc-fixed-flush cc-gm-exec-frame"
          : isSeatView
            ? "cc-fixed-flush cc-gm-proj-frame cc-seat-chat-frame"
            : "cc-fixed-flush cc-gm-proj-frame") +
        (isOvernightActive ? " cc-theme-overnight" : "")
      }
      data-overnight={isOvernightActive ? "true" : "false"}
      style={
        isSeatView && selectedSeat
          ? ({ "--cc-seat-accent": selectedSeat.color || "#4d88f7" } as React.CSSProperties)
          : !isExecutive && projectAccent
            ? ({ "--cc-proj-accent": projectAccent } as React.CSSProperties)
            : undefined
      }
      dir={ar ? "rtl" : "ltr"}
    >
      {isExecutive ? <span className="cc-gm-exec-sheen" aria-hidden="true" /> : null}
      {isExecutive ? (
        <div className="cc-fixed-bar cc-gm-exec-bar cc-gm-exec-boardroom-header">
          <div className="cc-gm-exec-identity">
            <span className="cc-agent-tab-icon cc-agent-icon-exec" aria-hidden="true">
              <ExecutiveCrownIcon />
            </span>
            <div className="cc-gm-exec-title-block">
              <strong className="cc-gm-exec-title">
                {ar ? "GM التنفيذي" : "Executive GM"}
              </strong>
              <div className="cc-exec-pulse-pills">
                <span className="cc-exec-pulse-pill cc-ltr-num">
                  {ar
                    ? `${execPortfolioSummary.totalProjects} مشروعاً`
                    : `${execPortfolioSummary.totalProjects} projects`}
                </span>
                <span className="cc-exec-pulse-pill is-active cc-ltr-num">
                  {ar
                    ? `${execPortfolioSummary.activeProjects.length} نشط`
                    : `${execPortfolioSummary.activeProjects.length} active`}
                </span>
                {execPortfolioSummary.noGoalProjects.length > 0 ? (
                  <span className="cc-exec-pulse-pill is-nogoal cc-ltr-num">
                    {ar
                      ? `${execPortfolioSummary.noGoalProjects.length} بلا هدف`
                      : `${execPortfolioSummary.noGoalProjects.length} no goal`}
                  </span>
                ) : null}
                {execPortfolioSummary.completedProjects.length > 0 ? (
                  <span className="cc-exec-pulse-pill is-done cc-ltr-num">
                    {ar
                      ? `${execPortfolioSummary.completedProjects.length} مكتمل`
                      : `${execPortfolioSummary.completedProjects.length} done`}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="cc-row-actions cc-agent-bar-actions">
            {quickProject ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-gm-exec-subtle"
                onClick={() => {
                  setGmAutoStartProjectId(null);
                  setActiveChatSeatId("project_gm");
                  setGmChatScope(quickProject.projectId);
                }}
              >
                {ar ? `← فريق ${quickProject.name}` : `← ${quickProject.name} team`}
              </button>
            ) : null}
            {snapshot.executiveOpsThreadId ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-gm-exec-subtle"
                onClick={() => navigate.toThread(snapshot.executiveOpsThreadId!, { split: true })}
              >
                {ar ? "سجل العمليات" : "Ops Log"}
              </button>
            ) : null}
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-gm-exec-subtle"
              disabled={starting}
              onClick={() => void startOrReconnectGm(false)}
            >
              {starting
                ? ar
                  ? "جاري التجهيز..."
                  : "Starting..."
                : activeThreadId
                  ? ar
                    ? "تحقق من الجلسة"
                    : "Reconnect"
                  : ar
                    ? "بدء GM التنفيذي"
                    : "Start Executive GM"}
            </button>
            {activeThreadId ? (
              <>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-gm-exec-subtle"
                  onClick={() => navigate.toThread(activeThreadId, { split: true })}
                >
                  {ar ? "فتح في Cloudroom" : "Open in Cloudroom"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-gm-exec-subtle"
                  disabled={starting}
                  onClick={() => void startOrReconnectGm(true)}
                >
                  {ar ? "تحديث الجلسة" : "Refresh"}
                </button>
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="cc-fixed-bar cc-gm-proj-bar cc-agent-tabs-header">
          <AgentChatTabs
            seats={snapshot.seats}
            tasks={snapshot.tasks}
            seatThreads={snapshot.seatThreads ?? []}
            agentMessages={snapshot.agentMessages ?? []}
            project={focusedProject}
            activeValue={activeTabValue}
            locale={locale}
            onSelect={(val, tabItem) => {
              setGmAutoStartProjectId(null);
              if (val === "executive") {
                setActiveChatSeatId("executive");
                setGmChatScope("executive");
                return;
              }
              if (val === "project_gm") {
                setActiveChatSeatId("project_gm");
                if (focusedProject) setGmChatScope(focusedProject.projectId);
                return;
              }
              setActiveChatSeatId(val);
              if (tabItem && !tabItem.seatThreadId) {
                void ensureSeatChat(tabItem.seat, false);
              }
            }}
          />
          <div className="cc-row-actions cc-agent-bar-actions">
            {focusedProject ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={staffingBusy}
                onClick={() => void handleStaffAndWakeTeam()}
              >
                {staffingBusy
                  ? ar ? "ينشّط..." : "Waking..."
                  : ar ? "تنشيط وتوزيع الفريق" : "Wake & staff team"}
              </button>
            ) : null}
            {isSeatView && seatActiveTask?.activeThreadId ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() => navigate.toThread(seatActiveTask.activeThreadId!, { split: true })}
              >
                {ar ? "خيط المهمة الحيّة" : "Open live task"}
              </button>
            ) : null}
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              disabled={starting}
              onClick={() => void startOrReconnectGm(false)}
            >
              {starting
                ? ar
                  ? "جاري التجهيز..."
                  : "Starting..."
                : activeThreadId
                  ? ar
                    ? "تحقق من الجلسة"
                    : "Reconnect"
                  : isSeatView
                    ? ar ? `بدء ${selectedSeat!.name}` : `Start ${selectedSeat!.name}`
                    : ar ? "بدء GM المشروع" : "Start Project GM"}
            </button>
            {activeThreadId ? (
              <>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() => navigate.toThread(activeThreadId, { split: true })}
                >
                  {ar ? "فتح في Cloudroom" : "Open in Cloudroom"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  disabled={starting}
                  onClick={() => void startOrReconnectGm(true)}
                >
                  {ar ? "تحديث الجلسة" : "Refresh"}
                </button>
              </>
            ) : null}
          </div>
        </div>
      )}

      {focusedProject ? (
        <TeamChatterStrip
          messages={frameMessages}
          projectName={focusedProject.name}
          locale={locale}
        />
      ) : null}

      {snapshot.gmToolsUpgradePending && isExecutive ? (
        <div className="cc-gm-shield-banner" role="status">
          <span dir={ar ? "rtl" : "ltr"}>
            {ar
              ? "جلسة GM الحالية تستخدم أدوات قديمة — سيتم التحديث تلقائياً فور انتهاء الرد الحالي."
              : "Current GM session uses outdated tools — it will rotate automatically once idle."}
          </span>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-primary"
            disabled={starting}
            onClick={() => void startOrReconnectGm(true)}
          >
            {ar ? "تحديث الآن" : "Refresh now"}
          </button>
        </div>
      ) : null}

      {isExecutive ? (
        <VelocityPulseStrip
          snapshot={snapshot}
          locale={locale}
          compact
        />
      ) : null}

      {activeThreadId ? (
        <div
          className={
            isExecutive
              ? "cc-fixed-chat cc-gm-exec-chatbox"
              : "cc-fixed-chat cc-gm-proj-chatbox"
          }
        >
          <InteractiveThreadChat
            threadId={activeThreadId}
            projectId={focusedProject?.projectId ?? null}
            locale={locale}
            variant="compact"
            layout="contained"
            permissionPolicy="editable"
            hideNativeFollowUps={isExecutive}
          />
        </div>
      ) : (
        <div
          className={
            isExecutive
              ? "cc-inspector-empty cc-gm-exec-chatbox cc-gm-exec-empty"
              : "cc-inspector-empty cc-gm-proj-chatbox"
          }
        >
          <p className="cc-empty-state">
            {effectiveView === "project" && focusedProject
              ? ar
                ? `لم يُشغّل بعد GM مخصّص لمشروع ${focusedProject.name}.`
                : `No dedicated GM thread started yet for ${focusedProject.name}.`
              : ar
                ? `محادثة واحدة تدير جميع مشاريعك (${snapshot.projects.length}) وتنسّق الوكلاء وتطلب قراراتك عند الحاجة.`
                : `One persistent Executive GM conversation to coordinate all ${snapshot.projects.length} projects, assign agents, and escalate decisions.`}
          </p>
          <button
            type="button"
            className={isExecutive ? "cc-btn cc-btn-gm-exec" : "cc-btn cc-btn-primary"}
            disabled={starting}
            onClick={() => void startOrReconnectGm(false)}
          >
            {isExecutive ? <ExecutiveCrownIcon /> : null}
            <span>
              {effectiveView === "project"
                ? ar
                  ? "تشغيل GM المشروع"
                  : "Start Project GM"
                : ar
                  ? "تشغيل المدير العام التنفيذي"
                  : "Start Executive GM"}
            </span>
          </button>
        </div>
      )}

      {isExecutive ? (
        <ExecutiveLiveFollowUps
          snapshot={snapshot}
          projectActivityById={projectActivityById}
          locale={locale}
          disabled={starting}
          onSendPrompt={async ({ prompt, label, projectId }) => {
            try {
              const res = await rpc.call("sendExecutiveGmFollowUp", {
                prompt,
                label,
                projectId: projectId ?? null,
                includeLivePulse: true,
              });
              applySnapshot(res.snapshot, { source: "rpc" });
              toast.success(
                ar ? "تم إرسال المتابعة إلى GM التنفيذي" : "Sent to Executive GM",
              );
            } catch (err) {
              toast.error(
                `${ar ? "تعذّر إرسال المتابعة" : "Could not send follow-up"}: ${String(err).slice(0, 100)}`,
              );
              throw err;
            }
          }}
          onSaveCustomFollowUps={async (items) => {
            try {
              const res = await rpc.call("saveExecutiveCustomFollowUps", { items });
              applySnapshot(res.snapshot, { source: "rpc" });
              toast.success(
                ar ? "تم حفظ المتابعات المخصّصة" : "Saved custom follow-ups",
              );
            } catch (err) {
              toast.error(String(err).slice(0, 120));
              throw err;
            }
          }}
          onQuickIgnite={async (projectId) => {
            const res = await rpc.call("quickIgniteDormantProject", { projectId });
            applySnapshot(res.snapshot, { source: "rpc" });
            toast.success(
              ar
                ? "تم إرسال شرارة الانطلاق وخريطة الطريق المقترحة إلى GM التنفيذي"
                : "Quick-Ignite roadmap pitch sent to Executive GM",
            );
          }}
        />
      ) : null}
    </div>
  );
}

/* ── Fixed Tab 2: Agent & Review Inspector ────────────────────────────────── */

function AgentInspectorFixedTab() {
  useHydrateSnapshot();
  const { snapshot, locale, inspectedTaskId, inspectedSeatId, selectedProjectId } = useBoardUi();
  const targetState = experimental_useFixedTabTarget(INSPECTOR_TAB);

  const taskId = targetState?.target?.taskId ?? inspectedTaskId;
  const seatId = targetState?.target?.seatId ?? inspectedSeatId;

  const task = taskId
    ? snapshot.tasks.find((t) => t.id === taskId) ?? null
    : seatId
      ? snapshot.tasks.find((t) => t.assignedSeatId === seatId && t.stage !== "done") ?? null
      : null;
  const seat = seatId
    ? snapshot.seats.find((s) => s.id === seatId) ?? null
    : task?.assignedSeatId
      ? snapshot.seats.find((s) => s.id === task.assignedSeatId) ?? null
      : null;
  const subtasks = task
    ? snapshot.subtasks
        .filter((s) => s.taskId === task.id)
        .sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  const evidence = task
    ? snapshot.evidence.filter((e) => e.taskId === task.id)
    : [];
  const pipeline = task
    ? snapshot.pipelines.find((p) => p.id === task.pipelineTemplateId) ?? null
    : null;
  const escalation = task
    ? snapshot.escalations.find((e) => e.taskId === task.id && e.level !== "resolved") ?? null
    : null;
  const project = task
    ? snapshot.projects.find((p) => p.projectId === task.projectId) ?? null
    : null;

  return (
    <ReviewDrawer
      task={task}
      project={project}
      seat={seat}
      seats={snapshot.seats}
      seatThreads={snapshot.seatThreads ?? []}
      selectedProjectId={project?.projectId ?? selectedProjectId ?? snapshot.focusedProjectId}
      onSelectSeat={(nextSeatId) => setInspectedTarget({ seatId: nextSeatId, taskId: null })}
      subtasks={subtasks}
      evidence={evidence}
      pipeline={pipeline}
      escalation={escalation}
      locale={locale}
    />
  );
}

/* ── Thread Header Badge ──────────────────────────────────────────────────── */

function ThreadHeaderBadge() {
  const { snapshot, locale } = useBoardUi();
  const navigate = useRoomNavigate();
  const { threadId } = useRoomContext();
  const [open, setOpen] = useState(false);
  const ar = locale === "ar";

  const reviewCount = snapshot.tasks.filter(
    (t) => t.stage === "review" && t.reviewLane === "owner",
  ).length;
  const humanEscCount = snapshot.escalations.filter((e) => e.level === "human").length;
  const blockingReqCount = snapshot.decisions.filter(
    (d) => d.status === "open" && d.blocking && d.category === "requirements",
  ).length;
  const doingCount = snapshot.tasks.filter((t) => t.stage === "doing").length;
  const attention = reviewCount + humanEscCount + blockingReqCount;

  const threadTask = threadId
    ? snapshot.tasks.find((t) => t.activeThreadId === threadId) ?? null
    : null;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={
            attention > 0
              ? "cc-badge-trigger cc-badge-alert cc-attention-pulse"
              : "cc-badge-trigger"
          }
          aria-label={`Command Center: ${attention} needing attention, ${doingCount} underway`}
        >
          <span>HQ</span>
          <span className="cc-badge-num">{attention > 0 ? attention : doingCount}</span>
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
          <div className="cc-popover-head">
            <span className="cc-popover-title">
              {ar ? "لوحة القيادة" : "Command Center"}
            </span>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              onClick={() => {
                setOpen(false);
                navigate.toPluginPanel("command-center");
              }}
            >
              {ar ? "فتح اللوحة" : "Open board"}
            </button>
          </div>
          <div className="cc-popover-stats">
            <span>{snapshot.projects.length} {ar ? "مشروع" : "projects"}</span>
            <span>{doingCount} {ar ? "جارية" : "doing"}</span>
            <span>{reviewCount} {ar ? "مراجعة" : "review"}</span>
            <span>{humanEscCount} {ar ? "تدخل" : "escalated"}</span>
          </div>
          {threadTask ? (
            <div className="cc-mini-card">
              <div className="cc-chip-row">
                <span className="cc-meta-chip">{threadTask.stage}</span>
                {threadTask.useSwarm ? (
                  <span className="cc-swarm-pill cc-swarm-on">Swarm ×{threadTask.swarmMaxAgents}</span>
                ) : null}
              </div>
              <span className="cc-mini-prompt">{threadTask.title}</span>
              {threadTask.targetOutcome ? (
                <span className="cc-item-notes">{threadTask.targetOutcome}</span>
              ) : null}
            </div>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ── Main App-Like Executive Board ────────────────────────────────────────── */

function CommandCenterPanel() {
  useHydrateSnapshot();
  const {
    snapshot,
    locale,
    selectedProjectId,
    activeTab,
    planView,
    inspectedSeatId,
  } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const appPanel = useRoomAppPanelSafe();
  const sidebar = experimental_useSidebarThreads();
  const ar = locale === "ar";
  const stageLabels = ar ? STAGE_LABELS_AR : STAGE_LABELS_EN;
  const intakeLabels = ar ? INTAKE_LABELS_AR : INTAKE_LABELS_EN;

  const [goalDraft, setGoalDraft] = useState("");
  const [msTitle, setMsTitle] = useState("");
  const [taskTitle, setTaskTitle] = useState("");
  const [taskTarget, setTaskTarget] = useState("");
  const [taskMilestoneId, setTaskMilestoneId] = useState("");
  const [taskSeatId, setTaskSeatId] = useState("seat_builder");
  const [taskOwnerKind, setTaskOwnerKind] = useState<OwnerKind>("agent");
  const [taskPipeId, setTaskPipeId] = useState("pipe_standard");
  const [taskUseSwarm, setTaskUseSwarm] = useState(true);
  const [taskSwarmMax, setTaskSwarmMax] = useState(4);
  const [subDraftByTask, setSubDraftByTask] = useState<Record<string, string>>({});
  const [syncing, setSyncing] = useState(false);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [sitesStatus, setSitesStatus] = useState<{ installed: boolean; enabled: boolean; status: string } | null>(null);
  const [siteSlug, setSiteSlug] = useState("command-center-hq");
  const [sitePublic, setSitePublic] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [portfolioQuery, setPortfolioQuery] = useState("");
  const [portfolioFilter, setPortfolioFilter] = useState<"all" | "attention" | "nogoal">("all");
  const [railQuery, setRailQuery] = useState("");
  const [editingGoal, setEditingGoal] = useState(false);
  const [composerDrawer, setComposerDrawer] = useState<"none" | "task" | "milestone">("none");
  const [taskStageFilter, setTaskStageFilter] = useState<
    "all" | "doing" | "review" | "gm_review" | "blocked" | "backlog" | "done"
  >("all");
  const [expandedMilestones, setExpandedMilestones] = useState<Record<string, boolean>>({});
  const [expandedSubtasks, setExpandedSubtasks] = useState<Record<string, boolean>>({});
  const [addingSubtaskFor, setAddingSubtaskFor] = useState<string | null>(null);
  const [taskMenuOpenId, setTaskMenuOpenId] = useState<string | null>(null);
  const [modelsDrawerOpen, setModelsDrawerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [autoEnhanceBreakdown, setAutoEnhanceBreakdown] = useState(true);
  const [enhancingGoal, setEnhancingGoal] = useState(false);
  const [preEnhanceGoal, setPreEnhanceGoal] = useState<string | null>(null);
  const goalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [projectModal, setProjectModal] = useState<{
    mode: ProjectManagerModalMode;
    project: ProjectProfile | null;
  } | null>(null);
  const [mergeModal, setMergeModal] = useState<{
    sourceProjectId: string | null;
  } | null>(null);
  const [projectCardMenuId, setProjectCardMenuId] = useState<string | null>(null);
  const [copyModelsForId, setCopyModelsForId] = useState<string | null>(null);
  const [showHiddenProjects, setShowHiddenProjects] = useState(false);
  const [hiddenProjects, setHiddenProjects] = useState<
    Array<{ id: string; name: string; sourcePath: string | null }>
  >([]);
  const [loadingHidden, setLoadingHidden] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem("cc_rail_collapsed") === "1";
    } catch {
      return false;
    }
  });
  const [draggingPinnedId, setDraggingPinnedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    projectId: string;
    position: "before" | "after";
  } | null>(null);
  const [optimisticPinOrder, setOptimisticPinOrder] = useState<string[] | null>(null);
  const [pickerActiveIdx, setPickerActiveIdx] = useState<number>(-1);
  const pinOrderReqIdRef = useRef(0);
  const pinOrderInFlightRef = useRef(false);
  const pendingPinOrderRef = useRef<string[] | null>(null);
  const focusReqSeqRef = useRef(0);
  const pickerListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreOpen) return;
    void rpc
      .call("getSitesHostingStatus", null)
      .then((res) => setSitesStatus(res))
      .catch(() => setSitesStatus({ installed: false, enabled: false, status: "error" }));
  }, [moreOpen, rpc]);

  const selectedProject = selectedProjectId
    ? snapshot.projects.find((p) => p.projectId === selectedProjectId) ?? null
    : null;

  const lastGoalProjectIdRef = useRef<string | null>(null);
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
  useEffect(() => {
    const pid = selectedProject?.projectId ?? null;
    if (lastGoalProjectIdRef.current !== pid) {
      lastGoalProjectIdRef.current = pid;
      setGoalDraft(selectedProject?.ultimateGoal ?? "");
      setEditingGoal(!(selectedProject?.ultimateGoal?.trim()));
      setComposerDrawer("none");
      setAddingSubtaskFor(null);
      setTaskMenuOpenId(null);
      return;
    }
    if (!editingGoal) {
      setGoalDraft(selectedProject?.ultimateGoal ?? "");
    }
  }, [selectedProject?.projectId, selectedProject?.ultimateGoal, editingGoal]);

  useEffect(() => {
    setTaskUseSwarm(selectedProject?.useSwarmByDefault ?? true);
  }, [selectedProject?.projectId, selectedProject?.useSwarmByDefault]);

  useEffect(() => {
    setModelsDrawerOpen(false);
    setPreEnhanceGoal(null);
  }, [selectedProject?.projectId]);

  useEffect(() => {
    if (!editingGoal && selectedProject?.ultimateGoal?.trim()) return;
    const el = goalTextareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.max(104, Math.min(340, el.scrollHeight || 104));
    el.style.height = `${nextHeight}px`;
  }, [goalDraft, editingGoal, selectedProject?.ultimateGoal]);

  const threadsById = useMemo(() => {
    const map = new Map<string, ThreadRuntimeHint>();
    for (const t of sidebar.threads) {
      map.set(t.id, {
        id: t.id,
        status: t.status,
        hasPendingInteraction: t.hasPendingInteraction,
      });
    }
    return map;
  }, [sidebar.threads]);

  const scopedTasks = useMemo(
    () =>
      selectedProjectId
        ? snapshot.tasks.filter((t) => t.projectId === selectedProjectId)
        : snapshot.tasks,
    [snapshot.tasks, selectedProjectId],
  );

  const scopedMilestones = useMemo(
    () =>
      selectedProjectId
        ? snapshot.milestones.filter((m) => m.projectId === selectedProjectId)
        : snapshot.milestones,
    [snapshot.milestones, selectedProjectId],
  );

  const summary = useMemo(() => {
    const total = scopedTasks.length;
    const done = scopedTasks.filter((t) => t.stage === "done").length;
    const doing = scopedTasks.filter((t) => t.stage === "doing").length;
    const backlog = scopedTasks.filter((t) => t.stage === "backlog").length;
    const review = scopedTasks.filter(
      (t) => t.stage === "review" && t.reviewLane === "owner",
    ).length;
    const gmReview = scopedTasks.filter(
      (t) => t.stage === "review" && t.reviewLane !== "owner",
    ).length;
    const blocked = scopedTasks.filter((t) => t.stage === "blocked").length;
    const openDecisions = snapshot.decisions.filter(
      (d) =>
        d.status === "open" &&
        d.blocking &&
        d.category === "requirements" &&
        (!selectedProjectId || !d.projectId || d.projectId === selectedProjectId),
    ).length;
    const humanEscalations = snapshot.escalations.filter(
      (e) => e.level === "human" && (!selectedProjectId || e.projectId === selectedProjectId),
    ).length;
    const escalatedTaskIds = new Set(
      snapshot.escalations
        .filter((e) => e.level !== "resolved" && (!selectedProjectId || e.projectId === selectedProjectId))
        .map((e) => e.taskId),
    );
    const projectById = new Map(snapshot.projects.map((p) => [p.projectId, p]));
    const orphanedBlocked = scopedTasks.filter(
      (t) =>
        t.stage === "blocked" &&
        !escalatedTaskIds.has(t.id) &&
        classifyBlockedTaskHandling({
          task: t,
          project: projectById.get(t.projectId),
          subtasks: snapshot.subtasks,
        }) === "owner_manual",
    ).length;
    const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
    const humanTasks = scopedTasks.filter(
      (t) => t.ownerKind === "human" && t.stage !== "done" && t.stage !== "review",
    ).length;
    const humanSubtasks = snapshot.subtasks.filter((s) => {
      if (s.ownerKind !== "human" || s.status === "done") return false;
      const parent = taskById.get(s.taskId);
      if (!parent || parent.stage === "done") return false;
      return !selectedProjectId || parent.projectId === selectedProjectId;
    }).length;
    const humanSteps = humanTasks + humanSubtasks;
    const verifiedPct = total === 0 ? 0 : Math.round((done / total) * 100);
    return {
      total,
      done,
      doing,
      backlog,
      review,
      gmReview,
      blocked,
      orphanedBlocked,
      openDecisions,
      humanEscalations,
      humanSteps,
      verifiedPct,
    };
  }, [scopedTasks, snapshot.tasks, snapshot.subtasks, snapshot.decisions, snapshot.escalations, selectedProjectId]);

  const pendingOwnerBellItems = useMemo<AwarenessNotificationItem[]>(() => {
    const projectById = new Map(snapshot.projects.map((p) => [p.projectId, p]));
    const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
    const items: AwarenessNotificationItem[] = [];
    const seenTaskIds = new Set<string>();

    for (const esc of snapshot.escalations) {
      if (esc.level !== "human") continue;
      const proj = projectById.get(esc.projectId);
      const task = taskById.get(esc.taskId);
      seenTaskIds.add(esc.taskId);
      items.push({
        id: `pending_esc_${esc.id}`,
        kind: "escalation",
        projectId: esc.projectId,
        projectName: proj?.name ?? esc.projectId,
        taskId: esc.taskId,
        title: task?.title ?? esc.taskId,
        reason: humanizeTechnicalText(esc.plainSummary || esc.obstacleSummary, ar).plain,
        createdAt: esc.levelEnteredAt || esc.updatedAt,
        read: false,
      });
    }

    for (const t of snapshot.tasks) {
      if (t.stage !== "review" || t.reviewLane !== "owner" || seenTaskIds.has(t.id)) continue;
      const proj = projectById.get(t.projectId);
      seenTaskIds.add(t.id);
      items.push({
        id: `pending_rev_${t.id}`,
        kind: "approval",
        projectId: t.projectId,
        projectName: proj?.name ?? t.projectId,
        taskId: t.id,
        title: t.title,
        reason: ar ? "جاهزة لاعتمادك" : "Ready for your approval",
        createdAt: t.reviewLaneEnteredAt || t.updatedAt,
        read: false,
      });
    }

    for (const d of snapshot.decisions) {
      if (d.status !== "open" || !d.blocking || d.category !== "requirements") continue;
      const proj = d.projectId ? projectById.get(d.projectId) : null;
      items.push({
        id: `pending_dec_${d.id}`,
        kind: "approval",
        projectId: d.projectId,
        projectName: proj?.name ?? (ar ? "عام" : "Global"),
        taskId: d.taskId,
        title: humanizeTechnicalText(d.prompt, ar).plain,
        reason: ar ? "قرار مطلوب لمتابعة الطيار الآلي" : "Decision needed to continue Autopilot",
        createdAt: d.createdAt,
        read: false,
      });
    }

    for (const t of snapshot.tasks) {
      if (t.stage !== "blocked" || seenTaskIds.has(t.id)) continue;
      const proj = projectById.get(t.projectId);
      if (
        classifyBlockedTaskHandling({
          task: t,
          project: proj,
          subtasks: snapshot.subtasks,
        }) !== "owner_manual"
      ) {
        continue;
      }
      items.push({
        id: `pending_blk_${t.id}`,
        kind: "escalation",
        projectId: t.projectId,
        projectName: proj?.name ?? t.projectId,
        taskId: t.id,
        title: t.title,
        reason: humanizeTechnicalText(
          t.lastError || (ar ? "متوقفة وتحتاج قراراً أو إعادة تشغيل" : "Blocked and needs owner action"),
          ar,
        ).plain,
        createdAt: t.updatedAt,
        read: false,
      });
    }

    return items.sort((a, b) => b.createdAt - a.createdAt);
  }, [snapshot.projects, snapshot.tasks, snapshot.subtasks, snapshot.escalations, snapshot.decisions, ar]);

  const filteredTasks = useMemo(() => {
    if (taskStageFilter === "all") return scopedTasks;
    if (taskStageFilter === "review") {
      return scopedTasks.filter((t) => t.stage === "review" && t.reviewLane === "owner");
    }
    if (taskStageFilter === "gm_review") {
      return scopedTasks.filter((t) => t.stage === "review" && t.reviewLane !== "owner");
    }
    return scopedTasks.filter((t) => t.stage === taskStageFilter);
  }, [scopedTasks, taskStageFilter]);

  const ownerLabels = ar ? OWNER_LABELS_AR : OWNER_LABELS_EN;
  const subStatusLabels = ar ? SUBTASK_STATUS_LABELS_AR : SUBTASK_STATUS_LABELS_EN;

  const isMilestoneOpen = (milestoneId: string, tasksInGroup: readonly TaskItem[], idx: number): boolean => {
    if (milestoneId in expandedMilestones) return Boolean(expandedMilestones[milestoneId]);
    if (taskStageFilter !== "all") return tasksInGroup.length > 0;
    if (tasksInGroup.some((t) => t.stage === "doing" || t.stage === "review" || t.stage === "blocked")) {
      return true;
    }
    if (idx === 0 && tasksInGroup.some((t) => t.stage !== "done")) return true;
    return false;
  };

  const renderTaskCard = (task: TaskItem) => {
    const subs: SubtaskItem[] = snapshot.subtasks
      .filter((s) => s.taskId === task.id)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const prog = computeTaskProgress(task, subs);
    const seat = task.assignedSeatId ? seatById.get(task.assignedSeatId) : null;
    const pipe = snapshot.pipelines.find((p) => p.id === task.pipelineTemplateId);
    const steps = pipe?.steps ?? [];
    const step = steps[task.currentStepIndex];
    const isAgentSwarm = task.ownerKind === "agent" && task.useSwarm;
    const humanEval =
      task.ownerKind === "human" && task.stage !== "done"
        ? evaluateHumanOnlyClaim({
            title: task.title,
            targetOutcome: task.targetOutcome,
            description: task.description,
            humanOnlyReason: task.humanOnlyReason,
            humanOnlyJustification: task.humanOnlyJustification,
            hasAgentSubtasks: subs.some((s) => s.ownerKind === "agent"),
            requireJustification: false,
          })
        : null;
    const subtaskOpen = addingSubtaskFor === task.id;
    const isGmReview = task.stage === "review" && task.reviewLane !== "owner";
    const stageClass =
      task.stage === "doing"
        ? "cc-pill cc-stage-doing"
        : isGmReview
          ? "cc-pill cc-stage-gm-review"
          : task.stage === "review"
            ? "cc-pill cc-stage-review"
            : task.stage === "blocked"
              ? "cc-pill cc-stage-blocked"
              : task.stage === "done"
                ? "cc-pill cc-stage-done"
                : "cc-pill cc-stage-backlog";
    const stageLabelText = isGmReview
      ? task.reviewLane === "executive_review"
        ? ar ? "مراجعة Executive GM" : "Executive GM Review"
        : ar ? "مراجعة Project GM" : "Project GM Review"
      : stageLabels[task.stage];
    const displayStepName = step
      ? isGmReview && step.gate === "owner"
        ? ar ? "مراجعة GM" : "GM Review"
        : step.name
      : "";

    return (
      <article key={task.id} className="cc-tree-task">
        <div className="cc-tree-head">
          <div className="cc-goal-main">
            <div className="cc-chip-row">
              <span className={stageClass}>{stageLabelText}</span>
              <span className="cc-meta-chip">
                {seat ? seat.name : task.ownerKind === "human" ? ownerLabels.human : "—"}
              </span>
              {steps.length > 0 ? (
                <span className="cc-step-stepper" aria-label={`${displayStepName} ${task.currentStepIndex + 1}/${steps.length}`}>
                  <span className="cc-step-dots" aria-hidden="true">
                    {steps.map((s) => (
                      <span
                        key={s.index}
                        className={
                          task.stage === "done" || s.index < task.currentStepIndex
                            ? "cc-step-seg cc-step-seg-done"
                            : s.index === task.currentStepIndex
                              ? "cc-step-seg cc-step-seg-active"
                              : "cc-step-seg"
                        }
                      />
                    ))}
                  </span>
                  <span className="cc-ltr-num">
                    {step ? `${displayStepName} ${task.currentStepIndex + 1}/${steps.length}` : `${task.currentStepIndex + 1}/${steps.length}`}
                  </span>
                </span>
              ) : null}
              <span className="cc-prog-caption cc-ltr-num">
                {prog.verifiedPct === 100 ? "100%" : `${prog.activePct}%`}
              </span>
            </div>
            <h3
              className={task.stage === "done" ? "cc-item-title cc-text-done" : "cc-item-title"}
              dir={resolveTextDir(task.title, locale)}
            >
              {task.title}
            </h3>
            {task.targetOutcome ? (
              <p className="cc-item-notes" dir={resolveTextDir(task.targetOutcome, locale)}>
                {task.targetOutcome}
              </p>
            ) : null}
          </div>

          <div className="cc-row-actions">
            {task.stage === "doing" ? (
              <span className="cc-auto-status cc-auto-running">
                {isAgentSwarm
                  ? ar
                    ? `Swarm ×${task.swarmMaxAgents} يعمل`
                    : `Swarm ×${task.swarmMaxAgents} running`
                  : ar
                    ? "يعمل الآن"
                    : "Running"}
              </span>
            ) : task.stage === "review" ? null : task.stage === "blocked" ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() =>
                  void rpc
                    .call("dispatchTask", { taskId: task.id, force: true })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(ar ? "تمت إعادة تشغيل المهمة" : "Task restarted");
                    })
                    .catch((err) => toast.error(String(err).slice(0, 100)))
                }
              >
                {ar ? "إعادة تشغيل" : "Retry"}
              </button>
            ) : task.stage === "done" ? (
              <span className={task.approvalSource === "auto_critic" ? "cc-auto-critic-badge" : "cc-auto-status cc-auto-running"}>
                {task.approvalSource === "auto_critic"
                  ? ar
                    ? "معتمد آلياً (Critic)"
                    : "Auto (Critic)"
                  : ar
                    ? "معتمدة"
                    : "Approved"}
              </span>
            ) : isAgentSwarm ? (
              <span className="cc-auto-status cc-auto-queued">
                {ar ? `Swarm ×${task.swarmMaxAgents} تلقائي` : `Auto Swarm ×${task.swarmMaxAgents}`}
              </span>
            ) : task.ownerKind === "human" ? (
              humanEval && !humanEval.allowed ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  onClick={() =>
                    void rpc
                      .call("handoffTaskToAgent", { taskId: task.id, convertSubtasks: true })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar
                            ? "تم تحويل المهمة للوكيل الآلي (AI)"
                            : "Task handed off to AI agent",
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                  }
                >
                  {ar ? "تحويل للوكيل (AI)" : "Hand off to AI"}
                </button>
              ) : (
                <span className="cc-auto-status cc-auto-human">
                  {ar ? "بيد المالك" : "Owner step"}
                </span>
              )
            ) : (
              <span className="cc-meta-chip">{ar ? "وكيل واحد" : "Single agent"}</span>
            )}

            {task.stage === "review" && !isGmReview ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() => openInspector({ taskId: task.id, seatId: task.assignedSeatId })}
              >
                {ar ? "مراجعة واعتماد" : "Review & approve"}
              </button>
            ) : (
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => openInspector({ taskId: task.id, seatId: task.assignedSeatId })}
              >
                {ar ? "فحص" : "Inspect"}
              </button>
            )}

            <Popover.Root
              open={taskMenuOpenId === task.id}
              onOpenChange={(open) => setTaskMenuOpenId(open ? task.id : null)}
            >
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-icon-btn-sm"
                  aria-label={ar ? "إجراءات إضافية للمهمة" : "More task actions"}
                >
                  ⋯
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  className="cc-popover cc-popover-compact"
                  align="end"
                  sideOffset={6}
                  collisionPadding={12}
                  dir={ar ? "rtl" : "ltr"}
                >
                  <div className="cc-popover-menu">
                    {task.ownerKind === "agent" ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setTaskMenuOpenId(null);
                          void rpc
                            .call("updateTask", {
                              id: task.id,
                              useSwarm: !task.useSwarm,
                            })
                            .then((res) => applySnapshot(res.snapshot));
                        }}
                      >
                        {task.useSwarm
                          ? ar
                            ? "تحويل إلى وكيل واحد"
                            : "Switch to single agent"
                          : ar
                            ? "تفعيل Swarm التلقائي"
                            : "Enable auto Swarm"}
                      </button>
                    ) : task.stage !== "done" ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setTaskMenuOpenId(null);
                          void rpc
                            .call("handoffTaskToAgent", { taskId: task.id, convertSubtasks: true })
                            .then((res) => {
                              applySnapshot(res.snapshot);
                              toast.success(
                                ar
                                  ? "تم تحويل المهمة للوكيل الآلي (AI)"
                                  : "Task handed off to AI agent",
                              );
                            })
                            .catch((err) => toast.error(String(err).slice(0, 100)));
                        }}
                      >
                        {ar ? "تحويل للوكيل الآلي (AI)" : "Hand off to AI"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => {
                        setTaskMenuOpenId(null);
                        setAddingSubtaskFor(task.id);
                      }}
                    >
                      {ar ? "+ مهمة فرعية" : "+ Add subtask"}
                    </button>
                    {task.ownerKind === "agent" && task.stage !== "done" ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setTaskMenuOpenId(null);
                          void rpc
                            .call("dispatchTask", { taskId: task.id, force: true })
                            .then((res) => {
                              applySnapshot(res.snapshot);
                              toast.success(ar ? "تمت إعادة إطلاق المهمة" : "Worker restarted");
                            })
                            .catch((err) => toast.error(String(err).slice(0, 100)));
                        }}
                      >
                        {ar ? "إعادة تشغيل يدوي" : "Manual restart"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm cc-btn-danger"
                      onClick={() => {
                        setTaskMenuOpenId(null);
                        void rpc
                          .call("deleteTask", { id: task.id })
                          .then((res) => applySnapshot(res.snapshot));
                      }}
                    >
                      {ar ? "حذف المهمة" : "Delete task"}
                    </button>
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
        </div>

        <div className="cc-subtask-list">
          {subs.length > 0 ? (() => {
            const doneSubs = subs.filter((s) => s.status === "done").length;
            const subsOpen = Boolean(expandedSubtasks[task.id]) || subtaskOpen;
            return (
              <>
                <div className="cc-row-between">
                  <button
                    type="button"
                    className="cc-subtasks-collapse-btn"
                    aria-expanded={subsOpen}
                    onClick={() =>
                      setExpandedSubtasks((prev) => ({
                        ...prev,
                        [task.id]: !subsOpen,
                      }))
                    }
                  >
                    <span className={subsOpen ? "cc-milestone-chevron cc-chevron-open" : "cc-milestone-chevron"} aria-hidden="true">
                      ▾
                    </span>
                    <span className="cc-ltr-num">
                      {ar
                        ? `المهام الفرعية (${doneSubs}/${subs.length})`
                        : `Subtasks (${doneSubs}/${subs.length})`}
                    </span>
                  </button>
                  {subsOpen && !subtaskOpen ? (
                    <button
                      type="button"
                      className="cc-subtask-toggle-btn"
                      onClick={() => setAddingSubtaskFor(task.id)}
                    >
                      {ar ? "+ مهمة فرعية" : "+ Add subtask"}
                    </button>
                  ) : null}
                </div>
                {subsOpen ? (
                  <>
                    {subs.map((sub) => (
                      <div key={sub.id} className="cc-subtask-row">
                        <button
                          type="button"
                          className="cc-subtask-main"
                          onClick={() =>
                            void rpc
                              .call("updateSubtask", {
                                id: sub.id,
                                status: nextSubtaskStatus(sub.status),
                              })
                              .then((res) => applySnapshot(res.snapshot))
                          }
                        >
                          <span
                            aria-hidden="true"
                            className={`cc-subtask-check cc-subcheck-${sub.status}`}
                          >
                            {sub.status === "done"
                              ? "✓"
                              : sub.status === "doing"
                                ? "◐"
                                : sub.status === "blocked"
                                  ? "!"
                                  : ""}
                          </span>
                          <span className={sub.status === "done" ? "cc-subtask-title cc-text-done" : "cc-subtask-title"} dir="auto">
                            {sub.title}
                          </span>
                          <span className={`cc-pill cc-pill-${sub.ownerKind}`}>
                            {ownerLabels[sub.ownerKind]}
                          </span>
                          <span className="cc-status-tag">{subStatusLabels[sub.status]}</span>
                        </button>
                        {sub.ownerKind === "human" && sub.status !== "done" ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-handoff-sub-btn"
                            aria-label={ar ? `تحويل للوكيل: ${sub.title}` : `Hand off to AI: ${sub.title}`}
                            onClick={() =>
                              void rpc
                                .call("handoffSubtaskToAgent", { subtaskId: sub.id })
                                .then((res) => {
                                  applySnapshot(res.snapshot);
                                  toast.success(
                                    ar ? "تم تحويل الخطوة للوكيل الآلي" : "Subtask handed off to AI",
                                  );
                                })
                                .catch((err) => toast.error(String(err).slice(0, 100)))
                            }
                          >
                            {ar ? "→ وكيل" : "→ AI"}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </>
                ) : null}
              </>
            );
          })() : null}

          {subtaskOpen ? (
            <form
              className="cc-subtask-add"
              onSubmit={(e) => {
                e.preventDefault();
                const title = (subDraftByTask[task.id] ?? "").trim();
                if (!title) return;
                void rpc
                  .call("createSubtask", { taskId: task.id, title })
                  .then((res) => {
                    applySnapshot(res.snapshot);
                    setSubDraftByTask((prev) => ({ ...prev, [task.id]: "" }));
                    setAddingSubtaskFor(null);
                    setExpandedSubtasks((prev) => ({ ...prev, [task.id]: true }));
                  });
              }}
            >
              <input
                type="text"
                className="cc-input cc-grow"
                dir={resolveTextDir(subDraftByTask[task.id] ?? "", locale)}
                placeholder={ar ? "اكتب المهمة الفرعية..." : "Enter subtask title..."}
                value={subDraftByTask[task.id] ?? ""}
                onChange={(e) =>
                  setSubDraftByTask((prev) => ({ ...prev, [task.id]: e.target.value }))
                }
              />
              <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
                {ar ? "حفظ" : "Add"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => setAddingSubtaskFor(null)}
              >
                {ar ? "إلغاء" : "Cancel"}
              </button>
            </form>
          ) : subs.length === 0 ? (
            <button
              type="button"
              className="cc-subtask-toggle-btn"
              onClick={() => setAddingSubtaskFor(task.id)}
            >
              {ar ? "+ مهمة فرعية" : "+ Add subtask"}
            </button>
          ) : null}
        </div>
      </article>
    );
  };

  const seatById = useMemo(() => {
    const map = new Map<string, AgentSeat>();
    for (const s of snapshot.seats) map.set(s.id, s);
    return map;
  }, [snapshot.seats]);

  const visibleProjects = useMemo(
    () => snapshot.projects.filter((p) => !p.hidden),
    [snapshot.projects],
  );

  const projectActivityById = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of visibleProjects) {
      const ts = Math.max(p.lastActivityAt ?? 0, p.updatedAt ?? 0);
      if (ts > 0) map.set(p.projectId, ts);
    }
    for (const t of sidebar.threads ?? []) {
      if (t.isArchived || !t.projectId) continue;
      const ts = Math.max(t.updatedAt || 0, t.latestAttentionAt || 0);
      if (ts > (map.get(t.projectId) ?? 0)) map.set(t.projectId, ts);
    }
    return map;
  }, [visibleProjects, sidebar.threads]);

  const runningProjectIds = useMemo(() => {
    const set = new Set<string>();
    for (const task of snapshot.tasks) {
      if (task.stage === "doing" && task.projectId) set.add(task.projectId);
    }
    for (const t of sidebar.threads ?? []) {
      if (!t.isArchived && t.projectId && (t.status === "active" || t.status === "starting")) {
        set.add(t.projectId);
      }
    }
    return set;
  }, [snapshot.tasks, sidebar.threads]);

  const sortedVisibleProjects = useMemo(() => {
    const base = sortProjectsByPinAndActivity(visibleProjects, projectActivityById);
    if (!optimisticPinOrder || optimisticPinOrder.length === 0) return base;
    const rank = new Map(optimisticPinOrder.map((id, idx) => [id, idx]));
    const pinned = base
      .filter((p) => p.pinned)
      .sort((a, b) => (rank.get(a.projectId) ?? 9999) - (rank.get(b.projectId) ?? 9999));
    const unpinned = base.filter((p) => !p.pinned);
    return [...pinned, ...unpinned];
  }, [visibleProjects, projectActivityById, optimisticPinOrder]);

  const filteredPortfolio = useMemo(() => {
    const q = portfolioQuery.trim().toLowerCase();
    return sortedVisibleProjects.filter((project) => {
      if (q && !project.name.toLowerCase().includes(q) && !project.ultimateGoal.toLowerCase().includes(q)) {
        return false;
      }
      if (portfolioFilter === "nogoal") return !project.ultimateGoal.trim();
      if (portfolioFilter === "attention") {
        const roll = computeProjectProgress(project.projectId, snapshot.tasks, snapshot.subtasks);
        const openDecs = snapshot.decisions.filter(
          (d) => d.status === "open" && d.projectId === project.projectId,
        ).length;
        return roll.reviewTasks > 0 || roll.blockedTasks > 0 || openDecs > 0;
      }
      return true;
    });
  }, [sortedVisibleProjects, snapshot.tasks, snapshot.subtasks, snapshot.decisions, portfolioQuery, portfolioFilter]);

  const railProjects = useMemo(() => {
    const q = railQuery.trim().toLowerCase();
    return q
      ? sortedVisibleProjects.filter((p) => p.name.toLowerCase().includes(q))
      : sortedVisibleProjects;
  }, [sortedVisibleProjects, railQuery]);

  const pinnedRailProjects = useMemo(
    () => railProjects.filter((p) => Boolean(p.pinned)),
    [railProjects],
  );
  const recentRailProjects = useMemo(
    () => railProjects.filter((p) => !p.pinned),
    [railProjects],
  );

  const filteredPickerProjects = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return q
      ? sortedVisibleProjects.filter((p) => p.name.toLowerCase().includes(q))
      : sortedVisibleProjects;
  }, [sortedVisibleProjects, pickerQuery]);

  useEffect(() => {
    setPickerActiveIdx(-1);
  }, [pickerQuery, pickerOpen]);

  useEffect(() => {
    const maxIdx = filteredPickerProjects.length;
    setPickerActiveIdx((prev) => (prev > maxIdx ? maxIdx : prev));
  }, [filteredPickerProjects.length]);

  useEffect(() => {
    if (!pickerOpen || pickerActiveIdx < 0) return;
    const activeId =
      pickerActiveIdx === 0
        ? "cc-picker-opt-all"
        : filteredPickerProjects[pickerActiveIdx - 1]
          ? `cc-picker-opt-${filteredPickerProjects[pickerActiveIdx - 1]!.projectId}`
          : null;
    if (!activeId || typeof document === "undefined") return;
    const el = document.getElementById(activeId);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [pickerOpen, pickerActiveIdx, filteredPickerProjects]);

  const handleToggleRailCollapsed = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("cc_rail_collapsed", next ? "1" : "0");
        }
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  };

  const handleToggleProjectPin = async (projectId: string, pinned: boolean) => {
    try {
      const res = await rpc.call("updateProjectPinOrder", { projectId, pinned });
      applySnapshot(res.snapshot);
      toast.success(
        pinned
          ? ar
            ? "تم تثبيت المشروع — يمكنك سحبه لترتيبه"
            : "Project pinned — drag to reorder"
          : ar
            ? "تم إلغاء تثبيت المشروع"
            : "Project unpinned",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    }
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
      toast.error(String(err).slice(0, 100));
    } finally {
      pinOrderInFlightRef.current = false;
      if (reqId === pinOrderReqIdRef.current || !pendingPinOrderRef.current) {
        setOptimisticPinOrder(null);
      }
    }
  };

  const handleMovePinnedByKey = (projectId: string, delta: -1 | 1) => {
    const visibleIdx = pinnedRailProjects.findIndex((p) => p.projectId === projectId);
    const nextVisibleIdx = visibleIdx + delta;
    if (visibleIdx === -1 || nextVisibleIdx < 0 || nextVisibleIdx >= pinnedRailProjects.length) return;
    const neighborId = pinnedRailProjects[nextVisibleIdx]!.projectId;
    // Operate on the FULL pinned list so filtering in railQuery never pulls hidden pins out of order.
    const allPinnedIds = sortedVisibleProjects.filter((p) => p.pinned).map((p) => p.projectId);
    if (!allPinnedIds.includes(projectId) || !allPinnedIds.includes(neighborId)) return;
    const nextIds = allPinnedIds.filter((id) => id !== projectId);
    const neighborIdx = nextIds.indexOf(neighborId);
    if (neighborIdx === -1) return;
    nextIds.splice(delta === 1 ? neighborIdx + 1 : neighborIdx, 0, projectId);
    void handleReorderPinned(nextIds);
  };

  const handleDropPinned = (
    targetId: string,
    position: "before" | "after",
    draggedIdOverride?: string,
  ) => {
    const sourceId = draggingPinnedId || draggedIdOverride || null;
    setDraggingPinnedId(null);
    setDropTarget(null);
    if (!sourceId || sourceId === targetId) return;
    // Per Decision 1.b, only reorder among already-pinned projects.
    const allPinnedIds = sortedVisibleProjects.filter((p) => p.pinned).map((p) => p.projectId);
    const srcIdx = allPinnedIds.indexOf(sourceId);
    if (srcIdx === -1 || !allPinnedIds.includes(targetId)) return;
    const nextIds = allPinnedIds.filter((id) => id !== sourceId);
    const targetIdx = nextIds.indexOf(targetId);
    if (targetIdx === -1) return;
    nextIds.splice(position === "after" ? targetIdx + 1 : targetIdx, 0, sourceId);
    void handleReorderPinned(nextIds);
  };

  const loadHiddenProjects = async () => {
    setLoadingHidden(true);
    try {
      const res = await rpc.call("listHiddenCloudroomProjects", null);
      setHiddenProjects(res.projects);
    } catch {
      toast.error(ar ? "تعذّر تحميل المشاريع المخفية" : "Could not load hidden projects");
    } finally {
      setLoadingHidden(false);
    }
  };

  const handleToggleHiddenProjects = () => {
    const next = !showHiddenProjects;
    setShowHiddenProjects(next);
    if (next) {
      void loadHiddenProjects();
    }
  };

  const handleRestoreHiddenProject = async (projectId: string, name: string) => {
    try {
      const res = await rpc.call("manageCloudroomProject", {
        projectId,
        hidden: false,
      });
      applySnapshot(res.snapshot);
      setHiddenProjects((prev) => prev.filter((p) => p.id !== projectId));
      toast.success(ar ? `تمت استعادة المشروع: ${name}` : `Restored project: ${name}`);
    } catch {
      toast.error(ar ? "تعذّرت استعادة المشروع" : "Could not restore project");
    }
  };

  const handleHideProject = async (project: ProjectProfile) => {
    setProjectCardMenuId(null);
    try {
      const res = await rpc.call("manageCloudroomProject", {
        projectId: project.projectId,
        hidden: true,
      });
      applySnapshot(res.snapshot);
      if (selectedProjectId === project.projectId) {
        void focusProject(null);
      }
      if (showHiddenProjects) {
        void loadHiddenProjects();
      }
      toast.success(
        ar
          ? `تم إخفاء المشروع ${project.name} دون حذف محادثاته`
          : `Hidden ${project.name} (threads preserved)`,
      );
    } catch {
      toast.error(ar ? "تعذّر إخفاء المشروع" : "Could not hide project");
    }
  };

  const handleOpenProjectDir = async (project: ProjectProfile) => {
    setProjectCardMenuId(null);
    try {
      const res = await rpc.call("openProjectDirectory", {
        projectId: project.projectId,
      });
      if (!res.ok) {
        toast.error(res.error || (ar ? "تعذّر فتح المجلد" : "Could not open folder"));
      }
    } catch {
      toast.error(ar ? "تعذّر فتح المجلد" : "Could not open folder");
    }
  };

  const handleCopyProjectPath = async (project: ProjectProfile) => {
    setProjectCardMenuId(null);
    if (!project.sourcePath) return;
    const ok = await copyTextToClipboard(project.sourcePath);
    if (ok) {
      toast.success(ar ? "تم نسخ مسار المجلد" : "Directory path copied");
    } else {
      toast.error(ar ? "تعذّر نسخ المسار" : "Could not copy path");
    }
  };

  const renderProjectCardMenu = (project: ProjectProfile) => {
    const otherProjects = visibleProjects.filter(
      (p) => p.projectId !== project.projectId,
    );
    const autonomyLabels: Record<AutonomyMode, string> = ar
      ? {
          supervised: "إشراف كامل",
          autopilot_gated: "طيار آلي + بوابات",
          full_autonomous: "استقلالية كاملة",
        }
      : {
          supervised: "Supervised",
          autopilot_gated: "Autopilot + Gates",
          full_autonomous: "Full Auto",
        };
    const menuOpen = projectCardMenuId === project.projectId;
    const showingCopy = copyModelsForId === project.projectId;
    return (
      <Popover.Root
        open={menuOpen}
        onOpenChange={(open) => {
          setProjectCardMenuId(open ? project.projectId : null);
          if (!open) setCopyModelsForId(null);
        }}
      >
        <Popover.Trigger asChild>
          <button
            type="button"
            className="cc-btn cc-icon-btn-sm cc-project-card-menu-btn"
            aria-label={ar ? `خيارات المشروع ${project.name}` : `Project options for ${project.name}`}
            aria-expanded={menuOpen}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="cc-popover cc-project-card-menu-pop"
            align="end"
            sideOffset={6}
            collisionPadding={12}
            dir={ar ? "rtl" : "ltr"}
          >
            <div className="cc-popover-menu">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => {
                  setProjectCardMenuId(null);
                  setProjectModal({ mode: "edit", project });
                }}
              >
                {ar ? "تعديل المشروع (الاسم / المجلد / Git)" : "Edit project (name / folder / Git)"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={!project.sourcePath}
                onClick={() => void handleOpenProjectDir(project)}
              >
                {ar ? "فتح المجلد" : "Open folder"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={!project.sourcePath}
                onClick={() => void handleCopyProjectPath(project)}
              >
                {ar ? "نسخ المسار" : "Copy path"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => {
                  setProjectCardMenuId(null);
                  void rpc
                    .call("pauseOrResumeProject", {
                      projectId: project.projectId,
                      paused: !project.pausedByOwner,
                    })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(
                        !project.pausedByOwner
                          ? ar
                            ? `تم إيقاف ${project.name} مؤقتاً`
                            : `Paused ${project.name}`
                          : ar
                            ? `تم استئناف ${project.name}`
                            : `Resumed ${project.name}`,
                      );
                    })
                    .catch(() =>
                      toast.error(ar ? "تعذّر تحديث الحالة" : "Could not update state"),
                    );
                }}
              >
                {project.pausedByOwner
                  ? ar
                    ? "استئناف"
                    : "Resume"
                  : ar
                    ? "إيقاف مؤقت"
                    : "Pause"}
              </button>
            </div>

            <div className="cc-popover-divider" />

            <div className="cc-section-block">
              <span className="cc-label">{ar ? "مستوى الاستقلالية" : "Autonomy"}</span>
              <div className="cc-chip-row">
                {AUTONOMY_MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={project.autonomyMode === m}
                    onClick={() => {
                      setProjectCardMenuId(null);
                      void rpc
                        .call("setProjectAutonomy", {
                          projectId: project.projectId,
                          autonomyMode: m,
                        })
                        .then((res) => {
                          applySnapshot(res.snapshot);
                          toast.success(
                            ar
                              ? `تم تحديث الاستقلالية إلى: ${autonomyLabels[m]}`
                              : `Autonomy set to: ${autonomyLabels[m]}`,
                          );
                        })
                        .catch(() =>
                          toast.error(ar ? "تعذّر تغيير الاستقلالية" : "Could not update autonomy"),
                        );
                    }}
                  >
                    {autonomyLabels[m]}
                  </button>
                ))}
              </div>
            </div>

            {otherProjects.length > 0 ? (
              <>
                <div className="cc-popover-divider" />
                <div className="cc-popover-menu">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-expanded={showingCopy}
                    onClick={() =>
                      setCopyModelsForId(showingCopy ? null : project.projectId)
                    }
                  >
                    {ar ? "نسخ إعدادات النماذج من..." : "Copy model config from..."}
                  </button>
                  {showingCopy ? (
                    <div className="cc-project-copy-list">
                      {otherProjects.map((src) => (
                        <button
                          key={src.projectId}
                          type="button"
                          className="cc-btn cc-btn-sm"
                          onClick={() => {
                            setProjectCardMenuId(null);
                            setCopyModelsForId(null);
                            void rpc
                              .call("copyProjectModels", {
                                fromProjectId: src.projectId,
                                toProjectId: project.projectId,
                              })
                              .then((res) => {
                                applySnapshot(res.snapshot);
                                toast.success(
                                  ar
                                    ? `تم نسخ إعدادات النماذج من ${src.name}`
                                    : `Copied model config from ${src.name}`,
                                );
                              })
                              .catch(() =>
                                toast.error(ar ? "تعذّر نسخ الإعدادات" : "Could not copy config"),
                              );
                          }}
                        >
                          <bdi dir="auto">{src.name}</bdi>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}

            <div className="cc-popover-divider" />

            <div className="cc-popover-menu">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => {
                  setProjectCardMenuId(null);
                  setMergeModal({ sourceProjectId: project.projectId });
                }}
              >
                {ar ? "دمج مع مشروع آخر..." : "Merge into another project..."}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => void handleHideProject(project)}
              >
                {ar ? "إخفاء المشروع" : "Hide project"}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-danger"
                onClick={() => {
                  setProjectCardMenuId(null);
                  setProjectModal({ mode: "delete", project });
                }}
              >
                {ar ? "حذف نهائي..." : "Delete permanently..."}
              </button>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    );
  };

  const openInspector = (target: InspectorTarget) => {
    setInspectedTarget(target);
    appPanel?.openFixedTab({
      surface: { kind: "current" },
      tab: INSPECTOR_TAB,
      target: {
        ...(target.taskId !== undefined ? { taskId: target.taskId } : {}),
        ...(target.seatId !== undefined ? { seatId: target.seatId } : {}),
      },
    });
  };

  const openGmTab = (
    scope?: string | null,
    opts?: { autoStart?: boolean },
  ) => {
    if (scope === undefined) {
      setGmChatScope(null);
      setGmAutoStartProjectId(null);
    } else if (scope === null || scope === "executive") {
      setGmChatScope("executive");
      setGmAutoStartProjectId(null);
    } else {
      setGmChatScope(scope);
      setGmAutoStartProjectId(opts?.autoStart ? scope : null);
    }
    appPanel?.openFixedTab({
      surface: { kind: "current" },
      tab: GM_TAB,
    });
  };

  const focusProject = async (
    projectId: string | null,
    targetTab?: "focus" | "plan",
  ) => {
    const reqSeq = ++focusReqSeqRef.current;
    setSelectedProjectId(projectId);
    if (targetTab === "plan") {
      setPlanView("list");
      setActiveTab("plan");
    } else if (targetTab === "focus") {
      setActiveTab("focus");
    }
    try {
      const res = await rpc.call("focusGmProject", { projectId });
      if (reqSeq === focusReqSeqRef.current) {
        applySnapshot(res.snapshot, { source: "rpc" });
      }
    } catch {
      // Keep local selection even if RPC hiccups.
    }
  };

  const openProjectFromCard = async (project: ProjectProfile) => {
    const roll = computeProjectProgress(
      project.projectId,
      snapshot.tasks,
      snapshot.subtasks,
    );
    const hasSetup = Boolean(project.ultimateGoal.trim()) || roll.totalTasks > 0;
    await focusProject(project.projectId, hasSetup ? "focus" : "plan");
  };

  const handleSyncProjects = async () => {
    setSyncing(true);
    try {
      const res = await rpc.call("syncCloudroomProjects", null);
      applySnapshot(res.snapshot);
      toast.success(
        ar ? `تمت مزامنة ${res.syncedCount} مشروعاً` : `Synced ${res.syncedCount} projects`,
      );
    } catch {
      toast.error(ar ? "تعذّرت المزامنة" : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };

  const handleSetLocale = (next: "ar" | "en") => {
    if (next === locale) return;
    setLocalLocale(next);
    void rpc
      .call("setLocale", { locale: next })
      .then((res) => applySnapshot(res.snapshot))
      .catch(() => undefined);
  };

  const handleToggleLocale = () => {
    handleSetLocale(ar ? "en" : "ar");
  };

  const focusBadgeCount =
    summary.humanEscalations +
    summary.review +
    summary.orphanedBlocked +
    summary.openDecisions +
    summary.humanSteps;

  useEffect(() => {
    if (typeof document === "undefined") return;
    const prev = document.title;
    if (focusBadgeCount > 0) {
      document.title = `(${focusBadgeCount}) Command Center`;
    }
    return () => {
      document.title = prev;
    };
  }, [focusBadgeCount]);

  const navItems: Array<{ id: BoardTabId; label: string; badge: number }> = [
    {
      id: "focus",
      label: ar ? "الآن" : "Focus",
      badge: focusBadgeCount,
    },
    { id: "projects", label: ar ? "المشاريع" : "Projects", badge: 0 },
    { id: "plan", label: ar ? "الخطة" : "Plan", badge: 0 },
  ];

  const isOvernightActive = Boolean(snapshot.overnightMission?.active);
  useSyncOvernightBodyDataset(isOvernightActive);

  return (
    <div
      className={isOvernightActive ? "cc-shell cc-theme-overnight" : "cc-shell"}
      data-overnight={isOvernightActive ? "true" : "false"}
      dir={ar ? "rtl" : "ltr"}
    >
      {/* Persistent App Header */}
      <header className="cc-app-header">
        <div className="cc-header-primary">
          <div className="cc-brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="9" />
              <polygon points="10,10 16,8 14,14 8,16" fill="currentColor" />
            </svg>
          </div>

          <Popover.Root
            open={pickerOpen}
            onOpenChange={(open) => {
              setPickerOpen(open);
              if (!open) setPickerQuery("");
            }}
          >
            <Popover.Trigger asChild>
              <button
                type="button"
                className="cc-btn cc-project-picker-trigger"
                aria-label={ar ? "تصفية المشروع" : "Project scope"}
                aria-expanded={pickerOpen}
              >
                {selectedProject ? (
                  <>
                    <ProjectAvatar
                      projectId={selectedProject.projectId}
                      name={selectedProject.name}
                      size="xs"
                    />
                    <span className="cc-project-picker-label" dir="auto">
                      {selectedProject.name}
                    </span>
                  </>
                ) : (
                  <span className="cc-project-picker-label">
                    {ar
                      ? `جميع المشاريع (${visibleProjects.length})`
                      : `All Projects (${visibleProjects.length})`}
                  </span>
                )}
                <span aria-hidden="true" className="cc-picker-caret">▾</span>
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                className="cc-popover cc-project-picker-pop"
                align="start"
                sideOffset={8}
                collisionPadding={12}
                dir={ar ? "rtl" : "ltr"}
              >
                <input
                  type="search"
                  className="cc-input"
                  role="combobox"
                  aria-expanded={pickerOpen}
                  aria-controls="cc-picker-listbox"
                  aria-activedescendant={
                    pickerActiveIdx === 0
                      ? "cc-picker-opt-all"
                      : pickerActiveIdx > 0 && filteredPickerProjects[pickerActiveIdx - 1]
                        ? `cc-picker-opt-${filteredPickerProjects[pickerActiveIdx - 1]!.projectId}`
                        : undefined
                  }
                  dir={resolveTextDir(pickerQuery, locale)}
                  placeholder={ar ? "ابحث في المشاريع..." : "Search projects..."}
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  onKeyDown={(e) => {
                    const total = filteredPickerProjects.length + 1;
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setPickerActiveIdx((prev) => (prev + 1) % total);
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setPickerActiveIdx((prev) => (prev <= 0 ? total - 1 : prev - 1));
                    } else if (e.key === "Enter") {
                      if (pickerActiveIdx >= 0) {
                        e.preventDefault();
                        setPickerOpen(false);
                        setPickerQuery("");
                        if (pickerActiveIdx === 0) {
                          void focusProject(null);
                        } else {
                          const target = filteredPickerProjects[pickerActiveIdx - 1];
                          if (target) void focusProject(target.projectId);
                        }
                      } else if (pickerQuery.trim() && filteredPickerProjects.length > 0) {
                        e.preventDefault();
                        setPickerOpen(false);
                        setPickerQuery("");
                        void focusProject(filteredPickerProjects[0]!.projectId);
                      }
                    } else if (e.key === "Escape") {
                      setPickerOpen(false);
                      setPickerQuery("");
                    }
                  }}
                />
                <div
                  ref={pickerListRef}
                  id="cc-picker-listbox"
                  className="cc-picker-list"
                  role="listbox"
                  aria-label={ar ? "المشاريع" : "Projects"}
                >
                  <button
                    id="cc-picker-opt-all"
                    type="button"
                    role="option"
                    aria-selected={selectedProjectId === null}
                    className={
                      selectedProjectId === null || pickerActiveIdx === 0
                        ? `cc-rail-item${selectedProjectId === null ? " cc-rail-active" : ""}${pickerActiveIdx === 0 ? " cc-rail-kbd-focus" : ""}`
                        : "cc-rail-item"
                    }
                    onClick={() => {
                      setPickerOpen(false);
                      setPickerQuery("");
                      void focusProject(null);
                    }}
                  >
                    <span className="cc-rail-name">
                      {ar ? "جميع المشاريع" : "All Projects"}
                    </span>
                    <span className="cc-meta-chip cc-ltr-num">
                      {visibleProjects.length}
                    </span>
                  </button>
                  {filteredPickerProjects.map((p, idx) => {
                    const pRoll = computeProjectProgress(
                      p.projectId,
                      snapshot.tasks,
                      snapshot.subtasks,
                    );
                    const pOpenDecs = snapshot.decisions.filter(
                      (d) => d.status === "open" && d.projectId === p.projectId,
                    ).length;
                    const pReviewOwner = snapshot.tasks.filter(
                      (t) =>
                        t.projectId === p.projectId &&
                        t.stage === "review" &&
                        t.reviewLane === "owner",
                    ).length;
                    const pHumanEsc = snapshot.escalations.filter(
                      (e) => e.level === "human" && e.projectId === p.projectId,
                    ).length;
                    const pAlert = pOpenDecs + pReviewOwner + pHumanEsc;
                    const pAct = projectActivityById.get(p.projectId) ?? 0;
                    const isKbd = pickerActiveIdx === idx + 1;
                    const isRunning = runningProjectIds.has(p.projectId);
                    return (
                      <button
                        key={p.projectId}
                        id={`cc-picker-opt-${p.projectId}`}
                        type="button"
                        role="option"
                        aria-selected={selectedProjectId === p.projectId}
                        className={`cc-rail-item${selectedProjectId === p.projectId ? " cc-rail-active" : ""}${isKbd ? " cc-rail-kbd-focus" : ""}`}
                        style={
                          {
                            "--cc-proj-accent": projectAccentHex(p.name),
                          } as React.CSSProperties
                        }
                        onClick={() => {
                          setPickerOpen(false);
                          setPickerQuery("");
                          void focusProject(p.projectId);
                        }}
                      >
                        <span className="cc-rail-id">
                          <ProjectAvatar
                            projectId={p.projectId}
                            name={p.name}
                            size="xs"
                          />
                          <span className="cc-rail-name" dir={resolveTextDir(p.name, locale)}>
                            {p.name}
                          </span>
                          {p.pinned ? (
                            <span className="cc-rail-pin-mark" aria-label={ar ? "مثبّت" : "Pinned"}>
                              <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <path d="M16 3l5 5-2 2-2-1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4-1-2 2-2z" />
                              </svg>
                            </span>
                          ) : null}
                        </span>
                        {pAlert > 0 ? (
                          <span className="cc-nav-badge cc-ltr-num">{pAlert}</span>
                        ) : isRunning ? (
                          <span className="cc-rail-metric">
                            <span className="cc-rail-live-dot" aria-hidden="true" />
                            <span className="cc-prog-caption cc-ltr-num">{pRoll.verifiedPct}%</span>
                          </span>
                        ) : pRoll.totalTasks > 0 ? (
                          <span className="cc-prog-caption cc-ltr-num">
                            {pRoll.verifiedPct}%
                          </span>
                        ) : (
                          <span className="cc-rail-time cc-ltr-num">
                            {formatCompactRelativeActivity(pAct, locale)}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>

          <AwarenessBellPopover
            locale={locale}
            pendingItems={pendingOwnerBellItems}
            onOpenItem={(item) => {
              if (item.kind === "harness" && !item.taskId && !item.projectId) {
                setActiveTab("settings");
              } else if (item.kind === "escalation" && item.projectId) {
                void focusProject(item.projectId, "focus");
                if (item.taskId) openInspector({ taskId: item.taskId });
              } else if (item.taskId) {
                if (item.projectId) void focusProject(item.projectId);
                openInspector({ taskId: item.taskId });
              } else if (item.projectId) {
                void focusProject(item.projectId, "focus");
              }
            }}
          />

          {selectedProject ? (
            <button
              type="button"
              className="cc-btn cc-btn-primary cc-btn-gm-proj"
              style={{ "--cc-proj-accent": projectAccentHex(selectedProject.name) } as React.CSSProperties}
              onClick={() => openGmTab()}
            >
              <span>
                <bdi dir="ltr">GM — {selectedProject.name}</bdi>
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="cc-btn cc-btn-gm-exec"
              onClick={() => openGmTab()}
            >
              <ExecutiveCrownIcon />
              <span>{ar ? "GM التنفيذي" : "Executive GM"}</span>
            </button>
          )}

          <button
            type="button"
            className="cc-btn cc-palette-trigger"
            aria-label={ar ? "لوحة الأوامر السريعة (Ctrl+K)" : "Open Command Palette (Ctrl+K)"}
            aria-keyshortcuts="Control+K Meta+K"
            onClick={() => setPaletteOpen(true)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <span className="cc-palette-kbd cc-ltr-num">Ctrl+K</span>
          </button>

          <OvernightHeaderControl
            snapshot={snapshot}
            selectedProjectId={selectedProjectId}
            locale={locale}
            onOpenEscalation={(taskId) => openInspector({ taskId })}
          />

          <Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
            <Popover.Trigger asChild>
              <button
                type="button"
                className="cc-btn cc-icon-btn"
                aria-label={ar ? "المزيد من الإجراءات" : "More actions"}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="5" cy="12" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="19" cy="12" r="2" />
                </svg>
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
                <div className="cc-popover-menu">
                  <button
                    type="button"
                    className="cc-btn"
                    disabled={syncing}
                    onClick={() => void handleSyncProjects()}
                  >
                    {syncing
                      ? ar
                        ? "جاري المزامنة..."
                        : "Syncing..."
                      : ar
                        ? "مزامنة المشاريع"
                        : "Sync projects"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn"
                    onClick={handleToggleLocale}
                  >
                    {ar ? "Switch to English" : "التبديل للعربية"}
                  </button>
                </div>

                <div className="cc-popover-divider" />

                <div className="cc-section-block">
                  <span className="cc-popover-title">
                    {ar ? "استضافة اللوحة (*.cloudroom.page)" : "Host Board (*.cloudroom.page)"}
                  </span>

                  {!sitesStatus?.enabled ? (
                    <>
                      <p className="cc-item-notes">
                        {ar
                          ? "فعّل إضافة Sites & files أولاً لاستضافة مركز القيادة كموقع مستقل."
                          : "Activate Sites & files first to host this board on *.cloudroom.page."}
                      </p>
                      <button
                        type="button"
                        className="cc-btn cc-btn-primary"
                        onClick={() =>
                          void rpc
                            .call("enableSitesPlugin", null)
                            .then((res) => {
                              setSitesStatus({ installed: true, enabled: res.enabled, status: res.status });
                              if (res.enabled) toast.success(ar ? "تم تفعيل Sites & files" : "Sites & files activated");
                            })
                            .catch(() => toast.error(ar ? "تعذّر تفعيل Sites & files" : "Could not activate Sites & files"))
                        }
                      >
                        {ar ? "تفعيل Sites & files" : "Activate Sites & files"}
                      </button>
                    </>
                  ) : (
                    <>
                      <input
                        type="text"
                        className="cc-input"
                        aria-label={ar ? "اسم النطاق الفرعي" : "Site slug"}
                        value={siteSlug}
                        onChange={(e) => setSiteSlug(e.target.value)}
                      />
                      <label className="cc-checkbox-row">
                        <input
                          type="checkbox"
                          checked={sitePublic}
                          onChange={(e) => setSitePublic(e.target.checked)}
                        />
                        <span>{ar ? "عام (Public) — الافتراضي خاص" : "Public (default is private)"}</span>
                      </label>
                      <button
                        type="button"
                        className="cc-btn cc-btn-primary"
                        disabled={deploying}
                        onClick={() => {
                          setDeploying(true);
                          void rpc
                            .call("publishBoardSite", { slug: siteSlug, isPublic: sitePublic })
                            .then((res) => {
                              applySnapshot(res.snapshot);
                              if (res.ok && res.url) {
                                toast.success(ar ? "تم نشر الموقع بنجاح" : "Site deployed");
                              } else {
                                toast.error(res.error ?? (ar ? "فشل النشر" : "Deploy failed"));
                              }
                            })
                            .catch(() => toast.error(ar ? "تعذّر النشر" : "Deploy failed"))
                            .finally(() => setDeploying(false));
                        }}
                      >
                        {deploying
                          ? ar
                            ? "جاري النشر..."
                            : "Deploying..."
                          : ar
                            ? "نشر على cloudroom.page"
                            : "Deploy to cloudroom.page"}
                      </button>
                    </>
                  )}

                  {snapshot.publishedSite ? (
                    <div className="cc-mini-card">
                      <span className="cc-meta-chip">
                        {snapshot.publishedSite.isPublic ? "Public" : "Private"}
                      </span>
                      <UrlLink href={snapshot.publishedSite.url} className="cc-site-link">
                        {snapshot.publishedSite.url}
                      </UrlLink>
                    </div>
                  ) : null}

                  {selectedProject ? (
                    <label className="cc-checkbox-row">
                      <input
                        type="checkbox"
                        checked={selectedProject.autoPublishSiteOnMilestone}
                        onChange={(e) =>
                          void rpc
                            .call("setProjectAutonomy", {
                              projectId: selectedProject.projectId,
                              autoPublishSiteOnMilestone: e.target.checked,
                            })
                            .then((res) => applySnapshot(res.snapshot))
                        }
                      />
                      <span>
                        {ar
                          ? "تحديث الموقع تلقائياً عند كل معلم"
                          : "Auto-refresh site on milestone close"}
                      </span>
                    </label>
                  ) : null}
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        </div>

        <nav className="cc-segmented-nav" role="tablist" aria-label={ar ? "أقسام اللوحة" : "Board sections"}>
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              className="cc-nav-pill"
              aria-selected={activeTab === item.id}
              onClick={() => setActiveTab(item.id)}
            >
              <NavIcon kind={item.id} />
              <span>{item.label}</span>
              {item.badge > 0 ? (
                <span
                  className={
                    item.id === "focus"
                      ? "cc-nav-badge cc-ltr-num cc-attention-pulse"
                      : "cc-nav-badge cc-ltr-num"
                  }
                >
                  {item.badge}
                </span>
              ) : null}
            </button>
          ))}
          <SmartHarnessRadarPill
            enabled={snapshot.smartHarnessPolicy?.enabled !== false}
            stats={snapshot.smartHarnessStats}
            providerHealth={snapshot.providerHealth}
            unifiedModelController={snapshot.unifiedModelController}
            locale={locale}
            onOpenSettings={() => setActiveTab("settings")}
          />
          <button
            type="button"
            role="tab"
            className="cc-nav-pill cc-settings-tab"
            aria-selected={activeTab === "settings"}
            aria-label={ar ? "الإعدادات" : "Settings"}
            onClick={() => setActiveTab("settings")}
          >
            <NavIcon kind="settings" />
          </button>
        </nav>
      </header>

      <AwarenessTopBanner
        locale={locale}
        onOpenItem={(item) => {
          if (item.kind === "harness" && !item.taskId && !item.projectId) {
            setActiveTab("settings");
          } else if (item.kind === "escalation" && item.projectId) {
            void focusProject(item.projectId, "focus");
            if (item.taskId) openInspector({ taskId: item.taskId });
          } else if (item.taskId) {
            if (item.projectId) void focusProject(item.projectId);
            openInspector({ taskId: item.taskId });
          } else if (item.projectId) {
            void focusProject(item.projectId, "focus");
          }
        }}
      />

      {/* Scrollable App Body (responsive rail + dedicated scrolling main viewport) */}
      <div className="cc-app-body">
        <aside
          className={railCollapsed ? "cc-project-rail cc-project-rail-collapsed" : "cc-project-rail"}
          aria-label={ar ? "قائمة المشاريع" : "Projects"}
        >
          <div className="cc-rail-top-row">
            {!railCollapsed ? (
              <input
                type="search"
                className="cc-input cc-grow"
                dir={resolveTextDir(railQuery, locale)}
                placeholder={ar ? "ابحث في المشاريع..." : "Search projects..."}
                value={railQuery}
                onChange={(e) => setRailQuery(e.target.value)}
              />
            ) : null}
            <button
              type="button"
              className="cc-rail-collapse-btn"
              aria-expanded={!railCollapsed}
              aria-label={
                railCollapsed
                  ? ar
                    ? "إظهار قائمة المشاريع"
                    : "Expand projects sidebar"
                  : ar
                    ? "طيّ قائمة المشاريع"
                    : "Collapse projects sidebar"
              }
              title={
                railCollapsed
                  ? ar
                    ? "إظهار القائمة"
                    : "Expand"
                  : ar
                    ? "طيّ القائمة"
                    : "Collapse"
              }
              onClick={handleToggleRailCollapsed}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                {railCollapsed ? (
                  <polyline points={ar ? "15 18 9 12 15 6" : "9 18 15 12 9 6"} />
                ) : (
                  <polyline points={ar ? "9 18 15 12 9 6" : "15 18 9 12 15 6"} />
                )}
              </svg>
            </button>
          </div>
          {!railCollapsed ? (
            <>
              <button
                type="button"
                className={selectedProjectId === null ? "cc-rail-item cc-rail-active" : "cc-rail-item"}
                onClick={() => void focusProject(null)}
              >
                <span className="cc-rail-name">{ar ? "كل المشاريع" : "All projects"}</span>
                <span className="cc-meta-chip cc-ltr-num">{visibleProjects.length}</span>
              </button>
              {(() => {
                const renderRailRow = (project: ProjectProfile, isPinnedSection: boolean) => {
                  const roll = computeProjectProgress(project.projectId, snapshot.tasks, snapshot.subtasks);
                  const openDecs = snapshot.decisions.filter(
                    (d) => d.status === "open" && d.projectId === project.projectId,
                  ).length;
                  const pReviewOwner = snapshot.tasks.filter(
                    (t) =>
                      t.projectId === project.projectId &&
                      t.stage === "review" &&
                      t.reviewLane === "owner",
                  ).length;
                  const pHumanEsc = snapshot.escalations.filter(
                    (e) => e.level === "human" && e.projectId === project.projectId,
                  ).length;
                  const alertCount = openDecs + pReviewOwner + pHumanEsc;
                  const activityTs = projectActivityById.get(project.projectId) ?? 0;
                  const isRunning = runningProjectIds.has(project.projectId);
                  const isActive = selectedProjectId === project.projectId;
                  const isDragging = draggingPinnedId === project.projectId;
                  const isDropBefore =
                    dropTarget?.projectId === project.projectId && dropTarget.position === "before";
                  const isDropAfter =
                    dropTarget?.projectId === project.projectId && dropTarget.position === "after";
                  const rowCls = [
                    "cc-rail-row",
                    "cc-rail-accent",
                    isActive ? "cc-rail-active" : "",
                    isPinnedSection ? "cc-rail-row-pinned" : "",
                    isDragging ? "cc-rail-dragging" : "",
                    isDropBefore ? "cc-rail-drop-before" : "",
                    isDropAfter ? "cc-rail-drop-after" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");

                  return (
                    <div
                      key={project.projectId}
                      className={rowCls}
                      data-project-id={project.projectId}
                      data-pinned={isPinnedSection ? "true" : "false"}
                      draggable={isPinnedSection}
                      style={
                        {
                          "--cc-proj-accent": projectAccentHex(project.name),
                        } as React.CSSProperties
                      }
                      onDragStart={
                        isPinnedSection
                          ? (e) => {
                              setDraggingPinnedId(project.projectId);
                              e.dataTransfer.effectAllowed = "move";
                              try {
                                e.dataTransfer.setData("text/plain", project.projectId);
                              } catch {
                                // Ignore in synthetic test environments.
                              }
                            }
                          : undefined
                      }
                      onDragOver={
                        isPinnedSection
                          ? (e) => {
                              if (!draggingPinnedId || draggingPinnedId === project.projectId) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos: "before" | "after" =
                                e.clientY >= rect.top + rect.height / 2 ? "after" : "before";
                              setDropTarget({ projectId: project.projectId, position: pos });
                            }
                          : undefined
                      }
                      onDragLeave={
                        isPinnedSection
                          ? (e) => {
                              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                setDropTarget((prev) =>
                                  prev?.projectId === project.projectId ? null : prev,
                                );
                              }
                            }
                          : undefined
                      }
                      onDrop={
                        isPinnedSection
                          ? (e) => {
                              e.preventDefault();
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos: "before" | "after" =
                                dropTarget?.projectId === project.projectId
                                  ? dropTarget.position
                                  : e.clientY >= rect.top + rect.height / 2
                                    ? "after"
                                    : "before";
                              let draggedFallback = "";
                              try {
                                draggedFallback = e.dataTransfer.getData("text/plain") || "";
                              } catch {
                                draggedFallback = "";
                              }
                              handleDropPinned(project.projectId, pos, draggedFallback);
                            }
                          : undefined
                      }
                      onDragEnd={
                        isPinnedSection
                          ? () => {
                              setDraggingPinnedId(null);
                              setDropTarget(null);
                            }
                          : undefined
                      }
                      onKeyDown={
                        isPinnedSection
                          ? (e) => {
                              if (!e.altKey) return;
                              if (e.key === "ArrowUp") {
                                e.preventDefault();
                                handleMovePinnedByKey(project.projectId, -1);
                              } else if (e.key === "ArrowDown") {
                                e.preventDefault();
                                handleMovePinnedByKey(project.projectId, 1);
                              }
                            }
                          : undefined
                      }
                    >
                      {isPinnedSection ? (
                        <span
                          className="cc-rail-grip"
                          aria-hidden="true"
                          title={ar ? "اسحب لإعادة الترتيب" : "Drag to reorder"}
                        >
                          <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor">
                            <circle cx="2.5" cy="2.5" r="1.2" />
                            <circle cx="7.5" cy="2.5" r="1.2" />
                            <circle cx="2.5" cy="7" r="1.2" />
                            <circle cx="7.5" cy="7" r="1.2" />
                            <circle cx="2.5" cy="11.5" r="1.2" />
                            <circle cx="7.5" cy="11.5" r="1.2" />
                          </svg>
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="cc-rail-select"
                        onClick={() =>
                          void focusProject(
                            project.projectId,
                            activeTab === "projects" ? "focus" : undefined,
                          )
                        }
                      >
                        <span className="cc-rail-id">
                          <ProjectAvatar
                            projectId={project.projectId}
                            name={project.name}
                            size="xs"
                          />
                          <span className="cc-rail-name" dir={resolveTextDir(project.name, locale)}>
                            {project.name}
                          </span>
                        </span>
                        {alertCount > 0 ? (
                          <span className="cc-nav-badge cc-ltr-num">{alertCount}</span>
                        ) : isRunning ? (
                          <span className="cc-rail-metric">
                            <span className="cc-rail-live-dot" aria-hidden="true" />
                            <span className="cc-prog-caption cc-ltr-num">{roll.verifiedPct}%</span>
                          </span>
                        ) : roll.totalTasks > 0 ? (
                          <span className="cc-prog-caption cc-ltr-num">{roll.verifiedPct}%</span>
                        ) : (
                          <span className="cc-rail-time cc-ltr-num">
                            {formatCompactRelativeActivity(activityTs, locale)}
                          </span>
                        )}
                      </button>
                      <button
                        type="button"
                        className={isPinnedSection ? "cc-rail-pin-btn cc-rail-pin-active" : "cc-rail-pin-btn"}
                        aria-pressed={isPinnedSection}
                        aria-label={
                          isPinnedSection
                            ? ar
                              ? `إلغاء تثبيت ${project.name}`
                              : `Unpin ${project.name}`
                            : ar
                              ? `تثبيت ${project.name}`
                              : `Pin ${project.name}`
                        }
                        title={
                          isPinnedSection
                            ? ar
                              ? "إلغاء التثبيت (يعود للترتيب التلقائي)"
                              : "Unpin (return to activity sort)"
                            : ar
                              ? "تثبيت المشروع في الأعلى لترتيبه يدوياً"
                              : "Pin to top to reorder manually"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleToggleProjectPin(project.projectId, !isPinnedSection);
                        }}
                      >
                        <svg
                          width="12"
                          height="12"
                          viewBox="0 0 24 24"
                          fill={isPinnedSection ? "currentColor" : "none"}
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M16 3l5 5-2 2-2-1-4 4 1 5-2 2-4-4-5 5-1-1 5-5-4-4 2-2 5 1 4-4-1-2 2-2z" />
                        </svg>
                      </button>
                    </div>
                  );
                };

                return (
                  <>
                    {pinnedRailProjects.length > 0 ? (
                      <div className="cc-rail-section" role="group" aria-label={ar ? "المشاريع المثبّتة" : "Pinned projects"}>
                        <div className="cc-rail-section-label">
                          {ar ? "مثبّتة" : "Pinned"}
                        </div>
                        {pinnedRailProjects.map((project) => renderRailRow(project, true))}
                      </div>
                    ) : null}
                    {recentRailProjects.length > 0 ? (
                      <div className="cc-rail-section" role="group" aria-label={ar ? "الأحدث نشاطاً" : "Recent projects"}>
                        {pinnedRailProjects.length > 0 ? (
                          <div className="cc-rail-section-label">
                            {ar ? "الأحدث نشاطاً" : "Recent"}
                          </div>
                        ) : null}
                        {recentRailProjects.map((project) => renderRailRow(project, false))}
                      </div>
                    ) : null}
                  </>
                );
              })()}
            </>
          ) : null}
        </aside>

        <main className="cc-app-main">
          {/* 0. Focus Cockpit (الآن) */}
          {activeTab === "focus" ? (
            <>
              <VelocityPulseStrip
                snapshot={snapshot}
                locale={locale}
                onInspectTask={(taskId) => openInspector({ taskId })}
              />
              <DeskMonitor
                snapshot={snapshot}
                selectedProject={selectedProject}
                locale={locale}
                onInspectTask={(taskId) => openInspector({ taskId })}
                onSelectProject={(projectId) => void focusProject(projectId, "focus")}
                onOpenProjectGm={(projectId) => openGmTab(projectId, { autoStart: true })}
                onFilterProject={(projectId) => setGmChatScope(projectId ?? "executive")}
              />
            </>
          ) : null}

          {/* 1. Projects (المشاريع) */}
          {activeTab === "projects" ? (
            <section className="cc-panel" aria-label={ar ? "كل المشاريع" : "Portfolio"}>
              <div className="cc-portfolio-bar">
                <input
                  type="search"
                  className="cc-input cc-grow"
                  dir={resolveTextDir(portfolioQuery, locale)}
                  placeholder={ar ? "ابحث باسم المشروع أو هدفه النهائي..." : "Filter by project or ultimate goal..."}
                  value={portfolioQuery}
                  onChange={(e) => setPortfolioQuery(e.target.value)}
                />
                <div className="cc-chip-row">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={portfolioFilter === "all"}
                    onClick={() => setPortfolioFilter("all")}
                  >
                    {ar ? `الكل (${visibleProjects.length})` : `All (${visibleProjects.length})`}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={portfolioFilter === "attention"}
                    onClick={() => setPortfolioFilter("attention")}
                  >
                    {ar ? "تحتاج انتباهك" : "Needs attention"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={portfolioFilter === "nogoal"}
                    onClick={() => setPortfolioFilter("nogoal")}
                  >
                    {ar ? "بلا هدف" : "No goal"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={showHiddenProjects}
                    onClick={handleToggleHiddenProjects}
                  >
                    {ar ? "المخفية" : "Hidden"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => setMergeModal({ sourceProjectId: null })}
                  >
                    {ar ? "دمج مشاريع" : "Merge"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => setProjectModal({ mode: "import_github", project: null })}
                  >
                    {ar ? "استيراد من GitHub" : "Import GitHub"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    onClick={() => setProjectModal({ mode: "create", project: null })}
                  >
                    {ar ? "+ مشروع جديد" : "+ New project"}
                  </button>
                </div>
              </div>

              {showHiddenProjects ? (
                <div className="cc-hidden-projects-box">
                  <div className="cc-row-between">
                    <span className="cc-section-title">
                      {ar ? "المشاريع المخفية" : "Hidden projects"}
                    </span>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => void loadHiddenProjects()}
                      disabled={loadingHidden}
                    >
                      {loadingHidden
                        ? ar
                          ? "جاري التحديث..."
                          : "Refreshing..."
                        : ar
                          ? "تحديث"
                          : "Refresh"}
                    </button>
                  </div>
                  {hiddenProjects.length === 0 ? (
                    <p className="cc-item-notes">
                      {ar ? "لا توجد مشاريع مخفية حالياً." : "No hidden projects right now."}
                    </p>
                  ) : (
                    <div className="cc-hidden-projects-list">
                      {hiddenProjects.map((hp) => (
                        <div key={hp.id} className="cc-hidden-project-row">
                          <div className="cc-ref-file-text">
                            <span className="cc-card-title" dir="auto">{hp.name}</span>
                            {hp.sourcePath ? (
                              <span className="cc-item-notes cc-ltr-num" dir="ltr">
                                {hp.sourcePath}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() => void handleRestoreHiddenProject(hp.id, hp.name)}
                          >
                            {ar ? "استعادة" : "Restore"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {filteredPortfolio.length === 0 ? (
                <div className="cc-empty-state">
                  {visibleProjects.length === 0
                    ? ar
                      ? "لم تتم مزامنة المشاريع بعد. افتح قائمة ⋯ بالأعلى واضغط «مزامنة المشاريع»."
                      : "No projects synced yet. Open the ⋯ menu above and click Sync projects."
                    : ar
                      ? "لا توجد مشاريع مطابقة للتصفية الحالية."
                      : "No projects match the current filter."}
                </div>
              ) : (() => {
                const enriched = filteredPortfolio.map((project) => {
                  const roll = computeProjectProgress(
                    project.projectId,
                    snapshot.tasks,
                    snapshot.subtasks,
                  );
                  const openDecs = snapshot.decisions.filter(
                    (d) => d.status === "open" && d.projectId === project.projectId,
                  ).length;
                  const humanEscCount = snapshot.escalations.filter(
                    (e) => e.level === "human" && e.projectId === project.projectId,
                  ).length;
                  const isActive =
                    Boolean(project.ultimateGoal.trim()) ||
                    roll.totalTasks > 0 ||
                    openDecs > 0 ||
                    humanEscCount > 0;
                  const attentionScore =
                    humanEscCount * 4 + roll.ownerReviewTasks * 3 + roll.blockedTasks * 2 + openDecs;
                  return { project, roll, openDecs, humanEscCount, isActive, attentionScore };
                });

                const activeList = enriched
                  .filter((x) => x.isActive)
                  .sort(
                    (a, b) =>
                      b.attentionScore - a.attentionScore ||
                      b.roll.doingTasks - a.roll.doingTasks ||
                      b.roll.totalTasks - a.roll.totalTasks ||
                      a.project.name.localeCompare(b.project.name),
                  );
                const idleList = enriched
                  .filter((x) => !x.isActive)
                  .sort((a, b) => a.project.name.localeCompare(b.project.name));

                const renderProjectCard = ({
                  project,
                  roll,
                  openDecs,
                  humanEscCount,
                }: (typeof enriched)[number]) => {
                  const activeOverrideCount = snapshot.projectSeatOverrides.filter(
                    (ov) =>
                      ov.projectId === project.projectId &&
                      ov.modelMode !== "inherit",
                  ).length;
                  return (
                    <div
                      key={project.projectId}
                      className="cc-project-card-shell"
                      style={
                        {
                          "--cc-proj-accent": projectAccentHex(project.name),
                        } as React.CSSProperties
                      }
                    >
                      <button
                        type="button"
                        className={
                          selectedProjectId === project.projectId
                            ? "cc-project-card cc-project-card-accent cc-project-card-selected"
                            : "cc-project-card cc-project-card-accent"
                        }
                        onClick={() => void openProjectFromCard(project)}
                      >
                        <span className="cc-card-row cc-row-between cc-project-card-head">
                          <span className="cc-chip-row">
                            <ProjectAvatar
                              projectId={project.projectId}
                              name={project.name}
                              size="md"
                            />
                            <span className="cc-card-title" dir="auto">{project.name}</span>
                          </span>
                          <span className="cc-chip-row">
                            {project.pausedByOwner ? (
                              <span className="cc-pill cc-stage-blocked">
                                {ar ? "متوقف مؤقتاً" : "Paused"}
                              </span>
                            ) : !project.useSwarmByDefault ? (
                              <span className="cc-meta-chip">
                                {ar ? "وكيل واحد" : "Single"}
                              </span>
                            ) : null}
                            <span className="cc-prog-caption cc-ltr-num">
                              {roll.doneTasks}/{roll.totalTasks} ({roll.verifiedPct}%)
                            </span>
                          </span>
                        </span>

                        <span className="cc-card-goal" dir="auto">
                          {project.ultimateGoal || (
                            <span className="cc-muted">
                              {ar ? "لم يُحدد هدف نهائي بعد" : "No ultimate goal set yet"}
                            </span>
                          )}
                        </span>

                        <span
                          className="cc-dual-bar"
                          aria-label={`${roll.verifiedPct}% verified, ${roll.activePct}% active`}
                        >
                          <span className="cc-bar-active" style={{ width: `${roll.activePct}%` }} />
                          <span className="cc-bar-verified" style={{ width: `${roll.verifiedPct}%` }} />
                        </span>

                        <span className="cc-chip-row">
                          {roll.doingTasks > 0 ? (
                            <span className="cc-pill cc-stage-doing">
                              <span className="cc-ltr-num">{roll.doingTasks}</span>{" "}
                              {ar ? "يعمل الآن" : "running"}
                            </span>
                          ) : null}
                          {humanEscCount > 0 ? (
                            <span className="cc-pill cc-stage-blocked">
                              <span className="cc-ltr-num">{humanEscCount}</span>{" "}
                              {ar ? "قرار عاجل" : "urgent"}
                            </span>
                          ) : null}
                          {roll.ownerReviewTasks > 0 ? (
                            <span className="cc-pill cc-stage-review">
                              <span className="cc-ltr-num">{roll.ownerReviewTasks}</span>{" "}
                              {ar ? "بانتظارك" : "needs you"}
                            </span>
                          ) : null}
                          {roll.gmReviewTasks > 0 ? (
                            <span className="cc-pill cc-stage-gm-review">
                              <span className="cc-ltr-num">{roll.gmReviewTasks}</span>{" "}
                              {ar ? "مراجعة GM" : "GM review"}
                            </span>
                          ) : null}
                          {roll.blockedTasks > 0 ? (
                            <span className="cc-pill cc-stage-blocked">
                              <span className="cc-ltr-num">{roll.blockedTasks}</span>{" "}
                              {ar ? "متوقف" : "blk"}
                            </span>
                          ) : null}
                          {openDecs > 0 ? (
                            <span className="cc-pill cc-pill-human">
                              <span className="cc-ltr-num">{openDecs}</span>{" "}
                              {ar ? "سؤال" : "q"}
                            </span>
                          ) : null}
                          {activeOverrideCount > 0 ? (
                            <span className="cc-meta-chip cc-ltr-num">
                              {activeOverrideCount} {ar ? "وكيل مخصّص" : "custom"}
                            </span>
                          ) : null}
                        </span>
                      </button>
                      {renderProjectCardMenu(project)}
                    </div>
                  );
                };

                const forceExpandIdle =
                  portfolioFilter === "nogoal" || Boolean(portfolioQuery.trim());

                return (
                  <div className="cc-section-block">
                    {activeList.length > 0 ? (
                      <>
                        <div className="cc-row-between">
                          <h3 className="cc-section-title">
                            {ar
                              ? `المشاريع النشطة (${activeList.length})`
                              : `Active projects (${activeList.length})`}
                          </h3>
                        </div>
                        <div className="cc-project-grid">
                          {activeList.map(renderProjectCard)}
                        </div>
                      </>
                    ) : null}

                    {idleList.length > 0 ? (
                      <details
                        className="cc-calm-details"
                        open={forceExpandIdle || activeList.length === 0 ? true : undefined}
                      >
                        <summary className="cc-calm-summary">
                          <span className="cc-calm-summary-text">
                            {ar
                              ? `مشاريع بدون هدف (${idleList.length})`
                              : `Projects without goal (${idleList.length})`}
                          </span>
                        </summary>
                        <div className="cc-calm-details-body">
                          <div className="cc-idle-project-grid">
                            {idleList.map(({ project }) => (
                              <div key={project.projectId} className="cc-idle-project-shell">
                                <button
                                  type="button"
                                  className="cc-idle-project-chip"
                                  style={
                                    {
                                      "--cc-proj-accent": projectAccentHex(project.name),
                                    } as React.CSSProperties
                                  }
                                  onClick={() => void openProjectFromCard(project)}
                                >
                                  <span className="cc-chip-row">
                                    <ProjectAvatar
                                      projectId={project.projectId}
                                      name={project.name}
                                      size="xs"
                                    />
                                    <span dir="auto">{project.name}</span>
                                  </span>
                                  <span className="cc-meta-chip">
                                    {ar ? "إعداد" : "Setup"}
                                  </span>
                                </button>
                                {renderProjectCardMenu(project)}
                              </div>
                            ))}
                          </div>
                        </div>
                      </details>
                    ) : null}
                  </div>
                );
              })()}
            </section>
          ) : null}

          {/* 2. Plan (الخطة: القائمة | الكانبان | الاعتماديات | الفريق) */}
          {activeTab === "plan" ? (
            <>
              <div className="cc-plan-switcher" role="tablist" aria-label={ar ? "طريقة عرض الخطة" : "Plan view"}>
                {(
                  [
                    ["list", ar ? "القائمة" : "List"],
                    ["kanban", ar ? "الكانبان" : "Kanban"],
                    ["dag", ar ? "الاعتماديات" : "DAG"],
                    ["studio", ar ? "الفريق" : "Studio"],
                  ] as const
                ).map(([viewId, label]) => (
                  <button
                    key={viewId}
                    type="button"
                    role="tab"
                    className="cc-btn cc-btn-sm"
                    aria-selected={planView === viewId}
                    onClick={() => setPlanView(viewId)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {planView === "list" ? (
            <section className="cc-panel" aria-label={ar ? "شجرة الأهداف والمهام" : "Goal Tree"}>
              {(() => {
                const activeNavProjects = visibleProjects.filter(
                  (p) =>
                    Boolean(p.ultimateGoal.trim()) ||
                    snapshot.tasks.some((t) => t.projectId === p.projectId),
                );
                if (activeNavProjects.length === 0) return null;
                return (
                  <div className="cc-quick-projects-bar" role="group" aria-label={ar ? "تبديل سريع للمشروع" : "Quick project switch"}>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      aria-pressed={selectedProjectId === null}
                      onClick={() => void focusProject(null, "plan")}
                    >
                      {ar ? "الكل" : "All"}
                    </button>
                    {activeNavProjects.map((p) => (
                      <button
                        key={p.projectId}
                        type="button"
                        className="cc-proj-filter-chip"
                        style={
                          {
                            "--cc-proj-accent": projectAccentHex(p.name),
                          } as React.CSSProperties
                        }
                        aria-pressed={selectedProjectId === p.projectId}
                        onClick={() => void focusProject(p.projectId, "plan")}
                      >
                        <ProjectAvatar
                          projectId={p.projectId}
                          name={p.name}
                          size="xs"
                        />
                        <span dir="auto">{p.name}</span>
                      </button>
                    ))}
                  </div>
                );
              })()}
              {selectedProject ? (
                <>
                  {(() => {
                    const roll = computeProjectProgress(
                      selectedProject.projectId,
                      snapshot.tasks,
                      snapshot.subtasks,
                    );
                    const startAutopilotGoal = (nextGoal: string) => {
                      const trimmed = nextGoal.trim();
                      if (!trimmed) return;
                      setAutopilotBusy(true);
                      void rpc
                        .call("updateProjectProfile", {
                          projectId: selectedProject.projectId,
                          ultimateGoal: trimmed,
                        })
                        .then(() =>
                          rpc.call("startGoalAutopilot", {
                            projectId: selectedProject.projectId,
                            autoEnhance: autoEnhanceBreakdown,
                            autoBreakdown: autoEnhanceBreakdown,
                          }),
                        )
                        .then((res) => {
                          applySnapshot(res.snapshot);
                          setEditingGoal(false);
                          setPreEnhanceGoal(null);
                          const ps = res.planSummary;
                          if (
                            ps &&
                            (ps.createdMilestones > 0 ||
                              ps.createdTasks > 0 ||
                              ps.createdSubtasks > 0)
                          ) {
                            toast.success(
                              ar
                                ? `تم تحسين الهدف وتقسيمه: ${ps.createdMilestones} مراحل، ${ps.createdTasks} مهام، ${ps.createdSubtasks} مهام فرعية`
                                : `Goal enhanced & planned: ${ps.createdMilestones} milestones, ${ps.createdTasks} tasks, ${ps.createdSubtasks} subtasks`,
                            );
                          } else {
                            toast.success(
                              ar
                                ? "بدأ الطيار الآلي دراسة المتطلبات وسيسألك عند أي غموض"
                                : "Autopilot is studying requirements",
                            );
                          }
                        })
                        .catch((err) => toast.error(String(err).slice(0, 120)))
                        .finally(() => setAutopilotBusy(false));
                    };

                    const handleEnhanceGoalNow = () => {
                      const trimmed = goalDraft.trim();
                      if (!trimmed) return;
                      setEnhancingGoal(true);
                      void rpc
                        .call("enhanceProjectGoal", {
                          projectId: selectedProject.projectId,
                          rawGoal: trimmed,
                        })
                        .then((res) => {
                          setPreEnhanceGoal((prev) => prev ?? goalDraft);
                          setGoalDraft(res.enhancedGoal);
                          toast.success(
                            res.usedAi
                              ? ar
                                ? "تم تحسين صياغة الهدف بالذكاء الاصطناعي"
                                : "Goal enhanced with AI"
                              : ar
                                ? "تم تنظيم صياغة الهدف محلياً"
                                : "Goal structured locally",
                          );
                        })
                        .catch((err) => toast.error(String(err).slice(0, 120)))
                        .finally(() => setEnhancingGoal(false));
                    };

                    return (
                      <div className="cc-hero-card">
                        <div className="cc-hero-top">
                          <ProgressRing verifiedPct={roll.verifiedPct} activePct={roll.activePct} />
                          <div className="cc-hero-meta">
                            <div className="cc-row-between">
                              <div className="cc-chip-row">
                                <ProjectAvatar
                                  projectId={selectedProject.projectId}
                                  name={selectedProject.name}
                                  size="md"
                                />
                                <h2 className="cc-hero-title">{selectedProject.name}</h2>
                              </div>
                              <div className="cc-chip-row">
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={selectedProject.useSwarmByDefault}
                                  className={
                                    selectedProject.useSwarmByDefault
                                      ? "cc-swarm-switch cc-swarm-switch-on"
                                      : "cc-swarm-switch"
                                  }
                                  onClick={() =>
                                    void rpc
                                      .call("updateProjectProfile", {
                                        projectId: selectedProject.projectId,
                                        useSwarmByDefault: !selectedProject.useSwarmByDefault,
                                      })
                                      .then((res) => {
                                        applySnapshot(res.snapshot);
                                        toast.success(
                                          !selectedProject.useSwarmByDefault
                                            ? ar
                                              ? "تم تفعيل Swarm التلقائي للمشروع"
                                              : "Auto Swarm enabled for project"
                                            : ar
                                              ? "تم تعطيل Swarm التلقائي للمشروع"
                                              : "Auto Swarm disabled for project",
                                        );
                                      })
                                  }
                                >
                                  <span className="cc-switch-track" aria-hidden="true">
                                    <span className="cc-switch-thumb" />
                                  </span>
                                  <span>
                                    {selectedProject.useSwarmByDefault
                                      ? ar
                                        ? "Swarm التلقائي"
                                        : "Auto Swarm"
                                      : ar
                                        ? "وكيل واحد"
                                        : "Single agent"}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={selectedProject.designAutopilot}
                                  className={
                                    selectedProject.designAutopilot
                                      ? "cc-swarm-switch cc-swarm-switch-on"
                                      : "cc-swarm-switch"
                                  }
                                  onClick={() =>
                                    void rpc
                                      .call("updateProjectProfile", {
                                        projectId: selectedProject.projectId,
                                        designAutopilot: !selectedProject.designAutopilot,
                                      })
                                      .then((res) => {
                                        applySnapshot(res.snapshot);
                                        toast.success(
                                          !selectedProject.designAutopilot
                                            ? ar
                                              ? "تم تفعيل التصميم الآلي (يستخدم ذوقك المتعلّم)"
                                              : "Design Autopilot enabled"
                                            : ar
                                              ? "تم تعطيل التصميم الآلي للمشروع"
                                              : "Design Autopilot disabled",
                                        );
                                      })
                                  }
                                >
                                  <span className="cc-switch-track" aria-hidden="true">
                                    <span className="cc-switch-thumb" />
                                  </span>
                                  <span>
                                    {selectedProject.designAutopilot
                                      ? ar
                                        ? "التصميم الآلي"
                                        : "Design Auto"
                                      : ar
                                        ? "تصميم يدوي"
                                        : "Design manual"}
                                  </span>
                                </button>
                              </div>
                            </div>
                            <div className="cc-kpi-strip">
                              <span className="cc-pill cc-pill-p2">
                                {intakeLabels[selectedProject.intakeStatus]}
                              </span>
                              <span className="cc-meta-chip">
                                <span className="cc-ltr-num">{roll.doneTasks}/{roll.totalTasks}</span> {ar ? "مكتمل" : "done"}
                              </span>
                              <span className="cc-meta-chip">
                                <span className="cc-ltr-num">{summary.doing}</span> {ar ? "يعمل الآن" : "running"}
                              </span>
                              {summary.review > 0 ? (
                                <span className="cc-pill cc-stage-review">
                                  <span className="cc-ltr-num">{summary.review}</span> {ar ? "بانتظارك" : "review"}
                                </span>
                              ) : null}
                              <span className="cc-meta-chip">
                                GM: {selectedProject.gmMode === "custom" ? (selectedProject.gmModel || "custom") : "Auto"}
                              </span>
                            </div>
                          </div>
                        </div>

                        {!editingGoal && selectedProject.ultimateGoal.trim() ? (
                          <div className="cc-hero-goal-strip">
                            <div className="cc-hero-goal-copy">
                              <span className="cc-label">{ar ? "الهدف النهائي" : "Ultimate goal"}</span>
                              <p className="cc-hero-goal-text" dir="auto">{selectedProject.ultimateGoal}</p>
                            </div>
                            <div className="cc-row-actions">
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm"
                                onClick={() => setEditingGoal(true)}
                              >
                                {ar ? "تعديل الهدف" : "Edit goal"}
                              </button>
                              <button
                                type="button"
                                className={
                                  selectedProject.intakeStatus === "idle"
                                    ? "cc-btn cc-btn-sm cc-btn-primary"
                                    : "cc-btn cc-btn-sm"
                                }
                                disabled={autopilotBusy}
                                onClick={() => startAutopilotGoal(selectedProject.ultimateGoal)}
                              >
                                {autopilotBusy
                                  ? ar
                                    ? "جاري الدراسة..."
                                    : "Studying..."
                                  : selectedProject.intakeStatus === "idle"
                                    ? ar
                                      ? "تشغيل الطيار الآلي"
                                      : "Start Autopilot"
                                    : ar
                                      ? "إعادة دراسة"
                                      : "Re-study"}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <form
                            className="cc-section-block"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void rpc
                                .call("updateProjectProfile", {
                                  projectId: selectedProject.projectId,
                                  ultimateGoal: goalDraft.trim(),
                                })
                                .then((res) => {
                                  applySnapshot(res.snapshot);
                                  if (goalDraft.trim()) setEditingGoal(false);
                                  setPreEnhanceGoal(null);
                                  toast.success(ar ? "تم حفظ الهدف النهائي" : "Ultimate goal saved");
                                });
                            }}
                          >
                            <label htmlFor="cc-ultimate-goal" className="cc-label">
                              {ar ? "الهدف النهائي للمشروع" : "Ultimate goal"}
                            </label>
                            <textarea
                              id="cc-ultimate-goal"
                              ref={goalTextareaRef}
                              className="cc-textarea cc-goal-textarea"
                              rows={4}
                              maxLength={8000}
                              dir={resolveTextDir(goalDraft, locale)}
                              placeholder={
                                ar
                                  ? "اكتب الهدف بالتفصيل عبر عدة أسطر (النطاق، المستخدمون، القيود، النتيجة المطلوبة)..."
                                  : "Describe the ultimate goal in multiple lines (scope, users, constraints, expected outcome)..."
                              }
                              value={goalDraft}
                              onChange={(e) => setGoalDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && goalDraft.trim() && !autopilotBusy) {
                                  e.preventDefault();
                                  startAutopilotGoal(goalDraft);
                                }
                              }}
                            />
                            <div className="cc-goal-toggle-row">
                              <label className="cc-checkbox-row">
                                <input
                                  type="checkbox"
                                  checked={autoEnhanceBreakdown}
                                  onChange={(e) => setAutoEnhanceBreakdown(e.target.checked)}
                                />
                                <span>
                                  {ar
                                    ? "تحسين وتقسيم تلقائي للمهام والمهام الفرعية"
                                    : "Auto-enhance & break down into tasks and subtasks"}
                                </span>
                              </label>
                              <span className="cc-item-notes cc-ltr-num">
                                {goalDraft.length}/8000
                              </span>
                            </div>
                            <div className="cc-goal-actions">
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm cc-btn-primary"
                                disabled={autopilotBusy || !goalDraft.trim()}
                                onClick={() => startAutopilotGoal(goalDraft)}
                              >
                                {autopilotBusy
                                  ? ar
                                    ? "جاري التحسين والتقسيم..."
                                    : "Planning..."
                                  : ar
                                    ? "حفظ وتشغيل الطيار الآلي"
                                    : "Save & start Autopilot"}
                              </button>
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm"
                                disabled={enhancingGoal || autopilotBusy || !goalDraft.trim()}
                                onClick={handleEnhanceGoalNow}
                              >
                                {enhancingGoal
                                  ? ar
                                    ? "جاري التحسين..."
                                    : "Enhancing..."
                                  : ar
                                    ? "تحسين الآن"
                                    : "Enhance now"}
                              </button>
                              {preEnhanceGoal !== null ? (
                                <button
                                  type="button"
                                  className="cc-btn cc-btn-sm"
                                  onClick={() => {
                                    setGoalDraft(preEnhanceGoal);
                                    setPreEnhanceGoal(null);
                                  }}
                                >
                                  {ar ? "تراجع للأصل" : "Revert original"}
                                </button>
                              ) : null}
                              <button type="submit" className="cc-btn cc-btn-sm" disabled={autopilotBusy}>
                                {ar ? "حفظ فقط" : "Save only"}
                              </button>
                              {selectedProject.ultimateGoal.trim() ? (
                                <button
                                  type="button"
                                  className="cc-btn cc-btn-sm"
                                  onClick={() => {
                                    setGoalDraft(selectedProject.ultimateGoal);
                                    setPreEnhanceGoal(null);
                                    setEditingGoal(false);
                                  }}
                                >
                                  {ar ? "إلغاء" : "Cancel"}
                                </button>
                              ) : null}
                            </div>
                          </form>
                        )}

                        {(() => {
                          const projOverrides = snapshot.projectSeatOverrides.filter(
                            (ov) => ov.projectId === selectedProject.projectId,
                          );
                          const customSeatCount = projOverrides.filter(
                            (ov) => ov.modelMode !== "inherit",
                          ).length;
                          return (
                            <div className="cc-pre-autopilot-models">
                              <div className="cc-pre-autopilot-bar">
                                <div className="cc-chip-row">
                                  <span className="cc-meta-chip">
                                    GM:{" "}
                                    {selectedProject.gmMode === "custom"
                                      ? selectedProject.gmModel || "custom"
                                      : "Auto"}
                                  </span>
                                  <span
                                    className={
                                      customSeatCount > 0
                                        ? "cc-override-badge cc-override-badge-active"
                                        : "cc-meta-chip"
                                    }
                                  >
                                    {ar ? "الوكلاء:" : "Agents:"}{" "}
                                    {customSeatCount > 0 ? (
                                      <span className="cc-ltr-num">
                                        {customSeatCount}{" "}
                                        {ar ? "مخصّص" : "custom"}
                                      </span>
                                    ) : ar ? (
                                      "افتراضي"
                                    ) : (
                                      "Default"
                                    )}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="cc-btn cc-btn-sm"
                                  aria-expanded={modelsDrawerOpen}
                                  onClick={() =>
                                    setModelsDrawerOpen((prev) => !prev)
                                  }
                                >
                                  {modelsDrawerOpen
                                    ? ar
                                      ? "إخفاء النماذج"
                                      : "Hide models"
                                    : ar
                                      ? "تخصيص نماذج المشروع قبل التشغيل"
                                      : "Configure project models"}
                                </button>
                              </div>
                              {modelsDrawerOpen ? (
                                <ProjectAgentModelsPanel
                                  project={selectedProject}
                                  projects={snapshot.projects}
                                  seats={snapshot.seats}
                                  overrides={projOverrides}
                                  locale={locale}
                                  compact
                                  showProjectGm
                                />
                              ) : null}
                            </div>
                          );
                        })()}

                        <ProjectReferencesPanel
                          projectId={selectedProject.projectId}
                          references={snapshot.projectReferenceImages.filter(
                            (r) => r.projectId === selectedProject.projectId,
                          )}
                          locale={locale}
                        />

                        <ProjectMemoryPanel
                          projectId={selectedProject.projectId}
                          memory={
                            (snapshot.projectMemories ?? []).find(
                              (m) => m.projectId === selectedProject.projectId,
                            ) ?? null
                          }
                          lessons={(snapshot.projectLessons ?? []).filter(
                            (l) => l.projectId === selectedProject.projectId,
                          )}
                          locale={locale}
                        />

                        <CapabilitiesHub
                          project={selectedProject}
                          capabilities={snapshot.capabilities}
                          phonePushSettings={snapshot.phonePushSettings}
                          locale={locale}
                        />

                        <details className="cc-calm-details">
                          <summary className="cc-calm-summary">
                            <span className="cc-calm-summary-text">
                              {ar
                                ? "إعدادات التنسيق المتقدّم (التحقق الحتمي · Merge Train · Best-of-2)"
                                : "Advanced orchestration (Harness · Merge Train · Best-of-2)"}
                            </span>
                          </summary>
                          <div className="cc-calm-details-body cc-section-block">
                            <div className="cc-row-between">
                              <span className="cc-label">
                                {ar ? "سياسة الدمج (Merge Train)" : "Merge policy"}
                              </span>
                              <select
                                className="cc-select"
                                value={selectedProject.mergePolicy ?? "auto_local"}
                                aria-label={ar ? "سياسة دمج الفروع" : "Merge policy"}
                                onChange={(e) =>
                                  void rpc
                                    .call("updateProjectOrchestrationConfig", {
                                      projectId: selectedProject.projectId,
                                      mergePolicy: e.target.value as "auto_local" | "branch_only",
                                    })
                                    .then((res) => {
                                      applySnapshot(res.snapshot);
                                      toast.success(ar ? "حُدّثت سياسة الدمج" : "Merge policy updated");
                                    })
                                }
                              >
                                <option value="auto_local">
                                  {ar ? "دمج محلي تلقائي + نقطة استرجاع" : "Auto local merge + checkpoint"}
                                </option>
                                <option value="branch_only">
                                  {ar ? "فرع مستقل للمراجعة اليدوية" : "Branch only (manual merge)"}
                                </option>
                              </select>
                            </div>
                            <div className="cc-row-between">
                              <span className="cc-label">
                                {ar ? "وضع البطولة (Best-of-2 للمهام الحرجة)" : "Best-of-2 tournament (critical tasks)"}
                              </span>
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm"
                                aria-pressed={Boolean(selectedProject.bestOfTwoEnabled)}
                                onClick={() =>
                                  void rpc
                                    .call("updateProjectOrchestrationConfig", {
                                      projectId: selectedProject.projectId,
                                      bestOfTwoEnabled: !selectedProject.bestOfTwoEnabled,
                                    })
                                    .then((res) => applySnapshot(res.snapshot))
                                }
                              >
                                {selectedProject.bestOfTwoEnabled
                                  ? ar
                                    ? "مفعّل"
                                    : "Enabled"
                                  : ar
                                    ? "معطّل"
                                    : "Disabled"}
                              </button>
                            </div>
                            <div className="cc-row-between">
                              <span className="cc-item-notes" dir="ltr">
                                {(selectedProject.verifyCommands ?? []).length > 0
                                  ? (selectedProject.verifyCommands ?? []).join(" | ")
                                  : ar
                                    ? "لا توجد أوامر تحقق حتمية بعد"
                                    : "No verification commands configured"}
                              </span>
                              <button
                                type="button"
                                className="cc-btn cc-btn-sm"
                                onClick={() =>
                                  void rpc
                                    .call("detectProjectVerifyCommands", {
                                      projectId: selectedProject.projectId,
                                    })
                                    .then((res) => {
                                      applySnapshot(res.snapshot);
                                      toast.success(
                                        res.commands.length > 0
                                          ? ar
                                            ? `تم اكتشاف ${res.commands.length} أوامر تحقق`
                                            : `Detected ${res.commands.length} verify command(s)`
                                          : ar
                                            ? "لم يُعثر على أوامر تلقائياً"
                                            : "No commands detected",
                                      );
                                    })
                                }
                              >
                                {ar ? "اكتشاف أوامر التحقق" : "Auto-detect checks"}
                              </button>
                            </div>
                          </div>
                        </details>
                      </div>
                    );
                  })()}

                  {(() => {
                    const projHumanEscalations = snapshot.escalations.filter(
                      (e) => e.level === "human" && e.projectId === selectedProject.projectId,
                    );
                    const projEscIds = new Set(projHumanEscalations.map((e) => e.taskId));
                    const projOwnerReviews = scopedTasks.filter(
                      (t) =>
                        t.stage === "review" &&
                        t.reviewLane === "owner" &&
                        !projEscIds.has(t.id),
                    );
                    const projOwnerBlocked = scopedTasks.filter(
                      (t) =>
                        t.stage === "blocked" &&
                        !projEscIds.has(t.id) &&
                        classifyBlockedTaskHandling({
                          task: t,
                          project: selectedProject,
                          subtasks: snapshot.subtasks,
                        }) === "owner_manual",
                    );
                    const totalOwnerItems =
                      projHumanEscalations.length +
                      projOwnerReviews.length +
                      projOwnerBlocked.length;
                    if (totalOwnerItems === 0) return null;
                    return (
                      <section
                        className="cc-project-attention-strip"
                        aria-label={ar ? "يحتاج تدخلك في هذا المشروع" : "Needs your attention in this project"}
                      >
                        <div className="cc-row-between">
                          <h3 className="cc-section-title">
                            {ar
                              ? `يحتاج تدخلك في هذا المشروع (${totalOwnerItems})`
                              : `Needs your attention (${totalOwnerItems})`}
                          </h3>
                        </div>
                        <div className="cc-list">
                          {projHumanEscalations.map((esc) => (
                            <NeedsYouCard
                              key={esc.id}
                              escalation={esc}
                              taskTitle={
                                snapshot.tasks.find((t) => t.id === esc.taskId)?.title ?? esc.taskId
                              }
                              locale={locale}
                              onInspectTask={(taskId) => openInspector({ taskId })}
                            />
                          ))}
                          {projOwnerReviews.map((t) => (
                            <article key={t.id} className="cc-dock-card">
                              <div className="cc-swarm-live-head">
                                <div className="cc-chip-row">
                                  <span className="cc-pill cc-stage-review">
                                    {ar ? "بانتظار اعتمادك" : "Ready for approval"}
                                  </span>
                                  <strong className="cc-item-title" dir={resolveTextDir(t.title, locale)}>
                                    {t.title}
                                  </strong>
                                </div>
                                <div className="cc-row-actions">
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm cc-btn-primary"
                                    onClick={() =>
                                      void rpc
                                        .call("approveTask", { taskId: t.id })
                                        .then((res) => {
                                          applySnapshot(res.snapshot);
                                          toast.success(ar ? "تم اعتماد المهمة" : "Task approved");
                                        })
                                        .catch((err) => toast.error(String(err).slice(0, 100)))
                                    }
                                  >
                                    {ar ? "اعتماد" : "Approve"}
                                  </button>
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm"
                                    onClick={() => openInspector({ taskId: t.id })}
                                  >
                                    {ar ? "فحص" : "Inspect"}
                                  </button>
                                </div>
                              </div>
                            </article>
                          ))}
                          {projOwnerBlocked.map((t) => (
                            <article key={t.id} className="cc-dock-card">
                              <div className="cc-swarm-live-head">
                                <div className="cc-chip-row">
                                  <span className="cc-pill cc-stage-blocked">
                                    {ar ? "متوقفة" : "Blocked"}
                                  </span>
                                  <strong className="cc-item-title" dir={resolveTextDir(t.title, locale)}>
                                    {t.title}
                                  </strong>
                                </div>
                                <div className="cc-row-actions">
                                  {t.ownerKind === "agent" ? (
                                    <button
                                      type="button"
                                      className="cc-btn cc-btn-sm cc-btn-primary"
                                      onClick={() =>
                                        void rpc
                                          .call("dispatchTask", { taskId: t.id, force: true })
                                          .then((res) => {
                                            applySnapshot(res.snapshot);
                                            toast.success(ar ? "تمت إعادة التشغيل" : "Task restarted");
                                          })
                                          .catch((err) => toast.error(String(err).slice(0, 100)))
                                      }
                                    >
                                      {ar ? "إعادة تشغيل" : "Retry"}
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm"
                                    onClick={() => openInspector({ taskId: t.id })}
                                  >
                                    {ar ? "فحص" : "Inspect"}
                                  </button>
                                </div>
                              </div>
                            </article>
                          ))}
                        </div>
                      </section>
                    );
                  })()}

                  <ClarificationCards
                    cards={snapshot.decisions.filter(
                      (d) => d.projectId === selectedProject.projectId,
                    )}
                    projects={snapshot.projects}
                    locale={locale}
                    title={
                      ar
                        ? "أسئلة الطيار الآلي لهذا المشروع"
                        : "Autopilot clarification questions"
                    }
                  />
                </>
              ) : (
                <p className="cc-empty-inline">
                  {ar
                    ? "اختر مشروعاً من الشريط العلوي أو القائمة الجانبية لتحرير هدفه وإضافة المهام."
                    : "Select a project above to edit its ultimate goal and manage tasks."}
                </p>
              )}

              {selectedProject ? (
                <div className="cc-section-block">
                  <div className="cc-goals-toolbar">
                    <div className="cc-chip-row" role="group" aria-label={ar ? "تصفية المهام" : "Filter tasks"}>
                      {(
                        [
                          ["all", ar ? "الكل" : "All", summary.total],
                          ["doing", ar ? "قيد التنفيذ" : "Running", summary.doing],
                          ["review", ar ? "بانتظارك" : "Needs you", summary.review],
                          ...(summary.gmReview > 0
                            ? ([["gm_review", ar ? "مراجعة GM" : "GM review", summary.gmReview]] as const)
                            : []),
                          ...(summary.blocked > 0
                            ? ([["blocked", ar ? "متوقفة" : "Blocked", summary.blocked]] as const)
                            : []),
                          ["backlog", ar ? "في الانتظار" : "Queued", summary.backlog],
                          ["done", ar ? "مكتملة" : "Done", summary.done],
                        ] as const
                      ).map(([key, label, count]) => (
                        <button
                          key={key}
                          type="button"
                          className="cc-btn cc-btn-sm"
                          aria-pressed={taskStageFilter === key}
                          onClick={() => setTaskStageFilter(key)}
                        >
                          {label} <span className="cc-ltr-num">({count})</span>
                        </button>
                      ))}
                    </div>
                    <div className="cc-row-actions">
                      {(() => {
                        const humanAudit = auditSnapshotHumanItems(
                          snapshot,
                          selectedProject.projectId,
                        );
                        const convertibleCount =
                          humanAudit.convertibleTaskIds.length +
                          humanAudit.convertibleSubtaskIds.length;
                        if (convertibleCount === 0) return null;
                        return (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() =>
                              void rpc
                                .call("auditAndConvertHumanTasks", {
                                  projectId: selectedProject.projectId,
                                  apply: true,
                                })
                                .then((res) => {
                                  applySnapshot(res.snapshot);
                                  toast.success(
                                    ar
                                      ? `تم تحويل ${res.convertedTasks} مهمة و${res.convertedSubtasks} خطوة للوكيل الآلي`
                                      : `Handed off ${res.convertedTasks} task(s) and ${res.convertedSubtasks} subtask(s) to AI`,
                                  );
                                })
                                .catch((err) => toast.error(String(err).slice(0, 100)))
                            }
                          >
                            {ar
                              ? `أتمتة المهام البشرية (${convertibleCount})`
                              : `Hand off ${convertibleCount} AI-doable`}
                          </button>
                        );
                      })()}
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        aria-expanded={composerDrawer === "milestone"}
                        onClick={() =>
                          setComposerDrawer((prev) => (prev === "milestone" ? "none" : "milestone"))
                        }
                      >
                        {ar ? "+ معلم" : "+ Milestone"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-btn-primary"
                        aria-expanded={composerDrawer === "task"}
                        onClick={() =>
                          setComposerDrawer((prev) => (prev === "task" ? "none" : "task"))
                        }
                      >
                        {ar ? "+ مهمة" : "+ Task"}
                      </button>
                    </div>
                  </div>

                  {composerDrawer === "milestone" ? (
                    <form
                      className="cc-create-drawer cc-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!msTitle.trim()) return;
                        void rpc
                          .call("upsertMilestone", {
                            projectId: selectedProject.projectId,
                            title: msTitle.trim(),
                          })
                          .then((res) => {
                            applySnapshot(res.snapshot);
                            setMsTitle("");
                            setComposerDrawer("none");
                            toast.success(ar ? "تمت إضافة المعلم" : "Milestone added");
                          });
                      }}
                    >
                      <input
                        type="text"
                        className="cc-input cc-grow"
                        dir={resolveTextDir(msTitle, locale)}
                        placeholder={ar ? "اسم المعلم (Milestone)..." : "Milestone title..."}
                        value={msTitle}
                        onChange={(e) => setMsTitle(e.target.value)}
                      />
                      <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
                        {ar ? "حفظ المعلم" : "Save milestone"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => setComposerDrawer("none")}
                      >
                        {ar ? "إلغاء" : "Cancel"}
                      </button>
                    </form>
                  ) : null}

                  {composerDrawer === "task" ? (
                    <form
                      className="cc-create-drawer cc-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!taskTitle.trim()) return;
                        void rpc
                          .call("createTask", {
                            projectId: selectedProject.projectId,
                            milestoneId: taskMilestoneId || null,
                            title: taskTitle.trim(),
                            targetOutcome: taskTarget.trim() || undefined,
                            ownerKind: taskOwnerKind,
                            assignedSeatId: taskOwnerKind === "agent" ? taskSeatId : null,
                            pipelineTemplateId: taskPipeId,
                            useSwarm: taskOwnerKind === "agent" ? taskUseSwarm : false,
                            swarmMaxAgents: taskSwarmMax,
                          })
                          .then((res) => {
                            applySnapshot(res.snapshot);
                            setTaskTitle("");
                            setTaskTarget("");
                            setComposerDrawer("none");
                            toast.success(
                              taskOwnerKind === "agent" && taskUseSwarm
                                ? ar
                                  ? "أُضيفت المهمة وسيبدأ Swarm تلقائياً"
                                  : "Task added — Swarm starts automatically"
                                : ar
                                  ? "تمت إضافة المهمة"
                                  : "Task added",
                            );
                          });
                      }}
                    >
                      <input
                        type="text"
                        className="cc-input cc-grow"
                        dir={resolveTextDir(taskTitle, locale)}
                        placeholder={ar ? "عنوان المهمة..." : "New task title..."}
                        value={taskTitle}
                        onChange={(e) => setTaskTitle(e.target.value)}
                      />
                      <input
                        type="text"
                        className="cc-input cc-options-input"
                        dir={resolveTextDir(taskTarget, locale)}
                        placeholder={ar ? "النتيجة المستهدفة" : "Target outcome"}
                        value={taskTarget}
                        onChange={(e) => setTaskTarget(e.target.value)}
                      />
                      <select
                        className="cc-select"
                        value={taskMilestoneId}
                        onChange={(e) => setTaskMilestoneId(e.target.value)}
                      >
                        <option value="">{ar ? "بدون معلم" : "No milestone"}</option>
                        {scopedMilestones.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.title}
                          </option>
                        ))}
                      </select>
                      <select
                        className="cc-select"
                        value={taskOwnerKind}
                        onChange={(e) => setTaskOwnerKind(e.target.value as OwnerKind)}
                      >
                        <option value="agent">{ar ? "وكيل" : "Agent"}</option>
                        <option value="human">{ar ? "بشري" : "Human"}</option>
                      </select>
                      {taskOwnerKind === "agent" ? (
                        <>
                          <select
                            className="cc-select"
                            value={taskSeatId}
                            onChange={(e) => setTaskSeatId(e.target.value)}
                          >
                            {snapshot.seats
                              .filter((s) => !s.archived && !s.isGm)
                              .map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name}
                                </option>
                              ))}
                          </select>
                          <label className="cc-checkbox-row cc-swarm-check">
                            <input
                              type="checkbox"
                              checked={taskUseSwarm}
                              onChange={(e) => setTaskUseSwarm(e.target.checked)}
                            />
                            <span>{ar ? "Swarm تلقائي" : "Auto Swarm"}</span>
                          </label>
                          {taskUseSwarm ? (
                            <select
                              className="cc-select"
                              aria-label={ar ? "عدد وكلاء Swarm" : "Swarm agent count"}
                              value={String(taskSwarmMax)}
                              onChange={(e) => setTaskSwarmMax(Number(e.target.value))}
                            >
                              {[2, 3, 4, 5, 6].map((n) => (
                                <option key={n} value={String(n)}>
                                  ×{n}
                                </option>
                              ))}
                            </select>
                          ) : null}
                        </>
                      ) : null}
                      <select
                        className="cc-select"
                        value={taskPipeId}
                        onChange={(e) => setTaskPipeId(e.target.value)}
                      >
                        {snapshot.pipelines.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.id === "pipe_standard" ? "Standard (4)" : "Quick (2)"}
                          </option>
                        ))}
                      </select>
                      <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
                        {ar ? "إضافة المهمة" : "Create task"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => setComposerDrawer("none")}
                      >
                        {ar ? "إلغاء" : "Cancel"}
                      </button>
                    </form>
                  ) : null}
                </div>
              ) : null}

              {scopedMilestones.length === 0 && filteredTasks.length === 0 ? (
                <div className="cc-empty-state">
                  {ar ? "لا توجد مهام بعد لهذا النطاق." : "No tasks created yet for this scope."}
                </div>
              ) : (
                <div className="cc-milestone-groups">
                  {scopedMilestones.map((m, idx) => {
                    const mr = computeMilestoneProgress(m.id, snapshot.tasks, snapshot.subtasks);
                    const groupTasks = filteredTasks.filter((t) => t.milestoneId === m.id);
                    if (taskStageFilter !== "all" && groupTasks.length === 0) return null;
                    const open = isMilestoneOpen(m.id, groupTasks, idx);
                    const hasDoing = groupTasks.some((t) => t.stage === "doing");
                    const hasOwnerReview = groupTasks.some(
                      (t) => t.stage === "review" && t.reviewLane === "owner",
                    );
                    const hasGmReview = groupTasks.some(
                      (t) => t.stage === "review" && t.reviewLane !== "owner",
                    );
                    const hasOwnerBlocked = groupTasks.some(
                      (t) =>
                        t.stage === "blocked" &&
                        classifyBlockedTaskHandling({
                          task: t,
                          project: snapshot.projects.find((p) => p.projectId === t.projectId),
                          subtasks: snapshot.subtasks,
                        }) === "owner_manual",
                    );
                    const groupPill = hasOwnerBlocked
                      ? { cls: "cc-pill cc-stage-blocked", text: ar ? "متوقف" : "Blocked" }
                      : hasOwnerReview
                        ? { cls: "cc-pill cc-stage-review", text: ar ? "بانتظارك" : "Needs you" }
                        : hasGmReview
                          ? { cls: "cc-pill cc-stage-gm-review", text: ar ? "مراجعة GM" : "GM review" }
                          : hasDoing
                            ? { cls: "cc-pill cc-stage-doing", text: ar ? "يعمل الآن" : "Running" }
                            : mr.totalTasks > 0 && mr.doneTasks === mr.totalTasks
                              ? { cls: "cc-pill cc-stage-done", text: ar ? "مكتمل" : "Done" }
                              : { cls: "cc-pill cc-stage-backlog", text: ar ? "مخطط" : "Planned" };

                    return (
                      <section key={m.id} className="cc-milestone-group">
                        <button
                          type="button"
                          className="cc-milestone-trigger"
                          aria-expanded={open}
                          onClick={() =>
                            setExpandedMilestones((prev) => ({
                              ...prev,
                              [m.id]: !open,
                            }))
                          }
                        >
                          <span className={open ? "cc-milestone-chevron cc-chevron-open" : "cc-milestone-chevron"} aria-hidden="true">
                            ▾
                          </span>
                          {!selectedProjectId ? (
                            <span className="cc-meta-chip">
                              {snapshot.projects.find((p) => p.projectId === m.projectId)?.name ?? m.projectId}
                            </span>
                          ) : null}
                          <span className="cc-milestone-title" dir={resolveTextDir(m.title, locale)}>{m.title}</span>
                          <span className={groupPill.cls}>{groupPill.text}</span>
                          <span className="cc-milestone-prog">
                            <span className="cc-dual-bar cc-milestone-bar">
                              <span className="cc-bar-active" style={{ width: `${mr.activePct}%` }} />
                              <span className="cc-bar-verified" style={{ width: `${mr.verifiedPct}%` }} />
                            </span>
                            <span className="cc-prog-caption cc-ltr-num">
                              {mr.doneTasks}/{mr.totalTasks} · {mr.verifiedPct}%
                            </span>
                          </span>
                        </button>
                        {open ? (
                          <div className="cc-milestone-body">
                            {groupTasks.length === 0 ? (
                              <p className="cc-empty-inline">
                                {ar ? "لا توجد مهام داخل هذا المعلم بعد." : "No tasks in this milestone yet."}
                              </p>
                            ) : (
                              groupTasks.map(renderTaskCard)
                            )}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}

                  {(() => {
                    const ungrouped = filteredTasks.filter(
                      (t) => !t.milestoneId || !scopedMilestones.some((m) => m.id === t.milestoneId),
                    );
                    if (ungrouped.length === 0) return null;
                    const key = "__ungrouped__";
                    const open = isMilestoneOpen(key, ungrouped, scopedMilestones.length === 0 ? 0 : 1);
                    return (
                      <section className="cc-milestone-group">
                        <button
                          type="button"
                          className="cc-milestone-trigger"
                          aria-expanded={open}
                          onClick={() =>
                            setExpandedMilestones((prev) => ({
                              ...prev,
                              [key]: !open,
                            }))
                          }
                        >
                          <span className={open ? "cc-milestone-chevron cc-chevron-open" : "cc-milestone-chevron"} aria-hidden="true">
                            ▾
                          </span>
                          <span className="cc-milestone-title">
                            {ar ? "مهام عامة" : "General tasks"}
                          </span>
                          <span className="cc-meta-chip cc-ltr-num">{ungrouped.length}</span>
                        </button>
                        {open ? (
                          <div className="cc-milestone-body">
                            {ungrouped.map(renderTaskCard)}
                          </div>
                        ) : null}
                      </section>
                    );
                  })()}
                </div>
              )}
            </section>
              ) : null}

              {planView === "kanban" ? (
            <section className="cc-panel" aria-label="Kanban and Pipelines">
              <div className="cc-board">
                {TASK_STAGES.map((stage: TaskStage) => {
                  const items = scopedTasks.filter((t) => t.stage === stage);
                  return (
                    <div key={stage} className="cc-column" data-stage={stage}>
                      <div className="cc-column-head">
                        <span className="cc-column-title">{stageLabels[stage]}</span>
                        <span className="cc-column-count">{items.length}</span>
                      </div>
                      <div className="cc-column-body">
                        {items.length === 0 ? (
                          <p className="cc-empty-col">{ar ? "لا توجد مهام" : "Empty"}</p>
                        ) : (
                          items.map((task) => {
                            const seat = task.assignedSeatId
                              ? seatById.get(task.assignedSeatId)
                              : null;
                            const pipe = snapshot.pipelines.find(
                              (p) => p.id === task.pipelineTemplateId,
                            );
                            const step = pipe?.steps[task.currentStepIndex];
                            const subs = snapshot.subtasks.filter((s) => s.taskId === task.id);
                            const prog = computeTaskProgress(task, subs);
                            return (
                              <button
                                key={task.id}
                                type="button"
                                className="cc-thread-card"
                                onClick={() =>
                                  openInspector({
                                    taskId: task.id,
                                    seatId: task.assignedSeatId,
                                  })
                                }
                              >
                                <span className="cc-thread-title">{task.title}</span>
                                {step ? (
                                  <span className="cc-item-notes">
                                    {step.name} ({task.currentStepIndex + 1}/{pipe?.steps.length ?? 1})
                                  </span>
                                ) : null}
                                <div className="cc-dual-bar">
                                  <span className="cc-bar-active" style={{ width: `${prog.activePct}%` }} />
                                  <span className="cc-bar-verified" style={{ width: `${prog.verifiedPct}%` }} />
                                </div>
                                <div className="cc-thread-meta">
                                  <span className="cc-meta-chip">{seat?.name ?? task.ownerKind}</span>
                                  <span className="cc-meta-chip">{prog.activePct}%</span>
                                  {task.useSwarm && task.ownerKind === "agent" ? (
                                    <span className="cc-swarm-pill cc-swarm-on">Swarm ×{task.swarmMaxAgents}</span>
                                  ) : null}
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
              ) : null}

              {planView === "dag" ? (
                <TaskDagView
                  tasks={scopedTasks}
                  projectId={selectedProjectId}
                  locale={locale}
                  onInspectTask={(taskId) => openInspector({ taskId })}
                />
              ) : null}

              {planView === "studio" ? (
            <section className="cc-panel" aria-label="Live Team Studio">
              <TeamStudio
                seats={snapshot.seats}
                projects={snapshot.projects}
                selectedProjectId={selectedProjectId}
                tasks={scopedTasks}
                subtasks={snapshot.subtasks}
                threadsById={threadsById}
                locale={locale}
                selectedSeatId={inspectedSeatId}
                onSelectSeat={(seat, activeTask) => {
                  if (seat.isGm) {
                    openGmTab();
                    return;
                  }
                  openInspector({
                    seatId: seat.id,
                    taskId: activeTask?.id ?? null,
                  });
                }}
                onRetireSeat={(seat) => {
                  void rpc
                    .call("retireAgentSeat", {
                      id: seat.id,
                      reason: ar ? "تقاعد يدوي من غرفة الفريق" : "Manually retired from team studio",
                    })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(ar ? `تمت إحالة ${seat.name} للتقاعد` : `Retired ${seat.name}`);
                    })
                    .catch((err) => {
                      const msg = String(err instanceof Error ? err.message : err);
                      toast.error(
                        msg.includes("SEAT_HAS_ACTIVE_TASKS")
                          ? ar
                            ? "لا يمكن تقاعد وكيل لديه مهام جارية"
                            : "Cannot retire agent with active tasks"
                          : ar
                            ? "تعذّر التقاعد"
                            : "Could not retire seat",
                      );
                    });
                }}
                onReactivateSeat={(seat) => {
                  void rpc
                    .call("reactivateAgentSeat", { id: seat.id })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(
                        ar ? `تمت إعادة تفعيل ${seat.name}` : `Reactivated ${seat.name}`,
                      );
                    })
                    .catch(() =>
                      toast.error(ar ? "تعذّرت إعادة التفعيل" : "Could not reactivate seat"),
                    );
                }}
              />
            </section>
              ) : null}
            </>
          ) : null}

          {/* 3. Settings (استوديو الإعدادات) */}
          {activeTab === "settings" ? (
            <SettingsStudio
              snapshot={snapshot}
              selectedProject={selectedProject}
              visibleProjects={visibleProjects}
              selectedProjectId={selectedProjectId}
              locale={locale}
              onChangeLocale={handleSetLocale}
            />
          ) : null}
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        snapshot={snapshot}
        visibleProjects={visibleProjects}
        locale={locale}
        onSelectProject={(projectId, tab) => void focusProject(projectId, tab ?? "plan")}
        onOpenExecutiveGm={() => openGmTab(null, { autoStart: true })}
        onOpenProjectGm={(projectId) => openGmTab(projectId, { autoStart: true })}
        onOpenSettings={() => setActiveTab("settings")}
        onOpenGithubImport={() => setProjectModal({ mode: "import_github", project: null })}
        onToggleLocale={() => handleSetLocale(ar ? "en" : "ar")}
        onRefresh={() => void handleSyncProjects()}
        onRunPreflight={() => {
          setActiveTab("settings");
          void rpc
            .call("runPreflightCheck", { projectId: selectedProjectId })
            .then((res) => {
              const st = res.report.overall;
              toast(
                ar
                  ? `Pre-Flight: ${st === "ready" ? "جاهز للإقلاع" : st === "warn" ? `${res.report.warnings.length} تحذير` : "متوقف"}`
                  : `Pre-Flight: ${st} (${res.report.warnings.length} warning(s))`,
              );
            })
            .catch(() => undefined);
        }}
      />

      <ModalPortal
        open={Boolean(projectModal)}
        onClose={() => setProjectModal(null)}
      >
        {projectModal ? (
          <ProjectManagerModal
            mode={projectModal.mode}
            project={projectModal.project}
            locale={locale}
            onClose={() => setProjectModal(null)}
            onCreated={(projectId) => {
              setProjectModal(null);
              void focusProject(projectId, "plan");
            }}
            onDeleted={(projectId) => {
              setProjectModal(null);
              if (selectedProjectId === projectId) {
                void focusProject(null);
              }
            }}
          />
        ) : null}
      </ModalPortal>
      <ModalPortal
        open={Boolean(mergeModal)}
        onClose={() => setMergeModal(null)}
      >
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
      </ModalPortal>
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
    id: "command-center-bridge",
    component: CommandCenterBridge,
  });

  app.slots.navPanel({
    id: "command-center",
    title: "Command Center",
    icon: "Compass",
    path: "command-center",
    component: CommandCenterPanel,
    fixedTabs: [GM_TAB, INSPECTOR_TAB],
  });

  app.slots.experimental_threadHeaderAction({
    id: "cc-header-badge",
    title: "Command Center",
    component: ThreadHeaderBadge,
  });
});
