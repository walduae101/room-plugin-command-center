import { useEffect, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Markdown,
  experimental_Diff as DiffViewer,
  useRoomNavigate,
  useRpc,
} from "@cloudroom-dev/plugin-sdk/app";
import { InteractiveLinkBoundary, InteractiveThreadChat } from "./InteractiveThreadChat";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  HUMAN_ONLY_REASON_LABELS_AR,
  HUMAN_ONLY_REASON_LABELS_EN,
  OWNER_LABELS_AR,
  OWNER_LABELS_EN,
  STAGE_LABELS_AR,
  STAGE_LABELS_EN,
  SUBTASK_STATUS_LABELS_AR,
  SUBTASK_STATUS_LABELS_EN,
  buildClientFallbackInteractionUiSpec,
  computeTaskProgress,
  detectHoldOrIncompleteEvidence,
  evaluateHumanOnlyClaim,
  nextSubtaskStatus,
  resolveTextDir,
  type AgentSeat,
  type AgentSeatThread,
  type EscalationItem,
  type EvidenceItem,
  type PipelineTemplate,
  type ProjectProfile,
  type SubtaskItem,
  type TaskItem,
} from "../shared/ui-model";
import { projectAccentHex } from "../shared/project-identity";
import { AgentChatTabs } from "./AgentChatTabs";
import { ApprovalEvidenceView } from "./ApprovalEvidenceView";
import { GenerativeInteractionRenderer } from "./GenerativeInteractionRenderer";
import { NeedsYouCard } from "./NeedsYouCard";
import { ProjectAvatar } from "./ProjectAvatar";
import {
  applySnapshot,
  clearTasksPatchedOptimistic,
  markTasksPatchedOptimistic,
} from "./store";

type ReviewDrawerProps = {
  task: TaskItem | null;
  project?: ProjectProfile | null;
  seat: AgentSeat | null;
  seats?: readonly AgentSeat[];
  seatThreads?: readonly AgentSeatThread[];
  selectedProjectId?: string | null;
  onSelectSeat?: (seatId: string) => void;
  subtasks: readonly SubtaskItem[];
  evidence: readonly EvidenceItem[];
  pipeline: PipelineTemplate | null;
  escalation?: EscalationItem | null;
  locale: "ar" | "en";
};

type DiffFileEntry = {
  path: string;
  additions: number;
  deletions: number;
  changeKind: string;
  patch: string | null;
  truncated: boolean;
};

/**
 * Calm v4.0 Task & Agent Inspector.
 * Leads with a 2-line summary and 1 primary action. Moves Swarm/visibility controls
 * into a compact `⋯` menu and collapses long technical reports / SHA-256 walls by default.
 */
export function ReviewDrawer({
  task,
  project = null,
  seat,
  seats = [],
  seatThreads = [],
  selectedProjectId = null,
  onSelectSeat,
  subtasks,
  evidence,
  pipeline,
  escalation = null,
  locale,
}: ReviewDrawerProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const [innerTab, setInnerTab] = useState<"review" | "diff" | "chat">("review");
  const [diffView, setDiffView] = useState<"unified" | "split">("unified");
  const [diffFiles, setDiffFiles] = useState<DiffFileEntry[]>([]);
  const [diffStatus, setDiffStatus] = useState<string>("idle");
  const [diffMessage, setDiffMessage] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadedPatch, setLoadedPatch] = useState<string | null>(null);
  const [evidenceSummary, setEvidenceSummary] = useState("");
  const [approvalNote, setApprovalNote] = useState("");
  const [feedback, setFeedback] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [chatMode, setChatMode] = useState<"task" | "seat">(
    task?.activeThreadId ? "task" : "seat",
  );
  const [seatChatStarting, setSeatChatStarting] = useState(false);
  const [fullEvidence, setFullEvidence] = useState<readonly EvidenceItem[] | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [mergeBusy, setMergeBusy] = useState(false);

  const activeNonGmSeats = seats.filter(
    (s) => !s.archived && !s.isGm && s.lifecycleStatus !== "retired",
  );
  const effectiveSeat = seat ?? activeNonGmSeats[0] ?? null;
  const effectiveSeatProjectId =
    effectiveSeat?.scope === "project" && effectiveSeat.projectId
      ? effectiveSeat.projectId
      : task?.projectId ?? selectedProjectId ?? null;
  const seatThreadEntry = effectiveSeat
    ? seatThreads.find(
        (st) =>
          st.seatId === effectiveSeat.id &&
          (st.projectId ?? null) === effectiveSeatProjectId,
      ) ?? null
    : null;
  const seatThreadId = seatThreadEntry?.threadId ?? null;

  useEffect(() => {
    setChatMode(task?.activeThreadId ? "task" : "seat");
  }, [task?.id, task?.activeThreadId]);

  const startOrRefreshSeatChat = async (forceRecreate = false) => {
    if (!effectiveSeat) return;
    setSeatChatStarting(true);
    try {
      const res = await rpc.call("ensureAgentSeatThread", {
        seatId: effectiveSeat.id,
        projectId: effectiveSeatProjectId,
        forceRecreate,
      });
      applySnapshot(res.snapshot);
      toast.success(
        res.created
          ? ar
            ? `تم فتح محادثة دائمة مع ${effectiveSeat.name}`
            : `Opened persistent chat with ${effectiveSeat.name}`
          : ar
            ? `تم الاتصال بمحادثة ${effectiveSeat.name}`
            : `Connected to ${effectiveSeat.name} chat`,
      );
    } catch (err) {
      toast.error(
        `${ar ? "تعذّر فتح محادثة الوكيل" : "Could not open agent chat"}: ${String(err).slice(0, 100)}`,
      );
    } finally {
      setSeatChatStarting(false);
    }
  };

  const evidenceSig = evidence
    .map(
      (e) =>
        `${e.id}:${e.attachments?.length ?? 0}:${e.highlights?.length ?? 0}:${e.caveats?.length ?? 0}`,
    )
    .join("|");

  useEffect(() => {
    setDiffFiles([]);
    setSelectedPath(null);
    setLoadedPatch(null);
    setDiffMessage(null);
    setDiffStatus("idle");
    setNoteOpen(false);
    setMenuOpen(false);
    setFullEvidence(null);
    if (!task) return;
    let cancelled = false;
    void rpc
      .call("getTaskEvidenceDetails", { taskId: task.id })
      .then((res) => {
        if (!cancelled && Array.isArray(res.evidence)) {
          setFullEvidence(res.evidence);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [task?.id, evidenceSig, rpc]);

  useEffect(() => {
    if (!task || innerTab !== "diff") return;
    let cancelled = false;
    setDiffStatus("loading");
    rpc
      .call("getTaskDiffFiles", { taskId: task.id })
      .then((res) => {
        if (cancelled) return;
        setDiffStatus(res.outcome);
        setDiffFiles(res.files);
        setDiffMessage(res.message);
        if (res.files[0]) {
          setSelectedPath(res.files[0].path);
          setLoadedPatch(res.files[0].patch);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDiffStatus("error");
          setDiffMessage(ar ? "تعذّر قراءة الفروقات" : "Could not load diffs");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [task?.id, innerTab, rpc, ar]);

  const loadFilePatch = async (file: DiffFileEntry) => {
    setSelectedPath(file.path);
    if (file.patch !== null) {
      setLoadedPatch(file.patch);
      return;
    }
    if (!task) return;
    try {
      const res = await rpc.call("getTaskDiffFile", {
        taskId: task.id,
        path: file.path,
      });
      setLoadedPatch(res.patch);
    } catch {
      toast.error(ar ? "تعذّر تحميل patch الملف" : "Could not load file patch");
    }
  };

  if (!task) {
    return (
      <div className="cc-inspector-shell" dir={ar ? "rtl" : "ltr"}>
        <div className="cc-seat-chat-bar">
          {activeNonGmSeats.length > 0 ? (
            <AgentChatTabs
              seats={seats}
              tasks={[]}
              seatThreads={seatThreads}
              project={project}
              activeValue={effectiveSeat?.id ?? ""}
              includeGmTabs={false}
              locale={locale}
              onSelect={(seatId, tabItem) => {
                onSelectSeat?.(seatId);
                if (tabItem && !tabItem.seatThreadId) {
                  void startOrRefreshSeatChat(false);
                }
              }}
            />
          ) : null}
          {effectiveSeat ? (
            <div className="cc-row-actions">
              <button
                type="button"
                className={seatThreadId ? "cc-btn cc-btn-sm" : "cc-btn cc-btn-sm cc-btn-primary"}
                disabled={seatChatStarting}
                onClick={() => void startOrRefreshSeatChat(false)}
              >
                {seatChatStarting
                  ? ar
                    ? "جاري الفتح..."
                    : "Opening..."
                  : seatThreadId
                    ? ar
                      ? "تحقق من الجلسة"
                      : "Reconnect"
                    : ar
                      ? `بدء محادثة ${effectiveSeat.name}`
                      : `Start ${effectiveSeat.name} chat`}
              </button>
              {seatThreadId ? (
                <>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => navigate.toThread(seatThreadId, { split: true })}
                  >
                    {ar ? "فتح في Cloudroom" : "Open in Cloudroom"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    disabled={seatChatStarting}
                    onClick={() => void startOrRefreshSeatChat(true)}
                  >
                    {ar ? "تحديث الجلسة" : "Refresh"}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        {effectiveSeat && seatThreadId ? (
          <div className="cc-inspector-chat">
            <InteractiveThreadChat
              threadId={seatThreadId}
              projectId={effectiveSeatProjectId}
              locale={locale}
              variant="compact"
              layout="contained"
              permissionPolicy="editable"
            />
          </div>
        ) : (
          <div className="cc-inspector-empty">
            <p className="cc-empty-state">
              {effectiveSeat
                ? ar
                  ? `المقعد المحدد: ${effectiveSeat.name} (${effectiveSeat.role}). افتح محادثة دائمة مستقلة معه أدناه.`
                  : `Selected seat: ${effectiveSeat.name} (${effectiveSeat.role}). Start a persistent chat below.`
                : ar
                  ? "اختر مهمة أو وكيلاً من لوحة القيادة."
                  : "Pick a task or agent from Command Center."}
            </p>
            {effectiveSeat ? (
              <button
                type="button"
                className="cc-btn cc-btn-primary"
                disabled={seatChatStarting}
                onClick={() => void startOrRefreshSeatChat(false)}
              >
                {ar ? `بدء محادثة ${effectiveSeat.name}` : `Start ${effectiveSeat.name} chat`}
              </button>
            ) : null}
          </div>
        )}
      </div>
    );
  }

  const prog = computeTaskProgress(task, subtasks);
  const currentStep = pipeline?.steps[task.currentStepIndex] ?? null;
  const ownerLabels = ar ? OWNER_LABELS_AR : OWNER_LABELS_EN;
  const subStatusLabels = ar ? SUBTASK_STATUS_LABELS_AR : SUBTASK_STATUS_LABELS_EN;
  const doneSubtasksCount = subtasks.filter((s) => s.status === "done").length;
  const projectAccent = project ? projectAccentHex(project.name) : undefined;
  const reasonLabels = ar ? HUMAN_ONLY_REASON_LABELS_AR : HUMAN_ONLY_REASON_LABELS_EN;
  const stageLabels = ar ? STAGE_LABELS_AR : STAGE_LABELS_EN;
  const resolvedEvidence = fullEvidence ?? evidence;
  const isGmReview = task.stage === "review" && task.reviewLane !== "owner";
  const holdInfo = detectHoldOrIncompleteEvidence({
    title: task.title,
    criticSummary: task.criticSummary,
    criticVerdict: task.criticVerdict,
    evidenceSummaries: resolvedEvidence.map((e) => e.summary),
    caveats: resolvedEvidence.flatMap((e) => e.caveats),
    ar,
  });
  const latestReceipt = task.lastExecutionReceipt ?? null;
  const latestHandoff =
    task.handoffPackets && task.handoffPackets.length > 0
      ? task.handoffPackets[task.handoffPackets.length - 1]
      : null;
  const stageChipText = isGmReview
    ? task.reviewLane === "executive_review"
      ? ar ? "مراجعة Executive GM" : "Executive GM"
      : ar ? "مراجعة Project GM" : "Project GM"
    : stageLabels[task.stage];
  const stepDisplayName = currentStep
    ? currentStep.gate === "owner"
      ? isGmReview
        ? ar ? "مراجعة GM" : "GM Review"
        : ar ? "بوابة المالك" : "Owner Gate"
      : currentStep.name
    : "";
  const humanEval =
    task.ownerKind === "human" && task.stage !== "done"
      ? evaluateHumanOnlyClaim({
          title: task.title,
          targetOutcome: task.targetOutcome,
          description: task.description,
          humanOnlyReason: task.humanOnlyReason,
          humanOnlyJustification: task.humanOnlyJustification,
          hasAgentSubtasks: subtasks.some((s) => s.ownerKind === "agent"),
          requireJustification: false,
        })
      : null;

  const runAction = async (
    fn: () => Promise<{ snapshot: Parameters<typeof applySnapshot>[0] }>,
    okMsg: string,
    errMsg: string,
  ) => {
    try {
      const res = await fn();
      applySnapshot(res.snapshot);
      toast.success(okMsg);
    } catch (err) {
      toast.error(`${errMsg}: ${String(err).slice(0, 100)}`);
    }
  };

  return (
    <div className="cc-inspector-shell" dir={ar ? "rtl" : "ltr"}>
      {/* Clean Minimal Header: Project Identity + Title + 1 Primary Action + `⋯` Menu */}
      <div
        className="cc-inspector-head"
        style={projectAccent ? ({ "--cc-proj-accent": projectAccent } as React.CSSProperties) : undefined}
      >
        <div className="cc-swarm-live-head">
          <div className="cc-goal-main">
            <div className="cc-chip-row">
              {project ? (
                <span className="cc-proj-badge" style={{ "--cc-proj-accent": projectAccent } as React.CSSProperties}>
                  <ProjectAvatar projectId={project.projectId} name={project.name} size="xs" />
                  <span className="cc-proj-badge-name" dir="auto">{project.name}</span>
                </span>
              ) : null}
              <span className={isGmReview ? "cc-pill cc-stage-gm-review" : "cc-meta-chip"}>
                {stageChipText}
              </span>
              <span className="cc-meta-chip cc-ltr-num">{prog.activePct}%</span>
              {currentStep ? (
                <span className="cc-meta-chip cc-ltr-num">
                  {stepDisplayName} {task.currentStepIndex + 1}/{pipeline?.steps.length ?? 1}
                </span>
              ) : null}
            </div>
            <h3 className="cc-item-title" dir={resolveTextDir(task.title, locale)}>{task.title}</h3>
          </div>

          <div className="cc-row-actions cc-swarm-inspect-btn">
            {task.ownerKind === "agent" && task.stage === "blocked" && escalation?.level !== "human" ? (
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() =>
                  void runAction(
                    () => rpc.call("dispatchTask", { taskId: task.id, force: true }),
                    ar ? "تمت إعادة المحاولة" : "Task restarted",
                    ar ? "تعذّر الإطلاق" : "Retry failed",
                  )
                }
              >
                {ar ? "إعادة المحاولة" : "Retry"}
              </button>
            ) : null}

            <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-icon-btn-sm"
                  aria-label={ar ? "خيارات المهمة" : "Task options"}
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
                      <>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm"
                          onClick={() => {
                            setMenuOpen(false);
                            void runAction(
                              () => rpc.call("updateTask", { id: task.id, useSwarm: !task.useSwarm }),
                              task.useSwarm
                                ? ar ? "تم تعطيل Swarm" : "Swarm disabled"
                                : ar ? "تم تفعيل Swarm" : "Swarm enabled",
                              ar ? "تعذّر التحديث" : "Update failed",
                            );
                          }}
                        >
                          {task.useSwarm
                            ? ar ? `تعطيل Swarm (×${task.swarmMaxAgents})` : `Disable Swarm (×${task.swarmMaxAgents})`
                            : ar ? "تفعيل Swarm" : "Enable Swarm"}
                        </button>
                        {task.useSwarm ? (
                          <select
                            className="cc-select"
                            aria-label={ar ? "عدد وكلاء Swarm" : "Swarm agent count"}
                            value={String(task.swarmMaxAgents)}
                            onChange={(e) =>
                              void runAction(
                                () =>
                                  rpc.call("updateTask", {
                                    id: task.id,
                                    swarmMaxAgents: Number(e.target.value),
                                  }),
                                ar ? "تم تحديث العدد" : "Swarm size updated",
                                ar ? "تعذّر التحديث" : "Update failed",
                              )
                            }
                          >
                            {[2, 3, 4, 5, 6].map((n) => (
                              <option key={n} value={String(n)}>
                                {n} {ar ? "وكلاء" : "agents"}
                              </option>
                            ))}
                          </select>
                        ) : null}
                      </>
                    ) : null}

                    {task.activeThreadId ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setMenuOpen(false);
                          void runAction(
                            () =>
                              rpc.call("toggleTaskThreadVisibility", {
                                taskId: task.id,
                                visibility: task.threadVisibility === "hidden" ? "visible" : "hidden",
                              }),
                            ar ? "تم تحديث الظهور" : "Visibility updated",
                            ar ? "تعذّر التحديث" : "Update failed",
                          );
                        }}
                      >
                        {task.threadVisibility === "hidden"
                          ? ar ? "إظهار الخيط في الشريط" : "Show in sidebar"
                          : ar ? "إخفاء الخيط" : "Hide thread"}
                      </button>
                    ) : null}

                    {task.ownerKind === "agent" && task.stage === "backlog" ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => {
                          setMenuOpen(false);
                          void runAction(
                            () => rpc.call("dispatchTask", { taskId: task.id }),
                            ar ? "تم إطلاق الخطوة" : "Dispatched",
                            ar ? "تعذّر الإطلاق" : "Failed",
                          );
                        }}
                      >
                        {ar ? "تشغيل فوري" : "Start now"}
                      </button>
                    ) : null}

                    {task.activeThreadId && task.stage === "doing" ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-btn-danger"
                        onClick={() => {
                          setMenuOpen(false);
                          void runAction(
                            () => rpc.call("stopTaskAgent", { taskId: task.id }),
                            ar ? "تم إيقاف الوكيل" : "Agent stopped",
                            ar ? "تعذّر الإيقاف" : "Stop failed",
                          );
                        }}
                      >
                        {ar ? "إيقاف الوكيل" : "Stop agent"}
                      </button>
                    ) : null}

                    {task.environmentId ? (
                      <span className="cc-meta-chip">worktree</span>
                    ) : null}

                    {task.stage !== "done" && (isGmReview || holdInfo.isHold) ? (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-btn-danger"
                        onClick={() => {
                          setMenuOpen(false);
                          markTasksPatchedOptimistic([task.id], {
                            stage: "done",
                            progressPct: 100,
                          });
                          void runAction(
                            async () => {
                              try {
                                return await rpc.call("approveTask", {
                                  taskId: task.id,
                                  note: approvalNote.trim() || undefined,
                                });
                              } catch (err) {
                                clearTasksPatchedOptimistic([task.id]);
                                void rpc
                                  .call("getBoardSnapshot", null)
                                  .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
                                  .catch(() => undefined);
                                throw err;
                              }
                            },
                            ar ? "تم اعتماد المهمة استثنائياً (100%)" : "Task approved manually (100%)",
                            ar ? "تعذّر الاعتماد" : "Approval blocked",
                          );
                        }}
                      >
                        {ar ? "اعتماد استثنائي (Done)" : "Override approve (Done)"}
                      </button>
                    ) : null}
                  </div>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
        </div>
      </div>

      <div className="cc-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          className="cc-tab"
          aria-selected={innerTab === "review"}
          onClick={() => setInnerTab("review")}
        >
          {ar ? "الملخّص" : "Summary"}
        </button>
        <button
          type="button"
          role="tab"
          className="cc-tab"
          aria-selected={innerTab === "diff"}
          onClick={() => setInnerTab("diff")}
        >
          {ar ? "فروقات Git" : "Git Diff"}
        </button>
        <button
          type="button"
          role="tab"
          className="cc-tab"
          aria-selected={innerTab === "chat"}
          onClick={() => setInnerTab("chat")}
        >
          {ar ? "محادثة الوكيل" : "Worker Chat"}
        </button>
      </div>

      {innerTab === "review" ? (
        <div className="cc-inspector-scroll">
          {/* Escalation routing status (replaces raw red blocker box) */}
          {escalation && escalation.level === "human" ? (
            <NeedsYouCard
              escalation={escalation}
              taskTitle={task.title}
              locale={locale}
            />
          ) : isGmReview ? (
            <div className="cc-gm-shield-banner" role="status">
              <span className="cc-item-notes">
                {ar
                  ? "تحت مراجعة المدير التنفيذي — يُحسم تلقائياً دون حاجة لتدخلك."
                  : "Under Executive GM review — resolved automatically without your intervention."}
              </span>
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                onClick={() =>
                  void runAction(
                    () => rpc.call("runWatchdogNow", null),
                    ar ? "تم تشغيل فحص الحسم التلقائي" : "Auto-resolution sweep finished",
                    ar ? "تعذّر تشغيل الفحص" : "Sweep failed",
                  )
                }
              >
                {ar ? "تشغيل فحص الحسم الآن" : "Resolve now"}
              </button>
            </div>
          ) : escalation &&
            (escalation.level === "project_gm" || escalation.level === "executive_gm") ? (
            <div className="cc-calm-empty">
              <span className="cc-item-notes">
                {ar
                  ? `تحت معالجة ${escalation.level === "project_gm" ? "Project GM" : "Executive GM"} حالياً — لا يلزم تدخلك.`
                  : `Currently handled by ${escalation.level === "project_gm" ? "Project GM" : "Executive GM"} — no action needed.`}
              </span>
            </div>
          ) : task.lastError ? (
            <div className="cc-alert-box">
              <strong>{ar ? "ملاحظة:" : "Note:"}</strong> {task.lastError}
            </div>
          ) : null}

          {/* Human-only audit & 1-click AI handoff banner */}
          {humanEval ? (
            <div className={humanEval.allowed ? "cc-human-banner cc-human-confirmed" : "cc-human-banner cc-human-warn"}>
              <div className="cc-goal-main">
                <span className="cc-label">
                  {humanEval.allowed
                    ? task.humanOnlyReason
                      ? reasonLabels[task.humanOnlyReason]
                      : ar
                        ? "مهمة بشرية مؤكدة"
                        : "Confirmed human-only task"
                    : ar
                      ? "قد يستطيع AI تنفيذ هذه المهمة"
                      : "AI can likely achieve this task"}
                </span>
                <p className="cc-item-notes">
                  {humanEval.allowed && task.humanOnlyJustification
                    ? task.humanOnlyJustification
                    : ar
                      ? humanEval.explanationAr
                      : humanEval.explanationEn}
                </p>
              </div>
              <button
                type="button"
                className="cc-btn cc-btn-sm cc-btn-primary"
                onClick={() =>
                  void runAction(
                    () => rpc.call("handoffTaskToAgent", { taskId: task.id, convertSubtasks: true }),
                    ar ? "تم تحويل المهمة للوكيل الآلي وتشغيلها" : "Handed off to AI & started",
                    ar ? "تعذّر التحويل" : "Handoff failed",
                  )
                }
              >
                {ar ? "تحويل للوكيل (AI) وتشغيله" : "Hand off to AI & start"}
              </button>
            </div>
          ) : null}

          {/* Open Rich Approval Dossier (Summary, Critic, Caveats, Highlights, Images, Videos, Files, Reports) */}
          {(task.stage === "review" || task.ownerKind === "human") ? (
            <GenerativeInteractionRenderer
              spec={buildClientFallbackInteractionUiSpec({
                title: task.title,
                summary: task.criticSummary || task.targetOutcome || task.description,
                locale,
                isReview: task.stage === "review",
                risk: task.riskLevel,
                metrics: [
                  {
                    label: ar ? "المهام الفرعية" : "Subtasks",
                    value: `${doneSubtasksCount}/${subtasks.length}`,
                    tone: doneSubtasksCount === subtasks.length && subtasks.length > 0 ? "good" : "neutral",
                  },
                  {
                    label: ar ? "التقدم" : "Progress",
                    value: `${task.progressPct}%`,
                    tone: task.progressPct >= 80 ? "good" : "neutral",
                  },
                ],
              })}
              locale={locale}
              hiddenBlockTypes={["summary_header", "comparison_matrix", "quick_reply_chips"]}
              compact
            />
          ) : null}
          <ApprovalEvidenceView
            task={task}
            evidence={resolvedEvidence}
            subtaskCounts={{ done: doneSubtasksCount, total: subtasks.length }}
            reviewLane={task.reviewLane}
            isHold={holdInfo.isHold}
            mode="drawer"
            locale={locale}
          />

          {/* Deterministic Verification Receipt & Handoff Packet Card */}
          <div className="cc-receipt-card">
            <div className="cc-row-between">
              <span className="cc-label">
                {ar ? "إيصال التحقق الحتمي والتسليم" : "Execution Receipt & Handoff"}
              </span>
              <div className="cc-chip-row">
                <span
                  className={`cc-meta-chip ${
                    latestReceipt?.harnessPassed === true
                      ? "cc-cap-ok"
                      : latestReceipt?.harnessPassed === false
                        ? "cc-pill cc-stage-blocked"
                        : ""
                  }`}
                >
                  {latestReceipt?.harnessPassed === true
                    ? ar ? "نجح التحقق" : "Harness pass"
                    : latestReceipt?.harnessPassed === false
                      ? ar ? "فشل التحقق" : "Harness fail"
                      : ar ? "لم يُشغّل بعد" : "Not run yet"}
                </span>
                {task.mergeStatus && task.mergeStatus !== "none" ? (
                  <span className="cc-meta-chip">{task.mergeStatus}</span>
                ) : null}
              </div>
            </div>
            {latestReceipt ? (
              <>
                <p className="cc-item-notes" dir="auto">{latestReceipt.harnessSummary}</p>
                <div className="cc-chip-row">
                  <span className="cc-meta-chip">
                    {ar ? "الأوامر: " : "Commands: "}
                    <span className="cc-ltr-num">{latestReceipt.commands.length}</span>
                  </span>
                  <span className="cc-meta-chip">
                    {ar ? "الملفات المعدّلة: " : "Changed files: "}
                    <span className="cc-ltr-num">{latestReceipt.changedFiles.length}</span>
                  </span>
                </div>
              </>
            ) : null}
            {latestHandoff ? (
              <p className="cc-item-notes" dir="auto">
                {ar ? "آخر تسليم: " : "Latest handoff: "}
                {latestHandoff.stepName} — {latestHandoff.summary}
              </p>
            ) : null}
            <div className="cc-row-actions">
              <button
                type="button"
                className="cc-btn cc-btn-sm"
                disabled={verifyBusy}
                onClick={() => {
                  setVerifyBusy(true);
                  void rpc
                    .call("runTaskVerificationNow", { taskId: task.id })
                    .then((res) => {
                      applySnapshot(res.snapshot);
                      if (res.passed) {
                        toast.success(ar ? "نجح التحقق الحتمي" : "Verification passed");
                      } else {
                        toast.warning(res.summary || (ar ? "لم ينجح التحقق" : "Verification incomplete"));
                      }
                    })
                    .catch((err) => toast.error(String(err).slice(0, 100)))
                    .finally(() => setVerifyBusy(false));
                }}
              >
                {verifyBusy
                  ? ar ? "يفحص..." : "Verifying..."
                  : ar ? "تحقق حتمي الآن" : "Verify now"}
              </button>
              {task.branchName || task.environmentId ? (
                <button
                  type="button"
                  className="cc-btn cc-btn-sm cc-btn-primary"
                  disabled={mergeBusy}
                  onClick={() => {
                    setMergeBusy(true);
                    void rpc
                      .call("triggerTaskMergeNow", { taskId: task.id })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(
                          ar
                            ? `حالة الدمج: ${res.status}`
                            : `Merge status: ${res.status}`,
                        );
                      })
                      .catch((err) => toast.error(String(err).slice(0, 100)))
                      .finally(() => setMergeBusy(false));
                  }}
                >
                  {mergeBusy
                    ? ar ? "يدمج..." : "Merging..."
                    : ar ? "دمج الآن" : "Merge now"}
                </button>
              ) : null}
            </div>
          </div>

          {/* Primary Owner Gate (Hides bright Approve button on GM/HOLD tasks) */}
          {task.stage !== "done" ? (
            <div className="cc-gate-box">
              {isGmReview || holdInfo.isHold ? (
                <div className="cc-row-between">
                  <span className="cc-item-notes">
                    {ar
                      ? "هذه المهمة ليست جاهزة لاعتمادك المباشر بعد — الخيار الاستثنائي متاح في قائمة ⋯."
                      : "Not ready for direct owner approval — manual override is inside the ⋯ menu."}
                  </span>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-expanded={noteOpen}
                    onClick={() => setNoteOpen((v) => !v)}
                  >
                    {ar ? "طلب تعديل من الوكيل" : "Request changes"}
                  </button>
                </div>
              ) : (
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-primary"
                    onClick={() => {
                      markTasksPatchedOptimistic([task.id], {
                        stage: "done",
                        progressPct: 100,
                      });
                      void runAction(
                        async () => {
                          try {
                            return await rpc.call("approveTask", {
                              taskId: task.id,
                              note: approvalNote.trim() || undefined,
                            });
                          } catch (err) {
                            clearTasksPatchedOptimistic([task.id]);
                            void rpc
                              .call("getBoardSnapshot", null)
                              .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
                              .catch(() => undefined);
                            throw err;
                          }
                        },
                        ar ? "تم اعتماد المهمة (100%)" : "Task approved (100%)",
                        ar ? "تعذّر الاعتماد" : "Approval blocked",
                      ).then(() => {
                        setApprovalNote("");
                        setNoteOpen(false);
                      });
                    }}
                  >
                    {ar ? "اعتماد المهمة (Done)" : "Approve task (Done)"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-expanded={noteOpen}
                    onClick={() => setNoteOpen((v) => !v)}
                  >
                    {ar ? "ملاحظة اعتماد / طلب تعديل..." : "Note / Request changes..."}
                  </button>
                </div>
              )}

              {noteOpen ? (
                <div className="cc-section-block">
                  <input
                    type="text"
                    className="cc-input"
                    dir={resolveTextDir(approvalNote, locale)}
                    placeholder={ar ? "ملاحظة اعتماد اختيارية..." : "Optional approval note..."}
                    value={approvalNote}
                    onChange={(e) => setApprovalNote(e.target.value)}
                  />
                  <div className="cc-inline-form">
                    <input
                      type="text"
                      className="cc-input cc-grow"
                      dir={resolveTextDir(feedback, locale)}
                      placeholder={
                        ar ? "ملاحظات التعديل لإعادتها للوكيل..." : "Revision feedback for worker..."
                      }
                      value={feedback}
                      onChange={(e) => setFeedback(e.target.value)}
                    />
                    <button
                      type="button"
                      className="cc-btn"
                      onClick={() => {
                        if (!feedback.trim()) return;
                        markTasksPatchedOptimistic([task.id], { stage: "doing" });
                        void runAction(
                          async () => {
                            try {
                              return await rpc.call("requestTaskChanges", {
                                taskId: task.id,
                                feedback: feedback.trim(),
                              });
                            } catch (err) {
                              clearTasksPatchedOptimistic([task.id]);
                              void rpc
                                .call("getBoardSnapshot", null)
                                .then((r) => applySnapshot(r.snapshot, { source: "rpc" }))
                                .catch(() => undefined);
                              throw err;
                            }
                          },
                          ar ? "تم طلب التعديل وإعادة التشغيل" : "Revision sent to worker",
                          ar ? "تعذّر الإرسال" : "Could not send revision",
                        ).then(() => {
                          setFeedback("");
                          setNoteOpen(false);
                        });
                      }}
                    >
                      {ar ? "طلب تعديل" : "Request changes"}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="cc-gate-done">
              <div className="cc-row-between">
                <span>
                  {task.approvalSource === "auto_critic"
                    ? ar
                      ? "معتمدة آلياً بواسطة المدقّق المستقل (100%)."
                      : "Auto-approved by AI Critic (100%)."
                    : ar
                      ? "هذه المهمة معتمدة من المالك (100%)."
                      : "Owner approved (100%)."}
                </span>
                {task.approvalSource === "auto_critic" ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() =>
                      void runAction(
                        () => rpc.call("reopenAutoApprovedTask", { taskId: task.id }),
                        ar ? "أُعيدت المهمة للمراجعة" : "Reopened for review",
                        ar ? "تعذّر التراجع" : "Reopen failed",
                      )
                    }
                  >
                    {ar ? "تراجع" : "Undo"}
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {/* Collapsed Technical Reports, SHA-256 Details, Subtasks & Manual Evidence */}
          <details className="cc-calm-details">
            <summary className="cc-calm-summary">
              <span className="cc-calm-summary-text">
                {ar
                  ? `عرض التفاصيل التقنية والأدلة (${resolvedEvidence.length}) · المهام الفرعية (${subtasks.length})`
                  : `Show technical details & evidence (${resolvedEvidence.length}) · Subtasks (${subtasks.length})`}
              </span>
            </summary>
            <div className="cc-calm-details-body cc-section-block">
              <div className="cc-section-block">
                <span className="cc-label">
                  {ar ? `المهام الفرعية (${subtasks.length})` : `Subtasks (${subtasks.length})`}
                </span>
                {subtasks.length === 0 ? (
                  <p className="cc-empty-inline">
                    {ar ? "لا توجد مهام فرعية مسجّلة." : "No subtasks registered."}
                  </p>
                ) : (
                  <div className="cc-list">
                    {subtasks.map((sub) => (
                      <div key={sub.id} className="cc-mini-row">
                        <button
                          type="button"
                          className="cc-subtask-main"
                          onClick={() =>
                            void runAction(
                              () =>
                                rpc.call("updateSubtask", {
                                  id: sub.id,
                                  status: nextSubtaskStatus(sub.status),
                                }),
                              ar ? "تم تحديث المهمة الفرعية" : "Subtask updated",
                              ar ? "تعذّر التحديث" : "Update failed",
                            )
                          }
                        >
                          <span className={`cc-pill cc-pill-${sub.ownerKind}`}>
                            {ownerLabels[sub.ownerKind]}
                          </span>
                          <span
                            className={
                              sub.status === "done"
                                ? "cc-subtask-title cc-text-done"
                                : "cc-subtask-title"
                            }
                          >
                            {sub.title}
                          </span>
                          <span className="cc-status-tag">{subStatusLabels[sub.status]}</span>
                        </button>
                        {sub.ownerKind === "human" && sub.status !== "done" ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm cc-handoff-sub-btn"
                            aria-label={ar ? `تحويل للوكيل: ${sub.title}` : `Hand off to AI: ${sub.title}`}
                            onClick={() =>
                              void runAction(
                                () => rpc.call("handoffSubtaskToAgent", { subtaskId: sub.id }),
                                ar ? "تم تحويل الخطوة للوكيل الآلي" : "Subtask handed off to AI",
                                ar ? "تعذّر التحويل" : "Handoff failed",
                              )
                            }
                          >
                            {ar ? "→ وكيل" : "→ AI"}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="cc-section-block">
                <span className="cc-label">{ar ? "سجل الأدلة" : "Evidence log"}</span>
                <form
                  className="cc-inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const summary = evidenceSummary.trim();
                    if (!summary) return;
                    void runAction(
                      () => rpc.call("submitEvidence", { taskId: task.id, summary }),
                      ar ? "تم إرفاق الدليل" : "Evidence attached",
                      ar ? "تعذّر الحفظ" : "Save failed",
                    ).then(() => setEvidenceSummary(""));
                  }}
                >
                  <input
                    type="text"
                    className="cc-input cc-grow"
                    dir={resolveTextDir(evidenceSummary, locale)}
                    placeholder={ar ? "إضافة دليل أو نتيجة اختبار..." : "Attach factual evidence..."}
                    value={evidenceSummary}
                    onChange={(e) => setEvidenceSummary(e.target.value)}
                  />
                  <button type="submit" className="cc-btn cc-btn-sm">
                    {ar ? "إرفاق" : "Add"}
                  </button>
                </form>

                {resolvedEvidence.length === 0 ? (
                  <p className="cc-empty-inline">
                    {ar ? "لا يوجد دليل مرفق بعد." : "No evidence attached yet."}
                  </p>
                ) : (
                  resolvedEvidence.map((ev) => (
                    <div key={ev.id} className="cc-evidence-item">
                      <div className="cc-chip-row">
                        <span className="cc-meta-chip">{ev.kind}</span>
                        <span className="cc-item-notes">{ev.summary}</span>
                      </div>
                      {ev.details ? (
                        <InteractiveLinkBoundary
                          projectId={task.projectId}
                          threadId={task.activeThreadId}
                          environmentId={task.environmentId}
                          locale={locale}
                        >
                          <Markdown content={ev.details} />
                        </InteractiveLinkBoundary>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </div>
          </details>
        </div>
      ) : null}

      {innerTab === "diff" ? (
        <div className="cc-inspector-scroll">
          <div className="cc-row-actions">
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              aria-pressed={diffView === "unified"}
              onClick={() => setDiffView("unified")}
            >
              Unified
            </button>
            <button
              type="button"
              className="cc-btn cc-btn-sm"
              aria-pressed={diffView === "split"}
              onClick={() => setDiffView("split")}
            >
              Split
            </button>
          </div>
          {diffStatus === "loading" ? (
            <p className="cc-empty-inline">{ar ? "جاري تحميل الفروقات..." : "Loading diffs..."}</p>
          ) : diffFiles.length === 0 ? (
            <p className="cc-empty-inline">
              {diffMessage ??
                (ar ? "لا توجد تعديلات غير مُودَعة في بيئة المهمة." : "No uncommitted changes in this task environment.")}
            </p>
          ) : (
            <>
              <div className="cc-chip-row">
                {diffFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    className="cc-btn cc-btn-sm"
                    aria-pressed={selectedPath === file.path}
                    onClick={() => void loadFilePatch(file)}
                  >
                    {file.path} (+{file.additions} -{file.deletions})
                  </button>
                ))}
              </div>
              {selectedPath && loadedPatch !== null ? (
                <DiffViewer
                  patch={loadedPatch}
                  path={selectedPath}
                  view={diffView}
                  showLineNumbers
                />
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {innerTab === "chat" ? (
        <div className="cc-inspector-chat cc-inspector-chat-col">
          {effectiveSeat ? (
            <div className="cc-seat-chat-bar">
              <div className="cc-seat-chat-toggle" role="group" aria-label={ar ? "نوع المحادثة" : "Chat thread"}>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  aria-pressed={chatMode === "task"}
                  onClick={() => setChatMode("task")}
                >
                  {ar ? "خيط المهمة" : "Task thread"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  aria-pressed={chatMode === "seat"}
                  onClick={() => setChatMode("seat")}
                >
                  {ar ? `محادثة ${effectiveSeat.name}` : `${effectiveSeat.name} chat`}
                </button>
              </div>
              {chatMode === "seat" ? (
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className={seatThreadId ? "cc-btn cc-btn-sm" : "cc-btn cc-btn-sm cc-btn-primary"}
                    disabled={seatChatStarting}
                    onClick={() => void startOrRefreshSeatChat(false)}
                  >
                    {seatChatStarting
                      ? ar
                        ? "جاري..."
                        : "Opening..."
                      : seatThreadId
                        ? ar
                          ? "اتصال"
                          : "Reconnect"
                        : ar
                          ? `بدء محادثة ${effectiveSeat.name}`
                          : `Start ${effectiveSeat.name} chat`}
                  </button>
                  {seatThreadId ? (
                    <>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        onClick={() => navigate.toThread(seatThreadId, { split: true })}
                      >
                        {ar ? "فتح في Cloudroom" : "Open in Cloudroom"}
                      </button>
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm"
                        disabled={seatChatStarting}
                        onClick={() => void startOrRefreshSeatChat(true)}
                      >
                        {ar ? "تحديث" : "Refresh"}
                      </button>
                    </>
                  ) : null}
                </div>
              ) : task.activeThreadId ? (
                <div className="cc-row-actions">
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    onClick={() => navigate.toThread(task.activeThreadId!, { split: true })}
                  >
                    {ar ? "فتح في Cloudroom" : "Open in Cloudroom"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {chatMode === "seat" && effectiveSeat ? (
            seatThreadId ? (
              <div className="cc-fixed-chat">
                <InteractiveThreadChat
                  threadId={seatThreadId}
                  projectId={effectiveSeatProjectId}
                  locale={locale}
                  variant="compact"
                  layout="contained"
                  permissionPolicy="editable"
                />
              </div>
            ) : (
              <div className="cc-inspector-empty">
                <p className="cc-empty-state">
                  {ar
                    ? `هذه محادثة دائمة مستقلة مع ${effectiveSeat.name} (منفصلة عن خيوط Swarm الموازية للمهمة).`
                    : `Persistent direct chat with ${effectiveSeat.name} (separate from isolated Swarm worktree threads).`}
                </p>
                <button
                  type="button"
                  className="cc-btn cc-btn-primary"
                  disabled={seatChatStarting}
                  onClick={() => void startOrRefreshSeatChat(false)}
                >
                  {ar ? `بدء محادثة ${effectiveSeat.name}` : `Start ${effectiveSeat.name} chat`}
                </button>
              </div>
            )
          ) : task.activeThreadId ? (
            <div className="cc-fixed-chat">
              <InteractiveThreadChat
                threadId={task.activeThreadId}
                projectId={task.projectId}
                environmentId={task.environmentId}
                locale={locale}
                variant="compact"
                layout="contained"
                permissionPolicy="inherit"
              />
            </div>
          ) : (
            <p className="cc-empty-state">
              {ar
                ? "لم يتم إطلاق خيط وكيل لهذه المهمة بعد."
                : "No worker thread started yet."}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
