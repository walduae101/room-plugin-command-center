import { useEffect, useSyncExternalStore, type CSSProperties } from "react";

const watch = (redraw: () => void) => {
  const view = window.visualViewport;
  for (const event of ["resize", "scroll"]) view?.addEventListener(event, redraw);
  return () => {
    for (const event of ["resize", "scroll"]) view?.removeEventListener(event, redraw);
  };
};

/** How much of the page is covered above and below, as "top bottom". */
const covered = (): string => {
  const view = window.visualViewport;
  // He made the page larger with his fingers: the rest is out of sight, not covered.
  if (!view || view.scale > 1.01) return "0px 0px";
  const top = Math.max(0, Math.round(view.offsetTop));
  return `${top}px ${Math.max(0, Math.round(window.innerHeight - view.height) - top)}px`;
};

/** For the backdrop of a window: the keyboard of a phone lies over the page, and the window stands above it. */
export function useKeyboardRoom(): CSSProperties | undefined {
  const room = useSyncExternalStore(watch, covered);
  const isCovered = room !== "0px 0px";
  const seen = window.visualViewport?.height;
  useEffect(() => {
    // The window has just become smaller: the field that he touched comes back into sight.
    if (isCovered) document.activeElement?.scrollIntoView?.({ block: "nearest" });
  }, [isCovered, seen]);
  return isCovered ? { paddingBlock: room } : undefined;
}
