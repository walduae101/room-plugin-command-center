import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  buildClientFallbackInteractionUiSpec,
  resolveTextDir,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type InteractionResponsePayload,
  type TaskItem,
} from "../shared/ui-model";
import { GenerativeInteractionRenderer } from "./GenerativeInteractionRenderer";
import {
  applySnapshot,
  clearDecisionsAnsweredOptimistic,
  clearEscalationResolvedOptimistic,
  markDecisionsAnsweredOptimistic,
  markEscalationResolvedOptimistic,
} from "./store";

type DeckItem =
  | { kind: "escalation"; id: string; projectId: string; title: string; esc: EscalationItem }
  | { kind: "decision"; id: string; projectId: string | null; title: string; card: DecisionCard }
  | { kind: "review"; id: string; projectId: string; title: string; task: TaskItem }
  | { kind: "human_task"; id: string; projectId: string; title: string; task: TaskItem };

type DecisionFocusDeckProps = {
  open: boolean;
  onClose: () => void;
  snapshot: BoardSnapshot;
  projectId: string | null;
  locale: "ar" | "en";
  onInspectTask?: (taskId: string) => void;
};

/**
 * Unified keyboard-first «غرفة القرار التفاعلية» (Decision Focus Deck).
 * - Keyboard triage: 1/2/3 select option, Enter confirms primary/recommended action,
 *   ArrowLeft/ArrowRight navigate items, Esc closes deck.
 * - Renders tailored Generative UI per item with Trusted Chrome footer + 6.5s Undo.
 */
export function DecisionFocusDeck({
  open,
  onClose,
  snapshot,
  projectId,
  locale,
  onInspectTask,
}: DecisionFocusDeckProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [payloadByKey, setPayloadByKey] = useState<Record<string, InteractionResponsePayload>>({});

  const items = useMemo<DeckItem[]>(() => {
    const out: DeckItem[] = [];
    const matchProj = (pid: string | null) => !projectId || pid === projectId;
    const taskTitleMap = new Map(snapshot.tasks.map((t) => [t.id, t.title]));

    for (const esc of snapshot.escalations) {
      if (esc.level !== "human" || !matchProj(esc.projectId)) continue;
      out.push({
        kind: "escalation",
        id: esc.id,
        projectId: esc.projectId,
        title: taskTitleMap.get(esc.taskId) ?? esc.obstacleSummary,
        esc,
      });
    }
    for (const card of snapshot.decisions) {
      if (card.status !== "open" || !matchProj(card.projectId)) continue;
      out.push({
        kind: "decision",
        id: card.id,
        projectId: card.projectId,
        title: card.prompt,
        card,
      });
    }
    for (const task of snapshot.tasks) {
      if (!matchProj(task.projectId)) continue;
      if (task.stage === "review" && task.reviewLane !== "executive_review") {
        out.push({
          kind: "review",
          id: task.id,
          projectId: task.projectId,
          title: task.title,
          task,
        });
      } else if (task.ownerKind === "human" && task.stage !== "done") {
        out.push({
          kind: "human_task",
          id: task.id,
          projectId: task.projectId,
          title: task.title,
          task,
        });
      }
    }
    return out;
  }, [snapshot, projectId]);

  const safeIdx = items.length === 0 ? 0 : Math.min(index, items.length - 1);
  const active = items[safeIdx] ?? null;
  const activeKey = active ? `${active.kind}_${active.id}` : "";
  const activePayload = activeKey ? payloadByKey[activeKey] : undefined;

  const projectName = (pid: string | null) =>
    pid
      ? snapshot.projects.find((p) => p.projectId === pid)?.name ?? pid
      : ar
        ? "الكل"
        : "All";

  const activeSpec = useMemo(() => {
    if (!active) return null;
    if (active.kind === "escalation") {
      return (
        active.esc.uiSpec ??
        buildClientFallbackInteractionUiSpec({
          title: active.title,
          summary: active.esc.plainSummary || active.esc.obstacleSummary,
          whyNeeded: active.esc.whyHumanNeeded,
          locale,
          options:
            active.esc.researchSolutions.length > 0
              ? active.esc.researchSolutions.map((sol) => ({
                  id: `sol_${sol.rank}`,
                  rank: sol.rank,
                  title: sol.title,
                  summary: sol.plainSummary,
                  ...(sol.pros ? { pros: [sol.pros] } : {}),
                  ...(sol.cons ? { cons: [sol.cons] } : {}),
                  risk: sol.risk,
                  effort: sol.effort,
                  recommended: sol.recommended,
                }))
              : active.esc.choices.slice(0, 4).map((c, i) => ({
                  id: `choice_${i + 1}`,
                  rank: i + 1,
                  title: c,
                  summary: "",
                  recommended: c === active.esc.recommendedAction,
                })),
        })
      );
    }
    if (active.kind === "decision") {
      return (
        active.card.uiSpec ??
        buildClientFallbackInteractionUiSpec({
          title: active.card.prompt,
          summary: active.card.recommendation || active.card.prompt,
          category: active.card.category,
          locale,
          options: active.card.choices.slice(0, 4).map((c, i) => ({
            id: `choice_${i + 1}`,
            rank: i + 1,
            title: c,
            summary: "",
            recommended: active.card.recommendedChoices.includes(c),
          })),
        })
      );
    }
    return buildClientFallbackInteractionUiSpec({
      title: active.task.title,
      summary: active.task.criticSummary || active.task.targetOutcome || active.task.description,
      locale,
      isReview: active.kind === "review",
      risk: active.task.riskLevel,
      metrics: [
        {
          label: ar ? "نسبة التقدم" : "Progress",
          value: `${active.task.progressPct}%`,
          tone: active.task.progressPct >= 80 ? "good" : "neutral",
        },
        {
          label: ar ? "الخطورة" : "Risk",
          value: active.task.riskLevel.toUpperCase(),
          tone: active.task.riskLevel === "critical" || active.task.riskLevel === "high" ? "danger" : "neutral",
        },
      ],
    });
  }, [active, ar, locale]);

  const applyPrimary = async (overrideOptIndex?: number) => {
    if (!active || busy) return;
    setBusy(true);
    try {
      if (active.kind === "escalation") {
        const esc = active.esc;
        const pickedRank =
          overrideOptIndex !== undefined && esc.researchSolutions[overrideOptIndex]
            ? esc.researchSolutions[overrideOptIndex]!.rank
            : activePayload?.selectedOptionId?.startsWith("sol_")
              ? Number(activePayload.selectedOptionId.slice(4))
              : esc.researchSolutions.find((s) => s.recommended)?.rank ??
                esc.researchSolutions[0]?.rank;
        const pickedChoice =
          overrideOptIndex !== undefined && !pickedRank
            ? esc.choices[overrideOptIndex]
            : activePayload?.selectedOptionId?.startsWith("choice_")
              ? esc.choices[Number(activePayload.selectedOptionId.slice(7)) - 1]
              : undefined;
        const label =
          (pickedRank
            ? esc.researchSolutions.find((s) => s.rank === pickedRank)?.title
            : pickedChoice) ??
          esc.recommendedAction ??
          (ar ? "اعتماد القرار" : "Apply decision");

        markEscalationResolvedOptimistic(esc.id, label);
        const res = await rpc.call("applyEscalationChoice", {
          escalationId: esc.id,
          ...(pickedRank ? { solutionRank: pickedRank } : {}),
          ...(!pickedRank && pickedChoice ? { choice: pickedChoice } : {}),
          ...(activePayload?.quickReply ? { manualGuidance: activePayload.quickReply } : {}),
          ...(activePayload ? { responsePayload: activePayload } : {}),
          delayDispatchMs: 6500,
        });
        applySnapshot(res.snapshot, { source: "rpc" });
        toast.success(ar ? `تم اعتماد: ${label}` : `Applied: ${label}`, {
          duration: 5000,
          action: {
            label: ar ? "تراجع" : "Undo",
            onClick: () => {
              clearEscalationResolvedOptimistic(esc.id);
              void rpc
                .call("undoEscalationChoice", { escalationId: esc.id })
                .then((u) => applySnapshot(u.snapshot, { source: "rpc" }))
                .catch(() => undefined);
            },
          },
        });
      } else if (active.kind === "decision") {
        const card = active.card;
        const pickedChoice =
          overrideOptIndex !== undefined
            ? card.choices[overrideOptIndex]
            : activePayload?.selectedOptionId?.startsWith("choice_")
              ? card.choices[Number(activePayload.selectedOptionId.slice(7)) - 1]
              : card.recommendedChoices[0] ?? card.choices[0];
        if (!pickedChoice) return;
        markDecisionsAnsweredOptimistic([card.id]);
        try {
          const res = await rpc.call("submitDecisionAnswers", {
            answers: [
              {
                id: card.id,
                selectedChoices: [pickedChoice],
                manualAnswer: activePayload?.quickReply ?? null,
                ...(activePayload ? { responsePayload: activePayload } : {}),
              },
            ],
          });
          applySnapshot(res.snapshot, { source: "rpc" });
          toast.success(ar ? `تم حفظ القرار: ${pickedChoice}` : `Saved: ${pickedChoice}`);
        } catch (err) {
          clearDecisionsAnsweredOptimistic([card.id]);
          throw err;
        }
      } else if (active.kind === "review") {
        const res = await rpc.call("approveTask", {
          taskId: active.task.id,
          note: activePayload?.quickReply ?? "",
        });
        applySnapshot(res.snapshot, { source: "rpc" });
        toast.success(ar ? "تم اعتماد المهمة بنجاح" : "Task approved");
      } else {
        const res = await rpc.call("updateTask", {
          id: active.task.id,
          stage: "done",
          progressPct: 100,
        });
        applySnapshot(res.snapshot, { source: "rpc" });
        toast.success(ar ? "تم إنهاء المهمة اليدوية" : "Human task completed");
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (inField) return;
      if (e.key === "ArrowRight") {
        setIndex((i) => Math.max(0, Math.min(items.length - 1, ar ? i - 1 : i + 1)));
      } else if (e.key === "ArrowLeft") {
        setIndex((i) => Math.max(0, Math.min(items.length - 1, ar ? i + 1 : i - 1)));
      } else if ((e.key === "1" || e.key === "2" || e.key === "3") && active) {
        e.preventDefault();
        void applyPrimary(Number(e.key) - 1);
      } else if (e.key === "Enter" && active) {
        e.preventDefault();
        void applyPrimary();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!open) return null;

  const progressPct = items.length === 0 ? 100 : Math.round(((safeIdx + 1) / items.length) * 100);
  const content = (
    <div
      className="cc-focus-deck-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={ar ? "غرفة القرار التفاعلية" : "Decision Focus Deck"}
      dir={dir}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cc-focus-deck-modal">
        <header className="cc-focus-deck-head">
          <div className="cc-chip-row">
            <h2 className="cc-section-title">
              {ar ? "غرفة القرار التفاعلية" : "Decision Focus Deck"}
            </h2>
            <span className="cc-meta-chip cc-ltr-num">
              {items.length === 0
                ? "0/0"
                : ar
                  ? `${safeIdx + 1}/${items.length} متبقٍ`
                  : `${safeIdx + 1}/${items.length}`}
            </span>
          </div>
          <div className="cc-row-actions">
            {items.length > 1 ? (
              <>
                <button
                  type="button"
                  className="cc-btn cc-genui-touch-btn"
                  disabled={safeIdx === 0}
                  onClick={() => setIndex((i) => Math.max(0, i - 1))}
                >
                  {ar ? "السابق" : "Prev"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-genui-touch-btn"
                  disabled={safeIdx >= items.length - 1}
                  onClick={() => setIndex((i) => Math.min(items.length - 1, i + 1))}
                >
                  {ar ? "التالي" : "Next"}
                </button>
              </>
            ) : null}
            <button type="button" className="cc-btn cc-genui-touch-btn" onClick={onClose}>
              {ar ? "إغلاق (Esc)" : "Close (Esc)"}
            </button>
          </div>
        </header>

        <div className="cc-focus-deck-progress" aria-hidden="true">
          <div className="cc-focus-deck-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>

        <div className="cc-focus-deck-body">
          {!active || !activeSpec ? (
            <div className="cc-focus-deck-empty">
              <strong className="cc-section-title">
                {ar ? "كل شيء يعمل ذاتياً الآن" : "Everything is running autonomously"}
              </strong>
              <p className="cc-item-notes">
                {ar
                  ? "لا توجد قرارات أو مراجعات معلقة بانتظارك. يمكنك العودة إلى اللوحة أو ترك النظام يكمل عمله بهدوء."
                  : "No pending decisions or reviews need your input right now. Agents continue autonomously."}
              </p>
              <button type="button" className="cc-btn cc-btn-primary cc-genui-touch-btn" onClick={onClose}>
                {ar ? "العودة إلى اللوحة" : "Back to board"}
              </button>
            </div>
          ) : (
            <>
              <div className="cc-chip-row">
                <span className="cc-pill cc-stage-review">
                  {active.kind === "escalation"
                    ? ar
                      ? "تصعيد L3"
                      : "L3 Escalation"
                    : active.kind === "decision"
                      ? ar
                        ? "سؤال قرار"
                        : "Decision"
                      : active.kind === "review"
                        ? ar
                          ? "بوابة اعتماد"
                          : "Review gate"
                        : ar
                          ? "مهمة يدوية"
                          : "Human task"}
                </span>
                <span className="cc-meta-chip">{projectName(active.projectId)}</span>
                {onInspectTask && (active.kind === "review" || active.kind === "human_task" || active.kind === "escalation") ? (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm cc-push-end"
                    onClick={() =>
                      onInspectTask(
                        active.kind === "escalation" ? active.esc.taskId : active.task.id,
                      )
                    }
                  >
                    {ar ? "فحص التفاصيل" : "Inspect"}
                  </button>
                ) : null}
              </div>

              <h3 className="cc-focus-deck-item-title" dir={resolveTextDir(active.title, locale)}>
                {active.title}
              </h3>

              <GenerativeInteractionRenderer
                key={activeKey}
                spec={activeSpec}
                locale={locale}
                disabled={busy}
                onChangePayload={(p) =>
                  setPayloadByKey((prev) => ({ ...prev, [activeKey]: p }))
                }
                onQuickReply={(val) =>
                  setPayloadByKey((prev) => ({
                    ...prev,
                    [activeKey]: { ...(prev[activeKey] ?? {}), quickReply: val },
                  }))
                }
              />
            </>
          )}
        </div>

        {active ? (
          <footer className="cc-focus-deck-footer">
            <span className="cc-item-notes cc-ltr-num">
              {ar ? "اختصارات: 1/2/3 لاختيار حل · Enter للاعتماد · Esc للإغلاق" : "Keys: 1/2/3 pick · Enter apply · Esc close"}
            </span>
            <button
              type="button"
              disabled={busy}
              className="cc-btn cc-btn-primary cc-genui-touch-btn"
              onClick={() => void applyPrimary()}
            >
              {busy
                ? ar
                  ? "جارٍ التنفيذ..."
                  : "Applying..."
                : active.kind === "review"
                  ? ar
                    ? "اعتماد المهمة"
                    : "Approve task"
                  : active.kind === "human_task"
                    ? ar
                      ? "تم إنجاز المهمة"
                      : "Mark done"
                    : ar
                      ? "اعتماد الخيار الموصى به"
                      : "Apply recommended"}
            </button>
          </footer>
        ) : null}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
