import { useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import type { BoardLocale, PreFlightReport } from "../shared/ui-model";

type PreFlightCardProps = {
  projectId?: string | null;
  locale: BoardLocale;
};

/**
 * Compact Pre-Flight Flight Check, DAG Wave & `ownedPaths` Conflict Forecaster,
 * and 1-Click Self-Heal panel. Zero-zod, Western 0-9 numerals, RTL/LTR ready.
 */
export function PreFlightCard({ projectId = null, locale }: PreFlightCardProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const [report, setReport] = useState<PreFlightReport | null>(null);
  const [busy, setBusy] = useState<"check" | "heal" | null>(null);

  const runCheck = async () => {
    setBusy("check");
    try {
      const res = await rpc.call("runPreflightCheck", { projectId });
      setReport(res.report);
    } catch (err) {
      toast.error(String(err).slice(0, 120) || (ar ? "تعذّر الفحص" : "Pre-Flight check failed"));
    } finally {
      setBusy(null);
    }
  };

  const runHeal = async () => {
    setBusy("heal");
    try {
      const res = await rpc.call("runPreflightSelfHeal", { projectId });
      setReport(res.report);
      toast.success(
        ar ? "اكتمل الإصلاح الذاتي بنجاح" : "Self-Heal completed cleanly",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 120) || (ar ? "تعذّر الإصلاح الذاتي" : "Self-Heal failed"));
    } finally {
      setBusy(null);
    }
  };

  const statusLabel = (st: PreFlightReport["overall"]) =>
    st === "ready"
      ? ar
        ? "جاهز للإقلاع"
        : "Ready"
      : st === "warn"
        ? ar
          ? "تحذيرات خفيفة"
          : "Warnings"
        : ar
          ? "متوقف"
          : "Blocked";

  return (
    <section
      className="cc-preflight-card"
      aria-label={ar ? "فحص ما قبل الإقلاع" : "Pre-Flight Check"}
    >
      <div className="cc-row-between">
        <div className="cc-chip-row">
          <span className="cc-label">
            {ar ? "فاحص ما قبل الإقلاع (Pre-Flight)" : "Pre-Flight Flight Check"}
          </span>
          {report ? (
            <span
              className={`cc-pill ${
                report.overall === "ready"
                  ? "cc-pill-ok"
                  : report.overall === "warn"
                    ? "cc-pill-warn"
                    : "cc-pill-danger"
              }`}
            >
              {statusLabel(report.overall)}
            </span>
          ) : null}
        </div>
        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            disabled={busy !== null}
            onClick={() => void runCheck()}
          >
            {busy === "check"
              ? ar
                ? "جارٍ الفحص..."
                : "Checking..."
              : ar
                ? "فحص الآن"
                : "Run check"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-sm cc-btn-primary"
            disabled={busy !== null}
            onClick={() => void runHeal()}
          >
            {busy === "heal"
              ? ar
                ? "جارٍ الإصلاح..."
                : "Healing..."
              : ar
                ? "إصلاح ذاتي"
                : "Self-Heal"}
          </button>
        </div>
      </div>

      {report ? (
        <div className="cc-preflight-grid">
          <div className="cc-preflight-stat">
            <span className="cc-muted">{ar ? "مستودعات Git / غير Git" : "Git / Non-Git"}</span>
            <strong className="cc-ltr-num">
              {report.gitSummary.gitReadyCount} / {report.gitSummary.nonGitFastCount}
            </strong>
          </div>
          <div className="cc-preflight-stat">
            <span className="cc-muted">{ar ? "موجات DAG المتوقعة" : "DAG waves"}</span>
            <strong className="cc-ltr-num">
              {report.waveForecast.waveCount} ({report.waveForecast.queuedTaskCount})
            </strong>
          </div>
          <div className="cc-preflight-stat">
            <span className="cc-muted">{ar ? "تعارضات ownedPaths" : "Path conflicts"}</span>
            <strong className="cc-ltr-num">{report.waveForecast.conflicts.length}</strong>
          </div>
          <div className="cc-preflight-stat">
            <span className="cc-muted">{ar ? "DB / كاش الأدلة" : "DB / Cache"}</span>
            <strong className="cc-ltr-num">
              {report.storage.journalMode.toUpperCase()} · {report.storage.dbSizeMb}MB / {report.storage.cacheSizeMb}MB
            </strong>
          </div>
        </div>
      ) : (
        <p className="cc-item-notes">
          {ar
            ? "يفحص صحة المزوّدين والمستودعات وتعارضات المسارات المتوازية وحجم الكاش خلال أقل من ثانية."
            : "Checks providers, Git readiness, parallel ownedPaths conflicts, and DB/cache health in under 1s."}
        </p>
      )}

      {report && report.waveForecast.conflicts.length > 0 ? (
        <ul className="cc-preflight-warnings">
          {report.waveForecast.conflicts.map((c, idx) => (
            <li key={idx}>
              {ar
                ? `تعارض في ${c.projectName}: "${c.taskATitle}" و"${c.taskBTitle}" (${c.overlappingPaths.join(", ")})`
                : `Conflict in ${c.projectName}: "${c.taskATitle}" & "${c.taskBTitle}" (${c.overlappingPaths.join(", ")})`}
            </li>
          ))}
        </ul>
      ) : null}

      {report && report.warnings.length > 0 ? (
        <ul className="cc-preflight-warnings">
          {report.warnings.map((w, idx) => (
            <li key={idx}>{w}</li>
          ))}
        </ul>
      ) : null}

      {report && report.healedSummary && report.healedSummary.length > 0 ? (
        <p className="cc-item-notes">
          {ar ? "ما تم إصلاحه: " : "Healed: "}
          {report.healedSummary.join(" · ")}
        </p>
      ) : null}
    </section>
  );
}
