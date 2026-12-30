import { useEffect, type ReactNode } from "react";
import { UNDO_MS } from "../shared/held-action";
import { isSameSetting, type Press, type Touches } from "../shared/press-order";
import type { BoardLocale, BoardSnapshot } from "../shared/ui-model";
import { TimeLeft } from "./HeldStrip";
import { NOT_SAVED, ownerErrorText, UNDO_FAILED, type OwnerText } from "./owner-errors";
import { applySnapshot } from "./store";
import { toast } from "./toast";
import { keptState, useKept, useSettled } from "./ui";
import { arabic } from "../shared/arabic";

/** `hadCounted`: what he took back was in use already. */
type Answer = { snapshot?: BoardSnapshot; hadCounted?: true };

/** What he changed last, with the call that brings the old value back. `failed`: that has been tried in vain. */
type LastChange = { at: string; touches: Touches; back: (press: Press) => Promise<Answer>; until: number; failed?: boolean };
const LAST = "the setting he changed last";
/** By setting: his last press there, and what is to be said about it. */
type Words = Record<string, { press: number; text?: string; failed?: boolean }>;
const WORDS = "what the settings say";
const ON_THE_WAY = "the settings that are being saved";

/** A change waits for those before it on other settings, but not longer than this: one of them may hang. */
const PATIENCE_MS = 3_000;
/** After this he reads that no answer came. One that comes later still counts, unless he has pressed there again. */
const NO_ANSWER_MS = 20_000;
/** What is saved within this time needs no word before "saved". */
const SILENT_MS = 1_000;

/** The server tells the presses of this page from those of another one by it. */
const WINDOW = `${Date.now()} ${Math.random()}`;
let presses = 0;

type OnTheWay = { touches: Touches; ended: Promise<unknown> };
const onTheWay = () => (keptState.get(ON_THE_WAY) as readonly OnTheWay[] | undefined) ?? [];

/**
 * Ends when nothing earlier is on its way: on the same setting after its answer, or after nobody waits for one any
 * more, on others after some seconds at most. When he leaves the page all go out, in the order of his presses.
 */
function mayFollow(touches: Touches, before: readonly OnTheWay[]): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const go = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", go);
      window.removeEventListener("pagehide", go);
      resolve();
    };
    const end = (some: readonly OnTheWay[]) => Promise.all(some.map((s) => s.ended));
    const patience = new Promise<void>((over) => (timer = setTimeout(over, PATIENCE_MS)));
    void Promise.all([end(before.filter((s) => isSameSetting(s.touches, touches))), Promise.race([end(before), patience])]).then(go, go);
    document.addEventListener("visibilitychange", go);
    window.addEventListener("pagehide", go);
    if (document.visibilityState === "hidden") go();
  });
}

/** Changes of one setting never overtake each other: each starts from the board that the one before it has left. */
function inTurn<T>(touches: Touches, run: () => Promise<T>): Promise<T> {
  const before = onTheWay();
  const ended = before.length > 0 ? mayFollow(touches, before).then(run) : run();
  const mine: OnTheWay = { touches, ended };
  const leave = () => keptState.set(ON_THE_WAY, onTheWay().filter((s) => s !== mine));
  keptState.set(ON_THE_WAY, [...before, mine]);
  void ended.then(leave, leave);
  return ended;
}

function orNoAnswer<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Saving timed out")), NO_ANSWER_MS);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}

/**
 * Settings are saved with the press and can be taken back for some seconds. `at` names the setting: what
 * went wrong is said beside the `Setting` of that name. The calls hand `press` on, so that the server knows
 * which one was his last.
 */
export function useSavedSetting(locale: BoardLocale) {
  const ar = locale === "ar";
  const [, setLast] = useKept<LastChange | null>(LAST, null);
  const [, setWords] = useKept<Words>(WORDS, {});

  const carryOut = <A extends Answer>(
    { at, touches, otherwise }: { at: string; touches: Touches; otherwise: OwnerText },
    call: (press: Press) => Promise<A>,
    /** What he can take back after this answer. Without an answer it did not work. */
    offer: (answer: A | null) => Omit<LastChange, "until"> | null,
  ): Promise<true | null> => {
    const n = ++presses;
    /** Only his last press on a setting has a word there. */
    const say = (word: Omit<Words[string], "press"> = {}) => setWords((was) => ((was[at]?.press ?? 0) > n ? was : { ...was, [at]: { press: n, ...word } }));
    const end = (answer: A | null) => {
      // What he pressed after it is the last change, also while that is still on its way.
      if (n !== presses) return;
      const change = offer(answer);
      setLast(() => change && { ...change, until: performance.now() + UNDO_MS });
    };
    // Only the last change can be taken back, and that is this one now.
    setLast(() => null);
    say();
    const slow = setTimeout(() => say({ text: ar ? arabic`لم يُحفظ بعد…` : "Not saved yet…" }), SILENT_MS);
    const send = async (): Promise<true> => {
      const answer = await call({ window: WINDOW, n, touches: [...touches] });
      if (answer.snapshot) applySnapshot(answer.snapshot);
      if (answer.hadCounted) {
        toast.info(
          ar
            ? arabic`عاد الإعداد كما كان، لكن اختيارك كان قد سرى قبل التراجع، وقد يكون عمل كان ينتظرك قد اعتُمد بالفعل.`
            : "The setting is back as it was, but your choice had already taken effect, so work that waited for you may have been approved already.",
          { duration: 15_000 },
        );
      }
      clearTimeout(slow);
      say();
      end(answer);
      return true;
    };
    return inTurn(touches, () =>
      orNoAnswer(send()).catch((err: unknown) => {
        clearTimeout(slow);
        console.warn("[executive-center]", err);
        say({ text: ownerErrorText(err, otherwise, ar), failed: true });
        end(null);
        return null;
      }),
    );
  };

  return {
    /**
     * `back` gets the answer of `call`, once that has worked. Null when nothing can bring the old value back.
     * `touches`: what is changed when other names change it as well.
     */
    save: <A extends Answer>(
      at: string,
      call: (press: Press) => Promise<A>,
      back: ((answer: A, press: Press) => Promise<Answer>) | null,
      { touches = [at], otherwise = NOT_SAVED }: { touches?: Touches; otherwise?: OwnerText } = {},
    ): Promise<true | null> =>
      carryOut({ at, touches, otherwise }, call, (answer) => answer && back && { at, touches, back: (press) => back(answer, press) }),
    takeBack: ({ until: _, ...change }: LastChange): void =>
      void carryOut({ ...change, otherwise: UNDO_FAILED }, change.back, (answer) => (answer ? null : { ...change, failed: true })),
  };
}

/** A setting, and under it that it is not saved yet or why it could not be. The quick search leads to it by its name. */
export function Setting({ at, children }: { at: string; children: ReactNode }) {
  const [words, setWords] = useKept<Words>(WORDS, {});
  // Whoever comes back to the page later does not find an old failure there.
  useEffect(() => () => setWords((was) => (was[at]?.failed ? { ...was, [at]: { press: was[at].press } } : was)), [at]);
  const word = words[at];
  return (
    <div className="cc-setting" data-setting={at}>
      {children}
      {word?.text ? (
        <p className={word.failed ? "cc-setting-failed" : "cc-owner-card-note"} role={word.failed ? "alert" : "status"}>
          {word.text}
        </p>
      ) : null}
    </div>
  );
}

/** The line in the foot of the page: the setting he has just changed, as long as he can take it back. */
export function SavedStrip({ locale }: { locale: BoardLocale }) {
  const ar = locale === "ar";
  const { takeBack } = useSavedSetting(locale);
  const [last, setLast] = useKept<LastChange | null>(LAST, null);
  const left = last ? last.until - performance.now() : 0;
  const settled = useSettled(left > 0 ? String(last?.until) : "");

  useEffect(() => {
    if (!last) return;
    const timer = setTimeout(() => setLast((now) => (now === last ? null : now)), left);
    return () => clearTimeout(timer);
  }, [last]);

  return (
    <div className="cc-held" role="status" onClickCapture={settled}>
      {last && left > 0 ? (
        <div key={last.until} className="cc-held-row">
          <span className="cc-held-text">{last.failed ? (ar ? arabic`لم يتم التراجع.` : "Not undone.") : ar ? arabic`حُفظ.` : "Saved."}</span>
          <button type="button" className="cc-quiet-btn" onClick={() => takeBack(last)}>
            {ar ? arabic`تراجع` : "Undo"}
          </button>
          <TimeLeft ms={left} />
        </div>
      ) : null}
    </div>
  );
}
