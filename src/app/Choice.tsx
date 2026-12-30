import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { LimitNote } from "./LimitNote";

/** Shows the new value at once and goes back to the old one when it could not be saved. */
function useSaved<T>(value: T, save: (next: T) => Promise<unknown>): [shown: T, choose: (next: T) => void] {
  const [asked, setAsked] = useState<{ next: T; from: T; saved?: true } | null>(null);
  // Until his last press is saved, the board may still tell of one before it. Then what the board says counts again
  // as soon as it has changed, also when it changes back later.
  const isOver = asked?.saved && asked.from !== value;
  if (isOver) setAsked(null);
  const shown = asked && !isOver ? asked.next : value;
  // One that got no answer may still arrive. Until he has pressed again, what is shown is not sure to stay.
  const isUnsure = useRef(false);
  return [
    shown,
    (next) => {
      if (next === shown && !isUnsure.current) return;
      isUnsure.current = false;
      const mine = { next, from: value };
      setAsked(mine);
      void save(next).then((saved) => {
        if (saved === null) isUnsure.current = true;
        setAsked((now) => (now !== mine ? now : saved === null ? null : { ...mine, saved: true }));
      });
    },
  ];
}

/** One of a few ways, each with a sentence that says what it means. Saved with the press. */
export function ChoiceRows<T extends string>({
  label,
  value,
  options,
  short = false,
  save,
}: {
  label: string;
  /** Null when none of them holds. */
  value: T | null;
  /** With `open` it leads to where this has to be prepared first, and nothing is saved. */
  options: readonly { value: T; title: string; note?: string; disabled?: boolean; open?: () => void }[];
  /** A few short words side by side. */
  short?: boolean;
  /** Null when it could not be saved. */
  save: (next: T) => Promise<unknown>;
}) {
  const [shown, choose] = useSaved<T | null>(value, (next) => save(next!));
  const list = useRef<HTMLDivElement>(null);
  const move = (e: KeyboardEvent) => {
    // Side by side, the next one stands to the left in Arabic.
    const onward = list.current!.closest<HTMLElement>("[dir]")?.dir === "rtl" ? -1 : 1;
    const step = { ArrowDown: 1, ArrowRight: onward, ArrowUp: -1, ArrowLeft: -onward }[e.key];
    if (!step) return;
    e.preventDefault();
    const usable = options.filter((o) => !o.disabled);
    const buttons = [...list.current!.querySelectorAll<HTMLButtonElement>('[role="radio"]:enabled')];
    const next = (buttons.indexOf(document.activeElement as HTMLButtonElement) + step + usable.length) % usable.length;
    buttons[next]!.focus();
    if (!usable[next]!.open) choose(usable[next]!.value);
  };
  // One of them can always be reached with Tab.
  const reached = options.some((o) => o.value === shown) ? shown : options.find((o) => !o.disabled)?.value;
  return (
    <div ref={list} className={short ? "cc-answers cc-answers-short" : "cc-answers"} role="radiogroup" aria-label={label} onKeyDown={move}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === shown}
          tabIndex={option.value === reached ? 0 : -1}
          className="cc-answer-btn cc-tick-btn"
          disabled={option.disabled}
          onClick={option.open ?? (() => choose(option.value))}
        >
          {short ? null : <span className="cc-tick" aria-hidden="true" />}
          <span className="cc-answer-text">
            <span className="cc-answer-title">{option.title}</span>
            {option.note ? <span className="cc-answer-note">{option.note}</span> : null}
          </span>
        </button>
      ))}
    </div>
  );
}

/** On or off, with a sentence that says what it means. Saved with the press. */
export function SwitchRow({
  title,
  note,
  on,
  save,
}: {
  title: string;
  note?: string;
  on: boolean;
  /** Null when it could not be saved. */
  save: (next: boolean) => Promise<unknown>;
}) {
  const [shown, choose] = useSaved(on, save);
  return (
    <button type="button" role="switch" aria-checked={shown} className="cc-toggle-row" onClick={() => choose(!shown)}>
      <span className="cc-answer-text">
        <span className="cc-answer-title">{title}</span>
        {note ? <span className="cc-answer-note">{note}</span> : null}
      </span>
      <span className="cc-toggle" aria-hidden="true" />
    </button>
  );
}

/** One of many short values in one line. Saved with the choice. */
export function SelectField<T extends string | number>({
  label,
  value,
  options,
  save,
}: {
  label: string;
  value: T;
  options: readonly { value: T; title: string; disabled?: boolean }[];
  /** Null when it could not be saved. */
  save: (next: T) => Promise<unknown>;
}) {
  const [shown, choose] = useSaved(value, save);
  return (
    <label className="cc-select-row">
      <span className="cc-answer-title">{label}</span>
      <select className="cc-field" value={shown} onChange={(e) => choose(options.find((o) => String(o.value) === e.target.value)!.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.title}
          </option>
        ))}
      </select>
    </label>
  );
}

/** An Arabic keyboard writes digits of its own. */
export const westernDigits = (text: string) => text.replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) & 15));

/**
 * What he types is kept once he leaves the field, also when he leaves the page with it. `keep` answers with
 * false when it cannot be kept: then his words stay in the field.
 */
export function useDraft(keep: (typed: string) => boolean | void) {
  const [draft, setDraft] = useState<string | null>(null);
  const now = useRef({ draft, keep });
  now.current.keep = keep;
  const put = (next: string | null) => {
    now.current.draft = next;
    setDraft(next);
  };
  const leave = () => {
    const { draft: typed } = now.current;
    if (typed !== null && keep(typed) !== false) put(null);
  };
  // The way back of a phone takes the field away without leaving it first.
  useEffect(
    () => () => {
      const { draft: typed, keep: last } = now.current;
      if (typed !== null) last(typed);
    },
    [],
  );
  return {
    draft,
    onType: put,
    onBlur: leave,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.nativeEvent.isComposing) leave();
    },
  };
}

/** A short text of his own. It is saved once he leaves the field. */
export function TextRow({
  label,
  value,
  max,
  type = "text",
  optional = false,
  ar,
  save,
}: {
  label: string;
  value: string;
  max?: number;
  type?: "text" | "color";
  /** Without this an empty field goes back to what it was. */
  optional?: boolean;
  ar: boolean;
  /** Null when it could not be saved. */
  save: (next: string) => Promise<unknown>;
}) {
  const [shown, choose] = useSaved(value, save);
  const { draft, onType, ...leaving } = useDraft((typed) => {
    const next = typed.trim();
    if (next || optional) choose(next);
  });
  return (
    <>
      <label className="cc-select-row">
        <span className="cc-answer-title">{label}</span>
        <input
          type={type}
          className="cc-field"
          dir="auto"
          maxLength={max}
          value={draft ?? shown}
          onChange={(e) => onType(e.target.value)}
          {...leaving}
        />
      </label>
      {max ? <LimitNote value={draft ?? shown} max={max} ar={ar} /> : null}
    </>
  );
}
