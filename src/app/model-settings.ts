import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { Press } from "../shared/press-order";
import {
  DEFAULT_SMART_HARNESS_POLICY,
  isStrictModelAllowlistActive,
  modelKey,
  type AutoModelPlanEntry,
  type BoardLocale,
  type BoardSnapshot,
  type CapabilityPermissionMode,
  type ModelOrder,
  type ProviderCatalogGroup,
  type ProviderCatalogModelItem,
  type AgentSeat,
  type ModelChoiceEntry,
  type ProjectProfile,
  type ProviderHealthEntry,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import type { OwnerText } from "./owner-errors";
import { useSavedSetting } from "./saved-setting";
import { getUiState, useBoardUi } from "./store";
import { countOf, useKept } from "./ui";
import { arabic } from "../shared/arabic";

/** What an agent may do without asking. */
export const PERMISSION: Record<CapabilityPermissionMode, OwnerText> = {
  inherit: { ar: arabic`كما اخترت لكل وكيل`, en: "As you chose for each agent" },
  "accept-edits": { ar: arabic`يعدّل الملفات، ويسأل عن الباقي`, en: "Edits files and asks about the rest" },
  auto: { ar: arabic`يعمل وحده، ويسأل عمّا فيه خطر`, en: "Works by itself and asks about risky things" },
  full: { ar: arabic`كل شيء دون سؤال`, en: "Everything without asking" },
};

export const EFFORT: Record<string, OwnerText> = {
  auto: { ar: arabic`جهد تلقائي`, en: "Auto effort" },
  none: { ar: arabic`بلا تفكير`, en: "No thinking" },
  low: { ar: arabic`جهد منخفض`, en: "Low effort" },
  medium: { ar: arabic`جهد متوسط`, en: "Medium effort" },
  high: { ar: arabic`جهد عالٍ`, en: "High effort" },
  xhigh: { ar: arabic`جهد عالٍ جداً`, en: "Extra effort" },
  ultracode: { ar: arabic`مع مساعدين`, en: "With helpers" },
  max: { ar: arabic`أقصى جهد`, en: "Full effort" },
  ultra: { ar: arabic`جهد فائق`, en: "Ultra effort" },
  persistent: { ar: arabic`يعمل حتى ينتهي`, en: "Works until done" },
};

/** What changes, from what holds at that moment. It is asked twice, so it must not count on being the first. */
export type ModelChange = (was: SmartHarnessPolicy) => Partial<SmartHarnessPolicy>;

/** The list and its order always go back together: the server would sort one without the other anew. */
const LIST = ["autoModelPlan", "autoModelPlanMode", "modelOrder", "ownOrder"] as const;

export const EVERYBODY = "everybody";

const LISTS = "what the providers offer";

const policyOf = (board: BoardSnapshot) => board.smartHarnessPolicy ?? DEFAULT_SMART_HARNESS_POLICY;

/** Everything about the models as he sees it, also while a change is still on its way, and the ways to change it. */
export function useModelSettings(locale: BoardLocale) {
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const { snapshot } = useBoardUi();
  const [onTheWay, setOnTheWay] = useKept<readonly ModelChange[]>("changes of the models on their way", []);
  const policy = onTheWay.reduce((was, change) => ({ ...was, ...change(was) }), policyOf(snapshot));

  const put = async (
    at: string,
    shown: ModelChange,
    call: (was: SmartHarnessPolicy, press: Press) => Promise<{ snapshot: BoardSnapshot }>,
    touches: readonly (keyof SmartHarnessPolicy)[],
    needsList = false,
  ): Promise<true | null> => {
    let old: Partial<SmartHarnessPolicy> = {};
    setOnTheWay((all) => [...all, shown]);
    const saved = await save(
      at,
      async (press) => {
        const was = policyOf(getUiState().snapshot);
        old = Object.fromEntries(touches.map((key) => [key, was[key]]));
        // Without a list of his own the server makes one from what the providers offer, so that is read first.
        if (needsList && !isStrictModelAllowlistActive(was)) await rpc.call("getProviderModelCatalog", {});
        const answer = await call(was, press);
        if (needsList && !isStrictModelAllowlistActive(policyOf(answer.snapshot))) throw new Error("MODEL_LISTS_NOT_READ");
        return answer;
      },
      (_, press) => rpc.call("updateSmartHarnessPolicy", { policy: old, press }),
      // Every change of the list saves all of it.
      { touches: touches === LIST ? ["his list"] : undefined },
    );
    setOnTheWay((all) => all.filter((change) => change !== shown));
    return saved;
  };

  return {
    policy,
    change: (at: string, change: ModelChange): Promise<true | null> => {
      const touches = Object.keys(change(policy)) as (keyof SmartHarnessPolicy)[];
      return put(
        at,
        change,
        (was, press) => rpc.call("updateSmartHarnessPolicy", { policy: change(was), press }),
        touches.includes("autoModelPlan") ? LIST : touches,
      );
    },
    setOrder: (order: ModelOrder) =>
      put("order", () => ({ modelOrder: order }), (_, press) => rpc.call("setModelOrder", { order, press }), LIST, order !== "balanced"),
    setEffort: (all: "full" | "auto") => put("effort", () => ({}), (_, press) => rpc.call("setModelEffort", { all, press }), LIST, true),
  };
}

/** His list as it counts: without "only these" there is none. */
export const listOf = (policy: SmartHarnessPolicy): readonly AutoModelPlanEntry[] =>
  isStrictModelAllowlistActive(policy) ? policy.autoModelPlan : [];

/**
 * What the providers offer. The lists read before are there at once and ask nobody; with `all` every provider
 * is asked too, which takes as long as the slowest of them.
 */
export function useModelLists(all: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const [lists, setLists] = useKept<readonly ProviderCatalogGroup[]>(LISTS, []);
  /** The provider that is asked again, or everybody. */
  const [asking, setAsking] = useState<string | null>(all ? EVERYBODY : null);
  const [failed, setFailed] = useState<string | null>(null);

  const ask = async (providerId?: string, input = {}) => {
    const whom = providerId ?? EVERYBODY;
    setAsking(whom);
    setFailed(null);
    const answer = await rpc.call("getProviderModelCatalog", input).catch(() => null);
    if (answer) setLists(() => answer.providers);
    if (!answer || answer.providers.some((g) => g.providerId === providerId && g.loadError)) setFailed(whom);
    setAsking(null);
  };

  useEffect(() => {
    rpc
      .call("getProviderModelCatalog", { known: true })
      .then(({ providers }) => {
        const read = providers.filter((g) => g.models.length > 0);
        setLists((was) => (was.length > 0 ? was : read));
      })
      // The page says it when nobody can be asked.
      .catch(() => undefined);
    if (all) void ask();
  }, []);

  const known = useMemo(() => new Map(lists.flatMap((g) => g.models).map((m) => [modelKey(m), m])), [lists]);
  return {
    lists,
    known,
    asking,
    failed,
    /** He wants the newest list, of one provider or of all. */
    ask: (providerId?: string) => void ask(providerId, { force: true, ...(providerId ? { providerId, restartDiscovery: true } : {}) }),
  };
}

/** A model as it comes into a list: the effort follows the work until he chooses one. */
export const newEntry = (m: ProviderCatalogModelItem): AutoModelPlanEntry => ({
  providerId: m.providerId,
  model: m.model,
  displayName: realName(m) ?? readableId(m.model),
  reasoningEffort: "auto",
  enabled: true,
});

/** What is left. A month can begin with more than its share, and "12 of 10" would only confuse. */
export function creditsText({ creditsRemaining, creditsLimit }: Pick<ProviderHealthEntry, "creditsRemaining" | "creditsLimit">, ar: boolean): string {
  const left = creditsRemaining ?? 0;
  const [now, all] = [left, creditsLimit ?? 0].map((n) => Math.round(n).toLocaleString("en-US"));
  if (left >= (creditsLimit ?? 0)) return ar ? arabic`بقي ${now}` : `${now} left`;
  return ar ? arabic`بقي ${now} من ${all}` : `${now} of ${all} left`;
}

type Named = { providerId: string; model: string; displayName?: string };

/** Some providers repeat the id where the name belongs. */
const realName = ({ model, displayName }: Pick<Named, "model" | "displayName">): string | null => (displayName && displayName !== model ? displayName : null);

/** "claude-opus-5-5[1m]" as his providers write it: "Opus 5.5 (1M)". */
export function readableId(model: string): string {
  const [, id = model, size] = /^(?:.*\/)?([^[]+)(?:\[(\w+)\])?$/.exec(model) ?? [];
  const words = id
    .replace(/^claude-|-\d{8}$/g, "")
    .replace(/(\d)-(?=\d{1,2}(?:-|$))/g, "$1.")
    .split(/[-_]/)
    .map((word) => (/^(gpt|glm|oss|vl)$/i.test(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)));
  return words.join(words[0] === "GPT" ? "-" : " ") + (size ? ` (${size.toUpperCase()})` : "");
}

/** A model has one name on every page: that of its provider, else the one in his own list, else its id made readable. */
export function useModelName(): (m: Named) => string {
  const { autoModelPlan, uncensoredModelPlan } = policyOf(useBoardUi().snapshot);
  const [lists] = useKept<readonly ProviderCatalogGroup[]>(LISTS, []);
  const names = useMemo(() => {
    const all: Named[] = [...uncensoredModelPlan, ...autoModelPlan, ...lists.flatMap((g) => g.models)];
    return new Map(all.flatMap((m) => (realName(m) ? [[modelKey(m), realName(m)!] as const] : [])));
  }, [lists, autoModelPlan, uncensoredModelPlan]);
  return (m) => names.get(modelKey(m)) ?? realName(m) ?? readableId(m.model);
}

/** The models of its own that an agent works with; none while it follows his list. */
export function seatEntries(seat: AgentSeat): ModelChoiceEntry[] {
  if (seat.modelMode !== "custom") return [];
  if (seat.modelPool.length > 0) return [...seat.modelPool];
  const { providerId, model, reasoningLevel, permissionMode } = seat;
  return providerId && model ? [{ providerId, model, reasoningLevel: reasoningLevel ?? "high", permissionMode }] : [];
}

/** The same for the manager of a project. */
export function managerEntries({ gmMode, gmModelPool, gmProviderId, gmModel, gmReasoningLevel, gmPermissionMode }: ProjectProfile): ModelChoiceEntry[] {
  if (gmMode !== "custom") return [];
  if (gmModelPool?.length) return [...gmModelPool];
  return gmProviderId && gmModel ? [{ providerId: gmProviderId, model: gmModel, reasoningLevel: gmReasoningLevel ?? "high", permissionMode: gmPermissionMode }] : [];
}

export const countModels = (n: number, ar: boolean): string =>
  countOf(n, ar, { one: arabic`نموذج واحد`, two: arabic`نموذجان`, few: arabic`نماذج`, many: arabic`نموذجاً`, hundred: arabic`نموذج`, en: ["model", "models"] });
