import type { ModelChoiceEntry, RiskLevel, SmartHarnessPolicy } from "../shared/ui-model";
import { clampEffortToSupported, fullEffort, isFullEffort, isWeakerEffort } from "./efforts";
import { getCatalogModelsForProvider } from "./provider-telemetry";

/** Enough for small work without risk. */
const LIGHT_EFFORT = "medium";
const EASY_SUBTASKS = 2;

/**
 * How a step of easy work runs while the owner has "lighter for easy work" on: `light` the first time, `full`
 * from the first time that it came back. Null for all other work, which this never changes.
 */
export function easyWorkMode(
  policy: Pick<SmartHarnessPolicy, "lighterEasyWork">,
  work: { riskLevel: RiskLevel; subtaskCount: number; cameBack: boolean },
): "light" | "full" | null {
  if (!policy.lighterEasyWork || work.riskLevel !== "low" || work.subtaskCount > EASY_SUBTASKS) return null;
  return work.cameBack ? "full" : "light";
}

/** The same models in the same order. Light never raises an effort, full never lowers one. */
export function withEasyEffort(choices: readonly ModelChoiceEntry[], mode: "light" | "full"): ModelChoiceEntry[] {
  return choices.map((choice) => {
    const supported =
      getCatalogModelsForProvider(choice.providerId).find((m) => m.model === choice.model)?.supportedEfforts ?? [];
    const own = choice.reasoningLevel;
    const wanted = mode === "light" ? clampEffortToSupported(LIGHT_EFFORT, supported) : fullEffort(supported);
    const changes = wanted && (mode === "light" ? isWeakerEffort(wanted, own) : !isFullEffort(own, supported));
    return changes ? { ...choice, reasoningLevel: wanted } : choice;
  });
}
