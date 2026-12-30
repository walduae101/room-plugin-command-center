import { useEffect, useRef, useState } from "react";
import { UrlLink, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { safetyPointTime, type BoardSnapshot, type PublishedSiteInfo } from "../shared/ui-model";
import { FIELD_LIMITS } from "../shared/field-limits";
import { LimitNote } from "./LimitNote";
import { applySnapshot } from "./store";
import { arabic } from "../shared/arabic";

function whoCanOpen(site: PublishedSiteInfo, ar: boolean): string {
  if (site.problem === "unconfirmed") {
    return ar ? arabic`لم يؤكد Cloudroom من يستطيع فتح هذه الصفحة.` : "Cloudroom has not confirmed who can open this page.";
  }
  if (site.problem === "not_private") {
    return ar
      ? arabic`كل من لديه الرابط يستطيع فتح هذه الصفحة، مع أنك اخترتها خاصة.`
      : "Anyone with the link can open this page, although you chose private.";
  }
  if (site.isPublic) return ar ? arabic`عامة: يفتحها كل من لديه الرابط` : "Public: anyone with the link can open it";
  return ar ? arabic`خاصة: لا يفتحها أحد سواك` : "Private: only you can open it";
}

/** In the settings: the board as a page on the web, who can open it, and the way back. */
export function BoardPage({
  site,
  locale,
}: {
  site: PublishedSiteInfo | null;
  locale: "ar" | "en";
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const [hosting, setHosting] = useState<{ enabled: boolean } | null>(null);
  const [notChecked, setNotChecked] = useState("");
  const [busy, setBusy] = useState<"enable" | "publish" | "private" | "delete" | null>(null);
  const [askingDelete, setAskingDelete] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  // Only what he has changed himself; everything else follows the published page.
  const [typedName, setTypedName] = useState<string | null>(null);
  const [tickedPublic, setTickedPublic] = useState<boolean | null>(null);
  const name = typedName ?? site?.slug ?? "executive-center-hq";
  const isPublic = tickedPublic ?? (site?.isPublic === true && site.problem !== "not_private");

  useEffect(() => {
    rpc.call("getSitesHostingStatus", null).then(setHosting, () => setHosting({ enabled: false }));
    rpc.call("checkBoardSite", null).then(
      (res) => {
        applySnapshot(res.snapshot);
        setNotChecked(res.ok ? "" : res.message);
      },
      () => setNotChecked(ar ? arabic`لم نتمكن من التحقق من حالة الصفحة الآن.` : "The page's state could not be checked right now."),
    );
    // Once each time it opens; `rpc` is new on every render.
  }, []);

  const begin = (what: "enable" | "publish" | "private" | "delete") => {
    // The pressed button is switched off or disappears. Without this the keyboard focus would be lost with it.
    section.current?.focus();
    setBusy(what);
  };

  const run = async (
    what: "publish" | "private" | "delete",
    call: () => Promise<{ ok: boolean; message: string; snapshot: BoardSnapshot }>,
  ) => {
    begin(what);
    try {
      const res = await call();
      applySnapshot(res.snapshot);
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
      return res.ok;
    } catch {
      // Cloudroom gives up on a slow request while the work goes on, so this must not sound like a failure.
      toast.error(
        ar
          ? arabic`لم يصل رد. عُد إلى هنا بعد قليل لترى حالة الصفحة.`
          : "No answer came. Come back here in a moment to see the state of the page.",
      );
      return false;
    } finally {
      setBusy(null);
      setAskingDelete(false);
    }
  };

  const publish = async () => {
    const done = await run("publish", async () => {
      const res = await rpc.call("publishBoardSite", { slug: name, isPublic });
      const published = isPublic
        ? ar
          ? arabic`نُشرت الصفحة، ويفتحها كل من لديه الرابط.`
          : "The page is published. Anyone with the link can open it."
        : ar
          ? arabic`نُشرت الصفحة، ولا يفتحها أحد سواك.`
          : "The page is published. Only you can open it.";
      return { ...res, message: res.ok ? published : (res.error ?? (ar ? arabic`لم تُنشر الصفحة.` : "The page was not published.")) };
    });
    if (!done) return;
    setTypedName(null);
    setTickedPublic(null);
  };

  const enable = async () => {
    begin("enable");
    try {
      const res = await rpc.call("enableSitesPlugin", null);
      setHosting(res);
      if (res.enabled) toast.success(ar ? arabic`فُعّلت إضافة Sites & files.` : "Sites & files is active.");
      else toast.error(ar ? arabic`لم تُفعّل إضافة Sites & files.` : "Sites & files is still off.");
    } catch {
      toast.error(ar ? arabic`تعذّر تفعيل Sites & files.` : "Could not activate Sites & files.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div ref={section} tabIndex={-1} className="cc-board-page">
      {site ? (
        <div className="cc-setting">
          <p className={site.problem ? "cc-setting-failed" : "cc-settings-now"} role="status">
            {whoCanOpen(site, ar)}
          </p>
          <UrlLink href={site.url} className="cc-answer-btn cc-link-btn">
            <bdi dir="ltr">{site.url}</bdi>
          </UrlLink>
          <p className="cc-owner-card-note">
            {ar ? arabic`آخر تحديث` : "Last update"}: {safetyPointTime(site.publishedAt, ar)}
          </p>
          {notChecked ? <p className="cc-owner-card-note">{notChecked}</p> : null}
          {askingDelete ? (
            <p className="cc-owner-card-note">{ar ? arabic`تُحذف الصفحة نهائيًا، ولن يعمل رابطها بعد ذلك.` : "The page is deleted for good, and its link stops working."}</p>
          ) : null}
          <div className="cc-answers cc-answers-even">
            {askingDelete ? (
              <>
                <button
                  type="button"
                  className="cc-answer-btn cc-answer-danger"
                  disabled={busy !== null}
                  onClick={() => void run("delete", () => rpc.call("deleteBoardSite", null))}
                >
                  {busy === "delete" ? (ar ? arabic`جارٍ الحذف...` : "Deleting...") : ar ? arabic`تأكيد الحذف` : "Confirm deletion"}
                </button>
                <button type="button" className="cc-answer-btn" autoFocus disabled={busy !== null} onClick={() => setAskingDelete(false)}>
                  {ar ? arabic`إلغاء` : "Cancel"}
                </button>
              </>
            ) : (
              <>
                {site.isPublic || site.problem ? (
                  <button
                    type="button"
                    className="cc-answer-btn"
                    disabled={busy !== null}
                    onClick={() => void run("private", () => rpc.call("makeBoardSitePrivate", null))}
                  >
                    {busy === "private" ? (ar ? arabic`جارٍ الإغلاق...` : "Closing...") : ar ? arabic`جعلها خاصة` : "Make private"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cc-answer-btn cc-answer-danger"
                  disabled={busy !== null}
                  onClick={() => setAskingDelete(true)}
                >
                  {ar ? arabic`حذف الصفحة` : "Delete page"}
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {!hosting ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`جارٍ التحقق من الاستضافة...` : "Checking the hosting..."}
        </p>
      ) : !hosting.enabled ? (
        <>
          <p className="cc-owner-card-note">
            {ar
              ? arabic`لنشر اللوحة كصفحة، فعّل إضافة Sites & files أولًا.`
              : "To publish the board as a page, activate the Sites & files plugin first."}
          </p>
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy !== null} onClick={() => void enable()}>
            {ar ? arabic`تفعيل Sites & files` : "Activate Sites & files"}
          </button>
        </>
      ) : (
        <>
          <div className="cc-setting">
            <label htmlFor="cc-board-page-name" className="cc-answer-title">
              {ar ? arabic`الاسم قبل ` : "Name before "}
              <bdi dir="ltr">.cloudroom.page</bdi>
            </label>
            <input
              id="cc-board-page-name"
              type="text"
              className="cc-field"
              dir="ltr"
              maxLength={FIELD_LIMITS.siteName}
              value={name}
              onChange={(e) => setTypedName(e.target.value)}
            />
            <LimitNote value={name} max={FIELD_LIMITS.siteName} ar={ar} />
            {site && name !== site.slug ? (
              <p className="cc-owner-card-note">{ar ? arabic`تنتقل الصفحة إلى العنوان الجديد.` : "The page moves to the new address."}</p>
            ) : null}
          </div>
          <div className="cc-setting">
            <label className="cc-setting-row">
              <input
                type="checkbox"
                checked={isPublic}
                aria-describedby="cc-board-page-readers"
                onChange={(e) => setTickedPublic(e.target.checked)}
              />
              <span>{ar ? arabic`يفتحها كل من لديه الرابط` : "Anyone with the link can open it"}</span>
            </label>
            <p id="cc-board-page-readers" className="cc-owner-card-note">
              {isPublic
                ? ar
                  ? arabic`كل من لديه الرابط يقرأ أسماء مشاريعك وأهدافها ووكلاءك والأسئلة المفتوحة.`
                  : "Anyone with the link reads the names and goals of your projects, your agents and the open questions."
                : ar
                  ? arabic`تعرض الصفحة أسماء مشاريعك وأهدافها ووكلاءك والأسئلة المفتوحة.`
                  : "The page shows the names and goals of your projects, your agents and the open questions."}
              {site ? "" : ar ? arabic` تستهلك الاستضافة من رصيد Cloud Credits لديك.` : " Hosting uses your Cloud Credits."}
            </p>
          </div>
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy !== null} onClick={() => void publish()}>
            {busy === "publish"
              ? ar
                ? arabic`جارٍ النشر...`
                : "Publishing..."
              : site
                ? ar
                  ? arabic`تحديث الصفحة`
                  : "Update page"
                : ar
                  ? arabic`نشر الصفحة`
                  : "Publish page"}
          </button>
        </>
      )}
    </div>
  );
}
