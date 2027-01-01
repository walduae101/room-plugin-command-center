import { useId, useLayoutEffect, useRef, useState } from "react";
import { experimental_VoiceInputTextarea as VoiceInputTextarea, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import { ownerGateReason, type ConfirmedMatter } from "../shared/governance-policy";
import { heldKey, type HeldAction } from "../shared/held-action";
import { isolated } from "../shared/isolated";
import { withoutPutOff } from "../shared/owner-answer-intent";
import { findOwnerGate } from "../shared/owner-gates";
import { ownerGateOf, type OwnerQueueItem } from "../shared/owner-queue";
import { resolveTextDir, typedTextDir, taskName, type BoardLocale, type BoardSnapshot, type TaskItem } from "../shared/ui-model";
import { boardAction, holdAct } from "./board-action";
import { isByFinger } from "./focus";
import { HeldStrip } from "./HeldStrip";
import { LimitNote } from "./LimitNote";
import { NOT_APPROVED, NOT_SENT, NOT_STOPPED, type OwnerText } from "./owner-errors";
import { useStep } from "./page-steps";
import { requestChanges, startTask } from "./StartWait";
import { useKept, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

type ReviewItem = Extract<OwnerQueueItem, { kind: "review" }>;

/** His word on one piece of work, from the first letter until it is carried out. */
type Reply = {
  open: "words" | "changes" | "message" | null;
  /** Goes with his approval. */
  note: string;
  /** What should change, in his own words. */
  feedback: string;
  /** The ready reasons that he has chosen, by their place in `REASONS`. */
  reasons: readonly number[];
  /** For the agent that is working on it. */
  message: string;
  /** Sent, and perhaps taken back: until it is carried out his words are not used up. */
  sent: { kind: "approve" | "changes"; at: number } | null;
};

const NO_REPLY: Reply = { open: null, note: "", feedback: "", reasons: [], message: "", sent: null };

/** Which of his words each form holds, and how many. */
const FORM = {
  words: { holds: "note", limit: FIELD_LIMITS.approvalNote },
  changes: { holds: "feedback", limit: FIELD_LIMITS.changeRequest },
  message: { holds: "message", limit: FIELD_LIMITS.steering },
} as const;

/** What he asks for most often. One press is enough, and he can add his own words. */
const REASONS: Record<BoardLocale, readonly string[]> = {
  ar: [arabic`لا يعمل عندي`, arabic`الشكل لا يعجبني`, arabic`النص يحتاج تصحيحاً`, arabic`ليس ما طلبته`],
  en: ["It does not work for me", "I do not like how it looks", "The text needs corrections", "It is not what I asked for"],
};

/** Outlives the panel, so that closing it loses nothing. By task, so that no word leaves with another one. */
export const useReply = (taskId: string) => useKept<Reply>(`reply to ${taskId}`, NO_REPLY);

/** What he asks the team to change: the reasons that he has chosen, and his own words on a line of their own. */
export const wantedChange = ({ reasons = [], feedback }: Pick<Reply, "reasons" | "feedback">, locale: BoardLocale): string =>
  [...reasons.map((place) => REASONS[locale][place]), feedback.trim()].filter(Boolean).join("\n");

/** Why this work is not simply approved. */
const MISSING: Record<"proof" | "held" | "unchecked" | "unfinished", OwnerText> = {
  proof: {
    ar: arabic`لم يرفق الفريق ما يثبت أن هذا العمل تم.`,
    en: "The team attached nothing that proves this work.",
  },
  held: {
    ar: arabic`ما زال شيء ناقصاً في هذا العمل أو لم يجتز فحصه.`,
    en: "Something in this work is still missing or did not pass its check.",
  },
  unchecked: {
    ar: arabic`لم يراجع المدير هذا العمل بعد.`,
    en: "The manager has not checked this work yet.",
  },
  unfinished: {
    ar: arabic`لم ينتهِ الفريق من هذا العمل بعد.`,
    en: "The team has not finished this work yet.",
  },
};

/** The start of his words, as the board would repeat them. */
const startOf = (words: string) => words.replace(/\s+/g, " ").trim().slice(0, 60);

/** What he has pressed about this work. Another strip shows the rest. */
function actsAbout(board: BoardSnapshot, taskId: string): HeldAction[] {
  const idsOf = (rows: readonly { id: string; taskId: string | null }[] = []) =>
    rows.filter((row) => row.taskId === taskId).map((row) => row.id);
  const keys = new Set<string>([
    heldKey.review(taskId),
    heldKey.ownStep(taskId),
    heldKey.task(taskId),
    ...idsOf(board.subtasks).map(heldKey.step),
    ...idsOf(board.decisions).map(heldKey.answer),
    ...idsOf(board.escalations).map(heldKey.solution),
    ...idsOf(board.takeoverSessions).map(heldKey.handBack),
  ]);
  return (board.heldActions ?? []).filter((act) => keys.has(act.key));
}

type FootButton = { label: string; note?: string; bright?: boolean; quiet?: boolean; disabled?: boolean; onPress: () => void };

/**
 * Keeps its place under the details of a task: what he can still take back, and what he can do now. Finished
 * work waits for his answer: it approves only what he has seen, and unfinished or unproven work only with a
 * word of his. He writes to work that is running or stops it, and starts what rests.
 */
export function ReviewFoot({
  task,
  item,
  start = null,
  board,
  locale,
  onShowNew,
}: {
  task: TaskItem;
  /** The work, when it waits for his answer. */
  item: ReviewItem | null;
  /** He may start this work, and nothing above offers it already. With `onBack` he has pressed that elsewhere. */
  start?: { label: string; force: boolean; note?: string; onBack?: () => void } | null;
  board: BoardSnapshot;
  locale: BoardLocale;
  /** Brings the result in front of him again. */
  onShowNew: () => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const fieldId = useId();
  const [reply, setReply] = useReply(task.id);
  const [looked, setLooked] = useKept(`looked at ${task.id}`, "");
  /** What he is asked about once more. */
  const [asking, setAsking] = useState<"answer" | "stop" | "start" | null>(null);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  /** The server found nothing that proves the work, whatever this board still shows. */
  const [unproven, setUnproven] = useState(false);
  /** The agent has his message. */
  const [arrived, setArrived] = useState(false);
  const frame = useRef<HTMLElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const acts = actsAbout(board, task.id);
  const press = acts.find(({ key }) => key === heldKey.review(task.id));
  const onItsWay = acts.some(({ key, state }) => state !== "failed" && (key === heldKey.review(task.id) || key === heldKey.task(task.id)));
  const reports = board.evidence.filter((e) => e.taskId === task.id);
  const isAgents = task.ownerKind === "agent";
  const running = isAgents && task.stage === "doing";
  const finished = isAgents && task.stage === "done";

  // The card of the first page keeps the same mark in the same place: what he saw on one he saw on both.
  const result =
    item && JSON.stringify([task.reviewLaneEnteredAt, task.criticVerdict, task.criticSummary, reports.map((e) => e.id).sort()]);
  const shownOnce = useRef(false);
  useLayoutEffect(() => {
    if (result === null || shownOnce.current) return;
    shownOnce.current = true;
    setLooked(() => result);
  }, [result]);
  const changed = result !== null && shownOnce.current && looked !== result;

  const form = task.stage === "done" && reply.open === "words" ? null : reply.open;
  const { holds, limit } = FORM[form ?? "words"];
  // What a page from before an update has kept knows no message and no reasons.
  const words = reply[holds] ?? "";
  const reasons = reply.reasons ?? [];
  /** What goes out when he sends it. */
  const text = form === "changes" ? wantedChange(reply, locale) : words.trim();
  /** So much room the chosen reasons leave him. */
  const left = form === "changes" ? limit - wantedChange({ reasons, feedback: "" }, locale).length - 1 : limit;
  const setWords = (text: string) => setReply((was) => ({ ...was, [holds]: text }));

  // The work stopped or finished while he was writing to it: his words go to the team as a change.
  useLayoutEffect(() => {
    if (reply.open !== "message" || running || busy) return;
    setReply((was) => {
      const taken = was.message.trim() !== "" && was.feedback.trim() === "";
      return { ...was, open: taken ? "changes" : null, ...(taken ? { feedback: was.message, message: "" } : {}) };
    });
  });

  const isOrder = form === "changes" || form === "message";
  const missing =
    isOrder
      ? null
      : task.stage !== "review"
        ? "unfinished"
        : task.reviewLane !== "owner"
          ? "unchecked"
          : unproven || (reports.length === 0 && task.ownerKind !== "human")
            ? "proof"
            : !item || item.held ? "held" : null;
  // Work that goes back reaches nobody. What he writes is an order all the same, and a "no" in it takes no
  // question away from what he approves.
  const about = isOrder ? null : (item ?? ({ kind: "review", task } as ReviewItem));
  const mattersOf = (...found: ConfirmedMatter[]) => [...new Set(found)].filter((matter) => matter !== "none");
  const matters = mattersOf(about ? ownerGateOf(about) : "none", findOwnerGate(withoutPutOff(text), "answer"));
  const startMatters = start ? mattersOf(startMatter(task)) : [];
  /** Which question stands there, if any. It goes away with what it was about. */
  const question =
    start?.onBack ? "start" : asking === "stop" ? running && "stop" : asking === "start" ? start !== null && "start" : asking === "answer" && matters.length > 0 && !changed && "answer";

  // Not on its way any more: it was carried out, or everything stands there again as he left it.
  useLayoutEffect(() => {
    if (!reply.sent || press || busy) return;
    const { kind, at } = reply.sent;
    const carriedOut =
      kind === "approve"
        ? task.stage === "done"
        : reports.some((e) => e.createdAt >= at && startOf(e.summary.slice(e.summary.indexOf(":") + 1)).startsWith(startOf(wantedChange(reply, locale))));
    setReply((was) => ({
      ...was,
      sent: null,
      open: carriedOut || !(item || finished) ? null : was.open,
      ...(carriedOut ? (kind === "approve" ? { note: "" } : { feedback: "", reasons: [] }) : {}),
    }));
  });

  const openedBefore = useRef(reply.open);
  useLayoutEffect(() => {
    if (reply.open && reply.open !== openedBefore.current) {
      // On a phone the keyboard would cover the ready reasons before he has seen them.
      const byFinger = reply.open === "changes" && isByFinger();
      (byFinger ? frame : field).current?.focus();
    }
    openedBefore.current = reply.open;
  }, [reply.open]);

  const askedElsewhere = start?.onBack !== undefined;
  useLayoutEffect(() => {
    if (askedElsewhere) frame.current?.focus();
  }, [askedElsewhere]);

  // The button he pressed waits for the server or gives way to another. The keyboard stays here all the same.
  const hadFocus = frame.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    if (hadFocus && document.activeElement?.matches("body, :disabled")) frame.current?.focus({ preventScroll: true });
  });

  const open = (next: Reply["open"]) => {
    setAsking(null);
    setArrived(false);
    setReply((was) => ({ ...was, open: next }));
  };
  const askedOnce = () => {
    setAsking(null);
    start?.onBack?.();
  };
  const goBack = () => (question ? askedOnce() : open(null));
  const stays = listening || busy;
  // What he has sent is out of sight until it is carried out or he takes it back.
  const writes = form !== null && !onItsWay;
  const asks = Boolean(question) && !onItsWay;
  useStep(writes, () => !stays && open(null));
  useStep(asks, () => !stays && askedOnce());

  const answer = async (kind: "approve" | "changes") => {
    // Before the answer is here, so that his words are used up also when he closes the panel meanwhile.
    setReply((was) => ({ ...was, sent: { kind, at: board.updatedAt } }));
    const outcome =
      kind === "changes"
        ? (await requestChanges(rpc, task.id, text, ar)) && "held"
        : await holdAct(rpc, { kind, id: task.id, ...(text ? { note: text } : {}) }, ar, NOT_APPROVED);
    if (outcome) setAsking(null);
    setUnproven(outcome === "no_proof");
    if (outcome !== "held") {
      setReply((was) => ({ ...was, sent: null, open: outcome === "no_proof" ? "words" : was.open }));
    }
  };
  const write = async () => {
    const res = await act(() => rpc.call("steerRunningTask", { taskId: task.id, message: text }), { failed: NOT_SENT });
    if (!res) return;
    setAsking(null);
    setArrived(true);
    setReply((was) => ({ ...was, open: null, message: "" }));
  };
  const send = () => (form === "message" ? write() : answer(form === "changes" ? "changes" : "approve"));
  const during = async (does: () => Promise<unknown>) => {
    setBusy(true);
    await does();
    setBusy(false);
  };
  /** His 5 matters are asked about once more, and nothing else is. */
  const decide = () => (matters.length === 0 || question ? void during(send) : setAsking("answer"));
  const begin = () =>
    startMatters.length === 0 || question
      ? void during(async () => {
          await startTask(rpc, task.id, ar, { force: start!.force, asked: true });
          askedOnce();
        })
      : setAsking("start");
  const stop = () =>
    void during(async () => {
      await act(() => rpc.call("stopTaskAgent", { taskId: task.id }), { failed: NOT_STOPPED });
      setAsking(null);
    });

  const onceMore = ar ? arabic`نسألك مرة ثانية قبل التنفيذ` : "We ask you once more before it happens";
  const asksAgain = matters.length === 0 ? undefined : onceMore;
  const back: FootButton = { label: ar ? arabic`رجوع` : "Back", onPress: goBack };
  const yes: FootButton = { label: ar ? arabic`نعم، نفّذه` : "Yes, do it", bright: true, onPress: decide };
  const approve: FootButton = {
    label: ar ? arabic`اعتمد العمل` : "Approve the work",
    // Words he wrote and did not send stand in front of him again before they go out.
    ...(missing || words.trim() ? { onPress: () => open("words") } : { note: asksAgain, onPress: decide }),
    bright: !missing,
  };
  const approveSo: FootButton = {
    label: missing ? (ar ? arabic`اعتمده رغم ذلك` : "Approve it anyway") : ar ? arabic`اعتمده` : "Approve it",
    note: asksAgain,
    bright: !missing,
    disabled: listening || (missing !== null && !words.trim()),
    onPress: decide,
  };
  const askChanges: FootButton = { label: ar ? arabic`اطلب تعديلاً` : "Ask for changes", bright: missing !== null && !changed, onPress: () => open("changes") };
  const sendWords: FootButton = {
    label: form === "message" ? (ar ? arabic`أرسل` : "Send") : ar ? arabic`أرسل للفريق` : "Send to the team",
    note: asksAgain,
    bright: true,
    disabled: listening || !text,
    onPress: decide,
  };
  const showNew: FootButton = {
    label: ar ? arabic`أرِني الجديد` : "Show me what is new",
    bright: true,
    onPress: () => {
      setAsking(null);
      setUnproven(false);
      setLooked(() => result ?? "");
      onShowNew();
    },
  };
  const writeTo: FootButton = { label: ar ? arabic`اكتب له` : "Write to it", onPress: () => open("message") };
  const askStop: FootButton = { label: ar ? arabic`أوقفه` : "Stop it", quiet: true, onPress: () => setAsking("stop") };
  const startIt: FootButton = {
    label: start?.label ?? "",
    note: startMatters.length === 0 ? start?.note : onceMore,
    bright: start?.force,
    onPress: begin,
  };
  // An answer that counts never stands where he has just pressed: a second tap there agrees to nothing.
  const pair = (): FootButton[] => {
    if (question === "stop") return [{ label: ar ? arabic`نعم، أوقفه` : "Yes, stop it", onPress: stop }, back];
    if (question === "start") return [{ ...yes, onPress: begin }, back];
    if (question) return form === "words" || form === "message" ? [yes, back] : [back, yes];
    if (form === "changes") return [sendWords, back];
    if (form === "message") return [back, sendWords];
    if (form === "words") return changed ? [showNew, back] : [back, approveSo];
    if (item) return changed ? [askChanges, showNew] : [approve, askChanges];
    if (running) return task.activeThreadId ? [writeTo, askStop] : [];
    if (start) return [startIt];
    return finished ? [{ ...askChanges, bright: false }] : [];
  };
  const buttons = onItsWay ? [] : pair();
  const settled = useSettled([form, question, changed, onItsWay, missing, item !== null, running, start?.label].join());

  const line = changed
    ? ar
      ? arabic`تغيّر العمل بعد أن فتحته. انظر إليه من جديد قبل أن تعتمده.`
      : "The work has changed since you opened it. Look at it again before you approve it."
    : arrived
      ? ar ? arabic`وصلته رسالتك.` : "Your message has arrived."
      : item && missing && !form
        ? MISSING[missing][locale]
        : null;
  const label =
    form === "message"
      ? ar ? arabic`ماذا تريد أن تقول لمن يعمل عليه؟` : "What do you want to say to the one working on it?"
      : form === "changes"
        ? ar ? arabic`ماذا تريد أن يتغيّر؟` : "What should change?"
        : missing
          ? `${MISSING[missing][locale]} ${ar ? arabic`اكتب كلمة إن أردت اعتماده رغم ذلك.` : "Write a word if you want to approve it anyway."}`
          : ar ? arabic`كلمتك مع الاعتماد` : "Your word with the approval";

  const name = taskName(task);
  const asked = ((): { matters: readonly ConfirmedMatter[]; what: string; more: readonly string[] } => {
    if (question === "stop") {
      return {
        matters: [],
        what: ar ? arabic`هل تريد أن يتوقف هذا العمل الآن؟` : "Stop this work now?",
        more: [ar ? arabic`يبقى ما أُنجز منه، وتستطيع أن تبدأه من جديد متى شئت.` : "What is done of it stays, and you can start it again whenever you like."],
      };
    }
    if (question === "start") return { matters: startMatters, what: ar ? arabic`يبدأ العمل: ${isolated(name)}` : `The work starts: ${isolated(name)}`, more: [goalOf(task, ar)] };
    if (form === "message") return { matters, what: ar ? arabic`يصل ما كتبته إلى من يعمل عليه، فينفّذه` : "The one working on it gets your words and carries them out", more: [text] };
    if (form === "changes") return { matters, what: ar ? arabic`يعود العمل إلى الفريق ومعه ملاحظتك` : "The work goes back to the team with your note", more: [text] };
    return {
      matters,
      what: ar ? arabic`يُغلق العمل كما هو الآن: ${isolated(name)}` : `The work is closed as it is now: ${isolated(name)}`,
      more: [missing ? MISSING[missing][locale] : "", goalOf(task, ar), text],
    };
  })();

  return (
    <section
      ref={frame}
      tabIndex={-1}
      className="cc-review-foot"
      aria-label={
        buttons.length + acts.length === 0
          ? undefined
          : item || press || form === "words" || form === "changes"
            ? ar ? arabic`قرارك في هذا العمل` : "Your decision on this work"
            : ar ? arabic`ما تستطيع فعله الآن` : "What you can do now"
      }
      onClickCapture={settled}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || stays || !(writes || asks)) return;
        e.stopPropagation();
        goBack();
      }}
    >
      <HeldStrip
        acts={acts}
        boardTime={board.updatedAt}
        locale={locale}
        onTakenBack={() => frame.current?.focus({ preventScroll: true })}
      />
      {buttons.length > 0 ? (
        <div className="cc-review-foot-body">
          {question ? (
            <div className="cc-confirm" role="group" aria-label={ar ? arabic`تأكيد` : "Confirm"}>
              {asked.matters.map((matter) => (
                <p key={matter} className="cc-owner-card-note">
                  {ownerGateReason(matter, ar)}
                </p>
              ))}
              <p className="cc-confirm-what">
                {question === "stop" ? null : ar ? arabic`سيحدث بعد التأكيد: ` : "After you confirm: "}
                <OwnDir>{asked.what}</OwnDir>
              </p>
              {/* Nothing is cut here: what he does not see he has not confirmed. */}
              {asked.more.map((text) =>
                text ? (
                  <p key={text} className="cc-owner-card-note" dir={resolveTextDir(text, locale)}>
                    {text}
                  </p>
                ) : null,
              )}
            </div>
          ) : (
            <>
              {line ? (
                <p className="cc-owner-card-note" role="status">
                  {line}
                </p>
              ) : null}
              {form ? (
                <>
                  <label className="cc-form-label" htmlFor={fieldId}>
                    {label}
                  </label>
                  {form === "changes" ? (
                    <div className="cc-other-ways" role="group" aria-label={ar ? arabic`أسباب جاهزة` : "Ready reasons"}>
                      {REASONS[locale].map((reason, place) => {
                        const has = reasons.includes(place);
                        return (
                          <button
                            key={reason}
                            type="button"
                            className="cc-other-btn"
                            aria-pressed={has}
                            disabled={busy || (!has && text.length + 1 + reason.length > limit)}
                            onClick={() =>
                              setReply((was) => ({ ...was, reasons: has ? reasons.filter((other) => other !== place) : [...reasons, place].sort() }))
                            }
                          >
                            {reason}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <VoiceInputTextarea
                    key={form}
                    ref={field}
                    id={fieldId}
                    className="cc-ask-field"
                    rows={form === "changes" ? 2 : 3}
                    value={words}
                    maxLength={left}
                    placeholder={form === "changes" ? (ar ? arabic`مثلاً: خط أكبر` : "Larger letters") : undefined}
                    disabled={busy}
                    dir={typedTextDir(words, locale)}
                    onValueChange={setWords}
                    onVoiceInputActiveChange={setListening}
                  />
                  <LimitNote value={words} max={left} ar={ar} />
                </>
              ) : null}
            </>
          )}
          <div className={buttons.length > 1 ? "cc-answers cc-answers-even" : "cc-answers"}>
            {buttons.map(({ label: says, note, bright, quiet, disabled, onPress }, place) => (
              <button
                key={place}
                type="button"
                className={quiet ? "cc-quiet-btn" : bright ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"}
                disabled={busy || disabled}
                aria-describedby={note ? `${fieldId}-note` : undefined}
                aria-labelledby={note ? `${fieldId}-label` : undefined}
                onClick={onPress}
              >
                {note ? (
                  <span className="cc-answer-text">
                    <span id={`${fieldId}-label`} className="cc-answer-title">{says}</span>
                    <span id={`${fieldId}-note`} className="cc-answer-note">{note}</span>
                  </span>
                ) : (
                  says
                )}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** Which of his 5 matters begins with this work. */
export const startMatter = (task: TaskItem): ConfirmedMatter => ownerGateOf({ kind: "put_off", task } as OwnerQueueItem);

/** What the work is for. It is no promise of what happens when he says yes. */
function goalOf(task: TaskItem, ar: boolean): string {
  const goal = task.targetOutcome.trim();
  if (!goal || goal === taskName(task) || goal === task.title.trim()) return "";
  return `${ar ? arabic`هدفه كما كتبه الفريق: ` : "Its goal as the team wrote it: "}${isolated(goal)}`;
}
