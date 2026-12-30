import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import {
  formatPrioritySlotLabel,
  getEnabledAutoModelPlan,
  isSameModel,
  isStrictModelAllowlistActive,
  isUncensoredModel,
  ownerTime,
  prioritySlotProviderId,
  resolveDisplayPriorityOrder,
  type ProviderHealthEntry,
  type ProviderWindowQuota,
  type UnifiedModelControllerState,
} from "../shared/ui-model";
import { isolated } from "../shared/isolated";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import {
  computeAntigravityBucketPacing,
  getCachedTelemetry,
  getOfferedModelsForProvider,
  getOrdinaryWorkPlan,
  isAntigravity3pModel,
  isCloudCreditsBilledModel,
  isFreeUnlimitedModel,
  isNoLongerOffered,
  knownQuotaResetAt,
  readSignedOut,
  type CatalogModelInfo,
} from "./provider-telemetry";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";

export type EffectivePrioritySlot = {
  slotId: string;
  providerId: string;
  model?: string;
  reasoningEffort?: string;
  bucket?: "1p" | "3p";
  freeOnly?: boolean;
  cloudCreditsFallback?: boolean;
  rank: number; // 1-based
};

type ProviderHealthById = ReadonlyMap<string, ProviderHealthEntry>;

const providerHealthById = (db: ExecutiveCenterDb): ProviderHealthById =>
  new Map(db.listProviderHealth().map((h) => [h.providerId, h]));

/** Whether anything is known about the providers here: an empty answer from Cloudroom is one, too. */
export function areProvidersKnown(health: ProviderHealthById): boolean {
  return health.size > 0 || getCachedTelemetry()?.hostAnswered === true;
}

const isNobodySignedIn = (health: ProviderHealthById): boolean =>
  areProvidersKnown(health) && [...health.values()].every((h) => h.ready === false);

/**
 * Whether Cloudroom reports the provider as signed in. A provider it never named counts as
 * signed in only while nothing has been read yet; when every known one is signed out, so is this one.
 */
export function isProviderReady(providerId: string, health: ProviderHealthById): boolean {
  const h = health.get(providerId);
  if (h) return h.ready !== false;
  const reading = getCachedTelemetry();
  if (reading && reading.providers.length > 0) return reading.readyProviderIds.includes(providerId);
  return !isNobodySignedIn(health);
}

/**
 * Single source of truth for standard or uncensored routing priority slots across
 * adaptive-router, AI critic, orchestrator rotation, and Cloudroom + New Thread sync.
 */
export function resolveEffectivePrioritySlots(
  db: ExecutiveCenterDb,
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
    const uncPlan = policy.uncensoredModelPlan.filter((e) => e.enabled !== false);
    if (uncPlan.length > 0) {
      return uncPlan
        .filter((e) => isProviderReady(e.providerId, healthMap))
        .map((e, idx) => ({
          slotId: `${e.providerId}:${e.model}`,
          providerId: e.providerId,
          model: e.model,
          reasoningEffort: e.reasoningEffort,
          rank: idx + 1,
        }));
    }
    const strictUnc = getEnabledAutoModelPlan(policy).filter((e) =>
      isUncensoredModel(e.providerId, e.model),
    );
    if (strictUnc.length > 0) {
      return strictUnc
        .filter((e) => isProviderReady(e.providerId, healthMap))
        .map((e, idx) => ({
          slotId: `${e.providerId}:${e.model}`,
          providerId: e.providerId,
          model: e.model,
          reasoningEffort: e.reasoningEffort,
          rank: idx + 1,
        }));
    }
    if (!isProviderReady("uncensored", healthMap)) {
      return [];
    }
    return [{ slotId: "uncensored", providerId: "uncensored", rank: 1 }];
  }

  if (isStrictModelAllowlistActive(policy)) {
    return getOrdinaryWorkPlan(policy)
      .filter((e) => isProviderReady(e.providerId, healthMap))
      .map((e, idx) => ({
        slotId: `${e.providerId}:${e.model}`,
        providerId: e.providerId,
        model: e.model,
        reasoningEffort: e.reasoningEffort,
        ...(e.providerId === "acp-antigravity"
          ? { bucket: isAntigravity3pModel(e.model) ? ("3p" as const) : ("1p" as const) }
          : {}),
        ...(e.providerId === "acp-opencode" ? { freeOnly: true } : {}),
        ...(e.providerId === "cloudroom-agent" ? { cloudCreditsFallback: true } : {}),
        rank: idx + 1,
      }));
  }

  // Cloudroom credits are the last resort, wherever the owner's order puts them.
  const onCredits = (slotId: string) => prioritySlotProviderId(slotId) === "cloudroom-agent";
  const orderedSlotIds = resolveDisplayPriorityOrder(policy, ctrl, healthList);
  const slots: EffectivePrioritySlot[] = [];
  let rank = 1;
  for (const slotId of [
    ...orderedSlotIds.filter((id) => !onCredits(id)),
    ...(policy.allowCloudCreditsForStandardTasks ? orderedSlotIds.filter(onCredits) : []),
  ]) {
    const providerId = prioritySlotProviderId(slotId);
    if (providerId === "uncensored" || !isProviderReady(providerId, healthMap)) continue;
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
  db: ExecutiveCenterDb,
  providerId: string,
  model?: string | null,
): number {
  const policy = db.getSmartHarnessPolicy();
  if (isStrictModelAllowlistActive(policy)) {
    const idx = getOrdinaryWorkPlan(policy).findIndex(
      (e) => e.providerId === providerId && (!model?.trim() || isSameModel(e.model, model)),
    );
    return idx >= 0 ? idx + 1 : 999;
  }
  const slots = resolveEffectivePrioritySlots(db);
  for (const slot of slots) {
    if (slot.providerId !== providerId) continue;
    // Without a model name nobody knows which Antigravity quota it is: the better place counts.
    if (slot.bucket && model?.trim() && isAntigravity3pModel(model) !== (slot.bucket === "3p")) continue;
    return slot.rank;
  }
  // Fallback if provider is present under another bucket or unlisted
  const anyMatch = slots.find((s) => s.providerId === providerId);
  return anyMatch ? anyMatch.rank : 99;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

type SettingsUpdate = Parameters<RoomPluginApi["sdk"]["system"]["updateGeneralSettings"]>[0];

/**
 * The save that moves only the default provider for new chats. Cloudroom wants every required
 * setting, so they go along with their present value; an optional one keeps its value when it is
 * left out. Null when `present` is not a complete answer.
 */
export function buildSafeGeneralSettingsUpdate(
  present: Record<string, unknown>,
  change: { defaultProviderId: string | null },
): SettingsUpdate | null {
  const flags = [
    "machineGitCredentialsEnabled",
    "showDiagnosticEvents",
    "showKeyboardHints",
    "steerActiveThreadOnEnter",
    "streamerMode",
  ] as const;
  const optionalTexts = ["defaultMachineAccess", "machineServerUrl"] as const;
  if (
    flags.some((k) => typeof present[k] !== "boolean") ||
    optionalTexts.some((k) => present[k] !== null && typeof present[k] !== "string") ||
    typeof present.managedBranchPrefix !== "string"
  ) {
    return null;
  }
  const required = ["managedBranchPrefix", ...flags, ...optionalTexts] as const;
  return {
    ...Object.fromEntries(required.map((k) => [k, present[k]])),
    defaultProviderId: change.defaultProviderId,
  } as SettingsUpdate;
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

/**
 * Until when the quota for `model` is used up, from the windows or from every usable account being
 * limited; null while there is quota. Without a model it is about the provider as a whole. The short
 * auto-cooldown in `resetsAtMs` can end long before a weekly window resets (e.g. Codex cooldown
 * 10 min, weekly limit 6 days). Another account with quota left counts only when Cloudroom may
 * switch to it (`siblingAccounts`).
 */
export function quotaExhaustedUntilMs(
  h: ProviderHealthEntry | undefined,
  now: number,
  siblingAccounts = true,
  model?: string | null,
): number | null {
  if (!h) return null;
  const all = h.accounts ?? [];
  const active = all.find((a) => a.inUse);
  const accounts = (siblingAccounts || !active ? all : [active]).filter((a) => a.usable);
  const future = (t: number | null | undefined): number => (typeof t === "number" && t > now ? t : 0);
  const windowsUntil = (windows: readonly ProviderWindowQuota[] | undefined): number =>
    knownQuotaResetAt(h.providerId, windows ?? [], now, model) ?? 0;
  const limits = accounts.map((a) =>
    Math.max(
      future(a.limitedUntilMs),
      a.pacingRegime === "blocked" ? future(a.resetsAtMs) : 0,
      windowsUntil(a.windows),
    ),
  );
  // The first account that has quota again is enough.
  if (accounts.length > 1) return Math.min(...limits) || null;
  // A row can carry the regime of its last measurement next to status "allowed".
  const measuredUntil =
    h.status !== "blocked" && h.pacingRegime === "blocked" ? future(h.resetsAtMs) : 0;
  return Math.max(limits[0] ?? 0, measuredUntil, windowsUntil(h.windows)) || null;
}

/** Without the models whose quota is used up, unless nothing would be left. */
export function leaveOutPausedModels<M extends { model: string }>(
  models: M[],
  h: ProviderHealthEntry | undefined,
  now: number,
  siblingAccounts: boolean,
): M[] {
  const open = models.filter((m) => quotaExhaustedUntilMs(h, now, siblingAccounts, m.model) === null);
  return open.length > 0 ? open : models;
}

export type ModelAvailability = {
  /** A chat can start on this model now. */
  usable: boolean;
  /** False when nobody is signed in to the provider in Cloudroom, or it is not installed. */
  signedIn: boolean;
  /** False when the provider has listed its models without this one. */
  offered: boolean;
  /** When it can start again; null while it is usable, or when nobody knows. */
  availableAt: number | null;
};

/**
 * The one answer to "can a chat start on this model now, and if not, when": routing, spawning, the
 * critic, the controller and the refusal path all ask here. Antigravity's two quotas (Gemini,
 * Claude) count separately; without a model name either of them is enough.
 */
export function getModelAvailability(
  db: ExecutiveCenterDb,
  choice: { providerId: string; model?: string | null },
  now = Date.now(),
  health: ProviderHealthById = providerHealthById(db),
): ModelAvailability {
  const { providerId } = choice;
  const offered = !isNoLongerOffered(choice);
  const signedIn = isProviderReady(providerId, health);
  if (!signedIn || !offered) return { usable: false, signedIn, offered, availableAt: null };
  const h = health.get(providerId);
  const policy = db.getSmartHarnessPolicy();
  const cooldownUntil = db.providerBlockedUntil(providerId, now);
  const free: ModelAvailability = { usable: true, signedIn, offered, availableAt: null };

  if (providerId === "acp-antigravity") {
    const buckets = (["1p", "3p"] as const).map((bucket) =>
      computeAntigravityBucketPacing(h?.windows ?? [], "unknown", null, policy, bucket, now),
    );
    const out = buckets.filter((b) => b.effectiveStatus === "blocked");
    // A provider-wide cooldown that neither quota explains is an outage and stops both.
    if (cooldownUntil !== null && out.length === 0) {
      return { usable: false, signedIn, offered, availableAt: cooldownUntil };
    }
    const model = (choice.model ?? "").trim();
    const asked = model ? [buckets[isAntigravity3pModel(model) ? 1 : 0]!] : buckets;
    if (asked.some((b) => b.effectiveStatus !== "blocked")) return free;
    const resets = asked.flatMap((b) => (b.resetsAtMs && b.resetsAtMs > now ? [b.resetsAtMs] : []));
    return {
      usable: false,
      signedIn,
      offered,
      availableAt: resets.length > 0 ? Math.min(...resets) : cooldownUntil,
    };
  }

  const until = Math.max(
    cooldownUntil ?? 0,
    quotaExhaustedUntilMs(h, now, policy.autoSwitchAccounts, choice.model) ?? 0,
  );
  return until ? { usable: false, signedIn, offered, availableAt: until } : free;
}

/** Cloudroom's answers, kept for 30 seconds: one sweep and the live desk ask for the same chats. */
const threadModelAnswers = new BoundedMap<string, string>(500, 30_000);
/** The model we started a chat with or moved it to, and the one it ran on before that move. */
const threadModelChoices = new BoundedMap<string, { model: string; before: string | null }>(500);

/** Call it after starting a chat, and after moving one to another model (`before` = its model until then). */
export function rememberThreadModel(
  threadId: string,
  model: string | null | undefined,
  before: string | null = null,
): void {
  threadModelAnswers.delete(threadId);
  if (model) threadModelChoices.set(threadId, { model, before });
}

export function clearThreadModelMemory(): void {
  threadModelAnswers.clear();
  threadModelChoices.clear();
}

/**
 * The model a chat runs on. `threads.get` does not carry it, so this asks for the chat's execution
 * options and falls back to the model it was started with. Null when nobody knows; the caller then
 * does nothing that depends on the model. With `lastTurn`, a move that no turn has used yet does
 * not count, and Cloudroom is always asked. `listed` is the model that a list of the chats named.
 */
export async function readThreadModel(
  room: RoomPluginApi,
  threadId: string,
  opts?: { lastTurn?: boolean; listed?: string | null },
): Promise<string | null> {
  let answer = (opts?.lastTurn ? null : (opts?.listed?.trim() || threadModelAnswers.get(threadId))) ?? null;
  if (!answer) {
    try {
      const options = await room.sdk.threads.defaultExecutionOptions({ threadId });
      answer = options?.model?.trim() || null;
    } catch {
      answer = null;
    }
    if (answer) threadModelAnswers.set(threadId, answer);
  }
  const choice = threadModelChoices.get(threadId);
  if (!choice) return answer;
  if (opts?.lastTurn) return answer ?? choice.before ?? choice.model;
  // Until a turn ran on the new model, Cloudroom may still name the one before the move.
  return answer && !(choice.before && isSameModel(answer, choice.before)) ? answer : choice.model;
}

export type NoModelExplanation = {
  /** Earliest known moment an allowed model can start again; null when nobody knows, or it is up to the owner. */
  retryAt: number | null;
  /** Nothing starts again before he signs in, chooses a model or pays for one. */
  needsOwner: boolean;
  /** Reason and next step in plain words. */
  ownerMessage: { ar: string; en: string };
};

/** Why none of the allowed `choices` can start now, and what brings the work back. */
export function explainNoModel(
  db: ExecutiveCenterDb,
  choices: ReadonlyArray<{ providerId: string; model?: string | null }>,
  now = Date.now(),
): NoModelExplanation {
  const health = providerHealthById(db);
  const policy = db.getSmartHarnessPolicy();
  const listOn = isStrictModelAllowlistActive(policy);
  const needsOwner = (ar: string, en: string): NoModelExplanation => ({
    retryAt: null,
    needsOwner: true,
    ownerMessage: { ar, en },
  });
  if (listOn && getEnabledAutoModelPlan(policy).length === 0) {
    return needsOwner(
      "لا يعمل أي نموذج في قائمتك، فهي فارغة أو متوقفة كلها. لذلك لا يبدأ أي عمل. أضف نموذجاً أو شغّل واحداً منها في الإعدادات.",
      "No model in your list is on: it is empty or all of it is paused. So no work starts. Add a model or turn one on in Settings.",
    );
  }
  const allowed = (choices.length > 0 ? choices : listOn ? getOrdinaryWorkPlan(policy) : []).filter(
    (c) => !isNoLongerOffered(c),
  );
  if (isNobodySignedIn(health)) {
    return needsOwner(
      "لم تسجّل الدخول إلى أي خدمة نماذج بعد. سجّل الدخول إلى واحدة، مثل Codex أو Claude Code، ثم يبدأ العمل وحده.",
      "You are not signed in to any service for models yet. Sign in to one, such as Codex or Claude Code. Work then starts by itself.",
    );
  }
  const gone = (choices.length > 0 ? choices : listOn ? getEnabledAutoModelPlan(policy) : []).filter(
    isNoLongerOffered,
  );
  if (allowed.length === 0 && gone.length > 0) {
    const names = [...new Set(gone.map((c) => isolated(c.model ?? c.providerId)))].slice(0, 4);
    return needsOwner(
      `النماذج التي اخترتها لم تعد متاحة: ${names.join("، ")}. لذلك لا يبدأ العمل. اختر نموذجاً آخر في الإعدادات.`,
      `The models you chose are no longer offered: ${names.join(", ")}. So no work starts. Choose another one in Settings.`,
    );
  }
  if (allowed.length === 0) {
    return needsOwner(
      "لم تبقَ إلا نماذج تُدفع من رصيد Cloudroom أو لما ترفضه النماذج الأخرى، فلا يبدأ العمل العادي. أضف نموذجاً آخر في الإعدادات، أو اسمح هناك باستعمال الرصيد «للأعمال العادية أيضاً».",
      'Only models are left that are paid with Cloudroom credits or are for what the others refuse, so ordinary work does not start. Add another model in Settings, or allow the credits there "For ordinary work too".',
    );
  }
  const states = allowed.map((choice) => ({
    name: health.get(choice.providerId)?.displayName ?? choice.providerId,
    ...getModelAvailability(db, choice, now, health),
  }));
  if (states.every((s) => !s.signedIn)) {
    const names = [...new Set(states.map((s) => isolated(s.name)))].slice(0, 4);
    return needsOwner(
      `لا تعمل نماذجك قبل أن تسجّل الدخول إلى: ${names.join("، ")}. سجّل الدخول، أو أضف نموذجاً آخر في الإعدادات.`,
      `Your models do not work before you sign in to: ${names.join(", ")}. Sign in, or add another model in Settings.`,
    );
  }
  const retryAt = states.reduce<number | null>(
    (first, s) => (s.availableAt !== null && (first === null || s.availableAt < first) ? s.availableAt : first),
    null,
  );
  return {
    retryAt,
    needsOwner: false,
    ownerMessage: retryAt
      ? {
          ar: `لا يتوفر أي نموذج مسموح به قبل ${ownerTime(retryAt, now, "ar")}، لأن حصص النماذج نفدت أو توقف مزوّدها. يستأنف العمل تلقائيًا بعد ذلك.`,
          en: `No allowed model can run before ${ownerTime(retryAt, now, "en")}: their quota is used up or their provider is down. Work resumes by itself then.`,
        }
      : {
          ar: "لا يتوفر أي نموذج مسموح به الآن. يستأنف العمل تلقائيًا عند عودة أحد النماذج.",
          en: "No allowed model can run now. Work resumes by itself when the first one returns.",
        },
  };
}

/** An Antigravity slot without a model name still stands for one of its two quotas. */
export const slotChoice = (
  slot: Pick<EffectivePrioritySlot, "providerId" | "model" | "bucket">,
) => ({
  providerId: slot.providerId,
  model: slot.model ?? (slot.bucket === "3p" ? "claude" : slot.bucket === "1p" ? "gemini" : null),
});

/** The allowed models ordinary work can start on now, as `provider/model`. */
export function listUsableModels(db: ExecutiveCenterDb, now = Date.now()): string[] {
  const health = providerHealthById(db);
  return resolveEffectivePrioritySlots(db)
    .map(slotChoice)
    .filter((choice) => getModelAvailability(db, choice, now, health).usable)
    .map((choice) => [choice.providerId, choice.model].filter(Boolean).join("/"));
}

/** Why no model that ordinary work may use can start now; null while at least one can. */
export function findNoModelReason(
  db: ExecutiveCenterDb,
  now = Date.now(),
): NoModelExplanation | null {
  const health = providerHealthById(db);
  const choices = resolveEffectivePrioritySlots(db).map(slotChoice);
  return choices.some((c) => getModelAvailability(db, c, now, health).usable)
    ? null
    : explainNoModel(db, choices, now);
}

/**
 * When every slot is blocked, pick the one expected back soonest (earliest known reset,
 * plan order breaks ties) instead of blindly reverting to the primary. Never choose a slot
 * whose known reset is later than another slot's (e.g. Codex blocked for days).
 */
function pickSoonestRecoveringSlot(
  slots: EffectivePrioritySlot[],
  availableAtOf: (slot: EffectivePrioritySlot) => number | null,
): EffectivePrioritySlot | null {
  let best = slots[0] ?? null;
  for (const slot of slots) {
    if ((availableAtOf(slot) ?? Infinity) < (best ? (availableAtOf(best) ?? Infinity) : Infinity)) {
      best = slot;
    }
  }
  return best;
}

function pickRecommendedModelForSlot(
  slot: EffectivePrioritySlot,
  allowCloudCreditsForStandardTasks: boolean,
  leaveOutPaused: (models: CatalogModelInfo[]) => CatalogModelInfo[],
): string | null {
  const rawCatalog = leaveOutPaused(
    getOfferedModelsForProvider(slot.providerId).filter((m) => !m.isUncensored),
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
  db: ExecutiveCenterDb,
  opts?: {
    now?: number;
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
  const usableSlot =
    slots.find((s) => getModelAvailability(db, slotChoice(s), now, healthMap).usable) ?? null;
  const effectiveSlot =
    usableSlot ??
    pickSoonestRecoveringSlot(
      slots,
      (s) => getModelAvailability(db, slotChoice(s), now, healthMap).availableAt,
    );
  const noModel = usableSlot ? null : explainNoModel(db, slots.map(slotChoice), now);
  const effectiveProviderId = effectiveSlot?.providerId ?? null;
  const effectiveModel = effectiveSlot?.model
    ? effectiveSlot.model
    : effectiveSlot
      ? pickRecommendedModelForSlot(effectiveSlot, policy.allowCloudCreditsForStandardTasks, (models) =>
          leaveOutPausedModels(
            models,
            healthMap.get(effectiveSlot.providerId),
            now,
            policy.autoSwitchAccounts,
          ),
        )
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
    if (plannedSlot.model && effectiveSlot.model) {
      fallbackReason = `${plannedSlot.providerId}/${plannedSlot.model}${pctText} unavailable -> ${effectiveSlot.providerId}/${effectiveSlot.model}`;
    } else {
      fallbackReason = `${formatPrioritySlotLabel(plannedSlot.slotId, healthList, false)}${pctText} unavailable -> ${formatPrioritySlotLabel(effectiveSlot.slotId, healthList, false)}`;
    }
  }

  let managedCloudroomDefault = prevState.managedCloudroomDefault;
  let lastCloudroomDefaultSyncAt = prevState.lastCloudroomDefaultSyncAt;

  if (
    policy.enabled &&
    policy.syncCloudroomDefaultProvider &&
    hasCloudroomCfg &&
    effectiveProviderId &&
    effectiveProviderId !== "uncensored" &&
    effectiveProviderId !== parsedCfg.defaultProviderId &&
    typeof room.sdk?.system?.updateGeneralSettings === "function"
  ) {
    try {
      // The copy above can be minutes old, and a save carries settings that the owner may have
      // changed since: read them again right before it.
      const present = extractCloudroomProviderConfig(await room.sdk.system.config());
      if (present.generalSettings) cloudroomDefaultProviderId = present.defaultProviderId;
      const payload =
        present.generalSettings && present.defaultProviderId !== effectiveProviderId
          ? buildSafeGeneralSettingsUpdate(present.generalSettings, {
              defaultProviderId: effectiveProviderId,
            })
          : null;
      if (payload) {
        await room.sdk.system.updateGeneralSettings(payload);
        cloudroomDefaultProviderId = effectiveProviderId;
        managedCloudroomDefault = true;
        lastCloudroomDefaultSyncAt = now;
        db.logActivity({
          projectId: null,
          taskId: null,
          actorSeatId: "seat_gm",
          kind: "unified_model_controller_synced",
          summary: `Synced Cloudroom default provider for new threads: ${present.defaultProviderId ?? "none"} -> ${effectiveProviderId}${noModel ? " (no allowed model can run now; this one returns first)" : fallbackActive ? " (automatic fallback)" : " (primary active)"}`,
        });
      }
    } catch (err) {
      room.log.warn(
        `Unified Model Controller could not update Cloudroom defaultProviderId: ${redactSensitiveText(String(err)).slice(0, 220)}`,
      );
    }
  }

  const signedOut = readSignedOut(room);
  /** The sign-in to a provider on his own list has a card, and that says it. */
  const hasCard = getEnabledAutoModelPlan(policy).some(
    ({ providerId }) => signedOut.get(providerId) && healthMap.get(providerId)?.enabledInCloudroom !== false,
  );
  // A quota comes back by itself; everything else needs the owner, who hears about it once.
  if (noModel && noModel.retryAt === null && noModel.ownerMessage.en !== prevState.noModelMessage?.en && !hasCard) {
    const ar = db.getLocale() === "ar";
    try {
      sendScreenNotice(room, {
        key: null,
        kind: "harness",
        projectId: null,
        projectName: "Executive Center",
        taskId: null,
        title: ar ? "لا يوجد نموذج يعمل الآن" : "No model can run now",
        reason: noModel.ownerMessage[ar ? "ar" : "en"],
        createdAt: now,
      });
    } catch {
      // The settings page and the waiting tasks show the same reason.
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
    noModelAvailable: noModel !== null,
    nextModelAvailableAt: noModel?.retryAt ?? null,
    noModelMessage: noModel?.ownerMessage ?? null,
    exclusiveListEmpty:
      isStrictModelAllowlistActive(policy) && getOrdinaryWorkPlan(policy).length === 0,
  });
}

/**
 * Compact live digest injected into Executive GM, Project GM, and Executive Ops instructions.
 */
export function formatUnifiedModelControllerForPrompt(
  db: ExecutiveCenterDb,
  maxChars = 320,
): string {
  const policy = db.getSmartHarnessPolicy();
  const ctrl = db.getUnifiedModelControllerState();
  const healthList = db.listProviderHealth();
  const healthMap = new Map(healthList.map((h) => [h.providerId, h]));
  const slots = resolveEffectivePrioritySlots(db);
  const now = Date.now();
  const usable = new Set(
    slots.filter((s) => getModelAvailability(db, slotChoice(s), now, healthMap).usable),
  );

  const chainParts = slots.slice(0, 5).map((s) => {
    const h = healthMap.get(s.providerId);
    const rem =
      h?.remainingPct !== null && h?.remainingPct !== undefined
        ? `${Math.round(h.remainingPct)}%`
        : "?";
    const idLabel = s.model ? `${s.providerId}/${s.model}` : s.slotId;
    return `${s.rank}.${idLabel}(${usable.has(s) ? rem : "BLK"})`;
  });

  const activeDesc =
    usable.size === 0
      ? "none (no allowed model can run now; automatic work waits)"
      : ctrl.effectiveProviderId
        ? `${ctrl.effectiveProviderId}${ctrl.effectiveModel ? `/${ctrl.effectiveModel}` : ""}${ctrl.fallbackActive ? " [FALLBACK]" : ""}`
        : "auto";
  const modeTag = isStrictModelAllowlistActive(policy)
    ? `strictAllowlist=on(${getEnabledAutoModelPlan(policy).length} models, smartBalance=${policy.allowSmartRerankWithinPlan ? "on" : "off"})`
    : "strictAllowlist=off";
  const creditsDesc = `cloudCredits:std=${policy.allowCloudCreditsForStandardTasks ? "on" : "off"},unc=${policy.allowCloudCreditsForUncensored ? "on" : "off"}`;
  const text = `Model Controller: active=${activeDesc} | ${modeTag} | order=[${chainParts.join(", ")}] | ${creditsDesc}. Use hq_model_controller to inspect/switch active agents' models mid-work.`;
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}
