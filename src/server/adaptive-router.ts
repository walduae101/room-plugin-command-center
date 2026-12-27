import type {
  ModelChoiceEntry,
  ProviderHealthEntry,
  ProviderPacingRegime,
  RiskLevel,
} from "../shared/ui-model";
import { getCachedCapabilities } from "./capability-registry";
import type { CommandCenterDb } from "./db";
import {
  STANDARD_PROVIDER_FALLBACK_ORDER,
  getCachedTelemetry,
  getCatalogModelsForProvider,
  type CatalogModelInfo,
  type ModelTier,
} from "./provider-telemetry";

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
  if (cur === "ultra" || cur === "ultracode") return level!;
  const idx = REASONING_LADDER.indexOf(cur as (typeof REASONING_LADDER)[number]);
  if (idx === -1) return "high";
  return REASONING_LADDER[Math.min(REASONING_LADDER.length - 1, idx + steps)]!;
}

export function clampEffortToSupported(
  desired: string | undefined | null,
  supportedEfforts: readonly string[],
): string | null {
  if (supportedEfforts.length === 0) return null;
  const clean = (desired ?? "").toLowerCase().trim();
  if (clean && supportedEfforts.includes(clean)) return clean;
  if (!clean) return supportedEfforts[Math.min(1, supportedEfforts.length - 1)]!;
  // Map ladder indices to nearest supported effort (never emit unsupported effort -> avoids HTTP 400).
  const targetIdx = REASONING_LADDER.indexOf(clean as (typeof REASONING_LADDER)[number]);
  if (targetIdx === -1) return supportedEfforts[supportedEfforts.length - 1]!;
  let best = supportedEfforts[0]!;
  let bestDist = Infinity;
  for (const cand of supportedEfforts) {
    const cIdx = REASONING_LADDER.indexOf(cand as (typeof REASONING_LADDER)[number]);
    const dist = cIdx === -1 ? 99 : Math.abs(cIdx - targetIdx);
    if (dist < bestDist || (dist === bestDist && cIdx <= targetIdx)) {
      best = cand;
      bestDist = dist;
    }
  }
  return best;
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

function resolveCandidateProviders(
  healthMap: Map<string, ProviderHealthEntry>,
  requireUncensored: boolean,
): string[] {
  if (requireUncensored) {
    return ["uncensored"];
  }
  const telemetry = getCachedTelemetry();
  const readyIds =
    telemetry && telemetry.readyProviderIds.length > 0
      ? new Set(telemetry.readyProviderIds)
      : null;

  const pool = new Set<string>();
  for (const pid of STANDARD_PROVIDER_FALLBACK_ORDER) {
    if (readyIds && !readyIds.has(pid)) continue;
    pool.add(pid);
  }
  // Ensure we also consider healthy providers already recorded in DB (e.g. unit tests)
  for (const [pid, h] of healthMap.entries()) {
    if (pid === "uncensored") continue;
    if (h.ready === false) continue;
    if (STANDARD_PROVIDER_FALLBACK_ORDER.includes(pid)) {
      pool.add(pid);
    }
  }
  if (pool.size === 0) {
    for (const pid of STANDARD_PROVIDER_FALLBACK_ORDER) pool.add(pid);
  }
  return [...pool];
}

export type SmartHarnessSelection = {
  candidates: ModelChoiceEntry[];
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
  localFallbackSuggested: boolean;
  uncensoredMode: boolean;
  pacingRegime: ProviderPacingRegime;
  routingReason: string;
};

export function buildSmartHarnessCandidates(
  db: CommandCenterDb,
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
  const complexity = classifyTaskComplexity({
    riskLevel: args.riskLevel,
    seatRole: args.seatRole,
    isGm: args.isGm,
    gmScope: args.gmScope,
    stageName: args.stageName,
    subtaskCount: args.subtaskCount,
    attemptIndex: args.attemptIndex,
    loopGuardCount: args.loopGuardCount,
    criticRevisionCount: args.criticRevisionCount,
  });

  const isStruggling =
    args.attemptIndex >= 1 ||
    (args.loopGuardCount ?? 0) >= 1 ||
    (args.criticRevisionCount ?? 0) >= 1;
  const shouldPromoteForStruggle =
    policy.enabled && policy.autoUpgradeOnStruggle && isStruggling;
  const promoteSteps = shouldPromoteForStruggle
    ? args.attemptIndex >= 2 || (args.criticRevisionCount ?? 0) >= 1
      ? 2
      : 1
    : 0;

  const providerIds = resolveCandidateProviders(healthMap, Boolean(args.requireUncensored));
  const scored: Array<{
    providerId: string;
    score: number;
    regime: ProviderPacingRegime;
    blocked: boolean;
    excluded: boolean;
    entry: ModelChoiceEntry;
    degraded: boolean;
    redeemed: boolean;
  }> = [];

  for (const pid of providerIds) {
    const h = healthMap.get(pid);
    // Multi-account aware scoring: evaluate the best usable sibling account when enabled.
    const multiUsable =
      policy.autoSwitchAccounts && h?.accounts && h.accounts.length > 1
        ? h.accounts.filter((a) => a.usable && a.pacingRegime !== "blocked" && !(a.limitedUntilMs && a.limitedUntilMs > now))
        : [];
    const bestMultiAcc =
      multiUsable.length > 0
        ? [...multiUsable].sort((a, b) => {
            const sa =
              (policy.autoRedeemSurplus && a.pacingRegime === "redeem_surplus" ? 50 : 0) +
              (a.remainingPct ?? 70) -
              (a.pacingRegime === "conserve" ? 20 : 0);
            const sb =
              (policy.autoRedeemSurplus && b.pacingRegime === "redeem_surplus" ? 50 : 0) +
              (b.remainingPct ?? 70) -
              (b.pacingRegime === "conserve" ? 20 : 0);
            return sb - sa;
          })[0]!
        : null;
    const blocked =
      bestMultiAcc !== null
        ? false
        : !db.isProviderHealthy(pid, now) || h?.pacingRegime === "blocked";
    const excluded = excludeSet.has(pid);
    const regime: ProviderPacingRegime = bestMultiAcc?.pacingRegime ?? h?.pacingRegime ?? "unknown";
    const remainingPct =
      bestMultiAcc?.remainingPct !== null && bestMultiAcc?.remainingPct !== undefined
        ? bestMultiAcc.remainingPct
        : h?.remainingPct !== null && h?.remainingPct !== undefined
          ? h.remainingPct
          : h?.usedPercent !== null && h?.usedPercent !== undefined
            ? Math.max(0, 100 - h.usedPercent)
            : 70;

    let score = roleAffinityBonus(pid, args.seatRole ?? "", Boolean(args.isGm));
    if (blocked) score -= 500;
    if (excluded) score -= 200;

    if (policy.enabled) {
      if (regime === "redeem_surplus" && policy.autoRedeemSurplus) score += 45;
      if (regime === "conserve") score -= 25;
      score += Math.round((remainingPct / 100) * 20);
    }

    const catalog = getCatalogModelsForProvider(pid).filter((m) =>
      args.requireUncensored ? m.isUncensored : !m.isUncensored,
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
        targetTierIdx = Math.min(2, targetTierIdx + 1);
        desiredEffort = promoteReasoning(desiredEffort, promoteSteps);
      }
    }

    const picked = pickModelForTier(catalog, tierFromIndex(targetTierIdx));
    if (!picked) continue;

    // Apply outcome history adjustment (+/- 10 pts)
    const key = `${pid}/${picked.model}`;
    const stat = outcomeStats.get(key);
    if (stat && stat.passed + stat.failed >= 2) {
      score += Math.round((stat.rate - 0.5) * 20);
    }

    const safeEffort = clampEffortToSupported(
      desiredEffort || picked.defaultReasoningEffort,
      picked.supportedEfforts,
    );

    scored.push({
      providerId: pid,
      score,
      regime,
      blocked,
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

  const healthyNonExcluded = scored.filter((s) => !s.blocked && !s.excluded);
  const top = healthyNonExcluded[0] ?? scored[0];
  const anyConservedSkipped =
    scored.some((s) => !s.blocked && s.regime === "conserve") &&
    healthyNonExcluded.length > 0 &&
    top?.regime !== "conserve";

  const reasonParts: string[] = [];
  if (args.requireUncensored) reasonParts.push("uncensored-fallback");
  if (top?.redeemed) reasonParts.push("redeem-surplus");
  if (top?.degraded) reasonParts.push("conserve-savings");
  if (shouldPromoteForStruggle) reasonParts.push(`struggle-upgrade+${promoteSteps}`);
  if (excludeSet.size > 0) reasonParts.push(`excluded:${[...excludeSet].join(",")}`);
  if (reasonParts.length === 0) reasonParts.push(`balanced:${complexity}`);

  // Prefer non-blocked candidates first; keep blocked only as absolute last resort when nothing else exists.
  const ordered = healthyNonExcluded.length > 0
    ? [...healthyNonExcluded, ...scored.filter((s) => !s.blocked && s.excluded)]
    : scored;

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
  db: CommandCenterDb,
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

  const isBlocked = (providerId: string): boolean => !db.isProviderHealthy(providerId, now);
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
    const allCloudBlocked =
      smart.candidates.length > 0 &&
      smart.candidates.every((c) => isBlocked(c.providerId));
    return {
      candidates: smart.candidates,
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
      routingReason: smart.routingReason,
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
    const desiredEffort =
      promoteSteps > 0 ? promoteReasoning(raw.reasoningLevel, promoteSteps) : raw.reasoningLevel;
    const clampedEffort =
      catalogModel && catalogModel.supportedEfforts.length > 0
        ? clampEffortToSupported(desiredEffort, catalogModel.supportedEfforts) ??
          raw.reasoningLevel
        : desiredEffort;
    const choice: ModelChoiceEntry = { ...raw, reasoningLevel: clampedEffort };

    if (isBlocked(choice.providerId)) {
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

  const orderedCustom = [...healthyFresh, ...healthyOther, ...softThrottled, ...blocked];
  const seenKey = new Set(orderedCustom.map((c) => `${c.providerId}/${c.model}`));
  const emergencyFallbacks: ModelChoiceEntry[] = [];
  if (policy.enabled) {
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
      if (!seenKey.has(k) && !excludeSet.has(c.providerId) && !isBlocked(c.providerId)) {
        seenKey.add(k);
        emergencyFallbacks.push(c);
      }
    }
  }

  const quotaRouted =
    avoidSoftThrottled &&
    softThrottled.length > 0 &&
    healthyFresh.length + healthyOther.length > 0;
  const localModels = getCachedCapabilities()?.localModels ?? [];
  const allCloudBlocked =
    healthyFresh.length + healthyOther.length + softThrottled.length === 0;
  const topProvider = (orderedCustom[0] ?? emergencyFallbacks[0])?.providerId;
  const topRegime = topProvider ? healthMap.get(topProvider)?.pacingRegime ?? "unknown" : "unknown";

  return {
    candidates: [...orderedCustom, ...emergencyFallbacks],
    permissionMode: spec.permissionMode,
    source: spec.source,
    promotedReasoning: promoteSteps > 0,
    degradedForSavings: false,
    redeemUpgraded: false,
    quotaRouted,
    localFallbackSuggested: Boolean(
      args.allowLocalFallback !== false &&
        args.riskLevel === "low" &&
        allCloudBlocked &&
        localModels.length > 0,
    ),
    uncensoredMode: false,
    pacingRegime: topRegime,
    routingReason: `custom-pool(${spec.source})${emergencyFallbacks.length > 0 ? "+smart-fallback" : ""}`,
  };
}

/**
 * Picks an advisory hint naming an alternative healthy provider for Stage 2 Critic
 * so independent review avoids blind spots shared with the Builder provider.
 */
export function selectCrossProviderCriticHint(
  db: CommandCenterDb,
  builderProviderId: string | null | undefined,
): string | null {
  const now = Date.now();
  const candidates = db
    .listProviderHealth()
    .filter(
      (h) =>
        h.providerId !== "uncensored" &&
        h.providerId !== builderProviderId &&
        db.isProviderHealthy(h.providerId, now) &&
        (h.usedPercent === null || h.usedPercent < 90),
    );
  return candidates[0]?.providerId ?? null;
}
