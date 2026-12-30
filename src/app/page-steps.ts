import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRoomNavigate } from "@cloudroom-dev/plugin-sdk/app";

/** What a page keeps until he comes back to it: how far down he was, the matter on the card, his word in the search and the project he opened. */
export type Place = { top?: number; matter?: string; query?: string; opened?: string };
type Step = { address: string; place: Place };

/** How each thing closes that he has opened on the page or over it, in the order he opened them. */
const opened: { current: () => void }[] = [];
const watchers = new Set<() => void>();
const tellWatchers = () => watchers.forEach((redraw) => redraw());
const watchOpened = (redraw: () => void) => {
  watchers.add(redraw);
  return () => void watchers.delete(redraw);
};

/**
 * One step back closes this, and nothing else. For everything he opens that is no page: a second question, a list,
 * a menu. Every `ModalPortal` has it already.
 *
 *   useStep(open, () => setOpen(false));    // for a part that is there only while it is open: useStep(true, onBack)
 *
 * `close` may do nothing while something is under way: then it stays open, and the next step back closes it.
 */
export function useStep(open: boolean, close: () => void): void {
  const latest = useRef(close);
  useLayoutEffect(() => void (latest.current = close));
  useLayoutEffect(() => {
    if (!open) return;
    opened.push(latest);
    tellWatchers();
    return () => {
      opened.splice(opened.indexOf(latest), 1);
      tellWatchers();
    };
  }, [open]);
}

/** The address of the first page. Every other page stands above it. */
export const HOME = "";

/** `projects/~1` is the page of all projects with one thing open over it. */
const WINDOWS = /\/?~(\d+)$/;
const pageOf = (address: string) => address.replace(WINDOWS, "");
const windowsOf = (address: string) => Number(WINDOWS.exec(address)?.[1] ?? 0);

/** Closing the page or the window `other` leads to `address`. */
const isUnder = (address: string, other: string) => address === HOME || other.startsWith(`${address}/`);

/** The way to a page. One he has come through is there again as he left it. */
function wayTo(address: string, way: Step[]): Step[] {
  const top = way.at(-1)!;
  if (top.address === address) return way;
  const at = way.map((step) => step.address).lastIndexOf(address);
  if (at >= 0) return way.slice(0, at + 1);
  const samePage = pageOf(top.address) === pageOf(address);
  // A window that led to another page is gone, and so is what he closed.
  const isGone = isUnder(address, top.address) || (windowsOf(top.address) > 0 && !samePage);
  return [...(isGone ? way.slice(0, -1) : way), { address, place: samePage ? top.place : {} }];
}

/**
 * Every page he opens, and everything with `useStep`, is one step in the history of the browser, so the back gesture
 * of a phone closes that one and not the whole board. `page` is the address of the page that is shown, `asked` the one that the
 * browser has. Returns what he left on this page, and the page he came from.
 */
export function useSteps(page: string, asked: string, open: (page: string) => void): { place: Place; from: string | undefined } {
  const navigate = useRoomNavigate();
  const windows = useSyncExternalStore(watchOpened, () => opened.length);
  const here = windows > 0 ? [page, `~${windows}`].filter(Boolean).join("/") : page;
  const [steps, setSteps] = useState<Step[]>(() => [{ address: here, place: {} }]);
  const way = wayTo(here, steps);
  if (way !== steps) setSteps(way);

  /** The steps as the browser has them. */
  const told = useRef(way);
  /** It grows when somebody else goes on from here: then the step before is not one of ours. */
  const length = useRef(0);
  const isNew = useRef(true);
  useEffect(() => {
    length.current = window.history.length;
    const first = isNew.current;
    isNew.current = false;
    if (asked === here || (first && !asked)) return;
    // The gesture, or a link. The browser stands there already, whether that page opens or not.
    const at = way.map((step) => step.address).lastIndexOf(asked);
    told.current = at >= 0 ? way.slice(0, at + 1) : [...(first ? [] : way), { address: asked, place: {} }];
    setSteps(told.current);
    if (pageOf(asked) !== page) open(pageOf(asked));
    // From the last one down.
    opened.slice(windowsOf(asked)).reverse().forEach((close) => close.current());
  }, [asked]);
  useEffect(() => {
    // A window closes a moment after the page behind it has changed. That is one step, not two.
    const timer = setTimeout(() => {
      const was = told.current;
      told.current = way;
      if (here === asked) return;
      const back = was.length - way.length;
      // Only when the browser stands on the step he closes. Where it never made that step, going back leaves the board.
      const isThere = asked === was.at(-1)!.address && window.history.length === length.current;
      if (back > 0 && was[way.length - 1] === way.at(-1) && isThere) window.history.go(-back);
      else navigate.toPluginPanel("executive-center", { subPath: here, ...(back < 0 ? {} : { replace: true }) });
    });
    return () => clearTimeout(timer);
  }, [way, asked]);

  return { place: way.at(-1)!.place, from: way.at(-2)?.address };
}
