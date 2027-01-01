import { useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { OwnerQueue } from "../shared/owner-queue";
import {
  computeProjectProgress,
  isMergeStuck,
  ownName,
  resolveSeatRoleKey,
  resolveTextDir,
  taskName,
  type BoardLocale,
  type BoardSnapshot,
  type ProjectProfile,
  type TaskItem,
} from "../shared/ui-model";
import { AgentRoleIcon } from "./AgentRoleIcon";
import { finishedWork, ResultRows } from "./AllResults";
import { AllWork } from "./AllWork";
import { AskBox, type ReplyTarget } from "./AskBox";
import { boardAction } from "./board-action";
import { GoalPart, NOT_PLANNED, PLANNED_TOMORROW, UnsavedGoal } from "./GoalPart";
import { Guarded, MISSING } from "./Guarded";
import { lastWish } from "./his-wish";
import { isFocusFree } from "./KeepFocus";
import { LatestResults } from "./LatestResults";
import { OwnerCards } from "./OwnerCards";
import { openMatters, usePagePlace } from "./page-place";
import type { Place } from "./page-steps";
import { isOverDayLimit, projectNow, RESUMING, tasksAtWork, waitingText } from "./project-now";
import { nextWork, restsForHim, whyNotYet, workState } from "./project-work";
import { ProposedOrders } from "./ProposedOrders";
import { ChangeableDecisions, LaterMatters } from "./QuietFolds";
import { SafetyNotice } from "./SafetyPoints";
import { StopQuestionCard } from "./StopQuestionCard";
import { useStopWork } from "./stop-work";
import { TeamRow } from "./TeamRow";
import { agoText, countOf, isolated, Onward, shortened, ThinBar, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";
import { delayText, projectStages, stagesInWords, stagesPct, whatDelays } from "../shared/finish";
import { upToHim } from "../shared/rests-for-him";

const FIRST = 3;

/** One project: how far it is, what it needs from him, what happens now and next, and who does it. */
export function ProjectPage({
  snapshot,
  project,
  queue,
  askedCard: ledTo,
  place,
  atWork,
  managerAtWork,
  locale,
  onOpenTask,
  onOpenChat,
  onOpenOrder,
  onWhenAsked,
  held,
}: {
  snapshot: BoardSnapshot;
  project: ProjectProfile;
  /** What waits for the owner in this project. */
  queue: OwnerQueue;
  /** The key of the card a notice led to. */
  askedCard: string | null;
  /** What he left here when he opened another page. */
  place: Place;
  /** An agent or the manager of this project is at work. */
  atWork: boolean;
  managerAtWork: boolean;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
  /** Opens the chat with an agent, or with the manager for null. */
  onOpenChat: (seatId: string | null) => void;
  /** Opens the chat in which a manager proposes an order: `executive`, or the id of a project. */
  onOpenOrder: (scope: string) => void;
  /** Opens the setting that says when he is asked. */
  onWhenAsked: () => void;
  /** What he has just pressed: it stands directly over the writing box. */
  held?: ReactNode;
}) {
  const ar = locale === "ar";
  const { projectId } = project;
  const { waiting, decided, past, later } = queue;
  const [reply, setReply] = useState<ReplyTarget | null>(null);
  /** Led him to the writing box, and has the focus again when he cancels. */
  const opener = useRef<HTMLElement | null>(null);
  const { page, askedCard, showCard } = usePagePlace(waiting, ledTo, place);
  const [allOpen, setAllOpen] = useState(false);
  const running = tasksAtWork(snapshot, queue).filter((t) => t.projectId === projectId);
  const rests = restsForHim(snapshot, queue);
  const reviewed = snapshot.tasks
    .filter((t) => t.projectId === projectId && t.stage === "review" && !rests.has(t.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const queued = nextWork(snapshot, projectId, rests);
  // What waits for him stands above already, with a card or under what he has put off.
  const his = new Set([...waiting, ...later].map((item) => item.taskId));
  const standing = snapshot.tasks
    .filter((t) => t.projectId === projectId && t.stage === "blocked" && !rests.has(t.id) && !his.has(t.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // What he has just sent back is what he looks for.
  const isWish = (task: TaskItem) => lastWish(task, snapshot.evidence) !== null;
  const next = [...queued.filter(isWish), ...queued.filter((task) => !isWish(task))];
  const stuck = snapshot.tasks.filter((t) => t.projectId === projectId && t.stage === "done" && isMergeStuck(t.mergeStatus));
  const finished = useMemo(
    () => finishedWork(snapshot).filter((result) => result.task.projectId === projectId),
    [snapshot.projects, snapshot.tasks, snapshot.evidence, projectId],
  );
  const total = snapshot.tasks.filter((t) => t.projectId === projectId).length;
  const begun = Boolean(project.ultimateGoal.trim()) || total + waiting.length + later.length + decided.length > 0;
  const target = reply && [...waiting, ...decided].some((item) => item.key === reply.key) ? reply : null;
  const stop = useStopWork({
    projectId,
    stopped: project.pausedByOwner || project.status === "paused",
    overLimit: isOverDayLimit(snapshot, project),
    atWork,
    ledTo,
    locale,
  });
  // The question moves the cards below it, so a second tap on its answer must not press one of theirs.
  const settled = useSettled(`${stop.question} ${stop.stopped}`);

  const cards = {
    snapshot,
    locale,
    onOpenTask,
    onWhenAsked,
    onReply: (change: SetStateAction<ReplyTarget | null>) => {
      if (change && typeof change === "object") opener.current = document.activeElement as HTMLElement | null;
      setReply(change);
    },
  };

  if (!begun) {
    return (
      <>
        <main className="cc-home" aria-label={project.name}>
          <div className="cc-home-column">
            <h2 className="cc-status-sentence">{ar ? arabic`ما هدف هذا المشروع؟` : "What is this project for?"}</h2>
            <GoalPart project={project} locale={locale} />
          </div>
        </main>
        <div className="cc-foot">{held}</div>
      </>
    );
  }

  return (
    <>
      <main ref={page} className="cc-home cc-project-page" aria-label={project.name}>
        <div className="cc-home-column" onClickCapture={settled}>
          <Guarded says={MISSING.status}>
            <Status
              snapshot={snapshot}
              project={project}
              queue={queue}
              stop={stop}
              running={running.length}
              atWork={atWork}
              managerAtWork={managerAtWork}
              locale={locale}
              onOpenMatters={() => openMatters(page.current)}
            />
          </Guarded>
          <UnsavedGoal key={projectId} project={project} locale={locale} />
          <Guarded says={MISSING.cards}>
            <OwnerCards {...cards} items={waiting} askedCard={askedCard} label={ar ? arabic`يحتاجك` : "Needs you"} />
          </Guarded>
          <Guarded says={MISSING.part}>
            <ProposedOrders projectId={projectId} snapshot={snapshot} locale={locale} onOpenOrder={onOpenOrder} />
          </Guarded>
          {later.length > 0 ? (
            <Guarded says={MISSING.part}>
              <LaterMatters items={later} snapshot={snapshot} locale={locale} onShowCard={showCard} onOpenTask={onOpenTask} />
            </Guarded>
          ) : null}
          {decided.length + past.length > 0 ? (
            <Guarded says={MISSING.part}>
              <ChangeableDecisions {...cards} items={decided} past={past} ledTo={askedCard} />
            </Guarded>
          ) : null}
          <SafetyNotice projectId={projectId} memory={snapshot.projectMemories?.find((m) => m.projectId === projectId) ?? null} locale={locale} />

          {running.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-running">
              <h2 id="cc-project-running">{ar ? arabic`يعمل الآن` : "Happening now"}</h2>
              <Running tasks={running} snapshot={snapshot} locale={locale} onOpenTask={onOpenTask} />
            </section>
          ) : null}

          {reviewed.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-review">
              <h2 id="cc-project-review">
                {ar ? arabic`عند المدير للمراجعة` : "With the manager for review"}
                {reviewed.length > FIRST ? ` (${reviewed.length})` : null}
              </h2>
              <WorkRows rows={reviewed.slice(0, FIRST).map((task) => ({ task, note: null }))} snapshot={snapshot} locale={locale} onOpenTask={onOpenTask} />
            </section>
          ) : null}

          {standing.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-standing">
              <h2 id="cc-project-standing">
                {ar ? arabic`متوقف` : "Stopped"}
                {standing.length > FIRST ? ` (${standing.length})` : null}
              </h2>
              <WorkRows
                rows={standing.slice(0, FIRST).map((task) => ({ task, note: workState(task, snapshot, project, rests, ar, managerAtWork).text }))}
                snapshot={snapshot}
                locale={locale}
                onOpenTask={onOpenTask}
              />
            </section>
          ) : null}

          {stuck.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-stuck">
              <h2 id="cc-project-stuck">{ar ? arabic`أُنجز ولم يدخل المشروع بعد` : "Finished, but not in the project yet"}</h2>
              <WorkRows rows={stuck.map((task) => ({ task, note: stuckNote(task, ar) }))} snapshot={snapshot} locale={locale} onOpenTask={onOpenTask} />
            </section>
          ) : null}

          {total > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-next">
              <div className="cc-home-heading">
                <h2 id="cc-project-next">{next.length > 0 ? (ar ? arabic`التالي` : "Next") : ar ? arabic`الأعمال` : "Work"}</h2>
                <button type="button" className="cc-quiet-btn" onClick={() => setAllOpen(true)}>
                  {ar ? arabic`كل الأعمال (${total})` : `All work (${total})`}
                </button>
              </div>
              {next.length > 0 ? (
                <WorkRows
                  rows={next.slice(0, FIRST).map((task) => ({ task, note: whyNotYet(task, snapshot, ar) }))}
                  snapshot={snapshot}
                  locale={locale}
                  onOpenTask={onOpenTask}
                />
              ) : null}
            </section>
          ) : null}

          <TeamRow snapshot={snapshot} project={project} queue={queue} managerAtWork={managerAtWork} locale={locale} onOpenChat={onOpenChat} />

          {finished.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-project-results">
              <h2 id="cc-project-results">{ar ? arabic`أُنجز مؤخراً` : "Finished recently"}</h2>
              {finished.some((result) => result.pictures.length > 0) ? (
                <LatestResults snapshot={snapshot} projectId={projectId} finishedOnly locale={locale} onInspectTask={onOpenTask} />
              ) : (
                <ResultRows results={finished.slice(0, FIRST)} locale={locale} onOpenTask={onOpenTask} />
              )}
            </section>
          ) : null}

          <section className="cc-home-section" aria-labelledby="cc-project-goal">
            <h2 id="cc-project-goal">{ar ? arabic`الهدف` : "Goal"}</h2>
            <GoalPart key={projectId} project={project} locale={locale} />
          </section>
        </div>
      </main>
      <div className="cc-foot">
        {held}
        <Guarded says={MISSING.box}>
          <AskBox
            key={projectId}
            project={project}
            managerThreadId={project.gmThreadId}
            target={target}
            onTargetDone={() => {
              setReply((was) => (was === target ? null : was));
              opener.current?.focus();
            }}
            onOpenChat={() => onOpenChat(null)}
            locale={locale}
          />
        </Guarded>
      </div>
      <AllWork
        open={allOpen}
        onClose={() => setAllOpen(false)}
        snapshot={snapshot}
        project={project}
        queue={queue}
        managerAtWork={managerAtWork}
        locale={locale}
        onOpenTask={onOpenTask}
      />
    </>
  );
}

function WorkName({ task, locale }: { task: TaskItem; locale: BoardLocale }) {
  const name = taskName(task);
  return (
    <span className="cc-work-name" dir={resolveTextDir(name, locale)}>
      {name}
    </span>
  );
}

/** What he asked for when he sent the work back, until it is finished again. */
function HisWish({ task, snapshot, locale }: { task: TaskItem; snapshot: BoardSnapshot; locale: BoardLocale }) {
  const wish = lastWish(task, snapshot.evidence);
  if (wish === null) return null;
  return (
    <span className="cc-project-row-now cc-row-whole">
      {locale === "ar" ? arabic`طلبت: ` : "You asked: "}
      <OwnDir>{shortened(wish, 90)}</OwnDir>
    </span>
  );
}

/** Why finished work is not in the project. The merge line has told the manager already. */
const stuckNote = (task: TaskItem, ar: boolean) =>
  task.mergeStatus === "waiting"
    ? ar
      ? arabic`ينتظر، ويدخل وحده متى أمكن.`
      : "It waits, and goes in by itself as soon as it can."
    : task.mergeStatus === "conflict"
      ? ar
        ? arabic`يغيّر ما غيّره عمل آخر. يحلّها مدير المشروع.`
        : "It changes what other work has changed too. The project's manager sorts it out."
      : ar
        ? arabic`لم ينجح ضمّه. يحلّها مدير المشروع.`
        : "Bringing it in did not work. The project's manager sorts it out.";

/** Pieces of work with one line about each. A press opens the details. */
function WorkRows({
  rows,
  snapshot,
  locale,
  onOpenTask,
}: {
  rows: readonly { task: TaskItem; note: string | null }[];
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
}) {
  return (
    <ul className="cc-home-list">
      {rows.map(({ task, note }) => (
        <li key={task.id}>
          <button type="button" className="cc-project-row" onClick={() => onOpenTask(task.id)}>
            <span className="cc-project-row-text">
              <WorkName task={task} locale={locale} />
              <HisWish task={task} snapshot={snapshot} locale={locale} />
              {note ? (
                <span className="cc-project-row-now cc-row-whole" dir={resolveTextDir(note, locale)}>
                  {note}
                </span>
              ) : null}
            </span>
            <Onward />
          </button>
        </li>
      ))}
    </ul>
  );
}

function Running({ tasks, snapshot, locale, onOpenTask }: { tasks: readonly TaskItem[]; snapshot: BoardSnapshot; locale: BoardLocale; onOpenTask: (taskId: string) => void }) {
  const ar = locale === "ar";
  const now = Date.now();
  return (
    <ul className="cc-home-list">
      {tasks.map((task) => {
        const seat = snapshot.seats.find((s) => s.id === task.assignedSeatId);
        const lastSign = Math.max(task.lastHeartbeatAt ?? 0, task.updatedAt);
        return (
          <li key={task.id}>
            <button type="button" className="cc-project-row" onClick={() => onOpenTask(task.id)}>
              <span className="cc-mate-icon">
                <AgentRoleIcon roleKey={seat ? resolveSeatRoleKey(seat) : "specialist"} />
              </span>
              <span className="cc-project-row-text">
                <WorkName task={task} locale={locale} />
                <HisWish task={task} snapshot={snapshot} locale={locale} />
                <span className="cc-result-meta">
                  {seat ? <bdi>{ownName(seat.name, ar)}</bdi> : null}
                  <span>{ar ? arabic`آخر حركة ${agoText(lastSign, now, ar)}` : `last move ${agoText(lastSign, now, ar)}`}</span>
                </span>
              </span>
              <Onward />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Status({
  snapshot,
  project,
  queue,
  stop,
  running,
  atWork,
  managerAtWork,
  locale,
  onOpenMatters,
}: {
  snapshot: BoardSnapshot;
  project: ProjectProfile;
  queue: OwnerQueue;
  stop: ReturnType<typeof useStopWork>;
  running: number;
  atWork: boolean;
  managerAtWork: boolean;
  locale: BoardLocale;
  /** Opens the list of everything that waits for him here. */
  onOpenMatters: () => void;
}) {
  const ar = locale === "ar";
  const { waiting } = queue;
  const { stopped, question, resuming, ask, resume } = stop;
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [starting, setStarting] = useState(false);
  const busy = stop.busy || starting;
  const button = useRef<HTMLButtonElement>(null);
  const hadQuestion = useRef(false);
  const { verifiedPct, doneTasks, totalTasks } = computeProjectProgress(project.projectId, snapshot.tasks, snapshot.subtasks);
  const stages = projectStages(snapshot, project.projectId);
  const pct = stages ? stagesPct(stages) : doneTasks < totalTasks ? Math.min(99, verifiedPct) : verifiedPct;
  const complete = project.status === "completed";
  const now = Date.now();
  const delay = whatDelays(snapshot, project, upToHim(snapshot, queue), now);
  /** Nobody makes a plan for it. Whatever the reason was, he can ask for one. */
  const lacksPlan = totalTasks === 0 && !atWork && project.intakeStatus !== "studying" && project.ultimateGoal.trim() !== "";

  // The button he pressed left with the question, so the keyboard goes on at the one that is there now.
  useEffect(() => {
    if (question) hadQuestion.current = true;
    else if (hadQuestion.current) {
      hadQuestion.current = false;
      if (isFocusFree()) button.current?.focus();
    }
  }, [question]);

  const startAgain = async () => {
    setStarting(true);
    await act(() => rpc.call("updateProjectProfile", { projectId: project.projectId, status: "active" }), {
      failed: { ar: arabic`لم يبدأ المشروع من جديد. حاول مرة أخرى.`, en: "The project did not start again. Please try again." },
    });
    setStarting(false);
  };
  const plan = async () => {
    setStarting(true);
    await act(() => rpc.call("startGoalAutopilot", { projectId: project.projectId, autoEnhance: true, autoBreakdown: true }), {
      failed: NOT_PLANNED,
      done: ({ status }) => (status === "waits" ? PLANNED_TOMORROW[locale] : null),
    });
    setStarting(false);
  };

  if (question) {
    const says =
      question === "resume"
        ? ar
          ? { name: arabic`تأكيد الاستئناف`, asks: arabic`تستأنفه اليوم رغم نفاد ميزانيته؟`, note: arabic`يصرف المشروع أكثر من حدّه اليومي حتى نهاية اليوم. وإلا يعود وحده غداً.`, yes: arabic`نعم، استأنف` }
          : { name: "Confirm going on", asks: "Go on today although its budget is used up?", note: "It spends more than its limit of the day until tomorrow. Otherwise it goes on by itself tomorrow.", yes: "Yes, go on" }
        : ar
          ? { name: arabic`تأكيد الإيقاف`, asks: arabic`أوقف ${isolated(project.name)} الآن؟`, note: arabic`يتوقف كل وكيل في منتصف عمله، وما أنجزه محفوظ. تستأنف متى شئت.`, yes: arabic`نعم، أوقفه` }
          : { name: "Confirm the stop", asks: `Stop ${isolated(project.name)} now?`, note: "Every agent stops in the middle of its work, and what it did is kept. Resume whenever you like.", yes: "Yes, stop it" };
    return <StopQuestionCard {...says} level="h2" stop={stop} locale={locale} />;
  }

  const doing =
    !stopped && running > 0
      ? ar
        ? arabic`يعمل فريقك على ${countOf(running, ar, { one: arabic`عمل واحد`, two: arabic`عملين`, few: arabic`أعمال`, many: arabic`عملاً`, hundred: arabic`عمل`, en: ["", ""] })} الآن.`
        : `Your team works on ${running} ${running === 1 ? "task" : "tasks"} right now.`
      : resuming
        ? RESUMING[locale]
        : `${projectNow(snapshot, project, queue, { busy: atWork, managerAtWork }, ar)}.`;
  // Bright only where it is the next thing to do.
  const main = waiting.length > 0 || complete || (totalTasks > 0 && doneTasks === totalTasks) ? "cc-answer-btn" : "cc-answer-btn cc-answer-main";
  return (
    <div className="cc-project-status">
      <section className="cc-home-status">
        <p className="cc-status-sentence" role="status">
          {waiting.length > 0 ? (
            <>
              {waiting.length > 1 ? (
                <button type="button" className="cc-status-waiting" onClick={onOpenMatters}>
                  {waitingText(waiting.length, ar)}.
                </button>
              ) : (
                <span>{waitingText(1, ar)}.</span>
              )}{" "}
            </>
          ) : null}
          <span>{doing}</span>
        </p>
        {complete ? (
          <button ref={button} type="button" className={main} disabled={busy} onClick={() => void startAgain()}>
            {ar ? arabic`ابدأ من جديد` : "Start again"}
          </button>
        ) : stopped ? (
          <button ref={button} type="button" className={main} disabled={busy} onClick={resume}>
            {ar ? arabic`استئناف` : "Resume"}
          </button>
        ) : lacksPlan ? (
          <button ref={button} type="button" className={main} disabled={busy} onClick={() => void plan()}>
            {ar ? arabic`ضع الخطة` : "Make the plan"}
          </button>
        ) : (
          <button ref={button} type="button" className="cc-quiet-btn" onClick={() => ask("stop")}>
            {ar ? arabic`إيقاف` : "Stop"}
          </button>
        )}
      </section>
      {totalTasks > 0 ? (
        <div className="cc-project-progress">
          <span aria-hidden="true">
            <ThinBar pct={pct} label={project.name} />
          </span>
          {stages ? <p className="cc-project-stage">{stagesInWords(stages, ar)}</p> : null}
          <p className="cc-result-meta">
            <span>
              {ar
                ? arabic`أُنجز ${doneTasks} من ${countOf(totalTasks, ar, { one: arabic`عمل واحد`, two: arabic`عملين`, few: arabic`أعمال`, many: arabic`عملاً`, hundred: arabic`عمل`, en: ["", ""] })}`
                : `${doneTasks} of ${totalTasks} tasks finished`}
            </span>
            {stages ? null : <span>{pct}%</span>}
          </p>
          {delay ? (
            <p className="cc-owner-card-note">
              {ar ? arabic`ما يؤخر النهاية` : "What holds up the finish"}: {delayText(delay, now, ar)}.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
