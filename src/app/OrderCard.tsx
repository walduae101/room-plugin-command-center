import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { FIELD_LIMITS } from "../shared/field-limits";
import { heldKey } from "../shared/held-action";
import { latestResults } from "../shared/latest-results";
import { ownerQueue } from "../shared/owner-queue";
import { EXECUTIVE_SCOPE, isFinishedOrder, type OwnerOrderCard } from "../shared/owner-order";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import { isBudgetPause, type BoardLocale, type BoardSnapshot, type ProjectProfile, type TaskItem } from "../shared/ui-model";
import { boardAction, holdAct } from "./board-action";
import { HeldStrip, useOrderOnCard, useUnanswered } from "./HeldStrip";
import { LimitNote } from "./LimitNote";
import { NOT_SENT, NOT_STARTED } from "./owner-errors";
import { restsForHim, whyNotYet, workState } from "./project-work";
import { Sheet } from "./Sheet";
import { setActiveTab, setGmChatScope, setSelectedProjectId, useBoardUi } from "./store";
import { teamOf } from "./TeamRow";
import { Chevron, countOf, isolated, Onward, ThinBar, useKept, useSettled, OwnDir } from "./ui";
import { stepName } from "./work-steps";
import { arabic } from "../shared/arabic";

/** A little longer than the sheen moves. */
const SHEEN_MS = 1_000;

/** `working` only while an agent really works on it. Everything else has words of its own. */
type Phase = "offer" | "pressed" | "failed" | "preparing" | "working" | "resting" | "finished";

const worksCount = (n: number, ar: boolean) =>
  countOf(n, ar, { one: arabic`عملاً واحداً`, two: arabic`عملين`, few: arabic`أعمال`, many: arabic`عملاً`, en: ["task", "tasks"] });
const doneOf = ({ work }: OwnerOrderCard, ar: boolean) => {
  const done = work.filter((item) => item.done).length;
  return ar ? arabic`اكتمل ${done} من ${work.length}` : `${done} of ${work.length} finished`;
};

/** One line of an order: its name, who has it, and where it stands. */
type Line = { id: string | null; title: string; who: string | null; says: string; tone: ReturnType<typeof workState>["tone"]; withManager?: true };

/** Reads from the tasks of the board how an order goes. */
function progressOf(order: OwnerOrderCard, project: ProjectProfile | null, board: BoardSnapshot, managed: boolean, locale: BoardLocale) {
  const ar = locale === "ar";
  const queue = ownerQueue(board, order.projectId);
  const asks = restsForHim(board, queue);
  const team = project ? teamOf(board, project, queue, managed, locale) : [];
  const tasks = order.work.map((item) => board.tasks.find((t) => t.id === item.taskId) ?? null);
  const lines = order.work.map((item, at): Line => {
    const task = tasks[at];
    const line = { id: item.taskId, title: item.title, who: null, tone: "resting" as const };
    if (item.done) return { ...line, says: ar ? arabic`أُنجز` : "Finished", tone: "done" };
    if (!task || !project) return { ...line, says: ar ? arabic`لم يبدأ` : "Not started" };
    const { text, tone, withManager } = workState(task, board, project, asks, ar, managed);
    if (task.stage === "backlog") return { ...line, tone, says: whyNotYet(task, board, ar) ?? (ar ? arabic`يبدأ تالياً` : "Starts next") };
    const step = board.pipelines.find((p) => p.id === task.pipelineTemplateId)?.steps[task.currentStepIndex];
    return {
      ...line,
      tone,
      withManager,
      who: (task.assignedSeatId && team.find((mate) => mate.seatId === task.assignedSeatId)?.name) || null,
      says: tone === "running" && step ? stepName(step, ar) : text,
    };
  });
  return { lines, tasks: tasks.filter((t): t is TaskItem => t !== null) };
}

/**
 * What a manager proposes to him, as an order he gives with one press, and then how it goes. The press creates and
 * starts the work on the server; nothing here says that work has begun before an agent has it.
 */
export function OrderCard({
  scope,
  isAtWork,
  onOpenTask,
  onLeave,
  otherwise = null,
}: {
  /** Whose chat this is: `executive`, or the id of a project. */
  scope: string;
  isAtWork: (threadId: string | null | undefined) => boolean;
  onOpenTask: (taskId: string) => void;
  /** Closes the window of the chat, where it is one. */
  onLeave?: () => void;
  /** What stands here as long as no order is open. */
  otherwise?: ReactNode;
}) {
  const { snapshot, locale } = useBoardUi();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const ar = locale === "ar";
  const act = boardAction(ar);
  const [chosen, setChosen] = useKept<string | null>(`order chosen ${scope}`, null);
  // Only for this visit. The next time the first offer stands in front again.
  useEffect(() => () => setChosen(() => null), [scope]);
  const [isFolded, setFolded] = useKept(`order folded ${scope}`, false);
  const [busy, setBusy] = useState(false);
  const [changes, setChanges] = useState<string | null>(null);
  const [broken, setBroken] = useState<ReadonlySet<string>>(new Set());
  const [shines, setShines] = useState(false);
  const [unanswered] = useUnanswered();
  const [, setOnCard] = useOrderOnCard();
  const card = useRef<HTMLElement>(null);

  const mine = (snapshot.orders ?? []).filter((o) => o.scope === scope);
  const heldOf = (o: OwnerOrderCard) => snapshot.heldActions?.find((held) => held.key === heldKey.order(o.id));
  const pressed = mine.find((o) => heldOf(o) || unanswered?.key === heldKey.order(o.id));
  const offers = pressed ? [] : mine.filter((o) => o.state === "proposed");
  const given = mine.filter((o) => o !== pressed && o.state !== "proposed").sort((a, b) => (b.givenAt ?? 0) - (a.givenAt ?? 0));
  const order = pressed ?? mine.find((o) => o.id === chosen && !isFinishedOrder(o)) ?? offers[0] ?? given[0] ?? null;
  const others = offers.filter((o) => o !== order);
  /** An earlier order that still goes on beside the one that is open. */
  const earlier = given.find((o) => o !== order && !isFinishedOrder(o)) ?? null;

  const project = snapshot.projects.find((p) => p.projectId === order?.projectId) ?? null;
  const managed = isAtWork(project?.gmThreadId);
  const { lines, tasks } = useMemo(
    () => (order ? progressOf(order, project, snapshot, managed, locale) : { lines: [], tasks: [] }),
    [order, project, snapshot, managed, locale],
  );
  const held = order && heldOf(order);
  const phase: Phase = !order
    ? "offer"
    : held?.state === "failed"
      ? "failed"
      : held?.state === "running"
        ? "preparing"
        : order === pressed
          ? "pressed"
          : order.state === "proposed"
            ? "offer"
            : isFinishedOrder(order)
              ? "finished"
              : lines.some((line) => line.tone === "running")
                ? "working"
                : "resting";
  const isStopped = Boolean(project?.pausedByOwner || project?.status === "paused");

  // Once, when the first agent begins, and only for who sees it happen.
  const was = useRef<{ id: string | null; phase: Phase }>({ id: null, phase });
  useEffect(() => {
    const before = was.current;
    was.current = { id: order?.id ?? null, phase };
    if (phase === "working" && before.id === order?.id && before.phase !== "working" && before.phase !== "resting") setShines(true);
  }, [order?.id, phase]);
  useEffect(() => {
    if (!shines) return;
    const timer = setTimeout(() => setShines(false), SHEEN_MS);
    return () => clearTimeout(timer);
  }, [shines]);

  // The line at the bottom of the page does not say the same as the card.
  const onCard = pressed ? heldKey.order(pressed.id) : null;
  useEffect(() => {
    if (!onCard) return;
    setOnCard(() => onCard);
    return () => setOnCard((now) => (now === onCard ? null : now));
  }, [onCard]);

  const settled = useSettled(`${order?.id} ${phase}`);
  const isOpen = order !== null && (!isFolded || phase === "pressed" || phase === "failed");

  const image = useMemo(() => {
    if (!order || phase !== "finished") return null;
    const ids = new Set(order.work.map((item) => item.taskId));
    const pictures = latestResults(snapshot, { projectId: order.projectId, limit: Infinity }).filter((r) => ids.has(r.taskId));
    for (const { taskId, images, caption, title } of pictures) {
      const path = images.find((p) => !broken.has(p));
      if (path) return { taskId, path, caption: caption || title };
    }
    return null;
  }, [order, phase, snapshot, broken]);

  if (!order) return otherwise;

  const run = async <T,>(call: () => Promise<T>): Promise<T> => {
    setBusy(true);
    try {
      return await call();
    } finally {
      setBusy(false);
    }
  };
  const give = async () => {
    const outcome = await run(() => holdAct(rpc, { kind: "give_order", id: order.id }, ar, NOT_STARTED));
    if (outcome !== "held") return;
    // He sees how it goes on, whatever else is offered to him.
    setChosen(() => order.id);
    // The button he pressed is gone: a keyboard goes on from the card.
    card.current?.focus({ preventScroll: true });
  };
  const close = () => run(() => act(() => rpc.call("closeOrder", { id: order.id })));
  const sendChanges = async () => {
    const words = changes!.trim();
    if (words && (await run(() => act(() => rpc.call("changeOrder", { id: order.id, words }), { failed: NOT_SENT })))) setChanges(null);
  };
  const openProject = () => {
    setSelectedProjectId(order.projectId);
    setActiveTab("plan");
    setGmChatScope(scope);
    navigate.toPluginPanel("executive-center");
    onLeave?.();
  };

  const isWork = order.work.length > 0;
  const asked = lines.find((line) => line.tone === "asks");
  const now: Record<Phase, string> = {
    offer: scope === EXECUTIVE_SCOPE ? (ar ? arabic`يقترح المدير التنفيذي` : "The Executive GM proposes") : ar ? arabic`يقترح المدير` : "The manager proposes",
    pressed: ar ? arabic`صدر أمرك` : "Your order is given",
    failed: ar ? arabic`لم يبدأ أمرك` : "Your order did not start",
    preparing: isWork ? (ar ? arabic`وصل أمرك، ويُجهَّز أول وكيل` : "Your order has arrived. The first agent is getting ready") : ar ? arabic`يصل أمرك إلى المدير` : "Your order goes to the manager",
    working: ar ? arabic`يعمل فريقك على أمرك` : "Your team is working on your order",
    resting: isStopped
      ? ar ? arabic`أمرك متوقف مع المشروع` : "Your order rests with the project"
      : asked
        ? ar ? arabic`أمرك ينتظر منك شيئاً` : "Your order needs something from you"
        : lines.some((line) => line.withManager)
          ? ar ? arabic`أمرك عند المدير` : "Your order is with the manager"
          : ar ? arabic`لا يعمل أحد على أمرك الآن` : "Nobody works on your order right now",
    finished: ar ? arabic`اكتمل أمرك` : "Your order is complete",
  };
  const current = (lines.find((line) => line.tone === "running") ?? asked ?? lines.find((line) => line.tone !== "done") ?? lines[0])?.id;
  const result = image?.taskId ?? [...tasks].sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id;
  const canClose = phase === "offer" || phase === "finished";
  const isUnderWay = phase === "working" || phase === "resting" || phase === "finished";

  return (
    <div className="cc-order-room">
      {isOpen ? null : otherwise}
      {earlier && isOpen && phase === "offer" ? (
        <button type="button" className="cc-order-earlier" onClick={() => earlier.work[0]?.taskId && onOpenTask((earlier.work.find((item) => !item.done) ?? earlier.work[0]!).taskId!)}>
          <span>
            {ar ? arabic`أمرك السابق: ` : "Your earlier order: "}
            <OwnDir>{earlier.title}</OwnDir>
          </span>
          <span className="cc-order-count">{doneOf(earlier, ar)}</span>
        </button>
      ) : null}
      <section
        ref={card}
        className="cc-order"
        data-phase={phase}
        data-folded={isOpen ? undefined : "true"}
        tabIndex={-1}
        aria-label={`${ar ? arabic`أمر` : "Order"}: ${order.title}`}
        onClickCapture={settled}
      >
        {shines ? <span className="cc-order-sheen" aria-hidden="true" /> : null}
        <div className="cc-order-head">
          <p className="cc-order-now">
            <span role="status">{now[phase]}</span>
            {project ? <bdi className="cc-order-project">{project.name}</bdi> : null}
          </p>
          {phase === "pressed" || phase === "failed" ? null : (
            <button
              type="button"
              className="cc-round-btn"
              aria-expanded={isOpen}
              aria-label={isOpen ? (ar ? arabic`صغّر الأمر` : "Make the order small") : ar ? arabic`أظهر الأمر كاملاً` : "Show the whole order"}
              onClick={() => setFolded((folded) => !folded)}
            >
              <Chevron open={!isOpen} />
            </button>
          )}
          {canClose && isOpen ? (
            <button
              type="button"
              className="cc-round-btn"
              disabled={busy}
              aria-label={phase === "offer" ? (ar ? arabic`لا، أغلق الاقتراح` : "No, close the proposal") : ar ? arabic`أغلق الأمر المكتمل` : "Close the finished order"}
              onClick={() => void close()}
            >
              <span aria-hidden="true">×</span>
            </button>
          ) : null}
        </div>
        <h3 className="cc-order-title">
          <OwnDir>{order.title}</OwnDir>
        </h3>

        {isOpen ? (
          <div className="cc-order-body">
            {phase === "pressed" || phase === "failed" ? (
              <HeldStrip acts={held ? [held] : []} boardTime={snapshot.updatedAt} locale={locale} isOnCard onTakenBack={() => card.current?.focus({ preventScroll: true })} />
            ) : null}

            {isUnderWay ? (
              <>
                {phase === "finished" ? null : (
                  <div className="cc-order-progress">
                    <span>{doneOf(order, ar)}</span>
                    <ThinBar pct={(100 * order.work.filter((item) => item.done).length) / order.work.length} label={doneOf(order, ar)} />
                  </div>
                )}
                {image ? (
                  <img
                    key={image.path}
                    className="cc-order-picture"
                    src={buildEvidenceMediaUrl(image.path)}
                    alt={image.caption}
                    decoding="async"
                    onError={() => setBroken((was) => new Set(was).add(image.path))}
                  />
                ) : null}
                {phase === "finished" ? (
                  <p className="cc-order-text">{order.outcome}</p>
                ) : (
                  <ul className="cc-order-tasks">
                    {lines.map((line, at) => (
                      <li key={line.id ?? at}>
                        <button type="button" className="cc-order-task" disabled={!line.id} onClick={() => onOpenTask(line.id!)}>
                          <span className="cc-order-task-text">
                            <OwnDir>{line.title}</OwnDir>
                            <span className={`cc-state cc-state-${line.tone}`}>
                              {line.who ? `${isolated(line.who)}: ` : ""}
                              {line.says}
                            </span>
                          </span>
                          <Onward />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <>
                <p className="cc-order-text">{order.outcome}</p>
                {isWork || order.ownerKeeps ? (
                  <p className="cc-order-note">
                    {isWork ? <span>{ar ? arabic`يشمل ${worksCount(order.work.length, ar)}.` : `Includes ${worksCount(order.work.length, ar)}.`}</span> : null}
                    {order.ownerKeeps ? (
                      <span>
                        {ar ? arabic` يبقى قرارك: ` : " It stays your decision: "}
                        <OwnDir>{order.ownerKeeps}</OwnDir>
                      </span>
                    ) : null}
                  </p>
                ) : null}
              </>
            )}

            {phase === "offer" && order.changeAsked ? (
              <p className="cc-order-note">{ar ? arabic`وصل تعديلك إلى المدير. يعرض الأمر من جديد هنا.` : "Your change has reached the manager. The new order appears here."}</p>
            ) : null}
            {isStopped && isWork && phase !== "finished" ? (
              <p className="cc-order-note">
                {project && isBudgetPause(project)
                  ? ar ? arabic`نفدت ميزانية اليوم لهذا المشروع، فلا يبدأ فيه عمل الآن.` : "Today's budget of this project is used up, so no work starts there now."
                  : ar ? arabic`أوقفت هذا المشروع، فلا يبدأ فيه عمل حتى تستأنفه.` : "You stopped this project, so no work starts there until you resume it."}
              </p>
            ) : null}

            {phase === "offer" ? (
              <div className="cc-order-acts">
                {isStopped && isWork ? (
                  <button type="button" className="cc-answer-btn cc-order-main" onClick={openProject}>
                    {ar ? arabic`افتح المشروع` : "Open the project"}
                  </button>
                ) : (
                  <button type="button" className="cc-answer-btn cc-order-main" disabled={busy} onClick={() => void give()}>
                    {isWork ? (ar ? arabic`ابدأ التنفيذ` : "Start the work") : ar ? arabic`أرسله للمدير` : "Send it to the manager"}
                  </button>
                )}
                <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => setChanges("")}>
                  {ar ? arabic`عدّل الأمر` : "Change it"}
                </button>
              </div>
            ) : null}
            {isUnderWay && isStopped && phase !== "finished" ? (
              <button type="button" className="cc-answer-btn" onClick={openProject}>
                {ar ? arabic`افتح المشروع` : "Open the project"}
              </button>
            ) : isUnderWay && (phase === "finished" ? result : current) ? (
              <button type="button" className="cc-answer-btn" onClick={() => onOpenTask((phase === "finished" ? result : current)!)}>
                {phase === "finished" ? (ar ? arabic`شاهد النتيجة` : "See the result") : ar ? arabic`شاهد العمل` : "See the work"}
              </button>
            ) : null}

            {others.length > 0 ? (
              <div className="cc-order-others" role="group" aria-labelledby="cc-order-others">
                <p id="cc-order-others" className="cc-order-note">
                  {ar ? arabic`أوامر أخرى ممكنة` : "Other possible orders"}
                </p>
                {others.map((other) => (
                  <button key={other.id} type="button" className="cc-order-other" onClick={() => setChosen(() => other.id)}>
                    <OwnDir>{other.title}</OwnDir>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <Sheet open={changes !== null} onClose={() => setChanges(null)} title={ar ? arabic`ما الذي تغيّره في الأمر؟` : "What do you want to change?"} locale={locale}>
        <p className="cc-order-text">
          <OwnDir>{order.title}</OwnDir>
        </p>
        <textarea
          className="cc-field cc-new-project-text"
          rows={3}
          autoFocus
          maxLength={FIELD_LIMITS.changeRequest}
          aria-label={ar ? arabic`التعديل` : "Your change"}
          value={changes ?? ""}
          onChange={(e) => setChanges(e.target.value)}
        />
        <LimitNote value={changes ?? ""} max={FIELD_LIMITS.changeRequest} ar={ar} />
        <button
          type="button"
          className="cc-answer-btn cc-answer-main"
          disabled={busy || !changes?.trim()}
          data-empty={changes?.trim() ? undefined : ""}
          onClick={() => void sendChanges()}
        >
          {ar ? arabic`أرسل التعديل للمدير` : "Send the change to the manager"}
        </button>
      </Sheet>
    </div>
  );
}
