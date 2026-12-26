import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  humanizeTechnicalText,
  type EscalationItem,
  type RiskLevel,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

type NeedsYouCardProps = {
  escalation: EscalationItem;
  taskTitle: string;
  projectName?: string;
  locale: "ar" | "en";
  onInspectTask?: (taskId: string) => void;
};

const RISK_AR: Record<RiskLevel, string> = {
  low: "منخفضة",
  medium: "متوسطة",
  high: "مرتفعة",
  critical: "حرجة",
};

/**
 * Calm, zero-noise owner intervention card for L3 escalations.
 * Shows clear live progress + skeleton cards while top-3 research runs (never a
 * confusing disabled research button), and 1-click apply + 5-second Undo once ready.
 */
export function NeedsYouCard({
  escalation,
  taskTitle,
  projectName,
  locale,
  onInspectTask,
}: NeedsYouCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const dir = ar ? "rtl" : "ltr";
  const [busy, setBusy] = useState(false);
  const [researchBusy, setResearchBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualDraft, setManualDraft] = useState("");
  const [elapsedSec, setElapsedSec] = useState(() =>
    escalation.researchStatus === "researching"
      ? Math.max(0, Math.floor((Date.now() - escalation.updatedAt) / 1000))
      : 0,
  );

  const isResearching = escalation.researchStatus === "researching";
  const hasSolutions =
    escalation.researchStatus === "ready" &&
    escalation.researchSolutions.length > 0;
  const researchFailed = escalation.researchStatus === "failed";

  useEffect(() => {
    if (!isResearching) {
      setElapsedSec(0);
      return;
    }
    const anchorMs = escalation.updatedAt || Date.now();
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - anchorMs) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [isResearching, escalation.updatedAt]);

  const applyChoice = async (payload: {
    solutionRank?: number;
    choice?: string;
    manualGuidance?: string;
    label: string;
  }) => {
    setBusy(true);
    try {
      const res = await rpc.call("applyEscalationChoice", {
        escalationId: escalation.id,
        ...(payload.solutionRank !== undefined
          ? { solutionRank: payload.solutionRank }
          : {}),
        ...(payload.choice ? { choice: payload.choice } : {}),
        ...(payload.manualGuidance ? { manualGuidance: payload.manualGuidance } : {}),
        delayDispatchMs: 5000,
      });
      applySnapshot(res.snapshot);
      setManualDraft("");
      setManualOpen(false);
      toast.success(
        ar
          ? `تم اعتماد: ${payload.label} — سيُستأنف العمل خلال 5 ثوانٍ`
          : `Applied: ${payload.label} — resuming in 5s`,
        {
          duration: 5000,
          action: {
            label: ar ? "تراجع" : "Undo",
            onClick: () => {
              void rpc
                .call("undoEscalationChoice", { escalationId: escalation.id })
                .then((undoRes) => {
                  applySnapshot(undoRes.snapshot);
                  toast.info(ar ? "تم التراجع وإعادة البطاقة" : "Decision undone");
                })
                .catch(() =>
                  toast.error(ar ? "تعذّر التراجع الآن" : "Could not undo"),
                );
            },
          },
        },
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setBusy(false);
    }
  };

  const triggerResearch = async () => {
    setResearchBusy(true);
    try {
      const res = await rpc.call("requestEscalationResearch", {
        escalationId: escalation.id,
      });
      applySnapshot(res.snapshot);
      toast.info(
        ar
          ? "بدأ تحليل المشكلة وإعداد أفضل 3 حلول مع توصية"
          : "Analyzing issue and preparing the top 3 solutions",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setResearchBusy(false);
    }
  };

  const summaryText = humanizeTechnicalText(
    escalation.plainSummary || escalation.obstacleSummary,
    ar,
  ).plain;
  const whyText = escalation.whyHumanNeeded
    ? humanizeTechnicalText(escalation.whyHumanNeeded, ar).plain
    : "";

  return (
    <article
      className="cc-needs-you-card"
      dir={dir}
      aria-label={ar ? `تدخل مطلوب: ${taskTitle}` : `Action needed: ${taskTitle}`}
    >
      <div className="cc-needs-head">
        <div className="cc-chip-row">
          <span className="cc-pill cc-stage-review">
            {ar ? "قرارك مطلوب" : "Needs your call"}
          </span>
          {projectName ? (
            <span className="cc-meta-chip">
              <bdi dir="auto">{projectName}</bdi>
            </span>
          ) : null}
          <span className="cc-meta-chip">
            {ar ? (
              <>
                تصعيد <span className="cc-ltr-num">L3</span>
              </>
            ) : (
              "L3"
            )}
          </span>
        </div>
        {onInspectTask ? (
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-swarm-inspect-btn"
            onClick={() => onInspectTask(escalation.taskId)}
          >
            {ar ? "فحص" : "Inspect"}
          </button>
        ) : null}
      </div>

      <div className="cc-needs-body">
        <h3 className="cc-item-title" dir={dir}>{taskTitle}</h3>
        <p className="cc-needs-summary" dir={dir}>{summaryText}</p>
        {whyText ? (
          <p className="cc-item-notes" dir={dir}>{whyText}</p>
        ) : null}
      </div>

      {/* Live Research Progress + Skeletons (never shows a confusing disabled button) */}
      {isResearching ? (
        <div className="cc-section-block" role="status" aria-live="polite">
          <div className="cc-research-progress-card">
            <div className="cc-research-progress-head">
              <span className="cc-spinner" aria-hidden="true" />
              <div className="cc-research-progress-copy">
                <strong className="cc-card-title">
                  {ar
                    ? "جاري تحليل المشكلة وتجهيز أفضل 3 حلول لك..."
                    : "Analyzing the issue and preparing the top 3 solutions..."}
                </strong>
                <span className="cc-item-notes">
                  {ar
                    ? "لا يلزم النقر على شيء الآن — ستظهر 3 خيارات واضحة مع التوصية الأفضل خلال لحظات."
                    : "No action needed right now — 3 ranked options with 1 recommendation will appear shortly."}
                </span>
              </div>
              <span className="cc-meta-chip" dir={dir}>
                {ar ? (
                  <>
                    <span className="cc-ltr-num">{elapsedSec}</span> ث
                  </>
                ) : (
                  <span className="cc-ltr-num">{elapsedSec}s</span>
                )}
              </span>
            </div>
          </div>

          <div className="cc-solutions-grid" aria-hidden="true">
            {[1, 2, 3].map((n) => (
              <div key={n} className="cc-solution-skeleton">
                <div className="cc-skel-line cc-skel-short" />
                <div className="cc-skel-line cc-skel-full" />
                <div className="cc-skel-line cc-skel-med" />
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {researchFailed ? (
        <p className="cc-item-notes" dir={dir}>
          {ar
            ? "تعذّر إكمال التحليل الآلي في المحاولة السابقة — يمكنك المحاولة مجدداً أو اختيار إجراء مباشر."
            : "Automated research failed on the previous attempt — retry below or pick a quick action."}
        </p>
      ) : null}

      {hasSolutions ? (
        <div className="cc-solutions-grid">
          {escalation.researchSolutions.map((sol) => (
            <button
              key={sol.rank}
              type="button"
              disabled={busy}
              className={
                sol.recommended
                  ? "cc-solution-card cc-solution-rec"
                  : "cc-solution-card"
              }
              onClick={() =>
                void applyChoice({
                  solutionRank: sol.rank,
                  label: sol.title,
                })
              }
            >
              <div className="cc-row-between">
                <div className="cc-chip-row">
                  <span className="cc-meta-chip cc-ltr-num">#{sol.rank}</span>
                  <strong className="cc-card-title" dir={dir}>{sol.title}</strong>
                </div>
                {sol.recommended ? (
                  <span className="cc-rec-badge">
                    {ar ? "التوصية الأفضل" : "Recommended"}
                  </span>
                ) : null}
              </div>
              <p className="cc-item-notes" dir={dir}>{sol.plainSummary}</p>
              <div className="cc-chip-row">
                {sol.pros ? (
                  <span className="cc-meta-chip" dir={dir}>
                    {ar ? "الميزة:" : "Pro:"} {sol.pros}
                  </span>
                ) : null}
                {sol.cons ? (
                  <span className="cc-meta-chip" dir={dir}>
                    {ar ? "المخاطرة:" : "Risk:"} {sol.cons}
                  </span>
                ) : null}
                {sol.effort ? (
                  <span className="cc-meta-chip cc-ltr-num">{sol.effort}</span>
                ) : null}
                <span className={`cc-pill cc-risk-${sol.risk}`}>
                  {ar ? RISK_AR[sol.risk] : sol.risk}
                </span>
              </div>
              <span className="cc-solution-cta">
                {ar ? "اعتماد وتنفيذ بنقرة واحدة" : "Apply in 1 click"}
              </span>
            </button>
          ))}
        </div>
      ) : escalation.choices.length > 0 ? (
        <div className="cc-section-block">
          {isResearching ? (
            <span className="cc-label">
              {ar
                ? "أو اختر إجراءً سريعاً الآن دون انتظار البحث:"
                : "Or choose a quick action right now without waiting:"}
            </span>
          ) : null}
          <div className="cc-chip-row">
            {escalation.choices.map((choice) => {
              const displayChoice = humanizeTechnicalText(choice, ar).plain || choice;
              return (
                <button
                  key={choice}
                  type="button"
                  disabled={busy}
                  className={
                    choice === escalation.recommendedAction
                      ? "cc-btn cc-btn-sm cc-btn-primary"
                      : "cc-btn cc-btn-sm"
                  }
                  onClick={() => void applyChoice({ choice, label: displayChoice })}
                >
                  {displayChoice}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Actions Row: hide disabled research button while actively researching */}
      <div className="cc-needs-actions">
        {!isResearching ? (
          <button
            type="button"
            className={hasSolutions ? "cc-btn cc-btn-sm" : "cc-btn cc-btn-sm cc-btn-primary"}
            disabled={researchBusy}
            onClick={() => void triggerResearch()}
          >
            {hasSolutions
              ? ar
                ? "تعميق البحث"
                : "Deepen research"
              : researchFailed
                ? ar
                  ? "إعادة البحث واقتراح أفضل 3 حلول"
                  : "Retry top 3 research"
                : ar
                  ? "لا أملك خبرة — ابحث واقترح أفضل 3 حلول"
                  : "Not sure — research top 3 solutions"}
          </button>
        ) : elapsedSec >= 45 ? (
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            disabled={researchBusy}
            onClick={() => void triggerResearch()}
          >
            {ar ? "إعادة المحاولة" : "Retry research"}
          </button>
        ) : null}
        <button
          type="button"
          className="cc-btn cc-btn-sm"
          aria-expanded={manualOpen}
          onClick={() => setManualOpen((v) => !v)}
        >
          {ar ? "توجيه مخصص..." : "Custom guidance..."}
        </button>
      </div>

      {manualOpen ? (
        <form
          className="cc-steer-row"
          onSubmit={(e) => {
            e.preventDefault();
            const text = manualDraft.trim();
            if (!text) return;
            void applyChoice({ manualGuidance: text, label: text.slice(0, 48) });
          }}
        >
          <input
            type="text"
            className="cc-input cc-grow"
            dir="auto"
            placeholder={
              ar ? "اكتب قرارك أو توجيهك مباشرة..." : "Enter your decision directly..."
            }
            value={manualDraft}
            onChange={(e) => setManualDraft(e.target.value)}
          />
          <button type="submit" disabled={busy} className="cc-btn cc-btn-sm cc-btn-primary">
            {ar ? "تنفيذ" : "Apply"}
          </button>
        </form>
      ) : null}

      {/* Collapsed Escalation Trail (Zero Noise by Default) */}
      <details className="cc-calm-details">
        <summary className="cc-calm-summary">
          <span className="cc-calm-summary-text">
            {ar ? (
              <>
                مسار التصعيد:{" "}
                <span className="cc-trail-strip">
                  الوكيل ← <bdi>Project GM</bdi> ← <bdi>Executive GM</bdi> ← أنت
                </span>
              </>
            ) : (
              <>
                Trail:{" "}
                <span className="cc-trail-strip">
                  Worker -&gt; Project GM -&gt; Executive GM -&gt; You
                </span>
              </>
            )}
          </span>
        </summary>
        <div className="cc-calm-details-body">
          {escalation.attempts.length === 0 ? (
            <p className="cc-empty-inline">
              {ar ? "لا توجد محاولات مسجّلة." : "No recorded attempts."}
            </p>
          ) : (
            escalation.attempts.map((att, idx) => (
              <div key={idx} className="cc-feed-row">
                <span className="cc-meta-chip">{att.level}</span>
                <span className="cc-subtask-title" dir={dir}>{att.summary}</span>
              </div>
            ))
          )}
          {escalation.rawDetails ? (
            <details className="cc-tech-evidence-details">
              <summary className="cc-label cc-tech-evidence-summary">
                {ar ? "التفاصيل التقنية للمطورين" : "Technical details (developers)"}
              </summary>
              <pre className="cc-raw-tech-pre" dir="ltr">{escalation.rawDetails}</pre>
            </details>
          ) : null}
        </div>
      </details>
    </article>
  );
}
