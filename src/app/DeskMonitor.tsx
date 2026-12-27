import { useEffect, useMemo, useState } from "react";
import { useRealtime, useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  AUTONOMY_MODES,
  HUMAN_ONLY_REASON_LABELS_AR,
  HUMAN_ONLY_REASON_LABELS_EN,
  OWNER_GATE_LABELS_AR,
  OWNER_GATE_LABELS_EN,
  auditSnapshotHumanItems,
  buildClientFallbackInteractionUiSpec,
  classifyBlockedTaskHandling,
  classifyOwnerBusinessGate,
  computeProjectProgress,
  detectHoldOrIncompleteEvidence,
  humanizeTechnicalText,
  resolveTextDir,
  type AutonomyMode,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type EvidenceItem,
  type ExecutiveBrief,
  type PendingInteractionSummary,
  type ProjectProfile,
  type ProviderHealthEntry,
  type RiskLevel,
  type SubtaskItem,
  type SwarmChildThread,
  type TakeoverSession,
  type TaskItem,
  type TaskRuntimeResources,
} from "../shared/ui-model";
import { projectAccentHex } from "../shared/project-identity";
import { ApprovalEvidenceView } from "./ApprovalEvidenceView";
import { ClarificationCards } from "./ClarificationCards";
import { DecisionFocusDeck } from "./DecisionFocusDeck";
import { GenerativeInteractionRenderer } from "./GenerativeInteractionRenderer";
import { LiveTakeoverTray } from "./LiveTakeoverTray";
import { NeedsYouCard } from "./NeedsYouCard";
import { ProjectAvatar, ProjectBadge } from "./ProjectAvatar";
import { ScorecardPanel } from "./ScorecardPanel";
import {
  applySnapshot,
  clearProjectsPatchedOptimistic,
  clearTasksPatchedOptimistic,
  markProjectsPatchedOptimistic,
  markTasksPatchedOptimistic,
  setActiveTab,
  setPlanView,
} from "./store";

type LiveSwarmRow = {
  taskId: string;
  projectId: string;
  projectName: string;
  title: string;
  seatName: string;
  stage: string;
  stepLabel: string;
  useSwarm: boolean;
  swarmMaxAgents: number;
  activeThreadId: string | null;
  descendantCount: number;
  descendantIds: string[];
  descendants?: SwarmChildThread[];
  elapsedSec: number;
  lastHeartbeatAt: number | null;
  riskLevel: RiskLevel;
};

type DeskMonitorProps = {
  snapshot: BoardSnapshot;
  selectedProject: ProjectProfile | null;
  locale: "ar" | "en";
  onInspectTask: (taskId: string) => void;
  onSelectProject?: (projectId: string) => void;
  onOpenProjectGm?: (projectId: string) => void;
  onFilterProject?: (projectId: string | null) => void;
};

const MODE_LABELS_AR: Record<AutonomyMode, string> = {
  supervised: "إشراف كامل",
  autopilot_gated: "طيار آلي + بوابات",
  full_autonomous: "استقلالية كاملة",
};

const MODE_LABELS_EN: Record<AutonomyMode, string> = {
  supervised: "Supervised",
  autopilot_gated: "Autopilot + Gates",
  full_autonomous: "Full Autonomous",
};

const RISK_LABELS_AR: Record<RiskLevel, string> = {
  low: "منخفضة",
  medium: "متوسطة",
  high: "مخاطرة عالية",
  critical: "حرجة",
};

const RISK_LABELS_EN: Record<RiskLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High risk",
  critical: "Critical",
};

function formatElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function formatAgo(ts: number | null, ar: boolean): string {
  if (!ts) return ar ? "لم يعمل بعد" : "Not yet";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return ar ? `قبل ${sec}ث` : `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return ar ? `قبل ${min}د` : `${min}m ago`;
  return ar ? `قبل ${Math.floor(min / 60)}س` : `${Math.floor(min / 60)}h ago`;
}

type ProjectGroupBucket = {
  project: ProjectProfile;
  accent: string;
  progress: ReturnType<typeof computeProjectProgress>;
  humanEscalations: EscalationItem[];
  gmEscalations: EscalationItem[];
  reviewTasks: TaskItem[];
  orphanedBlockedTasks: TaskItem[];
  humanTasks: TaskItem[];
  humanSubtasks: SubtaskItem[];
  openDecisions: DecisionCard[];
  liveSwarms: LiveSwarmRow[];
  needsYouCount: number;
  gmReviewCount: number;
  gmWaitingCount: number;
  realBlockedCount: number;
};

/**
 * Command Center v5.1 — Colored Project-Grouped Focus Cockpit (`الآن`).
 * - When viewing `جميع المشاريع`: separates every active project into its own colored
 *   command group (`ProjectAvatar` + accent border + tinted header) combining its approvals,
 *   escalations, open questions, owner steps, and running Swarms.
 * - Includes an instant icon-chip filter strip at the top to focus any project in 1 click.
 * - Embeds `<ApprovalEvidenceView mode="card" />` directly inside every approval card.
 */
export function DeskMonitor({
  snapshot,
  selectedProject,
  locale,
  onInspectTask,
  onSelectProject,
  onOpenProjectGm,
  onFilterProject,
}: DeskMonitorProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const [runtimeOpenId, setRuntimeOpenId] = useState<string | null>(null);
  const [runtimeByTask, setRuntimeByTask] = useState<Record<string, TaskRuntimeResources>>({});
  const [v3BusyKey, setV3BusyKey] = useState<string | null>(null);
  const [migrateBusy, setMigrateBusy] = useState(false);
  const modeLabels = ar ? MODE_LABELS_AR : MODE_LABELS_EN;
  const riskLabels = ar ? RISK_LABELS_AR : RISK_LABELS_EN;
  const reasonLabels = ar ? HUMAN_ONLY_REASON_LABELS_AR : HUMAN_ONLY_REASON_LABELS_EN;

  const [liveSwarms, setLiveSwarms] = useState<LiveSwarmRow[]>([]);
  const [liveProviders, setLiveProviders] = useState<ProviderHealthEntry[]>(snapshot.providerHealth);
  const [latestBrief, setLatestBrief] = useState<ExecutiveBrief | null>(null);
  const [lastWatchdog, setLastWatchdog] = useState<number | null>(snapshot.lastWatchdogRunAt);
  const [steerOpenId, setSteerOpenId] = useState<string | null>(null);
  const [steerDrafts, setSteerDrafts] = useState<Record<string, string>>({});
  const [reviseOpenId, setReviseOpenId] = useState<string | null>(null);
  const [reviseDrafts, setReviseDrafts] = useState<Record<string, string>>({});
  const [filterProjectId, setFilterProjectId] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedSwarmProjects, setExpandedSwarmProjects] = useState<Record<string, boolean>>({});
  const [briefBusy, setBriefBusy] = useState(false);
  const [watchdogBusy, setWatchdogBusy] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [kickBusy, setKickBusy] = useState(false);
  const [triageBusy, setTriageBusy] = useState(false);
  const [blockedTriageBusy, setBlockedTriageBusy] = useState(false);
  const [onboardingGmBusy, setOnboardingGmBusy] = useState(false);
  const [delegatingId, setDelegatingId] = useState<string | null>(null);
  const [autoAdvanceBusy, setAutoAdvanceBusy] = useState(false);
  const [focusDeckOpen, setFocusDeckOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && e.shiftKey) {
        e.preventDefault();
        setFocusDeckOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const scopeId = selectedProject?.projectId ?? null;

  useEffect(() => {
    setFilterProjectId(null);
  }, [scopeId]);

  const doingSignature = snapshot.tasks
    .filter((t) => t.stage === "doing" && (!scopeId || t.projectId === scopeId))
    .map((t) => `${t.id}:${t.activeThreadId ?? ""}:${t.currentStepIndex}`)
    .sort()
    .join("|");

  useEffect(() => {
    const scopedInitial = scopeId
      ? snapshot.executiveBriefs.find((b) => b.projectId === scopeId) ?? null
      : snapshot.executiveBriefs.find((b) => b.projectId === null) ?? null;
    setLatestBrief(scopedInitial);
  }, [scopeId, snapshot.executiveBriefs]);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void rpc
        .call("getLiveDeskSnapshot", { projectId: scopeId })
        .then((res) => {
          if (cancelled) return;
          setLiveSwarms(res.activeSwarms);
          setLiveProviders(res.providerHealth);
          setLatestBrief(res.latestBrief);
          setLastWatchdog(res.lastWatchdogRunAt);
        })
        .catch(() => undefined);
    };
    load();
    const id = window.setInterval(load, 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [rpc, scopeId, doingSignature]);

  const visibleProjects = useMemo(
    () => snapshot.projects.filter((p) => !p.hidden),
    [snapshot.projects],
  );
  const scopedTasks = scopeId
    ? snapshot.tasks.filter((t) => t.projectId === scopeId)
    : snapshot.tasks;
  const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const projectById = new Map(snapshot.projects.map((p) => [p.projectId, p]));

  const evidenceByTask = new Map<string, EvidenceItem[]>();
  for (const ev of snapshot.evidence) {
    const arr = evidenceByTask.get(ev.taskId) ?? [];
    arr.push(ev);
    evidenceByTask.set(ev.taskId, arr);
  }

  const subtaskCountsByTask = new Map<string, { done: number; total: number }>();
  for (const s of snapshot.subtasks) {
    const cur = subtaskCountsByTask.get(s.taskId) ?? { done: 0, total: 0 };
    cur.total += 1;
    if (s.status === "done") cur.done += 1;
    subtaskCountsByTask.set(s.taskId, cur);
  }

  const scopedEscalations = snapshot.escalations.filter(
    (e) => e.level !== "resolved" && (!scopeId || e.projectId === scopeId),
  );
  const escalatedTaskIds = new Set(scopedEscalations.map((e) => e.taskId));
  const humanEscalations = scopedEscalations.filter((e) => e.level === "human");
  const gmEscalations = scopedEscalations.filter(
    (e) => e.level === "project_gm" || e.level === "executive_gm",
  );

  const allReviewTasks = scopedTasks.filter((t) => t.stage === "review");
  const reviewTasks = allReviewTasks.filter((t) => t.reviewLane === "owner");
  const gmReviewTasks = allReviewTasks.filter(
    (t) => t.reviewLane === "gm_review" || t.reviewLane === "executive_review",
  );
  const unescalatedBlockedTasks = scopedTasks.filter(
    (t) => t.stage === "blocked" && !escalatedTaskIds.has(t.id),
  );
  const ownerManualBlockedTasks = unescalatedBlockedTasks.filter(
    (t) =>
      classifyBlockedTaskHandling({
        task: t,
        project: projectById.get(t.projectId),
        subtasks: snapshot.subtasks,
      }) === "owner_manual",
  );
  const gmWaitingBlockedTasks = unescalatedBlockedTasks.filter(
    (t) =>
      classifyBlockedTaskHandling({
        task: t,
        project: projectById.get(t.projectId),
        subtasks: snapshot.subtasks,
      }) === "gm_waiting_hold",
  );
  const gmRecoveringBlockedTasks = unescalatedBlockedTasks.filter(
    (t) =>
      classifyBlockedTaskHandling({
        task: t,
        project: projectById.get(t.projectId),
        subtasks: snapshot.subtasks,
      }) === "gm_recovering",
  );
  const gmManagedBlockedTasks = [
    ...gmRecoveringBlockedTasks,
    ...gmWaitingBlockedTasks,
  ];
  const doingTasks = scopedTasks.filter((t) => t.stage === "doing");
  const idleBacklogAgentTasks = scopedTasks.filter(
    (t) => t.stage === "backlog" && t.ownerKind === "agent",
  );

  const humanTasks = scopedTasks.filter(
    (t) => t.ownerKind === "human" && t.stage !== "done" && t.stage !== "review",
  );
  const humanSubtasks = snapshot.subtasks.filter((s) => {
    if (s.ownerKind !== "human" || s.status === "done") return false;
    const parent = taskById.get(s.taskId);
    if (!parent || parent.stage === "done") return false;
    return !scopeId || parent.projectId === scopeId;
  });
  const humanCount = humanTasks.length + humanSubtasks.length;
  const humanAudit =
    humanCount > 0
      ? auditSnapshotHumanItems(
          { tasks: snapshot.tasks, subtasks: snapshot.subtasks },
          scopeId,
        )
      : null;
  const convertibleCount = humanAudit
    ? humanAudit.convertibleTaskIds.length + humanAudit.convertibleSubtaskIds.length
    : 0;
  const taskEvalById = new Map(
    (humanAudit?.taskFindings ?? []).map((f) => [f.task.id, f.evaluation]),
  );
  const subEvalById = new Map(
    (humanAudit?.subtaskFindings ?? []).map((f) => [f.subtask.id, f.evaluation]),
  );

  const allAutoApprovedTasks = scopedTasks.filter(
    (t) =>
      t.stage === "done" &&
      (t.approvalSource === "auto_critic" ||
        t.approvalSource === "gm_project" ||
        t.approvalSource === "gm_executive"),
  );
  const autoApprovedTasks = allAutoApprovedTasks.slice(0, 10);
  const autoApprovedTotal = allAutoApprovedTasks.length;
  const latestScopedTaskUpdatedAt = scopedTasks.reduce(
    (max, t) => Math.max(max, t.updatedAt),
    0,
  );
  const briefIsStale = Boolean(
    latestBrief && latestScopedTaskUpdatedAt > latestBrief.createdAt,
  );
  const recentActivity = snapshot.activity
    .filter((a) => !scopeId || a.projectId === scopeId)
    .slice(0, 10);
  const OVERNIGHT_AUTO_KINDS = new Set([
    "interaction_auto_approved",
    "interaction_auto_answered",
    "autonomous_continuation_sent",
    "code_bug_self_heal",
    "autonomous_project_auto_healed",
    "task_auto_approved_heal",
    "decision_auto_proceeded",
  ]);
  const overnightAutoCount = snapshot.activity.filter(
    (a) => (!scopeId || a.projectId === scopeId) && OVERNIGHT_AUTO_KINDS.has(a.kind),
  ).length;
  const projectSilentlyPaused = Boolean(
    selectedProject &&
      !selectedProject.pausedByOwner &&
      selectedProject.status === "paused",
  );
  const isOvernightActive = Boolean(
    selectedProject
      ? !selectedProject.pausedByOwner &&
          selectedProject.status === "active" &&
          selectedProject.autonomyMode === "full_autonomous"
      : visibleProjects.some(
          (p) =>
            !p.pausedByOwner &&
            p.status === "active" &&
            p.autonomyMode === "full_autonomous",
        ),
  );

  const degradedProviders = liveProviders.filter(
    (p) => p.status === "blocked" || p.status === "warning",
  );
  const openDecisions = snapshot.decisions.filter(
    (d) =>
      d.status === "open" &&
      (!scopeId || !d.projectId || d.projectId === scopeId),
  );
  const globalOpenDecisions = !scopeId
    ? openDecisions.filter((d) => !d.projectId)
    : [];
  const blockingDecisionsCount = openDecisions.filter(
    (d) => d.blocking && d.category === "requirements",
  ).length;
  const scopedPendingInteractions: PendingInteractionSummary[] = (
    snapshot.pendingInteractions ?? []
  ).filter((item) => !scopeId || !item.projectId || item.projectId === scopeId);
  const scopedTakeovers: TakeoverSession[] = (
    snapshot.takeoverSessions ?? []
  ).filter(
    (s) =>
      (s.status === "waiting_human" || s.status === "human_active") &&
      (!scopeId || s.projectId === scopeId),
  );
  const needsYouCount =
    scopedPendingInteractions.length +
    scopedTakeovers.length +
    humanEscalations.length +
    reviewTasks.length +
    ownerManualBlockedTasks.length +
    blockingDecisionsCount +
    humanCount;

  const projectPaused = selectedProject
    ? selectedProject.pausedByOwner
    : visibleProjects.length > 0 && visibleProjects.every((p) => p.pausedByOwner);

  const progress = selectedProject
    ? computeProjectProgress(selectedProject.projectId, snapshot.tasks, snapshot.subtasks)
    : null;

  const doneCount = scopedTasks.filter((t) => t.stage === "done").length;
  const verifiedPct =
    scopedTasks.length === 0 ? 0 : Math.round((doneCount / scopedTasks.length) * 100);
  const activePct = progress ? progress.activePct : verifiedPct;
  const runningCount = Math.max(liveSwarms.length, doingTasks.length);
  const gmWaitingCount = gmWaitingBlockedTasks.length;
  const realBlockedCount = ownerManualBlockedTasks.length + gmRecoveringBlockedTasks.length;
  const gmReviewCount = gmReviewTasks.length;

  // Build colored per-project buckets for `جميع المشاريع` view (Plan decision 1A).
  const projectBuckets: ProjectGroupBucket[] = [];
  const quietProjects: ProjectProfile[] = [];
  if (!scopeId) {
    for (const proj of visibleProjects) {
      const pid = proj.projectId;
      const pHumanEsc = humanEscalations.filter((e) => e.projectId === pid);
      const pGmEsc = gmEscalations.filter((e) => e.projectId === pid);
      const pReview = reviewTasks.filter((t) => t.projectId === pid);
      const pGmReview = gmReviewTasks.filter((t) => t.projectId === pid);
      const pBlocked = ownerManualBlockedTasks.filter((t) => t.projectId === pid);
      const pGmWaiting = gmWaitingBlockedTasks.filter((t) => t.projectId === pid);
      const pGmRecovering = gmRecoveringBlockedTasks.filter((t) => t.projectId === pid);
      const pHumanTasks = humanTasks.filter((t) => t.projectId === pid);
      const pHumanSubs = humanSubtasks.filter(
        (s) => taskById.get(s.taskId)?.projectId === pid,
      );
      const pDecs = openDecisions.filter((d) => d.projectId === pid);
      const pSwarms = liveSwarms.filter((sw) => sw.projectId === pid);
      const pBlockingDecs = pDecs.filter(
        (d) => d.blocking && d.category === "requirements",
      ).length;
      const pInteractions = scopedPendingInteractions.filter((i) => i.projectId === pid);
      const pTakeovers = scopedTakeovers.filter((s) => s.projectId === pid);
      const pNeeds =
        pInteractions.length +
        pTakeovers.length +
        pHumanEsc.length +
        pReview.length +
        pBlocked.length +
        pHumanTasks.length +
        pHumanSubs.length +
        pBlockingDecs;
      const isVisible =
        pNeeds > 0 ||
        pDecs.length > 0 ||
        pSwarms.length > 0 ||
        pGmEsc.length > 0 ||
        pGmReview.length > 0;
      if (!isVisible) {
        quietProjects.push(proj);
        continue;
      }
      projectBuckets.push({
        project: proj,
        accent: projectAccentHex(proj.name),
        progress: computeProjectProgress(pid, snapshot.tasks, snapshot.subtasks),
        humanEscalations: pHumanEsc,
        gmEscalations: pGmEsc,
        reviewTasks: pReview,
        orphanedBlockedTasks: pBlocked,
        humanTasks: pHumanTasks,
        humanSubtasks: pHumanSubs,
        openDecisions: pDecs,
        liveSwarms: pSwarms,
        needsYouCount: pNeeds,
        gmReviewCount: pGmReview.length,
        gmWaitingCount: pGmWaiting.length,
        realBlockedCount: pBlocked.length + pGmRecovering.length,
      });
    }
    projectBuckets.sort(
      (a, b) =>
        b.needsYouCount - a.needsYouCount ||
        b.openDecisions.length - a.openDecisions.length ||
        b.liveSwarms.length - a.liveSwarms.length ||
        a.project.name.localeCompare(b.project.name),
    );
  }

  const visibleBuckets = filterProjectId
    ? projectBuckets.filter((b) => b.project.projectId === filterProjectId)
    : projectBuckets;
  const projectsWithReviewsCount = projectBuckets.filter(
    (b) => b.reviewTasks.length > 0,
  ).length;
  const showHeaderBatchApprove =
    reviewTasks.length >= 2 && (scopeId !== null || projectsWithReviewsCount >= 2);

  const handleSetMode = async (mode: AutonomyMode) => {
    if (!selectedProject) return;
    const pid = selectedProject.projectId;
    markProjectsPatchedOptimistic([pid], { autonomyMode: mode });
    try {
      const res = await rpc.call("setProjectAutonomy", {
        projectId: pid,
        autonomyMode: mode,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? `تم التحويل إلى: ${modeLabels[mode]}` : `Switched to ${modeLabels[mode]}`);
    } catch (err) {
      clearProjectsPatchedOptimistic([pid]);
      void rpc
        .call("getBoardSnapshot", null)
        .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
        .catch(() => undefined);
      toast.error(String(err).slice(0, 100));
    }
  };

  const handleTogglePause = async () => {
    setPauseBusy(true);
    const nextPaused = !projectPaused;
    const targetIds = scopeId
      ? [scopeId]
      : visibleProjects.map((p) => p.projectId);
    markProjectsPatchedOptimistic(targetIds, { pausedByOwner: nextPaused });
    try {
      const res = await rpc.call("pauseOrResumeProject", {
        projectId: scopeId,
        paused: nextPaused,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        nextPaused
          ? ar
            ? "تم إيقاف التشغيل التلقائي مؤقتاً"
            : "Autonomous execution paused"
          : ar
            ? "تم استئناف التشغيل التلقائي"
            : "Autonomous execution resumed",
      );
    } catch (err) {
      clearProjectsPatchedOptimistic(targetIds);
      void rpc
        .call("getBoardSnapshot", null)
        .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
        .catch(() => undefined);
      toast.error(String(err).slice(0, 100));
    } finally {
      setPauseBusy(false);
    }
  };

  const handleBatchApprove = async (tasksToApprove: TaskItem[] = reviewTasks) => {
    if (tasksToApprove.length === 0) return;
    const ids = tasksToApprove.map((t) => t.id);
    setBatchBusy(true);
    markTasksPatchedOptimistic(ids, { stage: "done", progressPct: 100 });
    try {
      const res = await rpc.call("approveTasksBatch", { taskIds: ids });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar
          ? `تم اعتماد ${res.approvedIds.length} مهمة دفعة واحدة`
          : `Approved ${res.approvedIds.length} task(s)`,
      );
    } catch (err) {
      clearTasksPatchedOptimistic(ids);
      void rpc
        .call("getBoardSnapshot", null)
        .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
        .catch(() => undefined);
      toast.error(String(err).slice(0, 100));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleKickQueue = async () => {
    setKickBusy(true);
    try {
      const res = await rpc.call("kickProjectQueue", { projectId: scopeId });
      applySnapshot(res.snapshot);
      toast.success(
        res.startedIds.length > 0
          ? ar
            ? `تم تشغيل ${res.startedIds.length} مهمة`
            : `Started ${res.startedIds.length} task(s)`
          : ar
            ? "لا توجد مهام قابلة للتشغيل الآن"
            : "No eligible tasks right now",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setKickBusy(false);
    }
  };

  const handleRequestChanges = async (taskId: string) => {
    const feedback = (reviseDrafts[taskId] ?? "").trim();
    if (!feedback) return;
    markTasksPatchedOptimistic([taskId], { stage: "doing" });
    try {
      const res = await rpc.call("requestTaskChanges", { taskId, feedback });
      applySnapshot(res.snapshot, { source: "rpc" });
      setReviseDrafts((prev) => ({ ...prev, [taskId]: "" }));
      setReviseOpenId(null);
      toast.success(ar ? "أُعيدت المهمة للتعديل" : "Sent back for changes");
    } catch (err) {
      clearTasksPatchedOptimistic([taskId]);
      void rpc
        .call("getBoardSnapshot", null)
        .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
        .catch(() => undefined);
      toast.error(String(err).slice(0, 100));
    }
  };

  const handleSteer = async (taskId: string) => {
    const msg = (steerDrafts[taskId] ?? "").trim();
    if (!msg) return;
    try {
      const res = await rpc.call("steerRunningTask", { taskId, message: msg });
      applySnapshot(res.snapshot);
      setSteerDrafts((prev) => ({ ...prev, [taskId]: "" }));
      setSteerOpenId(null);
      toast.success(ar ? "تم إرسال التوجيه إلى السرب الجاري" : "Steering message sent");
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    }
  };

  const handleGenerateBrief = async () => {
    setBriefBusy(true);
    try {
      const res = await rpc.call("generateExecutiveBrief", { projectId: scopeId });
      applySnapshot(res.snapshot);
      setLatestBrief(res.brief);
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBriefBusy(false);
    }
  };

  const handleRunWatchdog = async () => {
    setWatchdogBusy(true);
    try {
      const res = await rpc.call("runWatchdogNow", null);
      applySnapshot(res.snapshot);
      setLastWatchdog(res.snapshot.lastWatchdogRunAt);
      toast.success(
        ar
          ? `فحص المراقب: إنعاش ${res.recoveredTasks.length}، إطلاق ${res.kickedTasks.length}، إغلاق ${res.auditedMilestones.length}`
          : `Watchdog: recovered ${res.recoveredTasks.length}, kicked ${res.kickedTasks.length}, closed ${res.auditedMilestones.length}`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setWatchdogBusy(false);
    }
  };

  const renderReviewTaskCard = (t: TaskItem, showProjectChip: boolean) => {
    const proj = projectById.get(t.projectId);
    const taskEv = evidenceByTask.get(t.id) ?? [];
    const subCounts = subtaskCountsByTask.get(t.id) ?? { done: 0, total: 0 };
    const reviseOpen = reviseOpenId === t.id;
    const holdInfo = detectHoldOrIncompleteEvidence({
      title: t.title,
      criticSummary: t.criticSummary,
      criticVerdict: t.criticVerdict,
      evidenceSummaries: taskEv.map((e) => e.summary),
      caveats: taskEv.flatMap((e) => e.caveats),
    });
    const gate = classifyOwnerBusinessGate(t);
    const gateLabels = ar ? OWNER_GATE_LABELS_AR : OWNER_GATE_LABELS_EN;
    const delegateBusy = delegatingId === t.id;

    const handleDelegate = () => {
      setDelegatingId(t.id);
      void rpc
        .call("delegateTaskToGm", { taskId: t.id })
        .then((res) => {
          applySnapshot(res.snapshot);
          toast.success(
            ar
              ? "تم تفويض المهمة للـ Executive GM للمراجعة واتخاذ القرار"
              : "Delegated to Executive GM for review",
          );
        })
        .catch((err) => toast.error(String(err).slice(0, 100)))
        .finally(() => setDelegatingId(null));
    };

    return (
      <article key={t.id} className="cc-dock-card cc-approval-card">
        <div className="cc-swarm-live-head">
          <div className="cc-chip-row cc-swarm-live-chips">
            {showProjectChip && proj ? (
              <ProjectBadge projectId={proj.projectId} name={proj.name} />
            ) : null}
            <span className={holdInfo.isHold ? "cc-pill cc-stage-blocked" : "cc-pill cc-stage-review"}>
              {holdInfo.isHold
                ? ar ? "غير جاهزة للاعتماد (HOLD)" : "Not ready (HOLD)"
                : gate.requiresOwner
                  ? gateLabels[gate.category]
                  : ar ? "بانتظار اعتمادك" : "Review"}
            </span>
            <span className={`cc-pill cc-risk-${t.riskLevel}`}>
              {riskLabels[t.riskLevel]}
            </span>
          </div>
          <div className="cc-row-actions cc-swarm-inspect-btn">
            {holdInfo.isHold ? (
              <button
                type="button"
                disabled={delegateBusy}
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={handleDelegate}
              >
                {delegateBusy
                  ? ar ? "يُحوّل..." : "Delegating..."
                  : ar ? "تفويض للـ Executive GM" : "Delegate to GM"}
              </button>
            ) : (
              <>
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
                  disabled={delegateBusy}
                  className="cc-btn cc-btn-sm"
                  onClick={handleDelegate}
                >
                  {ar ? "تفويض للـ GM" : "Delegate"}
                </button>
              </>
            )}
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              aria-expanded={reviseOpen}
              onClick={() => setReviseOpenId((prev) => (prev === t.id ? null : t.id))}
            >
              {ar ? "تعديل" : "Revise"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => onInspectTask(t.id)}
            >
              {ar ? "فحص" : "Inspect"}
            </button>
          </div>
        </div>

        <strong className="cc-item-title" dir="auto">{t.title}</strong>

        <ApprovalEvidenceView
          task={t}
          evidence={taskEv}
          subtaskCounts={subCounts}
          mode="card"
          locale={locale}
        />

        {reviseOpen ? (
          <form
            className="cc-steer-row"
            onSubmit={(e) => {
              e.preventDefault();
              void handleRequestChanges(t.id);
            }}
          >
            <input
              type="text"
              className="cc-input cc-grow"
              dir={resolveTextDir(reviseDrafts[t.id] ?? "", locale)}
              placeholder={
                ar ? "اكتب ملاحظة التعديل المطلوبة..." : "Write revision feedback..."
              }
              value={reviseDrafts[t.id] ?? ""}
              onChange={(e) =>
                setReviseDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))
              }
            />
            <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
              {ar ? "إرسال" : "Send"}
            </button>
          </form>
        ) : null}
      </article>
    );
  };

  const renderBlockedTaskCard = (t: TaskItem, showProjectChip: boolean) => {
    const proj = projectById.get(t.projectId);
    return (
      <article key={t.id} className="cc-dock-card">
        <div className="cc-swarm-live-head">
          <div className="cc-chip-row cc-swarm-live-chips">
            {showProjectChip && proj ? (
              <ProjectBadge projectId={proj.projectId} name={proj.name} />
            ) : null}
            <span className="cc-pill cc-stage-blocked">
              {ar ? "متوقفة" : "Blocked"}
            </span>
            <span className={`cc-pill cc-risk-${t.riskLevel}`}>
              {riskLabels[t.riskLevel]}
            </span>
          </div>
          <div className="cc-row-actions cc-swarm-inspect-btn">
            {t.ownerKind === "agent" ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() =>
                  void rpc
                    .call("dispatchTask", { taskId: t.id, force: true })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(ar ? "تمت إعادة تشغيل المهمة" : "Task restarted");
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
              onClick={() => onInspectTask(t.id)}
            >
              {ar ? "فحص" : "Inspect"}
            </button>
          </div>
        </div>
        <strong className="cc-item-title" dir={resolveTextDir(t.title, locale)}>{t.title}</strong>
        {t.lastError ? (
          <p className="cc-item-notes cc-line-clamp-2" dir="auto">{t.lastError}</p>
        ) : null}
      </article>
    );
  };

  const renderHumanTaskCard = (task: TaskItem, showProjectChip: boolean) => {
    const ev = taskEvalById.get(task.id);
    const proj = projectById.get(task.projectId);
    return (
      <article key={task.id} className="cc-dock-card">
        <div className="cc-swarm-live-head">
          <div className="cc-chip-row cc-swarm-live-chips">
            {showProjectChip && proj ? (
              <ProjectBadge projectId={proj.projectId} name={proj.name} />
            ) : null}
            <span className="cc-pill cc-pill-human">
              {ar ? "خطوة المالك" : "Owner step"}
            </span>
            <span className={ev?.allowed ? "cc-pill cc-pill-ok" : "cc-pill cc-pill-human"}>
              {ev?.allowed
                ? ar ? "بشري مؤكد" : "Confirmed human"
                : ar ? "يستطيع AI تنفيذه" : "AI-doable"}
            </span>
            {task.humanOnlyReason ? (
              <span className="cc-meta-chip">{reasonLabels[task.humanOnlyReason]}</span>
            ) : null}
          </div>
          <div className="cc-row-actions cc-swarm-inspect-btn">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              onClick={() =>
                void rpc
                  .call("handoffTaskToAgent", { taskId: task.id, convertSubtasks: true })
                  .then((res) => {
                    applySnapshot(res.snapshot);
                    toast.success(
                      ar ? "تم تحويل المهمة للوكيل الآلي" : "Task handed off to AI",
                    );
                  })
                  .catch((err) => toast.error(String(err).slice(0, 100)))
              }
            >
              {ar ? "تحويل للوكيل" : "Hand off to AI"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              onClick={() => onInspectTask(task.id)}
            >
              {ar ? "مراجعة واعتماد" : "Inspect"}
            </button>
          </div>
        </div>
        <strong className="cc-item-title" dir={resolveTextDir(task.title, locale)}>{task.title}</strong>
        <GenerativeInteractionRenderer
          spec={buildClientFallbackInteractionUiSpec({
            title: task.title,
            summary: task.targetOutcome || task.description || task.title,
            locale,
            risk: task.riskLevel,
          })}
          locale={locale}
          hiddenBlockTypes={["summary_header", "comparison_matrix", "quick_reply_chips"]}
          compact
        />
      </article>
    );
  };

  const renderHumanSubtaskCard = (sub: SubtaskItem, showProjectChip: boolean) => {
    const ev = subEvalById.get(sub.id);
    const parent = taskById.get(sub.taskId);
    const proj = parent ? projectById.get(parent.projectId) : undefined;
    return (
      <article key={sub.id} className="cc-dock-card">
        <div className="cc-swarm-live-head">
          <div className="cc-chip-row cc-swarm-live-chips">
            {showProjectChip && proj ? (
              <ProjectBadge projectId={proj.projectId} name={proj.name} />
            ) : null}
            <span className="cc-pill cc-pill-human">
              {ar ? "خطوة المالك" : "Owner step"}
            </span>
            <span className={ev?.allowed ? "cc-pill cc-pill-ok" : "cc-pill cc-pill-human"}>
              {ev?.allowed
                ? ar ? "بشري مؤكد" : "Confirmed human"
                : ar ? "يستطيع AI تنفيذه" : "AI-doable"}
            </span>
            {sub.humanOnlyReason ? (
              <span className="cc-meta-chip">{reasonLabels[sub.humanOnlyReason]}</span>
            ) : null}
          </div>
          <div className="cc-row-actions cc-swarm-inspect-btn">
            <button
              type="button"
              className="cc-btn cc-btn-sm"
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
              {ar ? "تحويل للوكيل" : "Hand off to AI"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              onClick={() =>
                void rpc
                  .call("updateSubtask", { id: sub.id, status: "done" })
                  .then((res) => applySnapshot(res.snapshot))
                  .catch((err) => toast.error(String(err).slice(0, 100)))
              }
            >
              {ar ? "إنجاز" : "Mark done"}
            </button>
          </div>
        </div>
        <strong className="cc-item-title" dir="auto">{sub.title}</strong>
        {parent ? <p className="cc-item-notes" dir="auto">{parent.title}</p> : null}
      </article>
    );
  };

  useRealtime("runtime-changed", (payload) => {
    if (!runtimeOpenId || !payload || typeof payload !== "object") return;
    const evt = payload as { threadId?: string };
    const openSwarm = liveSwarms.find((s) => s.taskId === runtimeOpenId);
    if (!openSwarm) return;
    if (evt.threadId && openSwarm.activeThreadId && evt.threadId !== openSwarm.activeThreadId) {
      return;
    }
    void rpc
      .call("inspectTaskRuntimeResources", { taskId: runtimeOpenId })
      .then((res) => {
        setRuntimeByTask((prev) => ({ ...prev, [runtimeOpenId]: res.resources }));
      })
      .catch(() => undefined);
  });

  const handleTakeOverLive = async (taskId: string) => {
    setV3BusyKey(`tko_start_${taskId}`);
    try {
      const res = await rpc.call("takeOverTaskLive", { taskId });
      applySnapshot(res.snapshot);
      if (res.threadId && !res.threadId.startsWith("detached_")) {
        navigate.toThread(res.threadId, { split: true });
      }
      toast.success(
        ar
          ? "أصبحت تتحكم بالجلسة مباشرة — اضغط «أنهيت — استئناف الوكيل» عند الانتهاء"
          : "Live takeover active — click Resume when ready",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setV3BusyKey(null);
    }
  };

  const handleStopChildThread = async (threadId: string) => {
    setV3BusyKey(`stop_child_${threadId}`);
    try {
      const res = await rpc.call("stopChildThread", { threadId });
      toast.success(
        res.ok
          ? ar
            ? `تم إيقاف الوكيل الفرعي (${res.stoppedIds.length})`
            : `Stopped sub-agent (${res.stoppedIds.length})`
          : ar
            ? "الوكيل الفرعي متوقف بالفعل"
            : "Sub-agent already stopped",
      );
      const desk = await rpc.call("getLiveDeskSnapshot", { projectId: scopeId });
      setLiveSwarms(desk.activeSwarms);
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setV3BusyKey(null);
    }
  };

  const handleToggleRuntime = async (taskId: string) => {
    if (runtimeOpenId === taskId) {
      setRuntimeOpenId(null);
      return;
    }
    setRuntimeOpenId(taskId);
    try {
      const res = await rpc.call("inspectTaskRuntimeResources", { taskId });
      setRuntimeByTask((prev) => ({ ...prev, [taskId]: res.resources }));
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    }
  };

  const renderSwarmRow = (sw: LiveSwarmRow, showProjectChip: boolean) => {
    const steerOpen = steerOpenId === sw.taskId;
    const runtimeOpen = runtimeOpenId === sw.taskId;
    const runtime = runtimeByTask[sw.taskId] ?? null;
    const proj = projectById.get(sw.projectId);
    return (
      <div key={sw.taskId} className="cc-swarm-compact-row">
        <div className="cc-swarm-compact-head">
          <button
            type="button"
            className="cc-swarm-title-btn"
            onClick={() => onInspectTask(sw.taskId)}
          >
            <span className="cc-chip-row">
              {showProjectChip && proj ? (
                <ProjectBadge projectId={proj.projectId} name={proj.name} />
              ) : null}
              <span className="cc-auto-status cc-auto-running cc-badge-compact">
                {sw.useSwarm ? `Swarm ×${sw.swarmMaxAgents}` : ar ? "وكيل واحد" : "Single"}
              </span>
              <span className="cc-meta-chip">{sw.seatName}</span>
              <span className="cc-meta-chip cc-ltr-num">{sw.stepLabel}</span>
              <span className="cc-meta-chip cc-ltr-num">{formatElapsed(sw.elapsedSec)}</span>
            </span>
            <span className="cc-swarm-row-title" dir={resolveTextDir(sw.title, locale)}>{sw.title}</span>
          </button>
          <div className="cc-row-actions">
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-btn-primary"
              disabled={v3BusyKey === `tko_start_${sw.taskId}`}
              onClick={() => void handleTakeOverLive(sw.taskId)}
            >
              {ar ? "تولّي مباشر" : "Take over"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              aria-expanded={runtimeOpen}
              onClick={() => void handleToggleRuntime(sw.taskId)}
            >
              {ar ? "موارد حية" : "Runtime"}
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm cc-swarm-inspect-btn"
              aria-expanded={steerOpen}
              onClick={() => setSteerOpenId((prev) => (prev === sw.taskId ? null : sw.taskId))}
            >
              {ar ? "توجيه" : "Steer"}
            </button>
          </div>
        </div>

        {runtimeOpen ? (
          <div className="cc-runtime-strip">
            {!runtime ? (
              <span className="cc-muted">{ar ? "جاري فحص التبويبات والطرفيات..." : "Inspecting tabs & terminals..."}</span>
            ) : (
              <>
                <div className="cc-chip-row">
                  <span className="cc-meta-chip cc-ltr-num">
                    {ar
                      ? `تبويبات المتصفح: ${runtime.browserTabs.length}`
                      : `Browser tabs: ${runtime.browserTabs.length}`}
                  </span>
                  <span className="cc-meta-chip cc-ltr-num">
                    {ar
                      ? `الطرفيات: ${runtime.terminals.length}`
                      : `Terminals: ${runtime.terminals.length}`}
                  </span>
                  {runtime.computerUseActive ? (
                    <span className="cc-meta-chip cc-cap-ok">
                      {ar
                        ? `Computer Use نشط${runtime.computerUseAppName ? `: ${runtime.computerUseAppName}` : ""}`
                        : `Computer Use active${runtime.computerUseAppName ? `: ${runtime.computerUseAppName}` : ""}`}
                    </span>
                  ) : null}
                </div>
                {runtime.browserTabs.map((tab) => (
                  <div key={tab.tabId} className="cc-row-between">
                    <span className="cc-meta-chip cc-ltr-num">{tab.title || tab.url}</span>
                    <div className="cc-row-actions">
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() =>
                          void rpc
                            .call("revealOrReleaseTaskBrowser", {
                              taskId: sw.taskId,
                              tabId: tab.tabId,
                              releaseLease: tab.controlled,
                            })
                            .then((r) => {
                              if (r.threadId) navigate.toThread(r.threadId, { split: true });
                            })
                            .catch((err) => toast.error(String(err).slice(0, 100)))
                        }
                      >
                        {ar ? "كشف التبويب" : "Reveal tab"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() =>
                          void rpc
                            .call("captureTaskBrowserEvidence", {
                              taskId: sw.taskId,
                              tabId: tab.tabId,
                            })
                            .then((r) => {
                              applySnapshot(r.snapshot);
                              toast.success(
                                r.ok
                                  ? ar
                                    ? "تم التقاط صورة التبويب وإرفاقها كدليل"
                                    : "Captured browser screenshot as evidence"
                                  : ar
                                    ? "تعذّر التقاط التبويب"
                                    : "Capture failed",
                              );
                            })
                            .catch((err) => toast.error(String(err).slice(0, 100)))
                        }
                      >
                        {ar ? "التقاط دليل" : "Capture"}
                      </button>
                    </div>
                  </div>
                ))}
                {runtime.terminals.map((term) => (
                  <div key={term.terminalId} className="cc-terminal-tail">
                    <span className="cc-meta-chip">{term.title} ({term.status})</span>
                    {term.tailText ? <pre dir="ltr">{term.tailText.slice(-360)}</pre> : null}
                  </div>
                ))}
              </>
            )}
          </div>
        ) : null}

        {(sw.descendants ?? []).length > 0 ? (
          <div className="cc-swarm-tree">
            {(sw.descendants ?? []).map((child) => (
              <div key={child.threadId} className="cc-swarm-child-row">
                <div className="cc-chip-row">
                  <span className="cc-meta-chip">{child.status}</span>
                  <span className="cc-subtask-title" dir={resolveTextDir(child.title, locale)}>
                    {child.title}
                  </span>
                  {child.model ? (
                    <span className="cc-meta-chip cc-ltr-num" dir="ltr">
                      {child.model}
                    </span>
                  ) : null}
                  {child.elapsedSec > 0 ? (
                    <span className="cc-meta-chip cc-ltr-num">
                      {formatElapsed(child.elapsedSec)}
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-danger"
                  disabled={v3BusyKey === `stop_child_${child.threadId}`}
                  onClick={() => void handleStopChildThread(child.threadId)}
                >
                  {ar ? "إيقاف فرعي" : "Stop child"}
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {steerOpen ? (
          <form
            className="cc-steer-row"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSteer(sw.taskId);
            }}
          >
            <input
              type="text"
              className="cc-input cc-grow"
              dir={resolveTextDir(steerDrafts[sw.taskId] ?? "", locale)}
              placeholder={
                ar ? "أرسل توجيهاً فورياً لهذا السرب..." : "Send instant steering to this Swarm..."
              }
              value={steerDrafts[sw.taskId] ?? ""}
              onChange={(e) =>
                setSteerDrafts((prev) => ({ ...prev, [sw.taskId]: e.target.value }))
              }
            />
            <button type="submit" className="cc-btn cc-btn-sm cc-btn-primary">
              {ar ? "إرسال" : "Send"}
            </button>
          </form>
        ) : null}
      </div>
    );
  };

  const isFirstRun =
    !scopeId &&
    snapshot.tasks.length === 0 &&
    visibleProjects.every((p) => !p.ultimateGoal.trim()) &&
    humanEscalations.length === 0 &&
    openDecisions.length === 0;

  const showIdleQueueBanner =
    needsYouCount === 0 &&
    runningCount === 0 &&
    !projectPaused &&
    idleBacklogAgentTasks.length > 0;

  const showAutoAdvanceDisabledBanner = Boolean(
    selectedProject &&
      selectedProject.autonomyMode !== "supervised" &&
      !selectedProject.pausedByOwner &&
      !selectedProject.autoAdvancePipeline,
  );

  const showDeadlockedBlockedBanner =
    needsYouCount === 0 &&
    runningCount === 0 &&
    !projectPaused &&
    idleBacklogAgentTasks.length === 0 &&
    gmManagedBlockedTasks.length > 0 &&
    Boolean(selectedProject && selectedProject.autonomyMode !== "supervised");

  const briefScopeLabel = selectedProject
    ? selectedProject.name
    : ar
      ? `جميع المشاريع (${visibleProjects.length})`
      : `All projects (${visibleProjects.length})`;
  const liveBriefSummary = ar
    ? `${briefScopeLabel}: ${runningCount} قيد التنفيذ، ${needsYouCount} بانتظارك${gmReviewCount > 0 ? `، ${gmReviewCount} مراجعة GM` : ""}${gmWaitingCount > 0 ? `، ${gmWaitingCount} مؤجّل (GM)` : ""}، ${realBlockedCount} متوقفة${idleBacklogAgentTasks.length > 0 ? `، ${idleBacklogAgentTasks.length} في الانتظار` : ""}، ${autoApprovedTotal} معتمدة آلياً.`
    : `${briefScopeLabel}: ${runningCount} running, ${needsYouCount} awaiting you${gmReviewCount > 0 ? `, ${gmReviewCount} GM review` : ""}${gmWaitingCount > 0 ? `, ${gmWaitingCount} deferred (GM)` : ""}, ${realBlockedCount} blocked${idleBacklogAgentTasks.length > 0 ? `, ${idleBacklogAgentTasks.length} queued` : ""}, ${autoApprovedTotal} auto-approved.`;

  const selectedAccent = selectedProject ? projectAccentHex(selectedProject.name) : undefined;

  return (
    <section className="cc-panel" aria-label={ar ? "قمرة الآن" : "Focus Cockpit"}>
      {/* 1. Compact Mission Header + Live Scope Pulse */}
      <div
        className={selectedProject ? "cc-mission-bar cc-mission-bar-accent" : "cc-mission-bar"}
        style={selectedAccent ? ({ "--cc-proj-accent": selectedAccent } as React.CSSProperties) : undefined}
      >
        <div className="cc-mission-head">
          <div className="cc-goal-main">
            <div className="cc-chip-row">
              {selectedProject ? (
                <ProjectAvatar
                  projectId={selectedProject.projectId}
                  name={selectedProject.name}
                  size="lg"
                />
              ) : null}
              <h2 className="cc-hero-title">
                {selectedProject
                  ? selectedProject.name
                  : ar
                    ? `جميع المشاريع (${visibleProjects.length})`
                    : `All Projects (${visibleProjects.length})`}
              </h2>
              {projectPaused ? (
                <span className="cc-pill cc-stage-blocked">
                  {ar ? "متوقف مؤقتاً" : "Paused"}
                </span>
              ) : projectSilentlyPaused ? (
                <span className="cc-pill cc-stage-blocked">
                  {ar ? "متوقف (يتطلب استعادة)" : "Paused (recovering)"}
                </span>
              ) : (
                <>
                  <span className="cc-pill cc-stage-doing">
                    <span className="cc-ltr-num">{runningCount}</span>{" "}
                    {ar ? "يعمل تلقائياً" : "live"}
                  </span>
                  {isOvernightActive ? (
                    <span className="cc-pill cc-stage-done">
                      {ar ? "وضع ليلي نشط" : "Overnight auto"}
                      {overnightAutoCount > 0 ? (
                        <>
                          {" "}
                          <span className="cc-ltr-num">({overnightAutoCount})</span>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </>
              )}
              <span className="cc-meta-chip">
                <span className="cc-ltr-num">{formatAgo(lastWatchdog, ar)}</span>
              </span>
            </div>

            <div className="cc-pulse-strip" dir={ar ? "rtl" : "ltr"}>
              {ar ? (
                <>
                  <span className="cc-pulse-item">جاري: <span className="cc-ltr-num">{runningCount}</span></span>
                  <span className="cc-pulse-item">بانتظارك: <span className="cc-ltr-num">{needsYouCount}</span></span>
                  {gmReviewCount > 0 ? (
                    <span className="cc-pulse-item">مراجعة <bdi>GM</bdi>: <span className="cc-ltr-num">{gmReviewCount}</span></span>
                  ) : null}
                  {gmWaitingCount > 0 ? (
                    <span className="cc-pulse-item">مؤجّل (<bdi>GM</bdi>): <span className="cc-ltr-num">{gmWaitingCount}</span></span>
                  ) : null}
                  <span className="cc-pulse-item">متوقف: <span className="cc-ltr-num">{realBlockedCount}</span></span>
                  <span className="cc-pulse-item">مكتمل: <span className="cc-ltr-num">{doneCount}/{scopedTasks.length}</span></span>
                </>
              ) : (
                <>
                  <span className="cc-pulse-item cc-ltr-num">{`Running: ${runningCount}`}</span>
                  <span className="cc-pulse-item cc-ltr-num">{`Needs you: ${needsYouCount}`}</span>
                  {gmReviewCount > 0 ? (
                    <span className="cc-pulse-item cc-ltr-num">{`GM review: ${gmReviewCount}`}</span>
                  ) : null}
                  {gmWaitingCount > 0 ? (
                    <span className="cc-pulse-item cc-ltr-num">{`Deferred (GM): ${gmWaitingCount}`}</span>
                  ) : null}
                  <span className="cc-pulse-item cc-ltr-num">{`Blocked: ${realBlockedCount}`}</span>
                  <span className="cc-pulse-item cc-ltr-num">{`Done: ${doneCount}/${scopedTasks.length}`}</span>
                </>
              )}
            </div>

            <div className="cc-prog-row">
              <div className="cc-dual-bar cc-dual-bar-lg">
                <span className="cc-bar-active" style={{ width: `${activePct}%` }} />
                <span className="cc-bar-verified" style={{ width: `${verifiedPct}%` }} />
              </div>
              <span className="cc-prog-caption cc-ltr-num">
                {doneCount}/{scopedTasks.length} · {verifiedPct}%
              </span>
            </div>
          </div>

          <div className="cc-row-actions">
            {reviewTasks.length > 0 ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={triageBusy}
                onClick={() => {
                  setTriageBusy(true);
                  void rpc
                    .call("retriagePendingReviews", { projectId: scopeId })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      toast.success(
                        ar
                          ? `فرز GM: اعتماد ${res.autoApprovedIds.length}، إحالة ${res.routedToGmIds.length} للـ GM، إبقاء ${res.keptForOwnerIds.length} لك`
                          : `Triaged: ${res.autoApprovedIds.length} auto-approved, ${res.routedToGmIds.length} routed to GM, ${res.keptForOwnerIds.length} kept`,
                      );
                    })
                    .catch((err) => toast.error(String(err).slice(0, 100)))
                    .finally(() => setTriageBusy(false));
                }}
              >
                {triageBusy
                  ? ar ? "يفرز..." : "Triaging..."
                  : ar ? "فرز المعلّقات عبر GM" : "Triage via GM"}
              </button>
            ) : null}
            {showHeaderBatchApprove ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                disabled={batchBusy}
                onClick={() => void handleBatchApprove()}
              >
                {batchBusy
                  ? ar ? "يعتمد..." : "Approving..."
                  : ar ? `اعتماد الكل (${reviewTasks.length})` : `Approve all (${reviewTasks.length})`}
              </button>
            ) : null}
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              disabled={watchdogBusy}
              onClick={() => void handleRunWatchdog()}
            >
              {watchdogBusy ? (ar ? "يفحص..." : "Checking...") : ar ? "فحص الآن" : "Sweep now"}
            </button>
            <button
              type="button"
              className={
                projectPaused ? "cc-btn cc-btn-sm cc-btn-primary" : "cc-btn cc-btn-sm cc-btn-danger"
              }
              disabled={pauseBusy}
              onClick={() => void handleTogglePause()}
            >
              {projectPaused
                ? ar ? "استئناف العمل" : "Resume all"
                : ar ? "إيقاف مؤقت للكل" : "Pause all"}
            </button>
          </div>
        </div>

        {selectedProject ? (
          <div className="cc-mission-controls">
            <div className="cc-autonomy-group" role="group" aria-label={ar ? "وضع الاستقلالية" : "Autonomy mode"}>
              <span className="cc-label">{ar ? "الاستقلالية:" : "Autonomy:"}</span>
              <div className="cc-autonomy-pills">
                {AUTONOMY_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={selectedProject.autonomyMode === mode}
                    onClick={() => void handleSetMode(mode)}
                  >
                    {modeLabels[mode]}
                  </button>
                ))}
              </div>
            </div>

            <div className="cc-chip-row">
              <label htmlFor="cc-max-swarms" className="cc-label">
                {ar ? "التوازي:" : "Max Swarms:"}
              </label>
              <select
                id="cc-max-swarms"
                className="cc-select cc-swarm-select"
                value={String(selectedProject.maxConcurrentSwarms)}
                onChange={(e) =>
                  void rpc
                    .call("setProjectAutonomy", {
                      projectId: selectedProject.projectId,
                      maxConcurrentSwarms: Number(e.target.value),
                    })
                    .then((res) => applySnapshot(res.snapshot))
                }
              >
                {[1, 2, 3, 4, 6, 8].map((n) => (
                  <option key={n} value={String(n)}>{n}</option>
                ))}
              </select>
            </div>
          </div>
        ) : null}
      </div>

      {/* Degraded Provider Alert */}
      {degradedProviders.length > 0 ? (
        <div className="cc-provider-strip">
          {degradedProviders.map((ph) => (
            <div key={ph.providerId} className="cc-taste-chip">
              <span className="cc-cell-strong">{ph.providerId}</span>
              <span className={ph.status === "blocked" ? "cc-pill cc-stage-blocked" : "cc-pill cc-stage-review"}>
                {ph.status}
              </span>
              {ph.usedPercent !== null ? (
                <span className="cc-meta-chip cc-ltr-num">{ph.usedPercent}%</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {/* 2A. ALL PROJECTS VIEW — Colored Per-Project Command Groups (Decision 1A) */}
      {!scopeId ? (
        <div className="cc-section-block">
          {projectBuckets.length > 1 ? (
            <div className="cc-proj-filter-bar" role="group" aria-label={ar ? "تصفية سريعة حسب المشروع" : "Quick project filter"}>
              <button
                type="button"
                className="cc-proj-filter-chip"
                aria-pressed={filterProjectId === null}
                onClick={() => {
                  setFilterProjectId(null);
                  onFilterProject?.(null);
                }}
              >
                <span>
                  {ar ? (
                    <>
                      الكل (<span className="cc-ltr-num">{projectBuckets.length}</span> مشاريع)
                    </>
                  ) : (
                    <>
                      All (<span className="cc-ltr-num">{projectBuckets.length}</span>)
                    </>
                  )}
                </span>
              </button>
              {projectBuckets.map((bucket) => (
                <button
                  key={bucket.project.projectId}
                  type="button"
                  className="cc-proj-filter-chip"
                  style={{ "--cc-proj-accent": bucket.accent } as React.CSSProperties}
                  aria-pressed={filterProjectId === bucket.project.projectId}
                  onClick={() => {
                    const next =
                      filterProjectId === bucket.project.projectId
                        ? null
                        : bucket.project.projectId;
                    setFilterProjectId(next);
                    onFilterProject?.(next);
                  }}
                >
                  <ProjectAvatar
                    projectId={bucket.project.projectId}
                    name={bucket.project.name}
                    size="xs"
                  />
                  <span dir="auto">{bucket.project.name}</span>
                  {bucket.needsYouCount > 0 ? (
                    <span className="cc-proj-count-amber">
                      {ar ? (
                        <>
                          <span className="cc-ltr-num">{bucket.needsYouCount}</span> بانتظارك
                        </>
                      ) : (
                        <span className="cc-ltr-num">{bucket.needsYouCount} pending</span>
                      )}
                    </span>
                  ) : null}
                  {bucket.liveSwarms.length > 0 ? (
                    <span className="cc-proj-count-green">
                      {ar ? (
                        <>
                          <span className="cc-ltr-num">{bucket.liveSwarms.length}</span> يعمل
                        </>
                      ) : (
                        <span className="cc-ltr-num">{bucket.liveSwarms.length} live</span>
                      )}
                    </span>
                  ) : null}
                  {bucket.needsYouCount === 0 &&
                  bucket.liveSwarms.length === 0 &&
                  bucket.gmReviewCount > 0 ? (
                    <span className="cc-meta-chip">
                      {ar ? (
                        <>
                          <span className="cc-ltr-num">{bucket.gmReviewCount}</span> مراجعة <bdi>GM</bdi>
                        </>
                      ) : (
                        <span className="cc-ltr-num">{bucket.gmReviewCount} GM</span>
                      )}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : null}

          {needsYouCount > 0 ? (
            <div className="cc-row-actions cc-focus-deck-launch-row">
              <button
                type="button"
                className="cc-btn cc-btn-primary cc-genui-touch-btn"
                onClick={() => setFocusDeckOpen(true)}
              >
                {ar
                  ? `غرفة القرار التفاعلية (${needsYouCount})`
                  : `Decision Focus Deck (${needsYouCount})`}
              </button>
            </div>
          ) : null}

          {globalOpenDecisions.length > 0 ? (
            <ClarificationCards
              cards={globalOpenDecisions}
              projects={visibleProjects}
              locale={locale}
              title={
                ar
                  ? `قرارات عامة (${globalOpenDecisions.length})`
                  : `Global decisions (${globalOpenDecisions.length})`
              }
            />
          ) : null}

          <LiveTakeoverTray
            pendingInteractions={scopedPendingInteractions}
            takeovers={scopedTakeovers}
            locale={locale}
            onInspectTask={onInspectTask}
          />

          {showIdleQueueBanner ? (
            <div className="cc-calm-empty">
              <span className="cc-item-title">
                {ar
                  ? `تبقّى ${idleBacklogAgentTasks.length} مهمة في الانتظار بدون تشغيل حالياً`
                  : `${idleBacklogAgentTasks.length} queued task(s) are idle`}
              </span>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                disabled={kickBusy}
                onClick={() => void handleKickQueue()}
              >
                {kickBusy ? (ar ? "يُشغّل..." : "Starting...") : ar ? "تشغيل المتبقي" : "Start queued"}
              </button>
            </div>
          ) : isFirstRun ? (
            <div className="cc-onboarding-card" role="region" aria-label={ar ? "البدء السريع" : "Quick start"}>
              <div className="cc-onboarding-head">
                <h3 className="cc-hero-title">
                  {ar ? "مرحباً بك في Command Center" : "Welcome to Command Center"}
                </h3>
                <p className="cc-item-notes">
                  {ar
                    ? "مدير تنفيذي واحد يدير جميع مشاريعك وأسرابك تلقائياً ولا يزعجك إلا بالقرارات الحصرية للمالك."
                    : "One Executive GM orchestrates all projects and Swarms autonomously, surfacing only exclusive owner gates."}
                </p>
              </div>
              <ol className="cc-onboarding-steps">
                <li>
                  <span className="cc-onboarding-num cc-ltr-num">1</span>
                  <span>
                    {ar
                      ? "اختر مشروعك واكتب الهدف النهائي ليبدأ الطيار الآلي بالتخطيط."
                      : "Pick a project and set its ultimate goal to start Autopilot planning."}
                  </span>
                </li>
                <li>
                  <span className="cc-onboarding-num cc-ltr-num">2</span>
                  <span>
                    {ar
                      ? "اضبط مستوى الاستقلالية (إشراف، بوابات، أو استقلالية كاملة) وحدد النماذج."
                      : "Choose autonomy mode (Supervised, Gated, or Full Autonomous) and models."}
                  </span>
                </li>
                <li>
                  <span className="cc-onboarding-num cc-ltr-num">3</span>
                  <span>
                    {ar
                      ? "شغّل المدير العام الموحّد وتابع الإنجاز الفعلي والأدلة من تبويب الآن."
                      : "Start your single Executive GM and review verified progress here."}
                  </span>
                </li>
              </ol>
              <div className="cc-row-actions">
                <button
                  type="button"
                  className="cc-btn cc-btn-primary"
                  onClick={() => {
                    const firstProj = visibleProjects[0];
                    if (firstProj && onSelectProject) {
                      onSelectProject(firstProj.projectId);
                      setPlanView("list");
                      setActiveTab("plan");
                    } else {
                      setActiveTab("projects");
                    }
                  }}
                >
                  {ar ? "إعداد أول مشروع وهدفه" : "Set first project goal"}
                </button>
                <button
                  type="button"
                  className="cc-btn"
                  disabled={onboardingGmBusy}
                  onClick={() => {
                    setOnboardingGmBusy(true);
                    void rpc
                      .call("ensureGmThread", { forceRecreate: false })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar ? "تم تشغيل المدير العام الموحّد" : "Executive GM started",
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                      .finally(() => setOnboardingGmBusy(false));
                  }}
                >
                  {onboardingGmBusy
                    ? ar ? "جاري التشغيل..." : "Starting..."
                    : ar ? "تشغيل المدير العام الموحّد" : "Start Executive GM"}
                </button>
              </div>
            </div>
          ) : visibleBuckets.length === 0 ? (
            <div className="cc-section-block">
              {scopedPendingInteractions.length === 0 && scopedTakeovers.length === 0 ? (
                <div className="cc-calm-empty">
                  <span className="cc-item-title">
                    {ar
                      ? "كل شيء يعمل تلقائياً — لا إجراء مطلوب منك الآن"
                      : "Everything is running autonomously — no action needed right now"}
                  </span>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="cc-proj-groups-stack">
              {visibleBuckets.map((bucket) => {
                const pid = bucket.project.projectId;
                const isCollapsed = Boolean(collapsedGroups[pid]);
                const swarmsExpanded = Boolean(expandedSwarmProjects[pid]);
                const shownSwarms = swarmsExpanded
                  ? bucket.liveSwarms
                  : bucket.liveSwarms.slice(0, 3);
                const hiddenSwarmCount = bucket.liveSwarms.length - shownSwarms.length;
                const hasNeeds =
                  bucket.humanEscalations.length > 0 ||
                  bucket.reviewTasks.length > 0 ||
                  bucket.orphanedBlockedTasks.length > 0 ||
                  bucket.humanTasks.length > 0 ||
                  bucket.humanSubtasks.length > 0 ||
                  bucket.openDecisions.length > 0;

                return (
                  <section
                    key={pid}
                    data-project-group={pid}
                    aria-label={bucket.project.name}
                    className="cc-proj-group"
                    style={{ "--cc-proj-accent": bucket.accent } as React.CSSProperties}
                  >
                    <div className="cc-proj-group-head">
                      <div className="cc-proj-group-id">
                        <ProjectAvatar
                          projectId={pid}
                          name={bucket.project.name}
                          size="md"
                        />
                        <div className="cc-proj-group-meta">
                          <div className="cc-chip-row">
                            <h3 className="cc-proj-group-title" dir="auto">
                              {bucket.project.name}
                            </h3>
                            {bucket.needsYouCount > 0 ? (
                              <span className="cc-pill cc-stage-review">
                                {ar ? (
                                  <>
                                    بانتظارك: <span className="cc-ltr-num">{bucket.needsYouCount}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">Needs you: {bucket.needsYouCount}</span>
                                )}
                              </span>
                            ) : null}
                            {bucket.liveSwarms.length > 0 ? (
                              <span className="cc-pill cc-stage-doing">
                                {ar ? (
                                  <>
                                    يعمل: <span className="cc-ltr-num">{bucket.liveSwarms.length}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">Live: {bucket.liveSwarms.length}</span>
                                )}
                              </span>
                            ) : null}
                            {bucket.gmEscalations.length > 0 ? (
                              <span className="cc-meta-chip">
                                {ar ? (
                                  <>
                                    معالجة <bdi>GM</bdi>: <span className="cc-ltr-num">{bucket.gmEscalations.length}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">GM: {bucket.gmEscalations.length}</span>
                                )}
                              </span>
                            ) : null}
                            {bucket.gmReviewCount > 0 ? (
                              <span className="cc-pill cc-stage-gm-review">
                                {ar ? (
                                  <>
                                    مراجعة <bdi>GM</bdi>: <span className="cc-ltr-num">{bucket.gmReviewCount}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">GM review: {bucket.gmReviewCount}</span>
                                )}
                              </span>
                            ) : null}
                            {bucket.gmWaitingCount > 0 ? (
                              <span className="cc-meta-chip">
                                {ar ? (
                                  <>
                                    مؤجّل <bdi>GM</bdi>: <span className="cc-ltr-num">{bucket.gmWaitingCount}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">Deferred GM: {bucket.gmWaitingCount}</span>
                                )}
                              </span>
                            ) : null}
                            {bucket.realBlockedCount > 0 ? (
                              <span className="cc-pill cc-stage-blocked">
                                {ar ? (
                                  <>
                                    متوقف: <span className="cc-ltr-num">{bucket.realBlockedCount}</span>
                                  </>
                                ) : (
                                  <span className="cc-ltr-num">Blocked: {bucket.realBlockedCount}</span>
                                )}
                              </span>
                            ) : null}
                          </div>
                          <div className="cc-proj-group-prog">
                            <div className="cc-dual-bar">
                              <span className="cc-bar-active" style={{ width: `${bucket.progress.activePct}%` }} />
                              <span className="cc-bar-verified" style={{ width: `${bucket.progress.verifiedPct}%` }} />
                            </div>
                            <span className="cc-prog-caption cc-ltr-num">
                              {bucket.progress.doneTasks}/{bucket.progress.totalTasks} · {bucket.progress.verifiedPct}%
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="cc-row-actions">
                        {bucket.reviewTasks.length >= 2 ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-btn-primary"
                            disabled={batchBusy}
                            onClick={() => void handleBatchApprove(bucket.reviewTasks)}
                          >
                            {projectsWithReviewsCount >= 2
                              ? ar
                                ? `اعتماد مهام المشروع (${bucket.reviewTasks.length})`
                                : `Approve project (${bucket.reviewTasks.length})`
                              : ar
                                ? `اعتماد الكل (${bucket.reviewTasks.length})`
                                : `Approve all (${bucket.reviewTasks.length})`}
                          </button>
                        ) : null}
                        {onOpenProjectGm ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() => onOpenProjectGm(pid)}
                          >
                            {ar ? (
                              <>
                                محادثة <bdi>GM</bdi>
                              </>
                            ) : (
                              "GM Chat"
                            )}
                          </button>
                        ) : null}
                        {onSelectProject ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() => onSelectProject(pid)}
                          >
                            {ar ? "فتح" : "Open"}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-icon-btn-sm"
                          aria-expanded={!isCollapsed}
                          aria-label={
                            isCollapsed
                              ? ar ? `توسيع ${bucket.project.name}` : `Expand ${bucket.project.name}`
                              : ar ? `طي ${bucket.project.name}` : `Collapse ${bucket.project.name}`
                          }
                          onClick={() =>
                            setCollapsedGroups((prev) => ({ ...prev, [pid]: !isCollapsed }))
                          }
                        >
                          {isCollapsed ? "▸" : "▾"}
                        </button>
                      </div>
                    </div>

                    {!isCollapsed ? (
                      <div className="cc-proj-group-body">
                        {hasNeeds ? (
                          <div className="cc-proj-subsection">
                            <span className="cc-proj-sublabel cc-sublabel-amber">
                              {ar ? "يحتاجك الآن" : "Needs you now"}
                            </span>
                            <div className="cc-list">
                              {bucket.humanEscalations.map((esc) => (
                                <NeedsYouCard
                                  key={esc.id}
                                  escalation={esc}
                                  taskTitle={taskById.get(esc.taskId)?.title ?? esc.taskId}
                                  locale={locale}
                                  onInspectTask={onInspectTask}
                                />
                              ))}
                              {bucket.reviewTasks.map((t) => renderReviewTaskCard(t, false))}
                              {bucket.orphanedBlockedTasks.map((t) => renderBlockedTaskCard(t, false))}
                              {bucket.humanTasks.map((t) => renderHumanTaskCard(t, false))}
                              {bucket.humanSubtasks.map((s) => renderHumanSubtaskCard(s, false))}
                            </div>
                            {bucket.openDecisions.length > 0 ? (
                              <ClarificationCards
                                cards={bucket.openDecisions}
                                projects={visibleProjects}
                                locale={locale}
                                title={
                                  ar
                                    ? `أسئلة وخيارات تصميم (${bucket.openDecisions.length})`
                                    : `Questions & design options (${bucket.openDecisions.length})`
                                }
                              />
                            ) : null}
                          </div>
                        ) : null}

                        {bucket.liveSwarms.length > 0 ? (
                          <div className="cc-proj-subsection">
                            <div className="cc-row-between">
                              <span className="cc-proj-sublabel cc-sublabel-green cc-ltr-num">
                                {ar ? `يعمل الآن (${bucket.liveSwarms.length})` : `Running now (${bucket.liveSwarms.length})`}
                              </span>
                              <button
                                type="button"
                                className="cc-subtask-toggle-btn"
                                onClick={() => {
                                  if (onSelectProject) onSelectProject(pid);
                                  setPlanView("list");
                                  setActiveTab("plan");
                                }}
                              >
                                {ar ? "عرض الخطة" : "Open plan"}
                              </button>
                            </div>
                            <div className="cc-swarm-compact-list">
                              {shownSwarms.map((sw) => renderSwarmRow(sw, false))}
                            </div>
                            {hiddenSwarmCount > 0 ? (
                              <button
                                type="button"
                                className="cc-subtask-toggle-btn"
                                onClick={() =>
                                  setExpandedSwarmProjects((prev) => ({ ...prev, [pid]: true }))
                                }
                              >
                                {ar ? `عرض كل الأسراب (+${hiddenSwarmCount})` : `Show all Swarms (+${hiddenSwarmCount})`}
                              </button>
                            ) : null}
                          </div>
                        ) : null}

                        {bucket.gmEscalations.length > 0 ? (
                          <details className="cc-calm-details">
                            <summary className="cc-calm-summary">
                              <span className="cc-calm-summary-text">
                                {ar
                                  ? `تحت معالجة GM الإدارية (${bucket.gmEscalations.length})`
                                  : `Handled by GM (${bucket.gmEscalations.length})`}
                              </span>
                            </summary>
                            <div className="cc-calm-details-body">
                              {bucket.gmEscalations.map((esc) => (
                                <div key={esc.id} className="cc-feed-row">
                                  <span className="cc-meta-chip">
                                    {esc.level === "project_gm" ? "L1 Project GM" : "L2 Executive GM"}
                                  </span>
                                  <span className="cc-subtask-title" dir="auto">
                                    {taskById.get(esc.taskId)?.title ?? esc.taskId}: {esc.obstacleSummary}
                                  </span>
                                  <button
                                    type="button"
                                    className="cc-btn cc-btn-sm"
                                    onClick={() => onInspectTask(esc.taskId)}
                                  >
                                    {ar ? "فحص" : "Inspect"}
                                  </button>
                                </div>
                              ))}
                            </div>
                          </details>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </div>
          )}

          {quietProjects.length > 0 && !filterProjectId ? (
            <details className="cc-calm-details">
              <summary className="cc-calm-summary">
                <span className="cc-calm-summary-text cc-ltr-num">
                  {ar
                    ? `مشاريع هادئة حالياً (${quietProjects.length})`
                    : `Quiet projects (${quietProjects.length})`}
                </span>
              </summary>
              <div className="cc-calm-details-body">
                <div className="cc-idle-project-grid">
                  {quietProjects.map((proj) => (
                    <button
                      key={proj.projectId}
                      type="button"
                      className="cc-idle-project-chip"
                      style={{ "--cc-proj-accent": projectAccentHex(proj.name) } as React.CSSProperties}
                      onClick={() => {
                        if (onSelectProject) onSelectProject(proj.projectId);
                      }}
                    >
                      <span className="cc-chip-row">
                        <ProjectAvatar projectId={proj.projectId} name={proj.name} size="xs" />
                        <span dir="auto">{proj.name}</span>
                      </span>
                      <span className="cc-meta-chip">{ar ? "فتح" : "Open"}</span>
                    </button>
                  ))}
                </div>
              </div>
            </details>
          ) : null}
        </div>
      ) : (
        /* 2B. SINGLE PROJECT VIEW */
        <>
          <div className="cc-section-block">
            <div className="cc-row-between">
              <h3 className="cc-section-title">
                {ar ? `يحتاجك الآن (${needsYouCount})` : `Needs you now (${needsYouCount})`}
              </h3>
              <div className="cc-row-actions">
                {humanCount > 0 && convertibleCount > 0 ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    onClick={() =>
                      void rpc
                        .call("auditAndConvertHumanTasks", { projectId: scopeId, apply: true })
                        .then((res) => {
                          applySnapshot(res.snapshot);
                          toast.success(
                            ar
                              ? `تم تحويل ${res.convertedTasks} مهمة و${res.convertedSubtasks} خطوة للوكيل الآلي`
                              : `Converted ${res.convertedTasks} task(s) and ${res.convertedSubtasks} subtask(s) to AI`,
                          );
                        })
                        .catch((err) => toast.error(String(err).slice(0, 100)))
                    }
                  >
                    {ar
                      ? `تحويل كل ما يستطيع AI تنفيذه (${convertibleCount})`
                      : `Hand off all AI-doable (${convertibleCount})`}
                  </button>
                ) : null}
              </div>
            </div>

            <LiveTakeoverTray
              pendingInteractions={scopedPendingInteractions}
              takeovers={scopedTakeovers}
              locale={locale}
              onInspectTask={onInspectTask}
            />

            {showAutoAdvanceDisabledBanner && selectedProject ? (
              <div className="cc-calm-empty">
                <span className="cc-item-title">
                  {ar
                    ? "التقدّم التلقائي للمراحل متوقّف حالياً على هذا المشروع"
                    : "Pipeline auto-advance is currently disabled on this project"}
                </span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={autoAdvanceBusy}
                  onClick={() => {
                    setAutoAdvanceBusy(true);
                    void rpc
                      .call("updateProjectProfile", {
                        projectId: selectedProject.projectId,
                        autoAdvancePipeline: true,
                      })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar
                            ? "تمت إعادة تفعيل التقدّم التلقائي"
                            : "Auto-advance re-enabled",
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                      .finally(() => setAutoAdvanceBusy(false));
                  }}
                >
                  {autoAdvanceBusy
                    ? ar ? "جاري التفعيل..." : "Enabling..."
                    : ar ? "إعادة تفعيل التقدّم التلقائي" : "Re-enable auto-advance"}
                </button>
              </div>
            ) : null}

          {showIdleQueueBanner ? (
              <div className="cc-calm-empty">
                <span className="cc-item-title">
                  {ar
                    ? `تبقّى ${idleBacklogAgentTasks.length} مهمة في الانتظار بدون تشغيل حالياً`
                    : `${idleBacklogAgentTasks.length} queued task(s) are idle`}
                </span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={kickBusy}
                  onClick={() => void handleKickQueue()}
                >
                  {kickBusy ? (ar ? "يُشغّل..." : "Starting...") : ar ? "تشغيل المتبقي" : "Start queued"}
                </button>
              </div>
            ) : showDeadlockedBlockedBanner ? (
              <div className="cc-calm-empty">
                <span className="cc-item-title" dir={ar ? "rtl" : "ltr"}>
                  {ar ? (
                    <>
                      لا توجد مهام تعمل حالياً —{" "}
                      <span className="cc-ltr-num">{gmManagedBlockedTasks.length}</span>{" "}
                      مهمة متوقفة بانتظار فكّ الجمود عبر <bdi>Executive GM</bdi>
                    </>
                  ) : (
                    `No tasks running right now — ${gmManagedBlockedTasks.length} task(s) parked awaiting Executive GM unblock`
                  )}
                </span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={blockedTriageBusy}
                  onClick={() => {
                    setBlockedTriageBusy(true);
                    void rpc
                      .call("requestGmBlockedTriage", { projectId: scopeId })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar
                            ? `تم تنبيه GM لفكّ الجمود (${res.notifiedProjects.length})`
                            : `Notified GM to unblock (${res.notifiedProjects.length})`,
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                      .finally(() => setBlockedTriageBusy(false));
                  }}
                >
                  {blockedTriageBusy
                    ? ar ? "جاري التنبيه..." : "Notifying..."
                    : ar ? "فكّ الجمود عبر GM الآن" : "Unblock via GM now"}
                </button>
              </div>
            ) : needsYouCount === 0 ? (
              <div className="cc-calm-empty">
                <span className="cc-item-title">
                  {ar
                    ? "كل شيء يعمل تلقائياً — لا إجراء مطلوب منك الآن"
                    : "Everything is running autonomously — no action needed right now"}
                </span>
              </div>
            ) : (
              <div className="cc-list">
                {humanEscalations.map((esc) => (
                  <NeedsYouCard
                    key={esc.id}
                    escalation={esc}
                    taskTitle={taskById.get(esc.taskId)?.title ?? esc.taskId}
                    locale={locale}
                    onInspectTask={onInspectTask}
                  />
                ))}
                {reviewTasks.map((t) => renderReviewTaskCard(t, false))}
                {ownerManualBlockedTasks.map((t) => renderBlockedTaskCard(t, false))}
                {humanTasks.map((t) => renderHumanTaskCard(t, false))}
                {humanSubtasks.map((s) => renderHumanSubtaskCard(s, false))}
              </div>
            )}
          </div>

          {openDecisions.length > 0 ? (
            <ClarificationCards
              cards={openDecisions}
              projects={visibleProjects}
              locale={locale}
              title={
                ar
                  ? `أسئلة وخيارات تصميم مفتوحة (${openDecisions.length})`
                  : `Open questions & design options (${openDecisions.length})`
              }
            />
          ) : null}

          {gmEscalations.length > 0 ? (
            <details className="cc-calm-details">
              <summary className="cc-calm-summary">
                <span className="cc-calm-summary-text">
                  {ar ? (
                    <>
                      تحت المعالجة الإدارية: <bdi>Project GM / Executive GM</bdi> يعالج {gmEscalations.length} عائق تلقائياً
                    </>
                  ) : (
                    `Handled by management: ${gmEscalations.length} obstacle(s) with Project GM / Executive GM`
                  )}
                </span>
              </summary>
              <div className="cc-calm-details-body">
                {gmEscalations.map((esc) => (
                  <div key={esc.id} className="cc-feed-row">
                    <span className="cc-meta-chip">
                      {esc.level === "project_gm" ? "L1 Project GM" : "L2 Executive GM"}
                    </span>
                    <span className="cc-subtask-title" dir="auto">
                      {taskById.get(esc.taskId)?.title ?? esc.taskId}: {esc.obstacleSummary}
                    </span>
                    <button
                      type="button"
                      className="cc-btn cc-btn-sm"
                      onClick={() => onInspectTask(esc.taskId)}
                    >
                      {ar ? "فحص" : "Inspect"}
                    </button>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          <div className="cc-section-block">
            <div className="cc-row-between">
              <h3 className="cc-section-title">
                {ar ? `يعمل الآن (${liveSwarms.length})` : `Running now (${liveSwarms.length})`}
              </h3>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() => {
                  setPlanView("list");
                  setActiveTab("plan");
                }}
              >
                {ar ? "عرض الخطة" : "Open Plan"}
              </button>
            </div>
            {liveSwarms.length === 0 ? (
              <p className="cc-empty-inline">
                {ar ? "لا توجد أسراب نشطة حالياً." : "No active Swarms right now."}
              </p>
            ) : (
              <div className="cc-swarm-compact-list">
                {liveSwarms.map((sw) => renderSwarmRow(sw, false))}
              </div>
            )}
          </div>
        </>
      )}

      {/* 2C. Calm Collapsible Executive GM Shield Queue (hidden from owner badge) */}
      {gmReviewTasks.length > 0 ? (
        <details className="cc-calm-details cc-gm-shield-drawer">
          <summary className="cc-calm-summary">
            <span className="cc-calm-summary-text">
              {ar
                ? `قيد مراجعة المدير التنفيذي (GM Review): ${gmReviewTasks.length} مهمة تقنية محجوبة عنك لتفادي التعقيد`
                : `Under GM Review: ${gmReviewTasks.length} technical/HOLD item(s) shielded from owner queue`}
            </span>
          </summary>
          <div className="cc-calm-details-body">
            {gmReviewTasks.map((t) => {
              const proj = projectById.get(t.projectId);
              return (
                <div key={t.id} className="cc-feed-row">
                  <span className="cc-meta-chip">
                    {t.reviewLane === "executive_review" ? "Executive GM" : "Project GM"}
                  </span>
                  {!scopeId && proj ? (
                    <ProjectAvatar projectId={proj.projectId} name={proj.name} size="xs" />
                  ) : null}
                  <span className="cc-subtask-title" dir={resolveTextDir(t.title, locale)}>{t.title}</span>
                  <span className={`cc-pill cc-risk-${t.riskLevel}`}>{riskLabels[t.riskLevel]}</span>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => onInspectTask(t.id)}
                  >
                    {ar ? "فحص" : "Inspect"}
                  </button>
                </div>
              );
            })}
          </div>
        </details>
      ) : null}

      {/* 2D. Calm Collapsible GM-Supervised Waiting & Recovering Blocked Tasks */}
      {gmManagedBlockedTasks.length > 0 ? (
        <details className="cc-calm-details cc-gm-shield-drawer cc-gm-blocked-drawer">
          <summary className="cc-calm-summary">
            <span className="cc-calm-summary-text">
              {ar
                ? `تحت متابعة GM — مهام مؤجلة وقيد الاسترداد (${gmManagedBlockedTasks.length})`
                : `Under GM Watch — Waiting & Recovering (${gmManagedBlockedTasks.length})`}
            </span>
          </summary>
          <div className="cc-calm-details-body">
            <div className="cc-row-between">
              <span className="cc-label">
                {ar
                  ? "يتولى Project GM / Executive GM فكّ الحجب أو الاسترداد تلقائياً دون تدخلك."
                  : "Project GM / Executive GM automatically unblock or recover these tasks."}
              </span>
              <div className="cc-row-actions">
                {gmWaitingCount > 0 ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-btn-primary"
                    disabled={migrateBusy}
                    onClick={() => {
                      setMigrateBusy(true);
                      void rpc
                        .call("migrateLegacyHoldsToDag", { projectId: scopeId })
                        .then((res) => {
                          applySnapshot(res.snapshot);
                          toast.success(
                            ar
                              ? `تمت ترقية ${res.migratedCount} مهمة إلى DAG وفُكّ ${res.unblockedCount}`
                              : `Migrated ${res.migratedCount} holds to DAG (${res.unblockedCount} unblocked)`,
                          );
                        })
                        .catch((err) => toast.error(String(err).slice(0, 100)))
                        .finally(() => setMigrateBusy(false));
                    }}
                  >
                    {migrateBusy
                      ? ar ? "جاري الترقية..." : "Migrating..."
                      : ar ? "ترقية المؤجلة إلى DAG" : "Migrate holds to DAG"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  disabled={blockedTriageBusy}
                  onClick={() => {
                    setBlockedTriageBusy(true);
                    void rpc
                      .call("requestGmBlockedTriage", { projectId: scopeId })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar
                            ? `مراجعة GM: مؤجلة ${res.parkedHoldIds.length}، قيد الاسترداد ${res.escalatedRecoverIds.length}، إشعار ${res.notifiedProjects.length} مشروع`
                            : `GM review: ${res.parkedHoldIds.length} parked, ${res.escalatedRecoverIds.length} recovering, ${res.notifiedProjects.length} notified`,
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                      .finally(() => setBlockedTriageBusy(false));
                  }}
                >
                  {blockedTriageBusy
                    ? ar ? "يراجع..." : "Reviewing..."
                    : ar ? "مراجعة عبر GM الآن" : "Review via GM now"}
                </button>
              </div>
            </div>
            {gmManagedBlockedTasks.map((t) => {
              const proj = projectById.get(t.projectId);
              const mode = classifyBlockedTaskHandling({
                task: t,
                project: proj,
                subtasks: snapshot.subtasks,
              });
              const isRecovering = mode === "gm_recovering";
              const reasonText = humanizeTechnicalText(
                t.blockedReason || t.lastError || "",
                ar,
              ).plain;
              return (
                <div key={t.id} className="cc-feed-row cc-blocked-hold-row">
                  <div className="cc-blocked-hold-meta">
                    <div className="cc-chip-row">
                      <span className={isRecovering ? "cc-pill cc-stage-review" : "cc-meta-chip"}>
                        {isRecovering
                          ? ar ? "قيد استرداد GM" : "GM recovering"
                          : ar ? "انتظار متطلبات" : "Waiting hold"}
                      </span>
                      {!scopeId && proj ? (
                        <ProjectAvatar projectId={proj.projectId} name={proj.name} size="xs" />
                      ) : null}
                      <span className="cc-subtask-title" dir={resolveTextDir(t.title, locale)}>{t.title}</span>
                    </div>
                    {reasonText ? (
                      <p className="cc-blocked-hold-reason" dir={resolveTextDir(reasonText, locale)}>{reasonText}</p>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-swarm-inspect-btn"
                    onClick={() => onInspectTask(t.id)}
                  >
                    {ar ? "فحص" : "Inspect"}
                  </button>
                </div>
              );
            })}
          </div>
        </details>
      ) : null}

      {/* 3. Live Non-Contradicting Executive Brief + On-Demand AI Summary */}
      <div className="cc-brief-card">
        <div className="cc-row-between">
          <div className="cc-chip-row">
            <h3 className="cc-section-title">
              {ar ? "الموجز التنفيذي" : "Executive Brief"}
            </h3>
            {!latestBrief || briefIsStale ? (
              <span className="cc-meta-chip">{ar ? "محدّث حيّاً" : "Live"}</span>
            ) : null}
            {latestBrief && briefIsStale ? (
              <span className="cc-meta-chip" dir={ar ? "rtl" : "ltr"}>
                {ar ? (
                  <>
                    آخر ملخّص <bdi>AI</bdi>:{" "}
                    <span className="cc-ltr-num">{formatAgo(latestBrief.createdAt, ar)}</span>
                  </>
                ) : (
                  `AI summary: ${formatAgo(latestBrief.createdAt, ar)}`
                )}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            disabled={briefBusy}
            onClick={() => void handleGenerateBrief()}
          >
            {briefBusy ? (ar ? "يُلخّص..." : "Summarizing...") : ar ? "تحديث الموجز" : "Refresh brief"}
          </button>
        </div>
        <p
          className="cc-hero-goal-text"
          dir={
            !latestBrief || briefIsStale
              ? ar ? "rtl" : "ltr"
              : resolveTextDir(latestBrief.summary, locale)
          }
        >
          {!latestBrief || briefIsStale ? (
            ar ? (
              <>
                <bdi>{briefScopeLabel}</bdi>:{" "}
                <span className="cc-ltr-num">{runningCount}</span> قيد التنفيذ،{" "}
                <span className="cc-ltr-num">{needsYouCount}</span> بانتظارك
                {gmReviewCount > 0 ? (
                  <>
                    ، <span className="cc-ltr-num">{gmReviewCount}</span> مراجعة{" "}
                    <bdi>GM</bdi>
                  </>
                ) : null}
                {gmWaitingCount > 0 ? (
                  <>
                    ، <span className="cc-ltr-num">{gmWaitingCount}</span> مؤجّل (
                    <bdi>GM</bdi>)
                  </>
                ) : null}
                ، <span className="cc-ltr-num">{realBlockedCount}</span> متوقفة
                {idleBacklogAgentTasks.length > 0 ? (
                  <>
                    ، <span className="cc-ltr-num">{idleBacklogAgentTasks.length}</span> في الانتظار
                  </>
                ) : null}
                ، <span className="cc-ltr-num">{autoApprovedTotal}</span> معتمدة آلياً.
              </>
            ) : (
              liveBriefSummary
            )
          ) : (
            latestBrief.summary
          )}
        </p>
        {latestBrief && latestBrief.highlights.length > 0 ? (
          <details className="cc-calm-details">
            <summary className="cc-calm-summary">
              {ar ? `تفاصيل الموجز (${latestBrief.highlights.length})` : `Brief details (${latestBrief.highlights.length})`}
            </summary>
            <div className="cc-calm-details-body">
              <ul className="cc-brief-list">
                {latestBrief.highlights.map((h, i) => (
                  <li key={i} dir="auto">{h}</li>
                ))}
              </ul>
            </div>
          </details>
        ) : null}
      </div>

      {/* 4. Orchestration Scorecard, Merge Train & FinOps Budget Meter */}
      <ScorecardPanel
        snapshot={snapshot}
        selectedProject={selectedProject}
        locale={locale}
      />

      {/* 5. Secondary Telemetry Collapsed by Default */}
      {autoApprovedTasks.length > 0 || liveProviders.length > 0 || recentActivity.length > 0 ? (
        <details className="cc-calm-details">
          <summary className="cc-calm-summary">
            <span className="cc-calm-summary-text">
              {ar
                ? "تفاصيل إضافية: الاعتمادات الآلية، صحة المزوّدين، والسجل"
                : "More details: Auto-approved, provider health & feed"}
            </span>
          </summary>
          <div className="cc-calm-details-body cc-section-block">
            {autoApprovedTasks.length > 0 ? (
              <div className="cc-section-block">
                <span className="cc-label">
                  {ar
                    ? "اعتمادات تلقائية وتنفيذية (Critic / GM)"
                    : "Auto & GM approvals"}
                </span>
                <div className="cc-list">
                  {autoApprovedTasks.map((t) => (
                    <div key={t.id} className="cc-feed-row">
                      <span className="cc-auto-critic-badge">
                        {t.approvalSource === "gm_executive"
                          ? "Executive GM"
                          : t.approvalSource === "gm_project"
                            ? "Project GM"
                            : "Critic"}
                      </span>
                      <span className="cc-subtask-title" dir="auto">{t.title}</span>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() =>
                          void rpc
                            .call("reopenAutoApprovedTask", { taskId: t.id })
                            .then((res) => {
                              applySnapshot(res.snapshot);
                              toast.success(ar ? "أُعيدت المهمة للمراجعة" : "Reopened for review");
                            })
                        }
                      >
                        {ar ? "إعادة فتح" : "Reopen"}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {liveProviders.length > 0 ? (
              <div className="cc-section-block">
                <span className="cc-label">{ar ? "صحة المزوّدين" : "Provider health"}</span>
                <div className="cc-provider-strip">
                  {liveProviders.map((ph) => (
                    <div key={ph.providerId} className="cc-taste-chip">
                      <span className="cc-cell-strong">{ph.providerId}</span>
                      <span
                        className={
                          ph.status === "blocked"
                            ? "cc-pill cc-stage-blocked"
                            : ph.status === "warning"
                              ? "cc-pill cc-stage-review"
                              : "cc-pill cc-stage-done"
                        }
                      >
                        {ph.status}
                      </span>
                      {ph.usedPercent !== null ? (
                        <span className="cc-meta-chip cc-ltr-num">{ph.usedPercent}%</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {recentActivity.length > 0 ? (
              <div className="cc-feed-list">
                {recentActivity.map((act) => (
                  <div key={act.id} className="cc-feed-row">
                    <span className="cc-meta-chip">{act.kind}</span>
                    <span className="cc-subtask-title" dir="auto">{act.summary}</span>
                    <span className="cc-status-tag cc-ltr-num">{formatAgo(act.createdAt, ar)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
      <DecisionFocusDeck
        open={focusDeckOpen}
        onClose={() => setFocusDeckOpen(false)}
        snapshot={snapshot}
        projectId={scopeId ?? filterProjectId}
        locale={locale}
        onInspectTask={onInspectTask}
      />
    </section>
  );
}
