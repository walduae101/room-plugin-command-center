import { useLayoutEffect } from "react";
import type { OvernightMissionState } from "../shared/ui-model";
import { recall, remember } from "./remember";
import { useBoardUi } from "./store";

/** Until when the night goes on, for the page that is still loading. */
const UNTIL_KEY = "cc-night-until";

const parts = new Set<symbol>();

/** The fade that runs. `isAhead` until it has changed the colours, to what holds at that moment. */
let fade: { isAhead: boolean } | null = null;

/** Every page, window and menu of the board takes its colours from this one mark. */
function show(fades: boolean): void {
  const { body, documentElement: root } = document;
  const night = parts.size > 0;
  if ((body.dataset.ccOvernight === "true") === night) return;
  const change = () => {
    // Asked again: it can have ended while the first picture was taken.
    if (parts.size > 0) body.dataset.ccOvernight = "true";
    else delete body.dataset.ccOvernight;
  };
  if (!fades || document.hidden || !document.startViewTransition || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return change();
  }
  // Cloudroom shows two parts of the board, and both report the same night.
  if (fade?.isAhead) return;
  const mine = { isAhead: true };
  fade = mine;
  root.dataset.ccNightFades = "";
  const { ready, finished } = document.startViewTransition(() => {
    mine.isAhead = false;
    change();
  });
  // Another one of Cloudroom can take its place. The colours have changed all the same.
  ready.catch(() => undefined);
  void finished
    .catch(() => undefined)
    .then(() => {
      if (fade !== mine) return;
      fade = null;
      delete root.dataset.ccNightFades;
    });
}

/** The board looks like the night while one runs. */
export function useNightLook(): void {
  const { hydrated, snapshot } = useBoardUi();
  const night = snapshot.overnightMission;
  const active = hydrated ? Boolean(night?.active) : Number(recall(UNTIL_KEY)) > Date.now();
  const until = hydrated ? endOf(night) : null;
  useLayoutEffect(() => {
    if (until !== null) remember(UNTIL_KEY, String(until));
  }, [until]);
  useLayoutEffect(() => {
    if (!active) return;
    const part = Symbol();
    parts.add(part);
    show(hydrated);
    return () => {
      parts.delete(part);
      // The next part, or the same one with the loaded board, may already be on its way.
      queueMicrotask(() => show(true));
    };
  }, [active]);
}

const endOf = (night: OvernightMissionState | null | undefined): number => (night?.active ? night.wakeAt ?? 0 : 0);
