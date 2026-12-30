import { useEffect, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isBefore, isByFinger, isPlayer, isUsable, opensKeyboard, tabStops } from "./focus";
import { useStep } from "./page-steps";

type ModalPortalProps = {
  open: boolean;
  onClose?: () => void;
  /** While an action runs, Escape and a click beside the window do nothing. */
  closeDisabled?: boolean;
  /** A backdrop with one `role="dialog"` or `role="alertdialog"` in it. */
  children: ReactNode;
};

/** Where the focus goes when a window closes: its opener, or what is nearest to it by then. */
type WayBack = {
  opener: HTMLElement;
  /** The button of the menu that the opener belongs to: the menu closes when it opens a window. */
  menuButtons: HTMLElement[];
  /** From the inside out. */
  places: Element[];
  before: HTMLElement[];
  after: HTMLElement[];
  /** The window that the opener is part of. */
  from: Layer | null;
};

type Layer = {
  host: HTMLElement;
  wayBack: WayBack | null;
  handlers: { current: { onClose?: () => void; closeDisabled: boolean } };
  /** The control that had the focus last, and the stops before it: to go on from there when it is gone. */
  last: HTMLElement | null;
  passed: HTMLElement[];
  /** The button that started the running action and is locked meanwhile; it gets the focus back. */
  locked: HTMLElement | null;
};

/** The open windows. Only the last one, which lies on top, gets keys and holds the focus. */
const layers: Layer[] = [];
let pageOverflow = "";
/** The direction of a Tab that the browser carries out, until it has landed. */
let tabbing: "forward" | "back" | null = null;
let pulling = false;
let titles = 0;

const dialogOf = (layer: Layer) =>
  layer.host.querySelector<HTMLElement>('[role="dialog"],[role="alertdialog"]');
const nobodyHasFocus = () => !document.activeElement || document.activeElement === document.body;
const focusQuietly = (el: HTMLElement | null | undefined) => el?.focus({ preventScroll: true });

/** Something else lies over the window at this place: a message, a menu, a window of Cloudroom itself. */
function isInFront(el: Element, layer: Layer): boolean {
  if (el === document.body || el === document.documentElement) return false;
  if (typeof document.elementFromPoint !== "function") return false;
  const box = el.getBoundingClientRect();
  const seen = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return seen != null && !layer.host.contains(seen);
}

function announceWindow(layer: Layer) {
  const dialog = dialogOf(layer);
  if (!dialog) return;
  if (!dialog.hasAttribute("tabindex")) dialog.tabIndex = -1;
  dialog.setAttribute("aria-modal", "true");
  if (dialog.hasAttribute("aria-label")) return;
  const named = dialog.getAttribute("aria-labelledby");
  if (named && document.getElementById(named)) return;
  const heading = dialog.querySelector("h1,h2,h3");
  if (!heading) return;
  heading.id ||= `cc-window-title-${++titles}`;
  dialog.setAttribute("aria-labelledby", heading.id);
}

function moveFocusIn(layer: Layer) {
  const marked = layer.host.querySelector<HTMLElement>("[data-cc-autofocus]");
  focusQuietly(marked && isUsable(marked) ? marked : dialogOf(layer));
}

function rememberPlace(layer: Layer, at: Element) {
  layer.passed = tabStops(layer.host).filter((stop) => stop !== at && isBefore(stop, at));
}

function onFocusIn(e: FocusEvent) {
  const layer = layers.at(-1);
  const target = e.target;
  // Another trap took the focus from us while we were bringing it back: let it have it.
  if (!layer || pulling || !(target instanceof HTMLElement)) return;
  const direction = tabbing;
  tabbing = null;
  if (layer.host.contains(target)) {
    if (target === dialogOf(layer)) return;
    layer.last = target;
    layer.locked = null;
    rememberPlace(layer, target);
    return;
  }
  if (isInFront(target, layer)) return;
  const stops = tabStops(layer.host);
  const next =
    direction === "forward" ? stops[0] : direction === "back" ? stops.at(-1) : layer.last;
  pulling = true;
  try {
    focusQuietly(next && isUsable(next) ? next : dialogOf(layer));
  } finally {
    pulling = false;
  }
}

function onKeyDown(e: KeyboardEvent) {
  const layer = layers.at(-1);
  if (!layer || e.defaultPrevented || e.isComposing) return;
  if (e.target instanceof Element && !layer.host.contains(e.target) && isInFront(e.target, layer)) return;
  if (e.key === "Escape") {
    const { onClose, closeDisabled } = layer.handlers.current;
    if (closeDisabled || !onClose) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
    return;
  }
  if (e.key !== "Tab" || e.ctrlKey || e.altKey || e.metaKey) return;
  const stops = tabStops(layer.host);
  const at = stops.indexOf(document.activeElement as HTMLElement);
  let next: HTMLElement | undefined;
  if (at >= 0) {
    const leaves = e.shiftKey ? at === 0 : at === stops.length - 1;
    if (!leaves || isPlayer(stops[at]!)) {
      tabbing = e.shiftKey ? "back" : "forward";
      return;
    }
    next = e.shiftKey ? stops.at(-1) : stops[0];
  } else {
    const place = stops.indexOf(layer.passed.filter((stop) => stops.includes(stop)).at(-1)!);
    next = e.shiftKey ? (stops[place] ?? stops.at(-1)) : (stops[place + 1] ?? stops[0]);
  }
  e.preventDefault();
  (next ?? dialogOf(layer))?.focus();
}

/** The focused control disappeared or was locked, or the content of the window arrived. */
function onContentChange(layer: Layer) {
  announceWindow(layer);
  if (layer !== layers.at(-1)) return;
  const dialog = dialogOf(layer);
  const active = document.activeElement;
  if (nobodyHasFocus() || (layer.host.contains(active) && active!.matches(":disabled"))) {
    const waits = layer.handlers.current.closeDisabled && layer.last?.isConnected;
    layer.locked = waits ? layer.last : null;
    if (layer.last) focusQuietly(dialog);
    else moveFocusIn(layer);
  } else if (layer.locked && active === dialog && isUsable(layer.locked)) {
    focusQuietly(layer.locked);
  }
}

function openLayer(layer: Layer) {
  if (layers.length === 0) {
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    pageOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
  }
  layers.push(layer);
}

function closeLayer(layer: Layer) {
  layers.splice(layers.indexOf(layer), 1);
  if (layers.length > 0) return;
  window.removeEventListener("keydown", onKeyDown);
  document.removeEventListener("focusin", onFocusIn);
  document.body.style.overflow = pageOverflow;
}

function rememberWayBack(): WayBack | null {
  const opener = document.activeElement;
  if (!(opener instanceof HTMLElement) || opener === document.body) return null;
  const from = layers.filter((layer) => layer.host.contains(opener)).at(-1) ?? null;
  const root = from?.host ?? document.body;
  const places: Element[] = [];
  for (let el = opener.parentElement; el && root.contains(el); el = el.parentElement) places.push(el);
  const ids = new Set(places.map((place) => place.id).filter(Boolean));
  const stops = tabStops(root).filter((stop) => stop !== opener);
  return {
    opener,
    menuButtons: [...document.querySelectorAll<HTMLElement>("[aria-controls]")].filter((el) =>
      ids.has(el.getAttribute("aria-controls")!),
    ),
    places,
    before: stops.filter((stop) => isBefore(stop, opener)).reverse(),
    after: stops.filter((stop) => isBefore(opener, stop)),
    from,
  };
}

/** What stands around a field. A phone opens its keyboard for the field, and he comes back to look at the page. */
function besideField(field: HTMLElement): HTMLElement {
  const around = field.closest<HTMLElement>("form") ?? field.parentElement!;
  if (!around.hasAttribute("tabindex")) around.tabIndex = -1;
  return around;
}

function goBack(wayBack: WayBack | null) {
  // Whatever has the focus now took it on purpose, e.g. the panel that the window opened.
  if (!wayBack || !nobodyHasFocus()) return;
  const { opener, menuButtons, places, before, after, from } = wayBack;
  let target = [opener, ...menuButtons].find(isUsable);
  for (const place of places) {
    if (target) break;
    if (!place.isConnected) continue;
    const near = (el: HTMLElement) => place.contains(el) && isUsable(el);
    target = after.find(near) ?? before.find(near) ?? tabStops(place)[0];
  }
  if (target) focusQuietly(isByFinger() && opensKeyboard(target) ? besideField(target) : target);
  else if (from && layers.includes(from)) moveFocusIn(from);
  else goBack(from?.wayBack ?? null);
}

/**
 * He opens something from a list in a window. The window stays behind what lies over it, so that he comes back
 * to it, and gives way to what stands beside the page.
 */
export function openOver(open: () => void, close: () => void): void {
  const before = layers.length;
  open();
  // Once it is drawn.
  setTimeout(() => {
    if (layers.length <= before) close();
  });
}

/** For a window with keys of its own: they must rest while another window lies on top of it. */
export const isFrontWindow = (part: Node | null): boolean =>
  Boolean(part && layers.at(-1)?.host.contains(part));

/**
 * The one home of every window of the plugin. It draws the window directly into `document.body`, because
 * `.cc-shell` (`container-type: inline-size; overflow: hidden`) would clip it, and takes care of the
 * keyboard: the focus moves in, Tab stays inside, Escape closes the window in front, and the focus goes
 * back to where the owner was. The window is named by its first heading, unless it has an `aria-label`,
 * and the page behind it does not scroll.
 * The focus starts at an element marked with `data-cc-autofocus`, otherwise at the window itself.
 */
export function ModalPortal({ open, onClose, closeDisabled = false, children }: ModalPortalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const pressedInside = useRef(false);
  // Callers pass a new close handler on every render. No effect may follow it: its clean-up would
  // pull the owner out of the field they are typing in at every live update of the board.
  const handlers = useRef({ onClose, closeDisabled });
  handlers.current = { onClose, closeDisabled };
  // One that is at work, or asks him first, stays.
  useStep(open, () => !closeDisabled && onClose?.());

  // Read while rendering: when the effects run, a menu that opened the window is gone and a field with
  // `autoFocus` has the focus already.
  const wayBack = useRef<WayBack | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== "undefined") wayBack.current = rememberWayBack();
  wasOpen.current = open;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!open || !host) return;
    const layer: Layer = {
      host,
      wayBack: wayBack.current,
      handlers,
      last: null,
      passed: [],
      locked: null,
    };
    openLayer(layer);
    announceWindow(layer);
    const active = document.activeElement;
    if (active instanceof HTMLElement && host.contains(active)) {
      layer.last = active;
      rememberPlace(layer, active);
    } else {
      moveFocusIn(layer);
    }
    const observer = new MutationObserver(() => onContentChange(layer));
    observer.observe(host, { childList: true, subtree: true, attributeFilter: ["disabled"] });
    return () => {
      observer.disconnect();
      closeLayer(layer);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return () => goBack(wayBack.current);
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  /** Beside the window, on its backdrop. A press in a window that this one opened is none of its business. */
  const isBeside = (e: MouseEvent) => {
    const host = hostRef.current;
    const dialog = host?.querySelector('[role="dialog"],[role="alertdialog"]');
    return Boolean(host?.contains(e.target as Node) && !dialog?.contains(e.target as Node));
  };
  return createPortal(
    <div
      ref={hostRef}
      className="cc-window-layer"
      onMouseDown={(e) => {
        pressedInside.current = !isBeside(e);
        // The focus stays where it is instead of falling out of the window.
        if (!pressedInside.current) e.preventDefault();
      }}
      onMouseUp={(e) => {
        if (!isBeside(e)) pressedInside.current = true;
      }}
      onClick={(e) => {
        e.stopPropagation();
        // Selecting text can begin in the window and end beside it; the browser reports a click there.
        const selecting = pressedInside.current;
        pressedInside.current = false;
        if (isBeside(e) && !selecting && !closeDisabled) onClose?.();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
