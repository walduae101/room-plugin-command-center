import { useEffect, useRef, useState } from "react";
import type { OwnerQueue, OwnerQueueItem } from "../shared/owner-queue";
import { resolveTextDir, type BoardLocale, type BoardSnapshot } from "../shared/ui-model";
import { addAwarenessBar, dismissAwarenessBanner, pressNotice, useAwareness, type AwarenessNotificationItem } from "./notifications-store";
import { nameOf } from "./OwnerCards";
import { isolated, Onward, shortened } from "./ui";
import { arabic } from "../shared/arabic";

export const NOTICE_TIME_MS = 12_000;
/** A notice is a moment ahead of the board that brings its card. */
export const BOARD_FOLLOWS_MS = 1_500;

/** News that asks him nothing, such as a used-up budget or a finished milestone, never has a card. */
export const mayHaveCard = ({ key }: AwarenessNotificationItem) => key !== null;

/** The matter that a notice is about, while it waits for him. */
export const matterOf = ({ key }: AwarenessNotificationItem, { waiting }: OwnerQueue): OwnerQueueItem | undefined =>
  waiting.find((item) => item.key === key);

/** What a notice says: what stands on the card of its matter, or the news itself. */
export function noticeWords(
  notice: AwarenessNotificationItem,
  matter: OwnerQueueItem | undefined,
  snapshot: BoardSnapshot,
  ar: boolean,
): { title: string; note: string } {
  const project = notice.projectId ? isolated(notice.projectName) : "";
  if (!matter) return { title: notice.title, note: [project, notice.reason].filter(Boolean).join(": ") };
  return {
    title: shortened(nameOf(matter, snapshot, ar), 120),
    note: ar ? arabic`ينتظرك${project ? arabic` في ${project}` : ""}` : `Waits for you${project ? ` in ${project}` : ""}`,
  };
}

/**
 * The news of the moment, on top of the page below the header. It takes no room, so nothing moves under the owner's
 * finger, and it leaves by itself: what waits for him has its card. The first page shows that card, so there it says
 * only what has none.
 */
export function AwarenessTopBanner({
  snapshot,
  queue,
  atHome,
  locale,
}: {
  snapshot: BoardSnapshot;
  queue: OwnerQueue;
  atHome: boolean;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const { bannerItem: notice } = useAwareness();
  const [held, setHeld] = useState(false);
  /** The notice for whose card the board has had its time. */
  const [waitedFor, setWaitedFor] = useState<string | null>(null);
  const id = notice?.id;
  const matter = notice ? matterOf(notice, queue) : undefined;
  const isWaiting = matter !== undefined;
  /** The notice whose matter was seen waiting. */
  const seen = useRef<string | null>(null);
  const isOnPage = atHome && isWaiting;
  const isShown = notice !== null && !isOnPage && (isWaiting || !mayHaveCard(notice) || waitedFor === id);

  useEffect(addAwarenessBar, []);
  useEffect(() => {
    setHeld(false);
    if (!id) return;
    const timer = setTimeout(() => setWaitedFor(id), BOARD_FOLLOWS_MS);
    return () => clearTimeout(timer);
  }, [id]);
  useEffect(() => {
    // Also when it does not wait for him any more: he may have decided it, or taken back what brought it to him.
    if (isOnPage || (!isWaiting && id && seen.current === id)) dismissAwarenessBanner();
    if (isWaiting && id) seen.current = id;
  }, [isOnPage, isWaiting, id]);
  useEffect(() => {
    if (!isShown || held) return;
    const timer = setTimeout(dismissAwarenessBanner, NOTICE_TIME_MS);
    return () => clearTimeout(timer);
  }, [isShown, id, held]);

  const { title, note } = isShown ? noticeWords(notice, matter, snapshot, ar) : { title: "", note: "" };
  return (
    <div className="cc-awareness-place" role="status" aria-live="polite">
      {isShown ? (
        <div
          key={id}
          className="cc-awareness-banner"
          onPointerEnter={() => setHeld(true)}
          onPointerLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
        >
          <button type="button" className="cc-awareness-open" onClick={() => pressNotice(notice)}>
            <span className="cc-awareness-copy">
              <span className="cc-sr-only">{ar ? arabic`افتح: ` : "Open: "}</span>
              <strong className="cc-awareness-title" dir={resolveTextDir(title, locale)}>
                {title}
              </strong>
              {note ? <span className="cc-awareness-reason">{note}</span> : null}
            </span>
            <Onward />
          </button>
          <button type="button" className="cc-round-btn" aria-label={ar ? arabic`أغلق هذا الإشعار` : "Close this notice"} onClick={dismissAwarenessBanner}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      ) : null}
    </div>
  );
}
