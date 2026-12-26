import { useState } from "react";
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
 * Shows only what matters (3 lines max), pre-researched Top-3 solutions with
 * 1-click apply + 5-second Undo toast, and progressive disclosure for details.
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
  const [busy, setBusy] = useState(false);
  const [researchBusy, setResearchBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualDraft, setManualDraft] = useState("");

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
          ? "باحث القرارات يدرس البدائل لإعداد أفضل 3 حلول"
          : "Research Advisor is preparing the top 3 solutions",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 100));
    } finally {
      setResearchBusy(false);
    }
  };

  const hasSolutions =
    escalation.researchStatus === "ready" &&
    escalation.researchSolutions.length > 0;

  return (
    <article
      className="cc-needs-you-card"
      aria-label={ar ? `تدخل مطلوب: ${taskTitle}` : `Action needed: ${taskTitle}`}
    >
      <div className="cc-needs-head">
        <div className="cc-chip-row">
          <span className="cc-pill cc-stage-review">
            {ar ? "قرارك مطلوب" : "Needs your call"}
          </span>
          {projectName ? <span className="cc-meta-chip">{projectName}</span> : null}
          <span className="cc-meta-chip">
            {ar ? "تصعيد L3" : "L3"}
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
        <h3 className="cc-item-title">{taskTitle}</h3>
        <p className="cc-needs-summary">
          {humanizeTechnicalText(
            escalation.plainSummary || escalation.obstacleSummary,
            ar,
          ).plain}
        </p>
        {escalation.whyHumanNeeded ? (
          <p className="cc-item-notes">
            {humanizeTechnicalText(escalation.whyHumanNeeded, ar).plain}
          </p>
        ) : null}
      </div>

      {/* Research Status & Top-3 Solutions */}
      {escalation.researchStatus === "researching" ? (
        <div className="cc-research-strip">
          <span>
            {ar
              ? "باحث القرارات يدرس البدائل ويُعدّ أفضل 3 حلول مع توصية..."
              : "Research Advisor is preparing the top 3 ranked solutions..."}
          </span>
        </div>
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
                  <strong className="cc-card-title">{sol.title}</strong>
                </div>
                {sol.recommended ? (
                  <span className="cc-rec-badge">
                    {ar ? "التوصية الأفضل" : "Recommended"}
                  </span>
                ) : null}
              </div>
              <p className="cc-item-notes">{sol.plainSummary}</p>
              <div className="cc-chip-row">
                {sol.pros ? (
                  <span className="cc-meta-chip">
                    {ar ? "الميزة:" : "Pro:"} {sol.pros}
                  </span>
                ) : null}
                {sol.cons ? (
                  <span className="cc-meta-chip">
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
        <div className="cc-chip-row">
          {escalation.choices.map((choice) => (
            <button
              key={choice}
              type="button"
              disabled={busy}
              className={
                choice === escalation.recommendedAction
                  ? "cc-btn cc-btn-sm cc-btn-primary"
                  : "cc-btn cc-btn-sm"
              }
              onClick={() => void applyChoice({ choice, label: choice })}
            >
              {choice}
            </button>
          ))}
        </div>
      ) : null}

      {/* Actions Row: Research Help + Optional Manual Toggle */}
      <div className="cc-needs-actions">
        <button
          type="button"
          className={hasSolutions ? "cc-btn cc-btn-sm" : "cc-btn cc-btn-sm cc-btn-primary"}
          disabled={researchBusy || escalation.researchStatus === "researching"}
          onClick={() => void triggerResearch()}
        >
          {hasSolutions
            ? ar
              ? "تعميق البحث"
              : "Deepen research"
            : ar
              ? "لا أملك خبرة — ابحث واقترح أفضل 3 حلول"
              : "Not sure — research top 3 solutions"}
        </button>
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
                <span className="cc-subtask-title">{att.summary}</span>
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
