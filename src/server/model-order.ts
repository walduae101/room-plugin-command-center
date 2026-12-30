import {
  isCloudCreditsBilledModel,
  isStrictModelAllowlistActive,
  isUncensoredModel,
  modelKey,
  type AutoModelPlanEntry,
  type ModelOrder,
  type ProviderCatalogGroup,
  type SmartHarnessPolicy,
} from "../shared/ui-model";
import { fullEffort, isFullEffort } from "./efforts";
import { classifyModelTier, getCatalogModelsForProvider, isFreeUnlimitedModel } from "./provider-telemetry";

const PLAN_MAX = 60;
const STRENGTH = { frontier: 0, standard: 1, economy: 2 } as const;

const knownModel = (e: AutoModelPlanEntry) =>
  getCatalogModelsForProvider(e.providerId).find((m) => m.model === e.model);

/** Where a rule puts a model. Those on the same place keep the order he gave them. */
function placeOf(order: ModelOrder, e: AutoModelPlanEntry): number {
  const known = knownModel(e);
  const strength = STRENGTH[known?.tier ?? classifyModelTier(e.providerId, e.model)];
  // They run only after a refusal, and paid ones only when nothing else is left.
  if (isUncensoredModel(e.providerId, e.model)) return 20 + strength;
  if (isCloudCreditsBilledModel(e.providerId, e.model, known?.creditsPer1M)) return 10 + strength;
  if (order !== "free") return strength;
  return (known?.isFreeUnlimited ?? isFreeUnlimitedModel(e.providerId, e.model)) ? -1 : 2 - strength;
}

/** "claude-fable-5-2" is Fable 5.2: its words are the family, its short numbers say which one is newer. */
function familyOf(model: string): { family: string; version: number } {
  const name = model.slice(model.lastIndexOf("/") + 1).replace(/\[.*$/, "");
  const [major = 0, minor = 0] = (name.match(/\d+/g) ?? []).filter((n) => n.length < 3).map(Number);
  return { family: name.replace(/[\d.-]+/g, "-"), version: major * 100 + minor };
}

function sorted(plan: readonly AutoModelPlanEntry[], order: ModelOrder, ownOrder: readonly string[]) {
  const at = new Map(ownOrder.map((key, i) => [key, i]));
  const own = (e: AutoModelPlanEntry) => at.get(modelKey(e)) ?? PLAN_MAX;
  const inOwnOrder = [...plan].sort((a, b) => own(a) - own(b));
  if (order === "own") return inOwnOrder;
  const byRule = inOwnOrder.map((e) => ({ e, place: placeOf(order, e), ...familyOf(e.model) })).sort((a, b) => a.place - b.place);
  // Those of one family on the same place change among themselves until the newest stands first.
  const kin = (a: (typeof byRule)[number]) => byRule.filter((b) => b.place === a.place && b.family === a.family);
  return byRule.map((a) => [...kin(a)].sort((x, y) => y.version - x.version)[kin(a).indexOf(a)]!.e);
}

/** What "every model" means: all that the ready providers offer and his subscriptions pay for. */
function everyModel(providers: readonly ProviderCatalogGroup[]): AutoModelPlanEntry[] {
  return providers
    .filter((g) => g.ready && g.enabledInCloudroom !== false)
    .flatMap((g) => g.models)
    .filter((m) => m.offer !== "existing_only" && !m.isUncensored && !m.isCloudCreditsBilled)
    .map((m) => ({
      providerId: m.providerId,
      model: m.model,
      displayName: m.displayName || m.model,
      reasoningEffort: "auto",
      enabled: true,
    }));
}

/**
 * His list by another rule: none is added, none is lost, and each keeps its effort. Without a list the
 * rule needs one, made of every model; nothing changes while there is none.
 */
export function inOrder(
  policy: SmartHarnessPolicy,
  order: ModelOrder,
  providers: readonly ProviderCatalogGroup[],
): Partial<SmartHarnessPolicy> {
  if (!isStrictModelAllowlistActive(policy)) {
    if (order === "balanced") return { modelOrder: order };
    const every = everyModel(providers);
    if (every.length === 0) return {};
    const ownOrder = every.map(modelKey);
    const autoModelPlan = sorted(every, order, ownOrder).slice(0, PLAN_MAX);
    return { modelOrder: order, ownOrder, autoModelPlan, autoModelPlanMode: "strict_allowlist" };
  }
  const plan = policy.autoModelPlan;
  // While the list is in his own order it is his own order, whoever wrote it.
  const ownOrder = policy.modelOrder === "own" ? plan.map(modelKey) : policy.ownOrder;
  return { modelOrder: order, ownOrder, autoModelPlan: sorted(plan, order, ownOrder) };
}

/**
 * What a change of his list means for the rest of it. Moving a model makes the order his own. A model that is
 * only added takes its place in the order that holds, with the effort that holds for all.
 */
export function followOrder(
  was: SmartHarnessPolicy,
  patch: Partial<SmartHarnessPolicy>,
): Partial<SmartHarnessPolicy> {
  if (!patch.autoModelPlan || patch.modelOrder) return patch;
  const before = was.autoModelPlan.map(modelKey);
  const isNew = (e: AutoModelPlanEntry) => e.reasoningEffort === "auto" && !before.includes(modelKey(e));
  // While all of them work at their highest effort, one that joins them does so too.
  const plan = allAtFullEffort(was)
    ? patch.autoModelPlan.map((e) => (isNew(e) ? { ...e, reasoningEffort: fullEffort(effortsOf(e)) ?? "auto" } : e))
    : patch.autoModelPlan;
  const now = plan.map(modelKey);
  const stayed = (keys: readonly string[], others: readonly string[]) => keys.filter((k) => others.includes(k)).join();
  if (was.modelOrder === "own" || stayed(before, now) !== stayed(now, before)) {
    return { ...patch, modelOrder: "own", ownOrder: now, autoModelPlan: plan };
  }
  const ownOrder = [...was.ownOrder.filter((k) => now.includes(k)), ...now.filter((k) => !was.ownOrder.includes(k))];
  return { ...patch, ownOrder, autoModelPlan: sorted(plan, was.modelOrder, ownOrder) };
}

const effortsOf = (e: AutoModelPlanEntry) => knownModel(e)?.supportedEfforts ?? [];

/** The effort of every model of his list, by its key. */
export type Efforts = Readonly<Record<string, string>>;
export const effortsNow = (policy: SmartHarnessPolicy): Efforts =>
  Object.fromEntries(policy.autoModelPlan.map((e) => [modelKey(e), e.reasoningEffort]));

/**
 * Each model at the highest effort it has, or not any more. `before`: what each had before the last press of
 * this switch. It comes back as far as it fits; without it each piece of work decides how hard a model thinks.
 */
export function withEffort(
  policy: SmartHarnessPolicy,
  all: "full" | "auto",
  providers: readonly ProviderCatalogGroup[],
  before: Efforts = {},
): Partial<SmartHarnessPolicy> {
  const made = isStrictModelAllowlistActive(policy) ? null : everyModel(providers);
  const plan = made ?? policy.autoModelPlan;
  if (plan.length === 0) return {};
  const isFull = (e: AutoModelPlanEntry, effort = e.reasoningEffort) => isFullEffort(effort, effortsOf(e));
  const had = (e: AutoModelPlanEntry) => before[modelKey(e)];
  /** Something was lower than now, so putting it back switches the full effort off. */
  const comesBack = plan.some((e) => e.enabled !== false && had(e) !== undefined && !isFull(e, had(e)));
  return {
    ...(made
      ? { autoModelPlanMode: "strict_allowlist" as const, modelOrder: "balanced" as const, ownOrder: made.map(modelKey) }
      : {}),
    autoModelPlan: plan.slice(0, PLAN_MAX).map((e) => {
      const was = had(e);
      // One that joined them while the switch was on has its effort from it, not from him.
      if (all === "auto") return { ...e, reasoningEffort: comesBack ? (was ?? (isFull(e) ? "auto" : e.reasoningEffort)) : "auto" };
      // A provider that names no efforts: "auto" there is what this switch left behind, if he had set another.
      if (isFull(e) && (e.reasoningEffort !== "auto" || was === undefined)) return e;
      return { ...e, reasoningEffort: was !== undefined && isFull(e, was) ? was : (fullEffort(effortsOf(e)) ?? e.reasoningEffort) };
    }),
  };
}

/** Whether every model that may work already stands at its highest effort. */
export function allAtFullEffort(policy: SmartHarnessPolicy): boolean {
  const working = isStrictModelAllowlistActive(policy) ? policy.autoModelPlan.filter((e) => e.enabled !== false) : [];
  return working.length > 0 && working.every((e) => isFullEffort(e.reasoningEffort, effortsOf(e)));
}
