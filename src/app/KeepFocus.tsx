import { useEffect, useRef, type ReactNode } from "react";
import { isUsable, tabStops } from "./focus";

const WINDOW = ".cc-window-layer";

/** The control he used last is gone, and at most the heading took the keyboard in its place. */
export const isFocusFree = (): boolean => document.activeElement?.matches("body, h1") ?? true;

/**
 * The control he used last can leave with its card, its question or its page. The browser then forgets
 * where he was. The keyboard goes on at the heading of the page instead, or at the control itself when
 * it was only locked while it worked.
 */
export function KeepFocus({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const board = root.current!;
    let last: HTMLElement | null = null;
    let wasLocked = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    /** Also after a press beside every control: there he left it himself. */
    const note = () => {
      const at = document.activeElement;
      last = at instanceof HTMLElement && (board.contains(at) || at.closest(`${WINDOW}, .cc-popover, .cc-menu`)) ? at : null;
      wasLocked = false;
    };
    const look = () => {
      timer = null;
      // A window looks after the focus itself, and gives it back when it closes.
      if (!last || document.querySelector(WINDOW)) return;
      if (last.isConnected && last.matches(":disabled")) {
        wasLocked = true;
        return;
      }
      if (document.activeElement && document.activeElement !== document.body) return;
      if (isUsable(last)) {
        if (wasLocked) last.focus({ preventScroll: true });
        return;
      }
      const heading = board.querySelector("h1");
      if (heading && !heading.hasAttribute("tabindex")) heading.tabIndex = -1;
      (heading ?? tabStops(board)[0])?.focus({ preventScroll: true });
    };
    // Whatever takes the place of the control may take the focus too. That comes first.
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(look);
    });

    observer.observe(board, { childList: true, subtree: true, attributeFilter: ["disabled"] });
    observer.observe(document.body, { childList: true });
    document.addEventListener("focusin", note);
    document.addEventListener("pointerup", note);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", note);
      document.removeEventListener("pointerup", note);
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  return (
    <div ref={root} className="cc-contents">
      {children}
    </div>
  );
}
