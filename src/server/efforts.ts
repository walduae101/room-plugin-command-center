/** Cloudroom's own order of the efforts, weakest first. */
const EFFORT_ORDER: readonly string[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
  "persistent",
];
/** Two of them are ways of working on, not strengths: only an explicit choice reaches them. */
const EFFORT_STAND_IN: Record<string, string> = { ultracode: "xhigh", persistent: "max" };

const strengthsOf = (supportedEfforts: readonly string[]) => supportedEfforts.filter((e) => !(e in EFFORT_STAND_IN));

/**
 * The effort the model really has for the wanted one; a provider refuses any other. `modelDefault`
 * answers for "auto" and for names nobody knows.
 */
export function clampEffortToSupported(
  desired: string | undefined | null,
  supportedEfforts: readonly string[],
  modelDefault?: string | null,
): string | null {
  if (supportedEfforts.length === 0) return null;
  const wanted = (desired ?? "").toLowerCase().trim();
  if (supportedEfforts.includes(wanted)) return wanted;
  const target = EFFORT_ORDER.indexOf(EFFORT_STAND_IN[wanted] ?? wanted);
  if (target === -1) {
    return modelDefault && supportedEfforts.includes(modelDefault)
      ? modelDefault
      : supportedEfforts[Math.min(1, supportedEfforts.length - 1)]!;
  }
  const strengths = strengthsOf(supportedEfforts);
  const distance = (e: string) => Math.abs(EFFORT_ORDER.indexOf(e) - target);
  // On a tie the weaker one wins.
  return [...(strengths.length > 0 ? strengths : supportedEfforts)].sort(
    (a, b) => distance(a) - distance(b) || EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
  )[0]!;
}

/** The highest effort the model has; null when it has no efforts to choose from. */
export function fullEffort(supportedEfforts: readonly string[]): string | null {
  const strengths = strengthsOf(supportedEfforts);
  return strengths.reduce<string | null>(
    (best, e) => (best === null || EFFORT_ORDER.indexOf(e) > EFFORT_ORDER.indexOf(best) ? e : best),
    null,
  );
}

/** Whether nothing above this effort is left; a way of working on is his own choice and counts. */
export function isFullEffort(effort: string, supportedEfforts: readonly string[]): boolean {
  const full = fullEffort(supportedEfforts);
  // The list of a provider can be behind: what he has set above it is not lowered.
  return full === null || EFFORT_ORDER.indexOf(effort) >= EFFORT_ORDER.indexOf(full) || effort in EFFORT_STAND_IN;
}

/** False when one of them is no effort with a known strength, such as "auto". */
export function isWeakerEffort(a: string | null | undefined, b: string | null | undefined): boolean {
  const strength = (effort: string | null | undefined) => {
    const name = (effort ?? "").toLowerCase().trim();
    return EFFORT_ORDER.indexOf(EFFORT_STAND_IN[name] ?? name);
  };
  return strength(a) !== -1 && strength(b) !== -1 && strength(a) < strength(b);
}
