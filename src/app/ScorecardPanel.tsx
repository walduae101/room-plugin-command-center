import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  computeOrchestrationScorecard,
  type BoardSnapshot,
  type ProjectProfile,
} from "../shared/ui-model";
import { applySnapshot } from "./store";

type ScorecardPanelProps = {
  snapshot: BoardSnapshot;
  selectedProject: ProjectProfile | null;
  locale: "ar" | "en";
};

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/**
 * Orchestration Scorecard, Merge Train Alerts & FinOps Token/Budget Meter.
 * Extracted from DeskMonitor for modularity (zero-zod, RTL/LTR compliant, 0-9 numerals).
 */
export function ScorecardPanel({
  snapshot,
  selectedProject,
  locale,
}: ScorecardPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const scorecard =
    selectedProject === null && snapshot.orchestrationScorecard
      ? snapshot.orchestrationScorecard
      : computeOrchestrationScorecard(
          snapshot,
          selectedProject?.projectId ?? null,
          snapshot.orchestrationScorecard?.modelStats ?? [],
        );
  const scopedMerges = (snapshot.mergeQueue ?? []).filter(
    (m) => !selectedProject || m.projectId === selectedProject.projectId,
  );
  const urgentMerges = scopedMerges.filter(
    (m) => m.status === "conflict" || m.status === "failed" || m.status === "resolving_conflict",
  );
  const emptyCost = {
    todayTokens: 0,
    totalTokens: 0,
    estimatedCredits: 0,
    dailyLimit: null,
    budgetUsedPct: null,
    byModel: [],
  };
  const cost = selectedProject
    ? (snapshot.costSummaryByProject?.[selectedProject.projectId] ?? emptyCost)
    : (snapshot.costSummary ?? emptyCost);
  const projectLimit = selectedProject?.budgetPolicy?.dailyTokenLimit ?? null;
  const effectiveLimit = projectLimit ?? cost.dailyLimit;
  const effectivePct =
    effectiveLimit && effectiveLimit > 0
      ? Math.min(100, Math.round((cost.todayTokens / effectiveLimit) * 100))
      : cost.budgetUsedPct;
  const softAlertPct = selectedProject?.budgetPolicy?.softAlertPct ?? 80;
  const budgetTone =
    effectivePct === null
      ? "normal"
      : effectivePct >= 100
        ? "danger"
        : effectivePct >= softAlertPct
          ? "warn"
          : "normal";

  return (
    <>
      {urgentMerges.length > 0 ? (
        <div className="cc-merge-train-alert" dir={ar ? "rtl" : "ltr"}>
          <span className="cc-label">
            {ar ? (
              <>
                قطار الدمج يحتاج انتباهاً{" "}
                <span className="cc-ltr-num">({urgentMerges.length})</span>
              </>
            ) : (
              `Merge Train attention (${urgentMerges.length})`
            )}
          </span>
          <div className="cc-list">
            {urgentMerges.map((m) => (
              <div key={m.id} className="cc-feed-row">
                <span className="cc-pill cc-stage-blocked">{m.status}</span>
                <span className="cc-subtask-title cc-ltr-num" dir="ltr">
                  {m.branchName} → {m.targetBranch}
                </span>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() =>
                    void rpc
                      .call("retryMergeQueueItem", { id: m.id })
                      .then((res) => {
                        applySnapshot(res.snapshot);
                        toast.success(ar ? "أُعيدت محاولة الدمج" : "Merge retry queued");
                      })
                  }
                >
                  {ar ? "إعادة المحاولة" : "Retry"}
                </button>
                <button
                  type="button"
                  className="cc-btn cc-btn-sm"
                  onClick={() =>
                    void rpc
                      .call("dismissMergeQueueItem", { id: m.id })
                      .then((res) => applySnapshot(res.snapshot))
                  }
                >
                  {ar ? "إزالة" : "Dismiss"}
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <details
        className="cc-calm-details"
        open={
          scorecard.totalTasks > 0 &&
          (scorecard.mergedCount > 0 ||
            scorecard.waitingDepsCount > 0 ||
            scorecard.doomLoopsCaught > 0 ||
            cost.todayTokens > 0)
        }
      >
        <summary className="cc-calm-summary">
          <span className="cc-calm-summary-text">
            {ar ? (
              <>
                بطاقة أداء التنسيق والميزانية (النجاح من أول مرة:{" "}
                <span className="cc-ltr-num">{scorecard.firstPassRatePct}%</span> · مدمج:{" "}
                <span className="cc-ltr-num">{scorecard.mergedCount}</span>
                {cost.todayTokens > 0 ? (
                  <>
                    {" "}· اليوم:{" "}
                    <span className="cc-ltr-num">{formatTokenCount(cost.todayTokens)}</span>{" "}
                    رمز
                  </>
                ) : null}
                )
              </>
            ) : (
              <>
                Orchestration & FinOps scorecard (First-pass:{" "}
                <span className="cc-ltr-num">{scorecard.firstPassRatePct}%</span> · Merged:{" "}
                <span className="cc-ltr-num">{scorecard.mergedCount}</span>
                {cost.todayTokens > 0 ? (
                  <>
                    {" "}· Today:{" "}
                    <span className="cc-ltr-num">{formatTokenCount(cost.todayTokens)}</span>{" "}
                    tokens
                  </>
                ) : null}
                )
              </>
            )}
          </span>
        </summary>
        <div className="cc-calm-details-body cc-section-block">
          <div className="cc-scorecard-grid">
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "نجاح أول محاولة" : "First-pass"}</span>
              <strong className="cc-ltr-num">{scorecard.firstPassRatePct}%</strong>
            </div>
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "التحقق الحتمي" : "Harness pass"}</span>
              <strong className="cc-ltr-num">{scorecard.deterministicPassRatePct}%</strong>
            </div>
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "تغطية Worktree" : "Worktree cov."}</span>
              <strong className="cc-ltr-num">{scorecard.worktreeCoveragePct}%</strong>
            </div>
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "بانتظار اعتمادية" : "Waiting deps"}</span>
              <strong className="cc-ltr-num">{scorecard.waitingDepsCount}</strong>
            </div>
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "مدمج / نشط / تعارض" : "Merged / Active / Conflict"}</span>
              <strong className="cc-ltr-num">
                {scorecard.mergedCount} / {scorecard.activeMerges} / {scorecard.conflictCount}
              </strong>
            </div>
            <div className="cc-scorecard-stat">
              <span className="cc-item-notes">{ar ? "حلقات / ضغط / دروس" : "Loops / Compacts / Lessons"}</span>
              <strong className="cc-ltr-num">
                {scorecard.doomLoopsCaught} / {scorecard.contextCompactions} / {scorecard.lessonsLearnedCount}
              </strong>
            </div>
          </div>

          {/* FinOps Token & Budget Progress Meter */}
          <div className="cc-receipt-card">
            <div className="cc-row-between">
              <span className="cc-label">
                {ar ? "استهلاك الرموز والميزانية (FinOps)" : "Token & Budget Meter (FinOps)"}
              </span>
              <div className="cc-chip-row">
                <span className="cc-meta-chip">
                  {ar ? "اليوم: " : "Today: "}
                  <span className="cc-ltr-num">{formatTokenCount(cost.todayTokens)}</span>
                </span>
                <span className="cc-meta-chip">
                  {ar ? "الإجمالي: " : "Total: "}
                  <span className="cc-ltr-num">{formatTokenCount(cost.totalTokens)}</span>
                </span>
                <span className="cc-meta-chip">
                  {ar ? "تقدير: " : "Est.: "}
                  <span className="cc-ltr-num">{cost.estimatedCredits.toFixed(2)}</span>
                </span>
              </div>
            </div>
            {effectiveLimit && effectiveLimit > 0 ? (
              <div className="cc-budget-meter">
                <div className="cc-row-between">
                  <span className="cc-item-notes">
                    {ar ? "الحد اليومي" : "Daily limit"}
                  </span>
                  <span className="cc-meta-chip cc-ltr-num">
                    {formatTokenCount(cost.todayTokens)} / {formatTokenCount(effectiveLimit)} ({effectivePct ?? 0}%)
                  </span>
                </div>
                <div className="cc-budget-bar" role="progressbar" aria-valuenow={effectivePct ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={`cc-budget-fill cc-budget-${budgetTone}`}
                    style={{ width: `${Math.max(2, effectivePct ?? 0)}%` }}
                  />
                </div>
              </div>
            ) : null}
            {cost.byModel.length > 0 ? (
              <div className="cc-provider-strip">
                {cost.byModel.slice(0, 6).map((m) => (
                  <div key={m.modelKey} className="cc-taste-chip">
                    <span className="cc-cell-strong cc-ltr-num" dir="ltr">{m.modelKey}</span>
                    <span className="cc-meta-chip cc-ltr-num">
                      {formatTokenCount(m.totalTokens)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {scorecard.modelStats.length > 0 ? (
            <div className="cc-provider-strip">
              {scorecard.modelStats.slice(0, 6).map((ms) => (
                <div key={ms.modelKey} className="cc-taste-chip">
                  <span className="cc-cell-strong cc-ltr-num" dir="ltr">{ms.modelKey}</span>
                  <span className="cc-meta-chip cc-ltr-num">
                    {ms.passed}/{ms.total}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </details>
    </>
  );
}
