/**
 * What he has begun on a card, or in the details of a piece of work, and not sent. A phone closes pages by
 * itself: when he opens the page again, all of it is there. It leaves this device with its card or its work.
 */
import { ownerQueue } from "../shared/owner-queue";
import { wordsFor } from "./pressed-cards";
import { recall, remember } from "./remember";
import { getUiState } from "./store";
import { keptState, watchKept } from "./ui";

/** A card he has turned the writing box to, and what it is about in a few words. */
export type BegunCard = { key: string; about: string };
const BEGUN = "cards he has begun to answer";

/** The last one stands at the end. */
export const begunCards = () => (keptState.get(BEGUN) as readonly BegunCard[] | undefined) ?? [];
export function forgetCard(key: string): void {
  keptState.set(BEGUN, begunCards().filter((card) => card.key !== key));
}
export function beginCard(card: BegunCard): void {
  forgetCard(card.key);
  keptState.set(BEGUN, [...begunCards(), card]);
}

/** `draft`: what he picked or wrote on the card itself. */
type CardLeft = { about?: string; words?: string; draft?: unknown };
type Left = { cards: Record<string, CardLeft>; works: Record<string, unknown> };
const STORED = "cc-unsent";
const STORE_AFTER_MS = 150;

/** The places where the details of a piece of work keep his words. */
const OF_WORK = /^(?:reply to|evidence for) (.+)$/;
const hasWords = (kept: unknown): boolean => {
  if (typeof kept === "string") return kept.trim() !== "";
  const { note = "", feedback = "", message = "" } = (kept ?? {}) as { note?: string; feedback?: string; message?: string };
  return `${note}${feedback}${message}`.trim() !== "";
};

function left(): Left {
  const { snapshot } = getUiState();
  const { waiting, decided, later } = ownerQueue(snapshot);
  const about = new Map(begunCards().map((card) => [card.key, card.about]));
  const cards: Left["cards"] = {};
  for (const key of new Set([...[...waiting, ...decided, ...later].map((item) => item.key), ...about.keys()])) {
    const words = String(keptState.get(wordsFor(key)) ?? "");
    const draft = keptState.get(key);
    if (words.trim() || draft !== undefined) cards[key] = { about: about.get(key), words, draft };
  }
  const tasks = new Set(snapshot.tasks.map((task) => task.id));
  const works = [...keptState].filter(([place, kept]) => tasks.has(OF_WORK.exec(place)?.[1] ?? "") && hasWords(kept));
  return { cards, works: Object.fromEntries(works) };
}

let timer: ReturnType<typeof setTimeout> | undefined;

function store(): void {
  clearTimeout(timer);
  // Before the board has come nothing says which cards are still there.
  if (!getUiState().hydrated) return;
  const text = JSON.stringify(left());
  // Another window of the page may have stored something newer.
  if (text === keptState.get(STORED)) return;
  keptState.set(STORED, text);
  remember(STORED, text);
}

/** Also after a change that nobody is told of: a card that is done takes its words along. */
export function storeUnsent(): void {
  clearTimeout(timer);
  timer = setTimeout(store, STORE_AFTER_MS);
}

/** When the page opens, before any part of it reads what was kept. */
export function keepUnsent(): void {
  if (keptState.has(STORED)) return;
  const text = recall(STORED);
  keptState.set(STORED, text);
  watchKept(storeUnsent);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && store());
  window.addEventListener("pagehide", store);
  try {
    const { cards = {}, works = {} } = JSON.parse(text ?? "{}") as Partial<Left>;
    for (const [key, { about, words, draft }] of Object.entries(cards)) {
      if (words) keptState.set(wordsFor(key), words);
      if (draft !== undefined) keptState.set(key, draft);
      if (about) beginCard({ key, about });
    }
    for (const [place, kept] of Object.entries(works)) keptState.set(place, kept);
  } catch {
    // Written by another version of the page.
  }
}
