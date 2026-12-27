import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  DEFAULT_SMART_HARNESS_POLICY,
  formatPrioritySlotLabel,
  prioritySlotProviderId,
  resolveDisplayPriorityOrder,
  type ProviderHealthEntry,
  type ProviderPacingRegime,
  type SmartHarnessPolicy,
  type SmartHarnessStats,
  type UnifiedModelControllerState,
} from "../shared/ui-model";
import { SmartHarnessKpiStrip } from "./SmartHarnessRadarPill";
import { applySnapshot } from "./store";

type SmartHarnessPanelProps = {
  policy?: SmartHarnessPolicy;
  stats?: SmartHarnessStats;
  providerHealth: readonly ProviderHealthEntry[];
  unifiedModelController?: UnifiedModelControllerState;
  updatedAt?: number | null;
  locale: "ar" | "en";
};

const MULTI_ACCT_SET = new Set([
  "codex",
  "claude-code",
  "acp-antigravity",
  "acp-cursor",
]);

function regimeMeta(
  regime: ProviderPacingRegime | undefined,
  ar: boolean,
): { label: string; cls: string } {
  if (regime === "redeem_surplus") {
    return {
      label: ar ? "استثمار فائض" : "Redeem surplus",
      cls: "cc-harness-regime-redeem",
    };
  }
  if (regime === "conserve") {
    return {
      label: ar ? "توفير ذكي" : "Conserve",
      cls: "cc-harness-regime-conserve",
    };
  }
  if (regime === "blocked") {
    return {
      label: ar ? "تهدئة مؤقتة" : "Cooldown",
      cls: "cc-harness-regime-blocked",
    };
  }
  if (regime === "balanced") {
    return {
      label: ar ? "متوازن" : "Balanced",
      cls: "cc-harness-regime-balanced",
    };
  }
  return {
    label: ar ? "غير معروف" : "Unknown",
    cls: "cc-harness-regime-unknown",
  };
}

function formatResetCountdown(
  hoursLeft: number | null | undefined,
  daysLeft: number | null | undefined,
  ar: boolean,
): string {
  if (hoursLeft === null || hoursLeft === undefined || hoursLeft <= 0) {
    return ar ? "بلا نافذة محددة" : "No reset window";
  }
  if (hoursLeft >= 48 && daysLeft !== null && daysLeft !== undefined) {
    const d = Math.max(1, Math.round(daysLeft));
    return ar ? `يتجدد خلال ${d} أيام` : `Resets in ${d}d`;
  }
  const h = Math.max(1, Math.round(hoursLeft));
  return ar ? `يتجدد خلال ${h} ساعة` : `Resets in ${h}h`;
}

function formatCreditsCompact(remaining: number, limit: number): string {
  const fmt = (n: number) =>
    n >= 1000 ? `${Math.round(n / 100) / 10}K` : String(Math.round(n));
  return `${fmt(remaining)} / ${fmt(limit)}`;
}

/**
 * Smart AI Harness, Unified Model Controller & Token Saver panel inside Settings.
 * - Shows ONLY activated Cloudroom agents in exact user/Cloudroom order
 * - User-editable priority ladder (drag-and-drop + accessible 48px Up/Down buttons + reset)
 * - Dedicated dual Cloudroom Credits toggles (Cloud Agents vs Uncensored Agents)
 * - Live Unified Model Controller status + sync toggle for Cloudroom `+ New Thread`
 */
export function SmartHarnessPanel({
  policy,
  stats,
  providerHealth,
  unifiedModelController,
  updatedAt,
  locale,
}: SmartHarnessPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const effectivePolicy = policy ?? DEFAULT_SMART_HARNESS_POLICY;
  const [refreshing, setRefreshing] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [hoursDraft, setHoursDraft] = useState<string>(() =>
    String(effectivePolicy.redeemHoursThreshold),
  );
  const [pctDraft, setPctDraft] = useState<string>(() =>
    String(effectivePolicy.redeemMinRemainingPct),
  );

  useEffect(() => {
    setHoursDraft(String(effectivePolicy.redeemHoursThreshold));
  }, [effectivePolicy.redeemHoursThreshold]);

  useEffect(() => {
    setPctDraft(String(effectivePolicy.redeemMinRemainingPct));
  }, [effectivePolicy.redeemMinRemainingPct]);

  const updatePolicy = async (patch: Partial<SmartHarnessPolicy>, key: string) => {
    setSavingKey(key);
    try {
      const res = await rpc.call("updateSmartHarnessPolicy", { policy: patch });
      applySnapshot(res.snapshot, { source: "rpc" });
    } catch {
      toast.error(
        ar ? "تعذّر حفظ إعدادات المُنسّق الذكي" : "Could not save Smart Harness setting",
      );
    } finally {
      setSavingKey(null);
    }
  };

  const commitHoursDraft = (raw: string) => {
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 4 && v <= 168) {
      void updatePolicy({ redeemHoursThreshold: Math.round(v) }, "redeemHours");
    } else {
      setHoursDraft(String(effectivePolicy.redeemHoursThreshold));
    }
  };

  const commitPctDraft = (raw: string) => {
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 10 && v <= 90) {
      void updatePolicy({ redeemMinRemainingPct: Math.round(v) }, "redeemPct");
    } else {
      setPctDraft(String(effectivePolicy.redeemMinRemainingPct));
    }
  };

  const prioritySlots = useMemo(
    () =>
      resolveDisplayPriorityOrder(
        effectivePolicy,
        unifiedModelController,
        providerHealth,
      ),
    [effectivePolicy, unifiedModelController, providerHealth],
  );

  const cloudroomSynced = Boolean(unifiedModelController?.cloudroomConfigSynced);
  const activeIdList = unifiedModelController?.activeCloudroomProviderIds ?? [];
  const visibleProviders = useMemo(() => {
    const activeSet = new Set(activeIdList);
    const filtered = providerHealth.filter((p) => {
      if (p.ready === false) return false;
      if (cloudroomSynced) {
        if (activeSet.size > 0) return activeSet.has(p.providerId);
        return p.enabledInCloudroom !== false;
      }
      return p.enabledInCloudroom !== false;
    });
    const priorityRank = new Map<string, number>();
    prioritySlots.forEach((slotId, idx) => {
      const pid = prioritySlotProviderId(slotId);
      if (!priorityRank.has(pid)) priorityRank.set(pid, idx);
    });
    const activeIdx = new Map<string, number>();
    activeIdList.forEach((pid, idx) => activeIdx.set(pid, idx));
    return [...filtered].sort((a, b) => {
      const pa = priorityRank.has(a.providerId) ? priorityRank.get(a.providerId)! : 500;
      const pb = priorityRank.has(b.providerId) ? priorityRank.get(b.providerId)! : 500;
      if (pa !== pb) return pa - pb;
      const ca = activeIdx.has(a.providerId) ? activeIdx.get(a.providerId)! : (a.pickerOrder ?? 999);
      const cb = activeIdx.has(b.providerId) ? activeIdx.get(b.providerId)! : (b.pickerOrder ?? 999);
      if (ca !== cb) return ca - cb;
      return a.providerId.localeCompare(b.providerId);
    });
  }, [providerHealth, cloudroomSynced, activeIdList, prioritySlots]);

  const cloudCreditsEntry = useMemo(
    () =>
      providerHealth.find(
        (p) =>
          (p.providerId === "uncensored" || p.providerId === "cloudroom-agent") &&
          p.creditsRemaining !== null &&
          p.creditsRemaining !== undefined &&
          Boolean(p.creditsLimit),
      ) ?? null,
    [providerHealth],
  );
  const cloudAgentHiddenInCloudroom = useMemo(() => {
    if (!cloudroomSynced) return false;
    const h = providerHealth.find((p) => p.providerId === "cloudroom-agent");
    return h ? h.enabledInCloudroom === false : (unifiedModelController?.hiddenCloudroomProviderIds ?? []).includes("cloudroom-agent");
  }, [cloudroomSynced, providerHealth, unifiedModelController]);

  const movePriorityItem = (fromIdx: number, toIdx: number) => {
    if (
      fromIdx === toIdx ||
      fromIdx < 0 ||
      toIdx < 0 ||
      fromIdx >= prioritySlots.length ||
      toIdx >= prioritySlots.length
    ) {
      return;
    }
    const next = [...prioritySlots];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved!);
    void updatePolicy({ priorityOrder: next }, "priorityOrder");
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await rpc.call("refreshProviderTelemetry", { force: true });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar ? "تم تحديث أرصدة المزوّدين والحسابات" : "Refreshed provider quotas and accounts",
      );
    } catch {
      toast.error(
        ar ? "تعذّر تحديث الأرصدة الآن" : "Could not refresh provider quotas right now",
      );
    } finally {
      setRefreshing(false);
    }
  };

  const handleSwitchAccount = async (providerId: string, accountId: string) => {
    const key = `${providerId}:${accountId}`;
    setSwitchingKey(key);
    try {
      const res = await rpc.call("switchProviderAccount", {
        providerId: providerId as "codex" | "claude-code" | "acp-antigravity" | "acp-cursor",
        accountId,
      });
      applySnapshot(res.snapshot, { source: "rpc" });
      toast.success(
        ar ? "تم تبديل الحساب النشط بنجاح" : "Switched active provider account",
      );
    } catch {
      toast.error(ar ? "تعذّر تبديل الحساب" : "Could not switch account");
    } finally {
      setSwitchingKey(null);
    }
  };

  const updatedLabel = updatedAt
    ? new Date(updatedAt).toLocaleTimeString(ar ? "ar-u-nu-latn" : "en-US", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : null;

  const effectiveCtrlLabel = unifiedModelController?.effectiveSlotId
    ? formatPrioritySlotLabel(unifiedModelController.effectiveSlotId, providerHealth, ar)
    : unifiedModelController?.effectiveProviderId ?? (ar ? "تلقائي" : "Auto");
  const isCustomPriority = effectivePolicy.priorityOrder.length > 0;

  return (
    <section
      className="cc-section-block cc-harness-card"
      aria-label={ar ? "المُنسّق الذكي وتوفير التوكنات" : "Smart AI Harness & Token Saver"}
    >
      <div className="cc-harness-head">
        <div className="cc-harness-title-wrap">
          <div className="cc-chip-row">
            <h2 className="cc-section-title">
              {ar ? "المُنسّق الذكي وتوفير التوكنات" : "Smart AI Harness & Token Saver"}
            </h2>
            <span
              className={`cc-meta-chip ${effectivePolicy.enabled ? "cc-harness-regime-balanced" : ""}`}
            >
              {effectivePolicy.enabled
                ? ar
                  ? "مفعّل تلقائيًا"
                  : "Active"
                : ar
                  ? "متوقف"
                  : "Paused"}
            </span>
          </div>
          <p className="cc-item-notes">
            {ar
              ? "يوازن النماذج والجهد حسب الرصيد والأيام المتبقية للتجديد، ويوحّد اختيار المزوّد بين Cloudroom وCommand Center."
              : "Balances models and effort by quota and reset window, keeping Cloudroom and Command Center synchronized."}
          </p>
        </div>

        <div className="cc-row-actions">
          <button
            type="button"
            className="cc-btn cc-harness-touch-btn"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            {refreshing
              ? ar
                ? "جارٍ التحديث..."
                : "Refreshing..."
              : ar
                ? "تحديث الأرصدة"
                : "Refresh quotas"}
          </button>
          <button
            type="button"
            role="switch"
            className={`cc-btn cc-harness-touch-btn${effectivePolicy.enabled ? " cc-btn-primary" : ""}`}
            aria-checked={effectivePolicy.enabled}
            aria-label={ar ? "تفعيل المُنسّق الذكي" : "Enable Smart AI Harness"}
            disabled={savingKey === "enabled"}
            onClick={() => void updatePolicy({ enabled: !effectivePolicy.enabled }, "enabled")}
          >
            {effectivePolicy.enabled ? (ar ? "مفعّل" : "On") : ar ? "معطّل" : "Off"}
          </button>
        </div>
      </div>

      <SmartHarnessKpiStrip
        stats={stats}
        providerHealth={providerHealth}
        unifiedModelController={unifiedModelController}
        locale={locale}
      />

      {/* Unified Model Controller Live Status & + New Thread Sync */}
      <div
        className="cc-harness-controller-bar"
        aria-label={ar ? "وحدة التحكم الموحّدة في النماذج" : "Unified Model Controller"}
      >
        <div className="cc-harness-toggle-copy">
          <div className="cc-chip-row">
            <strong className="cc-cell-strong">
              {ar ? "النموذج النشط الموحّد:" : "Active unified provider:"}{" "}
              <span>{effectiveCtrlLabel}</span>
            </strong>
            {unifiedModelController?.effectiveModel ? (
              <span className="cc-meta-chip cc-ltr-num">
                {unifiedModelController.effectiveModel}
              </span>
            ) : null}
            <span
              className={`cc-harness-regime-pill ${
                unifiedModelController?.fallbackActive
                  ? "cc-harness-regime-conserve"
                  : "cc-harness-regime-balanced"
              }`}
            >
              {unifiedModelController?.fallbackActive
                ? ar
                  ? "بديل تلقائي نشط"
                  : "Auto fallback active"
                : ar
                  ? "الأساسي النشط"
                  : "Primary active"}
            </span>
          </div>
          <span className="cc-item-notes">
            {unifiedModelController?.fallbackActive && unifiedModelController.fallbackReason
              ? unifiedModelController.fallbackReason
              : ar
                ? "يعرف المدير العام النماذج المتاحة لحظيًا ويدير نماذج الوكلاء النشطين عند انقطاع الرصيد أثناء العمل."
                : "GM tracks live availability and switches active agents mid-work if a provider drops out."}
          </span>
        </div>
        <button
          type="button"
          role="switch"
          className={`cc-btn cc-harness-touch-btn${effectivePolicy.syncCloudroomDefaultProvider ? " cc-btn-primary" : ""}`}
          aria-checked={effectivePolicy.syncCloudroomDefaultProvider}
          aria-label={
            ar
              ? "مزامنة المزوّد الموحّد للمحادثات الجديدة في Cloudroom"
              : "Sync unified default provider for Cloudroom new threads"
          }
          disabled={savingKey === "syncCloudroomDefaultProvider"}
          onClick={() =>
            void updatePolicy(
              {
                syncCloudroomDefaultProvider:
                  !effectivePolicy.syncCloudroomDefaultProvider,
              },
              "syncCloudroomDefaultProvider",
            )
          }
        >
          {effectivePolicy.syncCloudroomDefaultProvider
            ? ar
              ? "مزامنة المحادثات الجديدة: مفعّلة"
              : "New thread sync: On"
            : ar
              ? "مزامنة المحادثات الجديدة: معطّلة"
              : "New thread sync: Off"}
        </button>
      </div>

      {/* User-Editable Priority Order */}
      <div
        className="cc-harness-priority-strip"
        aria-label={ar ? "ترتيب الأولوية القابل للتخصيص" : "Editable priority order"}
      >
        <div className="cc-harness-prov-top">
          <div className="cc-harness-toggle-copy">
            <strong className="cc-cell-strong">
              {ar ? "ترتيب الأولوية الافتراضي للجميع" : "Default global priority order"}
            </strong>
            <span className="cc-item-notes">
              {ar
                ? "اسحب لإعادة الترتيب أو استخدم أزرار الصعود والنزول. يفحص النظام المزوّدين المتوقفين كل 5 دقائق ويعيد النموذج الأساسي تلقائيًا عند عودة الرصيد."
                : "Drag rows or use Move Up / Down. Exhausted providers are rechecked every 5 min and restored automatically when credit returns."}
            </span>
          </div>
          {isCustomPriority ? (
            <button
              type="button"
              className="cc-btn cc-harness-touch-btn"
              disabled={savingKey === "priorityOrder"}
              onClick={() => void updatePolicy({ priorityOrder: [] }, "priorityOrder")}
            >
              {ar ? "مزامنة ترتيب Cloudroom" : "Reset to Cloudroom order"}
            </button>
          ) : null}
        </div>

        <ul className="cc-harness-priority-list">
          {prioritySlots.map((slotId, idx) => {
            const pid = prioritySlotProviderId(slotId);
            const h = providerHealth.find((p) => p.providerId === pid);
            const isOver = dragOverIndex === idx && dragIndex !== null && dragIndex !== idx;
            const slotLabel = formatPrioritySlotLabel(slotId, providerHealth, ar);
            const remPct =
              h?.remainingPct !== null && h?.remainingPct !== undefined
                ? `${Math.round(h.remainingPct)}%`
                : null;
            return (
              <li
                key={slotId}
                className={`cc-harness-priority-row${isOver ? " cc-harness-priority-row-over" : ""}`}
                draggable
                onDragStart={() => setDragIndex(idx)}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverIndex !== idx) setDragOverIndex(idx);
                }}
                onDragLeave={() => {
                  if (dragOverIndex === idx) setDragOverIndex(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragIndex !== null && dragIndex !== idx) {
                    movePriorityItem(dragIndex, idx);
                  }
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
                onDragEnd={() => {
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
              >
                <div className="cc-chip-row">
                  <span className="cc-harness-rank-badge cc-ltr-num">{idx + 1}</span>
                  <strong className="cc-item-title">{slotLabel}</strong>
                  {remPct ? (
                    <span className="cc-meta-chip cc-ltr-num">
                      {ar ? `متبقٍ ${remPct}` : `${remPct} left`}
                    </span>
                  ) : null}
                  {h?.status === "blocked" ? (
                    <span className="cc-harness-regime-pill cc-harness-regime-blocked">
                      {ar ? "تهدئة مؤقتة" : "Cooldown"}
                    </span>
                  ) : null}
                </div>
                <div className="cc-harness-reorder-actions">
                  <button
                    type="button"
                    className="cc-btn cc-harness-reorder-btn"
                    disabled={idx === 0 || savingKey === "priorityOrder"}
                    aria-label={ar ? `رفع أولوية ${slotLabel}` : `Move ${slotLabel} up`}
                    onClick={() => movePriorityItem(idx, idx - 1)}
                  >
                    ▲
                  </button>
                  <button
                    type="button"
                    className="cc-btn cc-harness-reorder-btn"
                    disabled={
                      idx === prioritySlots.length - 1 || savingKey === "priorityOrder"
                    }
                    aria-label={ar ? `خفض أولوية ${slotLabel}` : `Move ${slotLabel} down`}
                    onClick={() => movePriorityItem(idx, idx + 1)}
                  >
                    ▼
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Dedicated Dual Cloudroom Credits Controls */}
      <div
        className="cc-harness-credits-box"
        aria-label={ar ? "رصيد Cloudroom" : "Cloudroom Credits"}
      >
        <div className="cc-harness-prov-top">
          <div className="cc-harness-toggle-copy">
            <strong className="cc-cell-strong">
              {ar ? "رصيد Cloudroom" : "Cloudroom Credits"}
            </strong>
            <span className="cc-item-notes">
              {ar
                ? "تحكّم منفصل في استخدام رصيد Cloudroom للوكلاء السحابيين وللوكلاء غير الخاضعين للرقابة."
                : "Separate toggles for spending Cloudroom Credits on Cloud agents and Uncensored agents."}
            </span>
          </div>
          {cloudCreditsEntry?.creditsRemaining !== null &&
          cloudCreditsEntry?.creditsRemaining !== undefined &&
          cloudCreditsEntry?.creditsLimit ? (
            <span className="cc-meta-chip cc-ltr-num">
              {formatCreditsCompact(
                cloudCreditsEntry.creditsRemaining,
                cloudCreditsEntry.creditsLimit,
              )}
            </span>
          ) : null}
        </div>

        <div className="cc-harness-credits-grid">
          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar ? "الوكلاء السحابيون (Cloud Agents)" : "Cloud agents (standard tasks)"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "يسمح باستخدام رصيد Cloudroom احتياطيًا للمهام العادية بعد نفاد المزوّدين المفعّلين."
                  : "Allows Cloudroom Credits as a last-resort fallback for standard tasks."}
              </span>
              {effectivePolicy.allowCloudCreditsForStandardTasks &&
              cloudAgentHiddenInCloudroom ? (
                <span className="cc-item-notes">
                  {ar
                    ? "ملاحظة: وكيل Cloudroom مخفي في إعدادات Cloudroom، سيعمل احتياطيًا ضمن Command Center فقط ما لم تُعِد تفعيله هناك."
                    : "Note: Cloudroom agent is hidden in Cloudroom Harness settings; it stays available only as a Command Center fallback until restored there."}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.allowCloudCreditsForStandardTasks ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.allowCloudCreditsForStandardTasks}
              aria-label={ar ? "السماح برصيد Cloudroom للوكلاء السحابيين" : "Allow Cloudroom Credits for Cloud agents"}
              disabled={savingKey === "allowCloudCreditsForStandardTasks"}
              onClick={() =>
                void updatePolicy(
                  {
                    allowCloudCreditsForStandardTasks:
                      !effectivePolicy.allowCloudCreditsForStandardTasks,
                  },
                  "allowCloudCreditsForStandardTasks",
                )
              }
            >
              {effectivePolicy.allowCloudCreditsForStandardTasks
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>

          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar ? "الوكلاء غير الخاضعين للرقابة (Uncensored)" : "Uncensored agents"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "يسمح باستخدام رصيد Cloudroom عند رفض المزوّدين القياسيين لمهمة بسبب قيود الأمان."
                  : "Allows Cloudroom Credits when standard providers refuse a task on safety grounds."}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.allowCloudCreditsForUncensored ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.allowCloudCreditsForUncensored}
              aria-label={ar ? "السماح برصيد Cloudroom للوكلاء غير الخاضعين للرقابة" : "Allow Cloudroom Credits for Uncensored agents"}
              disabled={savingKey === "allowCloudCreditsForUncensored"}
              onClick={() =>
                void updatePolicy(
                  {
                    allowCloudCreditsForUncensored:
                      !effectivePolicy.allowCloudCreditsForUncensored,
                  },
                  "allowCloudCreditsForUncensored",
                )
              }
            >
              {effectivePolicy.allowCloudCreditsForUncensored
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>
        </div>
      </div>

      {/* Live Activated Cloudroom Agents Strip (Exact Order) */}
      <div className="cc-harness-providers">
        {visibleProviders.length === 0 ? (
          <p className="cc-empty-inline">
            {ar
              ? "لا توجد بيانات أرصدة محمّلة بعد. اضغط «تحديث الأرصدة» لجلب الوكلاء المفعّلين في Cloudroom."
              : "No live quota telemetry loaded yet. Click Refresh quotas to inspect activated Cloudroom agents."}
          </p>
        ) : (
          visibleProviders.map((prov, provIdx) => {
            const meta = regimeMeta(prov.pacingRegime, ar);
            const rem =
              prov.remainingPct !== null && prov.remainingPct !== undefined
                ? Math.round(prov.remainingPct)
                : null;
            const accounts = prov.accounts ?? [];
            const isUncensored = prov.providerId === "uncensored";
            const isCloudCreditsExcluded =
              prov.providerId === "cloudroom-agent" &&
              !effectivePolicy.allowCloudCreditsForStandardTasks;
            const isAg = prov.providerId === "acp-antigravity";
            const ag1pWin = isAg
              ? (prov.windows ?? []).find(
                  (w) => /weekly/i.test(w.label) && !/\b3p\b|claude|opus|sonnet/i.test(w.label),
                )
              : undefined;
            const ag3pWin = isAg
              ? (prov.windows ?? []).find((w) => /\b3p\b|claude|opus|sonnet/i.test(w.label))
              : undefined;
            return (
              <div key={prov.providerId} className="cc-harness-provider-pill">
                <div className="cc-harness-prov-top">
                  <div className="cc-chip-row">
                    <span className="cc-harness-rank-badge cc-ltr-num">{provIdx + 1}</span>
                    <strong className="cc-item-title">
                      {prov.displayName || prov.providerId}
                    </strong>
                    {isUncensored ? (
                      <span className="cc-meta-chip">
                        {effectivePolicy.allowCloudCreditsForUncensored
                          ? ar
                            ? "احتياطي أمان فقط"
                            : "Safety fallback only"
                          : ar
                            ? "الرصيد معطّل"
                            : "Credits disabled"}
                      </span>
                    ) : null}
                    {isCloudCreditsExcluded ? (
                      <span className="cc-meta-chip">
                        {ar ? "الرصيد معطّل" : "Credits disabled"}
                      </span>
                    ) : null}
                    {ag1pWin && ag3pWin ? (
                      <span className="cc-meta-chip cc-ltr-num">
                        {`1P: ${Math.round(ag1pWin.remainingPct)}%, Opus 3P: ${Math.round(ag3pWin.remainingPct)}%`}
                      </span>
                    ) : null}
                  </div>
                  <span className={`cc-harness-regime-pill ${meta.cls}`}>
                    {meta.label}
                  </span>
                </div>

                <div className="cc-harness-prov-metrics cc-ltr-num">
                  {rem !== null ? (
                    <span className="cc-harness-pct">
                      {rem}% {ar ? "متبقٍ" : "left"}
                    </span>
                  ) : (
                    <span className="cc-item-notes">
                      {ar ? "رصيد غير محدود / غير مقاس" : "Unmetered"}
                    </span>
                  )}
                  {prov.creditsRemaining !== null &&
                  prov.creditsRemaining !== undefined &&
                  prov.creditsLimit ? (
                    <span className="cc-meta-chip">
                      {formatCreditsCompact(prov.creditsRemaining, prov.creditsLimit)}
                    </span>
                  ) : null}
                  <span className="cc-item-notes">
                    {formatResetCountdown(prov.hoursLeft, prov.daysLeft, ar)}
                  </span>
                </div>

                {rem !== null ? (
                  <div className="cc-harness-bar" aria-hidden="true">
                    <div
                      className={`cc-harness-bar-fill ${meta.cls}`}
                      style={{ width: `${Math.max(0, Math.min(100, rem))}%` }}
                    />
                  </div>
                ) : null}

                {accounts.length > 1 && MULTI_ACCT_SET.has(prov.providerId) ? (
                  <div
                    className="cc-harness-accounts"
                    aria-label={ar ? "الحسابات المرتبطة" : "Connected accounts"}
                  >
                    {accounts.map((acc) => {
                      const aRem =
                        acc.remainingPct !== null && acc.remainingPct !== undefined
                          ? `${Math.round(acc.remainingPct)}%`
                          : "?";
                      const aKey = `${prov.providerId}:${acc.id}`;
                      const aBusy = switchingKey === aKey;
                      const aMeta = regimeMeta(acc.pacingRegime, ar);
                      return (
                        <button
                          key={acc.id}
                          type="button"
                          className={`cc-harness-acct-chip${acc.inUse ? " cc-harness-acct-active" : ""}${!acc.usable ? " cc-harness-acct-disabled" : ""}`}
                          disabled={acc.inUse || !acc.usable || aBusy}
                          aria-pressed={acc.inUse}
                          onClick={() => void handleSwitchAccount(prov.providerId, acc.id)}
                          title={
                            acc.inUse
                              ? ar
                                ? "الحساب النشط الآن"
                                : "Currently active account"
                              : !acc.usable
                                ? ar
                                  ? "يحتاج إعادة تسجيل دخول"
                                  : "Needs sign-in"
                                : ar
                                  ? "اضغط للتبديل إلى هذا الحساب"
                                  : "Click to switch to this account"
                          }
                        >
                          <span className="cc-harness-acct-label">
                            {acc.label}
                            {acc.plan ? ` (${acc.plan})` : ""}
                          </span>
                          <span className={`cc-harness-acct-rem ${aMeta.cls}`}>
                            {acc.inUse ? (
                              ar ? (
                                <>
                                  نشط <span className="cc-ltr-num">{aRem}</span>
                                </>
                              ) : (
                                <>
                                  Active <span className="cc-ltr-num">{aRem}</span>
                                </>
                              )
                            ) : !acc.usable ? (
                              ar ? "تسجيل دخول" : "Sign in"
                            ) : (
                              <span className="cc-ltr-num">{aRem}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {updatedLabel ? (
        <span className="cc-item-notes">
          {ar ? (
            <>
              آخر تحديث للأرصدة: <span className="cc-ltr-num">{updatedLabel}</span>
            </>
          ) : (
            <>
              Last synced: <span className="cc-ltr-num">{updatedLabel}</span>
            </>
          )}
        </span>
      ) : null}

      {effectivePolicy.enabled ? (
        <div className="cc-harness-toggles">
          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar
                  ? "ترقية الجهد تلقائيًا عند التعثّر"
                  : "Auto-upgrade effort on struggle"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "يرقّي النموذج والجهد عند فشل الاختبارات أو المراجعة، ويفوّض العوائق الخارجية لـ Project GM دون هدر التوكنات."
                  : "Upgrades model/effort on real technical retries, and delegates external obstacles to Project GM instead of burning tokens."}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.autoUpgradeOnStruggle ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.autoUpgradeOnStruggle}
              disabled={savingKey === "autoUpgradeOnStruggle"}
              onClick={() =>
                void updatePolicy(
                  { autoUpgradeOnStruggle: !effectivePolicy.autoUpgradeOnStruggle },
                  "autoUpgradeOnStruggle",
                )
              }
            >
              {effectivePolicy.autoUpgradeOnStruggle
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>

          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar
                  ? "استثمار الرصيد الفائض قبل التجديد"
                  : "Redeem expiring surplus before reset"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "يرفع مستوى الوكلاء تلقائيًا لاستخدام التوكنات المتبقية قبل ضياعها عند التجديد."
                  : "Auto-upgrades agents to use remaining surplus quota before it expires at reset."}
              </span>
              {effectivePolicy.autoRedeemSurplus ? (
                <div className="cc-harness-inline-nums">
                  <label className="cc-harness-num-field">
                    <span>{ar ? "آخر" : "Within"}</span>
                    <input
                      type="number"
                      className="cc-input cc-harness-num-input cc-ltr-num"
                      min={4}
                      max={168}
                      value={hoursDraft}
                      aria-label={ar ? "ساعات البدء قبل التجديد" : "Redeem hours threshold"}
                      onChange={(e) => setHoursDraft(e.target.value)}
                      onBlur={() => commitHoursDraft(hoursDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitHoursDraft(hoursDraft);
                      }}
                    />
                    <span>{ar ? "ساعة" : "h"}</span>
                  </label>
                  <label className="cc-harness-num-field">
                    <span>{ar ? "بفائض >=" : "Surplus >="}</span>
                    <input
                      type="number"
                      className="cc-input cc-harness-num-input cc-ltr-num"
                      min={10}
                      max={90}
                      value={pctDraft}
                      aria-label={ar ? "أدنى نسبة فائض متبقية" : "Minimum remaining surplus percent"}
                      onChange={(e) => setPctDraft(e.target.value)}
                      onBlur={() => commitPctDraft(pctDraft)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitPctDraft(pctDraft);
                      }}
                    />
                    <span>%</span>
                  </label>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.autoRedeemSurplus ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.autoRedeemSurplus}
              disabled={savingKey === "autoRedeemSurplus"}
              onClick={() =>
                void updatePolicy(
                  { autoRedeemSurplus: !effectivePolicy.autoRedeemSurplus },
                  "autoRedeemSurplus",
                )
              }
            >
              {effectivePolicy.autoRedeemSurplus
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>

          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar
                  ? "التبديل التلقائي بين الحسابات المتعددة لنفس المزوّد"
                  : "Auto-rotate multiple accounts per provider"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "ينتقل تلقائيًا عبر accounts.use عند امتلاء حصة الحساب النشط أو عند قرب انتهاء رصيد حساب آخر."
                  : "Uses accounts.use automatically when the active account hits a limit or a sibling has expiring surplus."}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.autoSwitchAccounts ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.autoSwitchAccounts}
              disabled={savingKey === "autoSwitchAccounts"}
              onClick={() =>
                void updatePolicy(
                  { autoSwitchAccounts: !effectivePolicy.autoSwitchAccounts },
                  "autoSwitchAccounts",
                )
              }
            >
              {effectivePolicy.autoSwitchAccounts
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>

          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar
                  ? "التبديل التلقائي عند رفض الأمان (Uncensored)"
                  : "Auto-fallback on safety refusals (Uncensored)"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? `يجرّب ${effectivePolicy.uncensoredAfterStandardRefusals} مزوّدين قياسيين مختلفين أولًا، ثم يتحوّل تلقائيًا إلى Cloudroom Uncensored إذا كان رصيده مفعّلًا.`
                  : `Tries ${effectivePolicy.uncensoredAfterStandardRefusals} standard providers first, then switches to Cloudroom Uncensored when enabled above.`}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.safetyRefusalFallback ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.safetyRefusalFallback}
              disabled={savingKey === "safetyRefusalFallback"}
              onClick={() =>
                void updatePolicy(
                  { safetyRefusalFallback: !effectivePolicy.safetyRefusalFallback },
                  "safetyRefusalFallback",
                )
              }
            >
              {effectivePolicy.safetyRefusalFallback
                ? ar
                  ? "مفعّل"
                  : "On"
                : ar
                  ? "معطّل"
                  : "Off"}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
