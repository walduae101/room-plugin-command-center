import { useEffect, useRef } from "react";
import type { BoardLocale } from "../shared/ui-model";
import { isFocusFree } from "./KeepFocus";
import { useStep } from "./page-steps";
import type { useStopWork } from "./stop-work";
import { arabic } from "../shared/arabic";

/** The question before everything stops, or goes on in spite of a limit. It stays until that has worked or he closes it. */
export function StopQuestionCard({
  level: Heading,
  name,
  asks,
  note,
  yes,
  instead,
  stop: { question, busy, failure, set, ask },
  locale,
}: {
  level: "h1" | "h2";
  name: string;
  asks: string;
  note: string;
  yes: string;
  /** What he may have meant: something smaller than stopping everything. */
  instead?: { label: string; busy: boolean; onClick: () => void };
  stop: Pick<ReturnType<typeof useStopWork>, "question" | "busy" | "failure" | "set" | "ask">;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const again = useRef<HTMLButtonElement>(null);
  useStep(true, () => !busy && ask(null));
  // The button lost the focus while his answer was on its way.
  useEffect(() => {
    if (failure && !busy && isFocusFree()) again.current?.focus({ preventScroll: true });
  }, [failure, busy]);
  return (
    <section
      className="cc-home-status cc-confirm"
      role="group"
      aria-label={name}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) ask(null);
      }}
    >
      <Heading className="cc-status-sentence">{asks}</Heading>
      {failure ? (
        <p className="cc-ask-text cc-ask-error" role="alert">
          {failure}
        </p>
      ) : (
        <p className="cc-owner-card-note">{note}</p>
      )}
      <div className="cc-answers cc-answers-even">
        <button ref={again} type="button" className="cc-answer-btn" disabled={busy} onClick={() => void set(question === "stop")}>
          {failure ? (ar ? arabic`حاول مرة أخرى` : "Try again") : yes}
        </button>
        <button type="button" className="cc-answer-btn" autoFocus disabled={busy} onClick={() => ask(null)}>
          {ar ? arabic`رجوع` : "Back"}
        </button>
      </div>
      {instead ? (
        <button type="button" className="cc-answer-btn" disabled={busy || instead.busy} onClick={instead.onClick}>
          {instead.label}
        </button>
      ) : null}
    </section>
  );
}
