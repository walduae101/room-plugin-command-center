import { useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from "react";
import type { OwnerQueue } from "../shared/owner-queue";
import { isBudgetPause, startedProjects, type BoardLocale, type BoardSnapshot, type ProjectProfile } from "../shared/ui-model";
import { finishedWork, ResultRows, type Finished } from "./AllResults";
import { AskBox, type ReplyTarget } from "./AskBox";
import { Guarded, MISSING } from "./Guarded";
import { isFocusFree } from "./KeepFocus";
import { LatestResults } from "./LatestResults";
import { useEndNight } from "./NightSheet";
import { OwnerCards } from "./OwnerCards";
import { openMatters, usePagePlace } from "./page-place";
import type { Place } from "./page-steps";
import { boardNow, isOverDayLimit, RESUMING, stayedStopped, waitingText } from "./project-now";
import { ProjectList } from "./ProjectList";
import { ProposedOrders } from "./ProposedOrders";
import { ChangeableDecisions, LaterMatters } from "./QuietFolds";
import { StopQuestionCard } from "./StopQuestionCard";
import { useStopWork, type StopQuestion } from "./stop-work";
import { countOf, Onward, useSettled } from "./ui";
import { arabic } from "../shared/arabic";

/** What he sees first: is there something for me, how do my projects go, what got finished. */
export function HomePage({
  snapshot,
  queue,
  askedCard: ledTo,
  place,
  projects,
  busyProjectIds,
  locale,
  onOpenTask,
  onOpenResults,
  onOpenProject,
  onReorderPinned,
  onOpenOtherProjects,
  onNewProject,
  onOpenChat,
  onOpenOrder,
  onWhenAsked,
  onOpenReport,
  held,
  night,
}: {
  snapshot: BoardSnapshot;
  queue: OwnerQueue;
  /** The key of the card a notice led to. */
  askedCard: string | null;
  /** What he left here when he opened another page. */
  place: Place;
  /** The projects he has not hidden, in his order. */
  projects: readonly ProjectProfile[];
  /** Projects with an agent or a manager at work. */
  busyProjectIds: ReadonlySet<string>;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
  /** Opens the window with everything that got finished. */
  onOpenResults: () => void;
  onOpenProject: (projectId: string) => void;
  onReorderPinned: (projectIds: string[]) => void;
  /** Leads to the page of all projects. */
  onOpenOtherProjects: () => void;
  onNewProject: () => void;
  onOpenChat: () => void;
  /** Opens the chat in which a manager proposes an order: `executive`, or the id of a project. */
  onOpenOrder: (scope: string) => void;
  /** Opens the setting that says when he is asked. */
  onWhenAsked: () => void;
  /** The report of a night that he has ended here. */
  onOpenReport: () => void;
  /** What he has just pressed: it stands directly over the writing box. */
  held?: ReactNode;
  /** News of the night: one card in the morning, before what waits for him. It goes when he has read it. */
  night?: ReactNode;
}) {
  const ar = locale === "ar";
  const { waiting, decided, past, later } = queue;
  const [reply, setReply] = useState<ReplyTarget | null>(null);
  /** Led him to the writing box, and has the focus again when he cancels. */
  const opener = useRef<HTMLElement | null>(null);
  const { page, askedCard, showCard } = usePagePlace(waiting, ledTo, place);
  // One that asks him something stands among them before it has a goal.
  const started = useMemo(
    () => startedProjects(projects, [...snapshot.tasks, ...waiting, ...later]),
    [projects, snapshot.tasks, waiting, later],
  );
  const stop = useStop(snapshot, started, started.some((p) => !p.pausedByOwner && busyProjectIds.has(p.projectId)), ledTo, locale);
  // The question moves the cards below it, so a second tap on its answer must not press one of theirs.
  const settled = useSettled(`${stop.question} ${stop.stopped}`);
  // The card he answers may have been settled by the team meanwhile.
  const target = reply && [...waiting, ...decided].some((item) => item.key === reply.key) ? reply : null;
  /** Hidden by him or deleted in Cloudroom. They are brought back or cleared away on the page of all projects. */
  const putAway = snapshot.projects.some((p) => p.hidden);

  const finished = useMemo(() => finishedWork(snapshot), [snapshot.projects, snapshot.tasks, snapshot.evidence]);
  /** While nothing waits for him, the newest picture has the place of the cards. */
  const showsWork = waiting.length === 0 && hasPictures(finished);
  // With its key it stays the same part, with the focus on its button, when it changes its place.
  const recentWork = (
    <Guarded key="recent" says={MISSING.results}>
      <RecentWork finished={finished} large={showsWork} snapshot={snapshot} locale={locale} onOpenTask={onOpenTask} onOpenResults={onOpenResults} />
    </Guarded>
  );

  const cards = {
    snapshot,
    locale,
    onOpenTask,
    onWhenAsked,
    onReply: (next: SetStateAction<ReplyTarget | null>) => {
      if (next && typeof next === "object") opener.current = document.activeElement as HTMLElement | null;
      setReply(next);
    },
  };

  return (
    <>
      <main ref={page} className="cc-home" aria-label={ar ? arabic`الرئيسية` : "Home"}>
        <div className="cc-home-column" onClickCapture={settled}>
          {started.length === 0 ? (
            <section className="cc-home-welcome">
              <h1 className="cc-status-sentence">{ar ? arabic`ماذا نبني؟` : "What shall we build?"}</h1>
              <p className="cc-owner-card-note">
                {ar ? arabic`صف فكرتك، وفريقك يخطط لها ويبنيها ويعرض عليك النتيجة.` : "Describe your idea. Your team plans it, builds it and shows you the result."}
              </p>
              <button type="button" className="cc-answer-btn cc-answer-main" onClick={onNewProject}>
                {ar ? arabic`مشروع جديد` : "New project"}
              </button>
            </section>
          ) : (
            <Guarded says={MISSING.status}>
              <Status
                snapshot={snapshot}
                projects={started}
                busyProjectIds={busyProjectIds}
                waiting={waiting}
                stop={stop}
                locale={locale}
                onOpenMatters={() => openMatters(page.current)}
                onOpenReport={onOpenReport}
              />
            </Guarded>
          )}

          {night}
          {/* Also while nothing waits: so it knows that a card came by itself. */}
          <Guarded says={MISSING.cards}>
            <OwnerCards {...cards} items={waiting} askedCard={askedCard} label={ar ? arabic`يحتاجك` : "Needs you"} />
          </Guarded>
          <Guarded says={MISSING.part}>
            <ProposedOrders snapshot={snapshot} locale={locale} onOpenOrder={onOpenOrder} />
          </Guarded>
          {showsWork ? recentWork : null}

          {started.length > 0 ? (
            <section className="cc-home-section" aria-labelledby="cc-home-projects">
              <h2 id="cc-home-projects">{ar ? arabic`مشاريعك` : "Your projects"}</h2>
              {!stop.stopped && stop.together > 0 ? (
                <p className="cc-stopped-line">
                  <span id="cc-home-stopped">
                    {countOf(stop.together, ar, {
                      one: arabic`مشروع واحد متوقف`,
                      two: arabic`مشروعان متوقفان`,
                      few: arabic`مشاريع متوقفة`,
                      many: arabic`مشروعاً متوقفاً`,
                      hundred: arabic`مشروع متوقف`,
                      en: ["project is stopped", "projects are stopped"],
                    })}
                    .
                  </span>
                  <button type="button" className="cc-quiet-btn" aria-describedby="cc-home-stopped" disabled={stop.busy} onClick={stop.resume}>
                    {ar ? arabic`استئناف` : "Resume"}
                  </button>
                </p>
              ) : null}
              <Guarded says={MISSING.projects}>
                <ProjectList
                  snapshot={snapshot}
                  projects={started}
                  queue={queue}
                  busyProjectIds={busyProjectIds}
                  locale={locale}
                  onOpen={onOpenProject}
                  onShowCard={showCard}
                  onReorderPinned={onReorderPinned}
                  place={place}
                />
              </Guarded>
            </section>
          ) : null}
          <div className="cc-home-links">
            {started.length > 0 ? (
              <button type="button" className="cc-quiet-btn" onClick={onNewProject}>
                {ar ? arabic`مشروع جديد` : "New project"}
              </button>
            ) : null}
            <button type="button" className="cc-quiet-btn" onClick={onOpenOtherProjects}>
              {projects.length === 0 && putAway
                ? ar ? arabic`مشاريع مخفية أو محذوفة` : "Hidden or deleted projects"
                : ar ? arabic`كل المشاريع` : "All projects"}
              {projects.length > 0 ? ` (${projects.length})` : null}
              <Onward />
            </button>
          </div>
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
          {showsWork ? null : recentWork}
        </div>
      </main>
      <div className="cc-foot">
        {held}
        {started.length > 0 || target ? (
          <Guarded says={MISSING.box}>
            <AskBox
              managerThreadId={snapshot.gmThreadId}
              target={target}
              onTargetDone={() => {
                setReply((was) => (was === target ? null : was));
                opener.current?.focus();
              }}
              onOpenChat={onOpenChat}
              locale={locale}
            />
          </Guarded>
        ) : null}
      </div>
    </>
  );
}

const hasPictures = (finished: Finished[]) => finished.some((result) => result.pictures.length > 0);

/** What got finished last, and the way to everything that did. */
function RecentWork({
  finished,
  large,
  snapshot,
  locale,
  onOpenTask,
  onOpenResults,
}: {
  finished: Finished[];
  large: boolean;
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  onOpenTask: (taskId: string) => void;
  onOpenResults: () => void;
}) {
  const ar = locale === "ar";
  if (finished.length === 0) return null;
  return (
    <section className="cc-home-section" aria-labelledby="cc-home-results">
      <div className="cc-home-heading">
        <h2 id="cc-home-results">{ar ? arabic`أُنجز مؤخراً` : "Finished recently"}</h2>
        <button type="button" className="cc-quiet-btn" onClick={onOpenResults}>
          {ar ? arabic`كل النتائج (${finished.length})` : `All results (${finished.length})`}
        </button>
      </div>
      {hasPictures(finished) ? (
        <LatestResults snapshot={snapshot} projectId={null} finishedOnly large={large} locale={locale} onInspectTask={onOpenTask} />
      ) : (
        <ResultRows results={finished.slice(0, 3)} locale={locale} onOpenTask={onOpenTask} />
      )}
    </section>
  );
}

const QUESTIONS: Record<StopQuestion, Record<BoardLocale, { name: string; asks: string; note: string; yes: string }>> = {
  stop: {
    ar: {
      name: arabic`تأكيد الإيقاف`,
      asks: arabic`أوقف كل المشاريع الآن؟`,
      note: arabic`يتوقف كل وكيل في منتصف عمله، وما أنجزه محفوظ. تستأنف متى شئت.`,
      yes: arabic`نعم، أوقف الكل`,
    },
    en: {
      name: "Confirm the stop",
      asks: "Stop all projects now?",
      note: "Every agent stops in the middle of its work, and what it did is kept. Resume whenever you like.",
      yes: "Yes, stop all",
    },
  },
  resume: {
    ar: {
      name: arabic`تأكيد الاستئناف`,
      asks: arabic`أكمل العمل اليوم رغم الحد؟`,
      note: arabic`نفدت ميزانية اليوم. إن أكملت الآن صرف فريقك أكثر من الحد الذي وضعته لليوم.`,
      yes: arabic`نعم، أكمل اليوم`,
    },
    en: {
      name: "Confirm going on",
      asks: "Go on today in spite of the limit?",
      note: "Today's budget is used up. If you go on now, your team spends more than the limit you set for the day.",
      yes: "Yes, go on today",
    },
  },
};

/** Stops all his projects and lets them go on. */
function useStop(snapshot: BoardSnapshot, projects: readonly ProjectProfile[], atWork: boolean, ledTo: string | null, locale: BoardLocale) {
  const stopped = projects.length > 0 && projects.every((p) => p.pausedByOwner);
  const together = projects.filter((p) => p.pausedByOwner && p.pauseReason === "all");
  /** As the server decides it: a project he paused by itself goes on where he paused it. */
  const resumable = together.length > 0 ? together : stopped ? projects : [];
  const overLimit = resumable.length > 0 && resumable.every((p) => isOverDayLimit(snapshot, p));
  return {
    ...useStopWork({ projectId: null, stopped, overLimit, atWork, ledTo, locale }),
    together: together.length,
    /** What the limit stopped goes on by itself on the next day. What he stopped does not. */
    comesBack: resumable.every(isBudgetPause),
  };
}

/** What waits for him, then what goes on, and the button that stops everything or lets it go on. */
function Status({
  snapshot,
  projects,
  busyProjectIds,
  waiting,
  stop,
  locale,
  onOpenMatters,
  onOpenReport,
}: {
  snapshot: BoardSnapshot;
  projects: ProjectProfile[];
  busyProjectIds: ReadonlySet<string>;
  waiting: OwnerQueue["waiting"];
  stop: ReturnType<typeof useStop>;
  locale: BoardLocale;
  /** Opens the list of everything that waits for him. */
  onOpenMatters: () => void;
  onOpenReport: () => void;
}) {
  const ar = locale === "ar";
  const { stopped, busy, question, comesBack, resuming, wentOn, ask, resume } = stop;
  const night = useEndNight(ar, () => {
    ask(null);
    onOpenReport();
  });
  const stopsNight = question === "stop" && Boolean(snapshot.overnightMission?.active);
  const stayed = wentOn && !stopped ? stayedStopped(snapshot, projects, ar) : null;
  const button = useRef<HTMLButtonElement>(null);
  const hadQuestion = useRef(false);

  // The button he pressed left with the question, so the keyboard goes on at the one that is there now.
  useEffect(() => {
    if (question) hadQuestion.current = true;
    else if (hadQuestion.current && !busy) {
      hadQuestion.current = false;
      if (isFocusFree()) button.current?.focus();
    }
  }, [question, busy]);

  if (question) {
    const { note, ...says } = QUESTIONS[question][locale];
    const adds = stopsNight
      ? ar ? arabic`ويتوقف الليل معه حتى تستأنف.` : "The night stops with it until you resume."
      : question === "resume" && comesBack
        ? ar ? arabic`وإن انتظرت عاد العمل وحده غداً.` : "If you wait, work goes on by itself tomorrow."
        : "";
    return (
      <StopQuestionCard
        {...says}
        level="h1"
        note={`${note} ${adds}`.trim()}
        stop={stop}
        instead={stopsNight ? { label: ar ? arabic`أنهِ الليل فقط` : "End only the night", busy: night.busy, onClick: () => void night.end() } : undefined}
        locale={locale}
      />
    );
  }

  const waits = `${waitingText(waiting.length, ar)}.`;
  return (
    <section className="cc-home-status">
      <div role="status">
        <h1 className="cc-status-sentence">
          {waiting.length > 1 ? (
            <button type="button" className="cc-status-waiting" onClick={onOpenMatters}>
              {waits}
            </button>
          ) : (
            <span>{waits}</span>
          )}{" "}
          <span>{resuming ? RESUMING[locale] : boardNow(snapshot, projects, busyProjectIds, ar)}</span>
        </h1>
        {stayed ? <p className="cc-owner-card-note">{stayed}</p> : null}
      </div>
      {stopped ? (
        <button ref={button} type="button" className={waiting.length > 0 ? "cc-answer-btn" : "cc-answer-btn cc-answer-main"} disabled={busy} onClick={resume}>
          {ar ? arabic`استئناف` : "Resume"}
        </button>
      ) : (
        <button ref={button} type="button" className="cc-quiet-btn" onClick={() => ask("stop")}>
          {ar ? arabic`إيقاف` : "Stop"}
        </button>
      )}
    </section>
  );
}
