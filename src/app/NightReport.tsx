import { useEffect, useRef, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import type { OwnerQueue } from "../shared/owner-queue";
import { buildEvidenceMediaUrl } from "../shared/project-identity";
import {
  computeProjectProgress,
  ownerTime,
  taskName,
  type BoardLocale,
  type BoardSnapshot,
  type MorningHandoverProjectSummary,
  type MorningHandoverReport,
} from "../shared/ui-model";
import { shownTextDir } from "../shared/text-dir";
import { finishedAt, finishedWork, ResultRows, type Finished } from "./AllResults";
import { boardAction } from "./board-action";
import { openOver } from "./ModalPortal";
import { NOT_SAVED } from "./owner-errors";
import { projectsText, waitingIn, waitingText, worksText } from "./project-now";
import { Sheet } from "./Sheet";
import { applySnapshot } from "./store";
import { countOf, Fold, isolated, useSettled, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";
import { projectStages, stagesInShort } from "../shared/finish";

/** What the team finished in this night, or in the last one, the newest first. */
export function finishedTonight(board: BoardSnapshot): Finished[] {
  const { startedAt, endedAt, projectIds = [] } = board.overnightMission ?? {};
  if (!startedAt) return [];
  return finishedWork(board).filter(
    (result) => projectIds.includes(result.task.projectId) && finishedAt(result) >= startedAt && finishedAt(result) <= (endedAt ?? Infinity),
  );
}

/** The report of a night, once there was one. */
export const reportOf = ({ morningHandover: report }: BoardSnapshot): MorningHandoverReport | null =>
  report && report.missionStartedAt !== null ? report : null;

/** So much later than planned a night can end while the computer was awake all the time. */
const LATE_MS = 15 * 60_000;

/** What the night has brought, in one sentence, and a second one when there is more to know. */
function sumUp(board: BoardSnapshot, report: MorningHandoverReport, ar: boolean): { headline: string; note: string | null } {
  const { projects, totalCompletedOvernight: done } = report;
  const hadWork = projects.some((p) => p.totalDone < p.totalTasks);
  const headline =
    projects.length === 0
      ? ar ? arabic`لم يعمل فريقك على أي مشروع الليلة.` : "Your team worked on no project tonight."
      : done > 0
        ? ar
          ? arabic`أُنجز ${worksText(done, ar)} الليلة في ${projectsText(projects.filter((p) => p.completedOvernight > 0).length, ar)}.`
          : `${worksText(done, ar)} finished tonight in ${projectsText(projects.filter((p) => p.completedOvernight > 0).length, ar)}.`
        : hadWork
          ? ar ? arabic`لم يُنجز عمل الليلة.` : "Nothing was finished tonight."
          : ar ? arabic`لم يكن لدى فريقك عمل الليلة.` : "Your team had no work tonight.";

  const mission = board.overnightMission;
  if (mission?.startedAt === report.missionStartedAt && mission.endedAt && mission.wakeAt && mission.endedAt - mission.wakeAt > LATE_MS) {
    return {
      headline,
      note: ar
        ? arabic`نام جهازك أو أُغلق Cloudroom قبل نهاية الليل، فتوقف العمل حينها.`
        : "Your computer slept or Cloudroom was closed before the night was over, and the work stopped then.",
    };
  }
  const failed = projects.filter((p) => p.verificationPassed === false);
  if (failed.length === 0) return { headline, note: null };
  const where = failed.length === 1 ? isolated(failed[0]!.projectName) : projectsText(failed.length, ar);
  return { headline, note: ar ? arabic`وجد الفحص الأخير مشكلة في ${where}.` : `The last check found a problem in ${where}.` };
}

const isMorning = (hour = new Date().getHours()) => hour >= 4 && hour < 12;

/** What is new about the last night, until he has read it: one card on the first page. */
export function MorningCard({
  snapshot,
  locale,
  onOpenReport,
  onOpenTask,
}: {
  snapshot: BoardSnapshot;
  locale: BoardLocale;
  onOpenReport: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [busy, setBusy] = useState(false);
  const [lost, setLost] = useState<ReadonlySet<string>>(new Set());
  const last = reportOf(snapshot);
  const report = last?.readAt === null ? last : null;
  const notes = snapshot.overnightMission?.warnings ?? [];
  if (!report && notes.length === 0) return null;

  const gotIt = async () => {
    setBusy(true);
    for (const what of [...(notes.length > 0 ? ["warnings" as const] : []), ...(report ? ["report" as const] : [])]) {
      if (!(await act(() => rpc.call("markOvernightRead", { what }), { failed: NOT_SAVED }))) break;
    }
    setBusy(false);
  };
  const said = report ? sumUp(snapshot, report, ar) : null;
  const hasMore = Boolean(report?.projects.length);
  // Agents clear their folders, so a picture can be gone.
  const pictures = report
    ? finishedTonight(snapshot)
        .flatMap(({ task, pictures }) => {
          const path = pictures.find((one) => !lost.has(one));
          return path === undefined ? [] : [{ task, path }];
        })
        .slice(0, 3)
    : [];
  return (
    <section className="cc-owner-card" aria-label={ar ? arabic`الليل` : "Night"}>
      {said ? (
        <h2 className="cc-status-sentence">
          {!report!.missionActive && isMorning() ? (ar ? arabic`صباح الخير. ` : "Good morning. ") : null}
          {said.headline}
        </h2>
      ) : null}
      {said?.note ? <p className="cc-owner-card-note">{said.note}</p> : null}
      <Notes notes={notes} />
      {pictures.length > 0 ? (
        <div className="cc-night-pictures">
          {pictures.map(({ task, path }) => (
            <button key={task.id} type="button" className="cc-night-picture" onClick={() => onOpenTask(task.id)}>
              <img
                src={buildEvidenceMediaUrl(path)}
                alt={taskName(task)}
                loading="lazy"
                decoding="async"
                onError={() => setLost((was) => new Set(was).add(path))}
              />
            </button>
          ))}
        </div>
      ) : null}
      <div className={hasMore ? "cc-answers cc-answers-even" : "cc-answers"}>
        {hasMore ? (
          <button type="button" className="cc-answer-btn cc-answer-main" onClick={onOpenReport}>
            {ar ? arabic`اقرأ التقرير` : "Read the report"}
          </button>
        ) : null}
        <button type="button" className="cc-answer-btn" disabled={busy} onClick={() => void gotIt()}>
          {ar ? arabic`فهمت` : "Got it"}
        </button>
      </div>
    </section>
  );
}

/** What the server has to tell him about the start or the end of a night. */
export function Notes({ notes }: { notes: readonly string[] }) {
  return notes.map((note) => (
    <p key={note} className="cc-owner-card-note" dir={shownTextDir(note, "ltr")}>
      {note}
    </p>
  ));
}

type Way = { locale: BoardLocale; onOpenTask: (taskId: string) => void; onShowCard: (key: string) => void };

/** The report of the last night, project by project, with the way back to before it. */
export function NightReport({
  open,
  onClose,
  snapshot,
  queue,
  locale,
  onOpenTask,
  onShowCard,
}: Way & {
  open: boolean;
  onClose: () => void;
  snapshot: BoardSnapshot;
  queue: Pick<OwnerQueue, "waiting">;
}) {
  const report = reportOf(snapshot);
  const hasGone = open && report === null;
  useEffect(() => {
    // The next night has begun. Its report must not open by itself in the morning.
    if (hasGone) onClose();
  }, [hasGone]);
  return (
    <Sheet open={open && report !== null} onClose={onClose} title={locale === "ar" ? arabic`تقرير الليل` : "Night report"} locale={locale}>
      {report ? (
        <Report
          report={report}
          snapshot={snapshot}
          queue={queue}
          locale={locale}
          onOpenTask={(taskId) => openOver(() => onOpenTask(taskId), onClose)}
          onShowCard={(key) => {
            onClose();
            onShowCard(key);
          }}
        />
      ) : null}
    </Sheet>
  );
}

function Report({
  report,
  snapshot,
  queue,
  locale,
  onOpenTask,
  onShowCard,
}: Way & { report: MorningHandoverReport; snapshot: BoardSnapshot; queue: Pick<OwnerQueue, "waiting"> }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const notes = snapshot.overnightMission?.warnings ?? [];

  // Opening it is reading it. What comes while it stands open is news again: he may be asleep in front of it.
  useEffect(() => {
    for (const what of [...(report.readAt === null ? ["report" as const] : []), ...(notes.length > 0 ? ["warnings" as const] : [])]) {
      rpc.call("markOvernightRead", { what }).then(({ snapshot }) => applySnapshot(snapshot, { source: "rpc" }), () => undefined);
    }
  }, []);
  // They leave the board with that, and he is still reading them.
  const [shownNotes] = useState(notes);

  const now = Date.now();
  const mission = snapshot.overnightMission;
  const isLast = mission?.startedAt === report.missionStartedAt;
  const works = isLast ? finishedTonight(snapshot) : [];
  const { headline, note } = sumUp(snapshot, report, ar);
  const rows = report.projects.map((project) => {
    const id = project.projectId;
    return {
      project,
      works: works.filter(({ task }) => task.projectId === id),
      asks: waitingIn(queue, snapshot, id),
      setAside: snapshot.tasks.filter((t) => t.projectId === id && t.stage === "blocked" && t.blockedKind === "morning_quarantine"),
    };
  });
  const isQuiet = ({ project, asks, setAside }: (typeof rows)[number]) =>
    project.completedOvernight + asks.length + setAside.length === 0 && project.verificationPassed !== false;
  const told = rows.filter((row) => !isQuiet(row));
  const quiet = rows.filter(isQuiet);
  const list = (some: typeof rows) => (
    <ul className="cc-home-list cc-night-projects">
      {some.map(({ project, ...row }) => (
        <ProjectOfNight key={project.projectId} summary={project} canGoBack={isLast} {...row} snapshot={snapshot} locale={locale} onOpenTask={onOpenTask} onShowCard={onShowCard} />
      ))}
    </ul>
  );
  const from = ownerTime(report.missionStartedAt!, now, locale);
  const until = isLast && mission.endedAt ? ownerTime(mission.endedAt, now, locale) : null;
  return (
    <>
      <div className="cc-night-sum">
        <p className="cc-status-sentence">{headline}</p>
        {note ? <p className="cc-owner-card-note">{note}</p> : null}
        <Notes notes={shownNotes} />
        <p className="cc-owner-card-note">
          {until
            ? ar ? arabic`من ${from} إلى ${until}` : `From ${from} to ${until}`
            : ar ? arabic`بدأ الليل ${from}` : `The night began ${from}`}
        </p>
      </div>
      {told.length > 0 ? list(told) : null}
      {quiet.length > 0 ? (
        <Fold label={ar ? arabic`لم يُنجز فيها عمل (${quiet.length})` : `Nothing finished (${quiet.length})`}>{list(quiet)}</Fold>
      ) : null}
    </>
  );
}

const CHECKS: Record<"waiting" | "running" | "failed" | "unfinished", Record<BoardLocale, string>> = {
  waiting: { ar: arabic`ينتظر الفحص الأخير دوره.`, en: "The last check waits for its turn." },
  running: { ar: arabic`الفحص الأخير يعمل الآن.`, en: "The last check is running now." },
  failed: { ar: arabic`وجد الفحص الأخير مشكلة في المشروع.`, en: "The last check found a problem in the project." },
  unfinished: { ar: arabic`لم يكتمل الفحص الأخير.`, en: "The last check did not finish." },
};

/** Nothing about a project without checks, and nothing about those that passed. */
function checkText({ checks, verificationPassed }: MorningHandoverProjectSummary, locale: BoardLocale): string | null {
  if (checks === "waiting" || checks === "running") return CHECKS[checks][locale];
  if (verificationPassed === false) return CHECKS.failed[locale];
  return checks === "done" && verificationPassed === null ? CHECKS.unfinished[locale] : null;
}

function ProjectOfNight({
  summary,
  canGoBack,
  works,
  asks,
  setAside,
  snapshot,
  locale,
  onOpenTask,
  onShowCard,
}: Way & {
  summary: MorningHandoverProjectSummary;
  /** The copy the server keeps is the one of this night. */
  canGoBack: boolean;
  works: Finished[];
  asks: OwnerQueue["waiting"];
  setAside: BoardSnapshot["tasks"];
  snapshot: BoardSnapshot;
}) {
  const ar = locale === "ar";
  const { projectId: id, completedOvernight: done, totalTasks } = summary;
  const project = snapshot.projects.find((p) => p.projectId === id);
  const name = project?.name ?? summary.projectName;
  // As far as the first page says it is.
  const now = computeProjectProgress(id, snapshot.tasks, snapshot.subtasks);
  const pct = now.doneTasks < now.totalTasks ? Math.min(99, now.verifiedPct) : now.verifiedPct;
  const stages = projectStages(snapshot, id);
  const check = checkText(summary, locale);
  const far = [done > 0 ? worksText(done, ar) : null, totalTasks > 0 ? (stages ? stagesInShort(stages, ar) : `${pct}%`) : null].filter(Boolean).join(ar ? arabic`، ` : ", ");
  return (
    <li>
      <Fold
        label={
          <>
            <bdi className="cc-project-row-name">{name}</bdi>
            {far ? <span className="cc-night-far">{far}</span> : null}
          </>
        }
      >
        {check ? <p className="cc-owner-card-note">{check}</p> : null}
        {works.length > 0 ? <ResultRows results={works} locale={locale} onOpenTask={onOpenTask} /> : null}
        {setAside.length > 0 ? (
          <div className="cc-night-group" role="group" aria-labelledby={`cc-night-aside-${id}`}>
            <p id={`cc-night-aside-${id}`} className="cc-owner-card-note">
              {ar ? arabic`لم ينجح فريقك في هذا، ووضعه جانباً:` : "Your team could not finish this and set it aside:"}
            </p>
            {setAside.map((task) => (
              <button key={task.id} type="button" className="cc-answer-btn cc-night-aside" onClick={() => onOpenTask(task.id)}>
                <OwnDir>{taskName(task)}</OwnDir>
              </button>
            ))}
          </div>
        ) : null}
        {canGoBack && summary.canRollback && project && !project.hidden ? (
          <WayBack projectId={id} works={works.length} ar={ar} />
        ) : check || works.length + setAside.length > 0 ? null : (
          <p className="cc-owner-card-note">{ar ? arabic`لم يتغير شيء هنا الليلة.` : "Nothing changed here tonight."}</p>
        )}
      </Fold>
      {asks.length > 0 ? (
        <button
          type="button"
          className="cc-project-row-waits"
          aria-label={`${waitingText(asks.length, ar)} ${ar ? arabic`في` : "in"} ${isolated(name)}`}
          onClick={() => onShowCard(asks[0]!.key)}
        >
          {waitingText(asks.length, ar)}
        </button>
      ) : null}
    </li>
  );
}

const NOT_LOOKED = { ar: arabic`تعذّر معرفة ما سيزول. حاول مرة أخرى.`, en: "What would go away could not be found out. Please try again." };
const NOT_BACK = { ar: arabic`لم يرجع المشروع. حاول مرة أخرى.`, en: "The project did not go back. Please try again." };

/** What goes away when the project goes back to before the night. */
function whatGoesAway({ changedFiles, newFilesStay }: { changedFiles: number | null; newFilesStay: boolean }, works: number, ar: boolean): string {
  const files =
    changedFiles === null
      ? null
      : countOf(changedFiles, ar, { one: arabic`ملف واحد`, two: arabic`ملفان`, few: arabic`ملفات`, many: arabic`ملفاً`, hundred: arabic`ملف`, en: ["file", "files"] });
  const parts = ar
    ? [
        newFilesStay
          ? arabic`ترجع ملفات المشروع كما كانت عند بداية الليل، وتبقى الملفات الجديدة.`
          : arabic`يزول كل ما تغيّر في المشروع منذ بداية الليل${files ? `: ${files}` : ""}.`,
        arabic`يحتفظ فريقك بنسخة منه.`,
        works > 0 ? arabic`ما أُنجز الليلة (${worksText(works, ar)}) يبقى مكتملاً في القائمة، فاطلب من جديد ما تريده منه.` : "",
      ]
    : [
        newFilesStay
          ? "The files of the project go back to how they were when the night began, and new files stay."
          : `Everything that changed in the project since the night began goes away${files ? `: ${files}` : ""}.`,
        "Your team keeps a copy of it.",
        works > 0 ? `What was finished tonight (${worksText(works, ar)}) stays finished in the list, so ask again for what you want of it.` : "",
      ];
  return parts.filter(Boolean).join(" ");
}

function WayBack({ projectId, works, ar }: { projectId: string; works: number; ar: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const act = boardAction(ar);
  const [lost, setLost] = useState<{ changedFiles: number | null; newFilesStay: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [wentBack, setWentBack] = useState<string | null>(null);
  const settled = useSettled(`${lost !== null} ${wentBack !== null}`);
  const look = async () => {
    setBusy(true);
    setLost(await act(() => rpc.call("previewOvernightRollback", { projectId }), { failed: NOT_LOOKED }));
    setBusy(false);
  };
  const goBack = async () => {
    setBusy(true);
    const res = await act(() => rpc.call("rollbackProjectToOvernightCheckpoint", { projectId }), { failed: NOT_BACK });
    if (res) setWentBack(res.message);
    setBusy(false);
  };
  if (wentBack !== null || lost?.changedFiles === 0) {
    return (
      <p className="cc-owner-card-note" role="status">
        {wentBack ?? (ar ? arabic`المشروع الآن كما كان قبل الليل.` : "The project is as it was before the night.")}
      </p>
    );
  }
  return (
    <div onClickCapture={settled}>
      {lost ? (
        <Question
          asks={ar ? arabic`أيرجع المشروع إلى ما قبل الليل؟` : "Take the project back to before the night?"}
          note={whatGoesAway(lost, works, ar)}
          yes={ar ? arabic`نعم، أرجعه` : "Yes, take it back"}
          no={ar ? arabic`إلغاء` : "Cancel"}
          busy={busy}
          onYes={() => void goBack()}
          onNo={() => setLost(null)}
        />
      ) : (
        <button type="button" className="cc-quiet-btn cc-night-back" aria-busy={busy} disabled={busy} onClick={() => void look()}>
          {busy ? (ar ? arabic`يفحص فريقك ما سيزول…` : "Finding out what would go away…") : ar ? arabic`ارجع إلى ما قبل الليل` : "Go back to before the night"}
        </button>
      )}
    </div>
  );
}

/** Asked in the place of the button he pressed. */
export function Question({
  asks,
  note,
  yes,
  no,
  busy,
  onYes,
  onNo,
}: {
  asks: string;
  note: string;
  yes: string;
  no: string;
  busy: boolean;
  onYes: () => void;
  onNo: () => void;
}) {
  // The way back takes the keyboard and comes into sight with it. With large letters that would hide the question itself.
  const question = useRef<HTMLParagraphElement>(null);
  useEffect(() => void question.current?.scrollIntoView?.({ block: "nearest" }), []);
  return (
    <div
      className="cc-confirm"
      role="group"
      aria-label={asks}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // Goes back to the button, not out of the sheet.
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onNo();
      }}
    >
      <p ref={question} className="cc-status-sentence">
        {asks}
      </p>
      <p className="cc-owner-card-note">{note}</p>
      <div className="cc-answers cc-answers-even">
        <button type="button" className="cc-answer-btn" disabled={busy} onClick={onYes}>
          {yes}
        </button>
        <button type="button" className="cc-answer-btn" autoFocus disabled={busy} onClick={onNo}>
          {no}
        </button>
      </div>
    </div>
  );
}
