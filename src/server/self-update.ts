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
/** Cloudroom drops an approval request that nobody answered after 10 minutes. */
const APPROVAL_WAIT_MS = 10 * 60 * 1000;

/** What it means that the update call did not come back with a result. */
function failedOutcome(err: unknown, message: string) {
  const { name, code, body } = Object(err) as {
    name?: unknown;
    code?: unknown;
    body?: { requestId?: unknown } | null;
  };
  // The SDK gives up after 75 seconds, while Cloudroom goes on with the update.
  if (name === "RoomRequestTimeoutError") return "no-answer";
  // In the desktop app an update needs a click: Cloudroom refuses the call at once and asks the owner.
  if (/person must approve/i.test(message) || (code === "human_click_required" && body?.requestId)) {
    return "waiting-approval";
  }
  // The same code without a request: five others wait already, so Cloudroom did not take this one.
  if (/too many requests are already waiting/i.test(message)) return "too-many-requests";
  return "error";
}

export function createSelfUpdater(room: RoomPluginApi) {
  let disposed = false;
  let applying = false;
  let lastCheckMs = 0;
  let initTimer: ReturnType<typeof setTimeout> | null = null;
  let approvalTimer: ReturnType<typeof setTimeout> | null = null;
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
    try {
      if (typeof room.sdk?.plugins?.checkUpdates !== "function") {
        return state;
      }
      const entries = await room.sdk.plugins.checkUpdates({
        pluginId: room.pluginId,
      });
      const own = (entries ?? []).find((e) => e.id === room.pluginId);
      const candidate = own?.outcome === "update-available" ? own.candidate : undefined;
      const nextVer = candidate?.version ?? null;
      state = {
        checkedAt: Date.now(),
        hasUpdate: Boolean(candidate),
        fromVersion: own?.installed?.version ?? null,
        toVersion: nextVer,
        display: candidate?.display ?? nextVer,
        applying,
        waitingApproval: state.waitingApproval,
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

  const stopWaiting = () => {
    if (approvalTimer !== null) clearTimeout(approvalTimer);
    approvalTimer = null;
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
    stopWaiting();
    state = { ...state, applying: true, waitingApproval: false, lastError: null };
    publish();
    let outcome: string;
    let waitingApproval = false;
    let error: string | null = null;
    try {
      const res = await room.sdk.plugins.applyUpdate({ pluginId: room.pluginId });
      outcome = res.outcome;
      if (res.outcome === "updated") {
        // Cloudroom has already replaced this instance: any use of `room` from here on would throw.
        state = {
          ...state,
          hasUpdate: false,
          fromVersion: res.to?.version ?? state.toVersion,
          toVersion: null,
          display: null,
          applying: false,
        };
        return { ok: true, outcome, waitingApproval, error, status: state };
      }
      if (res.outcome === "current") {
        state = { ...state, hasUpdate: false, toVersion: null, display: null };
      } else {
        error = redactSensitiveText(res.detail ?? "Update rolled back").slice(0, 200);
      }
    } catch (err) {
      const msg = redactSensitiveText(
        String(err instanceof Error ? err.message : err),
      ).slice(0, 200);
      outcome = failedOutcome(err, msg);
      waitingApproval = outcome === "waiting-approval";
      error = waitingApproval ? null : msg;
    } finally {
      applying = false;
    }
    state = { ...state, applying: false, waitingApproval, lastError: error };
    if (!disposed) {
      if (error) room.log.warn(`Self-update ${outcome}: ${error}`);
      if (waitingApproval) {
        approvalTimer = setTimeout(() => {
          state = { ...state, waitingApproval: false };
          publish();
        }, APPROVAL_WAIT_MS);
      }
    }
    publish();
    return {
      ok: outcome === "current",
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
    stopWaiting();
    if (initTimer !== null) {
      clearTimeout(initTimer);
      initTimer = null;
    }
  };

  return {
    getStatus: () => state,
    maybeCheck,
    applySelfUpdate,
    dismiss,
    start,
    dispose,
  };
}
