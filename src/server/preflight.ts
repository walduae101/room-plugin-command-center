import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import type { ExecutiveCenterDb } from "./db";
import { pruneEvidenceCacheDir, resolveEvidenceCacheRoot } from "./evidence-media";
import { clearNonGitProjectCache, resetExecutiveReviewCooldownForTest } from "./orchestrator";
import { refreshProviderTelemetry } from "./provider-telemetry";
import { redactError } from "./redaction";
import { areProvidersKnown, findNoModelReason } from "./unified-model-controller";

/**
 * Whether no team can work before the owner does something: he has to sign in, choose a model or pay for one.
 * A limit that ends by itself does not count. Until Cloudroom has named a signed-in provider, he has to look.
 */
export function runPreflightCheck(db: ExecutiveCenterDb): { needsOwner: boolean } {
  const noModel = findNoModelReason(db);
  const providers = new Map(db.listProviderHealth().map((health) => [health.providerId, health]));
  return { needsOwner: noModel ? noModel.needsOwner : !areProvidersKnown(providers) };
}

/** A sign-in from a moment ago counts, so Cloudroom is asked again while no model can run. */
export async function readProvidersForNight(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<void> {
  await refreshProviderTelemetry(room, db, { force: findNoModelReason(db) !== null }).catch((err: unknown) => {
    room.log.warn(`The providers could not be read before the night: ${redactError(err)}`);
  });
}

/** Puts right what needs nobody: old limits, the room for copies of evidence, and what the board remembers of both. */
export async function runPreflightSelfHeal(room: RoomPluginApi, db: ExecutiveCenterDb): Promise<void> {
  db.clearExpiredProviderBlocks(Date.now());
  clearNonGitProjectCache();
  resetExecutiveReviewCooldownForTest();
  await Promise.all([
    readProvidersForNight(room, db),
    pruneEvidenceCacheDir(resolveEvidenceCacheRoot(db)),
  ]);
}
