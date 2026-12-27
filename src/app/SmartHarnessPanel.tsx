import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import {
  DEFAULT_SMART_HARNESS_POLICY,
  DEFAULT_SMART_HARNESS_PRIORITY_ORDER,
  type ProviderHealthEntry,
  type ProviderPacingRegime,
  type SmartHarnessPolicy,
  type SmartHarnessStats,
} from "../shared/ui-model";
import { SmartHarnessKpiStrip } from "./SmartHarnessRadarPill";
import { applySnapshot } from "./store";

type SmartHarnessPanelProps = {
  policy?: SmartHarnessPolicy;
  stats?: SmartHarnessStats;
  providerHealth: readonly ProviderHealthEntry[];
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
 * Smart AI Harness & Token Saver control panel inside Settings → Default models.
 * - Enabled by default (`auto_harness`)
 * - Shows live provider balances, reset countdowns, and multi-account switches (`accounts.use`)
 * - Controls struggle upgrade vs GM delegation, surplus redemption, account rotation, and safety/uncensored fallback
 */
export function SmartHarnessPanel({
  policy,
  stats,
  providerHealth,
  updatedAt,
  locale,
}: SmartHarnessPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const effectivePolicy = policy ?? DEFAULT_SMART_HARNESS_POLICY;
  const [refreshing, setRefreshing] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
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

  const visibleProviders = providerHealth.filter((p) => p.ready !== false);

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
              ? "يوازن النماذج والجهد حسب الرصيد والأيام المتبقية للتجديد، ويدور بين الحسابات والمزوّدين تلقائيًا."
              : "Balances models and effort by quota and reset window, rotating accounts and providers automatically."}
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
        locale={locale}
      />

      <div
        className="cc-harness-priority-strip"
        aria-label={ar ? "ترتيب الأولوية الافتراضي" : "Default priority ladder"}
      >
        <div className="cc-chip-row">
          <span className="cc-item-notes">
            {ar ? "ترتيب الأولوية الافتراضي للجميع:" : "Default global priority:"}
          </span>
          {DEFAULT_SMART_HARNESS_PRIORITY_ORDER.map((slot) => (
            <span key={slot.id} className="cc-meta-chip">
              {ar ? slot.labelAr : slot.labelEn}
            </span>
          ))}
        </div>
        <div className="cc-chip-row">
          <span className="cc-meta-chip cc-harness-regime-balanced">
            {effectivePolicy.allowCloudCreditsForStandardTasks
              ? ar
                ? "رصيد Cloudroom مسموح احتياطيًا"
                : "Cloudroom Credits allowed as fallback"
              : ar
                ? "رصيد Cloudroom: صفر للمهام العادية (محجوز لـ Uncensored فقط)"
                : "0 Cloudroom Credits for standard tasks (Uncensored only)"}
          </span>
        </div>
        <span className="cc-item-notes">
          {ar
            ? "فحص تلقائي كل 5 دقائق للمزوّدين المتوقفين (يشمل التجديد المبكّر المجاني) وإعادة النماذج تلقائيًا للترتيب المخطط عند عودة الرصيد."
            : "Auto-rechecks exhausted providers every 5 min (including early free resets) and returns models to planned priority once credit recovers."}
        </span>
      </div>

      {/* Live Provider Quota & Multi-Account Strip */}
      <div className="cc-harness-providers">
        {visibleProviders.length === 0 ? (
          <p className="cc-empty-inline">
            {ar
              ? "لا توجد بيانات أرصدة محمّلة بعد. اضغط «تحديث الأرصدة» لجلب حالة المزوّدين والحسابات."
              : "No live quota telemetry loaded yet. Click Refresh quotas to inspect providers and accounts."}
          </p>
        ) : (
          visibleProviders.map((prov) => {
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
              ? (prov.windows ?? []).find((w) => /weekly/i.test(w.label) && !/\b3p\b|claude|opus|sonnet/i.test(w.label))
              : undefined;
            const ag3pWin = isAg
              ? (prov.windows ?? []).find((w) => /\b3p\b|claude|opus|sonnet/i.test(w.label))
              : undefined;
            return (
              <div key={prov.providerId} className="cc-harness-provider-pill">
                <div className="cc-harness-prov-top">
                  <div className="cc-chip-row">
                    <strong className="cc-item-title">
                      {prov.displayName || prov.providerId}
                    </strong>
                    {isUncensored ? (
                      <span className="cc-meta-chip">
                        {ar ? "احتياطي أمان فقط" : "Safety fallback only"}
                      </span>
                    ) : null}
                    {isCloudCreditsExcluded ? (
                      <span className="cc-meta-chip">
                        {ar ? "مستبعد (محجوز لـ Uncensored)" : "Excluded (Uncensored only)"}
                      </span>
                    ) : null}
                    {ag1pWin && ag3pWin ? (
                      <span className="cc-meta-chip cc-ltr-num">
                        {ar
                          ? `1P: ${Math.round(ag1pWin.remainingPct)}% · Opus 3P: ${Math.round(ag3pWin.remainingPct)}%`
                          : `1P: ${Math.round(ag1pWin.remainingPct)}% · Opus 3P: ${Math.round(ag3pWin.remainingPct)}%`}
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
                            {acc.plan ? ` · ${acc.plan}` : ""}
                          </span>
                          <span className={`cc-harness-acct-rem ${aMeta.cls}`}>
                            {acc.inUse ? (
                              ar ? (
                                <>
                                  نشط · <span className="cc-ltr-num">{aRem}</span>
                                </>
                              ) : (
                                <>
                                  Active · <span className="cc-ltr-num">{aRem}</span>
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
                  ? "التبديل التلقائي عند رفض الأمان (← Uncensored)"
                  : "Auto-fallback on safety refusals (→ Uncensored)"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? `يجرّب ${effectivePolicy.uncensoredAfterStandardRefusals} مزوّدين قياسيين مختلفين أولًا، ثم يتحوّل تلقائيًا إلى Cloudroom Uncensored مع إشعار علوي.`
                  : `Tries ${effectivePolicy.uncensoredAfterStandardRefusals} standard providers first, then switches to Cloudroom Uncensored with a top-banner notice.`}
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
          <div className="cc-harness-toggle-row">
            <div className="cc-harness-toggle-copy">
              <strong className="cc-cell-strong">
                {ar
                  ? "السماح برصيد Cloudroom للمهام العادية (غير مستحسن)"
                  : "Allow Cloudroom Credits for standard tasks"}
              </strong>
              <span className="cc-item-notes">
                {ar
                  ? "معطّل افتراضيًا للجميع: يُحجز رصيد Cloudroom حصريًا لمهام Uncensored، وتعتمد المهام العادية على 1. ChatGPT ← 2. Claude ← 3. Antigravity ← 4. Antigravity/Opus ← 5. أقوى نموذج غير محدود مجاني."
                  : "Off by default for everyone: Cloudroom Credits are reserved strictly for Uncensored tasks. Standard tasks follow 1. ChatGPT -> 2. Claude -> 3. Antigravity -> 4. Antigravity/Opus -> 5. Best unlimited free model."}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              className={`cc-btn cc-harness-touch-btn${effectivePolicy.allowCloudCreditsForStandardTasks ? " cc-btn-primary" : ""}`}
              aria-checked={effectivePolicy.allowCloudCreditsForStandardTasks}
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
        </div>
      ) : null}
    </section>
  );
}
