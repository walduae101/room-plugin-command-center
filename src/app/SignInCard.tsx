import { useEffect, useState, type ReactNode } from "react";
import { UrlLink, useRoomNavigate, type useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { isolated } from "../shared/isolated";
import type { OwnerQueueItem } from "../shared/owner-queue";
import { whatWaitsForSignIn } from "../shared/sign-in";
import type { BoardSnapshot } from "../shared/ui-model";
import { NOT_SAVED, ownerErrorText } from "./owner-errors";
import { applySnapshot } from "./store";
import { arabic } from "../shared/arabic";

/** Where he signs in inside Cloudroom. */
const SETTINGS = { provider: "/settings/providers", service: "/settings/connectors" } as const;

type Way = { label: string; onClick: () => void };

/** He is signed out somewhere. The card leads to the sign-in, and it goes by itself once he has done it. */
export function SignInCard({
  about: { signIn, taskId },
  snapshot,
  ar,
  busy,
  rpc,
  run,
  onOpenTask,
  others,
}: {
  about: OwnerQueueItem & { kind: "sign_in" };
  snapshot: BoardSnapshot;
  ar: boolean;
  busy: boolean;
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  run: (work: () => Promise<boolean>) => Promise<boolean>;
  onOpenTask: (taskId: string) => boolean;
  /** What else he can do, before and after the ways that every card has. */
  others: (first: Way | null, last: Way | null) => ReactNode;
}) {
  const navigate = useRoomNavigate();
  const [staysClosed, setStaysClosed] = useState(false);
  const inSettings = signIn.kind === "provider" || staysClosed;

  /** The watchdog looks as well, some minutes later. So he hears nothing when this look does not work. */
  const look = () => rpc.call("checkSignIns", null).then(({ snapshot: board }) => applySnapshot(board, { source: "rpc" }), () => undefined);
  useEffect(() => {
    // He comes back from the sign-in.
    const onBack = () => void look();
    onBack();
    window.addEventListener("focus", onBack);
    return () => window.removeEventListener("focus", onBack);
  }, []);

  const openPage = () =>
    void run(async () => {
      const res = await rpc.call("connectMcpConnector", { slugOrName: signIn.ref }).catch(() => null);
      if (res?.authUrl && navigate.openUrl(res.authUrl)) return true;
      // He may be signed in by now. If the card stays, it leads to the settings.
      await look();
      setStaysClosed(true);
      return false;
    });
  const goOnWithout = () =>
    void run(async () => {
      try {
        applySnapshot((await rpc.call("goOnWithoutSignIn", { id: signIn.id })).snapshot, { source: "rpc" });
        return true;
      } catch (err) {
        toast.error(ownerErrorText(err, NOT_SAVED, ar));
        return false;
      }
    });

  const label = ar ? arabic`سجّل الدخول` : "Sign in";
  const name = isolated(signIn.name);

  return (
    <>
      <p className="cc-owner-card-note">{whatWaitsForSignIn(signIn, snapshot.tasks, ar)}</p>
      {staysClosed ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`لم تُفتح صفحة الدخول من هنا. تصل إليها من إعدادات Cloudroom.` : "The sign-in page did not open from here. You get to it from the settings of Cloudroom."}
        </p>
      ) : null}
      <div className="cc-answers cc-answers-acts">
        {inSettings ? (
          <UrlLink href={SETTINGS[signIn.kind]} className="cc-answer-btn cc-answer-main cc-link-btn">
            <span className="cc-answer-text">
              <span className="cc-answer-title">{label}</span>{" "}
              <span className="cc-answer-note">{ar ? arabic`اختر ${name} في الصفحة التي تُفتح` : `Choose ${name} on the page that opens`}</span>
            </span>
          </UrlLink>
        ) : (
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy} onClick={openPage}>
            {label}
          </button>
        )}
      </div>
      {others(
        signIn.kind === "service" ? { label: ar ? arabic`أكملوا العمل من دون ${name}` : `Go on without ${name}`, onClick: goOnWithout } : null,
        taskId ? { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(taskId) } : null,
      )}
    </>
  );
}
