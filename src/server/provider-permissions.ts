import { strictestPermission, type GrantedPermission } from "../shared/ui-model";

/** What Cloudroom said about a provider that does not know every permission mode. Empty again after a restart. */
const modesByProvider = new Map<string, readonly GrantedPermission[]>();

const WIDEST_FIRST: readonly GrantedPermission[] = ["full", "auto", "accept-edits"];

/** Remembers the answer "Provider x only supports accept-edits, full permission mode." False for every other error. */
export function rememberPermissionModes(providerId: string, refusal: string): boolean {
  const said = /only supports ([a-z, -]+?) permission modes?\b/i.exec(refusal)?.[1];
  const words = said?.toLowerCase().split(/[\s,]+/);
  const modes = WIDEST_FIRST.filter((mode) => words?.includes(mode));
  if (modes.length === 0) return false;
  modesByProvider.set(providerId, modes);
  return true;
}

/** The widest mode this provider knows that allows no more than `wanted`; null when every mode it knows allows more. */
export function permissionFor(providerId: string, wanted: GrantedPermission): GrantedPermission | null {
  const modes = modesByProvider.get(providerId);
  if (!modes) return wanted;
  return modes.find((mode) => strictestPermission(mode, wanted) === mode) ?? null;
}

export function forgetPermissionModesForTest(): void {
  modesByProvider.clear();
}
