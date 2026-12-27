import { useMemo } from "react";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import { computePortfolioVelocity } from "../shared/portfolio-velocity";
import type { BoardLocale, BoardSnapshot } from "../shared/ui-model";

type VelocityPulseStripProps = {
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  compact?: boolean;
  onInspectTask?: (taskId: string) => void;
};

/**
 * Pure-SVG 7-day Portfolio Velocity Sparkline & Morning Storyboard (top 3 visual wins).
 * Zero-zod, zero charting libraries, Western numerals 0-9 only.
 */
export function VelocityPulseStrip({
  snapshot,
  locale,
  compact = false,
  onInspectTask,
}: VelocityPulseStripProps) {
  const ar = locale === "ar";
  const summary = useMemo(() => computePortfolioVelocity(snapshot), [snapshot]);

  const width = compact ? 120 : 168;
  const height = compact ? 28 : 36;
  const pad = 4;
  const stepX =
    summary.buckets.length > 1
      ? (width - pad * 2) / (summary.buckets.length - 1)
      : 0;
  const points = summary.buckets.map((b, i) => {
    const x = pad + i * stepX;
    const ratio = b.completedCount / summary.maxBucketCount;
    const y = height - pad - ratio * (height - pad * 2);
    return { x, y, ...b };
  });
  const polyline = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath =
    points.length > 0
      ? `M ${points[0]!.x.toFixed(1)},${height - pad} L ${points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" L ")} L ${points[points.length - 1]!.x.toFixed(1)},${height - pad} Z`
      : "";

  return (
    <section
      className={`cc-velocity-strip${compact ? " cc-velocity-strip-compact" : ""}`}
      aria-label={ar ? "نبض الإنجاز خلال 7 أيام" : "7-day Portfolio Velocity"}
    >
      <div className="cc-velocity-main">
        <div className="cc-velocity-chart-wrap">
          <svg
            className="cc-velocity-svg"
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={
              ar
                ? `منحنى إنجاز آخر 7 أيام: ${summary.doneLast7d} مهمة مكتملة`
                : `7-day completion sparkline: ${summary.doneLast7d} completed tasks`
            }
          >
            {areaPath ? <path d={areaPath} className="cc-velocity-area" /> : null}
            {polyline ? <polyline points={polyline} className="cc-velocity-line" /> : null}
            {points.map((p) => (
              <circle key={p.dateKey} cx={p.x} cy={p.y} r={p.completedCount > 0 ? 2.5 : 1.5} className="cc-velocity-dot">
                <title>{`${p.label}: ${p.completedCount}`}</title>
              </circle>
            ))}
          </svg>
        </div>

        <div className="cc-velocity-kpis">
          <span className="cc-velocity-pill">
            <span className="cc-muted">{ar ? "24س" : "24h"}</span>
            <strong className="cc-ltr-num">{summary.doneLast24h}</strong>
          </span>
          <span className="cc-velocity-pill">
            <span className="cc-muted">{ar ? "7 أيام" : "7d"}</span>
            <strong className="cc-ltr-num">{summary.doneLast7d}</strong>
            {summary.trendPct !== null ? (
              <span
                className={`cc-velocity-trend cc-ltr-num${summary.trendPct >= 0 ? " cc-velocity-up" : " cc-velocity-down"}`}
              >
                {summary.trendPct >= 0 ? `+${summary.trendPct}%` : `${summary.trendPct}%`}
              </span>
            ) : null}
          </span>
          <span className="cc-velocity-pill">
            <span className="cc-muted">{ar ? "اعتماد ذاتي" : "Auto"}</span>
            <strong className="cc-ltr-num">{summary.autoApprovalPct}%</strong>
          </span>
          <span className="cc-velocity-pill">
            <span className="cc-muted">{ar ? "أسراب نشطة" : "Active"}</span>
            <strong className="cc-ltr-num">{summary.activeSwarmsCount}</strong>
          </span>
        </div>
      </div>

      {!compact && summary.visualWins.length > 0 ? (
        <div className="cc-storyboard-row" aria-label={ar ? "أبرز الإنجازات الموثّقة" : "Recent visual wins"}>
          {summary.visualWins.map((win) => (
            <button
              key={win.taskId}
              type="button"
              className="cc-storyboard-card"
              onClick={() => onInspectTask?.(win.taskId)}
            >
              <img
                src={buildEvidenceMediaUrl(win.imagePath)}
                alt={win.title}
                className="cc-storyboard-thumb"
                loading="lazy"
              />
              <span className="cc-storyboard-meta">
                <strong className="cc-storyboard-title" dir="auto">{win.title}</strong>
                <span className="cc-storyboard-proj" dir="auto">{win.projectName}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
