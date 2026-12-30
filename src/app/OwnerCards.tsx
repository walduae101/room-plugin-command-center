import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction,
  type SyntheticEvent,
} from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import type { OwnerAct } from "../server/held-actions";
import { cutAtWord } from "../shared/cut-text";
import { FIELD_LIMITS, SHOWN } from "../shared/field-limits";
import { heldKey } from "../shared/held-action";
import { choiceNeedsWords, choiceStopsWork, refuses, withoutPutOff, type OwnerAnswerIntent } from "../shared/owner-answer-intent";
import { findOwnerGate, normalizeForMatching } from "../shared/owner-gates";
import { answerInWords, hisWait, meaningLabel, OWNER_MEANINGS, saidNo, waitForMeLabel, type HisPress } from "../shared/owner-meaning";
import { computerRequest, computerUseTitle, isDesignQuestion, ownerGateOf, ownerQueue, type OwnerQueueItem } from "../shared/owner-queue";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import { latestResults } from "../shared/latest-results";
import { signInTitle } from "../shared/sign-in";
import {
  evaluateHumanOnlyClaim,
  humanizeTechnicalText,
  plainTitle,
  resolveTextDir,
  typedTextDir,
  sameText,
  taskName,
  type BoardLocale,
  type BoardSnapshot,
  type DecisionCard,
  type EscalationItem,
  type InteractionUiBlock,
  type PendingInteractionOption,
  type PendingInteractionQuestion,
  type PendingInteractionSummary,
  type SubtaskItem,
  type TakeoverKind,
  type TakeoverSession,
  type TaskItem,
} from "../shared/ui-model";
import { isHeldByOwner, ownerGateReason, type ConfirmedMatter } from "../shared/governance-policy";
import { useAnswerOffer, type ReplyTarget } from "./AskBox";
import { boardAction } from "./board-action";
import { DesignPalette, DesignPicture } from "./CardMedia";
import { GenerativeInteractionRenderer, moveInRadioGroup } from "./GenerativeInteractionRenderer";
import { useTold } from "./HeldStrip";
import { hisHold, HisHoldText, startAgain } from "./his-hold";
import { LimitNote } from "./LimitNote";
import { ModalPortal } from "./ModalPortal";
import { optionOrder } from "./OrderText";
import {
  agreedTo,
  buildOwnerCardLayout,
  buildQuestionLayout,
  EMPTY_ANSWER_DRAFT,
  obstacleAct,
  pickOption,
  questionAct,
  replyWords,
  resolveOwnerAnswer,
  roomFor,
  selectedOptions,
  writtenAnswer,
  type AnswerDraft,
  type AnswerLayout,
  type AnswerOption,
  type QuickReply,
  type ResolvedAnswer,
} from "./owner-answer";
import { NOT_SAVED, NOT_SENT, NOT_STARTED, NOT_TAKEN_OVER, ownerErrorText, type OwnerText } from "./owner-errors";
import { useStep } from "./page-steps";
import { askedAgainOn, clearBox, followUp, isTyping, matterOn, rememberPress, RETURNED, wordsFor, wordsInBox, type Returned } from "./pressed-cards";
import { offerText } from "./project-work";
import { ProjectAvatar } from "./ProjectAvatar";
import { SignInCard } from "./SignInCard";
import { STARTS_LATER, startWaitText } from "./StartWait";
import { applySnapshot, getUiState, SETTLE_MS } from "./store";
import { Chevron, countOf, FirstFew, Fold, isolated, keptState, MoreText, Onward, shortened, useKept, OwnDir } from "./ui";
import { plainSentences, whatChanged } from "./what-changed";
import { arabic } from "../shared/arabic";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** They stand in the last fold of the card. */
const FOR_SPECIALISTS: readonly InteractionUiBlock["type"][] = ["step_timeline", "diff_or_code_preview"];
/** Shown elsewhere on the card, or in a part of their own. */
const NOT_AMONG_THE_BLOCKS: readonly InteractionUiBlock["type"][] = ["summary_header", "comparison_matrix", "quick_reply_chips", ...FOR_SPECIALISTS];

/** What the answer needs from him, or what he looks at to choose. Only that stands above the answers. */
const ABOVE_THE_ANSWERS: readonly InteractionUiBlock["type"][] = ["parameter_controls", "structured_form", "secure_handoff_action", "visual_compare"];
type Checklist = Extract<InteractionUiBlock, { type: "checklist_gate" }>;
/** The boxes without which the answer means nothing. */
const boxesToTick = (block: Checklist) => block.items.filter((it) => block.requireAll || it.required);

/** One act of the owner that the team hears of some seconds later. Until then he can take it back. */
type Hold = (
  act: OwnerAct,
  opts?: {
    /** What goes out of the writing box with it. */
    words?: string;
    /** The options that go out together with these words. */
    chosen?: readonly string[];
    /** Nothing proves this work, so it is approved only with a word of his. */
    noProof?: () => void;
  },
) => Promise<boolean>;

/** `words`: what it sends, where the button says something else. `notes`: what it does beside that. */
type Way = { label: string; words?: string | null; notes?: readonly string[]; onClick: () => void };
/** A way that opens a choice under it. */
type Choice = { label: string; ways: readonly Way[] };

type CardProps<T> = {
  about: T;
  /** The key of its matter. */
  card: string;
  snapshot: BoardSnapshot;
  ar: boolean;
  locale: BoardLocale;
  busy: boolean;
  rpc: Rpc;
  /** Runs one act of the owner at a time. The buttons wait until the server has answered. */
  run: (work: () => Promise<boolean>) => Promise<boolean>;
  hold: Hold;
  /** Says in the strip what became of a press that is done at once. */
  tell: (told: { said: OwnerText; undoKey?: string }) => void;
  /** What stands on the card has changed: a click under way was meant for what was there before. */
  settle: () => void;
  /** Where on the screen he pressed last, or null when he used the keyboard or the writing box. */
  pressedAt: { readonly current: number | null };
  /** Brings a card in front: this one, when he answers it from the writing box while he looks at another. */
  show: (key?: string) => void;
  /** He took back what he had written, or it did not work: the box opens again with it. */
  returned: Returned | undefined;
  /** False when it did not open. He reads that in a notice, unless the card says so itself. */
  onOpenTask: (taskId: string, cardSaysSo?: boolean) => boolean;
  onReply: (target: Omit<ReplyTarget, "key" | "about">) => void;
  onWhenAsked: (() => void) | undefined;
  /** Puts the matter off until later today or tomorrow. */
  remind: Choice | null;
};

function kindText(item: OwnerQueueItem, ar: boolean, decided: boolean): string {
  switch (item.kind) {
    case "interaction":
      return item.interaction.category === "user_question"
        ? ar ? arabic`سؤال من وكيل يعمل الآن` : "Question from a working agent"
        : item.interaction.category === "plugin_interactive"
          ? ar ? arabic`خطوة لوكيل يعمل الآن` : "A step for a working agent"
          : ar ? arabic`إذن لوكيل يعمل الآن` : "Permission for a working agent";
    case "takeover":
      return HANDS_ON[item.session.kind].what[ar ? 0 : 1];
    case "escalation":
      return ar ? arabic`عائق` : "Obstacle";
    case "decision":
      if (decided) return ar ? arabic`قرار يمكنك تغييره` : "A decision you can change";
      return isDesignQuestion(item.card) ? (ar ? arabic`اختر تصميماً` : "Choose a design") : ar ? arabic`سؤال` : "Question";
    case "review":
      if (item.held) return ar ? arabic`عمل ينقصه شيء` : "Work with something missing";
      return ar ? arabic`عمل للمراجعة` : "Work to review";
    case "blocked":
      if (isHeldByOwner(item.task)) return ar ? arabic`عمل أجّلته` : "Work you put off";
      return ar ? arabic`عمل متوقف` : "Stopped work";
    case "own_step":
      return ar ? arabic`خطوة لك` : "A step for you";
    case "put_off":
      if (item.task.startWait?.code === "owner_start") return ar ? arabic`عمل جاهز للبدء` : "Ready to start";
      return ar ? arabic`عمل مؤجل ينتظر كلمتك` : "Put off until you say so";
    case "sign_in":
      return ar ? arabic`تسجيل دخول` : "Sign-in";
  }
}

/** What stands still until he has settled this. `kind`: the words before it, a step is feminine in Arabic. */
const holdsUpText = (n: number, kind: string, ar: boolean) => {
  const works = countOf(n, ar, { one: arabic`عملاً واحداً`, two: arabic`عملين`, few: arabic`أعمال`, many: arabic`عملاً`, hundred: arabic`عمل`, en: ["task", "tasks"] });
  return ar ? `${kind.startsWith(arabic`خطوة`) ? arabic`تعطّل` : arabic`يعطّل`} ${works}` : `holds up ${works}`;
};

/** When he starts his day. In the hours after midnight that is still the same day. */
function tomorrowMorning(): number {
  const at = new Date();
  if (at.getHours() >= 4) at.setDate(at.getDate() + 1);
  return at.setHours(9, 0, 0, 0);
}

/**
 * What waits for the owner, one matter at a time. One press answers it and the next one comes. The
 * card stays on what he looks at, wherever a newer board puts it.
 */
export function OwnerCards({
  items,
  snapshot,
  locale,
  onOpenTask: openTask,
  onReply,
  onWhenAsked,
  askedCard = null,
  label,
}: {
  items: readonly OwnerQueueItem[];
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  /** Opens the work itself: its pictures, its report and its chat. False when there is no place for it here. */
  onOpenTask: (taskId: string) => boolean | void;
  /** He answers in his own words: the writing box of the page takes them. */
  onReply: Dispatch<SetStateAction<ReplyTarget | null>>;
  /** Opens the setting that says when he is asked. */
  onWhenAsked?: () => void;
  /** The key of the card to show, when a notice led here. */
  askedCard?: string | null;
  label: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const ar = locale === "ar";
  const [cursor, setCursor] = useState({ key: "", index: 0 });
  /** He looks at the list of all matters instead of one of them. */
  const [listed, setListed] = useState(false);
  useStep(listed, () => setListed(false));
  const [saving, setSaving] = useState<readonly string[]>([]);
  const [returned, setReturned] = useKept<Record<string, Returned>>(RETURNED, {});
  const inFlight = useRef(new Set<string>());
  const frame = useRef<HTMLElement>(null);
  const place = useRef<HTMLButtonElement>(null);
  const shownKey = useRef<string | null>(null);
  const movedByOwner = useRef(false);
  const settledAt = useRef(0);
  const openedAt = useRef(Date.now());
  const pressedAt = useRef<number | null>(null);
  const pressed = useRef<HTMLButtonElement | null>(null);
  const paleUntil = useRef<ReturnType<typeof setTimeout>>(undefined);
  const listId = useId();

  const found = items.findIndex((item) => item.key === cursor.key);
  const index = found >= 0 ? found : Math.max(0, Math.min(cursor.index, items.length - 1));
  const active = items[index] ?? null;
  const activeKey = active?.key ?? "";
  if (listed && items.length < 2) setListed(false);

  useEffect(() => {
    if (activeKey && (cursor.key !== activeKey || cursor.index !== index)) setCursor({ key: activeKey, index });
  }, [activeKey, index, cursor]);

  useEffect(() => {
    if (!askedCard) return;
    setCursor({ key: askedCard, index: 0 });
    setListed(false);
    frame.current?.focus();
  }, [askedCard]);

  const [, setTold] = useTold();
  const tell: CardProps<OwnerQueueItem>["tell"] = (told) => setTold(() => ({ ...told, at: performance.now() }));

  const settle = () => {
    settledAt.current = Date.now() + SETTLE_MS;
    // The buttons look as if they rest for as long as no tap counts.
    const card = frame.current;
    clearTimeout(paleUntil.current);
    card?.setAttribute("data-settles", "");
    paleUntil.current = setTimeout(() => card?.removeAttribute("data-settles"), SETTLE_MS);
  };

  useLayoutEffect(() => {
    // A card that came by itself is not what a click under way was meant for.
    if (shownKey.current !== null && shownKey.current !== activeKey && !movedByOwner.current) settle();
    movedByOwner.current = false;
    shownKey.current = activeKey;
    // Whoever leaves a card has not confirmed it.
    return () => void keptState.delete(askedAgainOn(activeKey));
  }, [activeKey]);

  // Below a long card or list the next one would begin above the screen. Read before it is there: was he looking here?
  const inSight = frame.current !== null && placeOf(frame.current).bottom > 0;
  useLayoutEffect(() => {
    if (!frame.current || !inSight) return;
    const { page, top } = placeOf(frame.current);
    if (top < 0) page.scrollTop += top - 8;
  }, [activeKey, listed]);

  useLayoutEffect(() => {
    const { returned: back, sent } = followUp(snapshot);
    if (Object.keys(back).length > 0) setReturned((was) => ({ ...was, ...back }));
    if (sent.length > 0) onReply((was) => (was && sent.includes(was.key) ? null : was));
  }, [snapshot]);

  useEffect(() => {
    const at = items.findIndex((item) => returned[item.key]?.atOnce);
    if (at < 0) return;
    setCursor({ key: items[at]!.key, index: at });
    setListed(false);
    frame.current?.focus({ preventScroll: true });
  }, [returned]);

  // The card has read it by now: its own effects run before this one.
  useEffect(() => {
    if (returned[activeKey] && !listed) setReturned(({ [activeKey]: _, ...others }) => others);
  }, [returned, activeKey, listed]);

  // The button he used can leave with its card, or have nothing left to do. The keyboard stays here then.
  const hadFocus = frame.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    if (hadFocus && document.activeElement?.matches("body, :disabled")) frame.current?.focus({ preventScroll: true });
  });

  const decided = useMemo(() => new Set(ownerQueue(snapshot).decided.map((item) => item.key)), [snapshot]);

  // When the last card left while the keyboard was on it, `KeepFocus` goes on at the heading of the page.
  if (!active) return null;

  const onOpenTask = (taskId: string, cardSaysSo = false): boolean => {
    if (openTask(taskId) !== false) return true;
    if (!cardSaysSo) {
      toast.error(ar ? arabic`تعذّر فتح تفاصيل العمل في هذه الشاشة.` : "The details of the work could not be opened on this screen.");
    }
    return false;
  };

  const goTo = (at: number) => {
    const target = items[at];
    if (!target) return;
    movedByOwner.current = target.key !== activeKey;
    setCursor({ key: target.key, index: at });
    setListed(false);
  };

  const run: CardProps<OwnerQueueItem>["run"] = async (work) => {
    if (inFlight.current.has(activeKey)) return false;
    inFlight.current.add(activeKey);
    setSaving([...inFlight.current]);
    const button = pressed.current;
    button?.setAttribute("aria-busy", "true");
    const box = isTyping() ? (document.activeElement as HTMLElement) : null;
    // The pressed button leaves with its card. Another Enter must not press what comes in its place.
    frame.current?.focus({ preventScroll: true });
    try {
      const worked = await work();
      // He may be writing to the next card or to the manager by then: the box stays with that.
      if (worked) onReply((was) => (was?.key === activeKey ? null : was));
      else if (!isTyping()) {
        setCursor({ key: activeKey, index });
        // Only from where his press has left the keyboard. He may use another part of the page by now.
        if (document.activeElement === frame.current || document.activeElement === document.body) box?.focus();
      }
      return worked;
    } finally {
      inFlight.current.delete(activeKey);
      setSaving([...inFlight.current]);
      button?.removeAttribute("aria-busy");
      // The buttons can be pressed again. The second tap of an impatient finger is not meant for them.
      if (shownKey.current === activeKey) settle();
    }
  };

  const hold: Hold = (act, { words = "", chosen = [], noProof } = {}) => {
    const step = act.kind === "step_done" ? act.id : null;
    const key = step ? heldKey.step(step) : activeKey;
    const inBox = wordsInBox(activeKey);
    const rememberIt = (unsure?: number) =>
      rememberPress(key, { matter: matterOn(getUiState().snapshot, activeKey) ?? active, step, words: inBox, chosen, unsure });
    const keep = (board: BoardSnapshot) => {
      rememberIt();
      applySnapshot(board, { source: "rpc" });
      return true;
    };
    return run(async () => {
      try {
        const { outcome, snapshot: board } = await rpc.call("holdOwnerAction", act);
        if (outcome === "held") return keep(board);
        applySnapshot(board, { source: "rpc" });
        if (outcome === "no_proof") {
          noProof?.();
          return false;
        }
        toast.info(
          outcome === "taken"
            ? ar ? arabic`قررت هذا قبل لحظات، وذلك القرار هو الذي يُنفَّذ.` : "You decided this a moment ago, and that decision counts."
            : ar ? arabic`انتهى هذا الأمر من قبل، ولم يبقَ لك فيه شيء.` : "This was settled before. Nothing is left for you to do.",
        );
        // Words that did not go out stay in the box.
        return !words;
      } catch (err) {
        // The press may have arrived although its answer got lost. The board tells.
        const board = await rpc.call("getBoardSnapshot", null).then((res) => res.snapshot, () => null);
        if (board?.heldActions?.some((held) => held.key === key && held.state !== "failed")) return keep(board);
        if (board) {
          applySnapshot(board, { source: "rpc" });
          toast.error(ownerErrorText(err, NOT_SAVED, ar));
          return false;
        }
        rememberIt(getUiState().snapshot.updatedAt);
        toast.error(
          ar
            ? arabic`انقطع الاتصال قبل أن يتأكد وصول ما ضغطته. انتظر عودته، ثم تقول لك الصفحة ما حدث.`
            : "The connection broke before this was confirmed. Wait until it is back: the page then shows what became of it.",
        );
        return false;
      }
    });
  };

  const putOff = (until: number, said: OwnerText) =>
    void run(async () => {
      try {
        const { snapshot: board } = await rpc.call("remindMeLater", { key: activeKey, until });
        applySnapshot(board, { source: "rpc" });
        tell({ said, undoKey: activeKey });
        return true;
      } catch (err) {
        toast.error(ownerErrorText(err, NOT_SAVED, ar));
        return false;
      }
    });

  const projectOf = ({ projectId }: OwnerQueueItem) => (projectId ? snapshot.projects.find((p) => p.projectId === projectId) : undefined);
  const project = projectOf(active);
  const title = nameOf(active, snapshot, ar);
  const isDecided = decided.has(activeKey);
  const kind = kindText(active, ar, isDecided);
  /** Its own task is among those that stand still, unless the team goes on with it or has finished it. */
  const ownWaits = active.taskId !== null && active.kind !== "review" && (active.kind !== "decision" || active.card.blocking);
  const behind = active.holds - (ownWaits ? 1 : 0);
  /** An agent that asks for a permission cannot wait until tomorrow, and a decision of the team waits for nobody. */
  const canWait = !isDecided && (active.kind !== "interaction" || active.interaction.category === "user_question");
  const shared = {
    card: activeKey,
    snapshot,
    ar,
    locale,
    busy: saving.includes(activeKey),
    rpc,
    run,
    hold,
    settle,
    pressedAt,
    show: (key = activeKey) => {
      setCursor({ key, index });
      setListed(false);
    },
    returned: returned[activeKey],
    onOpenTask,
    onReply: (target: Omit<ReplyTarget, "key" | "about">) => {
      pressedAt.current = null;
      onReply({ ...target, key: activeKey, about: shortened(title, 60) });
    },
    onWhenAsked,
    tell,
    remind: canWait
      ? {
          label: ar ? arabic`لاحقاً` : "Later",
          ways: [
            {
              label: ar ? arabic`ذكّرني بعد ساعتين` : "Remind me in 2 hours",
              onClick: () => putOff(Date.now() + 2 * 3_600_000, { ar: arabic`سنذكّرك بعد ساعتين`, en: "We will remind you in 2 hours" }),
            },
            {
              label: ar ? arabic`ذكّرني غداً صباحاً` : "Remind me tomorrow morning",
              onClick: () => putOff(tomorrowMorning(), { ar: arabic`سنذكّرك غداً صباحاً`, en: "We will remind you tomorrow morning" }),
            },
          ],
        }
      : null,
  };

  return (
    <section
      ref={frame}
      className="cc-owner-card"
      // The one he stands at, for the page that keeps his place.
      data-matter={index > 0 && !listed ? activeKey : undefined}
      aria-label={label}
      tabIndex={-1}
      onClickCapture={(e: MouseEvent) => {
        // The keyboard has no place on the screen, and a button over the page none on the card.
        pressedAt.current = e.detail === 0 || (e.target as Element).closest("[role='dialog']") ? null : e.clientY;
        const now = Date.now();
        /** The page has just opened, and the click before it was meant for something else. */
        const opens = e.detail > 1 && now <= openedAt.current + SETTLE_MS;
        if (e.detail === 0 || (now > settledAt.current && !opens)) {
          pressed.current = (e.target as Element).closest("button");
          return;
        }
        e.preventDefault();
        e.stopPropagation();
      }}
      // What goes out later, from the box below for example, was not started by this button.
      onClick={() => {
        pressed.current = null;
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !listed) return;
        setListed(false);
        place.current?.focus();
      }}
    >
      <header className="cc-owner-card-head">
        {listed ? (
          <p className="cc-owner-card-from">
            <bdi>{label}</bdi>
          </p>
        ) : (
          <>
            {project ? <ProjectAvatar projectId={project.projectId} name={project.name} size="xs" /> : null}
            <p className="cc-owner-card-from">
              {project ? (
                <>
                  <bdi>{project.name}</bdi>{" "}
                </>
              ) : null}
              {kind}
              {behind > 0 ? (
                <span>
                  {ar ? arabic`، ` : ", "}
                  {/* The number stays with its noun. */}
                  {holdsUpText(behind, kind, ar).replace(/(\d) /g, "$1\u00a0")}
                </span>
              ) : null}
            </p>
          </>
        )}
        {items.length > 1 ? (
          <div className="cc-owner-card-steps">
            {index > 0 && !listed ? (
              <button type="button" className="cc-round-btn" aria-label={ar ? arabic`السابق` : "Previous"} onClick={() => goTo(index - 1)}>
                <Onward back />
              </button>
            ) : null}
            <button
              ref={place}
              type="button"
              className="cc-owner-card-place"
              aria-expanded={listed}
              aria-controls={listId}
              aria-label={listed ? undefined : ar ? arabic`${index + 1} من ${items.length}، أظهر الكل` : `${index + 1} of ${items.length}, show all`}
              onClick={() => {
                // The second tap of a finger that opened the list would close it.
                settle();
                setListed((was) => !was);
              }}
            >
              {listed ? (
                ar ? arabic`إغلاق القائمة` : "Close the list"
              ) : (
                <bdi dir="ltr">
                  {index + 1}/{items.length}
                </bdi>
              )}
            </button>
            {listed ? null : (
              <button
                type="button"
                className="cc-round-btn"
                disabled={index >= items.length - 1}
                aria-label={ar ? arabic`التالي` : "Next"}
                onClick={() => goTo(index + 1)}
              >
                <Onward />
              </button>
            )}
          </div>
        ) : null}
      </header>
      {listed ? (
        <ul id={listId} className="cc-matter-list" aria-label={label}>
          {items.map((item, i) => {
            const about = nameOf(item, snapshot, ar);
            return (
              <li key={item.key}>
                <button
                  type="button"
                  className="cc-matter-row"
                  aria-current={item.key === activeKey ? "true" : undefined}
                  onClick={() => {
                    goTo(i);
                    settle();
                    frame.current?.focus({ preventScroll: true });
                  }}
                >
                  <span className="cc-matter-from">
                    {kindText(item, ar, decided.has(item.key))}
                    {projectOf(item) ? <>{ar ? arabic`، ` : ", "}<bdi>{projectOf(item)!.name}</bdi></> : null}
                  </span>
                  <span className="cc-matter-about cc-row-whole" dir={resolveTextDir(about, locale)}>
                    {shortened(about, 90)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <>
          {/* The keyboard stays where it is while another matter comes. This way he hears which one. */}
          <h2 className="cc-owner-card-title" aria-live="polite" dir={resolveTextDir(title, locale)}>
            {title}
          </h2>
          {/* A picture that arrives late, or does not arrive, moves the buttons below it. */}
          <div key={activeKey} className="cc-owner-card-body" onLoadCapture={settle} onErrorCapture={settle}>
            {active.kind === "decision" || active.kind === "escalation" ? (
              <AnswerCard {...shared} about={active} isDecided={isDecided} />
            ) : active.kind === "interaction" ? (
              <InteractionCard {...shared} about={active} />
            ) : active.kind === "takeover" ? (
              <TakeoverCard {...shared} about={active} />
            ) : active.kind === "review" ? (
              <ReviewCard {...shared} about={active} />
            ) : active.kind === "own_step" ? (
              <StepCard {...shared} about={active} />
            ) : active.kind === "sign_in" ? (
              <SignInCard
                {...shared}
                about={active}
                others={(first, last) => <OtherWays ar={ar} locale={locale} busy={shared.busy} ways={[first, shared.remind, last]} />}
              />
            ) : (
              <StartCard {...shared} about={active} />
            )}
          </div>
        </>
      )}
    </section>
  );
}

const projectNameOf = ({ projectId }: { projectId: string | null }, { projects }: BoardSnapshot): string =>
  projects.find((p) => p.projectId === projectId)?.name ?? "";

/** The one name of a matter: on its card, in the lists, in a notice and in the quick search. */
export function nameOf(item: OwnerQueueItem, snapshot: BoardSnapshot, ar: boolean): string {
  const task = snapshot.tasks.find((t) => t.id === item.taskId);
  switch (item.kind) {
    case "decision":
      return item.card.prompt;
    case "escalation":
      return task ? taskName(task) : plainTitle(humanizeTechnicalText(item.esc.obstacleSummary, ar).plain);
    case "interaction":
      return requestTitle(item.interaction, projectNameOf(item, snapshot), ar);
    case "takeover":
      return askedOfHim(item.session, snapshot, ar)[0]!;
    case "sign_in":
      return signInTitle(item.signIn, ar);
    default:
      return taskName(item.task);
  }
}

/** What the question is about, when it always comes to him, in the words of the setting. */
const COMES_TO_HIM: Partial<Record<ConfirmedMatter, OwnerText>> = {
  financial_spend: { ar: arabic`نسألك لأن الأمر يخص المال`, en: "We ask you because this is about money" },
  live_public_release: { ar: arabic`نسألك لأن الأمر يخص النشر للناس`, en: "We ask you because this is about publishing to people" },
  physical_hardware_or_keys: { ar: arabic`نسألك لأن الأمر يخص أجهزتك ومفاتيحك`, en: "We ask you because this is about your devices and keys" },
  legal_or_policy: { ar: arabic`نسألك لأن الأمر يخص القانون`, en: "We ask you because this is about the law" },
  final_launch_signoff: { ar: arabic`نسألك لأن الأمر يخص الإطلاق النهائي`, en: "We ask you because this is about the final launch" },
};

/** Why this comes to him, and the way to the setting that decides it. */
function WhyAsked({ gate, locale, onOpen }: { gate: ConfirmedMatter; locale: BoardLocale; onOpen: (() => void) | undefined }) {
  const says = COMES_TO_HIM[gate]?.[locale];
  return says && onOpen ? (
    <button type="button" className="cc-quiet-btn cc-why-asked" onClick={onOpen}>
      {says}
      <Onward />
    </button>
  ) : null;
}

/** What else he can do with the matter. Folded, because the answers above it are what he came for. */
function OtherWays({
  ar,
  locale,
  busy,
  unclear,
  ways,
  technical = [],
  children = null,
}: {
  ar: boolean;
  locale: BoardLocale;
  busy: boolean;
  /** He does not understand what he is asked. Who needs that does not look for it in a fold. */
  unclear?: false | (() => void);
  /** What he is most likely to look for stands first. */
  ways: readonly (false | null | undefined | Way | Choice)[];
  /** What means something only to a specialist. It stands last, in a fold of its own. */
  technical?: readonly string[];
  children?: ReactNode;
}) {
  const shown = ways.filter((way) => way !== false && way !== null && way !== undefined);
  const texts = technical.map((text) => text.trim()).filter((text, i, all) => text && all.indexOf(text) === i);
  const hasTechnical = texts.length > 0 || children !== null;
  const [open, setOpen] = useState(false);
  const id = useId();
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) bringIntoSight(place.current!);
  }, [open]);
  const isFold = shown.length > 0 || hasTechnical;
  useStep(open && isFold, () => {
    // He may be further down in it, and what stood below the card would come up under his eyes.
    place.current!.firstElementChild!.scrollIntoView?.({ block: "nearest" });
    setOpen(false);
  });
  if (!isFold && !unclear) return null;
  return (
    <div className="cc-fold" ref={place}>
      <div className="cc-other-row">
        {isFold ? (
          <button type="button" className="cc-quiet-btn cc-fold-btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen((was) => !was)}>
            <span>{ar ? arabic`شيء آخر` : "Something else"}</span>
            <Chevron open={open} />
          </button>
        ) : null}
        {unclear ? (
          <button type="button" className="cc-quiet-btn" disabled={busy} onClick={unclear}>
            {ar ? arabic`لم أفهم السؤال` : "I don't understand this"}
          </button>
        ) : null}
      </div>
      {open ? (
        <div id={id} className="cc-fold-body">
          {shown.length > 0 ? (
            <div className="cc-other-ways">
              {shown.map((way) =>
                "ways" in way ? (
                  <ChoiceOfWays key={way.label} {...way} locale={locale} busy={busy} />
                ) : (
                  <WayButton key={way.label} {...way} locale={locale} busy={busy} />
                ),
              )}
            </div>
          ) : null}
          {hasTechnical ? (
            <Fold label={ar ? arabic`التفاصيل التقنية` : "Technical details"}>
              <Notes texts={texts} locale={locale} />
              {children}
            </Fold>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const WayButton = ({ label, words, notes, locale, busy, onClick }: Way & { locale: BoardLocale; busy: boolean }) => (
  <AnswerButton title={label} summary={words ?? ""} notes={notes} locale={locale} quiet disabled={busy} onClick={onClick} />
);

function ChoiceOfWays({ label, ways, locale, busy }: Choice & { locale: BoardLocale; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const choice = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) bringIntoSight(choice.current!);
  }, [open]);
  return (
    <>
      <AnswerButton title={label} locale={locale} quiet disabled={busy} aria-expanded={open} onClick={() => setOpen((was) => !was)} after={<Chevron open={open} />} />
      {open ? (
        <div ref={choice} className="cc-other-ways cc-choice-of-ways" role="group" aria-label={label}>
          {ways.map((way) => (
            <WayButton key={way.label} {...way} locale={locale} busy={busy} />
          ))}
        </div>
      ) : null}
    </>
  );
}

function Notes({ texts, locale }: { texts: readonly string[]; locale: BoardLocale }) {
  return texts.map((text) => <MoreText key={text} text={text} locale={locale} className="cc-owner-card-note" />);
}

/** The confirmation left together with the button that had the focus. The keyboard stays on the card. */
const keepFocus = (el: HTMLElement | null) => {
  if (document.activeElement === document.body) el?.focus({ preventScroll: true });
};

/** Other buttons stand on the same card now: a second click on its way was meant for the ones before. */
function useSettled(buttons: string, settle: () => void) {
  const before = useRef(buttons);
  useLayoutEffect(() => {
    if (before.current !== buttons) settle();
    before.current = buttons;
  }, [buttons]);
}

type FoundGate = ReturnType<typeof ownerGateOf>;
type Gate = Exclude<FoundGate, "none">;
const gatesIn = (found: readonly FoundGate[]): Gate[] => [...new Set(found)].filter((gate): gate is Gate => gate !== "none");
/** Words that only go along with an act are looked at by themselves. What they refuse is no order, what stands behind it is. */
const gatesInWords = (words: string): Gate[] => gatesIn([findOwnerGate(withoutPutOff(words), "answer")]);

/** What an answer does beside what it says, before he presses it. */
type OwnerNote = readonly [ar: string, en: string];
const ASKS_AGAIN = [arabic`نسألك مرة ثانية قبل التنفيذ`, "We ask you once more before it happens"] as const;
/** It names both: what waits and what does not. */
const STOPS_WORK = [arabic`ينتظر هذا العمل عودتك، ويستمر الباقي`, "This work waits until you come back to it, the rest goes on"] as const;
/** "Go on without this" names the work that it leaves out. */
const leavesOut = (work?: TaskItem): OwnerNote => {
  const name = work && isolated(shortened(taskName(work), 60));
  return name
    ? [arabic`ينتظر «${name}» عودتك، ويستمر الباقي`, `“${name}” waits until you come back to it, the rest goes on`]
    : [arabic`ينتظر هذا الأمر وحده، ويستمر الباقي`, "Only this matter waits, the rest goes on"];
};
const ADDS_WORDS = [arabic`تكمله بكلماتك`, "You add a few words"] as const;
const TICK_FIRST = [arabic`ضع أولاً العلامات أعلاه`, "First tick the boxes above"] as const;
const BRINGS_FILE = [arabic`تُفتح محادثة المدير لترفق الملف فيها`, "The manager's chat opens, and you attach the file there"] as const;
/** Before the manager has a chat. */
const NAMES_FILE = [arabic`تكتب لنا أين نجد الملف`, "You tell us where the file is"] as const;
/** He says that he hands over a file himself. "Attach it to the release" is an order to the team. */
const PROMISES_FILE = new RegExp(
  [
    arabic`(?<!\\p{L})[وف]?سارفق`,
    arabic`(?<!\\p{L})[وف]?سا(?:رفع|رسل|قدم|عطي|وفر|زود|شارك)\\p{L}*(?: \\p{L}+){0,2} (?:ب|ال|بال)?(?:صور|ملف|مستند|وثيق|اثبات|عقد|لقط|فاتور|شهاد|رخص)`,
    "\\bi(?:'ll| will|(?: [^\\s,;.]+){1,8} and will) (?:attach|upload)\\b",
    "\\bi(?:'ll| will) (?:send|give|provide|share|submit)(?: [^\\s,;.]+){0,3} (?:files?|pictures?|photos?|images?|screenshots?|documents?|proof|contract|invoice|certificate|licen[cs]e|scan|pdf)\\b",
  ].join("|"),
  "u",
);
const promisesFile = (text: string) => PROMISES_FILE.test(normalizeForMatching(text));
/** So many answers he takes in at a glance. Of more than these the best 3 stay, the others are one press away. */
const MOST_ANSWERS = 4;

/** What he pressed and is asked about once more. `words`: the part of it that stands in the writing box. */
type Asked<T> = { what: T; words: string; stood: string };

/** It ends when he leaves the card, or goes on writing: then the words are not the ones he was asked about. */
function useAsked<T>(card: string): [Asked<T> | null, (asked: Asked<T> | null) => void] {
  const [asked, setAsked] = useKept<Asked<T> | null>(askedAgainOn(card), null);
  const [inBox] = useKept(wordsFor(card), "");
  return [asked?.words && inBox.trim() !== asked.words ? null : asked, (next) => setAsked(() => next)];
}

/** The box opens again with the words that did not go out after all, unless he writes something else by now. */
function useReturned(returned: Returned | undefined, open: (chosen: readonly string[]) => void) {
  useEffect(() => {
    if (returned?.writes && !isTyping()) open(returned.chosen);
  }, [returned]);
}

function scrollerOf(el: HTMLElement): Element {
  for (let at = el.parentElement; at; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  }
  return document.scrollingElement ?? document.documentElement;
}

/** The page that scrolls, and where this stands below its upper edge. */
function placeOf(el: HTMLElement): { page: Element; top: number; bottom: number } {
  const page = scrollerOf(el);
  const edge = Math.max(0, page.getBoundingClientRect().top);
  const { top, bottom } = el.getBoundingClientRect();
  return { page, top: top - edge, bottom: bottom - edge };
}

/** What opened below the edge moves up, but never so far that its own first line leaves. */
function bringIntoSight(opened: HTMLElement) {
  const { page, top, bottom } = placeOf(opened);
  // On a phone held sideways the writing row lies over the end of the page.
  const covered = parseFloat(getComputedStyle(page).scrollPaddingBlockEnd) || 0;
  const height = Math.min(window.innerHeight, page.getBoundingClientRect().bottom) - Math.max(0, page.getBoundingClientRect().top) - covered;
  page.scrollTop += Math.max(0, Math.min(bottom + 8 - height, top - 8));
}

/** So far below his finger, "Back" and the "Yes" above it are both out of its reach. */
const CLEAR = 112;

/**
 * How far the page moves for the second question, and the space that comes in above its buttons. "Back" goes to
 * where he pressed, but only as long as the card stays in sight from its first line. On a low screen the line with
 * the project stays (it sticks), and the reason, what will happen and both buttons stand below it.
 */
export function secondQuestionPlace({
  finger,
  top,
  bottom,
  card,
  head,
  question,
  back,
}: {
  /** Null: a key, or the box below, opened it. */
  finger: number | null;
  /** The part of the page he sees. */
  top: number;
  bottom: number;
  /** Where the card and the second question begin, and how high the line with the project is. */
  card: number;
  head: number;
  question: number;
  back: { top: number; bottom: number };
}): { move: number; between: number } {
  const off = finger === null ? 0 : (back.top + back.bottom) / 2 - finger;
  /** Further than this the reason would leave, and less than that would leave "Back" below the edge. */
  const most = question - top - head;
  const least = Math.min(back.bottom + 8 - bottom, most);
  const to = (furthest: number) => Math.max(Math.min(off, furthest), least);
  const isNear = (move: number) => finger !== null && off - move > 16 && off - move < CLEAR;
  let move = to(card - top - 8);
  // There is no room to put both buttons below his finger, so the page goes on until "Back" is there.
  if (isNear(move) && finger! + CLEAR + 32 > bottom) move = to(most);
  return { move, between: isNear(move) ? CLEAR - (off - move) : 0 };
}

/** Puts the second question there. Returns how the page goes back. */
function bringTo(finger: number | null, question: HTMLElement, buttons: HTMLElement, back: HTMLElement): () => void {
  const card = question.closest<HTMLElement>(".cc-owner-card") ?? question;
  const { page } = placeOf(question);
  const before = page.scrollTop;
  const view = page.getBoundingClientRect();
  const { move, between } = secondQuestionPlace({
    finger,
    top: Math.max(0, view.top),
    bottom: Math.min(window.innerHeight, view.bottom),
    card: card.getBoundingClientRect().top,
    head: card.querySelector<HTMLElement>(".cc-owner-card-head")?.offsetHeight ?? 0,
    question: question.getBoundingClientRect().top,
    back: back.getBoundingClientRect(),
  });
  page.scrollTop += move;
  if (between > 0) buttons.style.marginBlockStart = `${between}px`;
  if (finger !== null) {
    const { top, height } = back.getBoundingClientRect();
    // At the upper end of the page it cannot move any further down.
    const missing = finger - top - height / 2;
    if (move < 0 && missing > 0) question.style.marginBlockStart = `${missing}px`;
  }
  return () => void (page.scrollTop = before);
}

/**
 * Asks once more and repeats exactly what goes out. "Back" stands where he pressed, so a second tap on that
 * place agrees to nothing. "Yes" is above it, where it is in sight as well.
 */
function Confirm({
  ar,
  locale,
  busy,
  settle,
  pressedAt,
  gates,
  why,
  said,
  what,
  meanings,
  texts,
  children,
  onYes,
  onBack,
}: Pick<CardProps<unknown>, "ar" | "locale" | "busy" | "settle" | "pressedAt"> & {
  gates: readonly Gate[];
  /** Why he is asked, where it is none of the 5 matters. */
  why?: string;
  /** What he answered or allows, word for word. */
  said?: { label: string; words: string };
  /** What comes of it, in our words. */
  what: string;
  /** His own words can mean yes or no, so he says it with one of these in the place of the yes. */
  meanings?: readonly { label: string; what: string; onPress: () => void }[];
  texts: readonly string[];
  children?: ReactNode;
  onYes: () => void;
  onBack: () => void;
}) {
  const question = useRef<HTMLDivElement>(null);
  const buttons = useRef<HTMLDivElement>(null);
  const goBack = useRef(() => {});
  useStep(true, () => !busy && onBack());
  useLayoutEffect(() => {
    settle();
    const backButton = buttons.current!.lastElementChild as HTMLButtonElement;
    goBack.current = bringTo(pressedAt.current, question.current!, buttons.current!, backButton);
    backButton.focus({ preventScroll: true });
    return settle;
  }, []);
  /** The pressed button leaves with the question, and the keyboard must not leave the card with it. */
  const back = (e: SyntheticEvent<HTMLElement>) => {
    e.currentTarget.closest("section")?.focus({ preventScroll: true });
    onBack();
    // By then the answers stand there again.
    requestAnimationFrame(goBack.current);
  };
  const yes = ar ? arabic`نعم، نفّذه` : "Yes, do it";
  const reasons = [why ?? "", ...gates.map((gate) => ownerGateReason(gate, ar))].filter(Boolean);
  // Nothing is cut here: what he does not see he has not confirmed.
  const more = texts
    .map((text) => text.trim())
    .filter((text, i, all) => text && text !== said?.words.trim() && all.indexOf(text) === i);
  return (
    <div ref={question} className="cc-confirm" role="group" aria-label={ar ? arabic`تأكيد` : "Confirm"} onKeyDown={(e) => e.key === "Escape" && back(e)}>
      {reasons.map((reason) => (
        <p key={reason} className="cc-owner-card-note">
          {reason}
        </p>
      ))}
      {said ? (
        <p className="cc-confirm-what" dir={ar ? "rtl" : "ltr"}>
          {said.label}
          <OwnDir>{said.words}</OwnDir>
        </p>
      ) : null}
      {more.map((text) => (
        <p key={text} className="cc-owner-card-note" dir={resolveTextDir(text, locale)}>
          {text}
        </p>
      ))}
      {meanings ? null : (
        <p className={said ? "cc-owner-card-note" : "cc-confirm-what"} dir={ar ? "rtl" : "ltr"}>
          {ar ? arabic`سيحدث بعد التأكيد: ` : "After you confirm: "}
          {what}
        </p>
      )}
      {children}
      <div ref={buttons} className="cc-answers">
        {meanings?.map((it) => (
          <AnswerButton key={it.label} title={it.label} notes={[asSentence(it.what)]} locale={locale} disabled={busy} onClick={it.onPress} />
        )) ?? (
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy} onClick={onYes}>
            {yes}
          </button>
        )}
        <button type="button" className="cc-answer-btn" disabled={busy} onClick={back}>
          {ar ? arabic`رجوع` : "Back"}
        </button>
      </div>
    </div>
  );
}

const asSentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const yourAnswer = (ar: boolean) => (ar ? arabic`جوابك: ` : "Your answer: ");

/** What a button does beside what it says. It describes the button, so its name stays the answer itself. */
function Effects({ id, notes }: { id: string; notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <span id={id} className="cc-answer-effects">
      {notes.map((note) => (
        <span key={note} className="cc-answer-note">
          {note}{" "}
        </span>
      ))}
    </span>
  );
}

/** One answer, or one of the other ways. With a `role` it is ticked first and sent later. */
function AnswerButton({
  title,
  summary = "",
  notes = [],
  locale,
  bright = false,
  quiet = false,
  disabled,
  after,
  onClick,
  ...tick
}: {
  title: string;
  summary?: string;
  notes?: readonly string[];
  locale: BoardLocale;
  bright?: boolean;
  /** As small as the other ways under the answers. */
  quiet?: boolean;
  disabled: boolean;
  after?: ReactNode;
  onClick: () => void;
  role?: "checkbox" | "radio";
  "aria-checked"?: boolean;
  "aria-expanded"?: boolean;
  tabIndex?: number;
}) {
  const id = useId();
  return (
    <button
      type="button"
      className={quiet ? "cc-other-btn" : tick.role ? "cc-answer-btn cc-tick-btn" : bright ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"}
      disabled={disabled}
      aria-labelledby={summary ? `${id}-title ${id}-summary` : `${id}-title`}
      aria-describedby={notes.length > 0 ? `${id}-notes` : undefined}
      onClick={onClick}
      {...tick}
    >
      {tick.role ? <span className="cc-tick" aria-hidden="true" /> : null}
      <span className="cc-answer-text" dir={resolveTextDir(title, locale)}>
        <span id={`${id}-title`} className="cc-answer-title">
          {title}
        </span>
        {summary ? (
          <span id={`${id}-summary`} className="cc-answer-note" dir={resolveTextDir(summary, locale)}>
            {summary}
          </span>
        ) : null}
        <Effects id={`${id}-notes`} notes={notes} />
      </span>
      {after}
    </button>
  );
}

type AnswerItem = OwnerQueueItem & { kind: "decision" | "escalation" };

/** What the card shows of a matter, and what each part of it means as an answer. */
function readMatter(item: AnswerItem, snapshot: BoardSnapshot, locale: BoardLocale): { title: string; notes: string[]; aside: string[]; layout: AnswerLayout } {
  const ar = locale === "ar";
  const title = nameOf(item, snapshot, ar);
  const built = item.kind === "escalation" ? buildOwnerCardLayout(item.esc, title, locale) : buildQuestionLayout(item.card, locale);
  // The recommended ones first, here, so that several answers go out in the order on the screen.
  const options = [...built.options].sort((a, b) => Number(Boolean(b.recommended)) - Number(Boolean(a.recommended)));
  const plain = (text: string) => humanizeTechnicalText(text, ar).plain;
  const said = [title.trim()];
  const once = (text: string) => text.trim() !== "" && !said.includes(text.trim()) && said.push(text.trim()) > 0;
  const notes = (
    item.kind === "escalation" ? [plain(item.esc.plainSummary || item.esc.obstacleSummary), plain(item.esc.whyHumanNeeded)] : [item.card.recommendation]
  ).filter(once);
  /** What an agent explains above its own fields. A layout of ours has no such block here. */
  const explains = [built.spec.blocks.find((b) => b.type === "summary_header")?.subtitle ?? ""].filter(once);
  const asksForWords = built.spec.blocks.some((b) => b.type === "structured_form" || b.type === "parameter_controls");
  const inSight = notes.length === 0 || asksForWords;
  return { title, notes: inSight ? [...notes, ...explains] : notes, aside: inSight ? [] : explains, layout: { ...built, options } };
}
type Matter = ReturnType<typeof readMatter>;

/** What goes out for this draft, with words of his or without them, as the card stands now. */
function answerOf({ layout }: Matter, draft: AnswerDraft, words = ""): ResolvedAnswer | null {
  if (words && !draft.picked && !draft.replyId) return writtenAnswer(layout, words, words, draft.payload);
  const { answer } = resolveOwnerAnswer(layout, draft);
  return answer && words ? writtenAnswer(layout, words, answer.label, draft.payload, answer.options) : answer;
}

/** A look he wants to choose later. In the place of an option, so that it is there again when he takes it back. */
const WAIT_FOR_ME = "wait for me";
/** He pressed something that says by itself that it waits. */
const WAITS: HisPress = { meant: "wait", matter: "none" };

/** What comes of his words when he does not agree. `isLast`: the board itself asks whether the project is finished. */
function whatComesOfNo(meant: "instead" | "wait", matter: ConfirmedMatter, { hasWork, isLast }: { hasWork: boolean; isLast: boolean }, ar: boolean): string {
  if (isLast) {
    if (meant === "instead") return ar ? arabic`يبقى المشروع مفتوحاً، وكلماتك هي العمل التالي` : "the project stays open, and your words are the next work";
    return ar ? arabic`يبقى المشروع مفتوحاً، ونسألك مرة أخرى غداً` : "the project stays open, and we ask you again tomorrow";
  }
  const nothing =
    matter === "financial_spend"
      ? ar ? arabic`لا يُدفع شيء` : "nothing is paid"
      : matter === "live_public_release"
        ? ar ? arabic`لا يُنشر شيء` : "nothing is published"
        : null;
  if (meant === "instead") {
    const refused = nothing ?? (ar ? arabic`لا يُنفَّذ ما سألناك عنه` : "what we asked you about is not done");
    return ar ? arabic`${refused}، ويكمل الفريق العمل بما كتبته` : `${refused}, and the team goes on with what you wrote`;
  }
  const refused = nothing ?? (ar ? arabic`لا يُنفَّذ شيء من ذلك` : "nothing of it is done");
  if (!hasWork) return ar ? arabic`${refused} حتى تعود وتغيّر جوابك` : `${refused} until you come back and change your answer`;
  return ar ? arabic`${refused}، وينتظر هذا العمل عودتك` : `${refused}, and this work waits until you come back to it`;
}

/** The line of the server about who chose what. A card of a decision says that itself. */
const WHO_CHOSE = /يمكنك تغييره|\bYou can (?:still )?change it\b/;

/** What a question was answered with, by him or by the team. */
function decidedAnswer(card: DecisionCard, options: readonly AnswerOption[], ar: boolean): { ids: string[]; text: string } {
  const byHim = card.status === "answered";
  const chosen = byHim ? card.selectedChoices : card.appliedChoice ? [card.appliedChoice] : card.recommendedChoices;
  return {
    ids: options.filter((o) => chosen.some((text) => sameText(o.value, text))).map((o) => o.id),
    text: byHim ? answerInWords(card, ar) : chosen.join(ar ? arabic`، ` : ", "),
  };
}

/** A question, a choice between designs, or an obstacle with its possible solutions. */
function AnswerCard({ about: item, isDecided, ...shared }: CardProps<AnswerItem> & { isDecided: boolean }) {
  const { snapshot, ar, locale, busy, rpc, run, hold, tell, settle, show, returned, onOpenTask, onReply, onWhenAsked, remind } = shared;
  const [asked, setAsked] = useAsked<AnswerDraft>(item.key);
  const [zoomedId, setZoomedId] = useState<string | null>(null);
  const openSession = useOpenSession(ar);
  const navigate = useRoomNavigate();
  const act = boardAction(ar);
  const esc: EscalationItem | null = item.kind === "escalation" ? item.esc : null;
  const card: DecisionCard | null = item.kind === "decision" ? item.card : null;
  const name = nameOf(item, snapshot, ar);
  const matter = useMemo(() => readMatter(item, snapshot, locale), [esc, card, name, locale]);
  const { title, layout } = matter;
  const { options } = layout;
  const decided = isDecided && card ? decidedAnswer(card, options, ar) : null;
  const [draft, setDraft] = useKept<AnswerDraft>(
    item.key,
    decided && layout.multi ? { ...EMPTY_ANSWER_DRAFT, picked: decided.ids } : EMPTY_ANSWER_DRAFT,
  );
  const researching = esc?.researchStatus === "researching";
  const ownWords = !card || card.allowManual;

  /** What a new project is for. It allows nothing yet: whatever costs money or goes public later is asked for itself. */
  const isGoal = card !== null && card.askedByBoard === true && card.category === "requirements";
  /** Which of the 5 matters he would agree to. */
  const gatesOf = (answer: ResolvedAnswer) => (isGoal ? [] : gatesIn(agreedTo(answer).map((text) => ownerGateOf(item, text))));
  const managerChat = snapshot.projects.find((p) => p.projectId === item.projectId)?.gmThreadId ?? null;
  const bringsFile = (option: AnswerOption) => promisesFile(option.value);
  const needsWords = (option: AnswerOption) => ownWords && !(managerChat && bringsFile(option)) && choiceNeedsWords(esc ?? card!, option.value);
  const scope = esc ? "task" : (card!.ownerGate ?? "none") !== "none" ? "gate" : "question";
  const toTick = layout.spec.blocks.flatMap((b) => (b.type === "checklist_gate" ? boxesToTick(b) : []));
  const allTicked = toTick.every((it) => draft.payload.checklist?.[it.id]);
  const restsAfter = (value: string, intent?: OwnerAnswerIntent) => (intent ? intent === "hold" : choiceStopsWork(esc ?? card!, value, scope));
  /** What each answer does beside what it says. Nothing stops when no work stands behind the question. */
  const effects = useMemo(() => {
    const of = (draftOfIt: Partial<AnswerDraft>, value: string, intent?: OwnerAnswerIntent, adds: OwnerNote | null = null): OwnerNote[] => {
      const answer = answerOf(matter, { ...EMPTY_ANSWER_DRAFT, ...draftOfIt });
      const rests = restsAfter(value, intent);
      const stops = item.taskId !== null && rests;
      const waits = toTick.length > 0 && !rests && !refuses(value);
      // Only for what is known to be one of the 5: before somebody has read it, every question of its kind would say so.
      const asksAgain = answer !== null && gatesOf(answer).some((gate) => gate !== "approval");
      return [...(waits ? [TICK_FIRST] : []), ...(adds ? [adds] : []), ...(intent === "hold" ? [leavesOut(snapshot.tasks.find((t) => t.id === item.taskId))] : stops ? [STOPS_WORK] : []), ...(asksAgain ? [ASKS_AGAIN] : [])];
    };
    return new Map([
      ...options.map((o) => {
        const adds = !needsWords(o) ? (managerChat && bringsFile(o) ? BRINGS_FILE : null) : bringsFile(o) ? NAMES_FILE : ADDS_WORDS;
        return [o.id, of({ picked: [o.id] }, o.value, o.intent, adds)] as const;
      }),
      ...layout.replies.map((r) => [r.id, of({ replyId: r.id }, r.value, r.intent)] as const),
    ]);
  }, [matter, managerChat]);
  const effectsOf = (id: string) => (effects.get(id) ?? []).filter((text) => text !== TICK_FIRST || !allTicked).map((text) => text[ar ? 0 : 1]);
  /** It goes ahead with what he is to do first. */
  const isTooEarly = (id: string) => !allTicked && Boolean(effects.get(id)?.includes(TICK_FIRST));

  const standing = (now: Matter, answer: ResolvedAnswer) => JSON.stringify([now.title, now.notes, now.aside, answer]);
  const leadsToChat = (answer: ResolvedAnswer) => managerChat !== null && answer.options.some((o) => effects.get(o.id)?.includes(BRINGS_FILE));
  const save = async (answer: ResolvedAnswer, pressed?: HisPress) => {
    const written = answer.reply?.id === "written";
    const went = await hold(esc ? obstacleAct(esc.id, answer, pressed) : questionAct(card!.id, answer, pressed), {
      words: written ? answer.reply!.value : "",
      chosen: written ? answer.options.map((o) => o.id) : [],
    });
    if (went && leadsToChat(answer) && !saidNo(pressed)) navigate.toThread(managerChat!, { split: true });
    return went;
  };
  /** `words`: what he wrote in the box. He can be at another card by then, and this one can have changed. */
  const give = async (chosen: Partial<AnswerDraft>, words = ""): Promise<boolean> => {
    const { payload } = (keptState.get(item.key) as AnswerDraft | undefined) ?? EMPTY_ANSWER_DRAFT;
    const what = { ...EMPTY_ANSWER_DRAFT, payload, ...chosen };
    const board = getUiState().snapshot;
    const current = matterOn(board, item.key);
    const now = current?.kind === "decision" || current?.kind === "escalation" ? readMatter(current, board, locale) : matter;
    const answer = answerOf(now, what, words);
    if (answer && gatesOf(answer).length === 0) return save(answer);
    setAsked({ what, words, stood: answer ? standing(now, answer) : "" });
    show();
    return false;
  };
  /** In his own words, alone or together with what he chose. */
  const write = (ids: readonly string[] = []) => {
    const chosen = options.filter((o) => ids.includes(o.id));
    onReply({
      limit: esc ? FIELD_LIMITS.escalationAnswer - roomFor(chosen) : FIELD_LIMITS.decisionAnswer,
      ...(chosen.length > 0 ? { chosen: chosen.map((o) => o.title).join(ar ? arabic`، ` : ", ") } : {}),
      send: (words) => give(chosen.length > 0 ? { picked: chosen.map((o) => o.id) } : {}, words),
    });
  };
  /** It agrees to nothing, so he is not asked once more. */
  const waitForMe = (why = "") => {
    const words = why || waitForMeLabel(ar);
    return hold(questionAct(card!.id, writtenAnswer(layout, words, words, EMPTY_ANSWER_DRAFT.payload), WAITS), { words: why, chosen: [WAIT_FOR_ME] });
  };
  /** They wait already. Without a word it stays as it is. */
  const sayWhy = () =>
    onReply({ limit: FIELD_LIMITS.decisionAnswer, chosen: waitForMeLabel(ar), send: async (words) => words === "" || waitForMe(words) });
  const choose = (chosen: readonly AnswerOption[]) => {
    const ids = chosen.map((o) => o.id);
    if (chosen.some(needsWords)) write(ids);
    else void give({ picked: ids });
  };
  useReturned(returned, (chosen) => (chosen.includes(WAIT_FOR_ME) ? sayWhy() : write(chosen)));

  // Another wording meanwhile, of the answer or of the question, is another matter: he chooses again.
  const answer = asked && answerOf(matter, asked.what, asked.words);
  const confirming = answer && standing(matter, answer) === asked!.stood ? answer : null;
  useAnswerOffer(ownWords && !isDecided && !confirming ? () => write() : null);

  // The picture he looks at is always the one of the design he would choose.
  const zoomed = options.find((o) => o.id === zoomedId && o.design);

  useSettled(JSON.stringify([zoomed?.id, title, matter.notes, matter.aside, esc?.researchStatus, layout.spec.blocks]), settle);

  if (asked && confirming) {
    const { checklist, parameters, formValues } = confirming.payload ?? {};
    const setByHim = layout.spec.blocks.filter(
      (b) =>
        (b.type === "checklist_gate" && checklist) ||
        (b.type === "parameter_controls" && parameters) ||
        (b.type === "structured_form" && formValues),
    );
    const { reply } = confirming;
    const isWritten = reply?.id === "written";
    const rests =
      confirming.options.some((o) => restsAfter(o.value, o.intent)) || Boolean(reply && !isWritten && restsAfter(reply.value, reply.intent));
    /** The board itself asks whether the project is finished, so a yes completes it, whatever else he wrote. */
    const isLast = isWritten && confirming.options.length === 0 && Boolean(card?.askedByBoard) && card?.ownerGate === "final_launch_signoff";
    const gates = gatesOf(confirming);
    const hasWork = item.taskId !== null;
    /** With two of them in his words the buttons name neither: he would not see that he agrees to the other. */
    const about = gates.length === 1 ? gates[0]! : "approval";
    const what = leadsToChat(confirming)
      ? ar
        ? arabic`يصل جوابك وتُفتح محادثة المدير لترفق الملف فيها`
        : "your answer goes out, the manager's chat opens, and you attach the file there"
      : rests
        ? hasWork
          ? ar ? arabic`ينتظر هذا العمل عودتك` : "this work waits until you come back to it"
          : ar ? arabic`لا يحدث شيء حتى تعود وتغيّر جوابك` : "nothing happens until you come back and change your answer"
        : isLast
          ? ar ? arabic`يكتمل المشروع` : "the project is completed"
          : ar ? arabic`يكمل الفريق العمل بجوابك` : "the team goes on with your answer";
    return (
      <Confirm
        {...shared}
        gates={gates}
        said={{ label: yourAnswer(ar), words: confirming.label }}
        what={what}
        meanings={
          !isWritten || rests
            ? undefined
            : OWNER_MEANINGS.map((meant) => ({
                label: meaningLabel({ meant, matter: about }, ar),
                what: meant === "yes" ? what : whatComesOfNo(meant, about, { hasWork, isLast }, ar),
                onPress: () => void save(confirming, { meant, matter: about }),
              }))
        }
        texts={[
          ...confirming.options.flatMap((o) => [sameText(o.title, o.value) ? "" : o.value, o.summary]),
          (reply && replyWords(reply)) ?? "",
          ...confirming.options.map((o) => o.order ?? ""),
        ]}
        onYes={() => void save(confirming, isWritten ? WAITS : undefined)}
        onBack={() => setAsked(null)}
      >
        <GenerativeInteractionRenderer
          spec={{ ...layout.spec, blocks: setByHim }}
          locale={locale}
          disabled
          payload={asked.what.payload}
          onChangePayload={() => undefined}
        />
      </Confirm>
    );
  }

  const byHim = card?.status === "answered";
  const waits = decided && byHim ? hisWait(card) : null;
  /** Once he has started the work himself, a reason to wait would only stop it again. */
  const takesReason = waits !== null && snapshot.tasks.every((task) => task.id !== item.taskId || task.stage === "backlog");
  const notes = decided
    ? matter.notes.map((text) => text.split("\n").filter((line) => !WHO_CHOSE.test(line)).join("\n")).filter((text) => text.trim())
    : matter.notes;
  const chosen = selectedOptions(layout, draft).map((o) => o.id);
  const unchanged = decided !== null && chosen.length === decided.ids.length && chosen.every((id) => decided.ids.includes(id));
  const designs = options.some((o) => o.design);
  const forSpecialists = layout.spec.blocks.filter((b) => FOR_SPECIALISTS.includes(b.type));
  const details = [card?.details, esc?.rawDetails].flatMap((text) => (text && !notes.includes(text) ? [text] : []));
  const explained = options.filter((o) => o.order || o.pros?.length || o.cons?.length || o.effort || o.risk);
  const asksForSomething = layout.spec.archetype === "secure_handoff" || layout.spec.archetype === "hardware_release";
  /** What the team wrote for this card, and "it is ready" where he has to provide something. The rest is folded. */
  const inSight = (reply: QuickReply) => (reply.intent === "recheck" ? asksForSomething : reply.intent !== "hold");
  const replies = layout.replies.filter(inSight);
  const hasAnswers = options.length + replies.length > 0;
  /** Boxes to tick stand there when the answers wait for them, or when he can answer with nothing else. A warning stands with its steps. */
  const isAbove = (b: InteractionUiBlock) =>
    ABOVE_THE_ANSWERS.includes(b.type) ||
    (b.type === "callout_banner" && asksForSomething) ||
    (b.type === "checklist_gate" && (!hasAnswers || boxesToTick(b).length > 0));
  const blocks = layout.spec.blocks.filter(isAbove);
  const further = layout.spec.blocks.filter((b) => !NOT_AMONG_THE_BLOCKS.includes(b.type) && !isAbove(b));
  /** Nobody waits for another answer to it, so there is nothing to put off. */
  const folded = decided ? [] : layout.replies.filter((reply) => !inSight(reply));
  const wayOf = (reply: QuickReply): Way => ({
    label: reply.label,
    words: replyWords(reply),
    notes: effectsOf(reply.id),
    onClick: () => void give({ replyId: reply.id }),
  });

  const explain = () =>
    void run(async () => {
      const res = await rpc.call("explainDecision", { id: item.id }).catch(() => null);
      if (res) applySnapshot(res.snapshot, { source: "rpc" });
      if (!res?.ok) {
        toast.error(ar ? arabic`لم يصل طلبك إلى مدير المشروع. حاول مرة أخرى.` : "Your request did not reach the project manager. Try again.");
        return false;
      }
      tell({ said: { ar: arabic`سيكتبه المدير بكلام أوضح`, en: "The manager will write it in clearer words" } });
      return true;
    });

  const research = () =>
    void run(async () =>
      Boolean(
        await act(() => rpc.call("requestEscalationResearch", { escalationId: esc!.id }), {
          failed: { ar: arabic`تعذّر بدء البحث. حاول مرة أخرى.`, en: "Could not start the research. Please try again." },
        }),
      ),
    );

  /** The team stops here. The card on which he says that it is done takes the place of this one. */
  const takeOver = () =>
    void run(async () => {
      try {
        const res = await rpc.call("takeOverTaskLive", { taskId: item.taskId! });
        applySnapshot(res.snapshot, { source: "rpc" });
        show(`takeover_${res.session.id}`);
        openSession(res);
        return true;
      } catch (err) {
        toast.error(ownerErrorText(err, NOT_TAKEN_OVER, ar));
        return false;
      }
    });

  const setPayload = (payload: AnswerDraft["payload"]) => setDraft((was) => ({ ...was, payload }));
  const standsNow = ar ? arabic`الاختيار الحالي` : "The choice now";
  const recommendedNote = ar ? arabic`اقتراحنا` : "Our suggestion";

  const tooMany = !decided && !designs && !layout.multi && options.length + replies.length > MOST_ANSWERS;
  const moreOptions = tooMany ? options.slice(MOST_ANSWERS - 1) : [];
  /** "It is ready" stays in sight: the card asks for that. */
  const moreReplies = tooMany ? replies.filter((reply) => reply.intent !== "recheck") : [];
  const optionButton = (option: AnswerOption) =>
    decided?.ids.includes(option.id) && !layout.multi ? (
      <p key={option.id} className="cc-answer-now">
        <span className="cc-answer-title" dir={resolveTextDir(option.title, locale)}>
          {option.title}
        </span>
        {standsNow}
      </p>
    ) : (
      <AnswerButton
        key={option.id}
        title={option.title}
        summary={option.summary}
        notes={[...(option.recommended && !decided ? [recommendedNote] : []), ...effectsOf(option.id)]}
        locale={locale}
        bright={Boolean(option.recommended) && !decided}
        disabled={busy || (!layout.multi && isTooEarly(option.id))}
        onClick={() => (layout.multi ? setDraft((was) => pickOption(layout, was, option.id)) : choose([option]))}
        {...(layout.multi ? { role: "checkbox", "aria-checked": chosen.includes(option.id) } : {})}
      />
    );
  const replyButton = (reply: QuickReply) => (
    <AnswerButton
      key={reply.id}
      title={reply.label}
      summary={replyWords(reply) ?? ""}
      notes={effectsOf(reply.id)}
      locale={locale}
      bright={reply.intent === "recheck" && !decided && !options.some((o) => o.recommended)}
      disabled={busy || isTooEarly(reply.id)}
      onClick={() => void give({ replyId: reply.id })}
    />
  );

  return (
    <>
      {asked || (zoomedId && !zoomed) ? (
        <p ref={keepFocus} className="cc-owner-card-note" role="status" tabIndex={-1}>
          {ar ? arabic`تغيّرت الخيارات. اختر من جديد.` : "The options changed. Choose again."}
        </p>
      ) : null}
      {decided?.text ? (
        <p className="cc-confirm-what" dir={ar ? "rtl" : "ltr"}>
          {byHim ? (ar ? arabic`اخترتَ: ` : "You chose: ") : ar ? arabic`اختار الفريق: ` : "The team chose: "}
          <OwnDir>{decided.text}</OwnDir>
        </p>
      ) : null}
      {takesReason ? (
        <div className="cc-other-ways">
          <button type="button" className="cc-other-btn" disabled={busy} onClick={sayWhy}>
            {waits!.reason ? (ar ? arabic`غيّر السبب` : "Change the reason") : ar ? arabic`أضف السبب` : "Add the reason"}
          </button>
        </div>
      ) : null}
      <Notes texts={notes} locale={locale} />
      {blocks.length > 0 ? (
        <GenerativeInteractionRenderer
          spec={{ ...layout.spec, blocks }}
          locale={locale}
          disabled={busy}
          payload={draft.payload}
          onChangePayload={setPayload}
          onLaunchTakeover={item.taskId ? takeOver : undefined}
        />
      ) : null}
      {researching ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`يبحث الفريق عن أفضل 3 حلول. يمكنك أن تقرر الآن أو تنتظر.` : "The team looks for the 3 best solutions. Decide now or wait."}
        </p>
      ) : esc?.researchStatus === "failed" ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`لم يكتمل البحث عن حلول. جرّبه مرة أخرى من «شيء آخر».` : "The research did not finish. Try it again under “Something else”."}
        </p>
      ) : null}
      {designs ? (
        <ul className="cc-design-choices">
          {options.map((option, i) => (
            <li key={option.id} className="cc-design-choice">
              <strong className="cc-answer-title" dir={resolveTextDir(option.title, locale)}>
                {option.title}
              </strong>
              {option.design ? <DesignPicture option={option.design} locale={locale} onZoom={() => setZoomedId(option.id)} /> : null}
              {decided?.ids.includes(option.id) ? (
                <p className="cc-answer-now">{standsNow}</p>
              ) : (
                <button
                  type="button"
                  className={option.recommended && !decided ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"}
                  disabled={busy || isTooEarly(option.id)}
                  aria-label={ar ? arabic`اختر: ${option.title}` : `Choose: ${option.title}`}
                  aria-describedby={effectsOf(option.id).length > 0 ? `${item.key}-effects-${i}` : undefined}
                  onClick={() => choose([option])}
                >
                  {ar ? (option.recommended && !decided ? arabic`اختر هذا (اقتراحنا)` : arabic`اختر هذا`) : option.recommended && !decided ? "Choose this (our suggestion)" : "Choose this"}
                </button>
              )}
              <div className="cc-design-words">
                {option.summary ? <MoreText text={option.summary} locale={locale} className="cc-answer-note" /> : null}
                {option.design ? <DesignPalette colors={option.design.palette} /> : null}
                {!decided && card?.appliedChoice === option.value ? (
                  <p className="cc-answer-note">{ar ? arabic`بدأ الفريق بهذا` : "The team started with this one"}</p>
                ) : null}
                <Effects id={`${item.key}-effects-${i}`} notes={effectsOf(option.id)} />
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="cc-answers" role="group" aria-label={ar ? arabic`الخيارات` : "Options"}>
          {options.filter((option) => !moreOptions.includes(option)).map(optionButton)}
          {layout.multi ? (
            <button
              type="button"
              className="cc-answer-btn cc-answer-main"
              disabled={busy || chosen.length === 0 || unchanged || chosen.some(isTooEarly)}
              onClick={() => choose(selectedOptions(layout, draft))}
            >
              {chosen.length === 0
                ? ar ? arabic`اختر واحداً على الأقل` : "Choose at least one"
                : ar ? arabic`أرسل اختياراتي (${chosen.length})` : `Send my choices (${chosen.length})`}
            </button>
          ) : !hasAnswers && ownWords ? (
            <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy} onClick={() => write()}>
              {ar ? arabic`اكتب ردّك` : "Write your answer"}
            </button>
          ) : null}
        </div>
      )}
      {replies.length > moreReplies.length ? (
        <div className="cc-answers">{replies.filter((reply) => !moreReplies.includes(reply)).map(replyButton)}</div>
      ) : null}
      {moreOptions.length + moreReplies.length > 0 ? (
        <Fold isStep label={`${ar ? arabic`خيارات أخرى` : "More answers"} (${moreOptions.length + moreReplies.length})`}>
          <div className="cc-answers">
            {moreOptions.map(optionButton)}
            {moreReplies.map(replyButton)}
          </div>
        </Fold>
      ) : null}
      {explained.length + further.length + matter.aside.length > 0 ? (
        <Fold
          isStep
          label={
            further.length + matter.aside.length > 0
              ? ar ? arabic`تفاصيل تساعدك على القرار` : "Details that help you decide"
              : ar ? arabic`ماذا يعني كل خيار؟` : "What does each option mean?"
          }
        >
          <Notes texts={matter.aside} locale={locale} />
          <GenerativeInteractionRenderer
            spec={{ ...layout.spec, blocks: further }}
            locale={locale}
            disabled={busy}
            {...(layout.spec.generatedBy === "agent_supplied" ? { payload: draft.payload, onChangePayload: setPayload } : {})}
          />
          {explained.map((option, i) => (
            <OptionDetails key={option.id} option={option} id={`${item.key}-order-${i}`} locale={locale} />
          ))}
        </Fold>
      ) : null}
      {/* An obstacle says it in its own words above. */}
      {card && !decided ? <WhyAsked gate={ownerGateOf(item)} locale={locale} onOpen={onWhenAsked} /> : null}
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        unclear={!decided && (!card || (card.projectId !== null && card.designOptions.length === 0 && !card.askedByBoard)) && explain}
        ways={[
          ownWords && hasAnswers && { label: ar ? arabic`أجيب بكلماتي` : "Answer in my own words", onClick: () => write() },
          designs &&
            ownWords &&
            !decided && {
              label: waitForMeLabel(ar),
              notes: [ar ? arabic`لا يُبنى شيء حتى تختار` : "Nothing is built until you choose"],
              onClick: () => void waitForMe(),
            },
          ...folded.filter((reply) => reply.intent !== "hold").map(wayOf),
          esc !== null &&
            !researching && {
              label: esc.researchSolutions.length > 0 ? (ar ? arabic`ابحث عن حلول أخرى` : "Look for other solutions") : ar ? arabic`اقترح أفضل 3 حلول` : "Suggest the 3 best solutions",
              onClick: research,
            },
          ...folded.filter((reply) => reply.intent === "hold").map(wayOf),
          remind,
          item.taskId !== null && { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(item.taskId!) },
        ]}
        technical={details}
      >
        {forSpecialists.length > 0 ? (
          <GenerativeInteractionRenderer spec={{ ...layout.spec, blocks: forSpecialists }} locale={locale} />
        ) : null}
      </OtherWays>
      {zoomed?.design ? (
        <ModalPortal open onClose={() => setZoomedId(null)}>
          <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"}>
            <div
              className="cc-sheet cc-design-zoom"
              role="dialog"
              aria-modal="true"
              aria-labelledby={`${item.key}-zoomed`}
              onLoadCapture={(e) => {
                const { naturalWidth, naturalHeight } = e.target as HTMLImageElement;
                if (naturalHeight > 0) e.currentTarget.style.setProperty("--ratio", String(naturalWidth / naturalHeight));
              }}
            >
              <div className="cc-sheet-head">
                <h2 id={`${item.key}-zoomed`} dir={resolveTextDir(zoomed.title, locale)}>
                  {zoomed.title}
                </h2>
                <button type="button" className="cc-round-btn" aria-label={ar ? arabic`إغلاق` : "Close"} onClick={() => setZoomedId(null)}>
                  <span aria-hidden="true">×</span>
                </button>
              </div>
              <div
                className="cc-design-stage"
                role="group"
                aria-label={ar ? arabic`الصورة كبيرة` : "The large picture"}
                // The keys move it, as a finger does.
                tabIndex={0}
              >
                <DesignPicture option={zoomed.design} locale={locale} />
              </div>
              {decided?.ids.includes(zoomed.id) ? null : (
                <button
                  type="button"
                  className="cc-answer-btn cc-answer-main"
                  disabled={busy || isTooEarly(zoomed.id)}
                  onClick={() => {
                    setZoomedId(null);
                    choose([zoomed]);
                  }}
                >
                  {ar ? arabic`اختر هذا` : "Choose this"}
                </button>
              )}
            </div>
          </div>
        </ModalPortal>
      ) : null}
    </>
  );
}

const RISK_LABELS_AR: Record<string, string> = {
  low: arabic`منخفضة`,
  medium: arabic`متوسطة`,
  high: arabic`مرتفعة`,
  critical: arabic`حرجة`,
};

function OptionDetails({ option, id, locale }: { option: AnswerOption; id: string; locale: BoardLocale }) {
  const ar = locale === "ar";
  const facts = [
    ...(option.pros ?? []).map((text) => [ar ? arabic`الميزة` : "For", text]),
    ...(option.cons ?? []).map((text) => [ar ? arabic`العيب` : "Against", text]),
    ...(option.effort ? [[ar ? arabic`الجهد` : "Effort", option.effort]] : []),
    ...(option.risk ? [[ar ? arabic`الخطورة` : "Risk", ar ? (RISK_LABELS_AR[option.risk] ?? option.risk) : option.risk]] : []),
  ];
  return (
    <div className="cc-option-details">
      <strong className="cc-answer-title" dir={resolveTextDir(option.title, locale)}>
        {option.title}
      </strong>
      {facts.map(([name, text]) => (
        <p key={`${name}${text}`} className="cc-answer-note" dir={ar ? "rtl" : "ltr"}>
          {name}: <OwnDir>{text}</OwnDir>
        </p>
      ))}
      {optionOrder(option, id, locale)}
    </div>
  );
}

/** What the agent wants, in words for the owner. The server names it in English, for its records. */
const WANTS: Record<string, readonly [ar: string, en: string]> = {
  "Command approval": [arabic`يريد الوكيل تنفيذ هذا الأمر`, "The agent wants to run this command"],
  "File change approval": [arabic`يريد الوكيل تغيير ملفات`, "The agent wants to change files"],
  "Tool approval": [arabic`يريد الوكيل استعمال أداة`, "The agent wants to use a tool"],
  "Plan approval": [arabic`يريد الوكيل أن يبدأ بهذه الخطة`, "The agent wants to start with this plan"],
  "Permission grant": [arabic`يطلب الوكيل صلاحية أوسع`, "The agent asks for a wider permission"],
};

function requestTitle({ category, title, detail, questions }: PendingInteractionSummary, projectName: string, ar: boolean): string {
  if (category === "user_question") {
    if (questions.length === 1) return questions[0]!.prompt;
    const count = countOf(Math.max(1, questions.length), ar, {
      one: arabic`سؤالاً`,
      two: arabic`سؤالين`,
      few: arabic`أسئلة`,
      many: arabic`سؤالاً`,
      en: ["question", "questions"],
    });
    return ar ? arabic`يسألك الوكيل ${count}` : `The agent asks you ${count}`;
  }
  if (category === "plugin_interactive") return ar ? arabic`يحتاج الوكيل خطوة منك في محادثته` : "The agent needs a step from you in its chat";
  if (category === "computer_use_approval") return computerUseTitle(computerRequest(detail).app, projectName, ar);
  const [ofAr, ofEn] = WANTS[title.split(":")[0]!] ?? [arabic`يطلب الوكيل إذنك`, "The agent asks for your permission"];
  return ar ? ofAr : ofEn;
}

/** The work a matter belongs to, where the title speaks of something else. */
function WorkName({ name, ar }: { name: string | null | undefined; ar: boolean }) {
  return name ? (
    <p className="cc-owner-card-note">
      {ar ? arabic`أثناء العمل على: ` : "While working on: "}
      <bdi>{name}</bdi>
    </p>
  ) : null;
}

type AgentAnswer = { selected: string[]; freeText?: string };
type AgentAnswers = Record<string, AgentAnswer>;
type Allowed = "allow_once" | "allow_for_session";

/** An agent stands still in the middle of its work until he allows something or answers. */
function InteractionCard({ about, ...shared }: CardProps<OwnerQueueItem & { kind: "interaction" }>) {
  const { card, snapshot, ar, locale, busy, rpc, run, settle, show, onOpenTask, onReply, onWhenAsked, remind } = shared;
  const item = about.interaction;
  const navigate = useRoomNavigate();
  const [{ picked, typed }, setDraft] = useKept<{ picked: Record<string, string[]>; typed: Record<string, string> }>(card, {
    picked: {},
    typed: {},
  });
  const [asked, setAsked] = useAsked<{ answers: AgentAnswers } | { decision: Allowed }>(card);
  const stood = JSON.stringify(item.questions);
  useSettled(stood, settle);
  const openChat = () => navigate.toThread(item.threadId, { split: true });

  /** What he says to one question: `words` as it goes out, `read` what stood beside it. Only an option can `wait` by its wording. */
  const said = ({ id, options }: PendingInteractionQuestion, answers: AgentAnswers): { words: string; read: string; waits: boolean }[] => {
    const { selected = [], freeText } = answers[id] ?? {};
    const chosen = options.filter((o) => selected.includes(o.id)).map((o) => ({ words: o.label, read: o.description ?? "", waits: refuses(o.label) }));
    return freeText ? [...chosen, { words: freeText, read: "", waits: false }] : chosen;
  };
  /** Each answer is looked at with its own question only. */
  const gatesOf = (answers: AgentAnswers) =>
    gatesIn(
      item.questions.flatMap((question) =>
        said(question, answers).map(({ words, read, waits }) =>
          waits ? "none" : ownerGateOf({ ...about, interaction: { ...item, questions: [question] } }, `${words}\n${read}`),
        ),
      ),
    );
  const effectsOf = (question: PendingInteractionQuestion, option: PendingInteractionOption) => [
    ...(needsWords(question, option) ? [ADDS_WORDS[ar ? 0 : 1]] : []),
    ...(gatesOf({ [question.id]: { selected: [option.id] } }).length > 0 ? [ASKS_AGAIN[ar ? 0 : 1]] : []),
  ];

  const respond = (answer: { decision?: string; answers?: AgentAnswers }) =>
    run(async () => {
      const inBox = wordsInBox(card);
      try {
        const res = await rpc.call("respondPendingInteraction", {
          threadId: item.threadId,
          interactionId: item.id,
          category: item.category,
          ...answer,
        });
        keptState.delete(card);
        clearBox(card, inBox);
        applySnapshot(res.snapshot);
        // Nothing else on the page tells it afterwards.
        if (answer.decision === "deny") toast.success(ar ? arabic`رفضت الطلب.` : "You refused it.");
        else if (answer.decision) toast.success(ar ? arabic`سمحت بالطلب.` : "You allowed it.");
        return true;
      } catch (err) {
        toast.error(ownerErrorText(err, NOT_SENT, ar));
        return false;
      }
    });
  /** What only he may allow is asked twice, like the same thing in a question. */
  const allow = (decision: Allowed) => {
    if (ownerGateOf(about) === "none") void respond({ decision });
    else setAsked({ what: { decision }, words: "", stood });
  };
  /** `words`: the part of it that stands in the writing box. */
  const answer = async (answers: AgentAnswers, words = ""): Promise<boolean> => {
    if (gatesOf(answers).length === 0) return respond({ answers });
    setAsked({ what: { answers }, words, stood });
    show();
    return false;
  };
  const write = (question: PendingInteractionQuestion, option?: PendingInteractionOption) =>
    onReply({
      limit: FIELD_LIMITS.agentAnswer,
      ...(option ? { chosen: option.label } : {}),
      send: (words) => answer({ [question.id]: { selected: option ? [option.id] : [], ...(words ? { freeText: words } : {}) } }, words),
    });
  const [first] = item.questions;
  const takesWords = item.category === "user_question" && item.questions.length === 1 && first?.allowFreeText;
  useAnswerOffer(takesWords && asked?.stood !== stood ? () => write(first) : null);

  if (asked?.stood === stood && "decision" in asked.what) {
    const { decision } = asked.what;
    return (
      <Confirm
        {...shared}
        gates={gatesIn([ownerGateOf(about)])}
        said={{ label: ar ? arabic`الطلب: ` : "The request: ", words: item.detail }}
        what={
          decision === "allow_once"
            ? ar ? arabic`يفعل الوكيل هذا مرة واحدة` : "the agent does this once"
            : ar ? arabic`يفعل الوكيل هذا، ومثله حتى تنتهي هذه المحادثة` : "the agent does this, and the same again until this chat ends"
        }
        texts={[]}
        onYes={() => void respond({ decision })}
        onBack={() => setAsked(null)}
      />
    );
  }
  if (asked?.stood === stood && "answers" in asked.what) {
    const { answers } = asked.what;
    const given = item.questions.map((question) => ({ prompt: question.prompt, parts: said(question, answers) }));
    const inWords = given.map(({ prompt, parts }) => {
      const words = parts.map((part) => part.words).join(ar ? arabic`، ` : ", ");
      return given.length > 1 ? `${prompt} ${words}` : words;
    });
    return (
      <Confirm
        {...shared}
        gates={gatesOf(answers)}
        said={{ label: yourAnswer(ar), words: inWords.join("\n") }}
        what={ar ? arabic`يكمل الوكيل العمل بجوابك` : "the agent goes on with your answer"}
        texts={given.flatMap(({ parts }) => parts.map((part) => part.read))}
        onYes={() => void respond({ answers })}
        onBack={() => setAsked(null)}
      />
    );
  }

  const task = snapshot.tasks.find((t) => t.id === item.taskId);
  const work = <WorkName name={task ? taskName(task) : item.taskTitle && plainTitle(item.taskTitle)} ar={ar} />;
  const chat: Way = { label: ar ? arabic`افتح محادثة الوكيل` : "Open the agent's chat", onClick: openChat };
  const details = item.taskId !== null && { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(item.taskId!) };

  const [only] = item.questions;
  const why = <WhyAsked gate={ownerGateOf(about)} locale={locale} onOpen={onWhenAsked} />;
  if (item.category === "user_question" && only) {
    const several = item.questions.length > 1;
    if (!several && only.options.length > 0 && !only.multiSelect) {
      return (
        <>
          {work}
          <div className="cc-answers" role="group" aria-label={ar ? arabic`الخيارات` : "Options"}>
            {only.options.map((option) => (
              <AnswerButton
                key={option.id}
                title={option.label}
                summary={option.description}
                notes={effectsOf(only, option)}
                locale={locale}
                disabled={busy}
                onClick={() => (needsWords(only, option) ? write(only, option) : void answer({ [only.id]: { selected: [option.id] } }))}
              />
            ))}
          </div>
          {why}
          <OtherWays
            ar={ar}
            locale={locale}
            busy={busy}
            ways={[only.allowFreeText && { label: ar ? arabic`أجيب بكلماتي` : "Answer in my own words", onClick: () => write(only) }, remind, chat, details]}
          />
        </>
      );
    }
    const answers = Object.fromEntries(
      item.questions.map((q): [string, AgentAnswer] => {
        const freeText = (typed[q.id] ?? "").trim();
        return [q.id, { selected: picked[q.id] ?? [], ...(freeText ? { freeText } : {}) }];
      }),
    );
    const complete = item.questions.every((q) => said(q, answers).length > 0);
    return (
      <>
        {work}
        {item.questions.map((q) => (
          <fieldset
            key={q.id}
            className="cc-question-part"
            role={q.options.length > 0 && !q.multiSelect ? "radiogroup" : undefined}
            aria-label={several ? undefined : q.prompt}
            onKeyDown={q.multiSelect ? undefined : (e) => moveInRadioGroup(e, ar)}
          >
            {/* The only question is the title of the card. */}
            {several ? (
              <legend className="cc-owner-card-note" dir={resolveTextDir(q.prompt, locale)}>
                {q.prompt}
              </legend>
            ) : null}
            {q.options.map((option, i) => {
              const now = picked[q.id] ?? [];
              const chosen = now.includes(option.id);
              return (
                <AnswerButton
                  key={option.id}
                  title={option.label}
                  summary={option.description}
                  notes={effectsOf(q, option)}
                  locale={locale}
                  disabled={busy}
                  role={q.multiSelect ? "checkbox" : "radio"}
                  aria-checked={chosen}
                  tabIndex={q.multiSelect || chosen || (now.length === 0 && i === 0) ? 0 : -1}
                  onClick={() =>
                    setDraft((was) => {
                      const before = was.picked[q.id] ?? [];
                      const next = !q.multiSelect ? [option.id] : chosen ? before.filter((id) => id !== option.id) : [...before, option.id];
                      return { ...was, picked: { ...was.picked, [q.id]: next } };
                    })
                  }
                />
              );
            })}
            {q.allowFreeText || q.options.length === 0 ? (
              <>
                <textarea
                  className="cc-ask-field cc-question-field"
                  rows={2}
                  dir={typedTextDir(typed[q.id] ?? "", locale)}
                  aria-label={q.prompt}
                  placeholder={ar ? arabic`اكتب إجابتك…` : "Write your answer…"}
                  maxLength={FIELD_LIMITS.agentAnswer}
                  readOnly={busy}
                  value={typed[q.id] ?? ""}
                  onChange={(e) => setDraft((was) => ({ ...was, typed: { ...was.typed, [q.id]: e.target.value } }))}
                />
                <LimitNote value={typed[q.id] ?? ""} max={FIELD_LIMITS.agentAnswer} ar={ar} />
              </>
            ) : null}
          </fieldset>
        ))}
        <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy || !complete} onClick={() => void answer(answers)}>
          {ar ? arabic`أرسل` : "Send"}
        </button>
        {why}
        <OtherWays ar={ar} locale={locale} busy={busy} ways={[remind, chat, details]} />
      </>
    );
  }

  if (item.category !== "provider_approval") {
    // Cloudroom takes these answers only from its own card in the chat.
    const forComputer = item.category === "computer_use_approval";
    const what = item.category === "plugin_interactive" && !item.title.startsWith("Action required") ? item.title : "";
    return (
      <>
        <Notes texts={[what].filter(Boolean)} locale={locale} />
        {work}
        {forComputer ? (
          <p className="cc-owner-card-note">
            {ar ? arabic`إذا سمحت، يتحكم الفريق بجهازك أثناء هذا العمل. في المحادثة زر ` : "If you allow it, the team controls your computer during this work. In the chat, press "}
            <bdi>{ar ? "«Allow for this thread»" : "“Allow for this thread”"}</bdi>
            {ar ? arabic` للسماح، وزر ` : " to allow it, or "}
            <bdi>{ar ? "«Deny»" : "“Deny”"}</bdi>
            {ar ? arabic` للرفض.` : " to refuse."}
          </p>
        ) : null}
        <div className="cc-answers">
          <button type="button" className="cc-answer-btn cc-answer-main" onClick={openChat}>
            {ar ? arabic`افتح المحادثة وأكملها هناك` : "Open the chat and finish it there"}
          </button>
        </div>
        <OtherWays ar={ar} locale={locale} busy={busy} ways={[remind, details]} technical={forComputer ? [computerRequest(item.detail).purpose] : []} />
      </>
    );
  }

  const offers = (decision: string) => item.availableDecisions.length === 0 || item.availableDecisions.includes(decision);
  const once = offers("allow_once");
  const whole = offers("allow_for_session");
  // Of a wider permission the card knows only the tool. What it would open stands in the chat, so he answers there.
  const unseen = Boolean(item.commandTruncated) || !item.detail.trim() || item.title === "Permission grant" || (!once && !whole);
  return (
    <>
      {item.detail ? (
        <pre
          className="cc-command-text"
          role="group"
          aria-label={ar ? arabic`ما يريد الوكيل فعله` : "What the agent wants to do"}
          dir={item.title === "Plan approval" ? resolveTextDir(item.detail, locale) : "ltr"}
          tabIndex={0}
        >
          {item.detail}
        </pre>
      ) : null}
      {work}
      {unseen ? (
        <p className="cc-owner-card-note">
          {ar
            ? arabic`هذا ليس كل الطلب. اقرأه كاملاً في محادثة الوكيل قبل أن تسمح.`
            : "This is not the whole request. Read all of it in the agent's chat before you allow it."}
        </p>
      ) : null}
      {/* Equal on purpose: nothing here suggests an answer. */}
      <div className="cc-answers cc-answers-even">
        {unseen ? (
          <button type="button" className="cc-answer-btn" onClick={openChat}>
            {ar ? arabic`اقرأه كاملاً` : "Read all of it"}
          </button>
        ) : (
          <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => allow(once ? "allow_once" : "allow_for_session")}>
            {once ? (ar ? arabic`اسمح مرة` : "Allow once") : ar ? arabic`اسمح لهذه المحادثة` : "Allow for this chat"}
          </button>
        )}
        {offers("deny") ? (
          <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void respond({ decision: "deny" })}>
            {ar ? arabic`ارفض` : "Refuse"}
          </button>
        ) : null}
      </div>
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        ways={[
          !unseen &&
            once &&
            whole && {
              label: ar ? arabic`اسمح لهذه المحادثة كلها` : "Allow for this whole chat",
              onClick: () => allow("allow_for_session"),
            },
          remind,
          chat,
          details,
        ]}
      />
    </>
  );
}

const needsWords = (question: PendingInteractionQuestion, option: PendingInteractionOption) =>
  question.allowFreeText && choiceNeedsWords({}, option.label);

/** What kind of step it is, and how it ends, in the words of this card. */
const HANDS_ON: Record<TakeoverKind, Record<"what" | "end", readonly [ar: string, en: string]>> = {
  browser_auth: {
    what: [arabic`تسجيل دخول`, "Sign-in"],
    end: [arabic`سجّل دخولك بنفسك، ثم اضغط «أنهيت».`, "Sign in yourself, then press “Done”."],
  },
  captcha_or_2fa: {
    what: [arabic`خطوة لا يكملها غيرك`, "A step nobody else can finish"],
    end: [arabic`أكمل ما يطلبه الموقع، أو أدخل الرمز الذي يصلك، ثم اضغط «أنهيت».`, "Do what the site asks, or enter the code you receive, then press “Done”."],
  },
  computer_use_grant: {
    what: [arabic`إذن منك`, "Permission"],
    end: [
      arabic`ابدأ حين تكون أمام جهازك. يطلب الفريق إذنك قبل أن يتحكم به، ويمكنك أن ترفض.`,
      "Start when you are at your computer. The team asks for your permission before it controls it, and you can refuse.",
    ],
  },
  desktop_app_uac: {
    what: [arabic`إذن على جهازك`, "Permission on your computer"],
    end: [arabic`أجب عن النافذة التي تطلب إذنك على جهازك، ثم اضغط «أنهيت».`, "Answer the window on your computer that asks for permission, then press “Done”."],
  },
  secret_or_key: {
    what: [arabic`كلمة مرور أو مفتاح`, "A password or key"],
    end: [arabic`اكتبه في النموذج الآمن داخل محادثة الوكيل، ثم اضغط «أنهيت».`, "Enter it in the secure form in the agent's chat, then press “Done”."],
  },
  payment_or_store: {
    what: [arabic`دفع أو متجر تطبيقات`, "A payment or an app store"],
    end: [arabic`أكمل الدفع أو خطوة المتجر بنفسك، ثم اضغط «أنهيت».`, "Finish the payment or the step in the store yourself, then press “Done”."],
  },
  manual_override: {
    what: [arabic`خطوة بيدك`, "A step with your own hands"],
    end: [arabic`حين تنتهي اضغط «أنهيت»، فيكمل الوكيل من حيث وصلت.`, "When you have finished, press “Done”, and the agent goes on from there."],
  },
};

/** The server once put its own last line under the agent's words. It names buttons that this page does not have. */
const HOW_IT_ENDS = /استئناف|أعد التحكم للوكيل|\bresume\b|hand control back to the agent/i;

/** The lines the agent wrote with its request. */
function linesOf(session: TakeoverSession, ar: boolean): string[] {
  const lines = (ar ? session.instructionsAr : session.instructionsEn).split("\n").map((line) => line.trim()).filter(Boolean);
  // Only those old requests differ from language to language. Today every line is the agent's own.
  if (session.instructionsAr !== session.instructionsEn && HOW_IT_ENDS.test(lines.at(-1) ?? "")) lines.pop();
  return lines;
}

/** What the agent asks of him, line by line, or why it asks. A step he took himself is named after the work. */
function askedOfHim(session: TakeoverSession, snapshot: BoardSnapshot, ar: boolean): string[] {
  if (session.kind === "computer_use_grant") {
    return [computerUseTitle(session.desktopAppName, projectNameOf(session, snapshot), ar)];
  }
  const lines = linesOf(session, ar);
  if (lines.length > 0) return lines;
  const task = snapshot.tasks.find((t) => t.id === session.taskId);
  const why = task && sameText(session.summary, task.title) ? taskName(task) : plainTitle(session.summary);
  return [why || HANDS_ON[session.kind].what[ar ? 0 : 1]];
}

/** What the agent hears when he presses "I don't understand this". It asks him anew then. */
const NOT_UNDERSTOOD = [
  arabic`لم أفهم المطلوب مني، ولم أنفّذ شيئاً بعد. اكتبه لي من جديد بكلام بسيط: ماذا أفتح، وماذا أضغط، وماذا يحدث بعد ذلك.`,
  "I did not understand what you ask of me, and I have done nothing yet. Write it again in simple words: what I open, what I press, and what happens then.",
] as const;

/** What the owner has to know when Cloudroom could not confirm that the agent stopped. */
function agentStillStops(ar: boolean): string {
  return ar
    ? arabic`لم يؤكد الوكيل توقفه بعد. انتظر حتى تظهر الجلسة متوقفة قبل أن تعدّل الملفات.`
    : "The agent has not confirmed yet that it stopped. Wait until its session shows that before you change files.";
}

/** What the agent hears when he wants to keep his computer to himself. */
const NOT_ON_MY_COMPUTER = [
  arabic`لا أسمح باستعمال جهازي لهذا العمل. أكملوه بطريقة أخرى، واذكروا في التقرير ما بقي بلا تجربة.`,
  "I do not allow the use of my computer for this work. Finish it another way, and say in the report what was not tried.",
] as const;

/** Opens the chat of the agent beside the board, where there is one. */
function useOpenSession(ar: boolean) {
  const navigate = useRoomNavigate();
  return ({ threadId, stopUnconfirmed }: { threadId: string | null; stopUnconfirmed: boolean }) => {
    if (!threadId || threadId.startsWith("detached_")) return;
    navigate.toThread(threadId, { split: true });
    if (stopUnconfirmed) toast.warning(agentStillStops(ar));
  };
}

/** The agent needs the owner's own hands: a sign-in, a payment, a device. */
function TakeoverCard({ about: { session }, ...shared }: CardProps<OwnerQueueItem & { kind: "takeover" }>) {
  const { card, snapshot, ar, locale, busy, rpc, run, hold, settle, show, returned, onOpenTask, onReply, remind } = shared;
  const navigate = useRoomNavigate();
  const openSession = useOpenSession(ar);
  const isActive = session.status === "human_active";
  const [asked, setAsked] = useAsked<string>(card);
  const [begun] = useKept(wordsFor(card), "");
  /** What he has begun to write stays out when he presses the button on the card. */
  const leavesNoteOut = begun.trim() !== "";
  useSettled(session.status, settle);
  const task = snapshot.tasks.find((t) => t.id === session.taskId);
  const [todo = "", ...more] = askedOfHim(session, snapshot, ar);
  const work = task && taskName(task);
  const link = session.targetUrl && /^https?:\/\//i.test(session.targetUrl) ? session.targetUrl : null;
  /** The only kind without a step of his own: he says whether the team may ask again. The request it had has ended. */
  const wantsComputer = session.kind === "computer_use_grant";
  /** With this button the work goes back to the team. */
  const givesBack = isActive || wantsComputer;
  const hasChat = !session.threadId.startsWith("detached_");
  const openChat = () => navigate.toThread(session.threadId, { split: true });
  const done = wantsComputer ? (ar ? arabic`ابدأ الآن` : "Start now") : ar ? arabic`أنهيت` : "Done";

  const begin = () =>
    run(async () => {
      try {
        const res = await rpc.call("markTakeoverHumanActive", { takeoverId: session.id });
        applySnapshot(res.snapshot);
        if (res.session.status === "human_active") openSession(res);
        else toast.info(ar ? arabic`انتهى هذا الطلب من قبل، والوكيل لا ينتظرك.` : "This request is already settled. The agent is not waiting for you.");
        return true;
      } catch (err) {
        toast.error(ownerErrorText(err, NOT_TAKEN_OVER, ar));
        return false;
      }
    });
  /** Without a `note` the one that was saved with this card goes along, if there is one. */
  const finished = (note?: string) => hold({ kind: "hand_back", id: session.id, ...(note === undefined ? {} : { note }) }, { words: note });
  const write = () =>
    onReply({
      limit: FIELD_LIMITS.handBackNote,
      send: async (note) => {
        if (gatesInWords(note).length === 0) return finished(note);
        setAsked({ what: note, words: note, stood: session.status });
        show();
        return false;
      },
    });
  useReturned(returned, write);

  if (asked?.stood === session.status) {
    return (
      <Confirm
        {...shared}
        gates={gatesInWords(asked.what)}
        what={ar ? arabic`يعود العمل إلى الوكيل ومعه ملاحظتك` : "The agent goes on with your note"}
        texts={[asked.what]}
        onYes={() => void finished(asked.what)}
        onBack={() => setAsked(null)}
      />
    );
  }

  return (
    <>
      {isActive && !wantsComputer ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`التحكم بيدك الآن.` : "You have control now."}
          {hasChat ? null : ar ? arabic` لا محادثة مفتوحة لهذا العمل، فأكمل الخطوة بنفسك.` : " This work has no open chat, so do the step yourself."}
        </p>
      ) : null}
      <Notes texts={more} locale={locale} />
      <WorkName name={work === todo ? null : work} ar={ar} />
      {link ? (
        <a className="cc-answer-btn cc-link-btn" href={link} target="_blank" rel="noopener noreferrer">
          <bdi dir="ltr">{shortened(link.replace(/^https?:\/\//i, ""), 60)}</bdi>
        </a>
      ) : session.targetUrl ? (
        <p className="cc-owner-card-note">
          <bdi dir="ltr">{session.targetUrl}</bdi>
        </p>
      ) : null}
      {session.agentError ? (
        <p className="cc-owner-card-note" role="status">
          {ar
            ? arabic`توقف الوكيل بخطأ. عند الضغط على «${done}» يبدأ وكيل جديد من حيث وصلت.`
            : `The agent stopped with an error. When you press “${done}”, a new agent goes on from there.`}
        </p>
      ) : null}
      {session.ownerNote && !leavesNoteOut ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`ملاحظتك للوكيل: ` : "Your note for the agent: "}
          <OwnDir>{session.ownerNote}</OwnDir>
        </p>
      ) : null}
      <p className="cc-owner-card-note">{HANDS_ON[session.kind].end[ar ? 0 : 1]}</p>
      <div className="cc-answers">
        {givesBack ? null : (
          <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy} onClick={() => void begin()}>
            {ar ? arabic`ابدأ الخطوة` : "Start the step"}
          </button>
        )}
        <button
          type="button"
          className={givesBack && !leavesNoteOut ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"}
          disabled={busy}
          onClick={() => void finished(leavesNoteOut ? "" : undefined)}
        >
          {leavesNoteOut ? (ar ? arabic`${done}، بلا ملاحظة` : `${done}, without a note`) : done}
        </button>
        {wantsComputer && !leavesNoteOut ? (
          <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void hold({ kind: "hand_back", id: session.id, note: NOT_ON_MY_COMPUTER[ar ? 0 : 1] })}>
            {ar ? arabic`لا، أكملوا بدون جهازي` : "No, go on without my computer"}
          </button>
        ) : null}
      </div>
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        // Nobody asked him for a step he took himself, and the words about his computer are ours. What he is writing goes
        // along or stays out only when he says so.
        unclear={
          session.kind !== "manual_override" &&
          !wantsComputer &&
          !leavesNoteOut &&
          (() => void hold({ kind: "hand_back", id: session.id, note: NOT_UNDERSTOOD[ar ? 0 : 1] }))
        }
        ways={[
          { label: ar ? arabic`${done}، ومعي ملاحظة للوكيل` : `${done}, with a note for the agent`, onClick: write },
          remind,
          isActive && !wantsComputer && hasChat && { label: ar ? arabic`افتح محادثة الوكيل` : "Open the agent's chat", onClick: openChat },
          { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(session.taskId) },
        ]}
        technical={[
          wantsComputer ? linesOf(session, ar).join("\n") : "",
          sameText(plainTitle(session.summary), todo) || (task && sameText(session.summary, task.title)) ? "" : session.summary,
        ]}
      />
    </>
  );
}

const ARABIC = /[\u0600-\u06ff]/;
/** Where his words may go while finished work stands on the page. */
const CHANGE_THIS: OwnerText = { ar: arabic`تعديل على هذا العمل`, en: "A change to this work" };

/** Finished work. It is opened first and approved after that, and only as he saw it. */
function ReviewCard({ about, ...shared }: CardProps<OwnerQueueItem & { kind: "review" }>) {
  const { task, held } = about;
  const { card, snapshot, ar, locale, busy, hold, settle, show, returned, onOpenTask, onReply, remind } = shared;
  const reports = useMemo(
    () => snapshot.evidence.filter((e) => e.taskId === task.id).sort((a, b) => b.createdAt - a.createdAt),
    [snapshot.evidence, task.id],
  );
  // Another result, and not every other change of the task: only what he saw he can approve.
  const result = JSON.stringify([task.reviewLaneEnteredAt, task.criticVerdict, task.criticSummary, reports.map((e) => e.id).sort()]);
  const [looked, setLooked] = useKept(`looked at ${task.id}`, "");
  const [staysClosed, setStaysClosed] = useState(false);
  const [asked, setAsked] = useAsked<Extract<OwnerAct, { kind: "approve" | "changes" }>>(card);
  const seen = looked === result;
  useSettled(`${held} ${seen} ${staysClosed}`, settle);
  const picture = useMemo(
    () => latestResults(snapshot, { projectId: task.projectId, limit: 200 }).find((r) => r.taskId === task.id)?.images[0],
    [snapshot, task.id, task.projectId],
  );

  const send = (what: NonNullable<typeof asked>["what"]) =>
    hold(what, {
      words: what.kind === "changes" ? what.feedback : "",
      noProof: () =>
        setAsked({
          what: { kind: "approve", id: task.id, note: ar ? arabic`اعتمدها المالك بلا دليل مرفق.` : "Approved by the owner without attached proof." },
          words: "",
          stood: result,
        }),
    });
  const sendBack = () =>
    onReply({
      limit: FIELD_LIMITS.changeRequest,
      send: async (feedback) => {
        const what = { kind: "changes", id: task.id, feedback } as const;
        if (gatesInWords(feedback).length === 0) return send(what);
        setAsked({ what, words: feedback, stood: result });
        show();
        return false;
      },
    });
  useReturned(returned, sendBack);
  useAnswerOffer(asked?.stood === result ? null : sendBack, CHANGE_THIS);
  const approvalGates = gatesIn([ownerGateOf(about)]);

  const open = () => {
    const opened = onOpenTask(task.id, true);
    setStaysClosed(!opened);
    if (opened) setLooked(() => result);
  };
  const preview = picture ? (
    <button type="button" className="cc-work-picture" onClick={open} aria-label={ar ? arabic`افتح النتيجة` : "Open the result"}>
      <img src={buildEvidenceMediaUrl(picture)} alt="" loading="lazy" decoding="async" />
    </button>
  ) : null;

  const [report] = reports;
  const caveats = (report?.caveats ?? []).map((text) => plainSentences(text, ar));
  // What is open, and what was only not done or not looked at: the team keeps both in one list.
  const remarks = caveats.map((sentences) => sentences.join(" ")).filter(Boolean);
  const remarkText = (text: string) => (ar ? arabic`ملاحظة من الفريق: ${isolated(text)}` : `A note from the team: ${isolated(text)}`);
  if (asked?.stood === result) {
    const { what } = asked;
    const changes = what.kind === "changes";
    return (
      <>
        {preview}
        <Confirm
          key={changes ? "changes" : (what.note ?? "")}
          {...shared}
          gates={changes ? gatesInWords(what.feedback) : approvalGates}
          why={
            !changes && what.note
              ? ar
                ? arabic`لم يرفق الفريق ما يثبت أن هذا العمل تم. اعتمده فقط إن تأكدت منه بنفسك.`
                : "The team attached nothing that proves this work. Approve it only if you checked it yourself."
              : undefined
          }
          what={
            changes
              ? ar ? arabic`يعود العمل إلى الفريق ومعه ملاحظتك` : "The work goes back to the team with your note"
              : ar ? arabic`يُغلق هذا العمل كما هو الآن: ${isolated(taskName(task))}` : `This work is closed as it stands now: ${isolated(taskName(task))}`
          }
          // The goal is not repeated here: it may promise what has not happened.
          texts={changes ? [what.feedback] : [plainTitle(task.title) === taskName(task) ? "" : plainTitle(task.title), ...remarks.map(remarkText)]}
          onYes={() => void send(what)}
          onBack={() => setAsked(null)}
        />
      </>
    );
  }

  const [sentence = ""] = whatChanged(task, reports, ar);
  // Words of the trade tell him nothing. Money, a release or a contract in between has to stay in his sight.
  const goal = findOwnerGate(task.targetOutcome, "instructions") !== "none" ? task.targetOutcome.trim() : plainSentences(task.targetOutcome, ar).join(" ");
  const shown = [sentence, ...caveats.flat()];
  const restOf = (text: string) => shown.reduce((rest, said) => rest.replace(said, ""), text);
  const back: Way = { label: ar ? arabic`اطلب تعديلاً` : "Ask for a change", onClick: sendBack };
  const manager: Way = { label: ar ? arabic`دع المدير يقرر` : "Let the manager decide", onClick: () => void hold({ kind: "to_manager", id: task.id }) };
  const decides = seen || held || staysClosed;
  return (
    <>
      {preview}
      {sentence ? (
        <Notes texts={[sentence]} locale={locale} />
      ) : goal && goal !== task.title.trim() ? (
        <Notes texts={[ar ? arabic`الهدف: ${isolated(goal)}` : `The goal: ${isolated(goal)}`]} locale={locale} />
      ) : task.targetOutcome.trim() && !goal ? (
        <Notes texts={[ar ? arabic`لم يصف الفريق النتيجة بكلمات يومية. افتحها لتراها بنفسك.` : "The team did not describe the result in everyday words. Open it to see for yourself."]} locale={locale} />
      ) : null}
      {remarks.length > 0 ? (
        <div className="cc-owner-card-note">
          {ar ? arabic`ملاحظات الفريق:` : "Notes from the team:"}
          <FirstFew items={remarks} most={3} ar={ar}>
            {(some) => (
              <ul className="cc-open-points" dir={resolveTextDir(remarks[0]!, locale)}>
                {some.map((text) => (
                  <li key={text} dir={resolveTextDir(text, locale)}>
                    <MoreText text={text} locale={locale} className="cc-owner-card-note" />
                  </li>
                ))}
              </ul>
            )}
          </FirstFew>
        </div>
      ) : null}
      {staysClosed ? (
        <p className="cc-owner-card-note" role="status">
          {ar
            ? arabic`تعذّر فتح النتيجة. جرّب مرة أخرى، أو اطلب تعديلاً، أو دع المدير يقرر.`
            : "The result could not be opened. Try again, ask for a change, or let the manager decide."}
        </p>
      ) : held ? (
        <p className="cc-owner-card-note">
          {ar
            ? arabic`ما زال شيء ناقصاً في هذا العمل أو لم يجتز فحصه. افتح النتيجة، أو دع المدير يقرر.`
            : "Something in this work is still missing or did not pass its check. Open the result, or let the manager decide."}
        </p>
      ) : looked && !seen ? (
        <p className="cc-owner-card-note" role="status">
          {ar ? arabic`تغيّر العمل بعد أن فتحته. افتحه من جديد.` : "The work has changed since you opened it. Open it again."}
        </p>
      ) : !report ? (
        <p className="cc-owner-card-note">
          {ar ? arabic`لم يكتب الفريق تقريراً عن هذا العمل. افتح النتيجة وتأكد بنفسك.` : "The team has written no report about this work. Open the result and check it yourself."}
        </p>
      ) : null}
      <div className="cc-answers cc-answers-acts">
        {/* Stays where he pressed it, and the approval comes under it. */}
        <button type="button" className={seen && !held ? "cc-answer-btn" : "cc-answer-btn cc-answer-main"} onClick={open}>
          {ar ? arabic`افتح النتيجة` : "Open the result"}
        </button>
        {seen && !held ? (
          <AnswerButton
            title={ar ? arabic`اعتمد العمل` : "Approve the work"}
            notes={approvalGates.length > 0 ? [ASKS_AGAIN[ar ? 0 : 1]] : []}
            locale={locale}
            bright={report !== undefined}
            disabled={busy}
            onClick={() =>
              approvalGates.length > 0
                ? setAsked({ what: { kind: "approve", id: task.id }, words: "", stood: result })
                : void send({ kind: "approve", id: task.id })
            }
          />
        ) : null}
        {(decides ? [back, ...(held || staysClosed ? [manager] : [])] : []).map(({ label, onClick }) => (
          <button key={label} type="button" className="cc-answer-btn" disabled={busy} onClick={onClick}>
            {label}
          </button>
        ))}
      </div>
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        ways={[!decides && back, !(held || staysClosed) && manager, remind]}
        technical={[cutAtWord(report?.summary ?? "", SHOWN.summary), ...(report?.caveats ?? []), task.criticSummary].map(restOf)}
      />
    </>
  );
}

/** Work only he can do, or that the team believed so. */
function StepCard({ about: { task, steps }, ...shared }: CardProps<OwnerQueueItem & { kind: "own_step" }>) {
  const { snapshot, ar, locale, busy, hold, settle, onOpenTask, remind } = shared;
  useSettled(steps.map((step) => step.id).join(), settle);
  // As the server decides it: what only he can do stays with him when the team takes the rest.
  const onlyHim = (item: SubtaskItem | TaskItem) => evaluateHumanOnlyClaim({ ...item, requireJustification: false }).allowed;
  const all = snapshot.subtasks.filter((s) => s.taskId === task.id);
  const ownWork = task.ownerKind === "human";
  /** Nobody starts the steps of the team in work of his own. */
  const teamWaits = ownWork && all.some((s) => s.ownerKind === "agent" && s.status !== "done");
  const staying = steps.filter(onlyHim).length;
  const teamCan = teamWaits || (steps.length > 0 ? staying < steps.length : all.length === 0 && !onlyHim(task));
  /** He can still take back that he finished another step of this work. */
  const canComeBack = all.some((s) => snapshot.heldActions?.some((held) => held.key === heldKey.step(s.id)));

  // Where the team can do none of it, he says himself that it can, and then everything goes.
  const handOver = () => void hold({ kind: "hand_over", id: task.id, ...(teamCan || steps.length === 0 ? {} : { all: true }) });
  const workDone = () => void hold({ kind: "done", id: task.id });
  const stepDone = (id: string) => {
    // Nothing is left to do in his own work after its last step, so he need not say that as well.
    if (steps.length === 1 && ownWork && !teamWaits && !canComeBack) workDone();
    else void hold({ kind: "step_done", id });
  };

  // What the agents are told about their own work is not what he has to do.
  const told = ownWork ? (task.description || task.targetOutcome).trim() : "";
  const todo = humanizeTechnicalText(told, ar);
  return (
    <>
      <Notes texts={[todo.plain].filter((text) => text && text !== task.title.trim())} locale={locale} />
      {steps.length > 0 ? (
        <ul className="cc-step-list">
          {steps.map((step) => {
            const name = plainTitle(step.title);
            const why = humanizeTechnicalText(step.humanOnlyJustification, ar).plain;
            return (
              <li key={step.id} className="cc-step-item">
                <span className="cc-answer-title" dir={resolveTextDir(name, locale)}>
                  {name}
                </span>
                {why ? (
                  <span className="cc-answer-note" dir={resolveTextDir(why, locale)}>
                    {why}
                  </span>
                ) : null}
                <button
                  type="button"
                  className={!teamCan && steps.length === 1 ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"}
                  disabled={busy}
                  aria-label={ar ? arabic`أنهيت: ${name}` : `Done: ${name}`}
                  onClick={() => stepDone(step.id)}
                >
                  {ar ? arabic`أنهيتها` : "Done"}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {teamCan || steps.length === 0 ? (
        <div className="cc-answers">
          {teamCan ? (
            <button type="button" className="cc-answer-btn cc-answer-main" disabled={busy} onClick={handOver}>
              {staying > 0
                ? ar
                  ? arabic`دع الفريق يقوم بما يستطيع`
                  : "Let the team do what it can"
                : ar
                  ? arabic`سلّمها للفريق`
                  : "Let the team do it"}
            </button>
          ) : null}
          {steps.length > 0 ? null : (
            <button type="button" className={teamCan ? "cc-answer-btn" : "cc-answer-btn cc-answer-main"} disabled={busy} onClick={workDone}>
              {ar ? arabic`أنهيتها` : "Done"}
            </button>
          )}
        </div>
      ) : null}
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        ways={[
          !teamCan && { label: ar ? arabic`سلّمها للفريق` : "Let the team do it", onClick: handOver },
          remind,
          { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(task.id) },
        ]}
        technical={todo.hadJargon ? [told] : []}
      />
    </>
  );
}

/** What a program says about its own failure. It stands in the technical details. */
const PROGRAM_TEXT = /\b\w*(?:Error|Exception)\b|\bE[A-Z]{4,}\b|\b[45]\d\d\b|\bnode:|\.[jt]sx?\b|:\d+:\d+|[{}<>]|\b(?:Worker|Watchdog)\b/;

/** Why the work stopped, as somebody wrote it for him, otherwise only that it did not finish. */
function whyStopped(task: TaskItem, ar: boolean): string {
  const written = task.blockedReason.trim();
  const error = task.lastError?.trim() ?? "";
  if (written || (error && !PROGRAM_TEXT.test(error) && (!ar || ARABIC.test(error)))) {
    return humanizeTechnicalText(written || error, ar).plain;
  }
  return ar
    ? arabic`توقف العمل قبل أن يكتمل. جرّب مرة أخرى، أو افتح تفاصيله لترى السبب.`
    : "The work stopped before it was finished. Try again, or open its details to see why.";
}

/** Work that stands still until he says that it goes on. */
function StartCard({ about, ...shared }: CardProps<OwnerQueueItem & { kind: "blocked" | "put_off" }>) {
  const { task } = about;
  const { card, snapshot, ar, locale, busy, rpc, run, onOpenTask, remind } = shared;
  const act = boardAction(ar);
  /** It rests because he said so. Nothing failed there. */
  const hold = hisHold(task, snapshot.decisions, ar);
  const stopped = task.stage === "blocked" && !hold;
  const isOffer = task.stage === "backlog" && task.startWait?.code === "owner_start";
  const why = hold ? "" : stopped ? whyStopped(task, ar) : isOffer ? `${offerText(task, snapshot, ar)}.` : (startWaitText(task, ar) ?? "");
  const label = hold ? startAgain(ar) : stopped ? (ar ? arabic`جرّب مرة أخرى` : "Try again") : ar ? arabic`ابدأ الآن` : "Start now";
  const gates = gatesIn([ownerGateOf(about)]);
  const stood = JSON.stringify([task.title, task.targetOutcome]);
  const [asked, setAsked] = useAsked<null>(card);

  const start = () =>
    void run(async () => {
      const res = await act(() => rpc.call("dispatchTask", { taskId: task.id, force: true }), { failed: NOT_STARTED });
      if (!res) return false;
      const now = res.snapshot.tasks.find((t) => t.id === task.id);
      const waits = (now && startWaitText(now, ar)) ?? undefined;
      if (now?.stage === task.stage && now.startWait?.code === task.startWait?.code) {
        // Still standing still in the same way: the start did not get through, so the card stays.
        toast.error(ar ? NOT_STARTED.ar : NOT_STARTED.en, { description: waits });
        return false;
      }
      // He asked for it now, and it comes later.
      if (waits) toast.info(ar ? STARTS_LATER.ar : STARTS_LATER.en, { description: waits });
      return true;
    });

  if (asked?.stood === stood) {
    return (
      <Confirm
        {...shared}
        gates={gates}
        what={ar ? arabic`يبدأ العمل: ${isolated(taskName(task))}` : `The work starts: ${isolated(taskName(task))}`}
        texts={[task.targetOutcome]}
        onYes={start}
        onBack={() => setAsked(null)}
      />
    );
  }

  const raw = stopped ? (task.blockedReason || task.lastError || "").trim() : "";
  return (
    <>
      {hold ? (
        <p className="cc-owner-card-note">
          <HisHoldText hold={hold} ar={ar} />
        </p>
      ) : null}
      <Notes texts={[why].filter((text) => text.trim())} locale={locale} />
      <div className="cc-answers cc-answers-acts">
        <AnswerButton
          title={label}
          notes={gates.length > 0 ? [ASKS_AGAIN[ar ? 0 : 1]] : []}
          locale={locale}
          bright
          disabled={busy}
          onClick={() => (gates.length > 0 ? setAsked({ what: null, words: "", stood }) : start())}
        />
      </div>
      <OtherWays
        ar={ar}
        locale={locale}
        busy={busy}
        ways={[remind, { label: ar ? arabic`افتح تفاصيل العمل` : "Open the details of the work", onClick: () => onOpenTask(task.id) }]}
        technical={raw === why ? [] : [raw]}
      />
    </>
  );
}
