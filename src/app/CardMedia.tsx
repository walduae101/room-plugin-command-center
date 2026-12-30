import { useState, type ReactNode } from "react";
import type { DesignOption } from "../shared/ui-model";
import { resolveDesignPreview } from "./design-preview";
import { arabic } from "../shared/arabic";

type MediaKind = "image" | "video";

export type MediaFailure = "not_found" | "forbidden" | "unsupported" | "network" | "unknown";

/** Asks this plugin's own file address why it did not deliver a picture or video. */
export async function mediaFailure(src: string): Promise<MediaFailure> {
  try {
    // Not HEAD: Cloudroom answers 404 to a method the route is not registered for. One byte is
    // enough for the reason; a video would otherwise be sent a second time.
    const res = await fetch(src, { headers: { Range: "bytes=0-0" } });
    // An answer that nobody reads keeps its connection busy.
    void res.arrayBuffer().catch(() => undefined);
    if (res.ok) return "unknown";
    if (res.status === 404) return "not_found";
    if (res.status === 403) return "forbidden";
    return res.status < 500 ? "unsupported" : "network";
  } catch {
    return "network";
  }
}

function failureText(reason: MediaFailure, kind: MediaKind, ar: boolean): string {
  if (reason === "not_found") {
    return ar ? arabic`لم نجد هذا الملف. ربما نُقل أو حُذف.` : "This file was not found. It may have been moved or deleted.";
  }
  if (reason === "forbidden") {
    return ar
      ? arabic`هذا الملف خارج مجلدات مشاريعك، لذلك لا يُعرض هنا.`
      : "This file is outside your project folders, so it is not shown here.";
  }
  if (reason === "unsupported") {
    if (kind === "video") {
      return ar
        ? arabic`لا يمكن عرض هذا النوع أو الحجم من الفيديو.`
        : "This type or size of video cannot be shown.";
    }
    return ar
      ? arabic`لا يمكن عرض هذا النوع أو الحجم من الصور.`
      : "This type or size of picture cannot be shown.";
  }
  if (reason === "network") return ar ? arabic`تعذّر الوصول إلى الملف الآن.` : "The file could not be reached just now.";
  return ar ? arabic`لم يُعرف السبب.` : "The reason is not known.";
}

/** A pressed button that leaves with its press would take the keyboard along. It goes to what the button stands in. */
const leave = (button: HTMLElement) => button.parentElement?.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });

/** Stands where a picture or video did not load: what is missing, why, and a way to try again. */
export function MediaFallback({
  kind,
  reason,
  className,
  locale,
  onRetry,
}: {
  kind: MediaKind;
  reason: MediaFailure;
  className: string;
  locale: "ar" | "en";
  onRetry: () => void;
}) {
  const ar = locale === "ar";
  return (
    <div className={className} role="status">
      <span className="cc-ev-fallback-title">
        {kind === "video"
          ? ar
            ? arabic`تعذّرت معاينة الفيديو`
            : "Video unavailable"
          : ar
            ? arabic`تعذّر عرض الصورة`
            : "Image unavailable"}
      </span>
      <span className="cc-ev-fallback-reason">{failureText(reason, kind, ar)}</span>
      <button
        type="button"
        className="cc-btn cc-genui-touch-btn"
        onClick={(e) => {
          leave(e.currentTarget);
          onRetry();
        }}
      >
        {ar ? arabic`إعادة المحاولة` : "Retry"}
      </button>
    </div>
  );
}

/**
 * Stands where a picture or video from another website would be. Loading it tells that website that
 * the owner opened the card, so nothing is requested before he asks for it.
 */
export function OutsideMedia({
  kind,
  host,
  className,
  locale,
  onLoad,
}: {
  kind: MediaKind;
  host: string;
  className: string;
  locale: "ar" | "en";
  onLoad: () => void;
}) {
  const ar = locale === "ar";
  return (
    <div className={className}>
      <span className="cc-ev-fallback-title">
        {kind === "video"
          ? ar
            ? arabic`فيديو من موقع آخر`
            : "Video from another website"
          : ar
            ? arabic`صورة من موقع آخر`
            : "Picture from another website"}
      </span>
      <button
        type="button"
        className="cc-btn cc-genui-touch-btn cc-needs-choice"
        onClick={(e) => {
          leave(e.currentTarget);
          onLoad();
        }}
      >
        <span>
          {ar ? arabic`عرض من ` : "Show from "}
          <bdi dir="ltr">{host}</bdi>
        </span>
      </button>
    </div>
  );
}

/**
 * A picture of a card. `outsideHost` is set when it comes from another website. `children` belong
 * to the picture (badge, zoom) and are shown only together with it. Give it `src` as its key: a
 * click that names one website must not load the picture of the next one.
 */
export function CardPicture({
  src,
  outsideHost,
  label,
  className,
  locale,
  children,
}: {
  src: string;
  outsideHost?: string;
  label: string;
  className: string;
  locale: "ar" | "en";
  children?: ReactNode;
}) {
  const [asked, setAsked] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<MediaFailure | null>(null);
  if (outsideHost && !asked) {
    return (
      <OutsideMedia
        kind="image"
        host={outsideHost}
        className="cc-ev-media-fallback"
        locale={locale}
        onLoad={() => setAsked(true)}
      />
    );
  }
  if (failure) {
    return (
      <MediaFallback
        kind="image"
        reason={failure}
        className="cc-ev-media-fallback"
        locale={locale}
        onRetry={() => {
          setFailure(null);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  const ownFile = src.startsWith("/");
  const shown = ownFile && attempt > 0 ? `${src}&r=${attempt}` : src;
  return (
    <>
      <img
        key={attempt}
        src={shown}
        alt={label}
        className={className}
        onError={() => {
          setFailure("unknown");
          if (ownFile) {
            void mediaFailure(shown).then((reason) => setFailure((now) => now && reason));
          }
        }}
      />
      {children}
    </>
  );
}

/** The picture of a design option: the agent's own file or drawing, or else our sketch of its layout. */
export function DesignPicture({
  option,
  locale,
  onZoom,
}: {
  option: DesignOption;
  locale: "ar" | "en";
  onZoom?: (src: string, badge: string) => void;
}) {
  const ar = locale === "ar";
  const preview = resolveDesignPreview(option, ar);
  return (
    <div className="cc-design-preview-wrap">
      <CardPicture
        key={preview.src}
        src={preview.src}
        label={option.title}
        className="cc-design-preview-img"
        locale={locale}
      >
        {preview.isReal ? null : <span className="cc-preview-badge">{preview.badge}</span>}
        {onZoom ? (
          <button
            type="button"
            className="cc-preview-zoom-btn"
            aria-label={ar ? arabic`تكبير معاينة ${option.title}` : `Zoom ${option.title}`}
            onClick={() => onZoom(preview.src, preview.badge)}
          >
            <span>{ar ? arabic`تكبير` : "Zoom"}</span>
          </button>
        ) : null}
      </CardPicture>
    </div>
  );
}

export function DesignPalette({ colors }: { colors: readonly string[] }) {
  if (colors.length === 0) return null;
  return (
    <div className="cc-swatch-row">
      {colors.map((hex, i) => (
        <span
          key={`${hex}-${i}`}
          className="cc-swatch-dot"
          style={{ backgroundColor: hex }}
          title={hex}
        />
      ))}
    </div>
  );
}
