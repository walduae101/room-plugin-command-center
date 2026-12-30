import type { KeyboardEvent } from "react";
import { tabStops } from "./focus";

/** On the menu itself: the arrow keys, Home and End walk through it. */
export function menuKeys(e: KeyboardEvent<HTMLElement>) {
  const menu = e.currentTarget;
  const at = e.target as HTMLElement;
  // A window that was opened from the menu is drawn elsewhere, but its keys also pass here.
  if (!menu.contains(at) || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  const stops = tabStops(menu);
  if (stops.length === 0) return;
  const here = stops.indexOf(at);
  const next =
    e.key === "Home"
      ? 0
      : e.key === "End"
        ? stops.length - 1
        : e.key === "ArrowDown"
          ? (here + 1) % stops.length
          : e.key === "ArrowUp"
            ? (here < 0 ? stops.length : here + stops.length) - 1
            : -1;
  if (next < 0) return;
  e.preventDefault();
  stops[next % stops.length]!.focus();
}
