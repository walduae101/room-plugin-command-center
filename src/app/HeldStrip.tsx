import { useEffect, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { UNDO_MS, type HeldAction, type HeldActionKind } from "../shared/held-action";
import type { BoardLocale } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { heldErrorText, UNDO_FAILED, type OwnerText } from "./owner-errors";
import { markTakenBack } from "./pressed-cards";
import { applySnapshot } from "./store";
import { isolated, keptState, useKept, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

/** What he pressed, in front of what it was about. */
const PRESSED: Record<HeldActionKind, OwnerText> = {
  answer: { ar: arabic`إجابتك`, en: "Your answer" },
  solution: { ar: arabic`إجابتك`, en: "Your answer" },
  approve: { ar: arabic`اعتمدت`, en: "Approved" },
  changes: { ar: arabic`طلبت تعديلاً على`, en: "You asked for changes to" },
  done: { ar: arabic`أنهيت`, en: "Done" },
  step_done: { ar: arabic`أنهيت`, en: "Done" },
  hand_over: { ar: arabic`سلّمت للفريق`, en: "Given to the team" },
  to_manager: { ar: arabic`يقرر المدير`, en: "The manager decides" },
  hand_back: { ar: arabic`أعدت إلى الفريق`, en: "Given back to the team" },
  delete_task: { ar: arabic`حذفت`, en: "Deleted" },
  new_project: { ar: arabic`مشروع جديد`, en: "New project" },
  give_order: { ar: arabic`صدر أمرك`, en: "Your order" },
};

const CREATING: OwnerText = { ar: arabic`يُنشأ الآن`, en: "Creating" };

/** The reason says itself whether the same press can help: a question that is gone stays gone. */
const TRY_AGAIN = /حاول|جرّب|\btry\b.*\bagain\b/i;

/** What became of a press that is done at once. `undoKey`: the matter he put off, which he can have back. */
type Told = { said: OwnerText; undoKey?: string; at: number };
/** The strip of the page he is on says it, as long as it shows what he can take back. */
export const useTold = () => useKept<Told | null>("told in the strip", null);

/** An Undo of his that got no answer: whether it came in time is asked until it is known. */
const ASK_AGAIN_MS = 3_000;
export const useUnanswered = () => useKept<HeldAction | null>("undo without an answer", null);

/** The order whose own card shows it and takes it back. */
export const useOrderOnCard = () => useKept<string | null>("order on a card", null);

const carriedOut = (label: string): OwnerText => ({
  ar: arabic`نُفّذ هذا قبل أن يصل تراجعك: ${isolated(label)}`,
  en: `This was carried out before your Undo arrived: ${isolated(label)}`,
});

const pressOf = (act: HeldAction) => `${act.key} ${act.createdAt}`;

/** Until when he can take it back, by the clock of this window. Kept, because every page has a strip of its own. */
function endOf(act: HeldAction, boardTime: number, now: number): number {
  const place = `undo until ${pressOf(act)}`;
  if (!keptState.has(place)) keptState.set(place, now + UNDO_MS - Math.max(0, boardTime - act.createdAt));
  return keptState.get(place) as number;
}

/** Runs once from where it stood when it appeared. A newer board must not make it run faster. */
export function TimeLeft({ ms }: { ms: number }) {
  const [gone] = useState(UNDO_MS - ms);
  return <span className="cc-held-bar-fill" style={{ animationDelay: `${-Math.round(gone)}ms` }} aria-hidden="true" />;
}

/**
 * The line over the bottom of every page: what he has just pressed, as long as he can take it back.
 * After that it shows what did not work, and the project that is being made.
 */
export function HeldStrip({
  acts,
  boardTime,
  locale,
  onTakenBack,
  isOnCard = false,
}: {
  /** The oldest first, as the board lists them. */
  acts: readonly HeldAction[];
  /** When the server wrote this board, by the clock that also stamps the acts. */
  boardTime: number;
  locale: BoardLocale;
  onTakenBack: (act: HeldAction) => void;
  /** The card around it says already what he pressed. */
  isOnCard?: boolean;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [busy, setBusy] = useState(false);
  const [, look] = useState(0);
  const [told, setTold] = useTold();
  const [unanswered, setUnanswered] = useUnanswered();

  const now = performance.now();
  const left = (held: HeldAction) => endOf(held, boardTime, now) - now;

  const newest = (wanted: (held: HeldAction) => boolean) => [...acts].reverse().find(wanted);
  const open = newest((held) => held.state === "held" && left(held) > 0);
  const failed = newest((held) => held.state === "failed");
  const creating = newest((held) => held.kind === "new_project" && held.state !== "failed");
  const latest = told && told.at + UNDO_MS > now && !(open && endOf(open, boardTime, now) - UNDO_MS > told.at) ? told : null;
  const shown = latest || unanswered ? undefined : (open ?? failed ?? creating);
  const shownPress = unanswered ? `asks ${unanswered.key}` : latest ? `told ${latest.at}` : shown ? pressOf(shown) : null;
  const openFor = latest ? latest.at + UNDO_MS - now : open ? left(open) : null;
  // It comes up where his answer may have stood. The second tap of a double tap does not take that back.
  const settled = useSettled(shownPress ?? "");

  useEffect(() => {
    if (openFor === null) return;
    const timer = setTimeout(() => look((n) => n + 1), openFor);
    return () => clearTimeout(timer);
  }, [latest ? shownPress : open && pressOf(open)]);

  const run = async <T extends object>(call: () => Promise<T>, failed?: OwnerText): Promise<T | null> => {
    setBusy(true);
    const res = await act(call, { failed });
    setBusy(false);
    return res;
  };

  useEffect(() => {
    if (!unanswered) return;
    let timer = setTimeout(ask, ASK_AGAIN_MS);
    let isOver = false;
    async function ask() {
      const res = await rpc.call("undoOwnerAction", { key: unanswered!.key }).catch(() => null);
      if (isOver) return;
      if (!res) {
        timer = setTimeout(ask, ASK_AGAIN_MS);
        return;
      }
      if (res.undone) markTakenBack(unanswered!.key);
      applySnapshot(res.snapshot);
      setUnanswered(() => null);
      if (res.undone) onTakenBack(unanswered!);
      else setTold(() => ({ said: carriedOut(unanswered!.label), at: performance.now() }));
    }
    return () => {
      isOver = true;
      clearTimeout(timer);
    };
  }, [unanswered]);

  /** Something newer about the same matter is not what he wanted back. */
  const isReplaced = Boolean(unanswered && acts.some((held) => held.key === unanswered.key && pressOf(held) !== pressOf(unanswered)));
  useEffect(() => {
    if (isReplaced) setUnanswered(() => null);
  }, [isReplaced]);

  const takeBack = async (held: HeldAction) => {
    setBusy(true);
    // The line itself says when it got no answer, and asks again.
    const res = await rpc.call("undoOwnerAction", { key: held.key }).catch(() => null);
    setBusy(false);
    if (!res) return setUnanswered(() => held);
    if (res.undone) markTakenBack(held.key);
    applySnapshot(res.snapshot);
    if (res.undone) onTakenBack(held);
    else toast.info(ar ? arabic`بدأ تنفيذ ذلك بالفعل، فلم يعد التراجع ممكناً.` : "This has already begun, so it cannot be taken back.");
  };

  const bringBack = async (key: string) => {
    const res = await run(() => rpc.call("remindMeLater", { key, until: null }), UNDO_FAILED);
    if (!res) return;
    setTold(() => null);
    onTakenBack({ key, kind: "answer", state: "held", projectId: null, label: "", error: null, createdAt: 0 });
  };

  /** Words for a project that he has: the server says in a whole sentence where they go. */
  const isSentence = shown?.kind === "new_project" && shown.projectId !== null;
  const label = shown && isOnCard ? (
    shown === open ? (
      <span className="cc-held-text cc-held-sentence">{ar ? arabic`يصل إلى فريقك بعد ثوانٍ` : "Reaches your team in a few seconds"}</span>
    ) : null
  ) : shown ? (
    <span className={isSentence ? "cc-held-text cc-held-sentence" : "cc-held-text"}>
      {isSentence ? null : `${(shown === open || shown === failed ? PRESSED[shown.kind] : CREATING)[locale]}: `}
      <OwnDir>{shown.label}</OwnDir>
    </span>
  ) : null;

  return (
    <div className="cc-held" role="status" onClickCapture={settled}>
      {unanswered ? (
        <div key={shownPress} className="cc-held-row">
          <span className="cc-held-text">
            {ar ? arabic`لم يصل تراجعك بعد، ونعيد المحاولة: ` : "Your Undo has not arrived yet. Trying again: "}
            <OwnDir>{unanswered.label}</OwnDir>
          </span>
        </div>
      ) : latest ? (
        <div key={shownPress} className="cc-held-row">
          <span className="cc-held-text">{latest.said[locale]}</span>
          {latest.undoKey ? (
            <button type="button" className="cc-quiet-btn" disabled={busy} onClick={() => void bringBack(latest.undoKey!)}>
              {ar ? arabic`تراجع` : "Undo"}
            </button>
          ) : null}
          <TimeLeft ms={openFor!} />
        </div>
      ) : shown ? (
        <div key={shownPress} className="cc-held-row">
          {shown === failed ? (
            <>
              <span className="cc-held-words">
                {label}
                <span className="cc-held-reason">{heldErrorText(failed.error, ar)}</span>
              </span>
              <span className="cc-held-actions">
                {TRY_AGAIN.test(heldErrorText(failed.error, ar)) ? (
                  <button
                    type="button"
                    className="cc-quiet-btn"
                    disabled={busy}
                    onClick={() => void run(() => rpc.call("repeatOwnerAction", { key: failed.key }))}
                  >
                    {ar ? arabic`حاول مرة أخرى` : "Try again"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="cc-round-btn"
                  disabled={busy}
                  aria-label={ar ? arabic`إخفاء` : "Hide"}
                  onClick={() => void run(() => rpc.call("undoOwnerAction", { key: failed.key }))}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </span>
            </>
          ) : (
            <>
              {label}
              {shown === open ? (
                <button type="button" className="cc-quiet-btn" disabled={busy} onClick={() => void takeBack(open)}>
                  {ar ? arabic`تراجع` : "Undo"}
                </button>
              ) : null}
            </>
          )}
          {shown === open ? <TimeLeft ms={openFor!} /> : null}
        </div>
      ) : null}
    </div>
  );
}
