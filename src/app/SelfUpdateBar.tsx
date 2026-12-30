import { useEffect, useState } from "react";
import { useRealtime, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { useBoardUi } from "./store";
import { arabic } from "../shared/arabic";

export const UPDATE_BAR_OWNER_KEY = "__ccCpUpdateBarOwner";

type SelfUpdateBarState = {
  checkedAt: number | null;
  hasUpdate: boolean;
  fromVersion: string | null;
  toVersion: string | null;
  display: string | null;
  applying: boolean;
  waitingApproval: boolean;
  dismissedVersion: string | null;
  lastError: string | null;
};

/**
 * The version the owner asked for, and its release name. After his click in Cloudroom the new version
 * loads a new bar, so the note must outlive this one. A browser may block its storage: then only the
 * confirmation of the update is missing.
 */
const AWAITED_KEY = "cc_update_awaited";
type AwaitedUpdate = [version: string | null, release: string];

function readAwaited(): AwaitedUpdate | null {
  try {
    return JSON.parse(sessionStorage.getItem(AWAITED_KEY) ?? "null") as AwaitedUpdate | null;
  } catch {
    return null;
  }
}

function writeAwaited(note: AwaitedUpdate | null): void {
  try {
    if (note) sessionStorage.setItem(AWAITED_KEY, JSON.stringify(note));
    else sessionStorage.removeItem(AWAITED_KEY);
  } catch {
    // Blocked storage, see above.
  }
}

/** The release number. After an installation from Git `toVersion` is a commit id. */
function releaseName(status: SelfUpdateBarState): string {
  const release = /\d+\.\d+\.\d+[\w.+-]*/.exec(`${status.toVersion ?? ""} ${status.display ?? ""}`);
  return release ? `v${release[0]}` : "";
}

function announceUpdated(release: string, ar: boolean): void {
  toast.success(
    ar ? arabic`تم التحديث إلى ${release || arabic`الإصدار الجديد`}.` : `Updated to ${release || "the new version"}.`,
  );
}

export function SelfUpdateBar() {
  const rpc = useRpc<typeof rpcContract>();
  const { locale } = useBoardUi();
  const ar = locale === "ar";
  const [status, setStatus] = useState<SelfUpdateBarState | null>(null);
  const [busy, setBusy] = useState(false);
  const [suppressedByCompanion, setSuppressedByCompanion] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return (window as unknown as Record<string, unknown>)[UPDATE_BAR_OWNER_KEY] === "chat-personas";
  });

  useEffect(() => {
    const syncOwner = () => {
      const owner = (window as unknown as Record<string, unknown>)[UPDATE_BAR_OWNER_KEY];
      setSuppressedByCompanion(owner === "chat-personas");
    };
    syncOwner();
    const id = window.setInterval(syncOwner, 2000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    rpc
      .call("getSelfUpdateStatus", null)
      .then((res) => {
        if (!cancelled) setStatus(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rpc]);

  useRealtime("self-update-ready", (payload) => {
    if (payload && typeof payload === "object" && "hasUpdate" in payload) {
      setStatus(payload as SelfUpdateBarState);
    }
  });

  useEffect(() => {
    const awaited = readAwaited();
    if (!awaited || !status?.fromVersion || status.fromVersion !== awaited[0]) return;
    writeAwaited(null);
    announceUpdated(awaited[1], ar);
  }, [status, ar]);

  if (
    suppressedByCompanion ||
    !status ||
    !status.hasUpdate ||
    (status.dismissedVersion && status.dismissedVersion === status.toVersion)
  ) {
    return null;
  }

  const versionLabel = releaseName(status);
  const applying = busy || status.applying;

  const handleApply = async () => {
    if (applying) return;
    setBusy(true);
    writeAwaited([status.toVersion, versionLabel]);
    try {
      const res = await rpc.call("applySelfUpdate", null);
      const stillOpen = res.waitingApproval || res.outcome === "busy" || res.outcome === "no-answer";
      if (!stillOpen) writeAwaited(null);
      setStatus(res.status);
      // For the owner this is the same as an answer that got lost: the update may still go through.
      if (res.outcome === "no-answer") throw new Error(res.outcome);
      if (res.waitingApproval) {
        toast.info(
          ar ? arabic`وافق على التحديث في نافذة Cloudroom.` : "Approve the update in the Cloudroom window.",
        );
      } else if (stillOpen) {
        toast.info(ar ? arabic`التحديث جارٍ بالفعل.` : "The update is already running.");
      } else if (res.outcome === "updated") {
        announceUpdated(versionLabel, ar);
      } else if (res.outcome === "current") {
        toast.info(ar ? arabic`لديك أحدث إصدار.` : "You already have the latest version.");
      } else if (res.outcome === "rolled-back") {
        toast.error(
          ar
            ? arabic`لم يعمل الإصدار الجديد، فأعاد Cloudroom الإصدار السابق.`
            : "The new version did not start, so Cloudroom went back to the previous one.",
        );
      } else if (res.outcome === "too-many-requests") {
        toast.error(
          ar
            ? arabic`تنتظرك طلبات كثيرة في نافذة Cloudroom. أجب عنها ثم حاول مرة أخرى.`
            : "Too many requests are waiting for you in the Cloudroom window. Answer them, then try again.",
        );
      } else {
        toast.error(
          ar
            ? arabic`لم يكتمل التحديث. حاول مرة أخرى لاحقاً.`
            : "The update did not finish. Try again later.",
        );
      }
    } catch {
      toast.error(
        ar
          ? arabic`لم يصل رد من Cloudroom. إذا اكتمل التحديث فسيختفي هذا الشريط.`
          : "Cloudroom did not answer. This bar goes away if the update went through.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="cc-update-bar-host"
      role="region"
      aria-label={ar ? arabic`إشعار تحديث Executive Center` : "Executive Center update notification"}
      dir={ar ? "rtl" : "ltr"}
    >
      <div className="cc-update-pill">
        <span className="cc-update-dot" aria-hidden="true" />
        <span className="cc-update-text">
          <span className="cc-update-title">
            {ar ? arabic`يتوفر تحديث` : "Update ready"}
          </span>
          <span className="cc-update-sub cc-ltr-num">
            Executive Center {versionLabel}
          </span>
          <span className="cc-update-note">
            {status.waitingApproval
              ? ar
                ? arabic`وافق على الطلب في نافذة Cloudroom.`
                : "Approve the request in the Cloudroom window."
              : applying
                ? ar
                  ? arabic`قد يطلب Cloudroom موافقتك.`
                  : "Cloudroom may ask you to approve."
                : ar
                  ? arabic`تستمر الوكلاء الجارية تلقائياً.`
                  : "Running agents resume automatically."}
          </span>
        </span>
        <button
          type="button"
          className="cc-update-cta"
          disabled={applying}
          onClick={() => void handleApply()}
        >
          {applying
            ? ar
              ? arabic`جاري التحديث...`
              : "Updating..."
            : ar
              ? arabic`تحديث الآن`
              : "Update now"}
        </button>
        <button
          type="button"
          className="cc-update-dismiss"
          aria-label={ar ? arabic`إخفاء شريط التحديث` : "Dismiss update banner"}
          onClick={() =>
            void rpc
              .call("dismissSelfUpdate", { version: status.toVersion ?? undefined })
              .then((res) => setStatus(res))
              .catch(() =>
                setStatus((prev) =>
                  prev ? { ...prev, dismissedVersion: prev.toVersion } : null,
                ),
              )
          }
        >
          ×
        </button>
      </div>
    </div>
  );
}
