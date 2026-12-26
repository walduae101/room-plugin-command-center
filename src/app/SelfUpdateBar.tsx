import { useEffect, useState } from "react";
import { useRealtime, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../server";
import { useBoardUi } from "./store";

export const UPDATE_BAR_OWNER_KEY = "__ccCpUpdateBarOwner";

export type SelfUpdateBarState = {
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

export function SelfUpdateBar({
  previewStatus,
}: {
  previewStatus?: SelfUpdateBarState;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { locale } = useBoardUi();
  const ar = locale === "ar";
  const [status, setStatus] = useState<SelfUpdateBarState | null>(
    previewStatus ?? null,
  );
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
    if (previewStatus) return;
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
  }, [rpc, previewStatus]);

  useRealtime("self-update-ready", (payload) => {
    if (previewStatus) return;
    if (payload && typeof payload === "object" && "hasUpdate" in payload) {
      setStatus(payload as SelfUpdateBarState);
    }
  });

  if (
    suppressedByCompanion ||
    !status ||
    !status.hasUpdate ||
    (status.dismissedVersion && status.dismissedVersion === status.toVersion)
  ) {
    return null;
  }

  const versionLabel = status.toVersion
    ? status.toVersion.startsWith("v")
      ? status.toVersion
      : `v${status.toVersion.slice(0, 12)}`
    : "";
  const applying = busy || status.applying;

  const handleApply = async () => {
    if (applying) return;
    setBusy(true);
    try {
      const res = await rpc.call("applySelfUpdate", null);
      setStatus(res.status);
      if (res.waitingApproval) {
        toast.info(
          ar
            ? "بانتظار موافقة التحديث في نافذة Cloudroom Desktop"
            : "Waiting for approval in Cloudroom Desktop",
        );
      } else if (res.ok) {
        toast.success(
          ar
            ? "تم تحديث Command Center دون فقدان أي بيانات"
            : "Command Center updated cleanly",
        );
      } else {
        toast.error(res.error ?? (ar ? "تعذّر التحديث" : "Update failed"));
      }
    } catch {
      toast.error(ar ? "تعذّر تطبيق التحديث" : "Could not apply update");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="cc-update-bar-host"
      role="region"
      aria-label={ar ? "إشعار تحديث Command Center" : "Command Center update notification"}
      dir={ar ? "rtl" : "ltr"}
    >
      <div className="cc-update-pill">
        <span className="cc-update-dot" aria-hidden="true" />
        <span className="cc-update-text">
          <span className="cc-update-title">
            {ar ? "يتوفر تحديث" : "Update ready"}
          </span>
          <span aria-hidden="true" className="cc-update-sep">·</span>
          <span className="cc-update-sub cc-ltr-num">
            Command Center {versionLabel}
          </span>
          <span aria-hidden="true" className="cc-update-sep">·</span>
          <span className="cc-update-note">
            {status.waitingApproval
              ? ar
                ? "بانتظار التأكيد في Cloudroom."
                : "Waiting for approval in Cloudroom."
              : ar
                ? "تستمر الوكلاء الجارية تلقائياً."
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
              ? "جاري التحديث..."
              : "Updating..."
            : ar
              ? "تحديث الآن"
              : "Update now"}
        </button>
        <button
          type="button"
          className="cc-update-dismiss"
          aria-label={ar ? "إخفاء شريط التحديث" : "Dismiss update banner"}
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
