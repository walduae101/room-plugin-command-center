import {
  balancesByDifficulty,
  getEnabledAutoModelPlan,
  isStrictModelAllowlistActive,
  isUncensoredModel,
  type AutoModelPlanEntry,
  type IgnoredModelChoice,
  type ModelChoiceEntry,
  type ModelExclusionReason,
  type ProviderPacingRegime,
  type RiskLevel,
} from "../shared/ui-model";
import { getCachedCapabilities } from "./capability-registry";
import type { ExecutiveCenterDb } from "./db";
import { clampEffortToSupported } from "./efforts";
import { redactSensitiveText } from "./redaction";
import {
  classifyModelTier,
  computeAntigravityBucketPacing,
  getCatalogModelsForProvider,
  getOfferedModelsForProvider,
  getOrdinaryWorkPlan,
  isAntigravity3pModel,
  isCloudCreditsBilledModel,
  isFreeUnlimitedModel,
  type CatalogModelInfo,
  type ModelTier,
} from "./provider-telemetry";
import { EFFORT_REPAIRS } from "./review-rounds";
import {
  explainNoModel,
  getModelAvailability,
  leaveOutPausedModels,
  resolveEffectivePrioritySlots,
  slotChoice,
} from "./unified-model-controller";

const REASONING_LADDER = ["low", "medium", "high", "xhigh", "max"] as const;

export type TaskComplexity = "simple" | "standard" | "complex" | "critical";

export type StruggleDecision =
  | {
      action: "delegate_project_gm";
      reason: string;
    }
  | {
      action: "upgrade_and_retry";
      reason: string;
      effortSteps: number;
      tierUpgrade: number;
      preferDifferentProvider: boolean;
    };

const EXTERNAL_OBSTACLE_RE =
  /\b(missing credentials|api[_ ]?key|unauthorized|401|403|forbidden|eacces|eperm|sign[- ]?in required|oauth|not logged in|no mac|xcode required|apple certificate|physical device|adb.*offline|no devices found|not a git repository|http 409|409 conflict|workspace.*locked|already in use|billing|payment required|human decision|owner approval)\b|مفتاح.*غير موجود|بيانات الاعتماد|جهاز\s*mac|شهادة\s*apple|هاتف فعلي|غير متصل/i;

function promoteReasoning(level: string | undefined, steps: number): string {
  if (steps <= 0) return level ?? "medium";
  const cur = (level ?? "medium").toLowerCase();
  if (cur === "ultra" || cur === "ultracode" || cur === "persistent") return level!;
  const idx = REASONING_LADDER.indexOf(cur as (typeof REASONING_LADDER)[number]);
  if (idx === -1) return "high";
  return REASONING_LADDER[Math.min(REASONING_LADDER.length - 1, idx + steps)]!;
}

/** Until the provider has said which efforts the model has, the owner's own choice stands. */
function ownEffort(wanted: string, model: CatalogModelInfo | undefined): string {
  if (!model?.offer || model.offer === "unconfirmed") return wanted;
  return clampEffortToSupported(wanted, model.supportedEfforts, model.defaultReasoningEffort) ?? wanted;
}

export function classifyTaskComplexity(input: {
  riskLevel?: RiskLevel;
  seatRole?: string;
  isGm?: boolean;
  gmScope?: "executive" | "project";
  stageName?: string;
  subtaskCount?: number;
  attemptIndex?: number;
  loopGuardCount?: number;
  criticRevisionCount?: number;
}): TaskComplexity {
  if (input.isGm || input.riskLevel === "critical") return "critical";
  const stage = (input.stageName ?? "").toLowerCase();
  const role = (input.seatRole ?? "").toLowerCase();
  if (
    input.riskLevel === "high" ||
    /architect|security|merge|release|deploy|audit/.test(stage) ||
    (input.attemptIndex ?? 0) >= 2 ||
    (input.criticRevisionCount ?? 0) >= 1
  ) {
    return "complex";
  }
  if (
    (input.riskLevel === "low" || !input.riskLevel) &&
    (input.attemptIndex ?? 0) === 0 &&
    (input.loopGuardCount ?? 0) === 0 &&
    (/research|verify|doc|polish|lint|format|triage|qa/.test(stage) ||
      /researcher|doc/.test(role)) &&
    (input.subtaskCount ?? 0) <= 2
  ) {
    return "simple";
  }
  return "standard";
}

/**
 * Classifies whether a task error is an internal technical struggle (auto-upgrade effort/model)
 * or an external/structural obstacle (delegate to Project GM immediately without wasting tokens).
 */
export function classifyStruggleVsObstacle(input: {
  errorMessage: string;
  attemptIndex: number;
  loopGuardCount?: number;
  criticRevisionCount?: number;
  maxAutoUpgrades?: number;
}): StruggleDecision {
  const err = input.errorMessage.trim();
  const maxUpgrades = input.maxAutoUpgrades ?? 3;
  if (EXTERNAL_OBSTACLE_RE.test(err)) {
    return {
      action: "delegate_project_gm",
      reason: `External/structural obstacle detected; delegating to Project GM instead of burning tokens: ${err.slice(0, 120)}`,
    };
  }
  if (input.attemptIndex >= maxUpgrades) {
    return {
      action: "delegate_project_gm",
      reason: `Reached auto-upgrade ceiling (${input.attemptIndex}/${maxUpgrades}); delegating to Project GM.`,
    };
  }
  if ((input.loopGuardCount ?? 0) >= 2) {
    return {
      action: "delegate_project_gm",
      reason: "Repeated loop-guard warnings despite auto-upgrade; delegating to Project GM.",
    };
  }
  const effortSteps = input.attemptIndex >= 2 || (input.criticRevisionCount ?? 0) >= 1 ? 2 : 1;
  const tierUpgrade = input.attemptIndex >= 1 || (input.loopGuardCount ?? 0) >= 1 ? 1 : 0;
  return {
    action: "upgrade_and_retry",
    reason: `Technical struggle (attempt ${input.attemptIndex + 1}); upgrading effort +${effortSteps} and tier +${tierUpgrade}.`,
    effortSteps,
    tierUpgrade,
    preferDifferentProvider: input.attemptIndex >= 1,
  };
}

function tierIndex(tier: ModelTier): number {
  return tier === "economy" ? 0 : tier === "standard" ? 1 : 2;
}

function tierFromIndex(idx: number): ModelTier {
  if (idx <= 0) return "economy";
  if (idx === 1) return "standard";
  return "frontier";
}

function pickModelForTier(
  models: readonly CatalogModelInfo[],
  targetTier: ModelTier,
): CatalogModelInfo | null {
  if (models.length === 0) return null;
  const exact = models.find((m) => m.tier === targetTier);
  if (exact) return exact;
  // Nearest tier fallback
  const target = tierIndex(targetTier);
  return [...models].sort((a, b) => {
    const da = Math.abs(tierIndex(a.tier) - target);
    const db = Math.abs(tierIndex(b.tier) - target);
    if (da !== db) return da - db;
    return Number(b.isDefault) - Number(a.isDefault);
  })[0]!;
}

function roleAffinityBonus(providerId: string, role: string, isGm: boolean): number {
  const r = role.toLowerCase();
  if (isGm || /architect|general manager/.test(r)) {
    if (providerId === "codex" || providerId === "claude-code") return 12;
    if (providerId === "acp-antigravity") return 8;
    return 4;
  }
  if (/builder|engineer|developer|coder|fixer/.test(r)) {
    if (providerId === "codex" || providerId === "claude-code") return 12;
    if (providerId === "acp-antigravity") return 7;
    return 4;
  }
  if (/research|qa|verifier|review|design|ui/.test(r)) {
    if (providerId === "acp-antigravity" || providerId === "codex") return 10;
    if (providerId === "claude-code") return 9;
    return 5;
  }
  return 6;
}

function baseTierForComplexity(complexity: TaskComplexity): ModelTier {
  if (complexity === "simple") return "economy";
  if (complexity === "complex" || complexity === "critical") return "frontier";
  return "standard";
}

function baseEffortForComplexity(complexity: TaskComplexity): string {
  if (complexity === "simple") return "low";
  if (complexity === "standard") return "medium";
  if (complexity === "complex") return "high";
  return "high";
}

function pickBestFreeUnlimitedModels(
  catalog: readonly CatalogModelInfo[],
  maxCount = 3,
): CatalogModelInfo[] {
  const free = catalog.filter(
    (m) =>
      !m.isUncensored &&
      !isCloudCreditsBilledModel(m.providerId, m.model, m.creditsPer1M) &&
      (m.isFreeUnlimited === true ||
        isFreeUnlimitedModel(
          m.providerId,
          m.model,
          m.displayName,
          undefined,
          m.creditsPer1M,
        )),
  );
  const rankModel = (m: CatalogModelInfo): number => {
    const id = m.model.toLowerCase();
    if (id === "opencode/big-pickle") return 100;
    if (id.includes("deepseek-v4.1-flash-free")) return 95;
    if (id.includes("nemotron-3.5-super-vl-free")) return 92;
    if (id.includes("muse-ember-1.1-free")) return 86;
    if (id.includes("nemotron-3.5-lightning-free")) return 80;
    if (id.includes("hy4-flash-free")) return 76;
    if (id.includes("flint-v1.1-free")) return 72;
    if (id.includes("iceman-free")) return 70;
    if (id.includes("mimo-v2.6-flash-free")) return 65;
    return m.tier === "frontier" ? 60 : m.tier === "standard" ? 50 : 40;
  };
  return [...free].sort((a, b) => rankModel(b) - rankModel(a)).slice(0, maxCount);
}

type PrioritySlotDef = {
  slotId: string;
  providerId: string;
  slotBase: number;
  bucket?: "1p" | "3p";
  freeOnly?: boolean;
  cloudCreditsFallback?: boolean;
};

function resolvePrioritySlots(
  db: ExecutiveCenterDb,
  requireUncensored: boolean,
): PrioritySlotDef[] {
  return resolveEffectivePrioritySlots(db, { requireUncensored }).map((slot) => ({
    slotId: slot.slotId,
    providerId: slot.providerId,
    slotBase: Math.max(100, 1100 - slot.rank * 100),
    ...(slot.bucket ? { bucket: slot.bucket } : {}),
    ...(slot.freeOnly ? { freeOnly: true } : {}),
    ...(slot.cloudCreditsFallback ? { cloudCreditsFallback: true } : {}),
  }));
}

/** Nothing in the list is usable: the entry that returns first leads, unknown returns come last. */
function soonestBackFirst<T extends { availableAt: number | null }>(blocked: readonly T[]): T[] {
  const at = (x: T) => x.availableAt ?? Number.MAX_SAFE_INTEGER;
  return [...blocked].sort((a, b) => at(a) - at(b));
}

/**
 * No allowed model can start a chat now. Nothing was started: keep the work waiting until `retryAt`
 * (null: it is up to the owner, or nobody knows) and show the owner `ownerMessage`.
 */
export class NoModelAvailableError extends Error {
  readonly retryAt: number | null;
  readonly ownerMessage: { ar: string; en: string };

  constructor(
    db: ExecutiveCenterDb,
    choices: ReadonlyArray<{ providerId: string; model?: string | null }>,
    opts: { label: string; cause?: unknown },
  ) {
    const { retryAt, ownerMessage } = explainNoModel(db, choices);
    const failed = opts.cause === undefined ? "" : ` Last error: ${redactSensitiveText(String(opts.cause)).slice(0, 300)}`;
    super(
      `${opts.label}: no healthy provider among ${choices.length} allowed candidate(s). ${ownerMessage.en}${failed}`,
      { cause: opts.cause },
    );
    this.name = "NoModelAvailableError";
    this.retryAt = retryAt;
    this.ownerMessage = ownerMessage;
  }
}

/** For the owner's activity list and for the answers to his managers. */
export const MODEL_EXCLUSION_NOTE: Record<ModelExclusionReason, string> = {
  list_empty: "the list of selected models has no active model",
  not_in_list: "not in the list of selected models",
  uncensored_only_after_refusal: "uncensored models only answer after a safety refusal",
  cloudroom_credits_off: "Cloudroom credits are off for this work",
  no_longer_offered: "its provider no longer offers it",
};

/** One short clause for the activity list; empty when every own model was used as asked. */
export function describeIgnoredChoices(ignored: readonly IgnoredModelChoice[]): string {
  return ignored
    .slice(0, 3)
    .map((c) => `own model ${c.model || c.providerId} skipped: ${MODEL_EXCLUSION_NOTE[c.reason]}`)
    .join("; ");
}

export type SmartHarnessSelection = {
  candidates: ModelChoiceEntry[];
  /** The agent's or GM's own models that the owner's list and switches do not allow. */
  ignoredChoices: IgnoredModelChoice[];
  permissionMode: string | null;
  source:
    | "project_custom"
    | "project_auto"
    | "seat_custom"
    | "seat_auto"
    | "exec_gm_custom"
    | "exec_gm_auto"
    | "all_projects_gm_custom"
    | "all_projects_gm_auto"
    | "project_gm_custom"
    | "project_gm_auto";
  promotedReasoning: boolean;
  degradedForSavings: boolean;
  redeemUpgraded: boolean;
  quotaRouted: boolean;
  /** How many of the first candidates the owner chose himself; the rest only stands in for them. */
  ownCandidates?: number;
  localFallbackSuggested: boolean;
  uncensoredMode: boolean;
  pacingRegime: ProviderPacingRegime;
  routingReason: string;
};

export function buildSmartHarnessCandidates(
  db: ExecutiveCenterDb,
  args: {
    seatId?: string | null;
    seatRole?: string;
    projectId?: string | null;
    riskLevel: RiskLevel;
    attemptIndex: number;
    excludeProviderIds?: readonly string[];
    isPriorityTurn?: boolean;
    isGm?: boolean;
    gmScope?: "executive" | "project";
    stageName?: string;
    subtaskCount?: number;
    loopGuardCount?: number;
    criticRevisionCount?: number;
    requireUncensored?: boolean;
    fallbackPerm?: string | null;
  },
): {
  candidates: ModelChoiceEntry[];
  promotedReasoning: boolean;
  degradedForSavings: boolean;
  redeemUpgraded: boolean;
  quotaRouted: boolean;
  pacingRegime: ProviderPacingRegime;
  routingReason: string;
} {
  const now = Date.now();
  const policy = db.getSmartHarnessPolicy();
  const healthMap = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
  const outcomeStats = db.getModelOutcomeStatsMap(args.seatId ?? null, 14);
  const excludeSet = new Set((args.excludeProviderIds ?? []).filter(Boolean));
  // Effort rises first: the first repairs count as the same work, so its model stays the right one.
  const repairs = Math.max(args.attemptIndex, args.criticRevisionCount ?? 0);
  const needsStrongerModel = repairs > EFFORT_REPAIRS || (args.loopGuardCount ?? 0) >= 1;
  const complexity = classifyTaskComplexity({
    riskLevel: args.riskLevel,
    seatRole: args.seatRole,
    isGm: args.isGm,
    gmScope: args.gmScope,
    stageName: args.stageName,
    subtaskCount: args.subtaskCount,
    attemptIndex: needsStrongerModel ? args.attemptIndex : 0,
    loopGuardCount: args.loopGuardCount,
    criticRevisionCount: needsStrongerModel ? args.criticRevisionCount : 0,
  });

  const isStruggling =
    args.attemptIndex >= 1 ||
    (args.loopGuardCount ?? 0) >= 1 ||
    (args.criticRevisionCount ?? 0) >= 1;
  const shouldPromoteForStruggle =
    policy.enabled && policy.autoUpgradeOnStruggle && isStruggling;
  const promoteSteps = shouldPromoteForStruggle ? Math.max(1, Math.min(EFFORT_REPAIRS, repairs)) : 0;

  const evalEntryHealth = (
    pid: string,
    model: string,
  ): {
    blocked: boolean;
    availableAt: number | null;
    regime: ProviderPacingRegime;
    remainingPct: number;
  } => {
    const h = healthMap.get(pid);
    const availability = getModelAvailability(db, { providerId: pid, model }, now, healthMap);
    const state = { blocked: !availability.usable, availableAt: availability.availableAt };
    if (pid === "acp-antigravity") {
      const bp = computeAntigravityBucketPacing(
        h?.windows ?? [],
        h?.status ?? "unknown",
        h?.status === "blocked" ? h.resetsAtMs : null,
        policy,
        isAntigravity3pModel(model) ? "3p" : "1p",
        now,
      );
      return { ...state, regime: bp.pacingRegime, remainingPct: bp.remainingPct ?? 70 };
    }
    // Multi-account aware scoring: judge by the best usable sibling account when switching is on.
    const siblings =
      policy.autoSwitchAccounts && h?.accounts && h.accounts.length > 1
        ? h.accounts.filter(
            (a) =>
              a.usable &&
              a.pacingRegime !== "blocked" &&
              !(a.limitedUntilMs && a.limitedUntilMs > now),
          )
        : [];
    const worth = (a: (typeof siblings)[number]) =>
      (policy.autoRedeemSurplus && a.pacingRegime === "redeem_surplus" ? 50 : 0) +
      (a.remainingPct ?? 70) -
      (a.pacingRegime === "conserve" ? 20 : 0);
    const best = [...siblings].sort((a, b) => worth(b) - worth(a))[0];
    return {
      ...state,
      regime: best?.pacingRegime ?? h?.pacingRegime ?? "unknown",
      remainingPct:
        best?.remainingPct ??
        h?.remainingPct ??
        (h?.usedPercent !== null && h?.usedPercent !== undefined
          ? Math.max(0, 100 - h.usedPercent)
          : 70),
    };
  };

  const buildFromExplicitPlan = (
    planEntries: readonly AutoModelPlanEntry[],
    labelPrefix: string,
    allowRerank: boolean,
  ) => {
    const planScored: Array<{
      slotId: string;
      score: number;
      regime: ProviderPacingRegime;
      blocked: boolean;
      availableAt: number | null;
      excluded: boolean;
      degraded: boolean;
      redeemed: boolean;
      entry: ModelChoiceEntry;
    }> = [];

    const tierOf = ({ providerId, model }: AutoModelPlanEntry) =>
      getCatalogModelsForProvider(providerId).find((m) => m.model === model)?.tier ?? classifyModelTier(providerId, model);
    // "Balanced" promises a light model for easy work, also when the light ones stand at the end of a long list.
    const lightFirst =
      policy.modelOrder === "balanced" && allowRerank && complexity === "simple" && !args.isGm && !shouldPromoteForStruggle;
    const entries = lightFirst ? [...planEntries].sort((a, b) => tierIndex(tierOf(a)) - tierIndex(tierOf(b))) : planEntries;

    entries.forEach((item, idx) => {
      const pid = item.providerId;
      const health = evalEntryHealth(pid, item.model);
      const excluded =
        excludeSet.has(pid) ||
        excludeSet.has(`${pid}:${item.model}`) ||
        excludeSet.has(`${pid}/${item.model}`);
      const catalogModel = getCatalogModelsForProvider(pid).find((m) => m.model === item.model);
      const tier = tierOf(item);

      let degraded = false;
      let redeemed = false;
      let resolvedEffort = item.reasoningEffort?.trim().toLowerCase() || "auto";
      if (resolvedEffort === "auto") {
        let desiredEffort = baseEffortForComplexity(complexity);
        if (policy.enabled) {
          if (
            policy.autoDegradeSimpleTasks &&
            health.regime === "conserve" &&
            !args.isGm &&
            !shouldPromoteForStruggle &&
            (complexity === "simple" || (complexity === "standard" && args.attemptIndex === 0))
          ) {
            desiredEffort = complexity === "simple" ? "low" : "medium";
            degraded = true;
          }
          if (policy.autoRedeemSurplus && health.regime === "redeem_surplus") {
            desiredEffort = promoteReasoning(desiredEffort, 1);
            redeemed = true;
          }
          if (shouldPromoteForStruggle) {
            desiredEffort = promoteReasoning(desiredEffort, promoteSteps);
          }
        }
        resolvedEffort =
          catalogModel && catalogModel.supportedEfforts.length > 0
            ? clampEffortToSupported(desiredEffort, catalogModel.supportedEfforts) ??
              catalogModel.defaultReasoningEffort ??
              desiredEffort
            : catalogModel?.defaultReasoningEffort ?? desiredEffort;
      } else {
        resolvedEffort = ownEffort(resolvedEffort, catalogModel);
      }

      // Preserve user order (#1 -> #2 -> #3) as ranking backbone.
      let score = 10_000 - idx * 100;
      if (health.blocked) score -= 100_000;
      if (excluded) score -= 20_000;
      // Cloudroom credits stay the last resort; smart balance must not lift them.
      if (isCloudCreditsBilledModel(pid, item.model, catalogModel?.creditsPer1M)) score -= 5_000;

      if (policy.enabled && allowRerank) {
        if (
          !args.isGm &&
          !shouldPromoteForStruggle &&
          complexity === "simple" &&
          policy.autoDegradeSimpleTasks
        ) {
          if (tier === "economy") {
            score += 260;
            degraded = true;
          } else if (tier === "standard") {
            score += 120;
          }
        } else if (
          args.isGm ||
          complexity === "complex" ||
          complexity === "critical" ||
          shouldPromoteForStruggle
        ) {
          if (tier === "frontier") score += 260;
          else if (tier === "standard") score += 80;
        }
        if (policy.autoRedeemSurplus && health.regime === "redeem_surplus") {
          score += 320;
          redeemed = true;
        }
        if (health.regime === "conserve") {
          score -= 80;
        }
        score += Math.round((health.remainingPct / 100) * 30);
        const stat = outcomeStats.get(`${pid}/${item.model}`);
        if (stat && stat.passed + stat.failed >= 2) {
          score += Math.max(-15, Math.min(15, Math.round((stat.rate - 0.5) * 30)));
        }
      }

      planScored.push({
        slotId: `${pid}:${item.model}`,
        score,
        regime: health.regime,
        blocked: health.blocked,
        availableAt: health.availableAt,
        excluded,
        degraded,
        redeemed,
        entry: {
          providerId: pid,
          model: item.model,
          reasoningLevel: resolvedEffort,
          permissionMode: args.fallbackPerm ?? null,
        },
      });
    });

    planScored.sort((a, b) => b.score - a.score);
    const healthyNonExcluded = planScored.filter((s) => !s.blocked && !s.excluded);
    const healthyExcluded = planScored.filter((s) => !s.blocked && s.excluded);
    const usable = [...healthyNonExcluded, ...healthyExcluded];
    const ordered = usable.length > 0 ? usable : soonestBackFirst(planScored);
    const top = ordered[0];

    const reasons = [
      `${labelPrefix}(${planEntries.length})`,
      allowRerank ? "smart-balance" : "waterfall",
    ];
    if (top?.redeemed) reasons.push("redeem-surplus");
    if (top?.degraded) reasons.push("conserve-savings");
    if (shouldPromoteForStruggle) reasons.push(`struggle-upgrade+${promoteSteps}`);
    if (excludeSet.size > 0) reasons.push(`excluded:${[...excludeSet].join(",")}`);

    return {
      candidates: ordered.map((s) => s.entry),
      promotedReasoning: shouldPromoteForStruggle,
      degradedForSavings: Boolean(top?.degraded),
      redeemUpgraded: Boolean(top?.redeemed),
      quotaRouted:
        planScored.some((s) => !s.blocked && s.regime === "conserve") &&
        healthyNonExcluded.length > 0 &&
        top?.regime !== "conserve",
      pacingRegime: top?.regime ?? "unknown",
      routingReason: reasons.join(" · "),
    };
  };

  if (args.requireUncensored) {
    if (!policy.uncensoredEscalationEnabled || !policy.allowCloudCreditsForUncensored) {
      return {
        candidates: [],
        promotedReasoning: false,
        degradedForSavings: false,
        redeemUpgraded: false,
        quotaRouted: false,
        pacingRegime: "blocked",
        routingReason: "uncensored-disabled",
      };
    }
    const uncPlan = policy.uncensoredModelPlan.filter((e) => e.enabled !== false);
    if (uncPlan.length > 0) {
      return buildFromExplicitPlan(uncPlan, "uncensored-plan", balancesByDifficulty(policy));
    }
    const strictUnc = getEnabledAutoModelPlan(policy).filter((e) =>
      isUncensoredModel(e.providerId, e.model),
    );
    if (strictUnc.length > 0) {
      return buildFromExplicitPlan(strictUnc, "uncensored-strict", balancesByDifficulty(policy));
    }
  } else if (isStrictModelAllowlistActive(policy)) {
    // An exclusive list without a usable entry allows nothing; it never opens every provider.
    return buildFromExplicitPlan(
      getOrdinaryWorkPlan(policy),
      "strict-plan",
      balancesByDifficulty(policy),
    );
  }

  const slots = resolvePrioritySlots(db, Boolean(args.requireUncensored));
  const scored: Array<{
    slotId: string;
    providerId: string;
    score: number;
    regime: ProviderPacingRegime;
    blocked: boolean;
    availableAt: number | null;
    excluded: boolean;
    entry: ModelChoiceEntry;
    degraded: boolean;
    redeemed: boolean;
  }> = [];

  for (const slot of slots) {
    const pid = slot.providerId;
    const { blocked, availableAt, regime, remainingPct } = evalEntryHealth(
      pid,
      slotChoice(slot).model ?? "",
    );
    const excluded = excludeSet.has(pid) || excludeSet.has(slot.slotId);
    let score = slot.slotBase;
    if (blocked) score -= 1000;
    if (excluded) score -= 400;

    // Expiring quota lifts a slot, but never Cloudroom credits: they stay the last resort.
    if (policy.enabled && slot.slotBase >= 700 && !slot.cloudCreditsFallback) {
      if (regime === "redeem_surplus" && policy.autoRedeemSurplus) score += 150;
      if (regime === "conserve") score -= 25;
      score += Math.round((remainingPct / 100) * 15);
    }

    const rawCatalog = leaveOutPausedModels(
      getOfferedModelsForProvider(pid).filter((m) =>
        args.requireUncensored ? m.isUncensored : !m.isUncensored,
      ),
      healthMap.get(pid),
      now,
      policy.autoSwitchAccounts,
    );

    if (slot.freeOnly) {
      const bestFree = pickBestFreeUnlimitedModels(rawCatalog, 3);
      bestFree.forEach((picked, idx) => {
        const desiredEffort =
          shouldPromoteForStruggle || complexity === "complex" || complexity === "critical"
            ? "high"
            : picked.defaultReasoningEffort ?? "medium";
        const safeEffort = clampEffortToSupported(desiredEffort, picked.supportedEfforts);
        scored.push({
          slotId: slot.slotId,
          providerId: pid,
          score: score - idx,
          regime,
          blocked,
          availableAt,
          excluded,
          degraded: false,
          redeemed: false,
          entry: {
            providerId: pid,
            model: picked.model,
            reasoningLevel: safeEffort ?? picked.defaultReasoningEffort ?? "medium",
            permissionMode: args.fallbackPerm ?? null,
          },
        });
      });
      continue;
    }

    const catalog =
      slot.bucket === "1p"
        ? rawCatalog.filter((m) => !isAntigravity3pModel(m.model))
        : slot.bucket === "3p"
          ? rawCatalog.filter((m) => isAntigravity3pModel(m.model))
          : args.requireUncensored
            ? rawCatalog
            : rawCatalog.filter(
                (m) =>
                  slot.cloudCreditsFallback ||
                  !isCloudCreditsBilledModel(m.providerId, m.model, m.creditsPer1M),
              );

    let targetTierIdx = tierIndex(baseTierForComplexity(complexity));
    let desiredEffort = baseEffortForComplexity(complexity);
    let degraded = false;
    let redeemed = false;

    if (policy.enabled) {
      // Conserve wisely when many days remain (e.g. 6 days left) or low headroom.
      if (
        policy.autoDegradeSimpleTasks &&
        regime === "conserve" &&
        !args.isGm &&
        !shouldPromoteForStruggle &&
        (complexity === "simple" || (complexity === "standard" && args.attemptIndex === 0))
      ) {
        targetTierIdx = 0; // economy
        desiredEffort = complexity === "simple" ? "low" : "medium";
        degraded = true;
      }

      // Redeem expiring surplus before reset (e.g. 1 day left & plenty of tokens left).
      if (policy.autoRedeemSurplus && regime === "redeem_surplus") {
        targetTierIdx = Math.min(2, targetTierIdx + 1);
        desiredEffort = promoteReasoning(desiredEffort, 1);
        redeemed = true;
      }

      // Auto-upgrade on genuine struggle (within model's supported efforts).
      if (shouldPromoteForStruggle) {
        if (needsStrongerModel) targetTierIdx = Math.min(2, targetTierIdx + 1);
        desiredEffort = promoteReasoning(desiredEffort, promoteSteps);
      }
    }

    // Slot 4 (Antigravity / Opus) strongly prefers Opus unless simple + conserving and Opus missing.
    let picked: CatalogModelInfo | null = null;
    if (slot.bucket === "3p") {
      const opus = catalog.find((m) => /opus/i.test(m.model));
      const sonnet = catalog.find((m) => /sonnet/i.test(m.model));
      picked =
        degraded && complexity === "simple" && sonnet
          ? sonnet
          : opus ?? pickModelForTier(catalog, tierFromIndex(targetTierIdx));
    } else if (pid === "claude-code" && targetTierIdx === 2) {
      picked =
        catalog.find((m) => /claude-opus-5-5\[1m\]/i.test(m.model)) ??
        catalog.find((m) => /claude-opus-5\[1m\]/i.test(m.model)) ??
        pickModelForTier(catalog, "frontier");
    } else {
      picked = pickModelForTier(catalog, tierFromIndex(targetTierIdx));
    }
    if (!picked) continue;

    // Apply outcome history adjustment (+/- 10 pts, never flips 100-pt priority slots)
    const key = `${pid}/${picked.model}`;
    const stat = outcomeStats.get(key);
    if (stat && stat.passed + stat.failed >= 2) {
      score += Math.max(-10, Math.min(10, Math.round((stat.rate - 0.5) * 20)));
    }

    const safeEffort = clampEffortToSupported(
      desiredEffort || picked.defaultReasoningEffort,
      picked.supportedEfforts,
    );

    scored.push({
      slotId: slot.slotId,
      providerId: pid,
      score,
      regime,
      blocked,
      availableAt,
      excluded,
      degraded,
      redeemed,
      entry: {
        providerId: pid,
        model: picked.model,
        reasoningLevel: safeEffort ?? picked.defaultReasoningEffort ?? "medium",
        permissionMode: args.fallbackPerm ?? null,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);

  // A blocked slot is offered only when nothing else is left, and excluded ones come last.
  const healthyNonExcluded = scored.filter((s) => !s.blocked && !s.excluded);
  const usable = [...healthyNonExcluded, ...scored.filter((s) => !s.blocked && s.excluded)];
  const ordered = usable.length > 0 ? usable : soonestBackFirst(scored);
  const top = ordered[0];
  const anyConservedSkipped =
    scored.some((s) => !s.blocked && s.regime === "conserve") &&
    healthyNonExcluded.length > 0 &&
    top?.regime !== "conserve";

  const reasonParts: string[] = [];
  if (args.requireUncensored) reasonParts.push("uncensored-fallback");
  if (top?.slotId) reasonParts.push(`priority:${top.slotId}`);
  if (top?.redeemed) reasonParts.push("redeem-surplus");
  if (top?.degraded) reasonParts.push("conserve-savings");
  if (shouldPromoteForStruggle) reasonParts.push(`struggle-upgrade+${promoteSteps}`);
  if (excludeSet.size > 0) reasonParts.push(`excluded:${[...excludeSet].join(",")}`);
  if (reasonParts.length === 0) reasonParts.push(`balanced:${complexity}`);

  return {
    candidates: ordered.map((s) => s.entry),
    promotedReasoning: shouldPromoteForStruggle,
    degradedForSavings: Boolean(top?.degraded),
    redeemUpgraded: Boolean(top?.redeemed),
    quotaRouted: anyConservedSkipped,
    pacingRegime: top?.regime ?? "unknown",
    routingReason: reasonParts.join(" · "),
  };
}

/**
 * Adaptive Escalation Ladder + Smart AI Harness & Quota Governor:
 * - Supports full 5-level override hierarchy (Executive GM, All Projects' GM, Per-Project GM,
 *   All Agents defaults, Per-Project Agents custom).
 * - In `auto` mode (when Smart Harness is enabled), NEVER returns an empty candidate list —
 *   always produces a ranked multi-provider failover chain (fixes F1 & F2!).
 * - Respects user `custom` pools first, appending Smart Harness healthy fallbacks afterwards
 *   for emergency resilience when the entire custom pool fails.
 */
export function selectAdaptiveModelCandidates(
  db: ExecutiveCenterDb,
  args: {
    seatId: string;
    projectId: string;
    riskLevel: RiskLevel;
    attemptIndex: number;
    excludeProviderId?: string | null;
    excludeProviderIds?: readonly string[];
    isPriorityTurn?: boolean;
    allowLocalFallback?: boolean;
    isGm?: boolean;
    gmScope?: "executive" | "project";
    stageName?: string;
    subtaskCount?: number;
    loopGuardCount?: number;
    criticRevisionCount?: number;
    requireUncensored?: boolean;
  },
): SmartHarnessSelection {
  const now = Date.now();
  const policy = db.getSmartHarnessPolicy();
  const excludeList = [
    ...(args.excludeProviderIds ?? []),
    ...(args.excludeProviderId ? [args.excludeProviderId] : []),
  ].filter(Boolean);
  const excludeSet = new Set(excludeList);

  const seat = args.seatId ? db.getSeat(args.seatId) : null;

  // If escalated to Cloudroom uncensored after safety refusals, bypass standard pools.
  if (args.requireUncensored) {
    const uncensored = buildSmartHarnessCandidates(db, {
      seatId: args.seatId,
      seatRole: seat?.role,
      projectId: args.projectId,
      riskLevel: args.riskLevel,
      attemptIndex: args.attemptIndex,
      excludeProviderIds: excludeList,
      isPriorityTurn: true,
      isGm: args.isGm,
      gmScope: args.gmScope,
      stageName: args.stageName,
      subtaskCount: args.subtaskCount,
      loopGuardCount: args.loopGuardCount,
      criticRevisionCount: args.criticRevisionCount,
      requireUncensored: true,
      fallbackPerm: seat?.permissionMode ?? null,
    });
    return {
      candidates: uncensored.candidates,
      ignoredChoices: [],
      permissionMode: seat?.permissionMode ?? null,
      source: args.isGm ? (args.gmScope === "project" ? "project_gm_auto" : "exec_gm_auto") : "seat_auto",
      promotedReasoning: uncensored.promotedReasoning,
      degradedForSavings: false,
      redeemUpgraded: uncensored.redeemUpgraded,
      quotaRouted: false,
      localFallbackSuggested: false,
      uncensoredMode: true,
      pacingRegime: uncensored.pacingRegime,
      routingReason: uncensored.routingReason,
    };
  }

  // Resolve exact override tier (GM 3-tier vs Agent 2-tier)
  const spec = args.isGm
    ? db.resolveGmExecutionSpec(args.gmScope ?? "executive", args.projectId || null)
    : (() => {
        const s = db.resolveSeatExecutionSpec(args.seatId, args.projectId);
        return {
          mode: s.choices.length > 0 ? ("custom" as const) : ("auto" as const),
          choices: s.choices,
          ignoredChoices: s.ignoredChoices,
          permissionMode: s.permissionMode,
          poolStrategy: "priority_fallback" as const,
          source: s.source,
        };
      })();

  const healthMap = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
  const isHighRisk = args.riskLevel === "high" || args.riskLevel === "critical";
  const promoteSteps: number = policy.autoUpgradeOnStruggle
    ? args.attemptIndex >= 2
      ? 2
      : args.attemptIndex >= 1 || isHighRisk || (args.loopGuardCount ?? 0) >= 1
        ? 1
        : 0
    : 0;
  const avoidSoftThrottled = !args.isPriorityTurn && !isHighRisk;

  const ignoredNote = describeIgnoredChoices(spec.ignoredChoices);
  const isBlocked = (choice: ModelChoiceEntry): boolean =>
    !getModelAvailability(db, choice, now, healthMap).usable;
  const isSoftThrottled = (providerId: string): boolean => {
    const h = healthMap.get(providerId);
    if (!h) return false;
    if (h.status === "warning") return true;
    return h.usedPercent !== null && h.usedPercent >= 80;
  };

  // AUTO mode -> delegate to Smart AI Harness (fixes F1 & F2 — never empty when providers exist!)
  if (spec.choices.length === 0) {
    const smart = buildSmartHarnessCandidates(db, {
      seatId: args.seatId,
      seatRole: seat?.role ?? (args.isGm ? "General Manager" : ""),
      projectId: args.projectId,
      riskLevel: args.riskLevel,
      attemptIndex: args.attemptIndex,
      excludeProviderIds: excludeList,
      isPriorityTurn: args.isPriorityTurn,
      isGm: args.isGm,
      gmScope: args.gmScope,
      stageName: args.stageName,
      subtaskCount: args.subtaskCount,
      loopGuardCount: args.loopGuardCount,
      criticRevisionCount: args.criticRevisionCount,
      fallbackPerm: spec.permissionMode,
    });
    const localModels = getCachedCapabilities()?.localModels ?? [];
    const allCloudBlocked = smart.candidates.length > 0 && smart.candidates.every(isBlocked);
    return {
      candidates: smart.candidates,
      ignoredChoices: spec.ignoredChoices,
      permissionMode: spec.permissionMode,
      source: spec.source,
      promotedReasoning: smart.promotedReasoning,
      degradedForSavings: smart.degradedForSavings,
      redeemUpgraded: smart.redeemUpgraded,
      quotaRouted: smart.quotaRouted,
      localFallbackSuggested: Boolean(
        args.allowLocalFallback !== false &&
          args.riskLevel === "low" &&
          allCloudBlocked &&
          localModels.length > 0,
      ),
      uncensoredMode: false,
      pacingRegime: smart.pacingRegime,
      routingReason: ignoredNote ? `${smart.routingReason} · ${ignoredNote}` : smart.routingReason,
    };
  }

  // CUSTOM mode -> respect user's pool order first, promote safely within supported efforts,
  // then append healthy Smart Harness providers as emergency fallback (never stranded if pool fails!).
  const healthyFresh: ModelChoiceEntry[] = [];
  const healthyOther: ModelChoiceEntry[] = [];
  const softThrottled: ModelChoiceEntry[] = [];
  const blocked: ModelChoiceEntry[] = [];

  for (const raw of spec.choices) {
    const catalogModel = getCatalogModelsForProvider(raw.providerId).find(
      (m) => m.model === raw.model,
    );
    const promoted = promoteReasoning(raw.reasoningLevel, promoteSteps);
    const reasoningLevel =
      promoteSteps > 0
        ? clampEffortToSupported(promoted, catalogModel?.supportedEfforts ?? []) ?? promoted
        : ownEffort(raw.reasoningLevel, catalogModel);
    const choice: ModelChoiceEntry = { ...raw, reasoningLevel };

    if (isBlocked(choice)) {
      blocked.push(choice);
      continue;
    }
    if (avoidSoftThrottled && isSoftThrottled(choice.providerId)) {
      softThrottled.push(choice);
      continue;
    }
    if (excludeSet.has(choice.providerId)) {
      healthyOther.push(choice);
      continue;
    }
    healthyFresh.push(choice);
  }

  const healthyCustom = [...healthyFresh, ...healthyOther, ...softThrottled];
  const seenKey = new Set([...healthyCustom, ...blocked].map((c) => `${c.providerId}/${c.model}`));
  const emergencyFallbacks: ModelChoiceEntry[] = [];
  // The owner's exclusive list stands behind an own choice even while Smart Harness is off.
  if (policy.enabled || isStrictModelAllowlistActive(policy)) {
    const smartFallback = buildSmartHarnessCandidates(db, {
      seatId: args.seatId,
      seatRole: seat?.role ?? (args.isGm ? "General Manager" : ""),
      projectId: args.projectId,
      riskLevel: args.riskLevel,
      attemptIndex: args.attemptIndex,
      excludeProviderIds: excludeList,
      isPriorityTurn: args.isPriorityTurn,
      isGm: args.isGm,
      gmScope: args.gmScope,
      stageName: args.stageName,
      subtaskCount: args.subtaskCount,
      loopGuardCount: args.loopGuardCount,
      criticRevisionCount: args.criticRevisionCount,
      fallbackPerm: spec.permissionMode,
    });
    for (const c of smartFallback.candidates) {
      const k = `${c.providerId}/${c.model}`;
      if (seenKey.has(k) || excludeSet.has(c.providerId) || isBlocked(c)) continue;
      seenKey.add(k);
      emergencyFallbacks.push(c);
    }
  }

  const finalCandidates =
    healthyCustom.length > 0 || emergencyFallbacks.length > 0
      ? [...healthyCustom, ...emergencyFallbacks]
      : [...blocked];

  const quotaRouted =
    avoidSoftThrottled &&
    softThrottled.length > 0 &&
    healthyFresh.length + healthyOther.length > 0;
  const localModels = getCachedCapabilities()?.localModels ?? [];
  const allCloudBlocked = finalCandidates.every(isBlocked);
  const topChoice = finalCandidates[0];
  const topRegime: ProviderPacingRegime = !topChoice
    ? "unknown"
    : isBlocked(topChoice)
      ? "blocked"
      : healthMap.get(topChoice.providerId)?.pacingRegime ?? "unknown";

  return {
    candidates: finalCandidates,
    ignoredChoices: spec.ignoredChoices,
    permissionMode: spec.permissionMode,
    source: spec.source,
    promotedReasoning: promoteSteps > 0,
    degradedForSavings: false,
    redeemUpgraded: false,
    quotaRouted,
    ownCandidates: healthyCustom.length,
    localFallbackSuggested: Boolean(
      args.allowLocalFallback !== false &&
        args.riskLevel === "low" &&
        allCloudBlocked &&
        localModels.length > 0,
    ),
    uncensoredMode: false,
    pacingRegime: topRegime,
    routingReason: `custom-pool(${spec.source})${emergencyFallbacks.length > 0 ? "+smart-fallback" : ""}${ignoredNote ? ` · ${ignoredNote}` : ""}`,
  };
}

/**
 * Picks an advisory hint naming an alternative healthy provider for Stage 2 Critic
 * so independent review avoids blind spots shared with the Builder provider.
 */
export function selectCrossProviderCriticHint(
  db: ExecutiveCenterDb,
  builderProviderId: string | null | undefined,
): string | null {
  const now = Date.now();
  const policy = db.getSmartHarnessPolicy();
  const listed = isStrictModelAllowlistActive(policy)
    ? new Set(getOrdinaryWorkPlan(policy).map((e) => e.providerId))
    : null;
  const ctrlSynced = db.getUnifiedModelControllerState().cloudroomConfigSynced;
  const candidates = db.listProviderHealth().filter((h) => {
    if (h.providerId === builderProviderId) return false;
    if (listed) {
      if (!listed.has(h.providerId)) return false;
    } else {
      if (h.providerId === "uncensored") return false;
      if (h.providerId === "cloudroom-agent" && !policy.allowCloudCreditsForStandardTasks) return false;
      if (ctrlSynced && h.enabledInCloudroom === false) return false;
    }
    if (!getModelAvailability(db, { providerId: h.providerId }, now).usable) return false;
    return (
      h.providerId === "acp-antigravity" || h.usedPercent === null || h.usedPercent < 90
    );
  });
  return candidates[0]?.providerId ?? null;
}
