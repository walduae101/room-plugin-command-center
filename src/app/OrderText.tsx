import { useState, type ReactNode } from "react";
import { resolveTextDir } from "../shared/ui-model";
import type { AnswerOption } from "./owner-answer";
import { arabic } from "../shared/arabic";

const FIRST_LINES = 180;

/** Ends at a word, and leaves the text whole when only a few words would be missing. */
function firstLines(text: string): string {
  if (text.length <= FIRST_LINES + 60) return text;
  const end = text.lastIndexOf(" ", FIRST_LINES);
  return `${text.slice(0, end > 0 ? end : FIRST_LINES).trimEnd()}…`;
}

/**
 * The words the team receives when the owner picks an answer. It stands with every answer that
 * sends more than its button says, so nothing goes out in his name that he could not read. The label
 * says "if": under another choice he already made, it read as if this went out instead.
 */
function OrderText({
  id,
  kind,
  answer,
  text,
  locale,
}: {
  /** For `aria-describedby` of the button that sends it. */
  id: string;
  kind: "plan" | "message";
  /** What the button says. */
  answer: string;
  text: string;
  locale: "ar" | "en";
}) {
  const ar = locale === "ar";
  const [open, setOpen] = useState(false);
  const short = firstLines(text);
  const toggle = open
    ? ar
      ? arabic`عرض أقل`
      : "Show less"
    : ar
      ? arabic`عرض النص كاملًا`
      : "Show the whole text";
  return (
    <div className="cc-order-text">
      <span className="cc-label">
        {kind === "plan"
          ? ar
            ? arabic`ما الذي سيُنفَّذ`
            : "What will be done"
          : ar
            ? arabic`إن اخترته يصل إلى الفريق`
            : "If you choose it, the team receives"}
      </span>
      <p id={id} className="cc-order-text-body" dir={resolveTextDir(text, locale)}>
        {open ? text : short}
      </p>
      {short !== text ? (
        <button
          type="button"
          className="cc-btn cc-genui-touch-btn"
          aria-expanded={open}
          aria-label={`${toggle}: ${answer}`}
          onClick={() => setOpen((v) => !v)}
        >
          {toggle}
        </button>
      ) : null}
    </div>
  );
}

/** The order text of a card's option, or null when its title says everything. */
export function optionOrder(
  option: AnswerOption | undefined,
  textId: string,
  locale: "ar" | "en",
): ReactNode {
  if (!option?.order) return null;
  return (
    <OrderText
      id={textId}
      kind={option.solutionRank === undefined ? "message" : "plan"}
      answer={option.title}
      text={option.order}
      locale={locale}
    />
  );
}
