import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import { ModalPortal } from "./ModalPortal";
import { PreFlightCard } from "./PreFlightCard";
import type { BoardSnapshot, MorningHandoverProjectSummary } from "../shared/ui-model";
import { applySnapshot } from "./store";

export type OvernightHeaderControlProps = {
  snapshot: BoardSnapshot;
  selectedProjectId: string | null;
  locale: "ar" | "en";
  onOpenEscalation?: (taskId: string) => void;
};

function OvernightMoonOrbitIcon({ active }: { active: boolean }) {
  return (
    <svg
      className={active ? "cc-overnight-icon-svg cc-overnight-icon-active" : "cc-overnight-icon-svg"}
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      {active ? (
        <g className="cc-overnight-orbit">
          <circle
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeDasharray="16 12"
            strokeLinecap="round"
            opacity="0.7"
          />
        </g>
      ) : null}
      <path
        className="cc-overnight-moon"
        d="M19.2 14.3A7.5 7.5 0 0 1 9.7 4.8a7.5 7.5 0 1 0 9.5 9.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? "0.22" : "0"}
      />
      <circle className="cc-overnight-star cc-overnight-star-a" cx="18.2" cy="6.2" r="1.1" fill="currentColor" />
      <circle className="cc-overnight-star cc-overnight-star-b" cx="14.5" cy="4.2" r="0.75" fill="currentColor" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 3 5 6v5.6c0 4.6 3 8.5 7 9.4 4-.9 7-4.8 7-9.4V6l-7-3Z"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
      <path
        d="m9 12 2 2 4-4"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatHour(h: number): string {
  return `${String(Math.max(0, Math.min(23, Math.round(h)))).padStart(2, "0")}:00`;
}

function clampHour(raw: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(23, Math.round(num)));
}

/**
 * Animated header button + 2-step modal flow for Overnight Mode ("الوضع الليلي").
 * 1) Clicking the animated header button opens the compact configuration window.
 * 2) Clicking Start opens a confirmation pop-up summarizing selected options & theme switch.
 * 3) Confirming activates Overnight Mode and flips the entire Command Center theme.
 * Zero-zod, RTL/LTR compliant, Western numerals 0-9 only.
 */
export function OvernightHeaderControl({
  snapshot,
  selectedProjectId,
  locale,
  onOpenEscalation,
}: OvernightHeaderControlProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const mission = snapshot.overnightMission ?? null;
  const handover = snapshot.morningHandover ?? null;
  const push = snapshot.phonePushSettings;
  const isActive = Boolean(mission?.active);
  const selectedProject = selectedProjectId
    ? snapshot.projects.find((p) => p.projectId === selectedProjectId) ?? null
    : null;

  const [configOpen, setConfigOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<"all" | "selected">(selectedProjectId ? "selected" : "all");
  const [wakeHour, setWakeHour] = useState<number>(mission?.wakeUpHour ?? push?.quietEndHour ?? 7);
  const [quietEnabled, setQuietEnabled] = useState<boolean>(mission?.quietHoursEnabled ?? true);
  const [quietStart, setQuietStart] = useState<number>(mission?.quietStartHour ?? push?.quietStartHour ?? 23);
  const [quietEnd, setQuietEnd] = useState<number>(mission?.quietEndHour ?? push?.quietEndHour ?? 7);
  const [autoCompact, setAutoCompact] = useState<boolean>(mission?.autoCompactEnabled ?? true);
  const [confirmRollbackProjectId, setConfirmRollbackProjectId] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const openConfigModal = () => {
    setScope(selectedProjectId ? "selected" : "all");
    setWakeHour(mission?.wakeUpHour ?? push?.quietEndHour ?? 7);
    setQuietEnabled(mission?.quietHoursEnabled ?? true);
    setQuietStart(mission?.quietStartHour ?? push?.quietStartHour ?? 23);
    setQuietEnd(mission?.quietEndHour ?? push?.quietEndHour ?? 7);
    setAutoCompact(mission?.autoCompactEnabled ?? true);
    setConfirmOpen(false);
    setConfirmRollbackProjectId(null);
    setWarnings([]);
    setConfigOpen(true);
  };

  const closeConfigModal = () => {
    setConfigOpen(false);
    setConfirmOpen(false);
    setWarnings([]);
  };

  useEffect(() => {
    if (!configOpen && !confirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      if (confirmOpen) {
        setConfirmOpen(false);
      } else {
        setConfigOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [configOpen, confirmOpen, busy]);

  const handleConfirmActivate = async () => {
    setBusy(true);
    try {
      const res = await rpc.call("startOvernightMission", {
        ...(scope === "selected" && selectedProjectId ? { projectIds: [selectedProjectId] } : {}),
        wakeUpHour: wakeHour,
        quietHoursEnabled: quietEnabled,
        quietStartHour: quietStart,
        quietEndHour: quietEnd,
        enableAutoCompact: autoCompact,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      setWarnings(res.preflightWarnings ?? []);
      setConfirmOpen(false);
      setConfigOpen(false);
      toast.success(
        ar
          ? `تم تفعيل الوضع الليلي على ${res.mission.projectIds.length} مشروع — تغيّر مظهر لوحة القيادة`
          : `Overnight Mode active on ${res.mission.projectIds.length} project(s) — theme switched`,
      );
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      const res = await rpc.call("stopOvernightMission", { generateHandover: true });
      applySnapshot(res.snapshot, { source: "rpc" });
      setConfirmRollbackProjectId(null);
      setWarnings([]);
      toast.success(
        ar
          ? "تم إنهاء الوضع الليلي وتجهيز تقرير الصباح"
          : "Overnight Mode ended — Morning Handover ready",
      );
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshHandover = async () => {
    setBusy(true);
    try {
      const res = await rpc.call("getMorningHandover", { refresh: true });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(ar ? "تم تحديث تقرير الصباح" : "Morning report refreshed");
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (proj: MorningHandoverProjectSummary) => {
    setBusy(true);
    try {
      const res = await rpc.call("rollbackProjectToOvernightCheckpoint", {
        projectId: proj.projectId,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      setConfirmRollbackProjectId(null);
      if (res.ok) {
        toast.success(res.message);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(String(err).slice(0, 120));
    } finally {
      setBusy(false);
    }
  };

  const checkpointsCount = mission?.checkpoints?.filter((c) => Boolean(c.checkpointSha)).length ?? 0;
  const scopeLabel =
    scope === "selected" && selectedProject
      ? ar
        ? `المشروع الحالي: ${selectedProject.name}`
        : `Current project: ${selectedProject.name}`
      : ar
        ? "جميع المشاريع النشطة"
        : "All active projects";

  const renderHandoverSection = (defaultOpen: boolean) => {
    if (!handover) return null;
    return (
      <details className="cc-overnight-handover" open={defaultOpen}>
        <summary className="cc-overnight-summary cc-ltr-num">
          {ar
            ? `تقرير الصباح التنفيذي — أُنجزت ${handover.totalCompletedOvernight} مهمة · دُمج ${handover.totalMergedOvernight} فرع`
            : `Morning Handover — ${handover.totalCompletedOvernight} completed · ${handover.totalMergedOvernight} merged`}
        </summary>
        <div className="cc-overnight-proj-list">
          {handover.projects.map((proj) => {
            const confirming = confirmRollbackProjectId === proj.projectId;
            const issuesCount = proj.quarantinedTasks.length + proj.humanWalls.length;
            return (
              <div key={proj.projectId} className="cc-overnight-proj-row">
                <div className="cc-overnight-proj-head">
                  <div className="cc-overnight-copy">
                    <strong className="cc-item-title">{proj.projectName}</strong>
                    <div className="cc-overnight-meta cc-ltr-num">
                      <span>
                        {ar
                          ? `المنجز ليلاً: ${proj.completedOvernight} (${proj.totalDone}/${proj.totalTasks} · ${proj.verifiedPct}%)`
                          : `Overnight: ${proj.completedOvernight} (${proj.totalDone}/${proj.totalTasks} · ${proj.verifiedPct}%)`}
                      </span>
                      <span>
                        {ar ? `دمج: ${proj.mergedBranches}` : `Merged: ${proj.mergedBranches}`}
                      </span>
                      {proj.verificationPassed !== null ? (
                        <span className={proj.verificationPassed ? "cc-cap-ok" : "cc-text-danger"}>
                          {proj.verificationPassed
                            ? ar
                              ? "التحقق: ناجح"
                              : "Verify: PASS"
                            : ar
                              ? "التحقق: فاشل"
                              : "Verify: FAIL"}
                        </span>
                      ) : null}
                      <span>
                        {ar
                          ? `رموز اليوم: ${proj.tokensToday.toLocaleString("en-US")}`
                          : `Tokens: ${proj.tokensToday.toLocaleString("en-US")}`}
                      </span>
                    </div>
                  </div>

                  {proj.canRollback ? (
                    confirming ? (
                      <div className="cc-overnight-actions">
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-btn-danger cc-overnight-btn"
                          disabled={busy}
                          onClick={() => void handleRollback(proj)}
                        >
                          {ar ? "تأكيد التراجع الآمن" : "Confirm rollback"}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm cc-overnight-btn"
                          disabled={busy}
                          onClick={() => setConfirmRollbackProjectId(null)}
                        >
                          {ar ? "إلغاء" : "Cancel"}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="cc-btn cc-btn-sm cc-overnight-btn"
                        disabled={busy}
                        onClick={() => setConfirmRollbackProjectId(proj.projectId)}
                      >
                        {ar
                          ? `التراجع لنقطة ما قبل النوم (${proj.checkpointSha?.slice(0, 7) ?? ""})`
                          : `Rollback (${proj.checkpointSha?.slice(0, 7) ?? ""})`}
                      </button>
                    )
                  ) : null}
                </div>

                {issuesCount > 0 ? (
                  <div className="cc-overnight-issues">
                    {[...proj.quarantinedTasks, ...proj.humanWalls].map((issue) => (
                      <div key={issue.taskId} className="cc-overnight-issue-line">
                        <span className="cc-overnight-issue-title">{issue.title}</span>
                        {issue.hasSolutions ? (
                          <span className="cc-meta-chip cc-cap-ok cc-ltr-num">
                            {ar ? "3 حلول جاهزة" : "3 solutions ready"}
                          </span>
                        ) : null}
                        {onOpenEscalation ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-sm"
                            onClick={() => {
                              setConfigOpen(false);
                              onOpenEscalation(issue.taskId);
                            }}
                          >
                            {ar ? "مراجعة" : "Open"}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </details>
    );
  };

  return (
    <>
      <button
        type="button"
        className={`cc-btn cc-btn-overnight${isActive ? " cc-btn-overnight-active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={configOpen || confirmOpen}
        aria-pressed={isActive}
        aria-label={
          isActive
            ? ar
              ? "إدارة الوضع الليلي النشط"
              : "Manage active Overnight Mode"
            : ar
              ? "إعدادات الوضع الليلي"
              : "Configure Overnight Mode"
        }
        onClick={openConfigModal}
      >
        <OvernightMoonOrbitIcon active={isActive} />
        <span className="cc-overnight-btn-label">
          {isActive
            ? ar
              ? "الوضع الليلي نشط"
              : "Overnight Active"
            : ar
              ? "الوضع الليلي"
              : "Overnight"}
        </span>
        {!isActive && handover && handover.totalCompletedOvernight > 0 ? (
          <span className="cc-overnight-chip cc-ltr-num">
            +{handover.totalCompletedOvernight}
          </span>
        ) : null}
      </button>

      <ModalPortal
        open={configOpen && !confirmOpen}
        onClose={closeConfigModal}
        closeDisabled={busy}
      >
        <div
          className="cc-modal-backdrop cc-overnight-backdrop"
          onClick={() => {
            if (!busy) closeConfigModal();
          }}
        >
          <div
            className="cc-modal-dialog cc-overnight-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cc-overnight-modal-title"
            dir={ar ? "rtl" : "ltr"}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cc-overnight-modal-head">
              <div className="cc-overnight-head">
                <span className={`cc-overnight-icon${isActive ? " cc-overnight-icon-box-active" : ""}`}>
                  <OvernightMoonOrbitIcon active={isActive} />
                </span>
                <div className="cc-overnight-copy">
                  <h2 id="cc-overnight-modal-title" className="cc-overnight-title">
                    {isActive
                      ? ar
                        ? "الوضع الليلي نشط"
                        : "Overnight Mode Active"
                      : ar
                        ? "إعدادات الوضع الليلي"
                        : "Overnight Mode Settings"}
                  </h2>
                  <p className="cc-item-notes">
                    {isActive
                      ? ar
                        ? "مظهر لوحة القيادة الليلي مفعّل مع حماية نقاط أمان Git وتقرير الصباح."
                        : "Overnight theme is active with Git safety checkpoints and Morning Handover."
                      : ar
                        ? "اضبط نطاق العمل وساعة التقرير وساعات الهدوء قبل بدء التشغيل الليلي."
                        : "Choose scope, report hour, and quiet hours before starting Overnight Mode."}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="cc-btn cc-overnight-close-btn"
                aria-label={ar ? "إغلاق" : "Close"}
                disabled={busy}
                onClick={() => setConfigOpen(false)}
              >
                ×
              </button>
            </div>

            {isActive && mission ? (
              <div className="cc-overnight-meta cc-overnight-metrics">
                <span className="cc-meta-chip cc-ltr-num">
                  <ShieldIcon />
                  {ar
                    ? `نقاط الأمان: ${checkpointsCount}/${mission.checkpoints.length}`
                    : `Checkpoints: ${checkpointsCount}/${mission.checkpoints.length}`}
                </span>
                <span className="cc-meta-chip cc-ltr-num">
                  {ar ? `منع النوم: ${mission.keepAwakeStatus}` : `Keep-awake: ${mission.keepAwakeStatus}`}
                </span>
                <span className="cc-meta-chip cc-ltr-num">
                  {mission.quietHoursEnabled
                    ? ar
                      ? `هدوء: ${formatHour(mission.quietStartHour)}–${formatHour(mission.quietEndHour)}`
                      : `Quiet: ${formatHour(mission.quietStartHour)}–${formatHour(mission.quietEndHour)}`
                    : ar
                      ? "ساعات الهدوء متوقفة"
                      : "Quiet hours off"}
                </span>
                <span className="cc-meta-chip cc-ltr-num">
                  {ar
                    ? `تحويلات المزوّد: ${mission.providerFailovers}`
                    : `Failovers: ${mission.providerFailovers}`}
                </span>
                <span className="cc-meta-chip cc-ltr-num">
                  {ar
                    ? `تقسيم تلقائي: ${mission.autoDecomposedTasks}`
                    : `Auto-split: ${mission.autoDecomposedTasks}`}
                </span>
              </div>
            ) : (
              <div className="cc-overnight-config-grid">
                <div className="cc-overnight-field">
                  <span className="cc-label">{ar ? "نطاق التشغيل" : "Scope"}</span>
                  <div className="cc-overnight-scope-group" role="group" aria-label={ar ? "نطاق الوضع الليلي" : "Overnight scope"}>
                    <button
                      type="button"
                      className="cc-btn cc-overnight-pill"
                      aria-pressed={scope === "all"}
                      onClick={() => setScope("all")}
                    >
                      {ar ? "جميع المشاريع النشطة" : "All active projects"}
                    </button>
                    {selectedProject ? (
                      <button
                        type="button"
                        className="cc-btn cc-overnight-pill"
                        aria-pressed={scope === "selected"}
                        onClick={() => setScope("selected")}
                      >
                        {ar ? `المشروع الحالي: ${selectedProject.name}` : `Current: ${selectedProject.name}`}
                      </button>
                    ) : null}
                  </div>
                </div>

                <label className="cc-overnight-field">
                  <span className="cc-label">
                    {ar ? "ساعة تقرير الصباح (0-23)" : "Morning report hour (0-23)"}
                  </span>
                  <div className="cc-overnight-inline-row">
                    <input
                      type="number"
                      min={0}
                      max={23}
                      className="cc-input cc-overnight-num"
                      value={wakeHour}
                      onChange={(e) => setWakeHour(clampHour(e.target.value))}
                    />
                    <span className="cc-meta-chip cc-ltr-num">{formatHour(wakeHour)}</span>
                  </div>
                </label>

                <div className="cc-overnight-field">
                  <label className="cc-overnight-toggle">
                    <input
                      type="checkbox"
                      checked={quietEnabled}
                      onChange={(e) => setQuietEnabled(e.target.checked)}
                    />
                    <span>
                      {ar ? "كتم إشعارات الهاتف ليلاً (ساعات الهدوء)" : "Mute phone alerts overnight (quiet hours)"}
                    </span>
                  </label>
                  {quietEnabled ? (
                    <div className="cc-overnight-controls">
                      <label className="cc-field-inline">
                        <span className="cc-muted">{ar ? "من" : "From"}</span>
                        <input
                          type="number"
                          min={0}
                          max={23}
                          className="cc-input cc-overnight-num"
                          value={quietStart}
                          onChange={(e) => setQuietStart(clampHour(e.target.value))}
                        />
                        <span className="cc-meta-chip cc-ltr-num">{formatHour(quietStart)}</span>
                      </label>
                      <label className="cc-field-inline">
                        <span className="cc-muted">{ar ? "إلى" : "To"}</span>
                        <input
                          type="number"
                          min={0}
                          max={23}
                          className="cc-input cc-overnight-num"
                          value={quietEnd}
                          onChange={(e) => setQuietEnd(clampHour(e.target.value))}
                        />
                        <span className="cc-meta-chip cc-ltr-num">{formatHour(quietEnd)}</span>
                      </label>
                    </div>
                  ) : null}
                  {quietEnabled && quietStart === quietEnd ? (
                    <p className="cc-item-notes" role="status">
                      {ar
                        ? "ملاحظة: عند تساوي وقت البداية والنهاية تتعطّل ساعات الهدوء تلقائياً."
                        : "Note: Equal start and end hours disable quiet hours automatically."}
                    </p>
                  ) : null}
                </div>

                <label className="cc-overnight-toggle">
                  <input
                    type="checkbox"
                    checked={autoCompact}
                    onChange={(e) => setAutoCompact(e.target.checked)}
                  />
                  <span>
                    {ar
                      ? "ضغط سياق المحادثات تلقائياً لتجنب امتلاء الذاكرة"
                      : "Auto-compact thread context overnight"}
                  </span>
                </label>
              </div>
            )}

            {warnings.length > 0 ? (
              <ul className="cc-overnight-warnings">
                {warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            ) : null}

            <PreFlightCard
              projectId={scope === "selected" ? selectedProjectId : null}
              locale={locale}
            />

            {renderHandoverSection(isActive || Boolean(handover))}

            <div className="cc-overnight-modal-footer">
              {isActive ? (
                <>
                  <button
                    type="button"
                    className="cc-btn cc-overnight-btn"
                    disabled={busy}
                    onClick={() => void handleRefreshHandover()}
                  >
                    {ar ? "تحديث تقرير الصباح" : "Refresh report"}
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-btn-danger cc-overnight-btn"
                    disabled={busy}
                    onClick={() => void handleStop()}
                  >
                    {ar ? "إنهاء الوضع الليلي" : "End Overnight Mode"}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="cc-btn cc-btn-primary cc-overnight-btn"
                  disabled={busy}
                  onClick={() => setConfirmOpen(true)}
                >
                  {ar ? "بدء الوضع الليلي" : "Start Overnight Mode"}
                </button>
              )}
              <button
                type="button"
                className="cc-btn cc-overnight-btn"
                disabled={busy}
                onClick={closeConfigModal}
              >
                {ar ? "إغلاق" : "Close"}
              </button>
            </div>
          </div>
        </div>
      </ModalPortal>

      <ModalPortal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        closeDisabled={busy}
      >
        <div
          className="cc-modal-backdrop cc-overnight-backdrop"
          onClick={() => {
            if (!busy) setConfirmOpen(false);
          }}
        >
          <div
            className="cc-modal-dialog cc-overnight-confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="cc-overnight-confirm-title"
            dir={ar ? "rtl" : "ltr"}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cc-overnight-head">
              <span className="cc-overnight-icon cc-overnight-icon-box-active">
                <OvernightMoonOrbitIcon active />
              </span>
              <div className="cc-overnight-copy">
                <h2 id="cc-overnight-confirm-title" className="cc-overnight-title">
                  {ar ? "تأكيد تفعيل الوضع الليلي" : "Confirm Overnight Mode Activation"}
                </h2>
                <p className="cc-item-notes">
                  {ar
                    ? "راجع الإعدادات قبل بدء التشغيل الليلي التلقائي."
                    : "Review these settings before activating autonomous overnight runs."}
                </p>
              </div>
            </div>

            <div className="cc-overnight-confirm-summary">
              <div className="cc-overnight-confirm-row">
                <span className="cc-muted">{ar ? "النطاق" : "Scope"}</span>
                <strong>{scopeLabel}</strong>
              </div>
              <div className="cc-overnight-confirm-row">
                <span className="cc-muted">{ar ? "تقرير الصباح" : "Morning report"}</span>
                <strong className="cc-ltr-num">{formatHour(wakeHour)}</strong>
              </div>
              <div className="cc-overnight-confirm-row">
                <span className="cc-muted">{ar ? "ساعات الهدوء" : "Quiet hours"}</span>
                <strong className="cc-ltr-num">
                  {quietEnabled
                    ? `${formatHour(quietStart)}–${formatHour(quietEnd)}`
                    : ar
                      ? "متوقفة"
                      : "Off"}
                </strong>
              </div>
              <div className="cc-overnight-confirm-row">
                <span className="cc-muted">{ar ? "ضغط السياق التلقائي" : "Auto-compact"}</span>
                <strong>
                  {autoCompact ? (ar ? "مفعّل" : "On") : ar ? "متوقف" : "Off"}
                </strong>
              </div>
            </div>

            <ul className="cc-overnight-confirm-list">
              <li>
                {ar
                  ? "إنشاء نقاط أمان Git (pre_overnight) قبل بدء أي تعديل."
                  : "Creates Git safety checkpoints (pre_overnight) before edits."}
              </li>
              <li>
                {ar
                  ? "تشغيل دورة التحقق والدمج الآمن والتراجع التلقائي طوال الليل."
                  : "Runs autonomous verification, safe merge queue, and rollback recovery."}
              </li>
              <li>
                {ar
                  ? "تغيير مظهر مركز القيادة بالكامل إلى الوضع الليلي حتى إنهائه."
                  : "Switches the entire Command Center theme to Midnight Observatory until ended."}
              </li>
            </ul>

            <div className="cc-overnight-modal-footer">
              <button
                type="button"
                className="cc-btn cc-btn-primary cc-overnight-btn"
                disabled={busy}
                onClick={() => void handleConfirmActivate()}
              >
                {busy
                  ? ar
                    ? "جارٍ التفعيل..."
                    : "Activating..."
                  : ar
                    ? "تأكيد وتفعيل الوضع الليلي"
                    : "Confirm & Activate"}
              </button>
              <button
                type="button"
                className="cc-btn cc-overnight-btn"
                disabled={busy}
                onClick={() => setConfirmOpen(false)}
              >
                {ar ? "رجوع" : "Back"}
              </button>
            </div>
          </div>
        </div>
      </ModalPortal>
    </>
  );
}

/** Backwards-compatible alias kept for callers/tests referencing the previous name. */
export const OvernightBanner = OvernightHeaderControl;
