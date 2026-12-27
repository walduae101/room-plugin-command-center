import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  formatPrioritySlotLabel,
  prioritySlotProviderId,
  resolveDisplayPriorityOrder,
  type ProviderHealthEntry,
  type UnifiedModelControllerState,
} from "../shared/ui-model";
import type { CommandCenterDb } from "./db";
import {
  computeAntigravityBucketPacing,
  getCachedTelemetry,
  getCatalogModelsForProvider,
  isAntigravity3pModel,
  isAntigravity3pWindow,
  isCloudCreditsBilledModel,
  isFreeUnlimitedModel,
} from "./provider-telemetry";

export type EffectivePrioritySlot = {
  slotId: string;
  providerId: string;
  bucket?: "1p" | "3p";
  freeOnly?: boolean;
  cloudCreditsFallback?: boolean;
  rank: number; // 1-based
};

function isProviderReadyForController(
  pid: string,
  healthMap: Map<string, ProviderHealthEntry>,
): boolean {
  const h = healthMap.get(pid);
  if (h?.ready === false) return false;
  const tel = getCachedTelemetry();
  if (tel && tel.readyProviderIds.length > 0) {
    if (tel.readyProviderIds.includes(pid)) return true;
    if (h) return true;
    return false;
  }
  return true;
}

/**
 * Single source of truth for standard or uncensored routing priority slots across
 * adaptive-router, AI critic, orchestrator rotation, and Cloudroom + New Thread sync.
 */
export function resolveEffectivePrioritySlots(
  db: CommandCenterDb,
  opts?: { requireUncensored?: boolean },
): EffectivePrioritySlot[] {
  const policy = db.getSmartHarnessPolicy();
  const ctrl = db.getUnifiedModelControllerState();
  const healthList = db.listProviderHealth();
  const healthMap = new Map(healthList.map((h) => [h.providerId, h]));

  if (opts?.requireUncensored) {
    if (!policy.uncensoredEscalationEnabled || !policy.allowCloudCreditsForUncensored) {
      return [];
    }
    if (!isProviderReadyForController("uncensored", healthMap)) {
      return [];
    }
    return [{ slotId: "uncensored", providerId: "uncensored", rank: 1 }];
  }

  const orderedSlotIds = resolveDisplayPriorityOrder(policy, ctrl, healthList);
  const slots: EffectivePrioritySlot[] = [];
  let rank = 1;
  for (const slotId of orderedSlotIds) {
    const providerId = prioritySlotProviderId(slotId);
    if (providerId === "uncensored") continue;
    if (providerId === "cloudroom-agent" && !policy.allowCloudCreditsForStandardTasks) {
      continue;
    }
    if (!isProviderReadyForController(providerId, healthMap)) continue;
    const bucket: "1p" | "3p" | undefined =
      slotId === "acp-antigravity:1p"
        ? "1p"
        : slotId === "acp-antigravity:3p"
          ? "3p"
          : undefined;
    slots.push({
      slotId,
      providerId,
      ...(bucket ? { bucket } : {}),
      ...(providerId === "acp-opencode" ? { freeOnly: true } : {}),
      ...(providerId === "cloudroom-agent" ? { cloudCreditsFallback: true } : {}),
      rank: rank++,
    });
  }
  return slots;
}

export function computeDynamicPriorityRank(
  db: CommandCenterDb,
  providerId: string,
  model?: string | null,
): number {
  const slots = resolveEffectivePrioritySlots(db);
  for (const slot of slots) {
    if (slot.providerId !== providerId) continue;
    if (slot.bucket === "3p") {
      if (isAntigravity3pModel(model)) return slot.rank;
      continue;
    }
    if (slot.bucket === "1p") {
      if (!isAntigravity3pModel(model)) return slot.rank;
      continue;
    }
    return slot.rank;
  }
  // Fallback if provider is present under another bucket or unlisted
  const anyMatch = slots.find((s) => s.providerId === providerId);
  return anyMatch ? anyMatch.rank : 99;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Builds a strict `AppSettingsUpdate` payload (matching `appSettingsUpdateSchema`
 * in `@cloudroom-dev/plugin-sdk`, stripping extra host-only fields like `liteMode`).
 */
export function buildSafeGeneralSettingsUpdate(
  rawGeneralSettings: Record<string, unknown>,
  overrides: { defaultProviderId: string | null },
): Record<string, unknown> | null {
  const reqBool = (k: string): boolean | null =>
    typeof rawGeneralSettings[k] === "boolean" ? (rawGeneralSettings[k] as boolean) : null;

  const machineGitCredentialsEnabled = reqBool("machineGitCredentialsEnabled");
  const showDiagnosticEvents = reqBool("showDiagnosticEvents");
  const showKeyboardHints = reqBool("showKeyboardHints");
  const steerActiveThreadOnEnter = reqBool("steerActiveThreadOnEnter");
  const streamerMode = reqBool("streamerMode");
  const telemetryEnabled = reqBool("telemetryEnabled");
  const managedBranchPrefix = rawGeneralSettings.managedBranchPrefix;
  const defaultMachineAccess = rawGeneralSettings.defaultMachineAccess;
  const machineServerUrl = rawGeneralSettings.machineServerUrl;

  if (
    machineGitCredentialsEnabled === null ||
    showDiagnosticEvents === null ||
    showKeyboardHints === null ||
    steerActiveThreadOnEnter === null ||
    streamerMode === null ||
    telemetryEnabled === null ||
    typeof managedBranchPrefix !== "string" ||
    !(defaultMachineAccess === null || typeof defaultMachineAccess === "string") ||
    !(machineServerUrl === null || typeof machineServerUrl === "string")
  ) {
    return null;
  }

  const out: Record<string, unknown> = {
    defaultMachineAccess,
    defaultProviderId: overrides.defaultProviderId,
    machineGitCredentialsEnabled,
    machineServerUrl,
    managedBranchPrefix,
    showDiagnosticEvents,
    showKeyboardHints,
    steerActiveThreadOnEnter,
    streamerMode,
    telemetryEnabled,
  };

  const optionalBools = [
    "agentQuestionsEnabled",
    "autoSaveUploadsToCloud",
    "bugReportsEnabled",
    "cloudroomInferenceEnabled",
    "collapseFinishedTurns",
    "commandGuardEnabled",
    "macCommandReviewEnabled",
    "neverStopAutoReturn",
    "neverStopEnabled",
    "showUnhandledProviderEvents",
    "stripAiCoAuthorsEnabled",
    "systemPromptEnabled",
  ] as const;
  for (const k of optionalBools) {
    if (typeof rawGeneralSettings[k] === "boolean") out[k] = rawGeneralSettings[k];
  }

  const optionalStringArrays = [
    "customProviderOrder",
    "hiddenProviderIds",
    "providerAutoUpdate",
    "providerOrder",
  ] as const;
  for (const k of optionalStringArrays) {
    if (Array.isArray(rawGeneralSettings[k])) {
      out[k] = (rawGeneralSettings[k] as unknown[]).filter(
        (x): x is string => typeof x === "string",
      );
    }
  }

  if (
    rawGeneralSettings.codexContextWindow === null ||
    (typeof rawGeneralSettings.codexContextWindow === "number" &&
      Number.isFinite(rawGeneralSettings.codexContextWindow))
  ) {
    out.codexContextWindow = rawGeneralSettings.codexContextWindow;
  }
  if (typeof rawGeneralSettings.neverStopModel === "string") {
    out.neverStopModel = rawGeneralSettings.neverStopModel;
  }
  if (isRecord(rawGeneralSettings.providerCompletedTurnDisplay)) {
    const clean: Record<string, "collapse" | "flat"> = {};
    for (const [k, v] of Object.entries(rawGeneralSettings.providerCompletedTurnDisplay)) {
      if (v === "collapse" || v === "flat") clean[k] = v;
    }
    out.providerCompletedTurnDisplay = clean;
  }
  return out;
}

export function extractCloudroomProviderConfig(configObj: unknown): {
  generalSettings: Record<string, unknown> | null;
  hiddenProviderIds: string[];
  pickerOrderIds: string[];
  defaultProviderId: string | null;
} {
  if (!isRecord(configObj) || !isRecord(configObj.generalSettings)) {
    return {
      generalSettings: null,
      hiddenProviderIds: [],
      pickerOrderIds: [],
      defaultProviderId: null,
    };
  }
  const gs = configObj.generalSettings;
  const hiddenProviderIds = Array.isArray(gs.hiddenProviderIds)
    ? gs.hiddenProviderIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const customOrder = Array.isArray(gs.customProviderOrder)
    ? gs.customProviderOrder.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const fallbackOrder = Array.isArray(gs.providerOrder)
    ? gs.providerOrder.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const pickerOrderIds = customOrder.length > 0 ? customOrder : fallbackOrder;
  const defaultProviderId =
    typeof gs.defaultProviderId === "string" && gs.defaultProviderId.trim()
      ? gs.defaultProviderId.trim()
      : null;
  return {
    generalSettings: gs,
    hiddenProviderIds: [...new Set(hiddenProviderIds)],
    pickerOrderIds: [...new Set(pickerOrderIds)],
    defaultProviderId,
  };
}

function isSlotCurrentlyHealthy(
  db: CommandCenterDb,
  slot: EffectivePrioritySlot,
  healthMap: Map<string, ProviderHealthEntry>,
  now: number,
): boolean {
  const policy = db.getSmartHarnessPolicy();
  const h = healthMap.get(slot.providerId);
  if (h?.ready === false) return false;
  if (slot.bucket && slot.providerId === "acp-antigravity") {
    const has3p = (h?.windows ?? []).some((w) => isAntigravity3pWindow(w.label));
    if (has3p) {
      const bp = computeAntigravityBucketPacing(
        h?.windows ?? [],
        h?.status ?? "unknown",
        h?.status === "blocked" ? h.resetsAtMs : null,
        policy,
        slot.bucket,
        now,
      );
      return bp.effectiveStatus !== "blocked";
    }
  }
  return db.isProviderHealthy(slot.providerId, now);
}

function pickRecommendedModelForSlot(
  slot: EffectivePrioritySlot,
  allowCloudCreditsForStandardTasks: boolean,
): string | null {
  const rawCatalog = getCatalogModelsForProvider(slot.providerId).filter(
    (m) => !m.isUncensored,
  );
  if (slot.freeOnly) {
    const free = rawCatalog.filter(
      (m) =>
        !isCloudCreditsBilledModel(m.providerId, m.model, m.creditsPer1M) &&
        (m.isFreeUnlimited === true ||
          isFreeUnlimitedModel(m.providerId, m.model, m.displayName, undefined, m.creditsPer1M)),
    );
    return (
      free.find((m) => m.model.toLowerCase() === "opencode/big-pickle")?.model ??
      free[0]?.model ??
      rawCatalog[0]?.model ??
      null
    );
  }
  const filtered =
    slot.bucket === "1p"
      ? rawCatalog.filter((m) => !isAntigravity3pModel(m.model))
      : slot.bucket === "3p"
        ? rawCatalog.filter((m) => isAntigravity3pModel(m.model))
        : rawCatalog.filter(
            (m) =>
              slot.cloudCreditsFallback ||
              allowCloudCreditsForStandardTasks ||
              !isCloudCreditsBilledModel(m.providerId, m.model, m.creditsPer1M),
          );
  if (slot.bucket === "3p") {
    return (
      filtered.find((m) => /opus/i.test(m.model))?.model ??
      filtered.find((m) => m.isDefault)?.model ??
      filtered[0]?.model ??
      null
    );
  }
  return (
    filtered.find((m) => m.isDefault)?.model ??
    filtered.find((m) => m.tier === "frontier")?.model ??
    filtered[0]?.model ??
    null
  );
}

/**
 * Synchronizes Cloudroom's active/hidden agents & picker order into `provider_health`,
 * computes the single effective healthy model/provider across the priority ladder,
 * and updates Cloudroom's global `generalSettings.defaultProviderId` so `+ New Thread`
 * immediately defaults to the next healthy fallback (and returns automatically on recovery).
 */
export async function syncUnifiedModelController(
  room: RoomPluginApi,
  db: CommandCenterDb,
  opts?: {
    now?: number;
    forceSettingsSync?: boolean;
    preloadedConfig?: unknown;
  },
): Promise<UnifiedModelControllerState> {
  const now = opts?.now ?? Date.now();
  const policy = db.getSmartHarnessPolicy();
  const prevState = db.getUnifiedModelControllerState();

  let rawConfig = opts?.preloadedConfig;
  if (rawConfig === undefined && typeof room.sdk?.system?.config === "function") {
    try {
      rawConfig = await room.sdk.system.config();
    } catch {
      rawConfig = null;
    }
  }

  const parsedCfg = extractCloudroomProviderConfig(rawConfig);
  const hasCloudroomCfg = parsedCfg.generalSettings !== null;

  let activeCloudroomProviderIds = prevState.activeCloudroomProviderIds;
  let hiddenCloudroomProviderIds = prevState.hiddenCloudroomProviderIds;
  let cloudroomConfigSynced = prevState.cloudroomConfigSynced;
  let cloudroomDefaultProviderId = prevState.cloudroomDefaultProviderId;

  if (hasCloudroomCfg) {
    cloudroomConfigSynced = true;
    hiddenCloudroomProviderIds = parsedCfg.hiddenProviderIds;
    cloudroomDefaultProviderId = parsedCfg.defaultProviderId;
    const hiddenSet = new Set(parsedCfg.hiddenProviderIds);
    const existingHealth = db.listProviderHealth();
    const active: string[] = [];
    const seen = new Set<string>();
    for (const pid of parsedCfg.pickerOrderIds) {
      if (!hiddenSet.has(pid) && !seen.has(pid)) {
        seen.add(pid);
        active.push(pid);
      }
    }
    for (const h of existingHealth) {
      if (h.ready !== false && !hiddenSet.has(h.providerId) && !seen.has(h.providerId)) {
        seen.add(h.providerId);
        active.push(h.providerId);
      }
    }
    activeCloudroomProviderIds = active;

    // Persist enabled_in_cloudroom & picker_order back onto provider_health rows.
    const orderMap = new Map<string, number>();
    parsedCfg.pickerOrderIds.forEach((pid, idx) => orderMap.set(pid, idx));
    let nextFallbackOrder = parsedCfg.pickerOrderIds.length;
    for (const h of existingHealth) {
      const enabled = !hiddenSet.has(h.providerId);
      const order = orderMap.has(h.providerId)
        ? orderMap.get(h.providerId)!
        : enabled
          ? nextFallbackOrder++
          : null;
      if (h.enabledInCloudroom !== enabled || h.pickerOrder !== order) {
        db.upsertProviderHealth({
          providerId: h.providerId,
          status: h.status,
          reason: h.reason,
          updatedAt: h.updatedAt || now,
          enabledInCloudroom: enabled,
          pickerOrder: order,
        });
      }
    }
  }

  // Persist preliminary sync state so resolveEffectivePrioritySlots sees fresh active list.
  db.setUnifiedModelControllerState({
    cloudroomConfigSynced,
    activeCloudroomProviderIds,
    hiddenCloudroomProviderIds,
    cloudroomDefaultProviderId,
  });

  const healthList = db.listProviderHealth();
  const healthMap = new Map(healthList.map((h) => [h.providerId, h]));
  const slots = resolveEffectivePrioritySlots(db);
  const plannedSlot = slots[0] ?? null;
  const effectiveSlot =
    slots.find((s) => isSlotCurrentlyHealthy(db, s, healthMap, now)) ?? plannedSlot;
  const effectiveProviderId = effectiveSlot?.providerId ?? null;
  const effectiveModel = effectiveSlot
    ? pickRecommendedModelForSlot(effectiveSlot, policy.allowCloudCreditsForStandardTasks)
    : null;
  const plannedPrimaryProviderId = plannedSlot?.providerId ?? null;
  const fallbackActive = Boolean(
    effectiveProviderId &&
      plannedPrimaryProviderId &&
      (effectiveSlot?.slotId !== plannedSlot?.slotId),
  );

  let fallbackReason = "";
  if (fallbackActive && plannedSlot && effectiveSlot) {
    const ph = healthMap.get(plannedSlot.providerId);
    const pctText =
      ph?.remainingPct !== null && ph?.remainingPct !== undefined
        ? ` (${Math.round(ph.remainingPct)}% left)`
        : "";
    fallbackReason = `${formatPrioritySlotLabel(plannedSlot.slotId, healthList, false)}${pctText} unavailable -> ${formatPrioritySlotLabel(effectiveSlot.slotId, healthList, false)}`;
  }

  let managedCloudroomDefault = prevState.managedCloudroomDefault;
  let lastCloudroomDefaultSyncAt = prevState.lastCloudroomDefaultSyncAt;

  if (
    policy.enabled &&
    policy.syncCloudroomDefaultProvider &&
    hasCloudroomCfg &&
    parsedCfg.generalSettings &&
    effectiveProviderId &&
    effectiveProviderId !== "uncensored" &&
    typeof room.sdk?.system?.updateGeneralSettings === "function"
  ) {
    const currentDefault = parsedCfg.defaultProviderId;
    if (effectiveProviderId !== currentDefault || opts?.forceSettingsSync) {
      if (effectiveProviderId !== currentDefault) {
        const payload = buildSafeGeneralSettingsUpdate(parsedCfg.generalSettings, {
          defaultProviderId: effectiveProviderId,
        });
        if (payload) {
          try {
            await room.sdk.system.updateGeneralSettings(payload as never);
            cloudroomDefaultProviderId = effectiveProviderId;
            managedCloudroomDefault = true;
            lastCloudroomDefaultSyncAt = now;
            db.logActivity({
              projectId: null,
              taskId: null,
              actorSeatId: "seat_gm",
              kind: "unified_model_controller_synced",
              summary: `Synced Cloudroom default provider for new threads: ${currentDefault ?? "none"} -> ${effectiveProviderId}${fallbackActive ? " (automatic fallback)" : " (primary active)"}`,
            });
          } catch (err) {
            room.log.warn(
              `Unified Model Controller could not update Cloudroom defaultProviderId: ${String(err).slice(0, 220)}`,
            );
          }
        }
      }
    }
  }

  return db.setUnifiedModelControllerState({
    cloudroomConfigSynced,
    activeCloudroomProviderIds,
    hiddenCloudroomProviderIds,
    plannedPrimaryProviderId,
    cloudroomDefaultProviderId,
    effectiveProviderId,
    effectiveSlotId: effectiveSlot?.slotId ?? null,
    effectiveModel,
    fallbackActive,
    fallbackReason,
    managedCloudroomDefault,
    lastSyncedAt: now,
    lastCloudroomDefaultSyncAt,
  });
}

/**
 * Compact live digest injected into Executive GM, Project GM, and Executive Ops instructions.
 */
export function formatUnifiedModelControllerForPrompt(
  db: CommandCenterDb,
  maxChars = 320,
): string {
  const policy = db.getSmartHarnessPolicy();
  const ctrl = db.getUnifiedModelControllerState();
  const healthList = db.listProviderHealth();
  const healthMap = new Map(healthList.map((h) => [h.providerId, h]));
  const slots = resolveEffectivePrioritySlots(db);

  const chainParts = slots.slice(0, 5).map((s) => {
    const h = healthMap.get(s.providerId);
    const healthy = isSlotCurrentlyHealthy(db, s, healthMap, Date.now());
    const rem =
      h?.remainingPct !== null && h?.remainingPct !== undefined
        ? `${Math.round(h.remainingPct)}%`
        : "?";
    return `${s.rank}.${s.slotId}(${healthy ? rem : "BLK"})`;
  });

  const activeDesc = ctrl.effectiveProviderId
    ? `${ctrl.effectiveProviderId}${ctrl.effectiveModel ? `/${ctrl.effectiveModel}` : ""}${ctrl.fallbackActive ? " [FALLBACK]" : ""}`
    : "auto";
  const creditsDesc = `cloudCredits:std=${policy.allowCloudCreditsForStandardTasks ? "on" : "off"},unc=${policy.allowCloudCreditsForUncensored ? "on" : "off"}`;
  const text = `Model Controller: active=${activeDesc} | order=[${chainParts.join(", ")}] | ${creditsDesc}. Use hq_model_controller to inspect/switch active agents' models mid-work.`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}
