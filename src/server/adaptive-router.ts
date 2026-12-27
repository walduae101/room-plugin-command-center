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
  computeAntigravityBucketPacing,
  getCachedTelemetry,
  getCatalogModelsForProvider,
  isAntigravity3pModel,
  isAntigravity3pWindow,
  isCloudCreditsBilledModel,
  isFreeUnlimitedModel,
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

function isProviderReadyInTelemetry(
  pid: string,
  healthMap: Map<string, ProviderHealthEntry>,
): boolean {
  const h = healthMap.get(pid);
  if (h?.ready === false) return false;
  const telemetry = getCachedTelemetry();
  if (telemetry && telemetry.readyProviderIds.length > 0) {
    if (telemetry.readyProviderIds.includes(pid)) return true;
    // Allow providers explicitly seeded as ready/healthy in DB (e.g. unit tests) only if not marked ready=false.
    if (h) return true;
    return false;
  }
  return true;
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
  healthMap: Map<string, ProviderHealthEntry>,
  requireUncensored: boolean,
  allowCloudCreditsForStandardTasks: boolean,
): PrioritySlotDef[] {
  if (requireUncensored) {
    return [{ slotId: "uncensored", providerId: "uncensored", slotBase: 1000 }];
  }
  const slots: PrioritySlotDef[] = [
    { slotId: "chatgpt", providerId: "codex", slotBase: 1000 },
    { slotId: "claude", providerId: "claude-code", slotBase: 900 },
    { slotId: "antigravity:1p", providerId: "acp-antigravity", slotBase: 800, bucket: "1p" },
    { slotId: "antigravity:3p", providerId: "acp-antigravity", slotBase: 700, bucket: "3p" },
    { slotId: "unlimited_free", providerId: "acp-opencode", slotBase: 200, freeOnly: true },
  ];
  if (allowCloudCreditsForStandardTasks) {
    slots.push({
      slotId: "cloudroom_credits",
      providerId: "cloudroom-agent",
      slotBase: 100,
      cloudCreditsFallback: true,
    });
  }
  return slots.filter((s) => isProviderReadyInTelemetry(s.providerId, healthMap));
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

  const slots = resolvePrioritySlots(
    healthMap,
    Boolean(args.requireUncensored),
    Boolean(policy.allowCloudCreditsForStandardTasks),
  );
  const scored: Array<{
    slotId: string;
    providerId: string;
    score: number;
    regime: ProviderPacingRegime;
    blocked: boolean;
    excluded: boolean;
    entry: ModelChoiceEntry;
    degraded: boolean;
    redeemed: boolean;
  }> = [];

  for (const slot of slots) {
    const pid = slot.providerId;
    const h = healthMap.get(pid);
    const has3pWindows =
      slot.bucket !== undefined && (h?.windows ?? []).some((w) => isAntigravity3pWindow(w.label));
    // Multi-account aware scoring: evaluate the best usable sibling account when enabled.
    const multiUsable =
      !slot.bucket &&
      policy.autoSwitchAccounts &&
      h?.accounts &&
      h.accounts.length > 1
        ? h.accounts.filter(
            (a) =>
              a.usable &&
              a.pacingRegime !== "blocked" &&
              !(a.limitedUntilMs && a.limitedUntilMs > now),
          )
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

    let blocked: boolean;
    let regime: ProviderPacingRegime;
    let remainingPct: number;

    if (slot.bucket && pid === "acp-antigravity") {
      const bp = computeAntigravityBucketPacing(
        h?.windows ?? [],
        h?.status ?? "unknown",
        h?.status === "blocked" ? h.resetsAtMs : null,
        policy,
        slot.bucket,
        now,
      );
      blocked =
        h?.ready === false ||
        bp.effectiveStatus === "blocked" ||
        (!has3pWindows && !db.isProviderHealthy(pid, now));
      regime = bp.pacingRegime;
      remainingPct = bp.remainingPct ?? 70;
    } else {
      blocked =
        bestMultiAcc !== null
          ? false
          : !db.isProviderHealthy(pid, now) || h?.pacingRegime === "blocked";
      regime = bestMultiAcc?.pacingRegime ?? h?.pacingRegime ?? "unknown";
      remainingPct =
        bestMultiAcc?.remainingPct !== null && bestMultiAcc?.remainingPct !== undefined
          ? bestMultiAcc.remainingPct
          : h?.remainingPct !== null && h?.remainingPct !== undefined
            ? h.remainingPct
            : h?.usedPercent !== null && h?.usedPercent !== undefined
              ? Math.max(0, 100 - h.usedPercent)
              : 70;
    }

    const excluded = excludeSet.has(pid) || excludeSet.has(slot.slotId);
    let score = slot.slotBase;
    if (blocked) score -= 1000;
    if (excluded) score -= 400;

    if (policy.enabled && slot.slotBase >= 700) {
      if (regime === "redeem_surplus" && policy.autoRedeemSurplus) score += 150;
      if (regime === "conserve") score -= 25;
      score += Math.round((remainingPct / 100) * 15);
    }

    const rawCatalog = getCatalogModelsForProvider(pid).filter((m) =>
      args.requireUncensored ? m.isUncensored : !m.isUncensored,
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
        targetTierIdx = Math.min(2, targetTierIdx + 1);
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
  const top = healthyNonExcluded[0] ?? scored.find((s) => !s.blocked) ?? scored[0];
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

  // Strict rule: never fall back to blocked slots when any healthy slot exists;
  // keep excluded healthy slots behind non-excluded healthy slots.
  const ordered =
    healthyNonExcluded.length > 0
      ? [...healthyNonExcluded, ...scored.filter((s) => !s.blocked && s.excluded)]
      : scored.some((s) => !s.blocked)
        ? scored.filter((s) => !s.blocked)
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
    if (!policy.allowCloudCreditsForStandardTasks && raw.providerId === "cloudroom-agent") {
      continue;
    }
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

    const h = healthMap.get(choice.providerId);
    if (h?.ready === false) {
      continue;
    }
    if (choice.providerId === "acp-antigravity" && (h?.windows ?? []).some((w) => isAntigravity3pWindow(w.label))) {
      const bucket = isAntigravity3pModel(choice.model) ? "3p" : "1p";
      const bp = computeAntigravityBucketPacing(
        h?.windows ?? [],
        h?.status ?? "unknown",
        h?.status === "blocked" ? h.resetsAtMs : null,
        policy,
        bucket,
        now,
      );
      if (bp.effectiveStatus === "blocked") {
        blocked.push(choice);
        continue;
      }
    } else if (isBlocked(choice.providerId)) {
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
      if (seenKey.has(k) || excludeSet.has(c.providerId) || isBlocked(c.providerId)) {
        continue;
      }
      const ch = healthMap.get(c.providerId);
      if (ch?.ready === false) {
        continue;
      }
      if (
        c.providerId === "acp-antigravity" &&
        (ch?.windows ?? []).some((w) => isAntigravity3pWindow(w.label))
      ) {
        const bp = computeAntigravityBucketPacing(
          ch?.windows ?? [],
          ch?.status ?? "unknown",
          ch?.status === "blocked" ? ch.resetsAtMs : null,
          policy,
          isAntigravity3pModel(c.model) ? "3p" : "1p",
          now,
        );
        if (bp.effectiveStatus === "blocked") {
          continue;
        }
      }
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
  const allCloudBlocked =
    finalCandidates.length > 0
      ? finalCandidates.every((c) => {
          const ch = healthMap.get(c.providerId);
          if (ch?.ready === false) return true;
          if (
            c.providerId === "acp-antigravity" &&
            (ch?.windows ?? []).some((w) => isAntigravity3pWindow(w.label))
          ) {
            const bp = computeAntigravityBucketPacing(
              ch?.windows ?? [],
              ch?.status ?? "unknown",
              ch?.status === "blocked" ? ch.resetsAtMs : null,
              policy,
              isAntigravity3pModel(c.model) ? "3p" : "1p",
              now,
            );
            return bp.effectiveStatus === "blocked";
          }
          return isBlocked(c.providerId);
        })
      : healthyCustom.length === 0;
  const topProvider = finalCandidates[0]?.providerId;
  const topRegime = topProvider ? healthMap.get(topProvider)?.pacingRegime ?? "unknown" : "unknown";

  return {
    candidates: finalCandidates,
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
  const policy = db.getSmartHarnessPolicy();
  const allowCredits = Boolean(policy.allowCloudCreditsForStandardTasks);
  const candidates = db
    .listProviderHealth()
    .filter((h) => {
      if (h.providerId === "uncensored") return false;
      if (!allowCredits && h.providerId === "cloudroom-agent") return false;
      if (h.ready === false) return false;
      if (h.providerId === builderProviderId) return false;
      if (!db.isProviderHealthy(h.providerId, now)) return false;
      if (
        h.providerId === "acp-antigravity" &&
        (h.windows ?? []).some((w) => isAntigravity3pWindow(w.label))
      ) {
        const p3 = computeAntigravityBucketPacing(h.windows ?? [], h.status, null, policy, "3p", now);
        const p1 = computeAntigravityBucketPacing(h.windows ?? [], h.status, null, policy, "1p", now);
        return p3.effectiveStatus !== "blocked" || p1.effectiveStatus !== "blocked";
      }
      return h.usedPercent === null || h.usedPercent < 90;
    });
  return candidates[0]?.providerId ?? null;
}
