import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginThreadEventPayloads, RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { isolated } from "../shared/isolated";
import {
  MAX_CATALOG_MODELS,
  getModelExclusionReason,
  getStandardTaskPlan,
  isCloudCreditsBilledModel,
  isUncensoredModel,
  ownerTime,
  type AutoModelPlanEntry,
  type ModelExclusionReason,
  type ModelListProblem,
  type ModelOffer,
  type ProviderAccountQuota,
  type ProviderCatalogGroup,
  type ProviderCatalogModelItem,
  type ProviderHealthEntry,
  type ProviderHealthStatus,
  type ProviderPacingRegime,
  type ProviderWindowQuota,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import { sayInBoardLanguage } from "./board-language";
import { BoundedMap } from "./bounded-map";
import type { ExecutiveCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";
import { sendScreenNotice } from "./screen-notice";
import {
  extractCloudroomProviderConfig,
  syncUnifiedModelController,
} from "./unified-model-controller";

export const MULTI_ACCOUNT_PROVIDERS = [
  "codex",
  "claude-code",
  "acp-antigravity",
  "acp-cursor",
] as const;

export type MultiAccountProviderId = (typeof MULTI_ACCOUNT_PROVIDERS)[number];

export function isMultiAccountProvider(providerId: string): providerId is MultiAccountProviderId {
  return (MULTI_ACCOUNT_PROVIDERS as readonly string[]).includes(providerId);
}

export function maskAccountEmail(email: string | null | undefined): string {
  const clean = (email ?? "").trim();
  if (!clean) return "";
  const at = clean.indexOf("@");
  if (at <= 0) return clean.length <= 3 ? "***" : `${clean.slice(0, 2)}***`;
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

const EMAIL_SUBSTRING_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const opaqueToRawAccountId = new BoundedMap<string, string>(500);
const rawToOpaqueAccountId = new BoundedMap<string, string>(500);

function toPublicAccountId(providerId: string, rawId: string): string {
  if (!rawId.includes("@")) return rawId;
  const cacheKey = `${providerId}:${rawId}`;
  const cached = rawToOpaqueAccountId.get(cacheKey);
  if (cached) return cached;
  const opaque = `acc_${createHash("sha256").update(cacheKey).digest("hex").slice(0, 12)}`;
  rawToOpaqueAccountId.set(cacheKey, opaque);
  opaqueToRawAccountId.set(`${providerId}:${opaque}`, rawId);
  return opaque;
}

function resolveRawAccountId(providerId: string, publicOrRawId: string): string {
  return opaqueToRawAccountId.get(`${providerId}:${publicOrRawId}`) ?? publicOrRawId;
}

export function formatAccountLabel(acc: {
  id: string;
  name?: string | null;
  email?: string | null;
}): string {
  const name = (acc.name ?? "").trim();
  if (name) {
    return name.replace(EMAIL_SUBSTRING_RE, (m) => maskAccountEmail(m)).slice(0, 60);
  }
  const masked = maskAccountEmail(acc.email);
  if (masked) return masked.slice(0, 60);
  if (acc.id.includes("@")) return maskAccountEmail(acc.id).slice(0, 60);
  return acc.id.slice(0, 16);
}

/** Lasts until `until`; only numbers measured after its cause (`since`) can end it earlier. */
type Pause = { since: number; until: number };
const accountCooldownByKey = new BoundedMap<string, Pause>(300);
const antigravityBucketCooldown = new BoundedMap<"1p" | "3p", Pause>(8);
const lastAccountSwitchAtByProvider = new BoundedMap<string, number>(50);
let lastBlockedRecheckAt = 0;
export const BLOCKED_PROVIDER_RECHECK_MS = 5 * 60_000;
const inFlightAccountSwitchByProvider = new Map<
  string,
  Promise<AccountRotationResult>
>();
const ACCOUNT_LIST_TIMEOUT_MS = 4500;
const FAILOVER_SWITCH_THROTTLE_MS = 15_000;
const PROACTIVE_SWITCH_THROTTLE_MS = 60_000;

export type AccountRotationResult = {
  switched: boolean;
  allAccountsExhausted?: boolean;
  fromAccountId?: string | null;
  toAccountId?: string | null;
  toAccountLabel?: string | null;
  regime?: ProviderPacingRegime;
};

type RawAccountsListEntry = {
  id: string;
  name?: string | null;
  email?: string | null;
  plan?: string | null;
  inUse?: boolean;
  limitedUntil?: number | null;
  error?: string | null;
  credits?: { detail?: string | null } | null;
  windows?: Array<{
    label?: string;
    usedPercent?: number;
    resetsAt?: number | null;
    model?: string | null;
    checkedAt?: number | null;
  }>;
  needsSignIn?: boolean;
  limitedLogin?: boolean;
  signedOut?: boolean;
  localSignedOut?: boolean;
  otherAccount?: boolean;
  remoteReady?: boolean;
};

type ProviderModelList = {
  models: CatalogModelInfo[];
  /** The provider itself has listed its models: one that is missing here is not offered any more. */
  complete: boolean;
  problem: ModelListProblem | null;
  updatedAt: number;
};
const modelListByProvider = new Map<string, ProviderModelList>();
let modelListsVersion = 0;
/** Changes whenever a provider offers other models than before: the board marks the ones that are gone. */
export const getModelListsVersion = (): number => modelListsVersion;
let catalogLastFullSyncAt = 0;
export const CATALOG_CACHE_TTL_MS = 5 * 60_000;
/** For the regular check: most providers start a program of their own to list their models. */
export const CATALOG_BACKGROUND_TTL_MS = 30 * 60_000;

export function clearAccountTelemetryStateForTest(): void {
  accountCooldownByKey.clear();
  antigravityBucketCooldown.clear();
  lastAccountSwitchAtByProvider.clear();
  inFlightAccountSwitchByProvider.clear();
  opaqueToRawAccountId.clear();
  rawToOpaqueAccountId.clear();
  modelListByProvider.clear();
  modelListsVersion += 1;
  catalogLastFullSyncAt = 0;
  lastBlockedRecheckAt = 0;
  usagePageProblem = "";
}

export function clearAntigravityBucketCooldown(bucket?: "1p" | "3p"): void {
  if (bucket) {
    antigravityBucketCooldown.delete(bucket);
  } else {
    antigravityBucketCooldown.clear();
  }
}

export function hasAnyBlockedProviderOrBucket(
  db: ExecutiveCenterDb,
  now = Date.now(),
): boolean {
  if (
    getActiveAntigravityBucketCooldown("1p", now) !== null ||
    getActiveAntigravityBucketCooldown("3p", now) !== null
  ) {
    return true;
  }
  const ctrlSynced = db.getUnifiedModelControllerState().cloudroomConfigSynced;
  for (const h of db.listProviderHealth()) {
    if (h.ready === false) continue;
    if (ctrlSynced && h.enabledInCloudroom === false) continue;
    if (h.status === "blocked" || h.pacingRegime === "blocked") return true;
    if (
      (h.accounts ?? []).some(
        (a) =>
          a.usable &&
          (a.pacingRegime === "blocked" ||
            (a.limitedUntilMs !== null && a.limitedUntilMs !== undefined && a.limitedUntilMs > now)),
      )
    ) {
      return true;
    }
    if (
      h.providerId === "acp-antigravity" &&
      (h.windows ?? []).some((w) => w.usedPercent >= 98)
    ) {
      return true;
    }
  }
  return false;
}

export function isAntigravity3pModel(model: string | null | undefined): boolean {
  return /\b(claude|opus|sonnet|haiku)\b/i.test(model ?? "");
}

export function isAntigravity3pWindow(label: string | null | undefined): boolean {
  return /\b3p\b|third[- ]?party|claude|opus|sonnet/i.test(label ?? "");
}

/** Money on top of the plan: when it is used up, the plan itself still runs. */
const EXTRA_BUDGET = /overage|on[- ]demand/i;
/** Cloudroom's page says "Weekly · Opus" where a chat's report says "Weekly Opus limit". */
const FAMILY_IN_LABEL = /·\s*(.+)$|^weekly (opus|sonnet|haiku|fable) limit$/i;

/** The model family that alone uses this window ("opus", "3p"); null when every model does. */
function windowFamily(w: ProviderWindowQuota): string | null {
  const named = FAMILY_IN_LABEL.exec(w.label);
  return (w.model ?? named?.[1] ?? named?.[2])?.trim().toLowerCase() || null;
}

/** Does a used-up window stop `model`? Without a model: does it stop every model of the provider? */
function windowCountsFor(w: ProviderWindowQuota, model?: string | null): boolean {
  if (EXTRA_BUDGET.test(w.label)) return false;
  const family = windowFamily(w);
  if (!family) return true;
  if (!model) return false;
  if (family === "3p") return isAntigravity3pModel(model);
  const words = (name: string) => `-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-`;
  return words(model).includes(words(family));
}

/** The same quota has different labels, but one family and one length. */
function windowKey(w: ProviderWindowQuota): string {
  return EXTRA_BUDGET.test(w.label)
    ? w.label
    : `${windowFamily(w) ?? ""}|${w.windowDurationMs ?? w.label}`;
}

export { isCloudCreditsBilledModel };

export function isFreeUnlimitedModel(
  providerId: string,
  model: string,
  displayName?: string,
  description?: string,
  creditsPer1M?: { input: number; output: number } | null,
): boolean {
  if (isCloudCreditsBilledModel(providerId, model, creditsPer1M)) return false;
  if (providerId === "acp-opencode") {
    return (
      model.toLowerCase() === "opencode/big-pickle" ||
      /^opencode\/.*-free$/i.test(model) ||
      (creditsPer1M?.input === 0 && creditsPer1M?.output === 0) ||
      /\b(free|unlimited)\b/i.test(`${displayName ?? ""} ${description ?? ""}`)
    );
  }
  return (
    (creditsPer1M?.input === 0 && creditsPer1M?.output === 0) ||
    /\b(free|unlimited)\b/i.test(`${model} ${displayName ?? ""} ${description ?? ""}`)
  );
}

/** A reset stated by an error counts for at most this long: a bad timestamp must not strand a provider (T9). */
export const MAX_PROVIDER_BLOCK_MS = 7 * 24 * 60 * 60_000;

export function markAntigravityBucketCooldown(
  bucket: "1p" | "3p",
  resetsAtMs?: number | null,
  defaultCooldownMs = 10 * 60_000,
): void {
  const now = Date.now();
  const until =
    resetsAtMs && Number.isFinite(resetsAtMs) && resetsAtMs > now
      ? Math.min(resetsAtMs, now + MAX_PROVIDER_BLOCK_MS)
      : now + defaultCooldownMs;
  extendPause(antigravityBucketCooldown, bucket, until, now);
}

function extendPause<K>(pauses: BoundedMap<K, Pause>, key: K, until: number, now: number): void {
  pauses.set(key, { since: now, until: Math.max(until, pauses.get(key)?.until ?? 0) });
}

const RESET_UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** Reset time stated in a rate-limit message ("try again in 2h 5m", "Retry-After: 90", "resets at <ISO>") (T9). */
export function parseResetsAtFromError(errMsg: string, now = Date.now()): number | null {
  const s = errMsg.toLowerCase();
  const rel = s.match(
    /(?:try again|retry|resets?|available again)\s*(?:after|in)\s*:?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/,
  );
  if (rel?.[1]) {
    let ms = 0;
    for (const [, n, unit] of rel[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])[a-z]*/g)) {
      ms += Number(n) * (RESET_UNIT_MS[unit] ?? 0);
    }
    if (ms > 0) return now + ms;
  }
  const retryAfter = s.match(/retry-after:?\s*(\d+)\b/);
  if (retryAfter) return now + Number(retryAfter[1]) * 1_000;
  const abs = errMsg.match(/(?:resets?|try again|available again)\s+(?:at|on)\s+([^;\n()]+?)(?:\.\s|\.?$)/i);
  const at = abs ? Date.parse(abs[1].trim()) : Number.NaN;
  return Number.isFinite(at) && at > now ? at : null;
}

/** "You've hit your Opus limit", "Opus weekly limit reached": the family whose own limit it was. */
const FAMILY_IN_ERROR = /\b(opus|sonnet|haiku|fable)\b[^.;\n]{0,30}\blimit\b/i;

/**
 * Pauses what just hit its limit or went down, until the reset that is known from its numbers or
 * stated in the error, else for a short default. A limit of one model family or of one of
 * Antigravity's two quotas (Gemini, Claude) pauses only those models; everything else pauses the
 * provider.
 */
export function pauseFailedProvider(
  db: ExecutiveCenterDb,
  input: {
    providerId: string | null;
    /** Null when nobody knows which model the chat ran on. */
    model?: string | null;
    kind: "limit" | "outage";
    errorText: string;
  },
): void {
  if (!input.providerId) return;
  const now = Date.now();
  const limit = input.kind === "limit";
  const resetsAtMs = limit ? parseResetsAtFromError(input.errorText, now) : null;
  if (limit && input.providerId === "acp-antigravity" && input.model) {
    markAntigravityBucketCooldown(isAntigravity3pModel(input.model) ? "3p" : "1p", resetsAtMs);
    return;
  }
  const h = db.listProviderHealth().find((x) => x.providerId === input.providerId);
  const windows = windowsInUse(h);
  if (limit && knownQuotaResetAt(input.providerId, windows, now) === null) {
    // The chat's report came first and already says which family has run out.
    if (knownQuotaResetAt(input.providerId, windows, now, input.model) !== null) return;
    const model = FAMILY_IN_ERROR.exec(input.errorText)?.[1];
    const [named] = normalizeQuotaWindows(
      model ? [{ label: `${model} limit`, model, status: "blocked", resetsAtMs: resetsAtMs ?? now + 10 * 60_000 }] : [],
      now,
    );
    if (named && (!input.model || windowCountsFor(named, input.model))) {
      const others = windows.filter((w) => windowKey(w) !== windowKey(named));
      db.upsertProviderHealth({
        providerId: input.providerId,
        status: h?.status ?? "unknown",
        reason: h?.reason ?? "",
        ...withWindowsInUse(h, [...others, { ...named, reportedAtMs: now }]),
      });
      return;
    }
  }
  db.recordProviderCooldown({
    providerId: input.providerId,
    resetsAtMs,
    defaultCooldownMs: limit ? 10 * 60_000 : 4 * 60_000,
    reason: `Auto cooldown (${limit ? "quota or rate limit" : "provider unavailable"}): ${input.errorText.slice(0, 140)}`,
  });
}

export function getActiveAntigravityBucketCooldown(
  bucket: "1p" | "3p",
  now = Date.now(),
): number | null {
  const pause = antigravityBucketCooldown.get(bucket);
  if (!pause) return null;
  if (pause.until <= now) {
    antigravityBucketCooldown.delete(bucket);
    return null;
  }
  return pause.until;
}

export const clearProviderTelemetryState = clearAccountTelemetryStateForTest;

export function markAccountCooldown(
  providerId: string,
  accountId: string,
  resetsAtMs?: number | null,
  defaultCooldownMs = 10 * 60_000,
): void {
  if (!providerId || !accountId) return;
  const now = Date.now();
  const until =
    resetsAtMs && Number.isFinite(resetsAtMs) && resetsAtMs > now
      ? resetsAtMs
      : now + defaultCooldownMs;
  extendPause(accountCooldownByKey, `${providerId}:${accountId}`, until, now);
}

function getActiveAccountCooldown(providerId: string, accountId: string, now: number): number | null {
  const key = `${providerId}:${accountId}`;
  const pause = accountCooldownByKey.get(key);
  if (!pause) return null;
  if (pause.until <= now) {
    accountCooldownByKey.delete(key);
    return null;
  }
  return pause.until;
}

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(`Timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * When the numbers of an account were measured; 0 when nobody knows. Cloudroom reads some accounts
 * again only after minutes, and after a failed reading (`error`) it shows the last good numbers.
 */
function numbersMeasuredAt(account: RawAccountsListEntry, readNow: boolean, now: number): number {
  const checkedAt = Math.max(0, ...(account.windows ?? []).map((w) => w.checkedAt ?? 0));
  return checkedAt || (readNow && !account.error ? now : 0);
}

function normalizeAccountListEntries(
  providerId: string,
  rawList: readonly RawAccountsListEntry[],
  /** The accounts as they are stored, with the limits that chats have reported. */
  known: readonly ProviderAccountQuota[] | undefined,
  policy: SmartHarnessPolicy,
  now: number,
  readNow = false,
): ProviderAccountQuota[] {
  const out: ProviderAccountQuota[] = [];
  for (const a of rawList) {
    if (!a || typeof a.id !== "string" || !a.id.trim()) continue;
    const publicId = toPublicAccountId(providerId, a.id);
    const windows = keepReportedFamilyLimits(
      normalizeQuotaWindows(a.windows, now),
      known?.find((k) => k.id === publicId)?.windows,
      (w) =>
        a.windows?.find((raw) => raw.label === w.label)?.checkedAt ||
        numbersMeasuredAt(a, readNow, now),
      now,
    );
    const deciding = decidingWindows(providerId, windows, now);
    const markedUntil =
      typeof a.limitedUntil === "number" && Number.isFinite(a.limitedUntil) && a.limitedUntil > now
        ? a.limitedUntil
        : null;
    // Cloudroom marks the whole account, also when only one model family has run out there.
    const markIsOfOneFamily =
      markedUntil !== null &&
      knownQuotaResetAt(providerId, windows, now) === null &&
      windows.some(
        (w) =>
          isUsedUp(w, now) &&
          !EXTRA_BUDGET.test(w.label) &&
          Math.abs((w.resetsAtMs ?? 0) - markedUntil) <= 60_000,
      );
    const remoteLimit = markIsOfOneFamily ? null : markedUntil;
    // Turns run on every account that is signed in, also with `limitedLogin` or `error` (only the
    // last reading of its usage failed). With `needsSignIn` Cloudroom refuses to switch to the
    // account until the owner has approved it once, but keeps running on it while it is in use.
    const usable = !a.signedOut && !a.localSignedOut && (Boolean(a.inUse) || !a.needsSignIn);
    const cooldownKey = `${providerId}:${publicId}`;
    if (
      usable &&
      !remoteLimit &&
      deciding.length > 0 &&
      deciding.every((w) => w.usedPercent < 98) &&
      numbersMeasuredAt(a, readNow, now) >= (accountCooldownByKey.get(cooldownKey)?.since ?? 0)
    ) {
      accountCooldownByKey.delete(cooldownKey);
    }
    const localCd = getActiveAccountCooldown(providerId, publicId, now);
    const effectiveLimit =
      localCd && remoteLimit ? Math.max(localCd, remoteLimit) : localCd ?? remoteLimit;
    const baseStatus: ProviderHealthStatus = effectiveLimit ? "blocked" : usable ? "allowed" : "blocked";
    const pacing = computeProviderPacing(deciding, baseStatus, effectiveLimit, policy, now);
    out.push({
      id: publicId,
      label: formatAccountLabel(a),
      plan: typeof a.plan === "string" && a.plan.trim() ? a.plan.trim().slice(0, 40) : null,
      inUse: Boolean(a.inUse),
      usable,
      limitedUntilMs: effectiveLimit,
      windows,
      pacingRegime: usable ? pacing.pacingRegime : "blocked",
      usedPercent: pacing.usedPercent,
      remainingPct: pacing.remainingPct,
      resetsAtMs: pacing.resetsAtMs,
      hoursLeft: pacing.hoursLeft,
      daysLeft: pacing.daysLeft,
      error:
        typeof a.error === "string" && a.error.trim()
          ? redactSensitiveText(a.error.trim()).slice(0, 140)
          : null,
    });
  }
  return out;
}

function pickBestAccountForProvider(
  accounts: readonly ProviderAccountQuota[],
  policy: SmartHarnessPolicy,
  now: number,
  excludeIds: ReadonlySet<string>,
): ProviderAccountQuota | null {
  const eligible = accounts.filter(
    (a) =>
      a.usable &&
      !excludeIds.has(a.id) &&
      a.pacingRegime !== "blocked" &&
      !(a.limitedUntilMs && a.limitedUntilMs > now),
  );
  if (eligible.length === 0) return null;
  const scored = eligible.map((a) => {
    const rem = a.remainingPct ?? 70;
    let score = Math.round((rem / 100) * 30);
    if (policy.autoRedeemSurplus && a.pacingRegime === "redeem_surplus") score += 50;
    if (a.pacingRegime === "conserve") score -= 20;
    if (a.inUse) score += 2;
    return { a, score };
  });
  scored.sort((x, y) => y.score - x.score);
  return scored[0]!.a;
}

const accountsListOutputSchema = z.array(z.unknown());
const accountsUseOutputSchema = z.null();
const providerUsageOutputSchema = z.unknown();

type ProviderUsage = Awaited<ReturnType<RoomPluginApi["sdk"]["system"]["usageLimits"]>>[string];
/** The part of the usage page's answer that is read here; the SDK does not publish its type. */
type UsagePageAnswer = {
  machines?: Array<{
    id: string;
    primary?: boolean;
    /** Set when at least one provider could not be read: its old numbers are shown again. */
    error?: string | null;
    providers: Array<{ providerId: string; inUse?: boolean; usage: ProviderUsage | null }>;
  }>;
};
const USAGE_MAX_AGE_MS = 5 * 60_000;
/** Kept numbers come at once; asking every provider takes longer. */
const USAGE_KEPT_TIMEOUT_MS = 10_000;
const USAGE_READ_TIMEOUT_MS = 30_000;
/** The last failure of the usage page, so that a lasting one is reported once. */
let usagePageProblem = "";
/** How long the last numbers are good enough when the usage page is late. */
const USAGE_KEEP_MS = 10 * 60_000;

/** To say whether a provider is signed in, Cloudroom starts a program of that provider. */
const READINESS_MAX_AGE_MS = 5 * 60_000;
type ProviderStates = Awaited<ReturnType<RoomPluginApi["sdk"]["system"]["providerStates"]>>;
/** What Cloudroom said last, and when. */
type LastAnswers = { states?: { at: number; answer: ProviderStates }; usageAt?: number };
const lastAnswers = new WeakMap<object, LastAnswers>();

function lastAnswersOf(room: RoomPluginApi): LastAnswers {
  let last = lastAnswers.get(room);
  if (!last) lastAnswers.set(room, (last = {}));
  return last;
}

/** Whether the owner is signed out of a provider, as far as Cloudroom has said. One that is missing is not known. */
export function readSignedOut(room: RoomPluginApi): Map<string, boolean> {
  const signedOut = new Map<string, boolean>();
  for (const { providerId, status } of lastAnswersOf(room).states?.answer.providers ?? []) {
    if (status !== "unknown") signedOut.set(providerId, status === "unauthenticated" || status === "expired");
  }
  for (const [providerId, { problem }] of modelListByProvider) {
    if (problem === "sign_in") signedOut.set(providerId, true);
  }
  return signedOut;
}

/** Asks one provider now whether he is signed in to it. The next look of the watchdog starts what waited for it. */
export async function askAboutSignIn(room: RoomPluginApi, db: ExecutiveCenterDb, providerId: string): Promise<void> {
  const { providers } = await room.sdk.system.providerStates({ providerId });
  const last = lastAnswersOf(room);
  const others = (last.states?.answer.providers ?? []).filter((p) => p.providerId !== providerId);
  last.states = { at: last.states?.at ?? 0, answer: { providers: [...others, ...providers] } };
  cachedTelemetry = null;
  if (modelListByProvider.get(providerId)?.problem === "sign_in") {
    await discoverAllProviderCatalogs(room, db, { providerId, force: true });
  }
}

async function fetchProviderAccountsSafe(
  room: RoomPluginApi,
  providerId: MultiAccountProviderId,
  check: "stale" | "manual",
): Promise<RawAccountsListEntry[] | null> {
  if (typeof room.sdk?.plugins?.callRpc !== "function") return null;
  try {
    const res = await withTimeout(
      room.sdk.plugins.callRpc({
        pluginId: "accounts",
        method: "accounts.list",
        input: { provider: providerId, check },
        outputSchema: accountsListOutputSchema,
      }),
      ACCOUNT_LIST_TIMEOUT_MS,
    );
    return Array.isArray(res) ? (res as RawAccountsListEntry[]) : null;
  } catch {
    return null;
  }
}

export type ModelTier = "economy" | "standard" | "frontier";

export type CatalogModelInfo = {
  providerId: string;
  model: string;
  displayName?: string;
  description?: string;
  isDefault: boolean;
  defaultReasoningEffort: string | null;
  supportedEfforts: string[];
  creditsPer1M: { input: number; output: number } | null;
  contextWindow: number | null;
  tier: ModelTier;
  isUncensored: boolean;
  localOnly: boolean;
  isFreeUnlimited?: boolean;
  isCloudCreditsBilled?: boolean;
  /** Missing in the built-in list, which is only a guess until the provider has answered. */
  offer?: ModelOffer;
};

export type ProviderTelemetrySnapshot = {
  updatedAt: number;
  /** Cloudroom itself listed its providers; true for an empty list as well. */
  hostAnswered?: boolean;
  providers: ProviderHealthEntry[];
  readyProviderIds: string[];
  recoveredProviderIds?: string[];
};

export const TELEMETRY_CACHE_TTL_MS = 45_000;

export const STANDARD_PROVIDER_FALLBACK_ORDER: readonly string[] = [
  "codex",
  "claude-code",
  "acp-antigravity",
  "acp-opencode",
];

/** Stands in for a provider's list until its first answer. */
export const BUILTIN_DEFAULT_MODELS: Record<string, readonly CatalogModelInfo[]> = {
  codex: [
    {
      providerId: "codex",
      model: "gpt-6.1-sol",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "economy",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "codex",
      model: "gpt-6.2-sol",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "standard",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "codex",
      model: "gpt-6.3-astra",
      isDefault: true,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
  ],
  "claude-code": [
    {
      providerId: "claude-code",
      model: "claude-sonnet-5",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "max"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "economy",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "claude-code",
      model: "claude-fable-5-2",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high", "max"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "claude-code",
      model: "claude-opus-5[1m]",
      isDefault: true,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high", "max"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "claude-code",
      model: "claude-opus-5-5[1m]",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
  ],
  "acp-antigravity": [
    {
      providerId: "acp-antigravity",
      model: "gemini-4-hydrogen",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["low", "medium", "high"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "economy",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "acp-antigravity",
      model: "gemini-4-carbon",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "standard",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "acp-antigravity",
      model: "gemini-4-neon",
      isDefault: true,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "standard",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "acp-antigravity",
      model: "claude-opus-5-5",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "medium", "high"],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
  ],
  "acp-opencode": [
    {
      providerId: "acp-opencode",
      model: "opencode/big-pickle",
      displayName: "OpenCode/Big Pickle",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["medium"],
      creditsPer1M: { input: 0, output: 0 },
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
      isFreeUnlimited: true,
      isCloudCreditsBilled: false,
    },
    {
      providerId: "acp-opencode",
      model: "opencode/deepseek-v4.1-flash-free",
      displayName: "OpenCode/DeepSeek V4.1 Flash 1214 Free",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["low", "high", "max"],
      creditsPer1M: { input: 0, output: 0 },
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
      isFreeUnlimited: true,
      isCloudCreditsBilled: false,
    },
    {
      providerId: "acp-opencode",
      model: "opencode/nemotron-3.5-super-vl-free",
      displayName: "OpenCode/Nemotron 3.5 Super VL Free",
      isDefault: false,
      defaultReasoningEffort: "high",
      supportedEfforts: ["none", "low", "medium", "high", "xhigh"],
      creditsPer1M: { input: 0, output: 0 },
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
      isFreeUnlimited: true,
      isCloudCreditsBilled: false,
    },
    {
      providerId: "acp-opencode",
      model: "opencode/muse-ember-1.1-free",
      displayName: "OpenCode/Muse Ember 1.1 Free",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      creditsPer1M: { input: 0, output: 0 },
      contextWindow: null,
      tier: "standard",
      isUncensored: false,
      localOnly: false,
      isFreeUnlimited: true,
      isCloudCreditsBilled: false,
    },
    {
      providerId: "acp-opencode",
      model: "opencode/mimo-v2.6-flash-free",
      displayName: "OpenCode/MiMo-V2.6-Flash Free",
      isDefault: false,
      defaultReasoningEffort: "medium",
      supportedEfforts: ["medium"],
      creditsPer1M: { input: 0, output: 0 },
      contextWindow: null,
      tier: "economy",
      isUncensored: false,
      localOnly: false,
      isFreeUnlimited: true,
      isCloudCreditsBilled: false,
    },
  ],
  "cloudroom-agent": [
    {
      providerId: "cloudroom-agent",
      model: "cloudroom/deepseek-v4.1-flash-1214",
      isDefault: false,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: null,
      contextWindow: null,
      tier: "economy",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "cloudroom-agent",
      model: "cloudroom/claude-sonnet-5.5",
      isDefault: false,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: null,
      contextWindow: null,
      tier: "standard",
      isUncensored: false,
      localOnly: false,
    },
    {
      providerId: "cloudroom-agent",
      model: "cloudroom/gpt-6.3-astra",
      isDefault: true,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: null,
      contextWindow: null,
      tier: "frontier",
      isUncensored: false,
      localOnly: false,
    },
  ],
  uncensored: [
    {
      providerId: "uncensored",
      model: "uncensored/glm-5-3-flash-uncensored",
      isDefault: false,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: { input: 162, output: 541 },
      contextWindow: null,
      tier: "economy",
      isUncensored: true,
      localOnly: false,
    },
    {
      providerId: "uncensored",
      model: "uncensored/deepseek-v4-1-flash-1214-uncensored",
      isDefault: true,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: { input: 234, output: 877 },
      contextWindow: null,
      tier: "standard",
      isUncensored: true,
      localOnly: false,
    },
    {
      providerId: "uncensored",
      model: "uncensored/glm-5-4-uncensored",
      isDefault: false,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: { input: 2820, output: 5170 },
      contextWindow: null,
      tier: "frontier",
      isUncensored: true,
      localOnly: false,
    },
    {
      providerId: "uncensored",
      model: "uncensored/kimi-k3-1-pro-abliterated",
      isDefault: false,
      defaultReasoningEffort: null,
      supportedEfforts: [],
      creditsPer1M: { input: 2350, output: 11750 },
      contextWindow: null,
      tier: "frontier",
      isUncensored: true,
      localOnly: false,
    },
  ],
};

let cachedTelemetry: ProviderTelemetrySnapshot | null = null;
let inFlightRefresh: Promise<ProviderTelemetrySnapshot> | null = null;
const notifiedRedeemCycles = new Map<string, string>();

export function getCachedTelemetry(): ProviderTelemetrySnapshot | null {
  return cachedTelemetry;
}

export function setCachedTelemetryForTest(snapshot: ProviderTelemetrySnapshot | null): void {
  cachedTelemetry = snapshot;
  if (!snapshot) notifiedRedeemCycles.clear();
}

export function inferWindowDurationMs(label: string): number | null {
  const s = label.toLowerCase();
  if (/5\s*h|session|five[- ]hour/.test(s)) return 5 * 3_600_000;
  if (/day|daily|24\s*h/.test(s)) return 24 * 3_600_000;
  if (/week|7\s*d|weekly/.test(s)) return 7 * 86_400_000;
  if (/month|30\s*d|monthly|cloud credits|billing|period/.test(s)) return 30 * 86_400_000;
  return null;
}

function parseResetMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? Math.round(num * 1000) : Math.round(num);
    }
  }
  return null;
}

export function normalizeQuotaWindows(
  rawWindows: unknown,
  now = Date.now(),
): ProviderWindowQuota[] {
  if (!Array.isArray(rawWindows)) return [];
  const out: ProviderWindowQuota[] = [];
  for (const w of rawWindows) {
    if (!w || typeof w !== "object") continue;
    const obj = w as Record<string, unknown>;
    // A chat reports most used-up windows without a number.
    const rawUsed =
      obj.status === "blocked"
        ? 100
        : typeof obj.usedPercent === "number"
          ? obj.usedPercent
          : typeof obj.used_percent === "number"
            ? obj.used_percent
            : null;
    if (rawUsed === null || !Number.isFinite(rawUsed)) continue;
    const usedPercent = Math.max(0, Math.min(100, Math.round(rawUsed)));
    const remainingPct = Math.max(0, 100 - usedPercent);
    const label = String(obj.label ?? obj.name ?? "Quota").trim().slice(0, 60) || "Quota";
    const model = typeof obj.model === "string" ? obj.model.trim().slice(0, 60) : "";
    const resetsAtMs = parseResetMs(obj.resetsAtMs ?? obj.resetsAt ?? obj.resets_at);
    const windowDurationMs =
      typeof obj.windowDurationMs === "number" && Number.isFinite(obj.windowDurationMs) && obj.windowDurationMs > 0
        ? obj.windowDurationMs
        : inferWindowDurationMs(label);
    const hoursLeft =
      resetsAtMs !== null && resetsAtMs > now
        ? Math.round(((resetsAtMs - now) / 3_600_000) * 10) / 10
        : null;
    const daysLeft = hoursLeft !== null ? Math.round((hoursLeft / 24) * 10) / 10 : null;
    out.push({
      label,
      ...(model ? { model } : {}),
      usedPercent,
      remainingPct,
      resetsAtMs,
      windowDurationMs,
      hoursLeft,
      daysLeft,
    });
  }
  return out;
}

const isUsedUp = (w: ProviderWindowQuota, now: number) =>
  w.usedPercent >= 98 && (w.resetsAtMs === null || w.resetsAtMs > now);

/** What Cloudroom passes on when the provider of a chat reports its limits. */
export type RateLimitReport =
  PluginThreadEventPayloads["experimental_provider.rateLimits"]["rateLimits"];

/** The numbers of the login that chats start on now: its account's, else the provider's own. */
export function windowsInUse(h: ProviderHealthEntry | undefined): ProviderWindowQuota[] {
  const own = h?.accounts?.find((a) => a.inUse)?.windows ?? [];
  return own.length > 0 ? own : h?.windows ?? [];
}

/** Both places that keep those numbers, for a write to the provider's row. */
export function withWindowsInUse(
  h: ProviderHealthEntry | undefined,
  windows: ProviderWindowQuota[],
): { windows: ProviderWindowQuota[]; accounts: ProviderAccountQuota[] } {
  return {
    windows,
    accounts: (h?.accounts ?? []).map((a) => (a.inUse ? { ...a, windows } : a)),
  };
}

/**
 * What a chat's report says about its provider. It names only the windows its turn touched, so the
 * others stay known until their reset. When only a model family has run out, the provider itself is
 * not blocked: the family's window says until when its models wait.
 */
export function readRateLimitReport(
  known: readonly ProviderWindowQuota[],
  report: RateLimitReport,
  reportedAtMs: number,
): { windows: ProviderWindowQuota[]; status: ProviderHealthStatus; blockedUntilMs: number | null } {
  const now = reportedAtMs;
  const windows = new Map(
    known.filter((w) => w.resetsAtMs === null || w.resetsAtMs > now).map((w) => [windowKey(w), w]),
  );
  const blocking: ProviderWindowQuota[] = [];
  for (const raw of report.windows) {
    const [w] = normalizeQuotaWindows([{ ...raw, usedPercent: raw.usedPercent ?? 0 }], now);
    if (!w) continue;
    const key = windowKey(w);
    if (raw.status === "blocked") blocking.push(w);
    if (raw.status === "blocked" || raw.usedPercent !== undefined) {
      windows.set(key, { ...w, reportedAtMs });
    } else if (raw.status !== "unknown" && (windows.get(key)?.usedPercent ?? 0) >= 98) {
      // Open again, without a number: what was known is out of date.
      windows.delete(key);
    }
  }
  const ofProvider = blocking.filter((w) => EXTRA_BUDGET.test(w.label) || windowFamily(w) === null);
  return {
    windows: [...windows.values()],
    status:
      report.status === "blocked" && blocking.length > 0 && ofProvider.length === 0
        ? "allowed"
        : report.status,
    blockedUntilMs: Math.max(0, ...ofProvider.map((w) => w.resetsAtMs ?? 0)) || null,
  };
}

/**
 * Cloudroom's own numbers never show some family limits that a chat has reported ("Weekly Opus
 * limit"). Such a limit stays until its reset, or until newer numbers name the same quota.
 */
function keepReportedFamilyLimits(
  measured: readonly ProviderWindowQuota[],
  known: readonly ProviderWindowQuota[] | undefined,
  measuredAt: (w: ProviderWindowQuota) => number,
  now: number,
): ProviderWindowQuota[] {
  const kept = (known ?? []).filter(
    (w) =>
      w.reportedAtMs !== undefined &&
      w.resetsAtMs !== null &&
      isUsedUp(w, now) &&
      !windowCountsFor(w) &&
      !measured.some((m) => windowKey(m) === windowKey(w) && measuredAt(m) >= w.reportedAtMs!),
  );
  const keptKeys = new Set(kept.map(windowKey));
  return [...measured.filter((m) => !keptKeys.has(windowKey(m))), ...kept];
}

export function computeProviderPacing(
  storedWindows: readonly ProviderWindowQuota[],
  status: ProviderHealthStatus,
  cooldownResetsAtMs: number | null,
  policy: SmartHarnessPolicy,
  now = Date.now(),
): {
  pacingRegime: ProviderPacingRegime;
  effectiveStatus: ProviderHealthStatus;
  primaryWindow: ProviderWindowQuota | null;
  limitingWindow: ProviderWindowQuota | null;
  usedPercent: number | null;
  remainingPct: number | null;
  resetsAtMs: number | null;
  hoursLeft: number | null;
  daysLeft: number | null;
} {
  const activeCooldown =
    status === "blocked" && (cooldownResetsAtMs === null || cooldownResetsAtMs > now);
  // A window whose reset has passed is refilled: its stored percentage says nothing any more.
  const windows = storedWindows.filter((w) => w.resetsAtMs === null || w.resetsAtMs > now);

  const limitingWindow =
    windows.length > 0
      ? [...windows].sort((a, b) => b.usedPercent - a.usedPercent)[0]!
      : null;

  // Choose the longest active window (weekly/monthly) for days-to-reset burn-rate pacing.
  const futureWindows = windows.filter((w) => w.resetsAtMs !== null && w.resetsAtMs > now);
  const primaryWindow =
    futureWindows.length > 0
      ? [...futureWindows].sort((a, b) => {
          const da = a.windowDurationMs ?? (a.resetsAtMs! - now);
          const db = b.windowDurationMs ?? (b.resetsAtMs! - now);
          return db - da;
        })[0]!
      : limitingWindow;

  const shortWindows = windows.filter(
    (w) => w.windowDurationMs !== null && w.windowDurationMs <= 6 * 3_600_000,
  );
  const shortWindowNearLimit = shortWindows.some((w) => w.usedPercent >= 85);

  const blockedByQuota = Boolean(limitingWindow && limitingWindow.usedPercent >= 98);
  const usedPercent = primaryWindow?.usedPercent ?? limitingWindow?.usedPercent ?? null;
  const remainingPct =
    primaryWindow?.remainingPct ??
    (usedPercent !== null ? Math.max(0, 100 - usedPercent) : null);
  // Blocked until the last thing that blocks it is over: the cooldown and every full window.
  const resetsAtMs =
    activeCooldown || blockedByQuota
      ? Math.max(
          activeCooldown ? cooldownResetsAtMs ?? 0 : 0,
          ...windows.filter((w) => w.usedPercent >= 98).map((w) => w.resetsAtMs ?? 0),
        ) || null
      : primaryWindow?.resetsAtMs ?? cooldownResetsAtMs ?? null;
  const hoursLeft =
    resetsAtMs !== null && resetsAtMs > now
      ? Math.round(((resetsAtMs - now) / 3_600_000) * 10) / 10
      : null;
  const daysLeft = hoursLeft !== null ? Math.round((hoursLeft / 24) * 10) / 10 : null;

  if (activeCooldown || blockedByQuota) {
    return {
      pacingRegime: "blocked",
      effectiveStatus: "blocked",
      primaryWindow,
      limitingWindow,
      usedPercent: limitingWindow?.usedPercent ?? usedPercent,
      remainingPct: limitingWindow?.remainingPct ?? remainingPct,
      resetsAtMs,
      hoursLeft,
      daysLeft,
    };
  }

  const pHours =
    primaryWindow?.resetsAtMs && primaryWindow.resetsAtMs > now
      ? (primaryWindow.resetsAtMs - now) / 3_600_000
      : null;
  const pDays = pHours !== null ? pHours / 24 : null;
  const pRemaining = primaryWindow?.remainingPct ?? null;
  const pDurationHours = primaryWindow?.windowDurationMs
    ? primaryWindow.windowDurationMs / 3_600_000
    : null;

  // Surplus redemption (Option 2.c default: <= 36h left AND >= 35% remaining, or <= 18h AND >= 20%)
  if (
    policy.autoRedeemSurplus &&
    !shortWindowNearLimit &&
    pHours !== null &&
    pRemaining !== null &&
    ((pHours <= policy.redeemHoursThreshold && pRemaining >= policy.redeemMinRemainingPct) ||
      (pHours <= Math.max(6, Math.round(policy.redeemHoursThreshold / 2)) &&
        pRemaining >= Math.max(15, Math.round(policy.redeemMinRemainingPct * 0.57))))
  ) {
    return {
      pacingRegime: "redeem_surplus",
      effectiveStatus: "allowed",
      primaryWindow,
      limitingWindow,
      usedPercent: pRemaining !== null ? 100 - pRemaining : usedPercent,
      remainingPct: pRemaining,
      resetsAtMs: primaryWindow?.resetsAtMs ?? resetsAtMs,
      hoursLeft: Math.round(pHours * 10) / 10,
      daysLeft: Math.round((pHours / 24) * 10) / 10,
    };
  }

  // Conserve mode when quota is tight or many days remain before reset.
  if (limitingWindow && limitingWindow.usedPercent >= 80) {
    return {
      pacingRegime: "conserve",
      effectiveStatus: "warning",
      primaryWindow,
      limitingWindow,
      usedPercent: limitingWindow.usedPercent,
      remainingPct: limitingWindow.remainingPct,
      resetsAtMs: primaryWindow?.resetsAtMs ?? limitingWindow.resetsAtMs ?? resetsAtMs,
      hoursLeft,
      daysLeft,
    };
  }

  if (pHours !== null && pDays !== null && pRemaining !== null) {
    const expectedRemaining =
      pDurationHours && pDurationHours > 0
        ? Math.min(100, Math.max(0, (pHours / pDurationHours) * 100))
        : null;
    if (
      pDays >= policy.conserveDaysThreshold &&
      (pRemaining <= 35 || (expectedRemaining !== null && pRemaining < expectedRemaining - 10))
    ) {
      return {
        pacingRegime: "conserve",
        effectiveStatus: "warning",
        primaryWindow,
        limitingWindow,
        usedPercent: 100 - pRemaining,
        remainingPct: pRemaining,
        resetsAtMs: primaryWindow?.resetsAtMs ?? resetsAtMs,
        hoursLeft: Math.round(pHours * 10) / 10,
        daysLeft: Math.round(pDays * 10) / 10,
      };
    }
    if (pDays >= Math.max(3, policy.conserveDaysThreshold + 1) && pRemaining < 85) {
      return {
        pacingRegime: "conserve",
        effectiveStatus: "allowed",
        primaryWindow,
        limitingWindow,
        usedPercent: 100 - pRemaining,
        remainingPct: pRemaining,
        resetsAtMs: primaryWindow?.resetsAtMs ?? resetsAtMs,
        hoursLeft: Math.round(pHours * 10) / 10,
        daysLeft: Math.round(pDays * 10) / 10,
      };
    }
    return {
      pacingRegime: "balanced",
      effectiveStatus: "allowed",
      primaryWindow,
      limitingWindow,
      usedPercent: 100 - pRemaining,
      remainingPct: pRemaining,
      resetsAtMs: primaryWindow?.resetsAtMs ?? resetsAtMs,
      hoursLeft: Math.round(pHours * 10) / 10,
      daysLeft: Math.round(pDays * 10) / 10,
    };
  }

  return {
    pacingRegime: "unknown",
    effectiveStatus: status === "warning" ? "warning" : "allowed",
    primaryWindow,
    limitingWindow,
    usedPercent,
    remainingPct,
    resetsAtMs,
    hoursLeft,
    daysLeft,
  };
}

/** The windows that count for one of Antigravity's two separate quotas (Gemini 1P, Claude 3P). */
function antigravityBucketWindows(
  windows: readonly ProviderWindowQuota[],
  bucket: "1p" | "3p",
): ProviderWindowQuota[] {
  if (bucket === "1p") return windows.filter((w) => !isAntigravity3pWindow(w.label));
  const isShort = (w: ProviderWindowQuota) =>
    w.windowDurationMs !== null && w.windowDurationMs <= 6 * 3_600_000;
  const own = windows.filter((w) => isAntigravity3pWindow(w.label));
  // Without five hours of their own, the Claude models are judged by Google's as well.
  return own.some(isShort) ? own : windows.filter((w) => own.includes(w) || isShort(w));
}

/** The windows that decide whether a provider can work at all, for Antigravity those of its freer quota. */
function decidingWindows(
  providerId: string,
  windows: readonly ProviderWindowQuota[],
  now: number,
): ProviderWindowQuota[] {
  if (providerId !== "acp-antigravity" || !windows.some((w) => isAntigravity3pWindow(w.label))) {
    return windows.filter((w) => windowCountsFor(w));
  }
  const out = (list: readonly ProviderWindowQuota[]) => list.some((w) => isUsedUp(w, now));
  const gemini = antigravityBucketWindows(windows, "1p");
  const claude = antigravityBucketWindows(windows, "3p");
  return out(gemini) && !out(claude) ? claude : gemini;
}

/**
 * When quota that is known to be used up comes back, for `model` or without one for the provider as
 * a whole; null when no full window has a future reset.
 */
export function knownQuotaResetAt(
  providerId: string,
  windows: readonly ProviderWindowQuota[],
  now = Date.now(),
  model?: string | null,
): number | null {
  const latestReset = (list: readonly ProviderWindowQuota[]): number =>
    Math.max(0, ...list.filter((w) => isUsedUp(w, now)).map((w) => w.resetsAtMs ?? 0));
  if (providerId === "acp-antigravity" && windows.some((w) => isAntigravity3pWindow(w.label))) {
    // Two separate quotas: the provider is out only while both are, and returns with the first.
    const p1 = latestReset(antigravityBucketWindows(windows, "1p"));
    const p3 = latestReset(antigravityBucketWindows(windows, "3p"));
    if (model) return (isAntigravity3pModel(model) ? p3 : p1) || null;
    return p1 && p3 ? Math.min(p1, p3) : null;
  }
  return latestReset(windows.filter((w) => windowCountsFor(w, model))) || null;
}

export function computeAntigravityBucketPacing(
  windows: readonly ProviderWindowQuota[],
  baseStatus: ProviderHealthStatus,
  cooldownResetsAtMs: number | null,
  policy: SmartHarnessPolicy,
  bucket: "1p" | "3p",
  now = Date.now(),
) {
  const has3p = windows.some((w) => isAntigravity3pWindow(w.label));
  const bucketWindows =
    bucket === "3p" && !has3p ? windows : antigravityBucketWindows(windows, bucket);
  const bucketCd = getActiveAntigravityBucketCooldown(bucket, now);
  const effectiveCd =
    bucketCd && cooldownResetsAtMs && cooldownResetsAtMs > now
      ? Math.max(bucketCd, cooldownResetsAtMs)
      : bucketCd ?? (has3p ? null : cooldownResetsAtMs);
  const effectiveBase: ProviderHealthStatus = effectiveCd
    ? "blocked"
    : has3p
      ? "allowed"
      : baseStatus;
  return computeProviderPacing(bucketWindows, effectiveBase, effectiveCd, policy, now);
}

export function computeEffectiveProviderPacing(
  providerId: string,
  windows: readonly ProviderWindowQuota[],
  status: ProviderHealthStatus,
  cooldownResetsAtMs: number | null,
  policy: SmartHarnessPolicy,
  now = Date.now(),
) {
  if (
    providerId === "acp-antigravity" &&
    windows.some((w) => isAntigravity3pWindow(w.label))
  ) {
    const p1 = computeAntigravityBucketPacing(windows, status, cooldownResetsAtMs, policy, "1p", now);
    const p3 = computeAntigravityBucketPacing(windows, status, cooldownResetsAtMs, policy, "3p", now);
    const p1Blocked = p1.effectiveStatus === "blocked";
    const p3Blocked = p3.effectiveStatus === "blocked";
    if (p1Blocked && !p3Blocked) {
      return {
        ...p3,
        effectiveStatus: "warning" as ProviderHealthStatus,
        pacingRegime: p3.pacingRegime === "blocked" ? ("conserve" as ProviderPacingRegime) : p3.pacingRegime,
      };
    }
    if (p3Blocked && !p1Blocked) {
      return {
        ...p1,
        effectiveStatus:
          p1.effectiveStatus === "allowed" ? ("warning" as ProviderHealthStatus) : p1.effectiveStatus,
      };
    }
    if (p1Blocked && p3Blocked) {
      return {
        ...((p3.resetsAtMs ?? Infinity) < (p1.resetsAtMs ?? Infinity) ? p3 : p1),
        effectiveStatus: "blocked" as ProviderHealthStatus,
        pacingRegime: "blocked" as ProviderPacingRegime,
      };
    }
    return p1;
  }
  return computeProviderPacing(
    decidingWindows(providerId, windows, now),
    status,
    cooldownResetsAtMs,
    policy,
    now,
  );
}

export function classifyModelTier(
  providerId: string,
  model: string,
  creditsPer1M?: { input: number; output: number } | null,
): ModelTier {
  if (creditsPer1M && Number.isFinite(creditsPer1M.output) && creditsPer1M.output > 0) {
    if (creditsPer1M.output <= 1500) return "economy";
    if (creditsPer1M.output >= 5000) return "frontier";
    return "standard";
  }
  const m = model.toLowerCase();
  if (/big-pickle|nemotron-3\.5-super|deepseek-v4\.1-flash-free/.test(m)) return "frontier";
  if (/muse-ember/.test(m)) return "standard";
  // "mini" counts only as a word of its own: "gemini" is not a small model.
  if (/flash|(?<![a-z])mini(?![a-z])|haiku|luna|hydrogen|helium|6\.1-sol|5\.6/.test(m)) return "economy";
  if (/fable|opus|astra|neon|pro-orchestrator|glm-5-4|glm-5\.4|kimi-k3-1-pro|kimi-k3\.1-pro|abliterated/.test(m)) {
    return "frontier";
  }
  if (providerId === "codex" && /6\.2-sol|6\.1-terra/.test(m)) return "standard";
  if (/sonnet|carbon|terra|glm-5-3/.test(m)) return "standard";
  return "standard";
}

type ProviderModelsAnswer = Awaited<
  ReturnType<RoomPluginApi["sdk"]["providers"]["models"]>
>;

/** The one entry of an agent that does not tell its models. */
const PLACEHOLDER_MODEL = "acp-default";
const MAX_MODEL_ID_LENGTH = 160;

function toModelListProblem(
  error: NonNullable<ProviderModelsAnswer["modelLoadError"]>,
): ModelListProblem {
  if (error.hostUnavailable) return "offline";
  if (error.updateHint) return "outdated";
  if (error.code === "provider_unavailable") return "unavailable";
  if (error.code === "missing_executable") return "not_installed";
  if (error.code === "auth_required") return "sign_in";
  return error.code === "timeout" ? "timeout" : "unreadable";
}

function toCatalogModel(
  providerId: string,
  m: ProviderModelsAnswer["models"][number],
  offer: ModelOffer,
): CatalogModelInfo {
  const price = m.modelInfo?.creditsPer1M;
  const creditsPer1M = price ? { input: price.input, output: price.output } : null;
  const displayName = m.displayName.trim().slice(0, 160) || m.model;
  const description = m.description.trim().slice(0, 240);
  return {
    providerId,
    model: m.model,
    displayName,
    description,
    isDefault: m.isDefault,
    defaultReasoningEffort: m.defaultReasoningEffort,
    supportedEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    creditsPer1M,
    contextWindow: m.modelInfo?.contextWindow ?? null,
    tier: classifyModelTier(providerId, m.model, creditsPer1M),
    isUncensored: isUncensoredModel(providerId, m.model),
    localOnly: m.localOnly === true,
    isFreeUnlimited: isFreeUnlimitedModel(providerId, m.model, displayName, description, creditsPer1M),
    isCloudCreditsBilled: isCloudCreditsBilledModel(providerId, m.model, creditsPer1M),
    offer,
  };
}

/** What Cloudroom's answer says about this provider; `models` is empty when it says nothing. */
function readProviderModels(
  providerId: string,
  answer: ProviderModelsAnswer,
): Omit<ProviderModelList, "updatedAt"> {
  if (!answer?.providers) return { models: [], complete: false, problem: "unreadable" };
  // Asked for a provider it does not know, Cloudroom answers with the models of another one.
  if (!answer.providers.some((p) => p.id === providerId)) {
    return { models: [], complete: false, problem: "unavailable" };
  }
  const error = answer.modelLoadError;
  // While the computer is unknown only the models are listed that the owner typed in ("private").
  const fromProvider = answer.models.filter((m) => !m.private);
  const readable = (m: { model: string }) => m.model.length <= MAX_MODEL_ID_LENGTH;
  return {
    models:
      fromProvider.length === 0
        ? []
        : [
            ...answer.models
              .filter(readable)
              // With an error these are Cloudroom's own stand-ins, not the provider's answer.
              .map((m) => toCatalogModel(providerId, m, error ? "unconfirmed" : "offered")),
            ...answer.selectedOnlyModels
              .filter(readable)
              .map((m) => toCatalogModel(providerId, m, "existing_only")),
          ],
    complete: !error && fromProvider.some((m) => m.model !== PLACEHOLDER_MODEL),
    problem: error ? toModelListProblem(error) : fromProvider.length === 0 ? "unreadable" : null,
  };
}

function rememberProviderModels(
  providerId: string,
  read: Omit<ProviderModelList, "updatedAt">,
  askedAt: number,
): void {
  const prev = modelListByProvider.get(providerId);
  if (prev && prev.updatedAt > askedAt) return;
  // The last list that the provider gave itself stands until it gives another one.
  const kept = prev?.complete || read.models.length === 0 ? prev : undefined;
  const { models, complete } = read.complete || !kept ? read : kept;
  const isKnown =
    prev?.complete === complete &&
    prev.models.length === models.length &&
    prev.models.every((m, i) => m.model === models[i]!.model);
  if (!isKnown) modelListsVersion += 1;
  modelListByProvider.set(providerId, { models, complete, problem: read.problem, updatedAt: askedAt });
}

function toCatalogModelItem(m: CatalogModelInfo): ProviderCatalogModelItem {
  const billed =
    m.isCloudCreditsBilled ??
    isCloudCreditsBilledModel(m.providerId, m.model, m.creditsPer1M);
  const freeUnlimited =
    m.isFreeUnlimited ??
    isFreeUnlimitedModel(m.providerId, m.model, m.displayName, m.description, m.creditsPer1M);
  return {
    providerId: m.providerId,
    model: m.model,
    displayName: m.displayName || m.model,
    description: m.description ?? "",
    isDefault: m.isDefault,
    defaultReasoningEffort: m.defaultReasoningEffort,
    supportedEfforts: [...m.supportedEfforts],
    creditsPer1M: m.creditsPer1M ? { ...m.creditsPer1M } : null,
    contextWindow: m.contextWindow,
    tier: m.tier,
    isUncensored: m.isUncensored,
    localOnly: m.localOnly,
    isFreeUnlimited: freeUnlimited,
    isCloudCreditsBilled: billed,
    offer: m.offer ?? "unconfirmed",
  };
}

export async function discoverAllProviderCatalogs(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts?: {
    force?: boolean;
    providerId?: string;
    restartDiscovery?: boolean;
    /** Nobody is looking: ask rarely, and only the providers that work may go to. */
    background?: boolean;
    /** Only the lists read before; asks no provider. */
    known?: boolean;
  },
): Promise<{
  updatedAt: number;
  providers: ProviderCatalogGroup[];
}> {
  const now = Date.now();
  const healthList = db.listProviderHealth();
  const healthMap = new Map(healthList.map((h) => [h.providerId, h]));
  const policy = db.getSmartHarnessPolicy();
  const ctrl = db.getUnifiedModelControllerState();
  const hiddenSet = new Set(ctrl.hiddenCloudroomProviderIds ?? []);

  // Gather every known provider in deterministic order.
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const displayNames = new Map<string, string>();
  const pushPid = (pidRaw: unknown, nameRaw?: unknown) => {
    const pid = typeof pidRaw === "string" ? pidRaw.trim() : "";
    if (!pid) return;
    if (typeof nameRaw === "string" && nameRaw.trim()) {
      displayNames.set(pid, nameRaw.trim().slice(0, 120));
    }
    if (!seen.has(pid)) {
      seen.add(pid);
      orderedIds.push(pid);
    }
  };

  // Prefer live providers.list() ordering first.
  if (typeof room.sdk?.providers?.list === "function") {
    try {
      const listRes = await withTimeout(room.sdk.providers.list(), 4000);
      const list = Array.isArray(listRes)
        ? listRes
        : Array.isArray((listRes as { providers?: unknown[] })?.providers)
          ? (listRes as { providers: Array<Record<string, unknown>> }).providers
          : [];
      for (const p of list) {
        const po = p as Record<string, unknown>;
        pushPid(po.providerId ?? po.id, po.displayName ?? po.name);
      }
    } catch {
      // Non-fatal; fall back to providerStates & DB health rows.
    }
  }
  for (const h of healthList) {
    pushPid(h.providerId, h.displayName);
  }
  for (const pid of Object.keys(BUILTIN_DEFAULT_MODELS)) {
    pushPid(pid);
  }
  for (const e of [...policy.autoModelPlan, ...policy.uncensoredModelPlan]) {
    pushPid(e.providerId);
  }

  const targetIds = opts?.providerId
    ? [opts.providerId.trim()].filter(Boolean)
    : orderedIds;

  const planned = new Set([...policy.autoModelPlan, ...policy.uncensoredModelPlan].map((e) => e.providerId));
  const isStale = (pid: string): boolean => {
    if (opts?.force || opts?.restartDiscovery) return true;
    const entry = modelListByProvider.get(pid);
    if (!entry) return true;
    // A list that the owner's own models are on is asked for again soon when it could not be read.
    const rarely = opts?.background && !(entry.problem && planned.has(pid));
    return now - entry.updatedAt > (rarely ? CATALOG_BACKGROUND_TTL_MS : CATALOG_CACHE_TTL_MS);
  };
  const isInUse = (pid: string): boolean => {
    if (planned.has(pid) || pid === "cloudroom-agent") return true;
    return healthMap.get(pid)?.enabledInCloudroom !== false && !hiddenSet.has(pid);
  };

  const toFetch = opts?.known
    ? []
    : opts?.providerId
      ? targetIds
      : orderedIds.filter((pid) => {
          const h = healthMap.get(pid);
          if (h?.ready === false) return false;
          if (opts?.background && !opts.force && !isInUse(pid)) return false;
          return isStale(pid);
        });

  const canCallModels = typeof room.sdk?.providers?.models === "function";
  if (canCallModels && toFetch.length > 0) {
    const askProvider = async (providerId: string): Promise<ProviderModelsAnswer> => {
      if (opts?.restartDiscovery && opts.providerId === providerId) {
        try {
          return await withTimeout(room.sdk.providers.restartModelDiscovery({ providerId }), 8000);
        } catch {
          // Not every provider can start its search again; the normal question remains.
        }
      }
      return room.sdk.providers.models({ providerId });
    };
    const fetchOne = async (pid: string) => {
      const known = modelListByProvider.get(pid)?.problem;
      const remember = (answer: ProviderModelsAnswer) =>
        rememberProviderModels(pid, readProviderModels(pid, answer), now);
      const answer = askProvider(pid);
      let detail: unknown;
      try {
        const res = await withTimeout(answer, opts?.restartDiscovery ? 14_000 : 6000);
        remember(res);
        detail = res?.modelLoadError?.detail ?? res?.modelLoadError?.code;
      } catch (err) {
        detail = err;
        const problem = /time(d )?out/i.test(String(err)) ? "timeout" : "unreadable";
        rememberProviderModels(pid, { models: [], complete: false, problem }, now);
        // An answer that comes later still counts.
        void answer.then(remember).catch(() => undefined);
      }
      const problem = modelListByProvider.get(pid)?.problem;
      if (problem && problem !== known) {
        // Only a list that the owner's plan needs is worth a warning.
        const isNeeded = planned.size > 0 ? planned.has(pid) : isInUse(pid);
        room.log?.[isNeeded ? "warn" : "info"]?.(
          `Model list of ${pid} not read (${problem}): ${redactSensitiveText(String(detail ?? "no list")).slice(0, 200)}`,
        );
      }
    };
    // Four at a time, and a provider that does not answer holds up nobody but itself.
    const waiting = [...toFetch];
    const askNext = async (): Promise<void> => {
      for (let pid = waiting.shift(); pid !== undefined; pid = waiting.shift()) await fetchOne(pid);
    };
    await Promise.all(Array.from({ length: 4 }, askNext));
    if (!opts?.providerId) catalogLastFullSyncAt = now;
  }

  const groups: ProviderCatalogGroup[] = [];
  for (const pid of orderedIds) {
    const h = healthMap.get(pid);
    const chosen = new Set(
      [...policy.autoModelPlan, ...policy.uncensoredModelPlan]
        .filter((e) => e.providerId === pid)
        .map((e) => e.model),
    );
    const listed = getCatalogModelsForProvider(pid).filter(
      (m) => m.offer !== "existing_only" || chosen.has(m.model),
    );
    // A list that is too long for the settings never loses a model of the owner's own lists.
    let others = MAX_CATALOG_MODELS - listed.filter((m) => chosen.has(m.model)).length;
    const enabledInCloudroom = h
      ? h.enabledInCloudroom !== false
      : ctrl.cloudroomConfigSynced
        ? !hiddenSet.has(pid)
        : true;
    const ready = h ? h.ready !== false : true;
    groups.push({
      providerId: pid,
      displayName: displayNames.get(pid) || h?.displayName || pid,
      ready,
      enabledInCloudroom,
      pickerOrder: h?.pickerOrder ?? null,
      status: h?.status ?? "unknown",
      remainingPct: h?.remainingPct ?? null,
      hoursLeft: h?.hoursLeft ?? null,
      daysLeft: h?.daysLeft ?? null,
      pacingRegime: h?.pacingRegime ?? "unknown",
      loadError: modelListByProvider.get(pid)?.problem ?? null,
      models: listed.filter((m) => chosen.has(m.model) || others-- > 0).map(toCatalogModelItem),
    });
  }

  groups.sort((a, b) => {
    if (a.enabledInCloudroom !== b.enabledInCloudroom) {
      return a.enabledInCloudroom ? -1 : 1;
    }
    const pa = a.pickerOrder ?? 999;
    const pb = b.pickerOrder ?? 999;
    if (pa !== pb) return pa - pb;
    if (a.ready !== b.ready) return a.ready ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return {
    updatedAt: catalogLastFullSyncAt || now,
    providers: groups,
  };
}

export function emitRedeemSurplusBannerIfNeeded(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  entry: ProviderHealthEntry,
): void {
  const policy = db.getSmartHarnessPolicy();
  if (!policy.notifyOnUncensoredAndRedeem) return;
  const { resetsAtMs, remainingPct } = entry;
  if (entry.pacingRegime !== "redeem_surplus" || !resetsAtMs || typeof remainingPct !== "number") return;
  const cycleKey = `${resetsAtMs}`;
  if (notifiedRedeemCycles.get(entry.providerId) === cycleKey) return;
  notifiedRedeemCycles.set(entry.providerId, cycleKey);

  const name = isolated(entry.displayName || entry.providerId);
  const left = Math.round(remainingPct);
  const now = Date.now();
  const say = sayInBoardLanguage(db);
  const title = say(`تتجدد حصة ${name} قريباً`, `The allowance of ${name} renews soon`);
  const reason = say(
    `بقي منها ${left}% حتى ${ownerTime(resetsAtMs, now, "ar")}، فتعمل فرقك إلى ذلك الوقت بنماذج أقوى.`,
    `${left}% of it is left until ${ownerTime(resetsAtMs, now, "en")}. Until then your teams use stronger models.`,
  );

  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "harness_redeem_surplus",
    summary: reason,
  });
  try {
    sendScreenNotice(room, {
      key: null,
      kind: "harness",
      projectId: null,
      projectName: "Executive Center",
      taskId: null,
      title,
      reason,
      createdAt: Date.now(),
    });
  } catch {
    // Ignore optional realtime failures in test doubles.
  }
}

export function recomputeProviderPacingInDb(db: ExecutiveCenterDb): void {
  const policy = db.getSmartHarnessPolicy();
  const now = Date.now();
  for (const h of db.listProviderHealth()) {
    const blockedUntil = db.providerBlockedUntil(h.providerId, now);
    const pacing = computeEffectiveProviderPacing(
      h.providerId,
      h.windows ?? [],
      h.status === "blocked" && blockedUntil === null ? "unknown" : h.status,
      blockedUntil ?? h.resetsAtMs,
      policy,
      now,
    );
    const nextAccounts = (h.accounts ?? []).map((acc) => {
      const baseAccStatus: ProviderHealthStatus =
        acc.limitedUntilMs && acc.limitedUntilMs > now
          ? "blocked"
          : acc.usable
            ? "allowed"
            : "blocked";
      const ap = computeProviderPacing(
        decidingWindows(h.providerId, acc.windows ?? [], now),
        baseAccStatus,
        acc.limitedUntilMs,
        policy,
        now,
      );
      return {
        ...acc,
        pacingRegime: acc.usable ? ap.pacingRegime : "blocked",
        usedPercent: ap.usedPercent,
        remainingPct: ap.remainingPct,
        resetsAtMs: ap.resetsAtMs,
        hoursLeft: ap.hoursLeft,
        daysLeft: ap.daysLeft,
      };
    });
    db.upsertProviderHealth({
      providerId: h.providerId,
      status: pacing.effectiveStatus,
      usedPercent: pacing.usedPercent,
      resetsAtMs: pacing.resetsAtMs,
      reason: redactSensitiveText(h.reason),
      updatedAt: now,
      windows: h.windows ?? [],
      accounts: nextAccounts,
      pacingRegime: pacing.pacingRegime,
      creditsRemaining: h.creditsRemaining ?? null,
      creditsLimit: h.creditsLimit ?? null,
      displayName: h.displayName ?? "",
      ready: h.ready ?? true,
      source: h.source ?? "",
    });
  }
}

export async function refreshProviderTelemetry(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  opts?: { force?: boolean; now?: number },
): Promise<ProviderTelemetrySnapshot> {
  const now = opts?.now ?? Date.now();
  const hasBlocked = hasAnyBlockedProviderOrBucket(db, now);
  const dueForBlockedRecheck =
    hasBlocked &&
    (lastBlockedRecheckAt === 0 || now - lastBlockedRecheckAt >= BLOCKED_PROVIDER_RECHECK_MS);
  if (
    !opts?.force &&
    !dueForBlockedRecheck &&
    cachedTelemetry &&
    now - cachedTelemetry.updatedAt < TELEMETRY_CACHE_TTL_MS
  ) {
    return { ...cachedTelemetry, recoveredProviderIds: [] };
  }
  if (inFlightRefresh && !opts?.force && !dueForBlockedRecheck) {
    return inFlightRefresh;
  }
  const activeBlockedProbe = Boolean(opts?.force || dueForBlockedRecheck);
  if (activeBlockedProbe) {
    lastBlockedRecheckAt = now;
  }

  const run = (async (): Promise<ProviderTelemetrySnapshot> => {
    const policy = db.getSmartHarnessPolicy();
    const preExistingById = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
    const systemConfig =
      typeof room.sdk?.system?.config === "function"
        ? await room.sdk.system.config().catch(() => null)
        : null;
    const cloudroomCfg = extractCloudroomProviderConfig(systemConfig);
    const hasCloudroomCfg = cloudroomCfg.generalSettings !== null;
    const hiddenInCloudroomSet = new Set(cloudroomCfg.hiddenProviderIds);
    const pickerOrderMap = new Map<string, number>();
    cloudroomCfg.pickerOrderIds.forEach((pid, idx) => pickerOrderMap.set(pid, idx));
    const readyMap = new Map<
      string,
      { displayName: string; ready: boolean; unknownStatus?: boolean }
    >();
    const usageByProvider = new Map<
      string,
      {
        windows: ProviderWindowQuota[];
        status: ProviderHealthStatus;
        reason: string;
        creditsRemaining: number | null;
        creditsLimit: number | null;
        source: string;
        /** 0 for numbers that may have been kept from an earlier reading. */
        measuredAt: number;
      }
    >();

    const last = lastAnswersOf(room);
    // Source 1: Ready provider states
    let hostAnswered = false;
    try {
      const kept = opts?.force ? undefined : last.states;
      const isKeptGood = kept && now >= kept.at && now - kept.at < READINESS_MAX_AGE_MS;
      const statesRes = isKeptGood ? kept.answer : await room.sdk?.system?.providerStates?.();
      if (!isKeptGood) {
        last.states = statesRes?.providers?.length ? { at: now, answer: statesRes } : undefined;
      }
      hostAnswered = Array.isArray(statesRes?.providers);
      const providers = Array.isArray(statesRes?.providers) ? statesRes.providers : [];
      for (const p of providers) {
        if (!p?.providerId) continue;
        const st = String((p as { status?: string }).status ?? "").toLowerCase();
        const isReady =
          st === "ready" ||
          st === "connected" ||
          st === "ok" ||
          st === "available" ||
          st === "healthy";
        const isUnknown = st === "unknown" || st === "";
        readyMap.set(p.providerId, {
          displayName: String(p.displayName ?? p.providerId),
          ready: isReady,
          ...(isUnknown ? { unknownStatus: true } : {}),
        });
      }
    } catch {
      // Fallback to providers.list() below.
    }
    if (readyMap.size === 0) {
      try {
        const listRes = await room.sdk?.providers?.list?.();
        const list = Array.isArray(listRes)
          ? listRes
          : Array.isArray((listRes as { providers?: unknown[] })?.providers)
            ? (listRes as { providers: Array<Record<string, unknown>> }).providers
            : [];
        for (const p of list) {
          const po = p as Record<string, unknown>;
          const pid = String(po.providerId ?? po.id ?? "").trim();
          if (!pid) continue;
          const st = String(po.status ?? "ready").toLowerCase();
          hostAnswered = true;
          readyMap.set(pid, {
            displayName: String(po.displayName ?? po.name ?? pid),
            ready:
              po.available !== false && st !== "missing" && st !== "unavailable" && st !== "error",
          });
        }
      } catch {
        // Leave readyMap empty; built-in fallback applies cleanly.
      }
    }

    // Source 2: Model catalog (per-provider live discovery with bounded concurrency)
    try {
      await discoverAllProviderCatalogs(room, db, { force: Boolean(opts?.force), background: true });
    } catch {
      // Use built-in catalog fallback cleanly.
    }

    const addUsage = (
      pid: string,
      usage: ProviderUsage | null | undefined,
      source: string,
      measuredAt: number,
    ): void => {
      if (usage?.status !== "ok" || usageByProvider.has(pid)) return;
      const windows = normalizeQuotaWindows(usage.windows, now);
      if (windows.length === 0 && !usage.credits) return;
      const used = Math.max(0, ...decidingWindows(pid, windows, now).map((w) => w.usedPercent));
      usageByProvider.set(pid, {
        windows,
        status: used >= 98 ? "blocked" : used >= 80 ? "warning" : "allowed",
        reason: "",
        creditsRemaining: null,
        creditsLimit: null,
        source,
        measuredAt,
      });
    };

    // Source 3a: Cloudroom's own usage page, for the computer that Cloudroom runs on. It answers
    // with kept numbers and renews old ones by itself, unless it is told to read now.
    let isLateOnce = false;
    try {
      const hostId = (systemConfig as { primaryHostId?: string | null } | null)?.primaryHostId ?? null;
      const answer = (await withTimeout(
        room.sdk.plugins.callRpc({
          pluginId: "provider-usage",
          method: "getUsage",
          input: {
            force: activeBlockedProbe,
            machineIds: hostId ? [hostId] : null,
            providerId: null,
            maxAgeMs: USAGE_MAX_AGE_MS,
          },
          outputSchema: providerUsageOutputSchema,
        }),
        activeBlockedProbe ? USAGE_READ_TIMEOUT_MS : USAGE_KEPT_TIMEOUT_MS,
      )) as UsagePageAnswer | null;
      const machine = answer?.machines?.find((m) => (hostId ? m.id === hostId : m.primary));
      const measuredAt = activeBlockedProbe && !machine?.error ? now : 0;
      for (const entry of machine?.providers ?? []) {
        // A provider with several accounts has one entry for each.
        if (entry.inUse !== false) addUsage(entry.providerId, entry.usage, "provider-usage", measuredAt);
      }
      usagePageProblem = "";
    } catch (err) {
      isLateOnce = err instanceof TimeoutError && last.usageAt !== undefined && now - last.usageAt < USAGE_KEEP_MS;
      const problem = redactSensitiveText(String(err)).slice(0, 200);
      if (!isLateOnce) {
        if (problem !== usagePageProblem) {
          room.log.warn(`Cloudroom's usage page did not answer; asking the providers directly: ${problem}`);
        }
        usagePageProblem = problem;
      }
    }

    // Source 3b: the providers themselves, when that page had nothing. A late page waits for them too.
    if (usageByProvider.size === 0 && !isLateOnce) {
      try {
        const limits = await room.sdk.system.usageLimits();
        for (const [pid, usage] of Object.entries(limits ?? {})) addUsage(pid, usage, "usageLimits", now);
      } catch {
        // Non-fatal.
      }
    }

    if (usageByProvider.size > 0) last.usageAt = now;

    // Source 3c: Cloud Credits via sdk.cloudroom.status() -> cloudroom-agent & uncensored
    try {
      const crStatus = await room.sdk?.cloudroom?.status?.();
      const planUsage = crStatus?.planUsage;
      if (
        planUsage &&
        typeof planUsage.credits === "number" &&
        typeof planUsage.creditsLimit === "number" &&
        planUsage.creditsLimit > 0
      ) {
        const remaining = Math.max(0, planUsage.credits);
        const limit = planUsage.creditsLimit;
        const usedPercent = Math.max(0, Math.min(100, Math.round(((limit - remaining) / limit) * 100)));
        const resetsAtMs = parseResetMs(planUsage.resetsAt);
        const windows = normalizeQuotaWindows(
          [
            {
              label: "Cloud Credits",
              usedPercent,
              resetsAtMs,
              windowDurationMs: 30 * 86_400_000,
            },
          ],
          now,
        );
        const crStatusHealth: ProviderHealthStatus =
          usedPercent >= 98 ? "blocked" : usedPercent >= 80 ? "warning" : "allowed";
        for (const pid of ["cloudroom-agent", "uncensored"]) {
          if (!usageByProvider.has(pid)) {
            usageByProvider.set(pid, {
              windows,
              status: crStatusHealth,
              reason: "",
              creditsRemaining: remaining,
              creditsLimit: limit,
              source: "cloudroom-credits",
              measuredAt: now,
            });
          }
        }
      }
    } catch {
      // Non-fatal.
    }

    // Source 3d: Multi-account quotas via builtin `accounts` plugin RPC (safe per-provider timeout)
    const accountLists = new Map<string, { list: RawAccountsListEntry[]; readNow: boolean }>();
    if (typeof room.sdk?.plugins?.callRpc === "function") {
      await Promise.all(
        MULTI_ACCOUNT_PROVIDERS.map(async (pid) => {
          const prevEntry = preExistingById.get(pid);
          const provBlockedOrCooled =
            prevEntry?.status === "blocked" ||
            prevEntry?.pacingRegime === "blocked" ||
            (prevEntry?.accounts ?? []).some(
              (a) =>
                a.usable &&
                (a.pacingRegime === "blocked" ||
                  (a.limitedUntilMs !== null && a.limitedUntilMs !== undefined && a.limitedUntilMs > now)),
            ) ||
            (pid === "acp-antigravity" &&
              (getActiveAntigravityBucketCooldown("1p", now) !== null ||
                getActiveAntigravityBucketCooldown("3p", now) !== null ||
                (prevEntry?.windows ?? []).some((w) => w.usedPercent >= 98)));
          const checkMode: "manual" | "stale" =
            opts?.force || (dueForBlockedRecheck && provBlockedOrCooled) ? "manual" : "stale";
          const rawAccs = await fetchProviderAccountsSafe(room, pid, checkMode);
          if (rawAccs?.length) accountLists.set(pid, { list: rawAccs, readNow: checkMode === "manual" });
        }),
      );
    }

    // Read only now: while Cloudroom answered, a chat may have reported a limit.
    const existingById = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
    const accountsByProvider = new Map<string, ProviderAccountQuota[]>();
    const accountsMeasuredAt = new Map<string, number>();
    for (const [pid, { list, readNow }] of accountLists) {
      const known = existingById.get(pid)?.accounts;
      const normalized = normalizeAccountListEntries(pid, list, known, policy, now, readNow);
      if (normalized.length === 0) continue;
      accountsByProvider.set(pid, normalized);
      const inUse = list.find((a) => a.inUse) ?? list[0]!;
      accountsMeasuredAt.set(pid, numbersMeasuredAt(inUse, readNow, now));
    }
    const allProviderIds = new Set<string>([
      ...readyMap.keys(),
      ...usageByProvider.keys(),
      ...accountsByProvider.keys(),
      ...existingById.keys(),
    ]);

    const updatedEntries: ProviderHealthEntry[] = [];
    const recoveredProviderIds: string[] = [];
    for (const pid of allProviderIds) {
      const readyMeta = readyMap.get(pid);
      const usage = usageByProvider.get(pid);
      const existing = existingById.get(pid);
      const accounts = accountsByProvider.get(pid) ?? existing?.accounts ?? [];
      const activeAccount = accounts.find((a) => a.inUse) ?? accounts[0] ?? null;
      const pausedUntil = db.providerBlockedUntil(pid, now);
      // Numbers from before a pause do not end it. The last write of a blocked row is later than the
      // cause of the block, so what was measured after that write is proof.
      const pauseSeenAt = pausedUntil === null ? 0 : existing?.updatedAt ?? 0;
      const accountsAt = accountsMeasuredAt.get(pid) ?? 0;
      const usageAt = activeAccount?.error ? 0 : usage?.measuredAt ?? 0;
      const hasFreshAccounts = accountsByProvider.has(pid) && accountsAt >= pauseSeenAt;
      const hasFreshUsage = Boolean(usage) && usageAt >= pauseSeenAt;
      // Numbers that say something about the whole provider, not only about one model family.
      const hasNumbers = (list: readonly ProviderWindowQuota[] | undefined) =>
        decidingWindows(pid, list ?? [], now).length > 0;
      const windows = hasNumbers(activeAccount?.windows)
        ? activeAccount!.windows
        : usage
          ? keepReportedFamilyLimits(usage.windows, existing?.windows, () => usage.measuredAt, now)
          : existing?.windows ?? [];
      const freshActiveAccountOpen = Boolean(
        hasFreshAccounts &&
          activeAccount &&
          activeAccount.usable &&
          hasNumbers(activeAccount.windows) &&
          activeAccount.pacingRegime !== "blocked" &&
          !(activeAccount.limitedUntilMs && activeAccount.limitedUntilMs > now),
      );
      const freshUsageOpen = Boolean(
        hasFreshUsage && usage && hasNumbers(usage.windows) && usage.status !== "blocked",
      );
      let ag1pRecovered = false;
      if (pid === "acp-antigravity" && (accountsByProvider.has(pid) || usage)) {
        const fromAccount =
          accountsByProvider.has(pid) && activeAccount !== null && activeAccount.windows.length > 0;
        const freshWins = fromAccount ? activeAccount.windows : usage?.windows ?? [];
        const isProofFor = (bucket: "1p" | "3p") =>
          (fromAccount ? accountsAt : usageAt) >= (antigravityBucketCooldown.get(bucket)?.since ?? 0);
        const prev1pBlocked =
          getActiveAntigravityBucketCooldown("1p", now) !== null ||
          (existing?.windows ?? []).some(
            (w) => !isAntigravity3pWindow(w.label) && w.usedPercent >= 98,
          );
        const w1p = freshWins.filter((w) => !isAntigravity3pWindow(w.label));
        const w3p = freshWins.filter((w) => isAntigravity3pWindow(w.label));
        if (w1p.length > 0 && w1p.every((w) => w.usedPercent < 98) && isProofFor("1p")) {
          clearAntigravityBucketCooldown("1p");
          if (prev1pBlocked) ag1pRecovered = true;
        }
        if (w3p.length > 0 && w3p.every((w) => w.usedPercent < 98) && isProofFor("3p")) {
          clearAntigravityBucketCooldown("3p");
        }
      }
      const freshClear = freshActiveAccountOpen || freshUsageOpen;
      const cooldownReset = freshClear ? null : pausedUntil;
      // A stored block that has ended is not evidence of a new one.
      const storedStatus = existing?.status === "blocked" ? "unknown" : existing?.status;
      const baseStatus: ProviderHealthStatus = freshClear
        ? usage?.status === "warning"
          ? "warning"
          : "allowed"
        : cooldownReset !== null
          ? "blocked"
          : usage?.status ?? storedStatus ?? "unknown";
      let pacing = computeEffectiveProviderPacing(
        pid,
        windows,
        baseStatus,
        cooldownReset,
        policy,
        now,
      );
      let effectiveWindows = windows;
      let effectiveReason = freshClear
        ? ""
        : existing?.status === "blocked"
          ? cooldownReset !== null
            ? existing.reason
            : usage?.reason ?? ""
          : usage?.reason ?? existing?.reason ?? "";

      // Multi-account aggregation: keep provider allowed if ANY usable sibling account is healthy,
      // and surface redeem_surplus if ANY usable sibling account has expiring surplus quota.
      if (policy.autoSwitchAccounts && accounts.length > 1) {
        const usableAccounts = accounts.filter((a) => a.usable);
        const healthySiblings = usableAccounts.filter(
          (a) => a.pacingRegime !== "blocked" && !(a.limitedUntilMs && a.limitedUntilMs > now),
        );
        const surplusSibling = usableAccounts.find(
          (a) => a.pacingRegime === "redeem_surplus" && !(a.limitedUntilMs && a.limitedUntilMs > now),
        );
        if (healthySiblings.length > 0) {
          const bestSibling =
            surplusSibling ??
            pickBestAccountForProvider(usableAccounts, policy, now, new Set()) ??
            healthySiblings[0]!;
          if (pacing.effectiveStatus === "blocked" || (policy.autoRedeemSurplus && surplusSibling)) {
            effectiveWindows =
              bestSibling.windows.length > 0 ? bestSibling.windows : effectiveWindows;
            pacing = {
              pacingRegime: bestSibling.pacingRegime,
              effectiveStatus:
                bestSibling.usedPercent !== null && bestSibling.usedPercent >= 80
                  ? "warning"
                  : "allowed",
              primaryWindow: pacing.primaryWindow,
              limitingWindow: pacing.limitingWindow,
              usedPercent: bestSibling.usedPercent,
              remainingPct: bestSibling.remainingPct,
              resetsAtMs: bestSibling.resetsAtMs,
              hoursLeft: bestSibling.hoursLeft,
              daysLeft: bestSibling.daysLeft,
            };
            if (pacing.effectiveStatus !== "blocked") effectiveReason = "";
          }
        } else if (usableAccounts.length > 0) {
          // The provider is back as soon as its first account is.
          const backAt = (a: ProviderAccountQuota) =>
            a.resetsAtMs && a.resetsAtMs > now ? a.resetsAtMs : Number.MAX_SAFE_INTEGER;
          const first = usableAccounts.reduce((x, y) => (backAt(y) < backAt(x) ? y : x));
          const known = backAt(first) < Number.MAX_SAFE_INTEGER;
          if (known) effectiveWindows = first.windows;
          pacing = {
            ...pacing,
            pacingRegime: "blocked",
            effectiveStatus: "blocked",
            resetsAtMs: known ? first.resetsAtMs : pacing.resetsAtMs,
          };
        }
      }

      const wasBlocked =
        existing?.status === "blocked" || existing?.pacingRegime === "blocked";
      const hasLiveEvidence =
        Boolean(usage && (usage.windows.length > 0 || usage.creditsRemaining !== null)) ||
        accounts.some((a) => a.usable);
      const effectiveReady = readyMeta
        ? readyMeta.unknownStatus
          ? hasLiveEvidence
            ? true
            : existing?.ready ?? false
          : readyMeta.ready
        : existing?.ready ?? true;
      const saved = db.upsertProviderHealth({
        providerId: pid,
        status: pacing.effectiveStatus,
        usedPercent: pacing.usedPercent,
        resetsAtMs: pacing.resetsAtMs,
        reason: effectiveReason,
        // Never earlier than a limit that a chat reported while Cloudroom answered.
        updatedAt: Math.max(now, existing?.updatedAt ?? 0),
        windows: effectiveWindows,
        pacingRegime: pacing.pacingRegime,
        creditsRemaining: usage?.creditsRemaining ?? existing?.creditsRemaining ?? null,
        creditsLimit: usage?.creditsLimit ?? existing?.creditsLimit ?? null,
        displayName: readyMeta?.displayName ?? existing?.displayName ?? pid,
        ready: effectiveReady,
        enabledInCloudroom: hasCloudroomCfg
          ? !hiddenInCloudroomSet.has(pid)
          : existing?.enabledInCloudroom ?? true,
        pickerOrder: hasCloudroomCfg
          ? pickerOrderMap.has(pid)
            ? pickerOrderMap.get(pid)!
            : hiddenInCloudroomSet.has(pid)
              ? null
              : existing?.pickerOrder ?? null
          : existing?.pickerOrder ?? null,
        source: accountsByProvider.has(pid) ? "accounts+usage" : usage?.source ?? existing?.source ?? "",
        accounts,
      });
      updatedEntries.push(saved);
      const nowBlocked =
        saved.status === "blocked" || saved.pacingRegime === "blocked";
      const released = (wasBlocked && !nowBlocked && saved.ready !== false) || ag1pRecovered;
      if (released) recoveredProviderIds.push(pid);
      // Without a fresh measurement only the block has ended; the quota itself is unknown.
      if (released && (hasFreshAccounts || hasFreshUsage)) {
        const remText =
          saved.remainingPct !== null && saved.remainingPct !== undefined
            ? ` (${Math.round(saved.remainingPct)}% left)`
            : "";
        db.logActivity({
          projectId: null,
          taskId: null,
          actorSeatId: "seat_gm",
          kind: "provider_quota_recovered",
          summary: `Provider ${saved.displayName || pid} quota recovered${remText} — returning models to planned priority.`,
        });
        if (policy.notifyOnUncensoredAndRedeem) {
          const say = sayInBoardLanguage(db);
          const name = isolated(saved.displayName || pid);
          const left = typeof saved.remainingPct === "number" ? Math.round(saved.remainingPct) : null;
          try {
            sendScreenNotice(room, {
              key: null,
              kind: "harness",
              projectId: null,
              projectName: "Executive Center",
              taskId: null,
              title: say(`عادت نماذج ${name} إلى العمل`, `The models of ${name} work again`),
              reason: say(
                `تعود إليها فرقك وحدها.${left === null ? "" : ` بقي من حصتها ${left}%.`}`,
                `Your teams go back to them by themselves.${left === null ? "" : ` ${left}% of the allowance is left.`}`,
              ),
              createdAt: now,
            });
          } catch {
            // Optional realtime transport.
          }
        }
      }
      if (saved.ready !== false) {
        emitRedeemSurplusBannerIfNeeded(room, db, saved);
      }
    }

    db.setProviderTelemetryUpdatedAt(now);

    const readyProviderIds = updatedEntries
      .filter((e) => e.ready !== false)
      .map((e) => e.providerId);
    const snapshot: ProviderTelemetrySnapshot = {
      updatedAt: now,
      hostAnswered,
      providers: updatedEntries,
      readyProviderIds,
      recoveredProviderIds,
    };
    cachedTelemetry = snapshot;
    await syncUnifiedModelController(room, db, {
      now,
      ...(hasCloudroomCfg ? { preloadedConfig: systemConfig } : {}),
    }).catch(() => undefined);
    return snapshot;
  })();

  inFlightRefresh = run;
  try {
    return await run;
  } finally {
    if (inFlightRefresh === run) inFlightRefresh = null;
  }
}

export function getCatalogModelsForProvider(providerId: string): readonly CatalogModelInfo[] {
  const list = modelListByProvider.get(providerId);
  // The built-in list stands in for an answer, not for a provider that Cloudroom does not have.
  if (list && (list.models.length > 0 || list.problem === "unavailable")) return list.models;
  return BUILTIN_DEFAULT_MODELS[providerId] ?? [];
}

/** What an automatic choice may pick: models kept only for existing choices are left out. */
export function getOfferedModelsForProvider(providerId: string): CatalogModelInfo[] {
  return getCatalogModelsForProvider(providerId).filter((m) => m.offer !== "existing_only");
}

/** "opus" or "opus[1m]" always means the newest model of that family, so it is never gone. */
const MODEL_FAMILY_NAME = /^[a-z]+(\[1m\])?$/;

/**
 * The provider has listed its models and this one is not among them. Cloudroom would still accept a
 * start with it, which then fails in its first turn.
 */
export function isNoLongerOffered(choice: { providerId: string; model?: string | null }): boolean {
  const model = choice.model?.trim() ?? "";
  const list = modelListByProvider.get(choice.providerId);
  if (!list?.complete || !model || MODEL_FAMILY_NAME.test(model)) return false;
  // A name without a context suffix such as "[1m]" also stands for the variants that have one.
  return !list.models.some((m) => m.model === model || m.model.startsWith(`${model}[`));
}

/** Those of the saved models that are gone, each once, for the marks beside them in the settings. */
export function listNoLongerOffered(
  saved: ReadonlyArray<{ providerId?: string | null; model?: string | null }>,
): Array<{ providerId: string; model: string }> {
  const gone = new Map<string, { providerId: string; model: string }>();
  for (const { providerId, model } of saved) {
    if (!providerId || !model || !isNoLongerOffered({ providerId, model })) continue;
    gone.set(`${providerId}/${model}`, { providerId, model });
  }
  return [...gone.values()];
}

const creditPriceOf = (choice: { providerId: string; model: string }) =>
  getCatalogModelsForProvider(choice.providerId).find((m) => m.model === choice.model)?.creditsPer1M;

/** The models of the owner's list that may do ordinary work now, best first. */
export function getOrdinaryWorkPlan(policy: SmartHarnessPolicy): AutoModelPlanEntry[] {
  return getStandardTaskPlan(policy, creditPriceOf).filter((e) => !isNoLongerOffered(e));
}

/** Why this model does no ordinary work: the owner's settings or its provider; null when it may. */
export function getOrdinaryWorkExclusion(
  policy: SmartHarnessPolicy,
  choice: { providerId: string; model: string },
): ModelExclusionReason | null {
  return (
    getModelExclusionReason(policy, choice.providerId, choice.model, creditPriceOf(choice)) ??
    (isNoLongerOffered(choice) ? "no_longer_offered" : null)
  );
}

function applyActiveAccountSelectionInDb(
  db: ExecutiveCenterDb,
  providerId: string,
  accounts: readonly ProviderAccountQuota[],
  activeAccountId: string,
  now: number,
): ProviderHealthEntry {
  const updatedAccounts = accounts.map((a) => ({
    ...a,
    inUse: a.id === activeAccountId,
  }));
  const chosen = updatedAccounts.find((a) => a.id === activeAccountId) ?? updatedAccounts[0];
  const prev = db.listProviderHealth().find((h) => h.providerId === providerId);
  // Another account can have other models: until the provider lists them again, none counts as gone.
  const list = modelListByProvider.get(providerId);
  if (list) {
    modelListByProvider.set(providerId, { ...list, complete: false, updatedAt: 0 });
    modelListsVersion += 1;
  }
  return db.upsertProviderHealth({
    providerId,
    status:
      chosen?.pacingRegime === "blocked"
        ? "blocked"
        : chosen?.usedPercent !== null && chosen?.usedPercent !== undefined && chosen.usedPercent >= 80
          ? "warning"
          : "allowed",
    // What is stored so far belongs to the other account.
    usedPercent: chosen?.usedPercent ?? null,
    resetsAtMs: chosen?.resetsAtMs ?? null,
    reason: "",
    updatedAt: now,
    windows: chosen?.windows ?? [],
    pacingRegime: chosen?.pacingRegime ?? "unknown",
    displayName: prev?.displayName ?? providerId,
    ready: prev?.ready ?? true,
    source: prev?.source ?? "accounts",
    accounts: updatedAccounts,
  });
}

/**
 * Automatically rotates to a healthy/surplus sibling account for the same provider via
 * Cloudroom's builtin `accounts` plugin RPC (`accounts.list` / `accounts.use`).
 */
export async function tryRotateProviderAccount(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  providerId: string,
  opts: {
    reason: string;
    excludeAccountIds?: readonly string[];
    mode: "failover" | "redeem_surplus" | "balance";
    bypassThrottle?: boolean;
    /** The model that needs an account; one where only its family has run out is left for the others. */
    model?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  },
): Promise<AccountRotationResult> {
  const policy = db.getSmartHarnessPolicy();
  if (!policy.enabled || !policy.autoSwitchAccounts || !isMultiAccountProvider(providerId)) {
    return { switched: false };
  }
  if (typeof room.sdk?.plugins?.callRpc !== "function") {
    return { switched: false };
  }

  const inflight = inFlightAccountSwitchByProvider.get(providerId);
  if (inflight) return inflight;

  const throttleMs =
    opts.mode === "failover" ? FAILOVER_SWITCH_THROTTLE_MS : PROACTIVE_SWITCH_THROTTLE_MS;
  const lastAt = lastAccountSwitchAtByProvider.get(providerId) ?? 0;
  const now = Date.now();
  if (!opts.bypassThrottle && opts.mode !== "failover" && now - lastAt < throttleMs) {
    return { switched: false };
  }
  if (!opts.bypassThrottle && opts.mode === "failover" && now - lastAt < 3_000) {
    return { switched: false };
  }

  const run = (async (): Promise<AccountRotationResult> => {
    const liveRaw = await fetchProviderAccountsSafe(room, providerId, "stale");
    const prevEntry = db.listProviderHealth().find((h) => h.providerId === providerId);
    let accounts: ProviderAccountQuota[] = prevEntry?.accounts ?? [];
    if (liveRaw && liveRaw.length > 0) {
      accounts = normalizeAccountListEntries(providerId, liveRaw, accounts, policy, now);
    }
    if (accounts.length <= 1) {
      return { switched: false, allAccountsExhausted: false };
    }

    const active = accounts.find((a) => a.inUse) ?? null;
    const isOutFor = (a: ProviderAccountQuota, model?: string | null) =>
      knownQuotaResetAt(providerId, a.windows, now, model) !== null;
    const exclude = new Set<string>([
      ...(opts.excludeAccountIds ?? []),
      ...accounts.filter((a) => isOutFor(a, opts.model)).map((a) => a.id),
    ]);
    if (active) {
      exclude.add(active.id);
      const worksForOtherModels = isOutFor(active, opts.model) && !isOutFor(active);
      if (opts.mode === "failover" && !worksForOtherModels) {
        markAccountCooldown(
          providerId,
          active.id,
          active.limitedUntilMs,
          /rate|429|quota|limit/i.test(opts.reason) ? 10 * 60_000 : 4 * 60_000,
        );
        // Reflect cooldown on local account copy too.
        accounts = accounts.map((a) =>
          a.id === active.id
            ? {
                ...a,
                pacingRegime: "blocked",
                limitedUntilMs: getActiveAccountCooldown(providerId, active.id, now),
              }
            : a,
        );
      }
    }

    const best = pickBestAccountForProvider(accounts, policy, now, exclude);
    if (!best) {
      return { switched: false, allAccountsExhausted: true };
    }

    await withTimeout(
      room.sdk.plugins.callRpc({
        pluginId: "accounts",
        method: "accounts.use",
        input: {
          provider: providerId,
          id: resolveRawAccountId(providerId, best.id),
          where: "limit_card",
        },
        outputSchema: accountsUseOutputSchema,
      }),
      6_000,
    );
    lastAccountSwitchAtByProvider.set(providerId, Date.now());
    applyActiveAccountSelectionInDb(db, providerId, accounts, best.id, Date.now());

    const providerLabel = prevEntry?.displayName || providerId;
    const say = sayInBoardLanguage(db);
    const [from, to] = [active && isolated(active.label), isolated(best.label)];
    const left = best.remainingPct === null ? null : Math.round(best.remainingPct);
    const reasonText = say(
      `${from ? `من ${from} إلى` : "إلى"} ${to}.${left === null ? "" : ` بقي من حصته ${left}%.`}`,
      `${from ? `From ${from} to` : "To"} ${to}.${left === null ? "" : ` ${left}% of its allowance is left.`}`,
    );

    const moved = say(
      `انتقلت فرقك إلى حساب آخر في ${isolated(providerLabel)}`,
      `Your teams moved to another account of ${isolated(providerLabel)}`,
    );

    db.logActivity({
      projectId: opts.projectId ?? null,
      taskId: opts.taskId ?? null,
      actorSeatId: "seat_gm",
      kind: "provider_account_rotated",
      summary: `${moved}. ${reasonText}`,
    });
    if (policy.notifyOnUncensoredAndRedeem) {
      try {
        sendScreenNotice(room, {
          key: null,
          kind: "harness",
          projectId: opts.projectId ?? null,
          projectName: providerLabel,
          taskId: opts.taskId ?? null,
          title: moved,
          reason: reasonText,
          createdAt: Date.now(),
        });
      } catch {
        // Optional realtime transport.
      }
    }
    return {
      switched: true,
      fromAccountId: active?.id ?? null,
      toAccountId: best.id,
      toAccountLabel: best.label,
      regime: best.pacingRegime,
    };
  })();

  inFlightAccountSwitchByProvider.set(providerId, run);
  try {
    return await run;
  } finally {
    if (inFlightAccountSwitchByProvider.get(providerId) === run) {
      inFlightAccountSwitchByProvider.delete(providerId);
    }
  }
}

/**
 * Proactive pre-spawn check using cached DB telemetry (zero extra RPC calls on normal turns).
 * Rotates accounts only when active account is blocked, a sibling has expiring surplus quota,
 * or active account is conserved (>=80% used) while a sibling has >=30% more headroom.
 */
export async function ensureOptimalProviderAccount(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  providerId: string,
  ctx?: { projectId?: string | null; taskId?: string | null; model?: string | null },
): Promise<AccountRotationResult> {
  const policy = db.getSmartHarnessPolicy();
  if (!policy.enabled || !policy.autoSwitchAccounts || !isMultiAccountProvider(providerId)) {
    return { switched: false };
  }
  const entry = db.listProviderHealth().find((h) => h.providerId === providerId);
  const accounts = entry?.accounts ?? [];
  if (accounts.length <= 1) return { switched: false };

  const now = Date.now();
  const active = accounts.find((a) => a.inUse);
  if (!active) return { switched: false };

  const isOpen = (a: ProviderAccountQuota) =>
    a.usable &&
    a.pacingRegime !== "blocked" &&
    !(a.limitedUntilMs && a.limitedUntilMs > now) &&
    knownQuotaResetAt(providerId, a.windows, now, ctx?.model) === null;
  if (!isOpen(active)) {
    return tryRotateProviderAccount(room, db, providerId, {
      reason: "Active account rate-limited or blocked",
      mode: "failover",
      model: ctx?.model,
      projectId: ctx?.projectId,
      taskId: ctx?.taskId,
    });
  }

  const others = accounts.filter((a) => a.id !== active.id && isOpen(a));
  if (others.length === 0) return { switched: false };

  if (
    policy.autoRedeemSurplus &&
    active.pacingRegime !== "redeem_surplus" &&
    others.some((a) => a.pacingRegime === "redeem_surplus")
  ) {
    return tryRotateProviderAccount(room, db, providerId, {
      reason: "Sibling account has expiring surplus quota",
      mode: "redeem_surplus",
      model: ctx?.model,
      projectId: ctx?.projectId,
      taskId: ctx?.taskId,
    });
  }

  const activeRem = active.remainingPct ?? 50;
  const bestOtherRem = Math.max(...others.map((a) => a.remainingPct ?? 0));
  if (active.pacingRegime === "conserve" && activeRem <= 20 && bestOtherRem - activeRem >= 30) {
    return tryRotateProviderAccount(room, db, providerId, {
      reason: "Balancing quota across provider accounts",
      mode: "balance",
      model: ctx?.model,
      projectId: ctx?.projectId,
      taskId: ctx?.taskId,
    });
  }

  return { switched: false };
}

export async function switchProviderAccountManual(
  room: RoomPluginApi,
  db: ExecutiveCenterDb,
  providerId: string,
  accountId: string,
): Promise<ProviderHealthEntry> {
  if (!isMultiAccountProvider(providerId)) {
    throw new Error(`Provider ${providerId} does not support multiple accounts.`);
  }
  if (typeof room.sdk?.plugins?.callRpc !== "function") {
    throw new Error("Cloudroom plugins RPC is unavailable.");
  }
  const existingInflight = inFlightAccountSwitchByProvider.get(providerId);
  if (existingInflight) {
    await existingInflight.catch(() => undefined);
  }
  let resolvedUpdated: ProviderHealthEntry | null = null;
  const runManual = (async (): Promise<AccountRotationResult> => {
    const policy = db.getSmartHarnessPolicy();
    const now = Date.now();
    const prev = db.listProviderHealth().find((h) => h.providerId === providerId);
    let existingAccounts = prev?.accounts ?? [];
    const liveRaw = await fetchProviderAccountsSafe(room, providerId, "stale");
    if (liveRaw && liveRaw.length > 0) {
      existingAccounts = normalizeAccountListEntries(providerId, liveRaw, existingAccounts, policy, now);
    }
    const matched = existingAccounts.find(
      (a) => a.id === accountId || resolveRawAccountId(providerId, a.id) === accountId,
    );
    if (existingAccounts.length > 0 && !matched) {
      throw new Error(`Account not found for provider ${providerId}.`);
    }
    const publicTargetId = matched?.id ?? toPublicAccountId(providerId, accountId);
    const rawTargetId = resolveRawAccountId(providerId, publicTargetId);
    await withTimeout(
      room.sdk.plugins.callRpc({
        pluginId: "accounts",
        method: "accounts.use",
        input: {
          provider: providerId,
          id: rawTargetId,
          where: "settings",
        },
        outputSchema: accountsUseOutputSchema,
      }),
      6_000,
    );
    accountCooldownByKey.delete(`${providerId}:${publicTargetId}`);
    accountCooldownByKey.delete(`${providerId}:${rawTargetId}`);
    const chosenLabel = matched?.label ?? (publicTargetId.includes("@") ? maskAccountEmail(publicTargetId) : publicTargetId.slice(0, 16));
    resolvedUpdated = applyActiveAccountSelectionInDb(
      db,
      providerId,
      existingAccounts,
      publicTargetId,
      now,
    );
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: "owner",
      kind: "provider_account_switched_manual",
      summary: `Switched ${providerId} active account to ${chosenLabel}.`,
    });
    return {
      switched: true,
      toAccountId: publicTargetId,
      toAccountLabel: chosenLabel,
    };
  })();
  inFlightAccountSwitchByProvider.set(providerId, runManual);
  try {
    await runManual;
  } finally {
    if (inFlightAccountSwitchByProvider.get(providerId) === runManual) {
      inFlightAccountSwitchByProvider.delete(providerId);
    }
  }
  return resolvedUpdated!;
}
