import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import { goalGist } from "../shared/goal-gist";
import { markdownToPlainText, resolveTextDir, typedTextDir, type BoardLocale, type ProjectProfile } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { isFocusFree } from "./KeepFocus";
import { LimitNote } from "./LimitNote";
import { NOT_SAVED } from "./owner-errors";
import { countOf, useKept } from "./ui";
import { arabic } from "../shared/arabic";

export const NOT_PLANNED = { ar: arabic`لم يبدأ التخطيط. حاول مرة أخرى.`, en: "Planning did not start. Please try again." };
export const PLANNED_TOMORROW = {
  ar: arabic`نفدت ميزانية اليوم، فيخطّط له فريقك غداً.`,
  en: "Today's budget is used up, so your team plans it tomorrow.",
};

const draftOf = (projectId: string) => `goal of ${projectId}`;

/** Leads to the field of the goal, with the button that saves it in sight. */
function toGoalField(page: ParentNode | null | undefined): void {
  const field = page?.querySelector<HTMLTextAreaElement>(".cc-goal-field");
  field?.form?.scrollIntoView?.({ block: "end" });
  field?.focus({ preventScroll: true });
}

/** He has come back to a page on which he left a goal without saving it. It stands far below. */
export function UnsavedGoal({ project: { projectId, ultimateGoal }, locale }: { project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const [draft] = useKept<string | null>(draftOf(projectId), null);
  // Not while he writes it: this line would move the page under him.
  const [wasLeft] = useState(draft !== null && draft !== ultimateGoal);
  if (!wasLeft || draft === null) return null;
  return (
    <p className="cc-stopped-line">
      <span>{ar ? arabic`عندك هدف لم يُحفظ بعد.` : "You have a goal that is not saved yet."}</span>
      <button type="button" className="cc-quiet-btn" onClick={(e) => toGoalField(e.currentTarget.closest("main"))}>
        {ar ? arabic`أكمله` : "Go on with it"}
      </button>
    </p>
  );
}

/** What the project is for: one sentence to read, one field to change it. The team rewords it and plans the work. */
export function GoalPart({ project, locale }: { project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const { projectId, ultimateGoal: goal } = project;
  const asksFirst = project.autonomyMode === "supervised";
  const [open, setOpen] = useState(false);
  /** Null while he only reads. */
  const [draft, setDraft] = useKept<string | null>(draftOf(projectId), null);
  /** His own text, while the goal is the one the team made of it. */
  const [own, setOwn] = useKept<{ text: string; became: string } | null>(`own goal of ${projectId}`, null);
  /** The goal he has just replaced. */
  const [before, setBefore] = useKept<{ text: string; became: string } | null>(`goal before of ${projectId}`, null);
  const [busy, setBusy] = useKept<"plan" | "save" | null>(`goal on its way of ${projectId}`, null);
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const text = draft ?? goal;
  const editing = draft !== null || !goal.trim();

  useLayoutEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
  }, [text, editing]);

  /** He has just opened the field, or is done with it. A page that opens with his words in it stays at its top. */
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current && editing) toGoalField(form.current?.parentElement);
    // The button he pressed left with the field, so the keyboard goes on at the one that is there now.
    else if (asked.current && isFocusFree()) editButton.current?.focus({ preventScroll: true });
    asked.current = false;
  }, [editing]);
  // He had only opened the field, and changed nothing.
  useEffect(() => setDraft((words) => (words === goal ? null : words)), []);

  const save = async (words: string, plan: boolean) => {
    const ultimateGoal = words.trim();
    if (!ultimateGoal || busy) return;
    setBusy(() => (plan ? "plan" : "save"));
    const res = await act(
      async () => {
        const saved = await rpc.call("updateProjectProfile", { projectId, ultimateGoal });
        if (!plan) return { ...saved, planSummary: null, status: "saved" };
        return await rpc.call("startGoalAutopilot", { projectId, autoEnhance: true, autoBreakdown: true });
      },
      {
        failed: plan ? NOT_PLANNED : NOT_SAVED,
        done: ({ planSummary, status }) =>
          status === "waits"
            ? `${ar ? arabic`حُفظ هدفك.` : "Your goal is saved."} ${PLANNED_TOMORROW[locale]}`
            : planSummary && planSummary.createdTasks > 0
            ? ar
              ? arabic`حُفظ هدفك. خطّط فريقك ${countOf(planSummary.createdTasks, ar, { one: arabic`عملاً جديداً`, two: arabic`عملين جديدين`, few: arabic`أعمال جديدة`, many: arabic`عملاً جديداً`, hundred: arabic`عمل جديد`, en: ["", ""] })}${asksFirst ? arabic`، ويبدأ كل عمل بإذنك` : arabic` ويبدأ الآن`}.`
              : `Your goal is saved. Your team planned ${planSummary.createdTasks} new tasks${asksFirst ? ", and each one starts when you say so" : " and starts now"}.`
            : plan
              ? ar
                ? arabic`حُفظ هدفك. يدرسه مديرك${asksFirst ? arabic`، ويبدأ كل عمل بإذنك` : arabic`، ثم يبدأ الفريق`}.`
                : `Your goal is saved. Your manager studies it, ${asksFirst ? "and each task starts when you say so" : "then the team starts"}.`
              : ar ? arabic`حُفظ الهدف.` : "The goal is saved.",
      },
    );
    setBusy(() => null);
    if (!res) return;
    const became = res.snapshot.projects.find((p) => p.projectId === projectId)?.ultimateGoal ?? ultimateGoal;
    setOwn(() => (plan && became.trim() !== ultimateGoal ? { text: ultimateGoal, became } : null));
    setBefore(() => (plan && goal.trim() && goal !== became ? { text: goal, became } : null));
    // He sees that his words were taken, also those that the short form leaves out.
    if (plan) setOpen(true);
    asked.current = editing;
    // What he wrote meanwhile stays.
    setDraft((now) => (now === null || now === words ? null : now));
    if (document.activeElement === document.body) editButton.current?.focus();
  };

  if (editing) {
    return (
      <form
        ref={form}
        className="cc-goal"
        onSubmit={(e) => {
          e.preventDefault();
          void save(text, true);
        }}
      >
        <textarea
          ref={field}
          className="cc-field cc-goal-field"
          rows={4}
          value={text}
          readOnly={busy !== null}
          maxLength={FIELD_LIMITS.projectGoal}
          dir={typedTextDir(text, locale)}
          aria-label={ar ? arabic`هدف المشروع` : "The goal of the project"}
          placeholder={ar ? arabic`ماذا تريد أن يصبح هذا المشروع؟ اكتب بكلماتك، وفريقك يرتّبها.` : "What should this project become? Your own words are fine."}
          onChange={(e) => {
            const words = e.target.value;
            setDraft(() => words);
          }}
          onKeyDown={(e) => {
            if (!(e.ctrlKey || e.metaKey) || e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void save(text, true);
          }}
        />
        <LimitNote value={text} max={FIELD_LIMITS.projectGoal} ar={ar} />
        <button type="submit" className="cc-answer-btn cc-answer-main" disabled={busy !== null || !text.trim()}>
          {busy === "plan" ? (ar ? arabic`يخطّط فريقك…` : "Your team is planning…") : goal.trim() ? (ar ? arabic`احفظ وخطّط` : "Save and plan") : ar ? arabic`ابدأ` : "Start"}
        </button>
        {goal.trim() ? (
          <>
            <p className="cc-owner-card-note">{ar ? arabic`يعدّل مديرك الخطة بحسب هدفك.` : "Your manager changes the plan to fit your goal."}</p>
            <div className="cc-home-links">
              <button
                type="button"
                className="cc-quiet-btn"
                disabled={busy !== null}
                onClick={() => {
                  asked.current = true;
                  setDraft(() => null);
                }}
              >
                {ar ? arabic`إلغاء` : "Cancel"}
              </button>
            </div>
          </>
        ) : null}
      </form>
    );
  }

  const gist = goalGist(goal);
  const whole = markdownToPlainText(goal);
  // The short form ends like a text that goes on.
  const shown = open ? goal.trim() : gist === whole ? gist : `${gist.replace(/[.。…]$/u, "")}…`;
  return (
    <div className="cc-goal">
      <p className="cc-owner-card-note" dir={resolveTextDir(shown, locale)}>
        {shown}
      </p>
      <div className="cc-home-links">
        {gist !== whole ? (
          <button type="button" className="cc-quiet-btn" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            {open ? (ar ? arabic`أقل` : "Less") : ar ? arabic`اقرأ كله` : "Read all of it"}
          </button>
        ) : null}
        {own && own.became === goal ? (
          <button type="button" className="cc-quiet-btn" disabled={busy !== null} onClick={() => void save(own.text, false)}>
            {ar ? arabic`أعد نصي` : "Back to my text"}
          </button>
        ) : before && before.became === goal ? (
          <button type="button" className="cc-quiet-btn" disabled={busy !== null} onClick={() => void save(before.text, false)}>
            {ar ? arabic`أعد الهدف السابق` : "Back to the goal before"}
          </button>
        ) : null}
        <button ref={editButton} type="button" className="cc-quiet-btn" onClick={() => {
          asked.current = true;
          setDraft(() => goal);
        }}>
          {ar ? arabic`عدّل` : "Change"}
        </button>
      </div>
    </div>
  );
}
