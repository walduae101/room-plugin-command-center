import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { AutoModelPlanEntry } from "../src/shared/ui-model";

/** What Cloudroom answers about the models of one provider, by its public type. */
export type ModelsAnswer = Awaited<ReturnType<RoomPluginApi["sdk"]["providers"]["models"]>>;
export type ListedModel = ModelsAnswer["models"][number];
type Level = ListedModel["defaultReasoningEffort"];

export function listedModel(
  id: string,
  displayName: string,
  efforts: string,
  defaultReasoningEffort: Level,
  description = "",
  extra: Partial<ListedModel> = {},
): ListedModel {
  return {
    id,
    model: id,
    displayName,
    description,
    supportedReasoningEfforts: efforts
      .split(" ")
      .filter(Boolean)
      .map((e) => ({ reasoningEffort: e as Level, description: `${e} reasoning` })),
    defaultReasoningEffort,
    isDefault: false,
    ...extra,
  };
}

const CODEX = "low medium high xhigh max ultra";
const CLAUDE = "low medium high xhigh ultracode max";
const DEFAULT = { isDefault: true };

/** The lists that three real providers answered with on 28 December 2026, in their order. */
export const REAL_MODELS: Record<string, ListedModel[]> = {
  codex: [
    listedModel("gpt-6.3-astra", "GPT-6.3-Astra", `${CODEX} persistent`, "medium", "Our most capable and intuitive model.", DEFAULT),
    listedModel("gpt-6.2-astra", "GPT-6.2-Astra", CODEX, "low", "Previous generation model for complex coding and professional work."),
    listedModel("gpt-6.2-sol", "GPT-6.2-Sol", CODEX, "low", "Fast, go-to model for coding and everyday work."),
    listedModel("gpt-6.1-terra", "GPT-6.1 Terra", CODEX, "low", "Efficient model that excels at visual understanding and computer use."),
    listedModel("gpt-6.1-sol", "GPT-6.1-Sol", CODEX, "low", "Previous generation model for coding and everyday work."),
    listedModel("gpt-6-astra", "GPT-6-Astra", CODEX, "medium", "Previous generation model for complex coding and professional work."),
    listedModel("gpt-6-sol", "GPT-6-Sol", CODEX, "medium", "Legacy model for coding and everyday work."),
    listedModel("gpt-6-luna", "GPT-6-Luna", "low medium high xhigh max", "medium", "Fast and affordable model for easier tasks."),
    listedModel("gpt-5.6-luna", "GPT-5.6-Luna", "low medium high xhigh max", "medium", "Legacy fast model for simpler tasks."),
  ],
  "claude-code": [
    listedModel("claude-opus-5-5[1m]", "Opus 5.5 (1M)", CLAUDE, "high", "Opus 5.5 with 1M context for complex long coding sessions"),
    listedModel("claude-fable-5-2", "Fable 5.2", CLAUDE, "high", "Fable 5.2 for demanding reasoning; requires Claude Code v2.1.321+"),
    listedModel("claude-fable-5-1", "Fable 5.1", CLAUDE, "high", "Fable 5.1 for demanding reasoning; requires Claude Code v2.1.257+"),
    listedModel("claude-opus-5[1m]", "Opus 5 (1M)", CLAUDE, "high", "Opus 5 with 1M context for complex long coding sessions"),
    listedModel("claude-opus-4-8[1m]", "Opus 4.8 (1M)", CLAUDE, "high", "Opus 4.8 with 1M context for complex long coding sessions"),
    listedModel("claude-opus-4-7[1m]", "Opus 4.7 (1M)", CLAUDE, "medium", "Opus 4.7 with 1M context for complex long coding sessions"),
    listedModel("claude-sonnet-5", "Sonnet 5", CLAUDE, "medium", "Sonnet 5 for everyday coding tasks with deeper reasoning"),
    listedModel("claude-opus-5-6", "Opus 5.6", CLAUDE, "high", "For complex work and everyday tasks", DEFAULT),
    listedModel("claude-sonnet-5-6", "Sonnet 5.6", CLAUDE, "high", "Most efficient for simpler tasks"),
    listedModel("claude-haiku-5-5", "Haiku 5.5", CLAUDE, "high", "Fastest for quick answers"),
    listedModel("claude-opus-5-5", "Opus 5.5", CLAUDE, "high", "For complex work and everyday tasks"),
    listedModel("claude-sonnet-5-5", "Sonnet 5.5", CLAUDE, "high", "Most efficient for simpler tasks"),
    listedModel("claude-haiku-4-5-20251001", "Haiku 4.5", "low", "low", "Fastest for quick answers"),
    listedModel("claude-opus-5", "Opus 5", CLAUDE, "high", "For complex work and everyday tasks"),
    listedModel("claude-fable-5", "Fable 5", CLAUDE, "high", "For your toughest challenges"),
    listedModel("claude-opus-4-8", "Opus 4.8", CLAUDE, "high", "For complex work and everyday tasks"),
    listedModel("claude-opus-4-7", "Opus 4.7", CLAUDE, "high", "For complex work and everyday tasks"),
    listedModel("claude-opus-4-6", "Opus 4.6", "low medium high max", "high", "For complex work and everyday tasks"),
  ],
  "acp-antigravity": [
    listedModel("gemini-4-neon", "Gemini Neon", "low medium high xhigh", "high", "", DEFAULT),
    listedModel("gemini-4-carbon", "Gemini Carbon", "low medium high", "high"),
    listedModel("gemini-helium", "Gemini Helium", "low medium high xhigh", "high"),
    listedModel("gemini-4-hydrogen", "Gemini Hydrogen", "low medium high xhigh", "high"),
    listedModel("gemini-pro-orchestrator-neon", "Orchestrator (Neon)", "medium", "medium"),
    listedModel("gemini-pro-orchestrator", "Orchestrator (Carbon)", "medium", "medium"),
    listedModel("claude-opus-5-5", "Claude Opus 5.5", "low medium high", "high"),
    listedModel("claude-sonnet-5-5", "Claude Sonnet 5.5", "low medium high", "high"),
  ],
};

export const ownerEntry = (providerId: string, model: string, reasoningEffort: string, displayName = model): AutoModelPlanEntry => ({
  providerId,
  model,
  displayName,
  reasoningEffort,
  enabled: true,
});

/** A list of 17 models in the order in which an owner put them, with the efforts he gave them. */
export const OWNER_LIST: AutoModelPlanEntry[] = [
  ownerEntry("codex", "gpt-6.3-astra", "ultra", "GPT-6.3-Astra"),
  ownerEntry("claude-code", "claude-opus-5-6", "ultracode", "Opus 5.6"),
  ownerEntry("claude-code", "claude-fable-5-2", "ultracode", "Fable 5.2"),
  ownerEntry("acp-antigravity", "gemini-4-neon", "xhigh", "Gemini Neon"),
  ownerEntry("claude-code", "claude-fable-5-1", "ultracode", "Fable 5.1"),
  ownerEntry("codex", "gpt-6.2-astra", "ultra", "GPT-6.2-Astra"),
  ownerEntry("acp-antigravity", "gemini-4-carbon", "high", "Gemini Carbon"),
  ownerEntry("claude-code", "claude-opus-5-5[1m]", "ultracode", "Opus 5.5 (1M)"),
  ownerEntry("acp-antigravity", "claude-opus-5-5", "high", "Claude Opus 5.5"),
  ownerEntry("codex", "gpt-6.2-sol", "ultra", "GPT-6.2-Sol"),
  ownerEntry("claude-code", "claude-sonnet-5-6", "max", "Sonnet 5.6"),
  ownerEntry("acp-antigravity", "claude-sonnet-5-5", "high", "Claude Sonnet 5.5"),
  ownerEntry("acp-antigravity", "gemini-4-hydrogen", "xhigh", "Gemini Hydrogen"),
  ownerEntry("uncensored", "uncensored/deepseek-v4-1-flash-1214-uncensored", "max", "DeepSeek V4.1 Flash 1214 Uncensored"),
  ownerEntry("uncensored", "uncensored/kimi-k3-1-pro-abliterated", "max", "Kimi K3.1 Pro Abliterated"),
  ownerEntry("uncensored", "uncensored/glm-5-4-uncensored", "max", "GLM 5.4 Uncensored"),
  ownerEntry("uncensored", "uncensored/amazon-ergo-abliterated", "max", "Amazon Ergo Cyber"),
];

const providerInfo = (id: string): ModelsAnswer["providers"][number] => ({
  id,
  displayName: id,
  pluginId: `provider-${id}`,
  available: true,
  capabilities: {
    modelCatalogScope: "host",
    permissionModes: ["accept-edits", "auto", "full"],
    supportsFork: true,
    supportsNativeUserQuestion: true,
    supportsServiceTier: false,
    supportsSessionRewind: false,
    supportsThreadArchive: true,
    supportsThreadRename: true,
  },
  completedTurnDisplay: "collapse",
  composerActions: [],
  logoUrl: null,
  maintenance: { health: true, installation: true, usage: true },
});

export type ModelLists = {
  /** What each registered provider offers now. */
  offered: Record<string, ListedModel[]>;
  /** Models that only an existing choice may keep (`selectedOnlyModels`). */
  older?: Record<string, ListedModel[]>;
  /** The provider could not be asked; `offered` is then what Cloudroom has instead. */
  errors?: Record<string, NonNullable<ModelsAnswer["modelLoadError"]> | undefined>;
  /** Providers without a restart of their model search. */
  noRestart?: string[];
};

const refuse = (status: number, message: string) =>
  Object.assign(new Error(`HTTP ${status}: ${message}`), { status, code: "invalid_request" });

type SettingsPatch = Parameters<RoomPluginApi["sdk"]["system"]["updateGeneralSettings"]>[0];
const REQUIRED_SETTINGS = [
  "defaultMachineAccess",
  "defaultProviderId",
  "machineGitCredentialsEnabled",
  "machineServerUrl",
  "managedBranchPrefix",
  "showDiagnosticEvents",
  "showKeyboardHints",
  "steerActiveThreadOnEnter",
  "streamerMode",
];

/**
 * Cloudroom's own settings. A save must name every required setting, may name no unknown one, and
 * changes nothing that it leaves out.
 */
export function settingsDouble(overrides: Record<string, unknown> = {}) {
  const writes: SettingsPatch[] = [];
  const state = {
    now: {
      commandGuardEnabled: false,
      defaultMachineAccess: null,
      defaultProviderId: "codex",
      hiddenProviderIds: [],
      machineGitCredentialsEnabled: true,
      machineServerUrl: null,
      managedBranchPrefix: "room/",
      showDiagnosticEvents: false,
      showKeyboardHints: true,
      steerActiveThreadOnEnter: false,
      streamerMode: false,
      telemetryEnabled: true,
      ...overrides,
    } as Record<string, unknown>,
  };
  return {
    writes,
    get now() {
      return state.now;
    },
    /** What the owner changes on Cloudroom's settings page. */
    change: (patch: Record<string, unknown>) => {
      state.now = { ...state.now, ...patch };
    },
    // `liteMode` is only in the answer: a save that names it is refused.
    config: async () => ({ generalSettings: { ...state.now, liteMode: false }, primaryHostId: "host_1" }),
    updateGeneralSettings: async (patch: SettingsPatch) => {
      const missing = REQUIRED_SETTINGS.filter((k) => (patch as Record<string, unknown>)[k] === undefined);
      const unknown = Object.keys(patch).filter((k) => !(k in state.now));
      if (missing.length + unknown.length > 0) {
        throw refuse(400, `Invalid settings: ${[...missing, ...unknown].join(", ")}`);
      }
      writes.push(patch);
      state.now = { ...state.now, ...patch };
      return state.now;
    },
  };
}

/** `sdk.providers` as the server answers it. Change `lists` during the test to change the answers. */
export function providersDouble(lists: ModelLists) {
  const asked: string[] = [];
  const restarted: string[] = [];
  const answer = (providerId: string): ModelsAnswer => {
    // For an id it does not know, the server answers about another provider and says nothing.
    const id = providerId in lists.offered ? providerId : Object.keys(lists.offered)[0]!;
    const modelLoadError = lists.errors?.[id] ?? null;
    return {
      providers: Object.keys(lists.offered).map(providerInfo),
      permissionCeiling: "full",
      models: lists.offered[id] ?? [],
      selectedOnlyModels: modelLoadError ? [] : lists.older?.[id] ?? [],
      modelLoadError,
    };
  };
  return {
    asked,
    restarted,
    list: async () => Object.keys(lists.offered).map(providerInfo),
    models: async ({ providerId }: { providerId: string }) => {
      asked.push(providerId);
      return answer(providerId);
    },
    restartModelDiscovery: async ({ providerId }: { providerId: string }) => {
      if (lists.noRestart?.includes(providerId)) {
        throw refuse(400, "This provider does not support restarting model discovery.");
      }
      restarted.push(providerId);
      return answer(providerId);
    },
  };
}

/** One login as `accounts.list` answers it. */
export type SavedAccount = {
  id: string;
  name: string | null;
  email: string | null;
  plan: string | null;
  inUse: boolean;
  limitedUntil: number | null;
  /** Why its usage could not be read last time. */
  error: string | null;
  credits: { detail: string | null } | null;
  /** `model` is missing when the window counts for every model, `checkedAt` when nobody noted the time. */
  windows: Array<{ label: string; usedPercent: number; resetsAt: number | null; model?: string; checkedAt?: number }>;
  /** Cloudroom may not switch to it before the owner has approved it once for Cloud. */
  needsSignIn: boolean;
  limitedLogin: boolean;
  signedOut: boolean;
  localSignedOut: boolean;
};

export const savedAccount = (id: string, extra: Partial<SavedAccount> = {}): SavedAccount => ({
  id,
  name: id,
  email: `${id}@example.com`,
  plan: "Max",
  inUse: false,
  limitedUntil: null,
  error: null,
  credits: null,
  windows: [],
  needsSignIn: false,
  limitedLogin: false,
  signedOut: false,
  localSignedOut: false,
  ...extra,
});

/** The parts of a usage entry that differ between providers; the family of a window is only in its label. */
export type UsageEntry = {
  providerId: string;
  accountId?: string;
  inUse?: boolean;
  usage:
    | {
        status: "ok";
        accountEmail: string | null;
        planLabel: string | null;
        credits: { detail: string | null } | null;
        windows: Array<{ label: string; usedPercent: number; resetsAt: string | null; cost: null }>;
      }
    | { status: "not_installed" | "unauthenticated" | "expired" }
    | { status: "error"; message: string }
    | null;
};
export type UsageMachine = {
  id: string;
  displayName: string;
  status: "connected" | "disconnected";
  primary?: true;
  error: string | null;
  providers: UsageEntry[];
};

/** `sdk.plugins` with Cloudroom's own `accounts` and `provider-usage`. Change `state` during the test. */
export function pluginsDouble(state: {
  accounts?: Record<string, SavedAccount[]>;
  machines?: UsageMachine[];
}) {
  const switched: string[] = [];
  const usageReads: Array<Record<string, unknown>> = [];
  const callRpc = async (call: { pluginId: string; method: string; input?: unknown }): Promise<unknown> => {
    const input = (call.input ?? {}) as Record<string, unknown>;
    const accounts = state.accounts?.[String(input.provider)] ?? [];
    switch (`${call.pluginId}/${call.method}`) {
      case "accounts/accounts.list":
        return structuredClone(accounts);
      case "accounts/accounts.use": {
        const target = accounts.find((a) => a.id === input.id);
        if (!target) throw refuse(500, "Unknown account.");
        if (target.needsSignIn) throw refuse(500, "Approve this account for Cloud first.");
        for (const account of accounts) account.inUse = account === target;
        switched.push(target.id);
        return null;
      }
      case "provider-usage/getUsage": {
        const { force, machineIds, maxAgeMs, providerId, ...unknown } = input;
        const isNullOr = (value: unknown, ok: boolean) => value === null || ok;
        if (
          typeof force !== "boolean" ||
          typeof maxAgeMs !== "number" ||
          !isNullOr(machineIds, Array.isArray(machineIds)) ||
          !isNullOr(providerId, typeof providerId === "string") ||
          Object.keys(unknown).length > 0
        ) {
          throw refuse(400, "Invalid input for provider-usage getUsage.");
        }
        usageReads.push(input);
        // Without a machine and a provider it measures nothing; it only names the machines.
        const measured = (machineId: string) => (machineIds as string[] | null)?.includes(machineId);
        return {
          machines: (state.machines ?? []).map((m) => ({
            ...m,
            providers: m.providers.map((p) => (measured(m.id) ? p : { ...p, usage: null })),
          })),
        };
      }
      default:
        throw refuse(404, `No plugin answers ${call.pluginId}/${call.method}.`);
    }
  };
  return { switched, usageReads, callRpc };
}
