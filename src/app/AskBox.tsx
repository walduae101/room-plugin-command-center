import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { experimental_VoiceInputTextarea as VoiceInputTextarea, useRpc, useSdk } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { cutAtWord } from "../shared/cut-text";
import { FIELD_LIMITS } from "../shared/field-limits";
import { ownerQueue } from "../shared/owner-queue";
import { isBeingRewritten, typedTextDir, type BoardLocale, type ProjectProfile } from "../shared/ui-model";
import { LimitNote } from "./LimitNote";
import { endOfChat, findReply } from "./manager-reply";
import { isAnswerLost, NOT_SENT, ownerErrorText, type OwnerText } from "./owner-errors";
import { useStep } from "./page-steps";
import { askedAgainOn, isPressedHere } from "./pressed-cards";
import { recall, remember } from "./remember";
import { applySnapshot, getUiState, SETTLE_MS } from "./store";
import { isolated, keptState, shortened, useKept, useSettled, OwnDir } from "./ui";
import { beginCard, begunCards, forgetCard, type BegunCard } from "./unsent";
import { arabic } from "../shared/arabic";

/** Where the words of the box go instead of the manager: the answer to one card. */
export type ReplyTarget = {
  key: string;
  /** What he answers, in a few words. */
  about: string;
  /** The answer he pressed, when it needs words of his. It goes out with them, or alone when he sends none. */
  chosen?: string;
  limit: number;
  /** False when the answer was not taken: the words stay in the box. */
  send: (text: string) => Promise<boolean>;
};

/** What he last wrote to the manager, and what came of it. */
type Sent = {
  words: string;
  at: number;
  /** Null before the manager has a chat. */
  threadId: string | null;
  /** Everything after this event of the chat came after his message. Null when the chat could not be read. */
  afterSeq: number | null;
  /** "unsure": the page was closed, or the connection broke, before the server had said that the message arrived. */
  state: "on its way" | "unsure" | "arrived";
  /** The page asks the chat, until `until`. */
  looking: boolean;
  until: number;
  reply: string | null;
};

const LOOK_EVERY_MS = 4_000;
/** A manager who checks his projects first needs a few minutes. Then the chat says more than a line here. */
const LOOK_AT_MOST_MS = 10 * 60_000;
const CONFIRM_AT_MOST_MS = 60_000;
/** The place in the chat is read before his message leaves. A chat that takes longer does not hold it back. */
const CHAT_ANSWERS_IN_MS = 3_000;
/** On a lower screen than this the whole reply would push the answers of the question out of sight. */
const ROOM_FOR_A_REPLY = 640;
/** Older news than that stands in the chat only. */
const ONE_DAY_MS = 24 * 60 * 60_000;

const watchScreen = (redraw: () => void) => {
  window.addEventListener("resize", redraw);
  return () => window.removeEventListener("resize", redraw);
};
/** Above the keyboard of a phone held sideways only the field itself is in sight, not the line that names the question. */
const isSideways = () => window.matchMedia?.("(min-width: 480px) and (max-height: 479px)").matches === true;

const EXECUTIVE = "manager";
const managerOf = (projectId: string) => `manager of ${projectId}`;
const wordsFor = (place: string) => `words for ${place}`;
const onItsWayTo = (place: string) => `on its way to ${place}`;
const lastMessageTo = (manager: string) => `message to the ${manager}`;
const OFFER = "the question on the page takes his words";
const ANSWER: OwnerText = { ar: arabic`ردّ على السؤال`, en: "Answer the question" };
type Offer = { label: OwnerText; open: () => void };

const joinedLines = (...parts: string[]) => parts.map((part) => part.trim()).filter(Boolean).join("\n");

/**
 * For the question that stands on the page: while he writes to his team, the box offers to make his words the
 * answer to it. `answer` turns the box to that question. Null when it takes no words of his.
 * `label` is a constant: what the button says where the matter is no question.
 */
export function useAnswerOffer(answer: (() => void) | null, label = ANSWER): void {
  const [, setOffer] = useKept<Offer | null>(OFFER, null);
  const latest = useRef(answer);
  useLayoutEffect(() => void (latest.current = answer));
  const offered = answer !== null;
  useEffect(() => {
    if (!offered) return;
    const offer = { label, open: () => latest.current?.() };
    setOffer(() => offer);
    return () => setOffer((now) => (now === offer ? null : now));
  }, [offered, label]);
}

/** The matter is still there for him, also when it rests until later or its manager writes it again. */
function isOpen(key: string): boolean {
  const board = getUiState().snapshot;
  const { waiting, decided, later } = ownerQueue(board);
  return (
    [...waiting, ...decided, ...later].some((item) => item.key === key) ||
    board.escalations.some((esc) => key === `escalation_${esc.id}` && isBeingRewritten(esc))
  );
}

/** He pressed one of its answers on this page, and it is marked until the server has confirmed it. */
const isMarked = (key: string): boolean =>
  getUiState().snapshot.decisions.some((d) => key === `decision_${d.id}` && d.status === "answered" && d.answer === null);

/** What he wrote to one manager: the words in the box, and his last message. */
type Written = { message: string; sent: Sent | null };
/**
 * What the box keeps on this device for the case that the page is closed. By project; the rest is for the
 * Executive GM. `unsent.ts` keeps his words for the cards.
 */
type Stored = Written & { projects: Record<string, Written> };
const STORED = "cc-writing";
const LAST_STORED = "what this page has stored last";

function restoreFor(manager: string, threadId: string | null, { message, sent }: Partial<Written>): void {
  if (message) keptState.set(wordsFor(manager), message);
  if (!sent || Date.now() - sent.at > ONE_DAY_MS) return;
  if (sent.state === "arrived") return void keptState.set(lastMessageTo(manager), sent);
  // His words are still in the box. The chat says whether they arrived, also when a new one was opened for them.
  const afterSeq = sent.threadId === threadId ? sent.afterSeq : 0;
  const looking = afterSeq !== null && threadId !== null;
  keptState.set(lastMessageTo(manager), { ...sent, threadId, afterSeq, state: "unsure", looking, until: Date.now() + CONFIRM_AT_MOST_MS });
  keptState.set(onItsWayTo(manager), looking);
}

/** Once, when the page has been opened. */
function restoreWriting(): void {
  if (keptState.has(LAST_STORED)) return;
  const stored = recall(STORED);
  keptState.set(LAST_STORED, stored);
  const { gmThreadId, projects } = getUiState().snapshot;
  try {
    const { projects: byProject, ...executive } = JSON.parse(stored ?? "{}") as Partial<Stored>;
    restoreFor(EXECUTIVE, gmThreadId, executive);
    for (const project of projects) restoreFor(managerOf(project.projectId), project.gmThreadId, byProject?.[project.projectId] ?? {});
  } catch {
    // Written by another version of the page.
  }
}

function storeWriting(): void {
  const writtenTo = (manager: string): Written => ({
    message: String(keptState.get(wordsFor(manager)) ?? ""),
    sent: (keptState.get(lastMessageTo(manager)) as Sent | null | undefined) ?? null,
  });
  const byProject = getUiState().snapshot.projects.map(({ projectId }) => [projectId, writtenTo(managerOf(projectId))] as const);
  const now: Stored = {
    ...writtenTo(EXECUTIVE),
    projects: Object.fromEntries(byProject.filter(([, { message, sent }]) => message || sent)),
  };
  const text = JSON.stringify(now);
  // Another window of the page may have stored something newer.
  if (text === keptState.get(LAST_STORED)) return;
  keptState.set(LAST_STORED, text);
  remember(STORED, text);
}

function newsOf({ state, looking, until, afterSeq, reply }: Sent, ar: boolean): string {
  if (state === "unsure") {
    if (looking) return ar ? arabic`نتأكد من وصول رسالتك.` : "Checking that your message arrived.";
    return ar
      ? arabic`لم يتأكد وصول رسالتك. انظر في المحادثة قبل أن ترسلها مرة أخرى.`
      : "We could not confirm that your message arrived. Look in the chat before you send it again.";
  }
  if (reply !== null) return reply;
  if (afterSeq === null) return ar ? arabic`وصلت رسالتك. تجد رد المدير في المحادثة.` : "Your message arrived. You find the manager's reply in the chat.";
  if (looking && Date.now() <= until) return ar ? arabic`وصلت رسالتك. سيظهر رد المدير هنا.` : "Your message arrived. The manager's reply appears here.";
  return ar ? arabic`لا رد بعد 10 دقائق. تجده في المحادثة حين يصل.` : "No reply after 10 minutes. You find it in the chat when it comes.";
}

/**
 * The one box the owner writes in. His words go to the Executive GM, or answer the card he chose to
 * answer in his own words. The first words of the reply appear above it.
 */
export function AskBox({
  project = null,
  managerThreadId,
  target,
  onTargetDone,
  onOpenChat,
  locale,
}: {
  /** His words go to the manager of this project. Null: to the Executive GM. */
  project?: Pick<ProjectProfile, "projectId" | "name"> | null;
  /** The manager's chat, or null before he has one. */
  managerThreadId: string | null;
  target: ReplyTarget | null;
  onTargetDone: () => void;
  onOpenChat: () => void;
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  // Before the first of the kept values is read.
  useState(restoreWriting);
  const manager = project ? managerOf(project.projectId) : EXECUTIVE;
  const lastMessage = lastMessageTo(manager);
  const place = target?.key ?? manager;
  const [text, setText] = useKept(wordsFor(place), "");
  const [, setForManager] = useKept(wordsFor(manager), "");
  const onItsWay = onItsWayTo(place);
  const [busy, setBusy] = useKept(onItsWay, false);
  const [, setManagerBusy] = useKept(onItsWayTo(manager), false);
  const [failure, setFailure] = useKept<string | null>(`not sent to ${place}`, null);
  const [sent, setSent] = useKept<Sent | null>(lastMessage, null);
  const [offer] = useKept<Offer | null>(OFFER, null);
  const [askedOnce] = useKept<{ words: string } | null>(askedAgainOn(place), null);
  const [listening, setListening] = useState(false);
  /** He has been in the field since the page was opened. Until then the field alone is enough to look at. */
  const [used, setUsed] = useState(false);
  /** The reply stands there as a whole. It becomes one line as soon as he touches something else. */
  const [replyOpen, setReplyOpen] = useState(false);
  /** The words in the box were begun for a card that is settled now. */
  const [takenOver, setTakenOver] = useState(false);
  /** He has written to the manager since the box is the manager's again. */
  const writesToManager = useRef(false);
  /** The card that got the words of his message, or true until the box has turned to it. */
  const movedTo = useRef<string | true | null>(null);
  const cancelled = useRef(false);
  /** The cards this box has turned to since it is on the page. */
  const turnedTo = useRef(new Set<string>());
  const answered = useRef<ReplyTarget | null>(null);
  /** Until then a press was meant for the card that has just left the box. */
  const notYet = useRef(0);
  /** What he has typed last, and where. A card that got its answer deletes the words it knows of. */
  const typed = useRef({ place, text });
  const field = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const limit = target?.limit ?? FIELD_LIMITS.ownerMessage;
  const tooLong = text.trim().length > limit;

  /** What he began for a card that is gone would be out of his reach: it becomes a message to the manager. */
  const takeOver = ({ key, about }: BegunCard) => {
    // What he pressed there can still fail. Then his words are in the box of that card again.
    if (keptState.get(onItsWayTo(key)) || isPressedHere(key) || isOpen(key)) return;
    const begun = String(keptState.get(wordsFor(key)) ?? "").trim();
    forgetCard(key);
    if (!begun || isMarked(key)) return;
    keptState.delete(wordsFor(key));
    setForManager((own) => joinedLines(own, ar ? arabic`بخصوص «${about}»: ${begun}` : `About “${about}”: ${begun}`));
    setTakenOver(true);
  };
  // Before the page is painted, so the words never leave his sight.
  useLayoutEffect(() => {
    notYet.current = answered.current && !target && !cancelled.current ? performance.now() + SETTLE_MS : 0;
    cancelled.current = false;
    answered.current = target;
    if (!target) {
      movedTo.current = null;
      begunCards().forEach(takeOver);
      return;
    }
    // An answer that could not be saved brings its card back, but takes no box in which he writes something else now.
    if (target === begunCards().at(-1) && writesToManager.current) return onTargetDone();
    beginCard(target);
    turnedTo.current.add(target.key);
    writesToManager.current = false;
    setTakenOver(false);
    if (movedTo.current === true) {
      const message = String(keptState.get(wordsFor(manager)) ?? "");
      setText((begun) => joinedLines(begun, message));
      setForManager(() => "");
      movedTo.current = target.key;
    }
    field.current?.focus();
  }, [target]);
  // With every board, because a card can also go after he has sent his words. The box of another page leaves them to this one.
  useLayoutEffect(() => {
    if (!target) begunCards().filter(({ key }) => turnedTo.current.has(key)).forEach(takeOver);
  });

  const cancel = () => {
    if (!target) return;
    // By the choice they had left his message, so they go back to it.
    if (movedTo.current === target.key) {
      setForManager((own) => joinedLines(own, text));
      setText(() => "");
    }
    cancelled.current = true;
    forgetCard(target.key);
    onTargetDone();
  };
  useStep(target !== null, cancel);

  useEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = "auto";
    // Its border is not part of the text's height.
    box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
    // On the page of a project it comes up below the card, where the edge of the screen can cut it.
    if (document.activeElement === box) box.form?.scrollIntoView?.({ block: "nearest" });
  }, [text, place]);

  // Other parts of the page delete what is done, so what is stored follows every change of the page.
  useEffect(storeWriting);

  const looking = sent?.looking === true;
  useEffect(() => {
    if (!looking) return;
    let gone = false;
    let asking = false;
    const look = async () => {
      const about = keptState.get(lastMessage) as Sent | null;
      if (asking || !about?.looking || !about.threadId || document.visibilityState === "hidden") return;
      asking = true;
      // He may have been away until now, so the page looks once more after its time is over.
      const last = Date.now() > about.until;
      const { threadId, words } = about;
      const found = await findReply(sdk.threads.events, { threadId, words, afterSeq: about.afterSeq ?? 0 }).catch(() => null);
      asking = false;
      if (gone || (!found && !last)) return;
      const nowSure = about.state === "unsure" && found?.arrived === true;
      if (nowSure) setForManager((own) => (own.trim().startsWith(words) ? own.trim().slice(words.length).trimStart() : own));
      if (about.state === "unsure" && (nowSure || last)) setManagerBusy(() => false);
      const reply = found?.reply ? shortened(found.reply, 160) : about.reply;
      const goesOn = !found?.complete && (nowSure || !last);
      if (nowSure || !goesOn || reply !== about.reply) {
        setSent((was) =>
          was === about
            ? { ...was, reply, looking: goesOn, ...(nowSure ? { state: "arrived", until: Date.now() + LOOK_AT_MOST_MS } : {}) }
            : was,
        );
      }
    };
    void look();
    const timer = setInterval(() => void look(), LOOK_EVERY_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [looking, sent?.at, sdk]);

  useEffect(() => {
    if (!replyOpen) return;
    const elsewhere = (e: Event) => {
      if (!form.current?.contains(e.target as Node)) setReplyOpen(false);
    };
    document.addEventListener("pointerdown", elsewhere);
    document.addEventListener("focusin", elsewhere);
    return () => {
      document.removeEventListener("pointerdown", elsewhere);
      document.removeEventListener("focusin", elsewhere);
    };
  }, [replyOpen]);

  // A reply that took longer is there when he opens the page again or turns to it again.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "hidden") return;
      setSent((was) => (was?.state === "arrived" && was.afterSeq !== null && was.reply === null && !was.looking ? { ...was, looking: true } : was));
    };
    again();
    document.addEventListener("visibilitychange", again);
    return () => document.removeEventListener("visibilitychange", again);
  }, []);

  /**
   * The message as it leaves: what the page knows of it when it is closed before the answer of the server.
   * Without that answer the chat tells whether it has arrived.
   */
  const deliver = async (words: string): Promise<"arrived" | "unsure"> => {
    const late = new Promise<null>((done) => setTimeout(() => done(null), CHAT_ANSWERS_IN_MS));
    const afterSeq = managerThreadId ? await Promise.race([endOfChat(sdk.threads.events, managerThreadId).catch(() => null), late]) : 0;
    const at = Date.now();
    const mine: Sent = { words, at, threadId: managerThreadId, afterSeq, state: "on its way", looking: false, until: at + LOOK_AT_MOST_MS, reply: null };
    setSent(() => mine);
    setReplyOpen(window.innerHeight >= ROOM_FOR_A_REPLY);
    try {
      const { threadId, snapshot } = project
        ? await rpc.call("tellProjectManager", { projectId: project.projectId, text: words })
        : await rpc.call("sendExecutiveGmFollowUp", { prompt: words, includeLivePulse: false });
      applySnapshot(snapshot);
      // Without knowing where his message stands, an old one with the same words could pass for it.
      const from = threadId === managerThreadId ? afterSeq : 0;
      setSent(() => ({ ...mine, threadId, afterSeq: from, state: "arrived", looking: from !== null, until: Date.now() + LOOK_AT_MOST_MS }));
      return "arrived";
    } catch (err) {
      const lost = isAnswerLost(err);
      const canLook = afterSeq !== null && managerThreadId !== null;
      setSent((was) => (was !== mine ? was : lost ? { ...mine, state: "unsure", looking: canLook, until: Date.now() + CONFIRM_AT_MOST_MS } : sent));
      if (!lost) throw err;
      return "unsure";
    }
  };

  const submit = async (asItIs = false) => {
    const words = text.trim();
    if (asItIs ? words : !words) return;
    if (tooLong || listening || keptState.get(onItsWay) || performance.now() < notYet.current) return;
    setBusy(() => true);
    setFailure(() => null);
    // The button leaves with the words. Who pressed it with a key goes on in the field.
    if (document.activeElement === sendButton.current) field.current?.focus();
    let arrived = false;
    try {
      if (target) {
        arrived = await target.send(words);
      } else {
        setTakenOver(false);
        arrived = (await deliver(words)) === "arrived";
      }
      // What he wrote after that stays.
      if (arrived) {
        setText((kept) => {
          const now = typed.current.place === place ? typed.current.text : kept;
          return now.startsWith(text) ? now.slice(text.length).trimStart() : now;
        });
      }
    } catch (err) {
      setFailure(() => ownerErrorText(err, NOT_SENT, ar));
    } finally {
      // While the page finds out whether it has arrived, it does not go out a second time.
      const { state, looking: findsOut } = (keptState.get(lastMessage) as Sent | null) ?? {};
      setBusy(() => !target && state === "unsure" && findsOut === true);
    }
    if (!target) return;
    // Not when he has turned to another card meanwhile.
    if (arrived && begunCards().at(-1)?.key === target.key) onTargetDone();
    // The card may have gone while his words were on their way.
    takeOver(target);
  };

  /** From his press on. The page reads the chat first, so the message itself is not there yet. */
  const leaving = busy && !target && sent?.state !== "unsure";
  /** The words in the box may have arrived already. That comes before every offer to use them otherwise. */
  const inDoubt = sent?.state === "unsure" && text.trim().startsWith(sent.words);
  const news = leaving
    ? ar ? arabic`رسالتك في الطريق.` : "Your message is on its way."
    : sent && Date.now() - sent.at < ONE_DAY_MS ? newsOf(sent, ar) : null;
  const reply = !leaving && news !== null && sent?.state === "arrived" ? sent.reply : null;
  const hisWords =
    !leaving && sent?.state === "arrived" ? (
      <span className="cc-ask-said">
        {ar ? arabic`أنت: ` : "You: "}
        <OwnDir>{sent.words}</OwnDir>
      </span>
    ) : null;
  /** His card asks him once more about just these words, and makes no offer until then. Only its own "yes" agrees. */
  const isAsked = target !== null && offer === null && askedOnce?.words === text.trim();
  // The line with the news has a way to the chat of its own.
  const beside = isAsked ? "nothing" : text.trim() || target ? "send" : used && news === null ? "chat" : "nothing";
  const settled = useSettled(beside);
  const to = project
    ? ar ? arabic`رسالة إلى مدير ${isolated(project.name)}` : `Message to the manager of ${isolated(project.name)}`
    : ar ? arabic`رسالة إلى المدير` : "Message to the manager";
  const namesIt = useSyncExternalStore(watchScreen, isSideways);
  const question = target && namesIt ? isolated(cutAtWord(target.about, 40)) : null;

  return (
    <form
      ref={form}
      className="cc-ask"
      tabIndex={-1}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="cc-ask-inner">
        {target ? (
          <>
            <div className="cc-ask-line">
              <span className="cc-ask-text">
                {ar ? arabic`ردّك على: ` : "Your answer to: "}
                <OwnDir>{target.about}</OwnDir>
              </span>
              <button type="button" className="cc-quiet-btn" onClick={cancel}>
                {ar ? arabic`إلغاء` : "Cancel"}
              </button>
            </div>
            {target.chosen ? (
              <div className="cc-ask-line">
                <span className="cc-ask-text">
                  {ar ? arabic`اخترت: ` : "You chose: "}
                  <OwnDir>{shortened(target.chosen, 60)}</OwnDir>
                </span>
                {text.trim() || isAsked ? null : (
                  <button type="button" className="cc-quiet-btn" disabled={busy || listening} onClick={() => void submit(true)}>
                    {ar ? arabic`أرسله كما هو` : "Send it as it is"}
                  </button>
                )}
              </div>
            ) : null}
          </>
        ) : takenOver && text.trim() ? (
          <p className="cc-ask-text" role="status">
            {ar
              ? arabic`حُسم هذا الأمر قبل أن يصل ردّك. إن أرسلت كلماتك الآن وصلت إلى المدير.`
              : "This was settled before your answer arrived. If you send your words now, they go to the manager."}
          </p>
        ) : offer && text.trim() && !busy && !inDoubt ? (
          <div className="cc-ask-line" role="group" aria-label={ar ? arabic`إلى أين تذهب كلماتك` : "Where your words go"}>
            <span className="cc-ask-text">{to}</span>
            <button
              type="button"
              className="cc-quiet-btn"
              // The cursor stays where he writes, and the keyboard of a phone stays open.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                movedTo.current = true;
                offer.open();
              }}
            >
              {offer.label[locale]}
            </button>
          </div>
        ) : news !== null ? (
          <div className={reply ? "cc-ask-line cc-ask-reply" : "cc-ask-line"} role="status">
            {reply ? (
              <button type="button" className="cc-ask-text cc-ask-whole" aria-expanded={replyOpen} onClick={() => setReplyOpen((was) => !was)}>
                {replyOpen ? hisWords : null}
                <span className="cc-ask-news">
                  <b>{ar ? arabic`المدير: ` : "Manager: "}</b>
                  <OwnDir>{reply}</OwnDir>
                </span>
              </button>
            ) : (
              <span className="cc-ask-text">
                {hisWords}
                <span className="cc-ask-news">{news}</span>
              </span>
            )}
            {reply && !replyOpen ? null : (
              <button
                type="button"
                className="cc-quiet-btn"
                onClick={() => {
                  // Still in question: the page goes on finding out.
                  if (!busy) setSent(() => null);
                  onOpenChat();
                }}
              >
                {ar ? arabic`افتح المحادثة` : "Open the chat"}
              </button>
            )}
            {busy || (looking && reply === null) ? null : (
              <button
                type="button"
                className="cc-round-btn"
                aria-label={reply ? (ar ? arabic`أبعد الرد` : "Put the reply away") : ar ? arabic`أبعد هذا السطر` : "Put this line away"}
                onClick={() => {
                  setSent(() => null);
                  // Not in the field: that opens the keyboard of a phone.
                  form.current?.focus({ preventScroll: true });
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            )}
          </div>
        ) : null}
        {failure ? (
          <p className="cc-ask-text cc-ask-error" role="alert">
            {failure}
          </p>
        ) : null}
        <div className="cc-ask-row">
          <VoiceInputTextarea
            ref={field}
            className="cc-ask-field"
            rows={1}
            value={text}
            maxLength={limit}
            dir={typedTextDir(text, locale)}
            aria-label={target ? (ar ? arabic`ردّك` : "Your answer") : to}
            placeholder={
              target
                ? target.chosen
                  ? question
                    ? ar ? arabic`أضف كلماتك على «${question}»` : `Add words to “${question}”`
                    : ar ? arabic`أضف كلماتك…` : "Add words…"
                  : question
                    ? ar ? arabic`ردّك على «${question}»` : `Your answer to “${question}”`
                    : ar ? arabic`اكتب ردّك…` : "Your answer…"
                : // Within one line of a small phone, also with large letters. The page says the whole name.
                  ar ? (project ? arabic`رسالة لمدير المشروع` : to) : "Message"
            }
            enterKeyHint="send"
            // Not on the row: a button there would move the microphone away under the finger that presses it.
            onFocus={() => setUsed(true)}
            onValueChange={(value) => {
              writesToManager.current = !target;
              typed.current = { place, text: value };
              if (!value.trim()) setTakenOver(false);
              setText(() => value);
            }}
            onVoiceInputActiveChange={setListening}
            onKeyDown={(e) => {
              // 229: Safari ends the input method first and reports its Enter after that.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape" && !listening) cancel();
              if (e.key !== "Enter" || e.shiftKey) return;
              e.preventDefault();
              void submit();
            }}
          />
          {beside === "send" ? (
            <button
              ref={sendButton}
              type="submit"
              className="cc-ask-send"
              disabled={busy || listening || tooLong || !text.trim()}
              aria-label={ar ? arabic`إرسال` : "Send"}
              // The cursor stays where he writes, and no keyboard opens after a dictated message.
              onMouseDown={(e) => e.preventDefault()}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          ) : beside === "chat" ? (
            <button
              type="button"
              className="cc-ask-chat"
              // A second tap on the field lands here: it opens nothing, and the keyboard of the phone stays.
              onMouseDown={(e) => e.preventDefault()}
              onClickCapture={settled}
              onClick={onOpenChat}
              aria-label={
                project
                  ? ar ? arabic`محادثة مدير ${isolated(project.name)}` : `Chat with the manager of ${isolated(project.name)}`
                  : ar ? arabic`محادثة المدير التنفيذي` : "Chat with the Executive GM"
              }
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a8 8 0 0 1-8 8H4l2.2-2.9A8 8 0 1 1 21 12Z" />
              </svg>
            </button>
          ) : null}
        </div>
        {tooLong ? (
          <p className="cc-ask-text cc-ask-error" role="alert">
            {ar ? arabic`لا يتسع الرد لأكثر من ${limit} حرف. اختصره حتى يصل كاملاً.` : `The answer has room for ${limit} characters. Shorten it so that all of it arrives.`}
          </p>
        ) : (
          <LimitNote value={text} max={limit} ar={ar} />
        )}
      </div>
    </form>
  );
}
