import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { ownerGateReason } from "../shared/governance-policy";
import { isolated } from "../shared/isolated";
import { answerInWords } from "../shared/owner-meaning";
import { ownerGateOf, type LaterItem, type OwnerQueue, type OwnerQueueItem, type PastDecision } from "../shared/owner-queue";
import { ownerTime, resolveTextDir, taskName, type BoardLocale, type BoardSnapshot } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { answerOf, hisHold, HisHoldText, startAgain } from "./his-hold";
import { isFocusFree } from "./KeepFocus";
import { nameOf, OwnerCards } from "./OwnerCards";
import { useStep } from "./page-steps";
import { startTask } from "./StartWait";
import { Chevron, Fold, shortened, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

function WhyLater({ item, snapshot, ar }: { item: LaterItem; snapshot: BoardSnapshot; ar: boolean }) {
  if (item.why === "rewriting") return ar ? arabic`يعيد المدير كتابة هذا السؤال` : "Its manager is writing this question again";
  const now = Date.now();
  if (item.until !== null) {
    const time = ownerTime(item.until, now, ar ? "ar" : "en");
    const isToday = new Date(item.until).toDateString() === new Date(now).toDateString();
    if (ar) return isToday ? arabic`يعود إليك الساعة ${time}` : arabic`يعود إليك يوم ${time}`;
    return isToday ? `Comes back at ${time}` : `Comes back on ${time}`;
  }
  const hold =
    "task" in item
      ? hisHold(item.task, snapshot.decisions, ar)
      : item.kind === "decision"
        ? { words: answerOf(item.card, ar), at: item.since }
        : null;
  return <HisHoldText hold={hold ?? { words: "", at: item.since }} ar={ar} />;
}

type LaterProps = {
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  /** Leads to the card of a matter that waits for him again, or of an answer of his. */
  onShowCard: (key: string) => void;
  /** Opens the work itself. */
  onOpenTask?: (taskId: string) => void;
};

/** What he has put off himself. It waits for him nowhere else, and no number but this one counts it. */
export function LaterMatters({ items, ...board }: LaterProps & { items: readonly LaterItem[] }) {
  const { locale } = board;
  const [asking, setAsking] = useState<string | null>(null);
  useStep(asking !== null, () => setAsking(null));
  const settled = useSettled(`${asking} ${items.map((item) => item.key).join(" ")}`);
  if (items.length === 0) return null;
  const label = locale === "ar" ? arabic`مؤجل (${items.length})` : `Put off (${items.length})`;
  return (
    <Fold isStep label={label}>
      <ul className="cc-home-list" aria-label={label} onClickCapture={settled}>
        {items.map((item) => (
          <LaterLine
            key={item.key}
            {...board}
            item={item}
            asking={asking === item.key}
            onAsk={(asks) => setAsking(asks ? item.key : null)}
          />
        ))}
      </ul>
    </Fold>
  );
}

function LaterLine({
  item,
  asking,
  onAsk,
  snapshot,
  locale,
  onShowCard,
  onOpenTask,
}: LaterProps & {
  item: LaterItem;
  /** He starts work about money, the public, keys, the law or the launch: it asks him a second time. */
  asking: boolean;
  onAsk: (asks: boolean) => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const button = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const wasAsking = useRef(asking);
  useEffect(() => {
    // The button he pressed left with the question, so the keyboard goes on at the one that is there now.
    if (wasAsking.current && !asking && isFocusFree()) button.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  const name = shortened(nameOf(item, snapshot, ar), 90);
  const project = snapshot.projects.find((p) => p.projectId === item.projectId)?.name;
  const starts = item.why === "his_answer";
  const gate = starts ? ownerGateOf(item) : "none";
  const label = starts ? startAgain(ar) : ar ? arabic`أعده الآن` : "Bring it back now";

  const once = async (work: () => Promise<unknown>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    await work();
    inFlight.current = false;
  };
  const start = () => void once(() => startTask(rpc, item.taskId!, ar, { asked: true }).then(() => onAsk(false)));
  const bringBack = () =>
    void once(async () => {
      const res = await act(() => rpc.call("remindMeLater", { key: item.key, until: null }), {
        failed: { ar: arabic`لم يعد السؤال إليك. حاول مرة أخرى.`, en: "It did not come back. Please try again." },
      });
      if (res) onShowCard(item.key);
    });

  const { answer } = item;
  const text = (
    <>
      <span className="cc-result-title" dir={resolveTextDir(name, locale)}>
        {name}
      </span>
      <span className="cc-result-meta">
        {project ? <bdi>{project}</bdi> : null}
        <span>
          <WhyLater item={item} snapshot={snapshot} ar={ar} />
        </span>
      </span>
    </>
  );
  return (
    <li className="cc-quiet-line cc-later-line" onKeyDown={(e) => e.key === "Escape" && onAsk(false)}>
      {onOpenTask && item.taskId ? (
        <button type="button" className="cc-project-row-text cc-later-open" onClick={() => onOpenTask(item.taskId!)}>
          {text}
        </button>
      ) : (
        <div className="cc-project-row-text">{text}</div>
      )}
      {item.why === "rewriting" ? null : (
        <div className="cc-later-ways">
          {asking ? (
            <button key="back" type="button" className="cc-quiet-btn" autoFocus onClick={() => onAsk(false)}>
              {ar ? arabic`رجوع` : "Back"}
            </button>
          ) : starts && !item.taskId ? null : (
            <button
              key="act"
              ref={button}
              type="button"
              className="cc-quiet-btn"
              aria-label={`${label}: ${name}`}
              onClick={!starts ? bringBack : gate === "none" ? start : () => onAsk(true)}
            >
              {label}
            </button>
          )}
          {answer && !asking ? (
            <button
              type="button"
              className="cc-quiet-btn"
              aria-label={`${ar ? arabic`غيّر جوابك` : "Change your answer"}: ${name}`}
              onClick={() => onShowCard(answer)}
            >
              {ar ? arabic`غيّر جوابك` : "Change your answer"}
            </button>
          ) : null}
        </div>
      )}
      {asking && gate !== "none" ? (
        <div className="cc-confirm">
          <p className="cc-owner-card-note">{ownerGateReason(gate, ar)}</p>
          <button type="button" className="cc-answer-btn" onClick={start}>
            {ar ? arabic`نعم، ابدأ العمل` : "Yes, start the work"}
          </button>
        </div>
      ) : null}
    </li>
  );
}

/** What he pressed when an agent asked for his permission. */
const ALLOWED: Record<Extract<PastDecision, { kind: "permission" }>["allowed"], readonly [ar: string, en: string]> = {
  once: [arabic`سمحت مرة واحدة`, "You allowed it once"],
  chat: [arabic`سمحت لهذه المحادثة`, "You allowed it for this chat"],
  always: [arabic`سمحت دائمًا`, "You allowed it for good"],
  no: [arabic`رفضت`, "You refused"],
};

type RowProps = { title: string; now: ReactNode; locale: BoardLocale; isOpen: boolean; onToggle: () => void; children: ReactNode };

/** One decision in a line. A press opens it. Open, what stands below begins with the question. */
function DecisionRow({ title, now, locale, isOpen, onToggle, children }: RowProps) {
  return (
    <li>
      <button type="button" className="cc-project-row" aria-expanded={isOpen} onClick={onToggle}>
        <span className="cc-project-row-text">
          {isOpen ? null : (
            <span className="cc-result-title" dir={resolveTextDir(title, locale)}>
              {title}
            </span>
          )}
          <span className="cc-project-row-now">{isOpen ? (locale === "ar" ? arabic`إغلاق` : "Close") : now}</span>
        </span>
        <Chevron open={isOpen} />
      </button>
      {isOpen ? children : null}
    </li>
  );
}

const chosenText = (who: "he" | "team", words: string, ar: boolean) => (
  <>
    {who === "he" ? (ar ? arabic`اخترتَ: ` : "You chose: ") : ar ? arabic`اختار الفريق: ` : "The team chose: "}
    <OwnDir>{words}</OwnDir>
  </>
);

/** What he pressed or said there, as it stands in the line and, whole, below it. */
function pastWords(past: PastDecision, { tasks }: BoardSnapshot, ar: boolean): { question: string; said: ReactNode } {
  const task = tasks.find((t) => t.id === past.taskId);
  if (past.kind === "question") return { question: past.card.prompt, said: chosenText("he", answerOf(past.card, ar), ar) };
  if (past.kind === "obstacle") {
    const { plainSummary, obstacleSummary, resolutionSummary, pressed } = past.esc;
    const words = answerInWords({ selectedChoices: [], manualAnswer: resolutionSummary, pressed }, ar);
    return { question: plainSummary || (task ? taskName(task) : obstacleSummary), said: chosenText("he", words, ar) };
  }
  const request = ar ? arabic`طلب من وكيل` : "A request from an agent";
  return { question: task ? `${request}: ${isolated(taskName(task))}` : request, said: ALLOWED[past.allowed][ar ? 0 : 1] };
}

/** Money, publishing, keys, the law or a permission: it was set off with his answer, so nothing here offers to change it. */
function PastCard({ past, snapshot, locale, onReply }: { past: PastDecision } & Pick<ComponentProps<typeof OwnerCards>, "snapshot" | "locale" | "onReply">) {
  const ar = locale === "ar";
  const { question, said } = pastWords(past, snapshot, ar);
  const project = snapshot.projects.find((p) => p.projectId === past.projectId);
  const now = Date.now();
  const isToday = new Date(past.at).toDateString() === new Date(now).toDateString();
  return (
    <section className="cc-owner-card" aria-label={ar ? arabic`ما قررته` : "What you decided"}>
      <header className="cc-owner-card-head">
        <p className="cc-owner-card-from">
          {project ? (
            <>
              <bdi>{project.name}</bdi>{" "}
            </>
          ) : null}
          {`${isToday ? (ar ? arabic`اليوم ` : "today ") : ""}${ownerTime(past.at, now, locale)}`}
        </p>
      </header>
      <h3 className="cc-owner-card-title" dir={resolveTextDir(question, locale)}>
        {question}
      </h3>
      <div className="cc-owner-card-body">
        <p className="cc-confirm-what">{said}</p>
        <p className="cc-owner-card-note">
          {ar
            ? arabic`أكمل الفريق العمل بجوابك، فلا يتغيّر من هنا. إن غيّرت رأيك فاكتب للمدير.`
            : "The team has gone on with your answer, so it cannot be changed here. If you have changed your mind, write to the manager."}
        </p>
        <button
          type="button"
          className="cc-answer-btn"
          onClick={() => {
            onReply(null);
            document.querySelector<HTMLElement>(".cc-ask .cc-ask-field")?.focus();
          }}
        >
          {ar ? arabic`اكتب للمدير` : "Write to the manager"}
        </button>
      </div>
    </section>
  );
}

const timeOf = (row: PastDecision | OwnerQueueItem) => ("at" in row ? row.at : row.since);
const NONE: readonly PastDecision[] = [];

/** The latest decisions: who chose, and what. A press on one opens it, with its answers where he can still change it. */
export function ChangeableDecisions({
  items,
  past = NONE,
  ledTo,
  ...cards
}: Pick<ComponentProps<typeof OwnerCards>, "snapshot" | "locale" | "onOpenTask" | "onReply"> & {
  items: OwnerQueue["decided"];
  past?: readonly PastDecision[];
  /** The key of a decision he has just changed and taken back: it stands open in front of him. */
  ledTo: string | null;
}) {
  const { locale } = cards;
  const ar = locale === "ar";
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<{ key: string; led: boolean } | null>(null);
  useEffect(() => {
    if (!items.some((item) => item.key === ledTo)) return;
    setOpen(true);
    setShown({ key: ledTo!, led: true });
  }, [ledTo]);
  const rows = [...items, ...past].sort((a, b) => timeOf(b) - timeOf(a));
  if (rows.length === 0) return null;
  const label = ar ? arabic`تقرّر مؤخراً` : "Decided recently";
  return (
    <Fold isStep label={label} open={open} onToggle={() => setOpen((was) => !was)}>
      <ul className="cc-home-list" aria-label={label}>
        {rows.map((item) => {
          const isOpen = shown?.key === item.key;
          const row = { locale, isOpen, onToggle: () => setShown(isOpen ? null : { key: item.key, led: false }) };
          if ("at" in item) {
            const { question, said } = pastWords(item, cards.snapshot, ar);
            return (
              <DecisionRow key={item.key} {...row} title={shortened(question, 90)} now={said}>
                <PastCard {...cards} past={item} />
              </DecisionRow>
            );
          }
          const { card } = item;
          const byHim = card.status === "answered";
          const chosen = byHim ? answerOf(card, ar) : (card.appliedChoice ?? card.recommendedChoices.join(ar ? arabic`، ` : ", "));
          return (
            <DecisionRow key={item.key} {...row} title={shortened(card.prompt, 90)} now={chosenText(byHim ? "he" : "team", chosen, ar)}>
              <OwnerCards
                {...cards}
                items={[item]}
                askedCard={shown?.led ? item.key : null}
                label={ar ? arabic`قرار يمكنك تغييره` : "A decision you can change"}
              />
            </DecisionRow>
          );
        })}
      </ul>
    </Fold>
  );
}
