import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { lengthOfTime } from "../shared/count-of";
import { cutAtWord } from "../shared/cut-text";
import { shownTextDir } from "../shared/text-dir";
import { resolveTextDir, type BoardLocale } from "../shared/ui-model";
import { useStep } from "./page-steps";
import { SETTLE_MS } from "./store";
import { arabic } from "../shared/arabic";

/** What he has begun and not sent, by its place on the board. Exported for the tests. */
export const keptState = new Map<string, unknown>();
const watchers = new Set<() => void>();
export const watchKept = (redraw: () => void) => {
  watchers.add(redraw);
  return () => void watchers.delete(redraw);
};

/**
 * Like `useState`, but still there when that part of the page is closed and opened again. An answer that
 * arrives after that reaches the part that is open then.
 */
export function useKept<T>(key: string, empty: T): [T, (next: (was: T) => T) => void] {
  const first = useRef(empty);
  const now = () => (keptState.has(key) ? (keptState.get(key) as T) : first.current);
  return [
    useSyncExternalStore(watchKept, now),
    (next) => {
      keptState.set(key, next(now()));
      for (const redraw of watchers) redraw();
    },
  ];
}

/**
 * The `onClickCapture` of a part whose buttons give way to others, after a press or by themselves. `shown` names
 * what stands there: a click right after a change was meant for what was there before. A click without a pointer
 * has the `detail` 0 and goes to the button that has the focus, so it is always meant.
 */
export function useSettled(shown: string): (e: MouseEvent) => void {
  const stood = useRef(shown);
  const until = useRef(0);
  useLayoutEffect(() => {
    if (stood.current !== shown) until.current = performance.now() + SETTLE_MS;
    stood.current = shown;
  }, [shown]);
  return (e) => {
    if (e.detail === 0 || performance.now() >= until.current) return;
    e.preventDefault();
    e.stopPropagation();
  };
}

export { countOf } from "../shared/count-of";
export { isolated } from "../shared/isolated";

/** A title or a sentence inside a line of ours: an Arabic one runs from the right, also when it begins with an English name. */
export const OwnDir = ({ children }: { children: string }) => <bdi dir={shownTextDir(children, "ltr")}>{children}</bdi>;

/** A text of its own that goes on after a comma. In English it does not begin with a capital there. */
export const afterComma = (text: string, ar: boolean): string => (ar ? arabic`، ${text}` : `, ${text.charAt(0).toLowerCase()}${text.slice(1)}`);

/** How long ago something was, in whole words. */
export function agoText(at: number, now: number, ar: boolean): string {
  if (now - at < 60_000) return ar ? arabic`الآن` : "just now";
  const ago = lengthOfTime(now - at, ar);
  return ar ? arabic`قبل ${ago}` : `${ago} ago`;
}

/** One thin line for how far something is. The number stands beside it in words. It swells when it grows before his eyes. */
export function ThinBar({ pct, label }: { pct: number; label: string }) {
  const value = Math.max(0, Math.min(100, Math.round(pct)));
  const bar = useRef<HTMLSpanElement>(null);
  const was = useRef(value);
  useEffect(() => {
    if (value > was.current && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      // As long as the line inside takes to grow.
      bar.current!.animate?.({ transform: ["none", "scaleY(3)", "none"] }, { duration: 1200, easing: "ease-out" });
    }
    was.current = value;
  }, [value]);
  return (
    <span ref={bar} className="cc-thin-bar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <span className="cc-thin-bar-fill" style={{ inlineSize: `${value}%` }} />
    </span>
  );
}

const SHORT = 200;

/** Ends at a word, and leaves the text whole when only a few words would be missing. */
export function shortened(text: string, limit = SHORT): string {
  return text.length <= limit + 60 ? text : cutAtWord(text, limit + 1);
}

/** A longer text shows its beginning and opens on request, so what has to be pressed stays in sight. */
export function MoreText({ text, locale, className }: { text: string; locale: BoardLocale; className: string }) {
  const [open, setOpen] = useState(false);
  const ar = locale === "ar";
  const short = shortened(text);
  return (
    <div className="cc-more-text">
      <p className={className} dir={resolveTextDir(text, locale)}>
        {open ? text : short}
      </p>
      {short === text ? null : (
        <button type="button" className="cc-quiet-btn" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
          {open ? (ar ? arabic`أقل` : "Less") : ar ? arabic`اقرأ الباقي` : "Read the rest"}
        </button>
      )}
    </div>
  );
}

/** Three lines and no more, whatever the size of his letters. The rest is one press away. */
export function ThreeLines({ text, locale }: { text: string; locale: BoardLocale }) {
  const ar = locale === "ar";
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const words = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = words.current;
    if (!el || open) return;
    const look = () => setCut(el.scrollHeight > el.clientHeight + 1);
    look();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(look);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, open]);
  return (
    <div className="cc-more-text">
      <p ref={words} className={open ? "cc-work-text" : "cc-work-text cc-three-lines"} dir={resolveTextDir(text, locale)}>
        {text}
      </p>
      {cut || open ? (
        <button type="button" className="cc-quiet-btn" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
          {open ? (ar ? arabic`أقل` : "Less") : ar ? arabic`اقرأ الباقي` : "Read the rest"}
        </button>
      ) : null}
    </div>
  );
}

/** A line that opens what most people never need. With `open` the part around it decides. */
export function Fold({
  at,
  label,
  now,
  children,
  startOpen = false,
  open: given,
  onToggle,
  isStep = false,
}: {
  /** The setting that the quick search finds here. */
  at?: string;
  label: ReactNode;
  /** What holds now. With it the line stands there like the other settings. */
  now?: ReactNode;
  children: ReactNode;
  startOpen?: boolean;
  open?: boolean;
  onToggle?: () => void;
  /** One step back closes it: for a list on the first page, where that would leave the whole board. */
  isStep?: boolean;
}) {
  const [own, setOwn] = useState(startOpen);
  const open = given ?? own;
  const toggle = onToggle ?? (() => setOwn((was) => !was));
  const line = useRef<HTMLButtonElement>(null);
  useStep(isStep && open, () => {
    // He may be further down in the list, and what stood below it would come up under his eyes.
    line.current!.scrollIntoView?.({ block: "nearest" });
    toggle();
  });
  const id = useId();
  return (
    <div className="cc-fold" data-setting={at}>
      <button
        ref={line}
        type="button"
        className={now ? "cc-toggle-row" : "cc-quiet-btn cc-fold-btn"}
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
      >
        {now ? (
          <span className="cc-answer-text">
            <span className="cc-answer-title">{label}</span>
            <span className="cc-answer-note">{now}</span>
          </span>
        ) : (
          <span>{label}</span>
        )}
        <Chevron open={open} />
      </button>
      {open ? (
        <div id={id} className="cc-fold-body">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** The first of a longer list. The others are behind one line that says how many they are. */
export function FirstFew<T>({ items, most, ar, children }: { items: readonly T[]; most: number; ar: boolean; children: (some: readonly T[]) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const rest = items.length - most;
  return (
    <>
      {children(items.slice(0, most))}
      {rest > 0 ? (
        <Fold open={open} onToggle={() => setOpen((was) => !was)} label={open ? (ar ? arabic`أقل` : "Less") : ar ? arabic`أظهر الباقي (${rest})` : `Show the other ${rest}`}>
          {children(items.slice(most))}
        </Fold>
      ) : null}
    </>
  );
}

export function Chevron({ open = false }: { open?: boolean }) {
  return (
    <svg className={open ? "cc-chevron cc-chevron-up" : "cc-chevron"} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** Points where the reader goes on: left in Arabic, right in English. */
export function Onward({ back = false }: { back?: boolean }) {
  return (
    <svg className={back ? "cc-onward cc-onward-back" : "cc-onward"} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}
