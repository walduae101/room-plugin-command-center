import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { OwnerQueue } from "../shared/owner-queue";
import type { Place } from "./page-steps";

// On a low screen the whole board scrolls instead of the page.
const scrollers = (page: HTMLElement | null) => [page, page?.closest(".cc-shell")].filter((part) => part != null);
const scrollTo = (page: HTMLElement | null, top: number) => scrollers(page).forEach((part) => void (part.scrollTop = top));

/** He comes back to a page as far down as he left it. `opens` is false when something led him to a certain card instead. */
export function useScrollPlace(place: Place, opens = true): RefObject<HTMLElement | null> {
  const page = useRef<HTMLElement>(null);
  // The card has the keyboard then, not the row of a project he had opened before.
  useLayoutEffect(() => {
    if (!opens) delete place.opened;
  }, []);
  // Before the page leaves the screen.
  useLayoutEffect(() => () => void (place.top = Math.max(...scrollers(page.current).map((part) => part.scrollTop))), [place]);
  // After a card has taken the focus, which can move the page.
  useEffect(() => {
    if (opens && place.top) scrollTo(page.current, place.top);
  }, []);
  return page;
}

/** The sentence at the top leads to the list of all matters, like the «2/6» on the card. */
export function openMatters(page: HTMLElement | null): void {
  const list = page?.querySelector<HTMLButtonElement>(".cc-owner-card-place");
  if (list?.getAttribute("aria-expanded") === "false") list.click();
  list?.focus();
}

/**
 * Where a page with cards stands. When the card in front of him gives way to the next one, or a press or a notice
 * leads to one, the page begins again at its first sentence. A board that changes anything else moves nothing.
 * `ledTo` is the card of a notice.
 */
export function usePagePlace(waiting: OwnerQueue["waiting"], ledTo: string | null, place: Place) {
  /** The card a press on this page leads to, or the one he left. It is used once, like the one of a notice. */
  const [pressedFor, showCard] = useState<string | null>(place.matter ?? null);
  useEffect(() => showCard(null), [pressedFor]);
  const askedCard = ledTo ?? pressedFor;
  const comesBack = useRef(!ledTo);
  const page = useScrollPlace(place, !ledTo);

  // Read before the new board is drawn: the card he has in front of him, unless he reads further down.
  const frame = page.current?.querySelector(".cc-owner-card");
  const card = frame && frame.getBoundingClientRect().bottom >= page.current!.getBoundingClientRect().top ? frame.querySelector(".cc-owner-card-body") : null;
  useLayoutEffect(() => {
    if (card && !card.isConnected) scrollTo(page.current, 0);
  }, [waiting]);
  // After the card has taken the focus.
  useEffect(() => {
    if (!comesBack.current && askedCard && waiting.some((item) => item.key === askedCard)) scrollTo(page.current, 0);
    comesBack.current = false;
  }, [askedCard]);

  useLayoutEffect(() => () => void (place.matter = page.current?.querySelector<HTMLElement>(".cc-owner-card")?.dataset.matter), [place]);
  return { page, askedCard, showCard };
}
