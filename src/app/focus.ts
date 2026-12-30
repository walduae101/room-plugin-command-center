/** What the keyboard can reach. Shared by windows, menus and tab lists. */

const FOCUSABLE =
  'a[href],button,input:not([type="hidden"]),select,textarea,summary,audio[controls],video[controls],[contenteditable="true"],[tabindex]';

/** Players answer Tab themselves: it walks through their own buttons first. */
export const isPlayer = (el: Element | null): boolean =>
  Boolean(el?.matches("audio[controls],video[controls]"));

/** He touches the screen: there a field opens a keyboard over half of the page. */
export const isByFinger = (): boolean => window.matchMedia?.("(pointer: coarse)").matches === true;

const NO_KEYBOARD = /^(button|checkbox|color|file|image|radio|range|reset|submit)$/;
export const opensKeyboard = (el: Element): boolean =>
  el.matches('textarea,[contenteditable="true"]') || (el instanceof HTMLInputElement && !NO_KEYBOARD.test(el.type));

/** Whether the owner can use this control now: on the page, not locked, not hidden or folded away. */
export function isUsable(el: HTMLElement): boolean {
  if (!el.isConnected || el.matches(":disabled")) return false;
  if (el.closest("[hidden],[inert],details:not([open]) > :not(summary)")) return false;
  // Missing in jsdom, which has no layout.
  return typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true });
}

/** Tab stops once at a group of radio buttons: at the chosen one, or at the first. */
function isRadioStop(el: HTMLElement): boolean {
  if (!(el instanceof HTMLInputElement) || el.type !== "radio" || !el.name || el.checked) return true;
  const group = [...(el.form ?? document).querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter(
    (r) => r.name === el.name && r.form === el.form && !r.disabled,
  );
  return (group.find((r) => r.checked) ?? group[0]) === el;
}

/** Everything in `root` that Tab stops at, in the order of the page. */
export function tabStops(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => (el.tabIndex >= 0 || isPlayer(el)) && isUsable(el) && isRadioStop(el),
  );
}

export const isBefore = (a: Node, b: Node): boolean =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
