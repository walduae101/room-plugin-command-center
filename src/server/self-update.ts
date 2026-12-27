import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";
import { z } from "zod";
import { redactSensitiveText } from "./redaction";

export const selfUpdateStatusSchema = z
  .object({
    checkedAt: z.number().nullable(),
    hasUpdate: z.boolean(),
    fromVersion: z.string().nullable(),
    toVersion: z.string().nullable(),
    display: z.string().nullable(),
    applying: z.boolean(),
    waitingApproval: z.boolean(),
    dismissedVersion: z.string().nullable(),
    lastError: z.string().nullable(),
  })
  .strict();

export type SelfUpdateStatus = z.infer<typeof selfUpdateStatusSchema>;

export const applySelfUpdateResultSchema = z
  .object({
    ok: z.boolean(),
    outcome: z.string(),
    waitingApproval: z.boolean(),
    error: z.string().nullable(),
    status: selfUpdateStatusSchema,
  })
  .strict();

const INITIAL_DELAY_MS = 20_000;
const MIN_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export function createSelfUpdater(room: RoomPluginApi) {
  let disposed = false;
  let applying = false;
  let lastCheckMs = 0;
  let initTimer: ReturnType<typeof setTimeout> | null = null;
  let state: SelfUpdateStatus = {
    checkedAt: null,
    hasUpdate: false,
    fromVersion: null,
    toVersion: null,
    display: null,
    applying: false,
    waitingApproval: false,
    dismissedVersion: null,
    lastError: null,
  };

  const publish = () => {
    if (disposed) return;
    room.realtime.publish("self-update-ready", state);
  };

  const checkNow = async (): Promise<SelfUpdateStatus> => {
    lastCheckMs = Date.now();
    if (typeof room.sdk?.plugins?.checkUpdates !== "function") {
      return state;
    }
    try {
      const entries = await room.sdk.plugins.checkUpdates({
        pluginId: room.pluginId,
      });
      const hit = (entries ?? []).find(
        (e) => e.id === room.pluginId && e.outcome === "update-available" && e.candidate,
      );
      const nextVer = hit?.candidate?.version ?? null;
      state = {
        checkedAt: Date.now(),
        hasUpdate: Boolean(hit && hit.candidate),
        fromVersion: hit?.installed?.version ?? null,
        toVersion: nextVer,
        display: hit?.candidate?.display ?? nextVer,
        applying,
        waitingApproval: false,
        dismissedVersion:
          nextVer && state.dismissedVersion === nextVer ? state.dismissedVersion : null,
        lastError: null,
      };
    } catch (err) {
      state = {
        ...state,
        checkedAt: Date.now(),
        lastError: redactSensitiveText(
          String(err instanceof Error ? err.message : err),
        ).slice(0, 200),
      };
    }
    if (!disposed) publish();
    return state;
  };

  const maybeCheck = async () => {
    if (disposed || applying) return;
    if (Date.now() - lastCheckMs < MIN_CHECK_INTERVAL_MS) return;
    await checkNow();
  };

  const applySelfUpdate = async () => {
    if (applying) {
      return {
        ok: false,
        outcome: "busy",
        waitingApproval: state.waitingApproval,
        error: "Update already in progress",
        status: state,
      };
    }
    applying = true;
    state = { ...state, applying: true, waitingApproval: false, lastError: null };
    publish();
    let outcome = "current";
    let waitingApproval = false;
    let error: string | null = null;
    try {
      const res = await room.sdk.plugins.applyUpdate({ pluginId: room.pluginId });
      outcome = res.outcome;
      if (res.outcome === "rolled-back") {
        error = res.detail ?? "Update rolled back";
      }
    } catch (err) {
      const msg = redactSensitiveText(
        String(err instanceof Error ? err.message : err),
      ).slice(0, 200);
      error = msg;
      outcome = "error";
      waitingApproval = /approv|confirm|permission|prompt|desktop/i.test(msg);
    } finally {
      applying = false;
    }
    const refreshed = await checkNow();
    state = {
      ...refreshed,
      applying: false,
      waitingApproval,
      lastError: error ?? refreshed.lastError,
    };
    publish();
    return {
      ok: outcome === "updated" || outcome === "current",
      outcome,
      waitingApproval,
      error,
      status: state,
    };
  };

  const dismiss = (version?: string): SelfUpdateStatus => {
    state = {
      ...state,
      dismissedVersion: version ?? state.toVersion,
    };
    publish();
    return state;
  };

  const start = () => {
    initTimer = setTimeout(() => {
      initTimer = null;
      if (!disposed) void checkNow();
    }, INITIAL_DELAY_MS);
  };

  const dispose = () => {
    disposed = true;
    if (initTimer !== null) {
      clearTimeout(initTimer);
      initTimer = null;
    }
  };

  return {
    getStatus: () => state,
    checkNow,
    maybeCheck,
    applySelfUpdate,
    dismiss,
    start,
    dispose,
  };
}
