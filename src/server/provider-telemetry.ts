import { createHash } from "node:crypto";
import { z } from "zod";
import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type {
  ProviderAccountQuota,
  ProviderHealthEntry,
  ProviderHealthStatus,
  ProviderPacingRegime,
  ProviderWindowQuota,
  SmartHarnessPolicy,
} from "../shared/ui-model";
import { BoundedMap } from "./bounded-map";
import type { CommandCenterDb } from "./db";
import { redactSensitiveText } from "./redaction";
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

const accountCooldownByKey = new BoundedMap<string, number>(300);
const antigravityBucketCooldown = new BoundedMap<"1p" | "3p", number>(8);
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

export function clearAccountTelemetryStateForTest(): void {
  accountCooldownByKey.clear();
  antigravityBucketCooldown.clear();
  lastAccountSwitchAtByProvider.clear();
  inFlightAccountSwitchByProvider.clear();
  opaqueToRawAccountId.clear();
  rawToOpaqueAccountId.clear();
  lastBlockedRecheckAt = 0;
}

export function clearAntigravityBucketCooldown(bucket?: "1p" | "3p"): void {
  if (bucket) {
    antigravityBucketCooldown.delete(bucket);
  } else {
    antigravityBucketCooldown.clear();
  }
}

export function hasAnyBlockedProviderOrBucket(
  db: CommandCenterDb,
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

export function isCloudCreditsBilledModel(
  providerId: string,
  model: string,
  creditsPer1M?: { input: number; output: number } | null,
): boolean {
  if (providerId === "cloudroom-agent" || providerId === "uncensored") return true;
  if (/^(cloudroom|nearai|cloudroom-credits)\//i.test(model)) return true;
  if (/cloudroom-credits/i.test(model)) return true;
  if (creditsPer1M != null && (creditsPer1M.input > 0 || creditsPer1M.output > 0)) return true;
  return false;
}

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

export function markAntigravityBucketCooldown(
  bucket: "1p" | "3p",
  resetsAtMs?: number | null,
  defaultCooldownMs = 10 * 60_000,
): void {
  const now = Date.now();
  const until =
    resetsAtMs && Number.isFinite(resetsAtMs) && resetsAtMs > now
      ? resetsAtMs
      : now + defaultCooldownMs;
  antigravityBucketCooldown.set(bucket, until);
}

export function getActiveAntigravityBucketCooldown(
  bucket: "1p" | "3p",
  now = Date.now(),
): number | null {
  const until = antigravityBucketCooldown.get(bucket);
  if (!until) return null;
  if (until <= now) {
    antigravityBucketCooldown.delete(bucket);
    return null;
  }
  return until;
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
  accountCooldownByKey.set(`${providerId}:${accountId}`, until);
}

function getActiveAccountCooldown(providerId: string, accountId: string, now: number): number | null {
  const key = `${providerId}:${accountId}`;
  const until = accountCooldownByKey.get(key);
  if (!until) return null;
  if (until <= now) {
    accountCooldownByKey.delete(key);
    return null;
  }
  return until;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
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

function normalizeAccountListEntries(
  providerId: string,
  rawList: readonly RawAccountsListEntry[],
  policy: SmartHarnessPolicy,
  now: number,
  ignoreLocalCooldownIfFresh = false,
): ProviderAccountQuota[] {
  const out: ProviderAccountQuota[] = [];
  for (const a of rawList) {
    if (!a || typeof a.id !== "string" || !a.id.trim()) continue;
    const windows = normalizeQuotaWindows(a.windows, now);
    const publicId = toPublicAccountId(providerId, a.id);
    const remoteLimit =
      typeof a.limitedUntil === "number" && Number.isFinite(a.limitedUntil) && a.limitedUntil > now
        ? a.limitedUntil
        : null;
    const usable =
      !a.needsSignIn &&
      !a.signedOut &&
      !a.localSignedOut &&
      !a.limitedLogin &&
      !a.error;
    const freshWindowsOpen =
      usable &&
      !remoteLimit &&
      windows.length > 0 &&
      windows.every((w) => w.usedPercent < 98);
    if (ignoreLocalCooldownIfFresh && freshWindowsOpen) {
      accountCooldownByKey.delete(`${providerId}:${publicId}`);
      accountCooldownByKey.delete(`${providerId}:${a.id}`);
    }
    const localCd = getActiveAccountCooldown(providerId, publicId, now);
    const effectiveLimit =
      localCd && remoteLimit ? Math.max(localCd, remoteLimit) : localCd ?? remoteLimit;
    const baseStatus: ProviderHealthStatus = effectiveLimit ? "blocked" : usable ? "allowed" : "blocked";
    const pacing = computeProviderPacing(windows, baseStatus, effectiveLimit, policy, now);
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
};

export type ProviderTelemetrySnapshot = {
  updatedAt: number;
  providers: ProviderHealthEntry[];
  catalogByProvider: Map<string, CatalogModelInfo[]>;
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
      tier: "standard",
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
    const rawUsed =
      typeof obj.usedPercent === "number"
        ? obj.usedPercent
        : typeof obj.used_percent === "number"
          ? obj.used_percent
          : null;
    if (rawUsed === null || !Number.isFinite(rawUsed)) continue;
    const usedPercent = Math.max(0, Math.min(100, Math.round(rawUsed)));
    const remainingPct = Math.max(0, 100 - usedPercent);
    const label = String(obj.label ?? obj.name ?? "Quota").trim().slice(0, 60) || "Quota";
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

export function computeProviderPacing(
  windows: readonly ProviderWindowQuota[],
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
  const resetsAtMs =
    activeCooldown && cooldownResetsAtMs !== null
      ? cooldownResetsAtMs
      : blockedByQuota && limitingWindow?.resetsAtMs
        ? limitingWindow.resetsAtMs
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
    bucket === "1p"
      ? windows.filter((w) => !isAntigravity3pWindow(w.label))
      : has3p
        ? windows.filter(
            (w) =>
              isAntigravity3pWindow(w.label) ||
              (w.windowDurationMs !== null && w.windowDurationMs <= 6 * 3_600_000),
          )
        : windows;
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
        ...p1,
        effectiveStatus: "blocked" as ProviderHealthStatus,
        pacingRegime: "blocked" as ProviderPacingRegime,
      };
    }
    return p1;
  }
  return computeProviderPacing(windows, status, cooldownResetsAtMs, policy, now);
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
  if (/flash|mini|haiku|luna|hydrogen|helium|6\.1-sol|5\.6/.test(m)) return "economy";
  if (/opus|astra|neon|pro-orchestrator|glm-5-4|glm-5\.4|kimi-k3-1-pro|kimi-k3\.1-pro|abliterated/.test(m)) {
    return "frontier";
  }
  if (providerId === "codex" && /6\.2-sol|6\.1-terra/.test(m)) return "standard";
  if (/sonnet|carbon|terra|fable|glm-5-3/.test(m)) return "standard";
  return "standard";
}

export function inferSupportedEfforts(
  providerId: string,
  model: string,
  defaultEffort?: string | null,
): string[] {
  const pid = providerId.toLowerCase();
  const m = model.toLowerCase();
  if (pid === "codex") return ["low", "medium", "high", "xhigh"];
  if (pid === "claude-code") return ["low", "medium", "high", "max"];
  if (pid === "acp-antigravity") {
    if (/orchestrator/.test(m)) return defaultEffort ? [defaultEffort] : ["high"];
    return ["low", "medium", "high"];
  }
  if (pid === "acp-opencode") {
    return defaultEffort ? [defaultEffort] : ["low", "medium", "high"];
  }
  if (pid === "cloudroom-agent" || pid === "uncensored") {
    return defaultEffort ? [defaultEffort] : [];
  }
  return defaultEffort ? [defaultEffort] : ["low", "medium", "high"];
}

function parseCatalogFromSdk(raw: unknown): Map<string, CatalogModelInfo[]> {
  const map = new Map<string, CatalogModelInfo[]>();
  const addEntry = (providerId: string, entry: Record<string, unknown>) => {
    const model = String(entry.id ?? entry.model ?? entry.slug ?? "").trim();
    if (!providerId || !model) return;
    const mi =
      entry.modelInfo && typeof entry.modelInfo === "object"
        ? (entry.modelInfo as Record<string, unknown>)
        : null;
    const creditsRaw =
      mi?.creditsPer1M && typeof mi.creditsPer1M === "object"
        ? (mi.creditsPer1M as Record<string, unknown>)
        : null;
    const creditsPer1M =
      creditsRaw &&
      typeof creditsRaw.input === "number" &&
      typeof creditsRaw.output === "number"
        ? { input: creditsRaw.input, output: creditsRaw.output }
        : null;
    const defaultReasoningEffort =
      typeof entry.defaultReasoningEffort === "string" && entry.defaultReasoningEffort.trim()
        ? entry.defaultReasoningEffort.trim()
        : null;
    const explicitEfforts = Array.isArray(entry.reasoningEfforts ?? entry.supportedReasoningEfforts)
      ? ((entry.reasoningEfforts ?? entry.supportedReasoningEfforts) as unknown[])
          .map((e) => (typeof e === "string" ? e.trim() : typeof (e as { id?: string })?.id === "string" ? (e as { id: string }).id.trim() : ""))
          .filter(Boolean)
      : [];
    const list = map.get(providerId) ?? [];
    if (list.some((x) => x.model === model)) return;
    const displayName = typeof entry.displayName === "string" ? entry.displayName : undefined;
    const description = typeof entry.description === "string" ? entry.description : undefined;
    const billed = isCloudCreditsBilledModel(providerId, model, creditsPer1M);
    const freeUnlimited = isFreeUnlimitedModel(providerId, model, displayName, description, creditsPer1M);
    list.push({
      providerId,
      model,
      displayName,
      isDefault: Boolean(entry.isDefault),
      defaultReasoningEffort,
      supportedEfforts:
        explicitEfforts.length > 0
          ? explicitEfforts
          : inferSupportedEfforts(providerId, model, defaultReasoningEffort),
      creditsPer1M,
      contextWindow:
        typeof entry.contextWindow === "number"
          ? entry.contextWindow
          : typeof mi?.contextWindow === "number"
            ? mi.contextWindow
            : null,
      tier: classifyModelTier(providerId, model, creditsPer1M),
      isUncensored: providerId === "uncensored" || /uncensored|abliterated/i.test(model),
      localOnly: Boolean(entry.localOnly),
      isFreeUnlimited: freeUnlimited,
      isCloudCreditsBilled: billed,
    });
    map.set(providerId, list);
  };

  if (!raw || typeof raw !== "object") return map;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.providers)) {
    for (const p of obj.providers) {
      if (!p || typeof p !== "object") continue;
      const po = p as Record<string, unknown>;
      const pid = String(po.providerId ?? po.id ?? "").trim();
      const models = Array.isArray(po.models) ? po.models : [];
      for (const m of models) {
        if (m && typeof m === "object") addEntry(pid, m as Record<string, unknown>);
      }
    }
  } else if (Array.isArray(obj.models)) {
    for (const m of obj.models) {
      if (!m || typeof m !== "object") continue;
      const mo = m as Record<string, unknown>;
      const pid = String(mo.providerId ?? "").trim();
      if (pid) addEntry(pid, mo);
    }
  } else {
    for (const [pid, val] of Object.entries(obj)) {
      if (!Array.isArray(val)) continue;
      for (const m of val) {
        if (m && typeof m === "object") addEntry(pid, m as Record<string, unknown>);
      }
    }
  }
  return map;
}

export function emitRedeemSurplusBannerIfNeeded(
  room: RoomPluginApi,
  db: CommandCenterDb,
  entry: ProviderHealthEntry,
): void {
  const policy = db.getSmartHarnessPolicy();
  if (!policy.notifyOnUncensoredAndRedeem) return;
  if (entry.pacingRegime !== "redeem_surplus") return;
  const cycleKey = `${entry.resetsAtMs ?? "none"}`;
  if (notifiedRedeemCycles.get(entry.providerId) === cycleKey) return;
  notifiedRedeemCycles.set(entry.providerId, cycleKey);

  const label = entry.displayName || entry.providerId;
  const hrs = entry.hoursLeft !== null && entry.hoursLeft !== undefined ? Math.max(1, Math.round(entry.hoursLeft)) : null;
  const rem = entry.remainingPct !== null && entry.remainingPct !== undefined ? Math.round(entry.remainingPct) : null;
  const ar = db.getLocale() === "ar";
  const title = ar
    ? `استثمار فائض الرصيد — ${label}`
    : `Surplus credit redemption — ${label}`;
  const reason = ar
    ? `متبقٍ ${hrs ?? "?"} ساعة و${rem ?? "?"}% من الرصيد — تم رفع مستوى الوكلاء تلقائيًا للاستفادة قبل التجديد.`
    : `${hrs ?? "?"}h and ${rem ?? "?"}% remaining — auto-upgraded agents to redeem expiring quota.`;

  db.logActivity({
    projectId: null,
    taskId: null,
    actorSeatId: "seat_gm",
    kind: "harness_redeem_surplus",
    summary: reason,
  });
  try {
    room.realtime.publish("owner-attention", {
      kind: "harness",
      projectId: null,
      projectName: "Command Center",
      taskId: null,
      title,
      reason,
      createdAt: Date.now(),
    });
  } catch {
    // Ignore optional realtime failures in test doubles.
  }
}

export function recomputeProviderPacingInDb(db: CommandCenterDb): void {
  const policy = db.getSmartHarnessPolicy();
  const now = Date.now();
  for (const h of db.listProviderHealth()) {
    const pacing = computeEffectiveProviderPacing(
      h.providerId,
      h.windows ?? [],
      h.status,
      h.resetsAtMs,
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
      const ap = computeEffectiveProviderPacing(
        h.providerId,
        acc.windows ?? [],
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
  db: CommandCenterDb,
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
      }
    >();

    // Source 1: Ready provider states
    try {
      const statesRes = await room.sdk?.system?.providerStates?.();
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
          readyMap.set(pid, {
            displayName: String(po.displayName ?? po.name ?? pid),
            ready: st !== "missing" && st !== "unavailable" && st !== "error",
          });
        }
      } catch {
        // Leave readyMap empty; built-in fallback applies cleanly.
      }
    }

    // Source 2: Model catalog
    let catalogByProvider = new Map<string, CatalogModelInfo[]>();
    try {
      const modelsRes = await room.sdk?.providers?.models?.();
      catalogByProvider = parseCatalogFromSdk(modelsRes);
    } catch {
      // Use built-in catalog fallback cleanly.
    }

    // Source 3a: provider-usage RPC (preferred rich source)
    try {
      const rpcRes = (await room.sdk?.plugins?.callRpc?.({
        pluginId: "provider-usage",
        method: "getUsage",
        input: {},
        outputSchema: providerUsageOutputSchema,
      })) as {
        machines?: Array<{
          primary?: boolean;
          providers?: Array<{
            providerId?: string;
            usage?: {
              status?: string;
              windows?: unknown[];
              credits?: { remaining?: number; limit?: number } | null;
              error?: string;
            };
          }>;
        }>;
      } | null;
      const machines = Array.isArray(rpcRes?.machines) ? rpcRes!.machines : [];
      const machine = machines.find((m) => m.primary) ?? machines[0];
      const provList = Array.isArray(machine?.providers) ? machine!.providers : [];
      for (const entry of provList) {
        const pid = entry?.providerId;
        if (!pid || !entry.usage) continue;
        // Skip individually failed provider fetches so other providers remain intact (F12).
        const stRaw = String(entry.usage.status ?? "").toLowerCase();
        if (stRaw === "error" || /fetch failed/i.test(String(entry.usage.error ?? ""))) {
          continue;
        }
        const windows = normalizeQuotaWindows(entry.usage.windows, now);
        if (windows.length === 0 && !entry.usage.credits) continue;
        const status: ProviderHealthStatus =
          windows.some((w) => w.usedPercent >= 98)
            ? "blocked"
            : windows.some((w) => w.usedPercent >= 80)
              ? "warning"
              : "allowed";
        usageByProvider.set(pid, {
          windows,
          status,
          reason: "",
          creditsRemaining:
            typeof entry.usage.credits?.remaining === "number"
              ? entry.usage.credits.remaining
              : null,
          creditsLimit:
            typeof entry.usage.credits?.limit === "number" ? entry.usage.credits.limit : null,
          source: "provider-usage",
        });
      }
    } catch {
      // Fall through cleanly to system.usageLimits().
    }

    // Source 3b: system.usageLimits() fallback for missing providers
    try {
      const limitsRes = await room.sdk?.system?.usageLimits?.();
      if (limitsRes && typeof limitsRes === "object") {
        for (const [pid, rawUsage] of Object.entries(limitsRes)) {
          if (usageByProvider.has(pid)) continue;
          const usage = rawUsage as {
            status?: string;
            windows?: unknown[];
            credits?: { remaining?: number; limit?: number } | null;
          } | null;
          if (!usage || typeof usage !== "object") continue;
          if (String(usage.status ?? "").toLowerCase() === "error") continue;
          const windows = normalizeQuotaWindows(usage.windows, now);
          if (windows.length === 0 && !usage.credits) continue;
          const status: ProviderHealthStatus =
            windows.some((w) => w.usedPercent >= 98)
              ? "blocked"
              : windows.some((w) => w.usedPercent >= 80)
                ? "warning"
                : "allowed";
          usageByProvider.set(pid, {
            windows,
            status,
            reason: "",
            creditsRemaining:
              typeof usage.credits?.remaining === "number" ? usage.credits.remaining : null,
            creditsLimit: typeof usage.credits?.limit === "number" ? usage.credits.limit : null,
            source: "usageLimits",
          });
        }
      }
    } catch {
      // Non-fatal.
    }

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
            });
          }
        }
      }
    } catch {
      // Non-fatal.
    }

    // Source 3d: Multi-account quotas via builtin `accounts` plugin RPC (safe per-provider timeout)
    const accountsByProvider = new Map<string, ProviderAccountQuota[]>();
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
          if (!rawAccs || rawAccs.length === 0) return;
          const normalized = normalizeAccountListEntries(
            pid,
            rawAccs,
            policy,
            now,
            activeBlockedProbe,
          );
          if (normalized.length > 0) {
            accountsByProvider.set(pid, normalized);
          }
        }),
      );
    }

    const existingById = new Map(db.listProviderHealth().map((h) => [h.providerId, h]));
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
      const hasFreshAccounts = accountsByProvider.has(pid) && accounts.length > 0;
      const windows =
        activeAccount && activeAccount.windows.length > 0
          ? activeAccount.windows
          : usage?.windows ?? existing?.windows ?? [];
      const freshActiveAccountOpen = Boolean(
        hasFreshAccounts &&
          activeAccount &&
          activeAccount.usable &&
          activeAccount.windows.length > 0 &&
          activeAccount.pacingRegime !== "blocked" &&
          !(activeAccount.limitedUntilMs && activeAccount.limitedUntilMs > now),
      );
      const freshUsageOpen = Boolean(usage && usage.windows.length > 0 && usage.status !== "blocked");
      let ag1pRecovered = false;
      if (pid === "acp-antigravity" && (hasFreshAccounts || usage)) {
        const freshWins =
          hasFreshAccounts && activeAccount && activeAccount.windows.length > 0
            ? activeAccount.windows
            : usage?.windows ?? [];
        const prev1pBlocked =
          getActiveAntigravityBucketCooldown("1p", now) !== null ||
          (existing?.windows ?? []).some(
            (w) => !isAntigravity3pWindow(w.label) && w.usedPercent >= 98,
          );
        const w1p = freshWins.filter((w) => !isAntigravity3pWindow(w.label));
        const w3p = freshWins.filter((w) => isAntigravity3pWindow(w.label));
        if (w1p.length > 0 && w1p.every((w) => w.usedPercent < 98)) {
          clearAntigravityBucketCooldown("1p");
          if (prev1pBlocked) ag1pRecovered = true;
        }
        if (w3p.length > 0 && w3p.every((w) => w.usedPercent < 98)) {
          clearAntigravityBucketCooldown("3p");
        }
      }
      const freshClear = freshActiveAccountOpen || freshUsageOpen;
      const baseStatus: ProviderHealthStatus = freshClear
        ? usage?.status === "warning"
          ? "warning"
          : "allowed"
        : existing?.status === "blocked" && existing.resetsAtMs && existing.resetsAtMs > now
          ? "blocked"
          : usage?.status ?? existing?.status ?? "unknown";
      const cooldownReset = freshClear
        ? null
        : existing?.status === "blocked" && existing.resetsAtMs && existing.resetsAtMs > now
          ? existing.resetsAtMs
          : null;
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
        : existing?.status === "blocked" && cooldownReset
          ? existing.reason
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
          pacing = {
            ...pacing,
            pacingRegime: "blocked",
            effectiveStatus: "blocked",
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
        updatedAt: now,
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
      if ((wasBlocked && !nowBlocked && saved.ready !== false) || ag1pRecovered) {
        recoveredProviderIds.push(pid);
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
          const ar = db.getLocale() === "ar";
          const label = saved.displayName || pid;
          try {
            room.realtime.publish("owner-attention", {
              kind: "harness",
              projectId: null,
              projectName: "Command Center",
              taskId: null,
              title: ar ? `عودة رصيد المزوّد — ${label}` : `Provider quota recovered — ${label}`,
              reason: ar
                ? `عاد رصيد ${label}${saved.remainingPct !== null && saved.remainingPct !== undefined ? ` (${Math.round(saved.remainingPct)}% متبقٍ)` : ""} — جارٍ إعادة النماذج تلقائيًا للترتيب المخطط.`
                : `${label} quota is back${remText} — automatically returning models to planned priority.`,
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
      providers: updatedEntries,
      catalogByProvider,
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
  const fromCache = cachedTelemetry?.catalogByProvider.get(providerId);
  if (fromCache && fromCache.length > 0) return fromCache;
  return BUILTIN_DEFAULT_MODELS[providerId] ?? [];
}

function applyActiveAccountSelectionInDb(
  db: CommandCenterDb,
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
  return db.upsertProviderHealth({
    providerId,
    status:
      chosen?.pacingRegime === "blocked"
        ? "blocked"
        : chosen?.usedPercent !== null && chosen?.usedPercent !== undefined && chosen.usedPercent >= 80
          ? "warning"
          : "allowed",
    usedPercent: chosen?.usedPercent ?? prev?.usedPercent ?? null,
    resetsAtMs: chosen?.resetsAtMs ?? prev?.resetsAtMs ?? null,
    reason: "",
    updatedAt: now,
    windows: chosen && chosen.windows.length > 0 ? chosen.windows : prev?.windows ?? [],
    pacingRegime: chosen?.pacingRegime ?? prev?.pacingRegime ?? "unknown",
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
  db: CommandCenterDb,
  providerId: string,
  opts: {
    reason: string;
    excludeAccountIds?: readonly string[];
    mode: "failover" | "redeem_surplus" | "balance";
    bypassThrottle?: boolean;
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
    const prevEntry = db.listProviderHealth().find((h) => h.providerId === providerId);
    let accounts: ProviderAccountQuota[] = prevEntry?.accounts ?? [];
    const liveRaw = await fetchProviderAccountsSafe(room, providerId, "stale");
    if (liveRaw && liveRaw.length > 0) {
      accounts = normalizeAccountListEntries(providerId, liveRaw, policy, now);
    }
    if (accounts.length <= 1) {
      return { switched: false, allAccountsExhausted: false };
    }

    const active = accounts.find((a) => a.inUse) ?? null;
    const exclude = new Set<string>(opts.excludeAccountIds ?? []);
    if (active) {
      exclude.add(active.id);
      if (opts.mode === "failover") {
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
    const ar = db.getLocale() === "ar";
    const remText = best.remainingPct !== null ? `${Math.round(best.remainingPct)}%` : "?";
    const reasonText = ar
      ? `تم التحويل من ${active?.label ?? "الحساب السابق"} إلى ${best.label} (${remText} متبقٍ)`
      : `Switched ${active?.label ?? "previous account"} → ${best.label} (${remText} left)`;

    db.logActivity({
      projectId: opts.projectId ?? null,
      taskId: opts.taskId ?? null,
      actorSeatId: "seat_gm",
      kind: "provider_account_rotated",
      summary: `[${opts.mode}] ${providerLabel}: ${reasonText}`,
    });
    if (policy.notifyOnUncensoredAndRedeem) {
      try {
        room.realtime.publish("owner-attention", {
          kind: "harness",
          projectId: opts.projectId ?? null,
          projectName: providerLabel,
          taskId: opts.taskId ?? null,
          title: ar
            ? `تبديل تلقائي لحساب ${providerLabel}`
            : `Auto-switched ${providerLabel} account`,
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
  db: CommandCenterDb,
  providerId: string,
  ctx?: { projectId?: string | null; taskId?: string | null },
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

  const activeBlocked =
    !active.usable ||
    active.pacingRegime === "blocked" ||
    Boolean(active.limitedUntilMs && active.limitedUntilMs > now);
  if (activeBlocked) {
    return tryRotateProviderAccount(room, db, providerId, {
      reason: "Active account rate-limited or blocked",
      mode: "failover",
      projectId: ctx?.projectId,
      taskId: ctx?.taskId,
    });
  }

  const others = accounts.filter(
    (a) =>
      a.id !== active.id &&
      a.usable &&
      a.pacingRegime !== "blocked" &&
      !(a.limitedUntilMs && a.limitedUntilMs > now),
  );
  if (others.length === 0) return { switched: false };

  if (
    policy.autoRedeemSurplus &&
    active.pacingRegime !== "redeem_surplus" &&
    others.some((a) => a.pacingRegime === "redeem_surplus")
  ) {
    return tryRotateProviderAccount(room, db, providerId, {
      reason: "Sibling account has expiring surplus quota",
      mode: "redeem_surplus",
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
      projectId: ctx?.projectId,
      taskId: ctx?.taskId,
    });
  }

  return { switched: false };
}

export async function switchProviderAccountManual(
  room: RoomPluginApi,
  db: CommandCenterDb,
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
      existingAccounts = normalizeAccountListEntries(providerId, liveRaw, policy, now);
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
