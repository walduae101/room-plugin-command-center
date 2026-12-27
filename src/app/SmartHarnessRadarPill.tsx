import type {
  ProviderHealthEntry,
  SmartHarnessStats,
  UnifiedModelControllerState,
} from "../shared/ui-model";

type SmartHarnessRadarPillProps = {
  enabled: boolean;
  stats?: SmartHarnessStats;
  providerHealth: readonly ProviderHealthEntry[];
  unifiedModelController?: UnifiedModelControllerState;
  locale: "ar" | "en";
  onOpenSettings: () => void;
};

function filterActivatedProviders(
  providerHealth: readonly ProviderHealthEntry[],
  unifiedModelController?: UnifiedModelControllerState,
): ProviderHealthEntry[] {
  const synced = Boolean(unifiedModelController?.cloudroomConfigSynced);
  return providerHealth.filter(
    (p) => p.ready !== false && (!synced || p.enabledInCloudroom !== false),
  );
}

/**
 * Compact live telemetry pill in Command Center header fed strictly by real DB metrics
 * (zero fabricated multipliers). Clicking opens Settings → Default models / Smart Harness.
 */
export function SmartHarnessRadarPill({
  enabled,
  stats,
  providerHealth,
  unifiedModelController,
  locale,
  onOpenSettings,
}: SmartHarnessRadarPillProps) {
  const ar = locale === "ar";
  const readyProviders = filterActivatedProviders(providerHealth, unifiedModelController);
  const healthyCount =
    stats?.healthyProviders ??
    readyProviders.filter((p) => p.status !== "blocked").length;
  const totalCount = stats?.totalProviders ?? readyProviders.length;
  const conserveCount = stats?.conserveDowngrades ?? 0;
  const redeemCount = stats?.redeemUpgrades ?? 0;
  const rotateCount = stats?.accountRotations ?? 0;

  const hasSurplus = readyProviders.some((p) => p.pacingRegime === "redeem_surplus");
  const hasCooldown = totalCount > 0 && healthyCount < totalCount;
  const toneCls = !enabled
    ? "cc-radar-paused"
    : hasCooldown
      ? "cc-radar-warn"
      : hasSurplus
        ? "cc-radar-redeem"
        : "cc-radar-healthy";

  const titleText = ar
    ? `رادار الأرصدة: ${healthyCount}/${totalCount} مزوّد مفعّل جاهز، توفير ${conserveCount}، فائض ${redeemCount}، تبديل حسابات ${rotateCount}`
    : `Quota radar: ${healthyCount}/${totalCount} active ready, conserve ${conserveCount}, redeem ${redeemCount}, rotations ${rotateCount}`;

  return (
    <button
      type="button"
      className={`cc-radar-pill ${toneCls}`}
      onClick={onOpenSettings}
      title={titleText}
      aria-label={titleText}
    >
      <span className="cc-radar-dot" aria-hidden="true" />
      <span className="cc-radar-label">
        {ar ? "الرادار" : "Radar"}
      </span>
      <span className="cc-radar-count cc-ltr-num">
        {healthyCount}/{totalCount}
      </span>
      {conserveCount > 0 ? (
        <span className="cc-radar-mini cc-ltr-num" title={ar ? "قرارات توفير ذكي" : "Conserve events"}>
          ↓{conserveCount}
        </span>
      ) : null}
      {rotateCount > 0 ? (
        <span className="cc-radar-mini cc-ltr-num" title={ar ? "تبديل حسابات تلقائي" : "Auto account rotations"}>
          ⇄{rotateCount}
        </span>
      ) : null}
    </button>
  );
}

type SmartHarnessKpiStripProps = {
  stats?: SmartHarnessStats;
  providerHealth: readonly ProviderHealthEntry[];
  unifiedModelController?: UnifiedModelControllerState;
  locale: "ar" | "en";
};

/**
 * Expanded 4-KPI real-data telemetry strip rendered at the top of SmartHarnessPanel.
 */
export function SmartHarnessKpiStrip({
  stats,
  providerHealth,
  unifiedModelController,
  locale,
}: SmartHarnessKpiStripProps) {
  const ar = locale === "ar";
  const readyProviders = filterActivatedProviders(providerHealth, unifiedModelController);
  const healthyCount =
    stats?.healthyProviders ??
    readyProviders.filter((p) => p.status !== "blocked").length;
  const totalCount = stats?.totalProviders ?? readyProviders.length;

  const cards = [
    {
      label: ar ? "مزوّدون مفعّلون جاهزون" : "Active providers ready",
      value: `${healthyCount}/${totalCount}`,
      tone: healthyCount === totalCount && totalCount > 0 ? "good" : healthyCount > 0 ? "warn" : "danger",
    },
    {
      label: ar ? "توفير ذكي" : "Conserve actions",
      value: String(stats?.conserveDowngrades ?? 0),
      tone: "info",
    },
    {
      label: ar ? "استثمار فائض" : "Surplus upgrades",
      value: String(stats?.redeemUpgrades ?? 0),
      tone: "warn",
    },
    {
      label: ar ? "تبديل حسابات" : "Account rotations",
      value: `${stats?.accountRotations ?? 0}`,
      tone: "neutral",
    },
  ] as const;

  return (
    <div className="cc-genui-metrics cc-radar-kpi-strip" aria-label={ar ? "إحصائيات المُنسّق الفعلية" : "Measured Smart Harness telemetry"}>
      {cards.map((c) => (
        <div key={c.label} className={`cc-genui-metric cc-genui-metric-${c.tone === "info" ? "neutral" : c.tone}`}>
          <span className="cc-genui-metric-label">{c.label}</span>
          <strong className="cc-genui-metric-value cc-ltr-num">{c.value}</strong>
        </div>
      ))}
    </div>
  );
}
